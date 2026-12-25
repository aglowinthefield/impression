import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import * as schema from "./db/schema.js";
import { sessions } from "./db/schema.js";
import { MAX_PROMPT_CHARS } from "./extract.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createApp>;
let alice: string;
let bob: string;
beforeAll(async () => {
  t = await createTestDb();
  app = createApp(t.db, fakeProviders());
  alice = await createToken(t.db, "alice");
  bob = await createToken(t.db, "bob");
});
afterAll(() => t.drop());

const call = (token: string, method: string, path: string, body?: unknown) =>
  app.request(`/api/sessions${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const project = { key: "github.com/acme/sess" };

test("stores a scrubbed session and returns metadata, not the transcript", async () => {
  const res = await call(alice, "POST", "", {
    project,
    transcript: "we set DB_PASSWORD=hunter2hunter2 then ran make db-migrate",
    commitSha: "abc1234",
    agent: "pi",
  });
  expect(res.status).toBe(201);
  const s = (await res.json()) as {
    id: string;
    transcriptChars: number;
    redactions: unknown;
  };
  expect(s).toMatchObject({
    project: project.key,
    owner: "alice",
    agent: "pi",
    commitSha: "abc1234",
  });
  expect(s.redactions).toEqual([{ type: "env-secret", count: 1 }]);
  const [row] = await t.db.select().from(sessions).where(eq(sessions.id, s.id));
  expect(row?.transcript).toBe(
    "we set DB_PASSWORD=[REDACTED:env-secret] then ran make db-migrate",
  );
});

test("an upload doesn't read the transcript back from the database", async () => {
  const readBack: string[] = [];
  const db = drizzle(t.sql, {
    schema,
    casing: "snake_case",
    logger: {
      logQuery: (q) => {
        if (
          /(^select|\breturning)\b.*"transcript"/i.test(
            q.replace(/ from .*/i, ""),
          )
        )
          readBack.push(q);
      },
    },
  });
  const logged = createApp(db, fakeProviders());
  // Sent twice: the second is answered from the stored copy.
  for (const status of [201, 200]) {
    const transcript = "the transcript is only written 🚀";
    const res = await logged.request("/api/sessions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${alice}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ project, transcript }),
    });
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({
      transcriptChars: transcript.length,
    });
  }
  expect(readBack).toEqual([]);
});

test("extraction sends the model the same end of a long transcript", async () => {
  const prompts: string[] = [];
  const providers = fakeProviders();
  providers.llm.complete = async ({ prompt }) => {
    prompts.push(prompt);
    return "[]";
  };
  const own = createApp(t.db, providers);
  const headers = {
    authorization: `Bearer ${alice}`,
    "content-type": "application/json",
  };
  // Emoji are two characters to JavaScript and one to Postgres.
  const transcript = `start ${"talk 🚀 ".repeat(12_000)}the end`;
  const up = await own.request("/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ project, transcript }),
  });
  const { id } = (await up.json()) as { id: string };
  const res = await own.request(`/api/sessions/${id}/extract`, {
    method: "POST",
    headers,
    body: "{}",
  });
  expect(res.status).toBe(200);
  expect(prompts[0]).toContain(transcript.slice(-MAX_PROMPT_CHARS));
  expect(prompts[0]).not.toContain(transcript.slice(-MAX_PROMPT_CHARS - 1));
});

test.each([
  ["empty transcript", { project, transcript: " " }],
  ["missing project", { transcript: "x" }],
  ["bad sha", { project, transcript: "x", commitSha: "main" }],
])("rejects %s", async (_n, body) => {
  expect((await call(alice, "POST", "", body)).status).toBe(400);
});

test("sessions are visible only to their owner", async () => {
  const s = (await (
    await call(alice, "POST", "", { project, transcript: "private" })
  ).json()) as { id: string };
  expect((await call(alice, "GET", `/${s.id}`)).status).toBe(200);
  expect((await call(bob, "GET", `/${s.id}`)).status).toBe(404);
  const mine = (await (
    await call(alice, "GET", `?project=${project.key}`)
  ).json()) as { items: { id: string }[] };
  expect(mine.items.map((i) => i.id)).toContain(s.id);
  expect(
    ((await (await call(bob, "GET", "")).json()) as { items: unknown[] }).items,
  ).toEqual([]);
});

test("the same chunk sent twice is stored once", async () => {
  const body = { project, transcript: "user: twice\n\nassistant: once" };
  const first = await call(alice, "POST", "", body);
  expect(first.status).toBe(201);
  const a = (await first.json()) as { id: string };
  const again = await call(alice, "POST", "", body);
  expect(again.status).toBe(200);
  expect(await again.json()).toMatchObject({ id: a.id, duplicate: true });
  // Someone else's identical chunk is their own session.
  expect((await call(bob, "POST", "", body)).status).toBe(201);
});

test("the same chunk sent twice at once is stored once", async () => {
  const body = {
    project,
    transcript: "user: at once\n\nassistant: still once",
  };
  // Hold inserts into sessions until both uploads have done their lookup, so
  // without a lock around lookup and insert both would find nothing and insert.
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => (locked = r));
  const holder = t.db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE sessions IN SHARE MODE`);
    locked();
    await released;
  });
  await isLocked;
  const uploads = [0, 1].map(() => call(alice, "POST", "", body));
  try {
    await vi.waitFor(async () => {
      const [r] = await t.db.execute<{ n: string }>(
        sql`SELECT count(*) AS n FROM pg_locks
          WHERE NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
      expect(Number(r?.n)).toBe(2);
    });
  } finally {
    release();
  }
  await holder;
  const res = await Promise.all(uploads);
  expect(res.map((r) => r.status).sort()).toEqual([200, 201]);
  const rows = await t.db
    .select()
    .from(sessions)
    .where(eq(sessions.transcript, body.transcript));
  expect(rows).toHaveLength(1);
});

test("stores the agent's session id, and drops a malformed one", async () => {
  const res = await call(alice, "POST", "", {
    project,
    transcript: "keyed session",
    sessionKey: "agent-sess-9",
  });
  expect(res.status).toBe(201);
  const s = (await res.json()) as { id: string; sessionKey: string };
  expect(s.sessionKey).toBe("agent-sess-9");
  const [row] = await t.db.select().from(sessions).where(eq(sessions.id, s.id));
  expect(row?.sessionKey).toBe("agent-sess-9");

  const bad = await call(alice, "POST", "", {
    project,
    transcript: "badly keyed session",
    sessionKey: 7,
  });
  expect(bad.status).toBe(201);
  const b = (await bad.json()) as { sessionKey: string | null };
  expect(b.sessionKey).toBeNull();
});
