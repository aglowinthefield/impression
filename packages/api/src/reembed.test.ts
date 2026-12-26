import { eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { memories, proposals } from "./db/schema.js";
import { reembed } from "./reembed.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.drop());

test("embeds only rows that have no vector", async () => {
  const [a, b] = await t.db
    .insert(memories)
    .values([
      { scope: "user", owner: "o", author: "o", content: "use pnpm" },
      {
        scope: "user",
        owner: "o",
        author: "o",
        content: "run migrations first",
      },
    ])
    .returning();
  const p = fakeProviders();
  expect(await reembed(t.db, p)).toEqual({ memories: 2, proposals: 0 });
  expect(
    await t.db.select().from(memories).where(isNull(memories.embedding)),
  ).toEqual([]);
  const [row] = await t.db
    .select()
    .from(memories)
    .where(eq(memories.id, (a as { id: string }).id));
  expect(row?.embeddingModel).toBe("fake-bow");
  p.embedCalls.length = 0;
  expect(await reembed(t.db, p)).toEqual({ memories: 0, proposals: 0 });
  expect(p.embedCalls).toEqual([]);
  expect(b).toBeDefined();
});

test("embeds only the proposals a person rejected", async () => {
  const add = (content: string, more: object) => ({
    content,
    confidence: 0.9,
    ...more,
  });
  await t.db
    .insert(proposals)
    .values([
      add("kept as a memory", { status: "accepted" }),
      add("still waiting", { status: "pending" }),
      add("below the floor", { status: "rejected" }),
      add("turned down", { status: "rejected", reviewedAt: new Date() }),
    ]);
  const p = fakeProviders();
  expect(await reembed(t.db, p)).toEqual({ memories: 0, proposals: 1 });
  expect(p.embedCalls).toEqual([["turned down"]]);
});

test("an edit during reembed leaves the new text available for a retry", async () => {
  const [m] = await t.db
    .insert(memories)
    .values({
      scope: "user",
      owner: "o",
      author: "o",
      content: "Use the west exit",
    })
    .returning({ id: memories.id });
  const id = m!.id;
  const next = "Take the east stairwell";
  const p = fakeProviders();
  const embed = p.embeddings.embed;
  p.embeddings.embed = async (texts) => {
    await t.db
      .update(memories)
      .set({ content: next })
      .where(eq(memories.id, id));
    return embed(texts);
  };
  const first = await reembed(t.db, p);
  p.embeddings.embed = embed;
  const retry = await reembed(t.db, p);
  const [row] = await t.db.select().from(memories).where(eq(memories.id, id));
  expect(row?.embedding).toEqual((await embed([next]))[0]);
  expect([first.memories, retry.memories]).toEqual([0, 1]);
});
