import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { defaultProjectName } from "./access.js";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import { createDb, DEFAULT_DATABASE_URL } from "./db/client.js";
import { MIGRATIONS_DIR } from "./db/migrate.js";
import { memories, projects, proposals, sessions } from "./db/schema.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createApp>;
let alice: string;
/** What extraction's model answers. */
let reply = "";
beforeAll(async () => {
  t = await createTestDb();
  const providers = fakeProviders();
  providers.llm = {
    model: "fake",
    complete: async ({ system }) =>
      system?.includes("maintain a developer's project memory")
        ? '{"action":"add"}'
        : reply,
  };
  app = createApp(t.db, providers);
  alice = await createToken(t.db, "alice");
});
afterAll(() => t.drop());

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${alice}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};
const projectRow = async (key: string) =>
  (await t.db.select().from(projects).where(eq(projects.key, key)))[0];
const upload = async (key: string, transcript: string) => {
  const r = await call("POST", "/sessions", {
    project: { key, name: defaultProjectName(key) },
    transcript,
    commitSha: "abc1234",
  });
  expect(r.status).toBe(201);
  return r.body.id as string;
};
const listed = async () =>
  ((await call("GET", "/projects")).body.items as { key: string }[]).map(
    (p) => p.key,
  );
const practice = {
  kind: "practice",
  otherRepos: true,
  content: "When opening a PR, write the body for reviewers, not the author",
  confidence: 0.99,
};
const fact = {
  content: "Builds in this repo run with tsrs, not tsc",
  confidence: 0.99,
};

describe("AC2: a session upload makes no project", () => {
  test("the session is stored, a repeat is a duplicate, and it is still extracted", async () => {
    const key = "github.com/acme/upload-only";
    const body = { project: { key }, transcript: "user: hi\n\nassistant: hi" };
    const first = await call("POST", "/sessions", body);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ project: key });
    expect(await projectRow(key)).toBeUndefined();
    const [row] = await t.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, first.body.id));
    expect(row?.projectKey).toBe(key);

    const again = await call("POST", "/sessions", body);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: first.body.id, duplicate: true });

    reply = JSON.stringify({ memories: [] });
    const ex = await call("POST", `/sessions/${first.body.id}/extract`, {});
    expect(ex.status).toBe(200);
    expect(ex.body).toMatchObject({ accepted: 0 });
    expect(await projectRow(key)).toBeUndefined();
  });
});

describe("AC3: the first memory makes the project", () => {
  test("from extraction, named as an upload would name it", async () => {
    const key = "github.com/acme/first-by-extraction";
    const id = await upload(key, "extraction makes it");
    expect(await projectRow(key)).toBeUndefined();
    reply = JSON.stringify({ memories: [fact] });
    const ex = await call("POST", `/sessions/${id}/extract`, {});
    expect(ex.body).toMatchObject({ accepted: 1 });
    const p = await projectRow(key);
    expect(p).toMatchObject({ key, name: "first-by-extraction" });
    const [m] = await t.db
      .select()
      .from(memories)
      .where(eq(memories.sessionId, id));
    expect(m?.projectId).toBe(p?.id);
  });

  test("a path: project gets the folder's name, as the CLI gives it", async () => {
    expect(defaultProjectName("path:/")).toBe("/");
    expect(defaultProjectName("path:/home/me/scratch")).toBe("scratch");
    const key = "path:/home/me/notes";
    const id = await upload(key, "a path session");
    reply = JSON.stringify({ memories: [fact] });
    await call("POST", `/sessions/${id}/extract`, {});
    expect(await projectRow(key)).toMatchObject({ key, name: "notes" });
  });

  test("from a memory an agent or the CLI adds", async () => {
    const key = "github.com/acme/first-by-agent";
    await upload(key, "before the agent adds one");
    expect(await projectRow(key)).toBeUndefined();
    const r = await call("POST", "/memories", {
      scope: "project",
      project: { key },
      content: "Deploys go through make ship",
    });
    expect(r.status).toBe(201);
    expect(await projectRow(key)).toMatchObject({
      key,
      name: "first-by-agent",
    });
  });

  test("from a practice moved back into a project", async () => {
    const key = "github.com/acme/first-by-move";
    const made = await call("POST", "/memories", {
      scope: "user",
      tags: ["practice"],
      content: "Run the smoke test before every release",
    });
    expect(made.status).toBe(201);
    expect(await projectRow(key)).toBeUndefined();
    const moved = await call("PATCH", `/memories/${made.body.id}`, {
      tags: [],
      project: { key },
    });
    expect(moved.body).toMatchObject({ scope: "project", project: key });
    expect(await projectRow(key)).toMatchObject({ key, name: "first-by-move" });
  });
});

describe("AC4: a session with no project memory leaves no project", () => {
  test("practices only: kept, served where learned, and no project", async () => {
    const key = "path:/";
    const id = await upload(key, "a home folder session");
    reply = JSON.stringify({ memories: [practice] });
    const ex = await call("POST", `/sessions/${id}/extract`, {});
    expect(ex.body).toMatchObject({ accepted: 1, skippedNoAccess: 0 });
    expect(await projectRow(key)).toBeUndefined();
    const [m] = await t.db
      .select()
      .from(memories)
      .where(eq(memories.sessionId, id));
    expect(m).toMatchObject({
      scope: "user",
      projectId: null,
      tags: ["practice"],
    });
    const [prop] = await t.db
      .select()
      .from(proposals)
      .where(eq(proposals.sessionId, id));
    expect(prop?.projectId).toBeNull();
    // Session start in that folder still offers the practice learned there.
    const core = await call("GET", `/core?project=${encodeURIComponent(key)}`);
    expect(core.body.items.map((i: { id: string }) => i.id)).toContain(m?.id);
    expect(await listed()).not.toContain(key);
  });

  test("a practice records the session's project when it exists", async () => {
    const key = "github.com/acme/has-memories";
    await call("POST", "/memories", {
      scope: "project",
      project: { key },
      content: "This repo already holds a memory",
    });
    const p = await projectRow(key);
    const id = await upload(key, "a practice from a known repo");
    reply = JSON.stringify({
      memories: [{ ...practice, content: `${practice.content}, always` }],
    });
    await call("POST", `/sessions/${id}/extract`, {});
    const [prop] = await t.db
      .select()
      .from(proposals)
      .where(eq(proposals.sessionId, id));
    expect(prop?.projectId).toBe(p?.id);
  });

  test("nothing extracted: no project", async () => {
    const key = "path:/tmp/scratch-0001";
    const id = await upload(key, "nothing worth keeping");
    reply = JSON.stringify({ memories: [] });
    await call("POST", `/sessions/${id}/extract`, {});
    expect(await projectRow(key)).toBeUndefined();
  });
});

describe("AC1: the project list holds only projects with memories", () => {
  test("sessions alone don't list a project; its first memory does, with the session's time", async () => {
    const key = "github.com/acme/listed-later";
    await upload(key, "only a session so far");
    expect(await listed()).not.toContain(key);
    await call("POST", "/memories", {
      scope: "project",
      project: { key },
      content: "Listed once a memory lands",
    });
    expect(await listed()).toContain(key);
    // A newer session counts toward last active, read by key.
    const sid = await upload(key, "a later session");
    const later = new Date(Date.now() + 60_000);
    await t.db
      .update(sessions)
      .set({ createdAt: later })
      .where(eq(sessions.id, sid));
    const item = (
      (await call("GET", "/projects")).body.items as {
        key: string;
        lastActive: string;
      }[]
    ).find((p) => p.key === key);
    expect(item?.lastActive).toBe(later.toISOString());
  });
});

describe("AC6: sessions are listed by key", () => {
  test("sessions uploaded before the project existed are listed under it", async () => {
    const key = "github.com/acme/listed-sessions";
    const before = await upload(key, "uploaded before the project");
    reply = JSON.stringify({ memories: [fact] });
    await call("POST", `/sessions/${before}/extract`, {});
    expect(await projectRow(key)).toBeDefined();
    const after = await upload(key, "uploaded after the project");
    const r = await call("GET", `/sessions?project=${encodeURIComponent(key)}`);
    expect(r.body.items.map((s: { id: string }) => s.id)).toEqual(
      expect.arrayContaining([before, after]),
    );
    expect((await call("GET", `/sessions/${before}`)).body).toMatchObject({
      project: key,
    });
  });
});

describe("AC8: eval turns make no project", () => {
  test("turns for a new key are stored and listed, and the project waits for a memory", async () => {
    const key = "github.com/acme/eval-only";
    const pushed = await call("POST", "/evals/turns", {
      turns: [
        {
          project: { key },
          agentSessionId: "eval-ac8",
          turnIndex: 0,
          prompt: "p",
          reply: "r",
          injected: ["x"],
        },
      ],
    });
    expect(pushed.body).toEqual({ stored: 1 });
    expect(await projectRow(key)).toBeUndefined();
    const turns = async () =>
      (await call("GET", `/evals/turns?project=${encodeURIComponent(key)}`))
        .body.items as unknown[];
    expect(await turns()).toHaveLength(1);
    await call("POST", "/memories", {
      scope: "project",
      project: { key },
      content: "Now the project exists",
    });
    expect(await projectRow(key)).toBeDefined();
    expect(await turns()).toHaveLength(1);
  });
});

describe("AC7: the migration", () => {
  test("keeps sessions under their key and deletes projects that held only sessions", async () => {
    // Migrate a fresh database to just before 0023, add data in the old shape,
    // then run the rest.
    const adminUrl = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
    const name = `impression_test_${randomUUID().replaceAll("-", "")}`;
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    const admin = postgres(adminUrl);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const dir = await mkdtemp(join(tmpdir(), "impression-migrations-"));
    const { db, sql, close } = createDb(url.toString());
    try {
      await cp(MIGRATIONS_DIR, dir, { recursive: true });
      const journalPath = join(dir, "meta", "_journal.json");
      const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
        entries: { tag: string }[];
      };
      const at = journal.entries.findIndex(
        (e) => e.tag === "0023_project_keys",
      );
      expect(at).toBeGreaterThan(0);
      journal.entries = journal.entries.slice(0, at);
      await writeFile(journalPath, JSON.stringify(journal));
      await migrate(db, { migrationsFolder: dir });

      const [root] =
        await sql`INSERT INTO projects (key, name) VALUES ('path:/', '/') RETURNING id`;
      const [garden] =
        await sql`INSERT INTO projects (key, name) VALUES ('path:/home/tom/somewhere.garden', 'somewhere.garden') RETURNING id`;
      const [kept] =
        await sql`INSERT INTO projects (key, name) VALUES ('github.com/acme/kept', 'kept') RETURNING id`;
      const [served] =
        await sql`INSERT INTO projects (key, name) VALUES ('github.com/acme/practices', 'practices') RETURNING id`;
      for (const p of [root, garden, kept])
        await sql`INSERT INTO sessions (project_id, owner, transcript) VALUES (${p?.id}, 'tom', 'old session')`;
      await sql`INSERT INTO eval_turns (owner, project_id, agent_session_id, turn_index, prompt, reply) VALUES ('tom', ${garden?.id}, 'a', 0, 'p', 'r')`;
      await sql`INSERT INTO memories (scope, project_id, owner, content, author) VALUES ('project', ${kept?.id}, 'tom', 'kept fact', 'tom')`;
      // A practice's proposal names the project it came from, so that row stays.
      await sql`INSERT INTO proposals (project_id, content, scope, confidence) VALUES (${served?.id}, 'a practice', 'user', 0.9)`;

      await migrate(db, { migrationsFolder: MIGRATIONS_DIR });

      const keys = (await db.select({ key: projects.key }).from(projects))
        .map((p) => p.key)
        .sort();
      expect(keys).toEqual([
        "github.com/acme/kept",
        "github.com/acme/practices",
      ]);
      const rows = await db
        .select({ key: sessions.projectKey, transcript: sessions.transcript })
        .from(sessions);
      expect(rows.map((r) => r.key).sort()).toEqual([
        "github.com/acme/kept",
        "path:/",
        "path:/home/tom/somewhere.garden",
      ]);
      const turns = await sql`SELECT project_key FROM eval_turns`;
      expect(turns.map((r) => r.project_key)).toEqual([
        "path:/home/tom/somewhere.garden",
      ]);
    } finally {
      await close();
      await rm(dir, { recursive: true, force: true });
      await admin.unsafe(`DROP DATABASE ${name}`);
      await admin.end();
    }
  });
});
