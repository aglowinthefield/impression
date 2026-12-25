import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import {
  conceptMemories,
  concepts,
  memories,
  memoryEvents,
  memoryServes,
  projects,
  users,
} from "./db/schema.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";
import type { VillageMap, VillageWords } from "./village.js";
import { villageRoutes } from "./village.js";
import { Hono } from "hono";
import { type AuthEnv, requireAuth } from "./auth.js";
import { eq, sql } from "drizzle-orm";

let t: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createApp>;
let alice: string;
let bob: string;
let projectId: string;
const ids: Record<string, string> = {};

const get = (token: string, path: string, headers = {}) =>
  app.request(`/api${path}`, {
    headers: { authorization: `Bearer ${token}`, ...headers },
  });
async function village(token: string): Promise<VillageMap> {
  const res = await get(token, "/village");
  expect(res.status).toBe(200);
  return (await res.json()) as VillageMap;
}
const DAY_AGO = Math.floor(Date.now() / 86_400_000 - 1) * 86_400_000;
async function read(token: string, name: string): Promise<VillageWords> {
  const res = await get(token, `/village/houses/${ids[name]}`);
  expect(res.status).toBe(200);
  return (await res.json()) as VillageWords;
}
const words = (v: VillageMap) => v.houses.map((h) => h.title).sort();

/** Someone signed in with GitHub who has left the repo, with a memory, a lane and a visit still there. */
async function createTestUser(login: string): Promise<string> {
  const [u] = await t.db
    .insert(users)
    .values({ githubId: 77, login })
    .returning();
  await t.db.insert(memories).values({
    scope: "project",
    projectId,
    owner: login,
    author: login,
    content: "written before leaving",
  });
  await t.db
    .insert(concepts)
    .values({ projectId, owner: login, name: "old lane", summary: "secret" });
  await t.db.insert(memoryServes).values({
    memoryId: ids["third wording"] as string,
    projectId,
    principal: login,
    source: "core",
    sessionKey: "gone",
  });
  return createToken(t.db, login, { userId: (u as { id: string }).id });
}

beforeAll(async () => {
  t = await createTestDb();
  app = createApp(t.db, fakeProviders());
  alice = await createToken(t.db, "alice");
  bob = await createToken(t.db, "bob");
  const [p] = await t.db
    .insert(projects)
    .values({ key: "github.com/acme/quay", name: "acme/quay" })
    .returning();
  projectId = (p as { id: string }).id;
  const put = async (
    name: string,
    owner: string,
    more: Partial<typeof memories.$inferInsert> = {},
  ) => {
    const [m] = await t.db
      .insert(memories)
      .values({
        scope: "project",
        projectId,
        owner,
        author: owner,
        content: name,
        ...more,
      })
      .returning({ id: memories.id });
    ids[name] = (m as { id: string }).id;
  };
  await put("alice alone", "alice");
  await put("bob alone", "bob");
  await put("third wording", "alice", { scope: "team" });
  await put("second wording", "alice", {
    scope: "team",
    status: "superseded",
    supersededBy: ids["third wording"],
    createdAt: new Date("2026-02-01"),
  });
  await put("first wording", "alice", {
    scope: "team",
    status: "superseded",
    supersededBy: ids["second wording"],
    createdAt: new Date("2026-01-01"),
  });
  await put("doubted", "alice", {
    scope: "team",
    status: "possibly_stale",
    staleReason: "It moved.",
  });
  await put("retired", "alice", { scope: "team", status: "retired" });
  await put("everywhere", "alice", { scope: "user", projectId: null });
  await put("bob's private take", "bob");
  await put("replaced out of sight", "alice", {
    scope: "team",
    status: "superseded",
    supersededBy: ids["bob's private take"],
  });
  const event = (
    memory: string,
    kind: "rewritten" | "flagged" | "retired",
    reason: string,
  ) =>
    t.db.insert(memoryEvents).values({
      memoryId: ids[memory] as string,
      kind,
      reason,
      actor: "person",
      principal: "bob",
    });
  await event("second wording", "rewritten", "The code changed.");
  await event("doubted", "flagged", "It moved.");
  await event("retired", "retired", "Gone.");

  for (const owner of ["alice", "bob"]) {
    const [c] = await t.db
      .insert(concepts)
      .values({ projectId, owner, name: `${owner}'s lane`, summary: "" })
      .returning();
    await t.db.insert(conceptMemories).values({
      conceptId: (c as { id: string }).id,
      memoryId: ids["first wording"] as string,
    });
  }
  const at = (minute: number) => new Date(DAY_AGO + minute * 60_000);
  const serve = (memory: string, principal: string, minute: number) => ({
    memoryId: ids[memory] as string,
    projectId,
    principal,
    source: "core" as const,
    sessionKey: "one",
    agent: "pi",
    createdAt: at(minute),
  });
  await t.db
    .insert(memoryServes)
    .values([
      serve("second wording", "alice", 0),
      serve("doubted", "alice", 4),
      serve("doubted", "alice", 9),
      serve("doubted", "bob", 5),
    ]);
});
afterAll(() => t.drop());

test("shows your memories and the team's, never a teammate's private ones", async () => {
  expect(words(await village(alice))).toEqual([
    "alice alone",
    "doubted",
    "everywhere",
    "retired",
    "third wording",
  ]);
  expect(words(await village(bob))).toEqual([
    "bob alone",
    "bob's private take",
    "doubted",
    "retired",
    "third wording",
  ]);
});

test("a rewritten memory is one house that keeps its first wording's id", async () => {
  const v = await village(alice);
  const h = v.houses.find((x) => x.id === ids["third wording"]);
  expect(h?.root).toBe(ids["first wording"]);
  expect(h?.built).toHaveLength(3);
  const { versions } = await read(alice, "third wording");
  expect(versions.map((x) => x.text)).toEqual([
    "first wording",
    "second wording",
    "third wording",
  ]);
  expect(versions.at(-1)?.reason).toBe("The code changed.");
});

test("a memory replaced by one you can't see isn't shown as current", async () => {
  expect(words(await village(alice))).not.toContain("replaced out of sight");
});

test("a person's own rewrite keeps what it said before", async () => {
  const headers = {
    authorization: `Bearer ${alice}`,
    "content-type": "application/json",
  };
  const res = await app.request(`/api/memories/${ids["alice alone"]}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ content: "alice again" }),
  });
  expect(res.status).toBe(200);
  const { versions } = await read(alice, "alice alone");
  expect(versions.map((x) => x.text)).toEqual(["alice alone", "alice again"]);
});

test("lanes are your own concepts, and follow a memory through a rewrite", async () => {
  const v = await village(bob);
  expect(v.concepts.map((c) => c.name)).toEqual(["bob's lane"]);
  expect(v.houses.find((x) => x.id === ids["third wording"])?.concept).toBe(0);
});

test("says who doubts a memory and why one was retired", async () => {
  const v = await village(alice);
  expect(v.houses.find((x) => x.id === ids.doubted)?.doubt?.by).toBe("bob");
  expect((await read(alice, "doubted")).doubt).toMatchObject({
    says: "It moved.",
    by: "bob",
  });
  expect((await read(alice, "retired")).retired?.reason).toBe("Gone.");
});

test("visits are only your own sessions, one stop for each house", async () => {
  const v = await village(alice);
  const house = (name: string) => v.houses.findIndex((h) => h.id === ids[name]);
  expect(v.visits).toHaveLength(1);
  expect(v.visits[0]?.stops).toEqual([
    house("third wording"),
    0,
    house("doubted"),
    4,
  ]);
  const calls = v.houses[house("doubted")]?.calls;
  expect(calls?.[1]).toBe(1);
});

test("the map has exactly the memories the Memories tab lists, and no door opens on another", async () => {
  for (const token of [alice, bob]) {
    const list = async (q: string) =>
      (
        (await (await get(token, `/memories?limit=100${q}`)).json()) as {
          items: { id: string }[];
        }
      ).items.map((m) => m.id);
    const listed = [...(await list("")), ...(await list("&status=retired"))];
    const v = await village(token);
    expect(v.houses.map((h) => h.id).sort()).toEqual(listed.sort());
    expect(v.total).toBe(listed.length);
    for (const id of Object.values(ids)) {
      const res = await get(token, `/village/houses/${id}`);
      expect(res.status).toBe(listed.includes(id) ? 200 : 404);
    }
  }
  expect((await get(alice, "/village/houses/nonsense")).status).toBe(404);
});

test("a repo you can't reach leaves no name, count, lane or footprint", async () => {
  const github = await createTestUser("carol");
  const mine = await village(github);
  expect(mine).toMatchObject({
    total: 0,
    projects: [],
    concepts: [],
    houses: [],
    visits: [],
  });
  const lane = await t.db
    .select()
    .from(concepts)
    .where(eq(concepts.owner, "carol"));
  expect((await get(github, `/village/lanes/${lane[0]?.id}`)).status).toBe(404);
});

test("a lane's summary is its owner's alone", async () => {
  const id = (await village(bob)).concepts[0]?.id;
  expect(await (await get(bob, `/village/lanes/${id}`)).json()).toEqual({
    summary: "",
  });
  expect((await get(alice, `/village/lanes/${id}`)).status).toBe(404);
});

test("an unchanged map is a 304, and any change to it is not", async () => {
  const etag = async () => (await get(alice, "/village")).headers.get("etag");
  const first = (await etag()) as string;
  const again = () => get(alice, "/village", { "if-none-match": first });
  const same = await again();
  expect(same.status).toBe(304);
  expect(await same.text()).toBe("");
  expect((await get(bob, "/village", { "if-none-match": first })).status).toBe(
    200,
  );
  const seen = new Set([first]);
  const changes: (() => Promise<unknown>)[] = [
    async () =>
      app.request(`/api/memories/${ids["alice alone"]}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${alice}` },
      }),
    () =>
      t.db.insert(memoryServes).values({
        memoryId: ids.everywhere as string,
        principal: "alice",
        source: "search",
      }),
    () => t.db.delete(concepts).where(eq(concepts.owner, "alice")),
    () => t.db.delete(memories).where(eq(memories.id, ids.retired as string)),
  ];
  for (const change of changes) {
    await change();
    expect((await again()).status).toBe(200);
    seen.add((await etag()) as string);
  }
  expect(seen.size).toBe(changes.length + 1);
});

test("a full map says so, and keeps disputed memories before new ones", async () => {
  const small = new Hono<AuthEnv>();
  small.use(requireAuth(t.db));
  small.route("/", villageRoutes(t.db, { maxHouses: 2 }));
  const res = await small.request("/", {
    headers: { authorization: `Bearer ${bob}` },
  });
  const v = (await res.json()) as VillageMap;
  expect(v.houses).toHaveLength(2);
  expect(v.total).toBeGreaterThan(2);
  expect(words(v)).toContain("doubted");
});

test("the map never carries a memory's whole text", async () => {
  await t.db
    .update(memories)
    .set({ content: "long ".repeat(100), updatedAt: sql`now()` })
    .where(eq(memories.id, ids.everywhere as string));
  const h = (await village(alice)).houses.find((x) => x.id === ids.everywhere);
  expect(h?.title.length).toBeLessThan(100);
  expect((await read(alice, "everywhere")).versions[0]?.text).toHaveLength(500);
});

test("needs a token", async () => {
  expect((await app.request("/api/village")).status).toBe(401);
});
