import { execFileSync } from "node:child_process";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createDb } from "./db/client.js";
import { concepts, dreamRuns, memories, projects } from "./db/schema.js";
import { dueDreams, runDream, sweepDreams } from "./dream-schedule.js";
import { MAX_DREAM_MEMORIES } from "./dream.js";
import type { LlmProvider } from "./providers/index.js";
import { createTestDb } from "./test-db.js";
import { UsageRecorder } from "./usage.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let projectId: string;
let usage: UsageRecorder;
let reply: (prompt: string) => string;

/** Puts every memory it is shown into one concept, and reports 1000 tokens each way. */
const llm: LlmProvider = {
  model: "claude-sonnet-5-5",
  async complete({ prompt }) {
    usage.record({
      kind: "completion",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      inputTokens: 1000,
      outputTokens: 1000,
    });
    return (
      reply(prompt) ||
      JSON.stringify({
        concepts: [
          {
            ref: "n1",
            name: "All",
            summary: "s",
            memories: [...prompt.matchAll(/^(m\d+):/gm)].map((m) => m[1]),
          },
        ],
      })
    );
  },
};

beforeAll(async () => {
  t = await createTestDb();
  usage = new UsageRecorder(t.db);
  const [p] = await t.db
    .insert(projects)
    .values({ key: "github.com/acme/sched", name: "sched" })
    .returning();
  projectId = p?.id as string;
});
afterAll(() => t.drop());
beforeEach(async () => {
  reply = () => "";
  await t.db.delete(dreamRuns);
  await t.db.delete(concepts);
  await t.db.delete(memories);
});

const add = (n: number, owner = "alice", extra = {}) =>
  t.db.insert(memories).values(
    Array.from({ length: n }, (_, i) => ({
      projectId,
      scope: "project" as const,
      owner,
      author: owner,
      content: `${owner} memory ${i}`,
      ...extra,
    })),
  );

const ago = (hours: number) => sql`now() - ${`${hours} hours`}::interval`;

/** A successful run over 10 memories that started `hours` ago. */
const ran = (hours: number) =>
  t.db.insert(dreamRuns).values({
    projectId,
    owner: "alice",
    trigger: "daily",
    model: "x",
    memories: 10,
    startedAt: ago(hours),
    finishedAt: ago(hours),
  });

const due = async () => (await dueDreams(t.db)).map((d) => d.owner);

test("a person needs enough memories before a first run", async () => {
  await add(7);
  expect(await due()).toEqual([]);
  await add(1);
  expect(await due()).toEqual(["alice"]);
});

test("changes wait until a day after the last run", async () => {
  await add(19);
  await ran(23);
  expect(await due()).toEqual([]);
  await t.db.update(dreamRuns).set({ startedAt: ago(25) });
  expect(await due()).toEqual(["alice"]);
});

test("a manual run counts as the day's run", async () => {
  await add(10);
  await ran(25);
  expect(await due()).toEqual(["alice"]);
  await runDream(t.db, llm, projectId, "alice", "manual");
  await add(1);
  expect(await due()).toEqual([]);
});

test("a project that doubled since its last run doesn't wait for the day", async () => {
  // None of these may be counted by one side only, or every look would run again.
  await add(8);
  await add(1, "alice", { status: "possibly_stale" });
  await add(1, "carol", { scope: "team" });
  await add(20, "alice", { status: "retired" });
  await add(20, "alice", { tags: ["practice"] });
  await add(6, "bob");
  await runDream(t.db, llm, projectId, "alice", "manual");
  expect(await due()).toEqual([]);
  await add(9);
  expect(await due()).toEqual([]);
  // An import keeps the dates its memories had.
  await add(1, "alice", { updatedAt: ago(1000) });
  expect(await due()).toEqual(["alice"]);

  reply = () => "not json";
  expect(await sweepDreams(t.db, llm)).toBe(0);
  expect(await due()).toEqual([]);

  reply = () => "";
  await runDream(t.db, llm, projectId, "alice", "manual");
  expect(await due()).toEqual([]);
});

test("a small import with old dates is grouped the next day", async () => {
  await add(20);
  await runDream(t.db, llm, projectId, "alice", "manual");
  await add(5, "alice", { updatedAt: ago(1000) });
  expect(await due()).toEqual([]);
  await t.db.update(memories).set({ updatedAt: ago(1000) });
  await t.db.update(dreamRuns).set({ startedAt: ago(25) });
  expect(await due()).toEqual(["alice"]);
});

test("nothing changed means no run, however old the last one", async () => {
  await add(10);
  await t.db.update(memories).set({ updatedAt: ago(50) });
  await ran(48);
  expect(await due()).toEqual([]);
  // A retired memory is a change.
  await t.db
    .update(memories)
    .set({ status: "retired", updatedAt: sql`now()` })
    .where(eq(memories.content, "alice memory 0"));
  expect(await due()).toEqual(["alice"]);
});

test("removing a topic makes grouping due the next day even if the live count stayed the same", async () => {
  await add(10, "alice", { updatedAt: ago(50) });
  await runDream(t.db, llm, projectId, "alice", "manual");
  await t.db.delete(concepts);
  expect(await due()).toEqual([]);
  await t.db.update(dreamRuns).set({ startedAt: ago(25) });
  expect(await due()).toEqual(["alice"]);
});

test("a failed or killed run waits a day too, but doesn't count as done", async () => {
  await add(10);
  await t.db.update(memories).set({ updatedAt: ago(40) });
  for (const end of [
    { error: "boom" },
    { finishedAt: null }, // The server stopped during the run.
  ]) {
    await t.db.delete(dreamRuns);
    await ran(23);
    await t.db.update(dreamRuns).set(end);
    expect(await due()).toEqual([]);
    await t.db.update(dreamRuns).set({ startedAt: ago(25) });
    expect(await due()).toEqual(["alice"]);
  }
});

test("practices don't count, and team memories count for everyone", async () => {
  await add(10, "alice", { tags: ["practice"] });
  await add(1, "bob");
  expect(await due()).toEqual([]);
  await add(8, "carol", { scope: "team" });
  expect((await due()).sort()).toEqual(["alice", "bob", "carol"]);
});

test("runDream records what it did and what it cost", async () => {
  await add(3);
  const r = await runDream(t.db, llm, projectId, "alice", "manual");
  expect(r).toMatchObject({ memories: 3, concepts: 1, uncategorized: 0 });
  const [row] = await t.db.select().from(dreamRuns);
  expect(row).toMatchObject({
    trigger: "manual",
    model: "claude-sonnet-5-5",
    memories: 3,
    concepts: 1,
    created: 1,
    error: null,
    // 1000 tokens each way at $2 and $10 per million.
    costMicros: 12_000,
  });
  expect(row?.finishedAt).toBeInstanceOf(Date);
});

test("a failed run is recorded with its error", async () => {
  await add(3);
  reply = () => "not json";
  await expect(
    runDream(t.db, llm, projectId, "alice", "daily"),
  ).rejects.toThrow();
  const [row] = await t.db.select().from(dreamRuns);
  expect(row?.error).toBeTruthy();
  expect(row?.finishedAt).toBeInstanceOf(Date);
});

test("admin db:dream leaves all ten manual runs available", async () => {
  // No memories, so the real command needs no model call.
  execFileSync(
    process.execPath,
    ["--import", "tsx", "src/dream-cli.ts", "github.com/acme/sched", "alice"],
    {
      env: {
        DATABASE_URL: t.url,
        OPENAI_API_KEY: "unused",
        ANTHROPIC_API_KEY: "unused",
      },
    },
  );
  for (let i = 0; i < 10; i++)
    await runDream(t.db, llm, projectId, "alice", "manual");
  expect(await t.db.select().from(dreamRuns)).toHaveLength(11);
});

test("a running scheduled grouping blocks Regroup, but an abandoned one expires", async () => {
  await add(8);
  await t.db.insert(dreamRuns).values({
    projectId,
    owner: "alice",
    model: "fake",
    trigger: "daily",
    startedAt: ago(0.5),
  });
  const manual = () => runDream(t.db, llm, projectId, "alice", "manual");
  await expect(manual()).rejects.toMatchObject({ status: 409 });
  await t.db
    .update(dreamRuns)
    .set({ startedAt: sql`now() - interval '32 minutes'` });
  expect((await manual()).concepts).toBe(1);
});

test("a sweep runs what's due and keeps going past a failure", async () => {
  await add(8, "alice");
  await add(8, "bob");
  let calls = 0;
  reply = () => (calls++ === 0 ? "not json" : "");
  expect(await sweepDreams(t.db, llm)).toBe(1);
  const runs = await t.db.select().from(dreamRuns);
  expect(runs.map((r) => r.error === null).sort()).toEqual([false, true]);
  // Both just ran, so nothing is due.
  expect(await due()).toEqual([]);
});

test("a sweep skips a project someone regrouped while it waited its turn", async () => {
  await add(8, "alice");
  await add(8, "bob");
  let release = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  let started = () => {};
  const running = new Promise<void>((r) => {
    started = r;
  });
  const slow: LlmProvider = {
    ...llm,
    async complete(req) {
      started();
      await held;
      return llm.complete(req);
    },
  };
  const sweep = sweepDreams(t.db, slow);
  await running;
  const [first] = await t.db.select().from(dreamRuns);
  const waiting = first?.owner === "alice" ? "bob" : "alice";
  await runDream(t.db, llm, projectId, waiting, "manual");
  release();
  expect(await sweep).toBe(1);
  expect(await t.db.select().from(dreamRuns)).toHaveLength(2);
});

test("two servers sweeping at once run each due project once", async () => {
  const owners = Array.from({ length: 10 }, (_, i) => `p${i}`);
  for (const o of owners) await add(8, o);
  const other = createDb(t.url);
  try {
    await other.db.execute(sql`select 1`); // Connect first, so they overlap.
    const ran = await Promise.all([
      sweepDreams(t.db, llm),
      sweepDreams(other.db, llm),
    ]);
    expect((ran[0] ?? 0) + (ran[1] ?? 0)).toBe(10);
  } finally {
    await other.close();
  }
  expect(await t.db.select().from(dreamRuns)).toHaveLength(10);
});

test("a project too large for a run is left to Regroup, which says why", async () => {
  await add(MAX_DREAM_MEMORIES);
  expect(await due()).toEqual(["alice"]);
  await add(1);
  expect(await due()).toEqual([]);
  await expect(
    runDream(t.db, llm, projectId, "alice", "manual"),
  ).rejects.toThrow("1501 memories is more than one run handles (1500)");
});

test("retiring a memory regroups its owner and removes a concept left empty", async () => {
  await add(9);
  reply = (p) => {
    const refs = [...p.matchAll(/^(m\d+): (.*)$/gm)];
    const lonely = refs.filter(
      (m) => m[2]?.replace(/ \[.*$/, "") === "alice memory 0",
    );
    const rest = refs.filter((m) => !lonely.includes(m));
    return JSON.stringify({
      concepts: [
        {
          ref: "n1",
          name: "Lonely",
          summary: "s",
          memories: lonely.map((m) => m[1]),
        },
        {
          ref: "n2",
          name: "Rest",
          summary: "s",
          memories: rest.map((m) => m[1]),
        },
      ],
    });
  };
  await runDream(t.db, llm, projectId, "alice", "manual");
  const names = async () =>
    (await t.db.select().from(concepts)).map((c) => c.name).sort();
  expect(await names()).toEqual(["Lonely", "Rest"]);

  // A day later the recheck retires the only member of Lonely.
  await t.db.update(memories).set({ updatedAt: ago(26) });
  await t.db
    .update(memories)
    .set({ status: "retired", updatedAt: sql`now()` })
    .where(eq(memories.content, "alice memory 0"));
  await t.db.update(dreamRuns).set({ startedAt: ago(25), finishedAt: ago(25) });
  expect(await due()).toEqual(["alice"]);

  reply = () => "";
  expect(await sweepDreams(t.db, llm)).toBe(1);
  expect(await names()).not.toContain("Lonely");
  expect(await names()).toHaveLength(1);
});
