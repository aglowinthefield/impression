import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import { createDb } from "./db/client.js";
import { MAX_FIELD_CHARS } from "./memories.js";
import {
  anchors,
  conceptMemories,
  concepts,
  memories,
  projects,
  users,
} from "./db/schema.js";
import type { RepoAccess } from "./repo-access.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";

type Server = {
  db: Awaited<ReturnType<typeof createTestDb>>["db"];
  app: ReturnType<typeof createApp>;
};

let t: Awaited<ReturnType<typeof createTestDb>>;
let s: Server;
const llmCalls: unknown[] = [];

beforeAll(async () => {
  t = await createTestDb();
  const providers = fakeProviders();
  providers.llm = {
    model: "fake",
    complete: async (r) => {
      llmCalls.push(r);
      return "";
    },
  };
  s = { db: t.db, app: createApp(t.db, providers) };
});
afterAll(() => t.drop());

type Exported = Record<string, unknown> & { id: string };
type File = {
  format: string;
  version: number;
  principal: string;
  memories: Exported[];
};

async function req(
  server: Server,
  token: string,
  method: string,
  path: string,
  body?: unknown,
) {
  return server.app.request(`/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Pages through the export as the CLI does, two at a time to cross pages. */
async function exportAll(
  server: Server,
  token: string,
  principal: string,
  project?: string,
): Promise<File> {
  const out: Exported[] = [];
  let after: string | null = null;
  do {
    const qs = new URLSearchParams({
      limit: "2",
      ...(project ? { project } : {}),
      ...(after ? { after } : {}),
    });
    const res = await req(server, token, "GET", `/memories/export?${qs}`);
    expect(res.status).toBe(200);
    const page = (await res.json()) as {
      items: Exported[];
      next: string | null;
    };
    out.push(...page.items);
    after = page.next;
  } while (after);
  return {
    format: "impression-memories",
    version: 1,
    principal,
    memories: out,
  };
}

async function importFile(
  server: Server,
  token: string,
  file: File,
  memories = file.memories,
) {
  const res = await req(server, token, "POST", "/memories/import", {
    ...file,
    memories,
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

let n = 0;
/** A person with an admin token, unique per test so rows don't cross. */
async function person(db = s.db) {
  const name = `p${++n}-${randomUUID().slice(0, 6)}`;
  return { name, token: await createToken(db, name) };
}

/** A GitHub-signed-in person whose reachable repos the test controls. */
async function gatedPerson(db = s.db) {
  const repos = new Map<string, number>();
  const app = createApp(db, fakeProviders(), {
    repoAccess: {
      reposFor: async () => new Map(repos),
    } as unknown as RepoAccess,
  });
  const name = `g${++n}-${randomUUID().slice(0, 6)}`;
  const [u] = await db
    .insert(users)
    .values({ githubId: 100_000 + n, login: name })
    .returning();
  const token = await createToken(db, name, { userId: u?.id });
  return { name, token, repos, userId: u?.id as string, server: { db, app } };
}

async function projectId(key: string, db = s.db) {
  const [p] = await db
    .insert(projects)
    .values({ key, name: key })
    .onConflictDoNothing()
    .returning();
  if (p) return p.id;
  const [q] = await db.select().from(projects).where(eq(projects.key, key));
  return q?.id as string;
}

async function seed(
  owner: string,
  v: Partial<typeof memories.$inferInsert> & { content: string },
  db = s.db,
) {
  const [m] = await db
    .insert(memories)
    .values({ scope: "user", owner, author: owner, ...v })
    .returning();
  return m as typeof memories.$inferSelect;
}

async function rows(ids: string[], db = s.db) {
  return ids.length
    ? db.select().from(memories).where(inArray(memories.id, ids))
    : [];
}

const repo = () => `github.com/acme/${randomUUID().slice(0, 8)}`;

describe("export", () => {
  test("holds every visible memory in every status, with every field and no vectors or sessions (AC1, AC3)", async () => {
    const a = await person();
    const key = repo();
    const pid = await projectId(key);
    const next = await seed(a.name, {
      scope: "project",
      projectId: pid,
      content: "Deploys run through fly deploy",
      agent: "pi",
      tags: ["deploy"],
      confidence: 0.9,
      pathPrefix: "packages/api",
      checkedAt: new Date("2026-01-03T00:00:00Z"),
    });
    const old = await seed(a.name, {
      scope: "project",
      projectId: pid,
      content: "Deploys run through heroku",
      status: "superseded",
      supersededBy: next.id,
    });
    const stale = await seed(a.name, {
      scope: "project",
      projectId: pid,
      content: "The API listens on 3000",
      status: "possibly_stale",
      staleReason: "port moved",
    });
    const retired = await seed(a.name, {
      content: "Prefer tabs",
      status: "retired",
    });
    await s.db.insert(anchors).values({
      memoryId: next.id,
      path: "fly.toml",
      symbol: null,
      commitSha: "abc1234",
    });
    const [mine] = await s.db
      .insert(concepts)
      .values({ projectId: pid, owner: a.name, name: "Deploys", summary: "s" })
      .returning();
    const [theirs] = await s.db
      .insert(concepts)
      .values({
        projectId: pid,
        owner: "someone-else",
        name: "Hidden",
        summary: "s",
      })
      .returning();
    await s.db.insert(conceptMemories).values([
      { conceptId: mine?.id as string, memoryId: next.id },
      { conceptId: theirs?.id as string, memoryId: next.id },
    ]);

    const file = await exportAll(s, a.token, a.name);
    expect(file.memories.map((m) => m.id).sort()).toEqual(
      [next.id, old.id, stale.id, retired.id].sort(),
    );
    const got = file.memories.find((m) => m.id === next.id);
    expect(Object.keys(got ?? {}).sort()).toEqual(
      [
        "id",
        "scope",
        "project",
        "owner",
        "author",
        "agent",
        "content",
        "pathPrefix",
        "tags",
        "confidence",
        "status",
        "staleReason",
        "supersededBy",
        "anchors",
        "concepts",
        "createdAt",
        "updatedAt",
        "checkedAt",
      ].sort(),
    );
    expect(got).toMatchObject({
      scope: "project",
      project: key,
      owner: a.name,
      author: a.name,
      agent: "pi",
      tags: ["deploy"],
      pathPrefix: "packages/api",
      anchors: [{ path: "fly.toml", symbol: null, commitSha: "abc1234" }],
      concepts: ["Deploys"],
      checkedAt: "2026-01-03T00:00:00.000Z",
    });
    expect(file.memories.find((m) => m.id === old.id)?.supersededBy).toBe(
      next.id,
    );
    expect(file.memories.find((m) => m.id === stale.id)?.staleReason).toBe(
      "port moved",
    );
  });

  test("--project leaves out practices and other user memories (AC2)", async () => {
    const a = await person();
    const key = repo();
    const pid = await projectId(key);
    const inProject = await seed(a.name, {
      scope: "project",
      projectId: pid,
      content: "in project",
    });
    await seed(a.name, { content: "a practice", tags: ["practice"] });
    await seed(a.name, {
      scope: "project",
      projectId: await projectId(repo()),
      content: "elsewhere",
    });
    const file = await exportAll(s, a.token, a.name, key);
    expect(file.memories.map((m) => m.id)).toEqual([inProject.id]);
  });

  test("never holds another person's private memory, or a project the caller can't reach (AC4)", async () => {
    const g = await gatedPerson();
    const other = await person();
    const key = repo();
    g.repos.set(key, 101);
    const pid = await projectId(key);
    await s.db
      .update(projects)
      .set({ repoId: 101 })
      .where(eq(projects.id, pid));
    const own = await seed(g.name, {
      scope: "project",
      projectId: pid,
      content: "mine",
    });
    const team = await seed(other.name, {
      scope: "team",
      projectId: pid,
      content: "shared",
    });
    await seed(other.name, {
      scope: "project",
      projectId: pid,
      content: "their private",
    });
    await seed(other.name, { content: "their practice" });
    const before = await exportAll(g.server, g.token, g.name);
    expect(before.memories.map((m) => m.id).sort()).toEqual(
      [own.id, team.id].sort(),
    );
    g.repos.clear();
    expect((await exportAll(g.server, g.token, g.name)).memories).toEqual([]);
  });
});

describe("import", () => {
  test("lands each memory as the importer's, keeping its fields, and counts each outcome (AC5, AC6, AC13)", async () => {
    const a = await person();
    const key = repo();
    const pid = await projectId(key);
    const m = await seed(a.name, {
      scope: "team",
      projectId: pid,
      content: "Releases go out on Tuesdays",
      agent: "claude",
      tags: ["release"],
      confidence: 0.8,
      pathPrefix: "apps/web",
      status: "possibly_stale",
      staleReason: "calendar changed",
      createdAt: new Date("2025-01-01T00:00:00Z"),
      updatedAt: new Date("2025-02-01T00:00:00Z"),
      checkedAt: new Date("2025-03-01T00:00:00Z"),
    });
    await s.db.insert(anchors).values({
      memoryId: m.id,
      path: "RELEASE.md",
      symbol: "Schedule",
      commitSha: "def5678",
    });
    const file = await exportAll(s, a.token, a.name, key);
    await s.db.delete(memories).where(eq(memories.id, m.id));

    const b = await person();
    const calls = llmCalls.length;
    const r = await importFile(s, b.token, file);
    expect(r).toEqual({
      status: 200,
      body: {
        imported: 1,
        alreadyThere: 0,
        duplicate: 0,
        noAccess: 0,
        notYours: 0,
        notEmbedded: 0,
      },
    });
    expect(llmCalls.length).toBe(calls);
    const [got] = await rows([m.id]);
    expect(got).toMatchObject({
      id: m.id,
      scope: "team",
      projectId: pid,
      owner: b.name,
      author: b.name,
      agent: "claude",
      content: "Releases go out on Tuesdays",
      tags: ["release"],
      confidence: 0.8,
      pathPrefix: "apps/web",
      status: "possibly_stale",
      staleReason: "calendar changed",
      sessionId: null,
      createdAt: new Date("2025-01-01T00:00:00Z"),
      updatedAt: new Date("2025-02-01T00:00:00Z"),
      checkedAt: new Date("2025-03-01T00:00:00Z"),
      embeddingModel: "fake-bow",
      embeddingDim: 768,
    });
    expect(got?.embedding).not.toBeNull();
    const a2 = await s.db
      .select()
      .from(anchors)
      .where(eq(anchors.memoryId, m.id));
    expect(a2).toMatchObject([
      { path: "RELEASE.md", symbol: "Schedule", commitSha: "def5678" },
    ]);
  });

  test("skips an id already on the server whoever owns it, and a rerun adds nothing (AC7)", async () => {
    const a = await person();
    const b = await person();
    const theirs = await seed(b.name, { content: "Bob's original" });
    const file: File = {
      format: "impression-memories",
      version: 1,
      principal: a.name,
      memories: [
        { ...exported(a.name, "Alice's copy"), id: theirs.id },
        exported(a.name, "Alice's new one"),
      ],
    };
    const first = await importFile(s, a.token, file);
    expect(first.body).toMatchObject({ imported: 1, alreadyThere: 1 });
    const [kept] = await rows([theirs.id]);
    expect(kept).toEqual(theirs);
    const second = await importFile(s, a.token, file);
    expect(second.body).toMatchObject({ imported: 0, alreadyThere: 2 });
  });

  test("skips an exact copy of a live memory of the importer's in the same project and scope (AC8)", async () => {
    const a = await person();
    const key = repo();
    const pid = await projectId(key);
    await seed(a.name, {
      scope: "project",
      projectId: pid,
      content: "Use pnpm",
    });
    await seed(a.name, {
      scope: "project",
      projectId: pid,
      content: "Retired twin",
      status: "retired",
    });
    const file: File = {
      format: "impression-memories",
      version: 1,
      principal: a.name,
      memories: [
        exported(a.name, "Use pnpm", { scope: "project", project: key }),
        exported(a.name, "Use pnpm", { scope: "team", project: key }),
        exported(a.name, "Use pnpm"),
        exported(a.name, "Retired twin", { scope: "project", project: key }),
      ],
    };
    expect((await importFile(s, a.token, file)).body).toMatchObject({
      imported: 3,
      duplicate: 1,
    });
  });

  test("skips projects the importer can't reach or make, and a path: project becomes theirs (AC9)", async () => {
    const g = await gatedPerson();
    const reach = repo();
    const far = repo();
    g.repos.set(reach, 102);
    const pathKey = `path:/home/${g.name}/notes`;
    const other = await gatedPerson();
    const taken = `path:/home/${other.name}/x`;
    await s.db
      .insert(projects)
      .values({ key: taken, name: "x", createdBy: other.userId });
    const file: File = {
      format: "impression-memories",
      version: 1,
      principal: g.name,
      memories: [
        exported(g.name, "reachable", { scope: "project", project: reach }),
        exported(g.name, "unreachable", { scope: "project", project: far }),
        exported(g.name, "in my path project", {
          scope: "project",
          project: pathKey,
        }),
        exported(g.name, "in their path project", {
          scope: "project",
          project: taken,
        }),
      ],
    };
    expect((await importFile(g.server, g.token, file)).body).toMatchObject({
      imported: 2,
      noAccess: 2,
    });
    const [p] = await s.db
      .select()
      .from(projects)
      .where(eq(projects.key, pathKey));
    expect(p?.createdBy).toBe(g.userId);
    expect(
      await s.db.select().from(projects).where(eq(projects.key, far)),
    ).toEqual([]);
    const mine = await exportAll(g.server, g.token, g.name, pathKey);
    expect(mine.memories.map((m) => m.content)).toEqual(["in my path project"]);
  });

  test("skips a team memory someone else owns (AC10)", async () => {
    const a = await person();
    const key = repo();
    const file: File = {
      format: "impression-memories",
      version: 1,
      principal: a.name,
      memories: [
        exported("teammate", "their team memory", {
          scope: "team",
          project: key,
        }),
        exported(a.name, "my team memory", { scope: "team", project: key }),
      ],
    };
    expect((await importFile(s, a.token, file)).body).toMatchObject({
      imported: 1,
      notYours: 1,
    });
  });

  test("keeps a supersede link when both land, and lands the old one alone when its successor doesn't (AC11)", async () => {
    const a = await person();
    const next = exported(a.name, "Node 24");
    const old = exported(a.name, "Node 22", {
      status: "superseded",
      supersededBy: next.id,
    });
    const orphan = exported(a.name, "Node 20", {
      status: "superseded",
      supersededBy: randomUUID(),
    });
    const file: File = {
      format: "impression-memories",
      version: 1,
      principal: a.name,
      memories: [next, old, orphan],
    };
    expect((await importFile(s, a.token, file)).body).toMatchObject({
      imported: 3,
    });
    const got = new Map(
      (await rows([old.id, orphan.id])).map((r) => [r.id, r]),
    );
    expect(got.get(old.id)).toMatchObject({
      status: "superseded",
      supersededBy: next.id,
    });
    expect(got.get(orphan.id)).toMatchObject({
      status: "superseded",
      supersededBy: null,
    });
  });

  test("links only to a successor of the importer's own in the same project and a matching scope", async () => {
    const a = await person();
    const b = await person();
    const [key, other] = [repo(), repo()];
    const [pid, otherId] = [await projectId(key), await projectId(other)];
    const inKey = { scope: "project" as const, projectId: pid };
    const next = {
      mine: await seed(a.name, { ...inKey, content: "mine" }),
      shared: await seed(a.name, { ...inKey, scope: "team", content: "s" }),
      practice: await seed(a.name, { content: "practice" }),
      elsewhere: await seed(a.name, {
        scope: "project",
        projectId: otherId,
        content: "elsewhere",
      }),
      theirs: await seed(b.name, { ...inKey, content: "theirs" }),
      theirTeam: await seed(b.name, { ...inKey, scope: "team", content: "t" }),
      theirPractice: await seed(b.name, { content: "their practice" }),
    };
    const old = (to: { id: string }, over: Partial<Exported>) =>
      exported(a.name, `replaced by ${to.id}`, {
        status: "superseded",
        supersededBy: to.id,
        ...over,
      });
    const p = { scope: "project", project: key };
    const cases: [Exported, string | null][] = [
      [old(next.mine, p), next.mine.id],
      [old(next.shared, p), next.shared.id],
      [old(next.mine, { ...p, scope: "team" }), next.mine.id],
      [old(next.practice, {}), next.practice.id],
      [old(next.practice, p), null],
      [old(next.mine, {}), null],
      [old(next.elsewhere, p), null],
      [old(next.theirs, p), null],
      [old(next.theirTeam, p), null],
      [old(next.theirPractice, {}), null],
    ];
    const file: File = {
      format: "impression-memories",
      version: 1,
      principal: a.name,
      memories: cases.map(([m]) => m),
    };
    expect((await importFile(s, a.token, file)).body).toMatchObject({
      imported: cases.length,
    });
    const got = new Map(
      (await rows(cases.map(([m]) => m.id))).map((r) => [r.id, r]),
    );
    expect(cases.map(([m]) => got.get(m.id)?.supersededBy)).toEqual(
      cases.map(([, link]) => link),
    );
  });

  test("bounds every text field, and takes back the longest a memory can be saved with", async () => {
    const a = await person();
    const key = repo();
    const long = "x".repeat(MAX_FIELD_CHARS);
    const saved = await req(s, a.token, "POST", "/memories", {
      scope: "project",
      project: { key },
      // Scrubbing makes this longer than the 10,000 characters a save takes.
      content: `Ask ${"a@b.co ".repeat(1427)}`,
      pathPrefix: long,
      agent: long,
      anchors: [{ path: long, symbol: long, commitSha: "abcdef1" }],
    });
    expect(saved.status).toBe(201);
    const { id } = (await saved.json()) as { id: string };
    // An export also holds teammates' team memories, so pick this one.
    const all = await exportAll(s, a.token, a.name);
    const m = all.memories.find((x) => x.id === id) as Exported;
    const file: File = { ...all, memories: [m] };
    expect((m.content as string).length).toBeGreaterThan(10_000);
    await s.db.delete(memories).where(eq(memories.id, m.id));
    expect((await importFile(s, a.token, file)).body).toMatchObject({
      imported: 1,
    });

    const over = `${long}x`;
    const anchor = { path: "a.ts", symbol: null, commitSha: "abcdef1" };
    for (const bad of [
      { project: over },
      { owner: over },
      { content: "x".repeat(30_001) },
      { pathPrefix: over },
      { staleReason: over },
      { agent: over },
      { anchors: [{ ...anchor, path: over }] },
      { anchors: [{ ...anchor, symbol: over }] },
    ])
      expect([
        Object.keys(bad)[0],
        (await importFile(s, a.token, file, [{ ...m, ...bad }])).status,
      ]).toEqual([Object.keys(bad)[0], 400]);
    for (const bad of [{ pathPrefix: over }, { agent: over }])
      expect(
        (
          await req(s, a.token, "POST", "/memories", {
            scope: "project",
            project: { key },
            content: "short",
            ...bad,
          })
        ).status,
      ).toBe(400);
  });

  test("scrubs secrets from the file's text (AC12)", async () => {
    const a = await person();
    const m = exported(
      a.name,
      "Deploy with token ghp_abcdefghijklmnopqrstuvwxyz0123456789 set",
      {
        status: "possibly_stale",
        staleReason: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 revoked",
      },
    );
    await importFile(s, a.token, {
      format: "impression-memories",
      version: 1,
      principal: a.name,
      memories: [m],
    });
    const [got] = await rows([m.id]);
    expect(got?.content).not.toContain(
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    );
    expect(got?.content).toContain("[REDACTED:");
    expect(got?.staleReason).toContain("[REDACTED:");
    expect(got?.staleReason).not.toContain("ghp_");
  });

  test("an edit during import keeps the vector for the edited text", async () => {
    const a = await person();
    const m = exported(a.name, "Tickets expire at midnight");
    const next = "Passes are valid for a week";
    const p = fakeProviders();
    const embed = p.embeddings.embed;
    p.embeddings.embed = async (texts) => {
      await req(s, a.token, "PATCH", `/memories/${m.id}`, { content: next });
      return embed(texts);
    };
    const importing = { db: s.db, app: createApp(s.db, p) };
    const r = await importFile(importing, a.token, {
      format: "impression-memories",
      version: 1,
      principal: a.name,
      memories: [m],
    });
    expect(r.body).toMatchObject({ imported: 1, notEmbedded: 0 });
    const [got] = await rows([m.id]);
    expect(got?.content).toBe(next);
    expect(got?.embedding).toEqual((await embed([next]))[0]);
  });

  test("a memory whose embedding fails still lands, counted, and full-text search finds it (AC13)", async () => {
    const a = await person();
    const down = {
      db: s.db,
      app: createApp(s.db, fakeProviders({ failEmbeddings: true })),
    };
    const m = exported(a.name, "Zanzibar flags gate the checkout");
    const r = await importFile(down, a.token, {
      format: "impression-memories",
      version: 1,
      principal: a.name,
      memories: [m],
    });
    expect(r.body).toMatchObject({ imported: 1, notEmbedded: 1 });
    const [got] = await rows([m.id]);
    expect(got?.embedding).toBeNull();
    const found = await req(down, a.token, "POST", "/search", {
      query: "zanzibar checkout",
    });
    expect(
      ((await found.json()) as { results: { id: string }[] }).results.map(
        (x) => x.id,
      ),
    ).toContain(m.id);
  });

  test("an import stopped after its first batch keeps that batch, and a rerun lands only the rest (AC14)", async () => {
    const a = await person();
    const file: File = {
      format: "impression-memories",
      version: 1,
      principal: a.name,
      memories: [1, 2, 3, 4].map((i) => exported(a.name, `fact number ${i}`)),
    };
    expect(
      (await importFile(s, a.token, file, file.memories.slice(0, 2))).body,
    ).toMatchObject({
      imported: 2,
    });
    expect((await importFile(s, a.token, file)).body).toMatchObject({
      imported: 2,
      alreadyThere: 2,
    });
  });

  test("two imports of one file at once land each memory once (AC15)", async () => {
    const a = await person();
    const second = createDb(t.url);
    try {
      const other = {
        db: second.db,
        app: createApp(second.db, fakeProviders()),
      };
      const key = repo();
      const file: File = {
        format: "impression-memories",
        version: 1,
        principal: a.name,
        memories: Array.from({ length: 30 }, (_, i) =>
          exported(a.name, `parallel fact ${i}`, {
            scope: "project",
            project: key,
          }),
        ),
      };
      const [x, y] = await Promise.all([
        importFile(s, a.token, file),
        importFile(other, a.token, file),
      ]);
      expect(Number(x.body.imported) + Number(y.body.imported)).toBe(30);
      expect(Number(x.body.alreadyThere) + Number(y.body.alreadyThere)).toBe(
        30,
      );
      expect(await rows(file.memories.map((m) => m.id))).toHaveLength(30);
    } finally {
      await second.close();
    }
  });

  test.each([
    [
      "a newer version",
      { format: "impression-memories", version: 2 },
      /version 2/,
    ],
    [
      "something that isn't an export",
      { format: "mem0", version: 1 },
      /not an Impression memory export/,
    ],
    ["no body", null, /not an Impression memory export/],
  ])("refuses %s and writes nothing (AC16)", async (_name, head, message) => {
    const a = await person();
    const m = exported(a.name, "should not land");
    const res = await req(
      s,
      a.token,
      "POST",
      "/memories/import",
      head && { ...head, principal: a.name, memories: [m] },
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(message);
    expect(await rows([m.id])).toEqual([]);
  });

  test("moves memories from one server to another, history and project included (AC17)", async () => {
    const target = await createTestDb();
    try {
      const to = { db: target.db, app: createApp(target.db, fakeProviders()) };
      const a = await person();
      const key = repo();
      const pid = await projectId(key);
      const next = await seed(a.name, {
        scope: "project",
        projectId: pid,
        content: "Use Postgres 17",
      });
      await seed(a.name, {
        scope: "project",
        projectId: pid,
        content: "Use Postgres 16",
        status: "superseded",
        supersededBy: next.id,
      });
      await seed(a.name, {
        content: "Short commit messages",
        tags: ["practice"],
      });
      const file = await exportAll(s, a.token, a.name);
      const there = await createToken(target.db, "alice-on-target");
      // Successors first, as the CLI sends them.
      const ordered = [...file.memories].sort(
        (x, y) =>
          Number(Boolean(x.supersededBy)) - Number(Boolean(y.supersededBy)),
      );
      expect((await importFile(to, there, file, ordered)).body).toMatchObject({
        imported: 3,
      });
      const back = await exportAll(to, there, "alice-on-target");
      expect(
        back.memories
          .map((m) => [m.content, m.status, m.supersededBy, m.project])
          .sort(),
      ).toEqual(
        file.memories
          .filter((m) => m.owner === a.name)
          .map((m) => [m.content, m.status, m.supersededBy, m.project])
          .sort(),
      );
    } finally {
      await target.drop();
    }
  });
});

/** A memory as an export file holds it, for import tests that don't need a source row. */
function exported(
  owner: string,
  content: string,
  over: Partial<Exported> = {},
): Exported {
  return {
    id: randomUUID(),
    scope: "user",
    project: null,
    owner,
    author: owner,
    agent: "pi",
    content,
    pathPrefix: null,
    tags: [],
    confidence: null,
    status: "active",
    staleReason: null,
    supersededBy: null,
    anchors: [],
    concepts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    checkedAt: null,
    ...over,
  };
}
