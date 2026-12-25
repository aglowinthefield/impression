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
} from "./db/schema.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";
import type { VillageData } from "./village.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createApp>;
let alice: string;
let bob: string;
let projectId: string;
const ids: Record<string, string> = {};

async function village(token: string): Promise<VillageData> {
  const res = await app.request("/api/village", {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as VillageData;
}
const words = (v: VillageData) =>
  v.houses.map((h) => h.versions.at(-1)?.text).sort();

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
  await event("third wording", "rewritten", "The code changed.");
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
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 24, 9, minute));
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
  expect(h?.versions.map((x) => x.text)).toEqual([
    "first wording",
    "second wording",
    "third wording",
  ]);
  expect(h?.versions.at(-1)?.reason).toBe("The code changed.");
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
  const v = await village(alice);
  const h = v.houses.find((x) => x.id === ids["alice alone"]);
  expect(h?.versions.map((x) => x.text)).toEqual([
    "alice alone",
    "alice again",
  ]);
});

test("lanes are your own concepts, and follow a memory through a rewrite", async () => {
  const v = await village(bob);
  expect(v.concepts.map((c) => c.name)).toEqual(["bob's lane"]);
  expect(v.houses.find((x) => x.id === ids["third wording"])?.concept).toBe(
    v.concepts[0]?.id,
  );
});

test("says who doubts a memory and why one was retired", async () => {
  const v = await village(alice);
  expect(v.houses.find((x) => x.id === ids.doubted)?.doubt).toMatchObject({
    says: "It moved.",
    by: "bob",
  });
  expect(v.houses.find((x) => x.id === ids.retired)?.retired?.reason).toBe(
    "Gone.",
  );
});

test("visits are only your own sessions, one stop for each house", async () => {
  const v = await village(alice);
  const house = (name: string) =>
    v.houses.findIndex((h) => h.versions.some((x) => x.text === name));
  expect(v.visits).toHaveLength(1);
  expect(v.visits[0]?.stops).toEqual([
    [house("third wording"), 0],
    [house("doubted"), 4],
  ]);
});

test("needs a token", async () => {
  expect((await app.request("/api/village")).status).toBe(401);
});
