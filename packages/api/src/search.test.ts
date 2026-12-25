import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import { memories, memoryServes, users } from "./db/schema.js";
import type { RepoAccess } from "./repo-access.js";
import { toTsQuery } from "./search.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createApp>;
let providers: ReturnType<typeof fakeProviders>;
let alice: string;
let bob: string;

beforeAll(async () => {
  t = await createTestDb();
  providers = fakeProviders();
  app = createApp(t.db, providers);
  alice = await createToken(t.db, "alice");
  bob = await createToken(t.db, "bob");
});
afterAll(() => t.drop());

function call(token: string, path: string, body?: unknown, method = "POST") {
  return app.request(`/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const add = async (token: string, body: Record<string, unknown>) =>
  (await (await call(token, "/memories", body)).json()) as { id: string };
const search = async (token: string, body: Record<string, unknown>) =>
  (await (await call(token, "/search", body)).json()) as {
    degraded: boolean;
    results: { id: string; content: string; score: number; stale: boolean }[];
  };

const proj = { key: "github.com/acme/search" };

describe("embed on write", () => {
  test("a new memory gets a vector with its model and dimension", async () => {
    const m = await add(alice, {
      scope: "user",
      content: "embedded on create",
    });
    const [row] = await t.db
      .select()
      .from(memories)
      .where(eq(memories.id, m.id));
    expect(row?.embedding).toHaveLength(768);
    expect(row).toMatchObject({
      embeddingModel: "fake-bow",
      embeddingDim: 768,
    });
  });

  test("editing content re-embeds it", async () => {
    const m = await add(alice, { scope: "user", content: "first wording" });
    const before = providers.embedCalls.length;
    await call(
      alice,
      `/memories/${m.id}`,
      { content: "second wording" },
      "PATCH",
    );
    expect(providers.embedCalls.length).toBe(before + 1);
    const [row] = await t.db
      .select()
      .from(memories)
      .where(eq(memories.id, m.id));
    expect(row?.embeddingModel).toBe("fake-bow");
  });

  test("a failing embedding service doesn't lose the memory", async () => {
    const down = createApp(t.db, fakeProviders({ failEmbeddings: true }));
    const res = await down.request("/api/memories", {
      method: "POST",
      headers: {
        authorization: `Bearer ${alice}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        scope: "user",
        content: "saved without a vector zebra",
      }),
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const [row] = await t.db.select().from(memories).where(eq(memories.id, id));
    expect(row?.embedding).toBeNull();
    // Still findable by full text.
    const found = await search(alice, { query: "zebra" });
    expect(found.results.map((r) => r.id)).toContain(id);
  });
});

describe("hybrid search", () => {
  test("ranks the closest memory first and returns a score", async () => {
    const hit = await add(alice, {
      scope: "project",
      project: proj,
      content: "database migrations run through make db-migrate",
    });
    await add(alice, {
      scope: "project",
      project: proj,
      content: "frontend styling uses tailwind utility classes",
    });
    await add(alice, {
      scope: "project",
      project: proj,
      content: "deploys go out through flyctl",
    });
    const r = await search(alice, {
      query: "how do I run database migrations",
      project: proj.key,
    });
    expect(r.results[0]?.id).toBe(hit.id);
    expect(r.results[0]?.score).toBeGreaterThan(0);
    expect(r.degraded).toBe(false);
  });

  test("finds an exact keyword the vector would miss", async () => {
    const m = await add(alice, {
      scope: "project",
      project: proj,
      content: "set FLY_API_TOKEN before releasing",
    });
    const r = await search(alice, {
      query: "FLY_API_TOKEN",
      project: proj.key,
    });
    expect(r.results.map((x) => x.id)).toContain(m.id);
  });

  test("falls back to full text when the query embedding fails", async () => {
    const down = createApp(t.db, fakeProviders({ failEmbeddings: true }));
    const res = await down.request("/api/search", {
      method: "POST",
      headers: {
        authorization: `Bearer ${alice}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query: "migrations", project: proj.key }),
    });
    const r = (await res.json()) as { degraded: boolean; results: unknown[] };
    expect(r.degraded).toBe(true);
    expect(r.results.length).toBeGreaterThan(0);
  });

  test("returns nothing for a query with no words", async () => {
    const r = await search(alice, {
      query: "???",
      project: "github.com/acme/empty",
    });
    expect(r.results).toEqual([]);
  });

  test("rejects an empty query", async () => {
    expect((await call(alice, "/search", { query: "  " })).status).toBe(400);
  });
});

describe("filters", () => {
  test("a user memory is invisible to other tokens", async () => {
    const m = await add(alice, {
      scope: "user",
      content: "alice private quokka preference",
    });
    expect(
      (await search(alice, { query: "quokka" })).results.map((r) => r.id),
    ).toContain(m.id);
    expect((await search(bob, { query: "quokka" })).results).toEqual([]);
  });

  test("scope and project narrow results", async () => {
    const p = await add(alice, {
      scope: "project",
      project: { key: "github.com/acme/other" },
      content: "narwhal convention in other repo",
    });
    const u = await add(alice, {
      scope: "user",
      content: "narwhal habit across repos",
    });
    const inOther = await search(alice, {
      query: "narwhal",
      project: "github.com/acme/other",
    });
    expect(inOther.results.map((r) => r.id)).toEqual([p.id]);
    const userOnly = await search(alice, { query: "narwhal", scope: "user" });
    expect(userOnly.results.map((r) => r.id)).toEqual([u.id]);
  });

  test("path keeps unscoped memories and those whose prefix contains the path", async () => {
    const root = await add(alice, {
      scope: "project",
      project: proj,
      content: "ocelot rule for the whole repo",
    });
    const api = await add(alice, {
      scope: "project",
      project: proj,
      content: "ocelot rule for the api package",
      pathPrefix: "packages/api",
    });
    const web = await add(alice, {
      scope: "project",
      project: proj,
      content: "ocelot rule for the web package",
      pathPrefix: "packages/web",
    });
    const ids = async (path: string) =>
      (
        await search(alice, { query: "ocelot", project: proj.key, path })
      ).results.map((r) => r.id);
    const inApi = await ids("packages/api/src");
    expect(inApi).toEqual(expect.arrayContaining([root.id, api.id]));
    expect(inApi).not.toContain(web.id);
    // A sibling directory that only shares a name prefix doesn't match.
    expect(await ids("packages/api-extra")).not.toContain(api.id);
  });

  test("retired memories are hidden unless asked for, stale ones are flagged", async () => {
    const gone = await add(alice, {
      scope: "project",
      project: proj,
      content: "wombat retired fact",
    });
    const stale = await add(alice, {
      scope: "project",
      project: proj,
      content: "wombat stale fact",
    });
    await call(alice, `/memories/${gone.id}`, undefined, "DELETE");
    await t.db
      .update(memories)
      .set({ status: "possibly_stale", staleReason: "src/a.ts changed" })
      .where(eq(memories.id, stale.id));

    const r = await search(alice, { query: "wombat", project: proj.key });
    expect(r.results.map((x) => x.id)).toEqual([stale.id]);
    expect(r.results[0]?.stale).toBe(true);

    const retired = await search(alice, {
      query: "wombat",
      project: proj.key,
      status: "retired",
    });
    expect(retired.results.map((x) => x.id)).toEqual([gone.id]);
  });
});

describe("flagged memories", () => {
  const flag = (id: string) =>
    call(
      alice,
      `/memories/${id}/staleness`,
      { stale: true, reason: "contradicted by src/x.ts" },
      "PUT",
    );
  const inProject = (key: string, content: string) =>
    add(alice, { scope: "project", project: { key }, content, dedup: false });
  const ids = async (body: Record<string, unknown>, app2 = app) =>
    (
      (await (
        await app2.request("/api/search", {
          method: "POST",
          headers: {
            authorization: `Bearer ${alice}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        })
      ).json()) as { results: { id: string; warning: string | null }[] }
    ).results;

  test("of two equal matches, the flagged one ranks second and keeps its warning", async () => {
    const key = "github.com/acme/flag-equal";
    const a = await inProject(key, "heron nests by the canal");
    const b = await inProject(key, "heron nests by the canal");
    for (const flagged of [a, b]) {
      await flag(flagged.id);
      const r = await ids({ query: "heron nests", project: key });
      expect(r.map((x) => x.id)).toEqual(
        [a.id, b.id].filter((id) => id !== flagged.id).concat(flagged.id),
      );
      expect(r[1]?.warning).toBe(
        "May be out of date: contradicted by src/x.ts",
      );
      await call(
        alice,
        `/memories/${flagged.id}/staleness`,
        { stale: false },
        "PUT",
      );
    }
  });

  describe("a flagged first match still beats an active twelfth", () => {
    const key = "github.com/acme/flag-twelve";
    // Fewer repeats of the word rank lower in both the vector and the text list.
    const made: { id: string }[] = [];
    beforeAll(async () => {
      for (let n = 12; n >= 1; n--)
        made.push(
          await inProject(
            key,
            `${"kestrel ".repeat(n)}hovers over meadow grass`,
          ),
        );
      await flag(made[0]!.id);
    });
    const query = { query: "kestrel", project: key, minSimilarity: 0 };

    test.each([
      ["in hybrid search", false],
      ["in full text alone, when the embedding call fails", true],
    ])("%s", async (_name, failEmbeddings) => {
      const on = failEmbeddings
        ? createApp(t.db, fakeProviders({ failEmbeddings }))
        : app;
      const r = await ids({ ...query, limit: 12 }, on);
      const at = (m: { id: string }) => r.findIndex((x) => x.id === m.id);
      // Rank 1 plus 10 ties rank 11 and beats 12; actives ranked 2 to 10 stay ahead.
      expect(at(made[0]!)).toBeLessThan(at(made[11]!));
      expect(at(made[0]!)).toBeGreaterThan(at(made[9]!));
      expect(r.map((x) => x.id).slice(0, 9)).toEqual(
        made.slice(1, 10).map((m) => m.id),
      );
    });

    test("and not cut by the limit before the penalty", async () => {
      const r = await ids({ ...query, limit: 3 });
      expect(r.map((x) => x.id)).toEqual(made.slice(1, 4).map((m) => m.id));
    });
  });

  test("a prompt search leaves a flagged best match out", async () => {
    const key = "github.com/acme/flag-prompt";
    const best = await inProject(key, "pelican pelican pelican fishing rules");
    const other = await inProject(key, "pelican fishing rules and nets");
    await flag(best.id);
    const prompt = await ids({
      query: "pelican",
      project: key,
      source: "prompt",
    });
    expect(prompt.map((x) => x.id)).toEqual([other.id]);
    const agent = await ids({ query: "pelican", project: key });
    expect(agent.map((x) => x.id)).toContain(best.id);
  });
});

test("toTsQuery ORs the words and ignores punctuation", () => {
  expect(toTsQuery("How do I run migrations?")).toBe(
    "How or do or I or run or migrations",
  );
  expect(toTsQuery("???")).toBeNull();
});

test("a stale result carries a warning with the reason", async () => {
  const m = await add(alice, { scope: "user", content: "gazelle stale fact" });
  await call(
    alice,
    `/memories/${m.id}/staleness`,
    { stale: true, reason: "src/g.ts changed" },
    "PUT",
  );
  const r = (await search(alice, { query: "gazelle" })) as unknown as {
    results: { stale: boolean; warning: string }[];
  };
  expect(r.results[0]).toMatchObject({
    stale: true,
    warning: "May be out of date: src/g.ts changed",
  });
});

describe("serve log", () => {
  test("logs each result with source, session and agent", async () => {
    await add(alice, { scope: "user", content: "wombats dig square burrows" });
    const r = await search(alice, {
      query: "wombats burrows",
      session: "sess-search-1",
      agent: "claude-code",
      source: "prompt",
    });
    expect(r.results.length).toBeGreaterThan(0);
    const rows = await t.db
      .select()
      .from(memoryServes)
      .where(eq(memoryServes.sessionKey, "sess-search-1"));
    expect(rows.map((s) => s.memoryId).sort()).toEqual(
      r.results.map((x) => x.id).sort(),
    );
    expect(rows[0]).toMatchObject({
      source: "prompt",
      agent: "claude-code",
      principal: "alice",
      projectId: null,
    });
  });

  test("defaults to source search and ignores a malformed session", async () => {
    const before = (await t.db.select().from(memoryServes)).length;
    const r = await search(alice, { query: "wombats", session: 42 });
    expect(r.results.length).toBeGreaterThan(0);
    const rows = (await t.db.select().from(memoryServes)).slice(before);
    expect(rows).toHaveLength(r.results.length);
    expect(rows.every((s) => s.source === "search" && !s.sessionKey)).toBe(
      true,
    );
  });

  test("an empty result logs nothing", async () => {
    const before = (await t.db.select().from(memoryServes)).length;
    const r = await search(alice, { query: "zzqxv", session: "sess-empty" });
    expect(r.results).toEqual([]);
    expect((await t.db.select().from(memoryServes)).length).toBe(before);
  });

  test("a dashboard search logs nothing", async () => {
    const before = (await t.db.select().from(memoryServes)).length;
    const r = await search(alice, { query: "wombats", source: "web" });
    expect(r.results.length).toBeGreaterThan(0);
    expect((await t.db.select().from(memoryServes)).length).toBe(before);
  });

  test("a bad source is rejected", async () => {
    const res = await call(alice, "/search", { query: "x", source: "core" });
    expect(res.status).toBe(400);
  });
});

describe("after session start", () => {
  const key = "github.com/acme/skip";
  let carol: string;
  beforeAll(async () => {
    carol = await createToken(t.db, "carol");
  });

  test("a prompt search leaves out what session start gave the same session", async () => {
    const given = await add(carol, {
      scope: "project",
      project: { key },
      content: "platypus eggs hatch in burrows",
      dedup: false,
    });
    const core = (await (
      await call(
        carol,
        `/core?project=${key}&session=sess-skip&budget=20000`,
        undefined,
        "GET",
      )
    ).json()) as { items: { id: string }[] };
    expect(core.items.map((i) => i.id)).toContain(given.id);
    const prompt = (session: string) =>
      search(carol, {
        query: "platypus eggs burrows",
        project: key,
        strict: true,
        source: "prompt",
        session,
      });
    expect((await prompt("sess-skip")).results.map((x) => x.id)).not.toContain(
      given.id,
    );
    expect((await prompt("sess-other")).results.map((x) => x.id)).toContain(
      given.id,
    );
  });
});

describe("the other repos a session works in", () => {
  const home = "github.com/acme/start";
  const moved = "github.com/acme/moved";
  const find = (token: string, body: Record<string, unknown>) =>
    search(token, { query: "narwhal tusks spiral", project: home, ...body });

  test("alsoProjects adds their memories, without the path-narrowed ones", async () => {
    const dana = await createToken(t.db, "dana");
    const put = (key: string, content: string, pathPrefix?: string) =>
      add(dana, {
        scope: "project",
        project: { key },
        content,
        dedup: false,
        ...(pathPrefix ? { pathPrefix } : {}),
      });
    await put(home, "narwhal tusks spiral at home");
    await put(moved, "narwhal tusks spiral elsewhere");
    // Weaker, and past the one memory other repos may add.
    await put(moved, "narwhal tusks are long teeth");
    await put(moved, "narwhal tusks spiral in a package", "packages/a");
    await put("github.com/acme/third", "narwhal tusks spiral unasked");

    const texts = async (body: Record<string, unknown>) =>
      (await find(dana, body)).results.map((r) => r.content).sort();
    const own = ["narwhal tusks spiral at home"];
    const both = [...own, "narwhal tusks spiral elsewhere"];
    expect(await texts({})).toEqual(own);
    expect(await texts({ alsoProjects: [moved] })).toEqual(both);
    expect(await texts({ alsoProjects: [moved], path: "packages/a" })).toEqual(
      both,
    );
    // A malformed list never costs the prompt its own repo's memories.
    expect(await texts({ alsoProjects: "nope" })).toEqual(own);
    // The start repo may have no memories yet.
    expect(
      await texts({ project: "github.com/acme/new", alsoProjects: [moved] }),
    ).toEqual(["narwhal tusks spiral elsewhere"]);
  });

  test("a repo the person can't reach stays out", async () => {
    const keys = new Set([home, moved]);
    const gated = createApp(t.db, providers, {
      repoAccess: { reposFor: async () => keys } as unknown as RepoAccess,
    });
    const [user] = await t.db
      .insert(users)
      .values({ githubId: 9001, login: "erin" })
      .returning();
    const erin = await createToken(t.db, "erin", {
      userId: user?.id,
      source: "web",
    });
    const post = async (path: string, body: unknown) =>
      (
        await gated.request(`/api${path}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${erin}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        })
      ).json();
    await post("/memories", {
      scope: "project",
      project: { key: moved },
      content: "narwhal tusks spiral elsewhere",
      dedup: false,
    });
    const ask = async () => {
      const r = (await post("/search", {
        query: "narwhal tusks spiral",
        project: home,
        alsoProjects: [moved],
      })) as { results: { content: string }[] };
      return r.results.map((x) => x.content);
    };
    expect(await ask()).toContain("narwhal tusks spiral elsewhere");
    keys.delete(moved);
    expect(await ask()).not.toContain("narwhal tusks spiral elsewhere");
  });
});
