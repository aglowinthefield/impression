import { eq, isNotNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import { evalTurns, proposals, sessions } from "./db/schema.js";
import { forgetDaily, forgetOld } from "./forget.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createApp>;
let alice: string;
const prompts: string[] = [];
beforeAll(async () => {
  t = await createTestDb();
  const providers = fakeProviders();
  const complete = async ({ prompt }: { prompt: string }) => {
    prompts.push(prompt);
    return JSON.stringify({
      memories: [{ content: "Deploys go through make ship", confidence: 0.9 }],
    });
  };
  providers.llm.complete = complete;
  providers.backfillLlm = { model: "claude-sonnet-5-5", complete };
  app = createApp(t.db, providers);
  alice = await createToken(t.db, "alice");
});
afterAll(() => t.drop());

const key = "github.com/acme/forget";
const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${alice}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
};
const upload = async (transcript: string, source = "hook") =>
  (
    await call("POST", "/sessions", {
      project: { key },
      transcript,
      source,
    })
  ).body.id as string;
const age = (id: string, days: number) =>
  t.db
    .update(sessions)
    .set({ createdAt: sql`now() - ${days} * interval '1 day'` })
    .where(eq(sessions.id, id));
const transcriptOf = async (id: string) =>
  (await t.db.select().from(sessions).where(eq(sessions.id, id)))[0]
    ?.transcript;

test("transcripts are blanked 30 days after upload, except pieces still waiting for extraction", async () => {
  const rows = await t.db
    .insert(sessions)
    .values(
      (
        [
          ["hook", 31, false],
          ["hook", 40, false],
          ["hook", 29, false],
          ["backfill", 31, true],
          ["backfill", 29, true],
          ["backfill", 31, false],
        ] as const
      ).map(([source, days, extracted]) => ({
        projectKey: "github.com/acme/ages",
        owner: "bob",
        transcript: `${source} ${days} ${extracted}`,
        source,
        createdAt: sql`now() - ${days} * interval '1 day'`,
        extractedAt: extracted ? new Date() : null,
      })),
    )
    .returning({ id: sessions.id });
  // Batches of one, so several are needed.
  expect(await forgetOld(t.db, 1)).toEqual({ transcripts: 3, embeddings: 0 });
  expect(await Promise.all(rows.map((r) => transcriptOf(r.id)))).toEqual([
    "",
    "",
    "hook 29 false",
    "",
    "backfill 29 true",
    "backfill 31 false",
  ]);
  expect(await forgetOld(t.db)).toEqual({ transcripts: 0, embeddings: 0 });
});

test("a row in use is left for the next sweep instead of waited on", async () => {
  const id = await upload("user: held by another transaction");
  await age(id, 31);
  await t.db.transaction(async (tx) => {
    await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.id, id))
      .for("update");
    expect(await forgetOld(t.db)).toMatchObject({ transcripts: 0 });
  });
  expect(await forgetOld(t.db)).toMatchObject({ transcripts: 1 });
});

test("a blanked transcript is refused by extraction, with no model call", async () => {
  const id = await upload("user: deploys go through make ship");
  expect((await call("POST", `/sessions/${id}/extract`, {})).status).toBe(200);
  await age(id, 31);
  await forgetOld(t.db);
  const calls = prompts.length;
  expect(await call("POST", `/sessions/${id}/extract`, {})).toEqual({
    status: 410,
    body: { error: "this session's transcript was deleted after 30 days" },
  });
  expect(prompts.length).toBe(calls);
  expect((await call("GET", `/sessions/${id}`)).body.transcriptChars).toBe(0);
});

test("blanked backfill pieces keep their earlier result, stay known by hash, and can be undone", async () => {
  const [a, b] = ["user: first old piece", "user: second old piece"];
  const id = await upload(a as string, "backfill");
  const first = await call("POST", `/sessions/${id}/extract`, {});
  expect(first.body).toMatchObject({ saved: 1 });
  const other = await upload(b as string, "backfill");
  await call("POST", `/sessions/${other}/extract`, {});
  await age(id, 31);
  await age(other, 31);
  expect(await forgetOld(t.db)).toMatchObject({ transcripts: 2 });

  const calls = prompts.length;
  const again = await call("POST", "/sessions", {
    project: { key },
    transcript: a,
    source: "backfill",
  });
  expect(again).toMatchObject({
    status: 200,
    body: { id, duplicate: true, extracted: true },
  });
  expect(await call("POST", `/sessions/${id}/extract`, {})).toEqual({
    status: 200,
    body: { ...first.body, costUsd: 0, alreadyExtracted: true },
  });
  expect(prompts.length).toBe(calls);
  // A new piece isn't taken for either blanked one.
  expect(
    await call("POST", "/sessions", {
      project: { key },
      transcript: "user: a third piece",
      source: "backfill",
    }),
  ).toMatchObject({ status: 201 });
  expect(
    (await call("POST", `/backfill/undo?project=${encodeURIComponent(key)}`))
      .body,
  ).toEqual({ retired: 2 });
});

test("prompts and replies once pushed for rating go after 30 days too", async () => {
  await t.db.insert(evalTurns).values(
    [29, 31].map((days) => ({
      owner: "alice",
      agentSessionId: "rated",
      turnIndex: days,
      prompt: "p",
      reply: "r",
      createdAt: sql`now() - ${days} * interval '1 day'`,
    })),
  );
  await forgetOld(t.db);
  expect(await t.db.select().from(evalTurns)).toMatchObject([
    { turnIndex: 29 },
  ]);
});

test("clears accepted proposals' vectors", async () => {
  const vec = new Array<number>(768).fill(0.1);
  const add = (content: string, status: "accepted" | "rejected" | "pending") =>
    ({ content, status, confidence: 0.9, embedding: vec }) as const;
  await t.db
    .insert(proposals)
    .values([
      add("a", "accepted"),
      add("b", "accepted"),
      add("r", "rejected"),
      add("p", "pending"),
    ]);
  expect(await forgetOld(t.db)).toEqual({ transcripts: 0, embeddings: 2 });
  const rows = await t.db
    .select()
    .from(proposals)
    .where(isNotNull(proposals.embedding));
  expect(rows.map((r) => r.content).sort()).toEqual(["p", "r"]);
});

test("requests start a cleanup at most once a day", async () => {
  const execute = vi.spyOn(t.db, "execute");
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const onRequest = forgetDaily(t.db);
    expect(execute).not.toHaveBeenCalled();
    onRequest();
    // One statement for transcripts and one for vectors, with nothing to clear.
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    vi.advanceTimersByTime(23 * 3600_000);
    onRequest();
    expect(execute).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(3600_000);
    onRequest();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(4));
  } finally {
    vi.useRealTimers();
    execute.mockRestore();
  }
});
