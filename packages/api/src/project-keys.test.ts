import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectNameFromKey, resolveProject } from "@impression/shared";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { acceptBacklog } from "./accept-backlog.js";
import { ADMIN_ACCESS } from "./access.js";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import { createDb, DEFAULT_DATABASE_URL } from "./db/client.js";
import { MIGRATIONS_DIR } from "./db/migrate.js";
import { memories, projects, proposals, sessions, users } from "./db/schema.js";
import { planMemory, storeMemory } from "./memories.js";
import { ReauthRequired } from "./repo-access.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createApp>;
let alice: string;
let bob: string;
/** GitHub-signed-in people, whose `path:` projects are their own. */
let carol: string;
let carolId: string;
let dave: string;
let providers: ReturnType<typeof fakeProviders>;
/** What extraction's model answers. */
let reply = "";
beforeAll(async () => {
  t = await createTestDb();
  providers = fakeProviders();
  providers.llm = {
    model: "fake",
    complete: async ({ system }) =>
      system?.includes("maintain a developer's project memory")
        ? '{"action":"add"}'
        : reply,
  };
  providers.backfillLlm = providers.llm;
  app = createApp(t.db, providers);
  alice = await createToken(t.db, "alice");
  bob = await createToken(t.db, "bob");
  const [c, d] = await t.db
    .insert(users)
    .values([
      { githubId: 9501, login: "carol" },
      { githubId: 9502, login: "dave" },
    ])
    .returning();
  carolId = c?.id as string;
  carol = await createToken(t.db, "carol", { userId: carolId });
  dave = await createToken(t.db, "dave", { userId: d?.id as string });
});
afterAll(() => t.drop());

const call = async (
  method: string,
  path: string,
  body?: unknown,
  token = alice,
) => {
  const res = await app.request(`/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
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
    project: { key, name: projectNameFromKey(key) },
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
    expect(projectNameFromKey("path:/")).toBe("/");
    expect(projectNameFromKey("path:/home/me/scratch")).toBe("scratch");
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

describe("AC3: a project's name is the CLI's for its key", () => {
  test("a GitHub key, a path: key and path:/ are named as resolveProject names them, whatever the upload sent", async () => {
    const repo = await mkdtemp(join(tmpdir(), "impression-parity-"));
    const plain = await mkdtemp(join(tmpdir(), "impression-parity-plain-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync(
        "git",
        ["remote", "add", "origin", "git@github.com:acme/Parity-Repo.git"],
        { cwd: repo },
      );
      const cli = [repo, plain, "/"].map((d) => resolveProject(d));
      expect(cli.map((c) => c.key)).toEqual([
        "github.com/acme/parity-repo",
        expect.stringMatching(/^path:\/.+impression-parity-plain-/),
        "path:/",
      ]);
      for (const [i, c] of cli.entries()) {
        const up = await call("POST", "/sessions", {
          project: { key: c.key, name: "a name the server keeps nowhere" },
          transcript: `parity session ${i}`,
        });
        expect(up.status).toBe(201);
        reply = JSON.stringify({
          memories: [{ ...fact, content: `${fact.content}, parity ${i}` }],
        });
        const ex = await call("POST", `/sessions/${up.body.id}/extract`, {});
        expect(ex.body).toMatchObject({ accepted: 1 });
        expect((await projectRow(c.key))?.name).toBe(c.name);
        expect(projectNameFromKey(c.key)).toBe(c.name);
      }
      expect(cli.map((c) => c.name)).toEqual([
        "parity-repo",
        plain.split("/").pop(),
        "/",
      ]);
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(plain, { recursive: true, force: true });
      // path:/ must stay project-less for the AC4 test below.
      const root = await projectRow("path:/");
      if (root) {
        await t.db.delete(memories).where(eq(memories.projectId, root.id));
        await t.db.delete(projects).where(eq(projects.id, root.id));
      }
    }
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

describe("AC4: undoing a practice-only backfill", () => {
  test("works by key when the project was never made", async () => {
    const key = "path:/home/me/backfill-practices";
    const up = await call("POST", "/sessions", {
      project: { key },
      transcript: "user: a backfilled piece\n\nassistant: ok",
      source: "backfill",
    });
    expect(up.status).toBe(201);
    reply = JSON.stringify({
      memories: [
        { ...practice, content: "Squash commits before merging a branch" },
      ],
    });
    const ex = await call("POST", `/sessions/${up.body.id}/extract`, {});
    expect(ex.status).toBe(200);
    expect(await projectRow(key)).toBeUndefined();
    const [m] = await t.db
      .select()
      .from(memories)
      .where(eq(memories.sessionId, up.body.id));
    expect(m).toMatchObject({ scope: "user", status: "active" });

    const path = `/backfill/undo?project=${encodeURIComponent(key)}`;
    // Someone with no sessions under the key has nothing there to undo.
    expect((await call("POST", path, undefined, bob)).status).toBe(404);
    expect(await call("POST", path)).toEqual({
      status: 200,
      body: { retired: 1 },
    });
    const [after] = await t.db
      .select()
      .from(memories)
      .where(eq(memories.id, m?.id as string));
    expect(after?.status).toBe("retired");
    expect(await projectRow(key)).toBeUndefined();
  });
});

describe("a new project and its first memory commit together", () => {
  test("a backfill aborted while embedding leaves no project", async () => {
    const slow = fakeProviders();
    const embed = slow.embeddings.embed.bind(slow.embeddings);
    slow.embeddings.embed = async (texts) => {
      await new Promise((r) => setTimeout(r, 300));
      return embed(texts);
    };
    slow.llm = providers.llm;
    slow.backfillLlm = providers.llm;
    const slowApp = createApp(t.db, slow, { backfillDeadlineMs: 100 });
    const req = async (path: string, body: unknown) =>
      slowApp.request(`/api${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${alice}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const key = "github.com/acme/aborted-backfill";
    const up = await req("/sessions", {
      project: { key },
      transcript: "user: a piece that runs out of time\n\nassistant: ok",
      source: "backfill",
    });
    expect(up.status).toBe(201);
    const { id } = (await up.json()) as { id: string };
    reply = JSON.stringify({
      memories: [{ ...fact, content: "Aborted pieces store nothing" }],
    });
    const ex = await req(`/sessions/${id}/extract`, {});
    expect(ex.status).toBe(502);
    expect(await projectRow(key)).toBeUndefined();
    expect(
      await t.db.select().from(memories).where(eq(memories.sessionId, id)),
    ).toEqual([]);
  });

  test("planning a memory makes no project; storing it makes both", async () => {
    const key = "github.com/acme/planned-first";
    const planned = await planMemory(
      t.db,
      providers,
      "alice",
      {
        scope: "project",
        project: { key },
        content: "Planned memories make no project",
        tags: [],
        dedup: true,
        anchors: [],
      },
      ADMIN_ACCESS(),
    );
    expect(await projectRow(key)).toBeUndefined();
    if (!("plan" in planned)) throw new Error("not planned");
    const stored = await storeMemory(t.db, providers, "alice", planned.plan);
    expect(stored.status).toBe(201);
    const p = await projectRow(key);
    expect(p).toMatchObject({ key, name: "planned-first" });
    const rows = await t.db
      .select()
      .from(memories)
      .where(eq(memories.projectId, p?.id as string));
    expect(rows).toHaveLength(1);
  });

  test("a first memory that fails to store takes its project with it", async () => {
    const key = "github.com/acme/failed-first";
    const planned = await planMemory(
      t.db,
      providers,
      "alice",
      {
        scope: "project",
        project: { key },
        content: "This memory names a session that doesn't exist",
        // No such session, so the memory's insert fails on its reference.
        sessionId: randomUUID(),
        tags: [],
        dedup: false,
        anchors: [],
      },
      ADMIN_ACCESS(),
    );
    if (!("plan" in planned)) throw new Error("not planned");
    await expect(
      storeMemory(t.db, providers, "alice", planned.plan),
    ).rejects.toThrow();
    expect(await projectRow(key)).toBeUndefined();
  });
});

describe("last active reads only the caller's sessions", () => {
  test("another person's session under the same path: key doesn't show in the list", async () => {
    const key = "path:/home/shared/scratch";
    const made = await call("POST", "/memories", {
      scope: "project",
      project: { key },
      content: "Alice keeps scratch notes here",
    });
    expect(made.status).toBe(201);
    const lastActive = async () =>
      (
        (await call("GET", "/projects")).body.items as {
          key: string;
          lastActive: string;
        }[]
      ).find((p) => p.key === key)?.lastActive;
    const before = await lastActive();
    expect(before).toBeDefined();
    const theirs = await call(
      "POST",
      "/sessions",
      { project: { key }, transcript: "bob works here too" },
      bob,
    );
    expect(theirs.status).toBe(201);
    await t.db
      .update(sessions)
      .set({ createdAt: new Date(Date.now() + 3_600_000) })
      .where(eq(sessions.id, theirs.body.id));
    expect(await lastActive()).toBe(before);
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

describe("a GitHub repo is one project whatever case its key is sent in", () => {
  test("sessions and memories sent as Acme/App and acme/app share one project", async () => {
    const key = "github.com/acme/case-twins";
    const session = await upload("github.com/Acme/Case-Twins", "mixed case");
    for (const [sent, content] of [
      ["github.com/ACME/case-twins", "Deploys go through make ship"],
      [key, "Migrations run on boot"],
    ] as const) {
      const r = await call("POST", "/memories", {
        scope: "project",
        project: { key: sent },
        content,
      });
      expect(r.status).toBe(201);
    }
    const rows = await t.db
      .select()
      .from(projects)
      .where(sql`lower(${projects.key}) = ${key}`);
    expect(rows.map((p) => p.key)).toEqual([key]);
    const listed = await call(
      "GET",
      `/sessions?project=${encodeURIComponent("github.com/Acme/Case-Twins")}`,
    );
    expect(listed.body.items.map((s: { id: string }) => s.id)).toEqual([
      session,
    ]);
    const found = await call(
      "GET",
      `/memories?scope=project&project=${encodeURIComponent("github.com/Acme/Case-Twins")}`,
    );
    expect(found.body.items).toHaveLength(2);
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
  test("keeps sessions and proposals under their key and deletes projects that held no memory", async () => {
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
      for (const p of [root, garden, kept, served])
        await sql`INSERT INTO sessions (project_id, owner, transcript) VALUES (${p?.id}, 'tom', 'old session')`;
      await sql`INSERT INTO eval_turns (owner, project_id, agent_session_id, turn_index, prompt, reply) VALUES ('tom', ${garden?.id}, 'a', 0, 'p', 'r')`;
      await sql`INSERT INTO memories (scope, project_id, owner, content, author) VALUES ('project', ${kept?.id}, 'tom', 'kept fact', 'tom')`;
      // A practice's proposal named the session's project. It no longer keeps
      // that project, which holds no memory, but remembers its key.
      await sql`INSERT INTO proposals (project_id, content, scope, confidence) VALUES (${served?.id}, 'a practice', 'user', 0.9)`;
      await sql`INSERT INTO proposals (project_id, content, scope, confidence) VALUES (${kept?.id}, 'a fact', 'project', 0.9)`;
      // A practice served at session start in / logged that project. The serve
      // stays, without it.
      const [practice] =
        await sql`INSERT INTO memories (scope, owner, content, author, tags) VALUES ('user', 'tom', 'a served practice', 'tom', '{practice}') RETURNING id`;
      await sql`INSERT INTO memory_serves (memory_id, project_id, principal, source) VALUES (${practice?.id}, ${root?.id}, 'tom', 'core')`;

      await migrate(db, { migrationsFolder: MIGRATIONS_DIR });

      const keys = (await db.select({ key: projects.key }).from(projects))
        .map((p) => p.key)
        .sort();
      expect(keys).toEqual(["github.com/acme/kept"]);
      const props =
        await sql`SELECT content, project_id, project_key FROM proposals ORDER BY content`;
      expect(props).toEqual([
        {
          content: "a fact",
          project_id: kept?.id,
          project_key: "github.com/acme/kept",
        },
        {
          content: "a practice",
          project_id: null,
          project_key: "github.com/acme/practices",
        },
      ]);
      const rows = await db
        .select({ key: sessions.projectKey, transcript: sessions.transcript })
        .from(sessions);
      expect(rows.map((r) => r.key).sort()).toEqual([
        "github.com/acme/kept",
        "github.com/acme/practices",
        "path:/",
        "path:/home/tom/somewhere.garden",
      ]);
      const serves = await sql`SELECT memory_id, project_id FROM memory_serves`;
      expect(serves).toEqual([{ memory_id: practice?.id, project_id: null }]);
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

describe("AC3: the server names every project it makes", () => {
  test("a name a client sends is ignored, in extraction, a new memory and a move", async () => {
    const own = "github.com/acme/named-own";
    const other = "github.com/acme/named-other";
    const up = await call("POST", "/sessions", {
      project: { key: own, name: "client-own" },
      transcript: "names from the client",
      commitSha: "abc1234",
      candidates: [
        { key: own, name: "client-own", edits: 1, reads: 0, files: [] },
        { key: other, name: "client-other", edits: 3, reads: 0, files: [] },
      ],
    });
    expect(up.status).toBe(201);
    reply = JSON.stringify({
      memories: [
        { ...fact, project: own, content: "Own repo builds with make" },
        { ...fact, project: other, content: "Other repo deploys with fly" },
      ],
    });
    const ex = await call("POST", `/sessions/${up.body.id}/extract`, {});
    expect(ex.body).toMatchObject({ accepted: 2 });
    expect((await projectRow(own))?.name).toBe("named-own");
    expect((await projectRow(other))?.name).toBe("named-other");

    const added = "github.com/acme/named-added";
    const r = await call("POST", "/memories", {
      scope: "project",
      project: { key: added, name: "client-added" },
      content: "Named by its key, not the client",
    });
    expect(r.status).toBe(201);
    expect((await projectRow(added))?.name).toBe("named-added");

    const moved = "github.com/acme/named-moved";
    const made = await call("POST", "/memories", {
      scope: "user",
      tags: ["practice"],
      content: "Practices moved into a new project name it by key",
    });
    const m = await call("PATCH", `/memories/${made.body.id}`, {
      tags: [],
      project: { key: moved, name: "client-moved" },
    });
    expect(m.status).toBe(200);
    expect((await projectRow(moved))?.name).toBe("named-moved");

    // An existing project keeps its name.
    await call("POST", "/memories", {
      scope: "project",
      project: { key: added, name: "a rename attempt" },
      content: "A second memory doesn't rename the project",
    });
    expect((await projectRow(added))?.name).toBe("named-added");
  });
});

describe("dedup sees a project made while a memory was planned", () => {
  test("two interleaved extractions of one fact for a new key store one memory", async () => {
    const key = "github.com/acme/raced-first";
    const content = "Raced extractions keep one copy of this fact";
    const gated = fakeProviders();
    gated.llm = providers.llm;
    gated.backfillLlm = providers.llm;
    // Both extractions resolve the key (no project yet) before either embeds,
    // and neither writes until both have planned.
    const waiting: (() => void)[] = [];
    const embed = gated.embeddings.embed.bind(gated.embeddings);
    gated.embeddings.embed = async (texts) => {
      if (texts[0] === content)
        await new Promise<void>((done) => {
          waiting.push(done);
          if (waiting.length === 2) for (const go of waiting) go();
        });
      return embed(texts);
    };
    const gatedApp = createApp(t.db, gated);
    const req = async (path: string, body: unknown) => {
      const res = await gatedApp.request(`/api${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${alice}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      return (await res.json()) as any;
    };
    const a = await upload(key, "first raced session");
    const b = await upload(key, "second raced session");
    reply = JSON.stringify({ memories: [{ ...fact, content }] });
    const [ra, rb] = await Promise.all([
      req(`/sessions/${a}/extract`, {}),
      req(`/sessions/${b}/extract`, {}),
    ]);
    expect(ra.accepted + rb.accepted).toBe(1);
    expect(ra.skippedDuplicates + rb.skippedDuplicates).toBe(1);
    const p = await projectRow(key);
    const rows = await t.db
      .select()
      .from(memories)
      .where(eq(memories.projectId, p?.id as string));
    expect(rows).toHaveLength(1);
  });
});

describe("AC4: undo by key doesn't depend on another person's project", () => {
  test("a practice-only backfill under a path: key someone else holds a project at", async () => {
    const key = "path:/srv/shared-checkout";
    const theirs = await call(
      "POST",
      "/memories",
      { scope: "project", project: { key }, content: "Dave's private note" },
      dave,
    );
    expect(theirs.status).toBe(201);
    const up = await call(
      "POST",
      "/sessions",
      {
        project: { key },
        transcript: "user: carol backfills here\n\nassistant: ok",
        source: "backfill",
      },
      carol,
    );
    expect(up.status).toBe(201);
    reply = JSON.stringify({
      memories: [{ ...practice, content: "Rebase onto main before pushing" }],
    });
    const ex = await call("POST", `/sessions/${up.body.id}/extract`, {}, carol);
    expect(ex.body).toMatchObject({ saved: 1 });
    const path = (k: string) =>
      `/backfill/undo?project=${encodeURIComponent(k)}`;
    expect(await call("POST", path(key), undefined, carol)).toEqual({
      status: 200,
      body: { retired: 1 },
    });
    // With no sessions there, the answer is the same as for a key nobody uses.
    const none = await call(
      "POST",
      path("path:/srv/nobody-here"),
      undefined,
      bob,
    );
    const held = await call(
      "POST",
      path(key),
      undefined,
      await createToken(t.db, "erin", {
        userId: (
          await t.db
            .insert(users)
            .values({ githubId: 9503, login: "erin" })
            .returning()
        )[0]?.id as string,
      }),
    );
    expect(held).toEqual(none);
    expect(held.status).toBe(404);
  });
});

describe("a reviewed rejection follows its project key", () => {
  test("a rejected fact stays out after its project is deleted and made again", async () => {
    const key = "github.com/acme/rejected-then-recreated";
    const content = "Releases are cut from the release branch";
    const first = await upload(key, "makes the project");
    reply = JSON.stringify({ memories: [{ ...fact, content: "warm up" }] });
    expect(
      (await call("POST", `/sessions/${first}/extract`, {})).body,
    ).toMatchObject({ accepted: 1 });
    const old = await projectRow(key);
    await t.db.insert(proposals).values({
      projectId: old?.id,
      projectKey: key,
      sessionId: first,
      content,
      confidence: 0.9,
      embedding: (await providers.embeddings.embed([content]))[0],
      status: "rejected",
      reviewedAt: new Date(),
    });
    // As 0023 does for a project with no memory: proposals keep only its key.
    await t.db
      .update(proposals)
      .set({ projectId: null })
      .where(eq(proposals.projectId, old?.id as string));
    await t.db
      .delete(memories)
      .where(eq(memories.projectId, old?.id as string));
    await t.db.delete(projects).where(eq(projects.id, old?.id as string));

    const again = await upload(key, "makes it again");
    reply = JSON.stringify({
      memories: [
        { ...fact, content: "warm up again" },
        { ...fact, content },
      ],
    });
    expect(
      (await call("POST", `/sessions/${again}/extract`, {})).body,
    ).toMatchObject({ accepted: 1, skippedRepeats: 1 });
    expect((await projectRow(key))?.id).not.toBe(old?.id);
  });
});

describe("memories/I2: a practice's fit reads only its owner's sessions", () => {
  test("citing someone else's session doesn't reveal that session's key", async () => {
    const key = "path:/home/bob/secret-project";
    const theirs = await upload(key, "bob's private session");
    await t.db
      .update(sessions)
      .set({ owner: "bob" })
      .where(eq(sessions.id, theirs));
    const made = await call("POST", "/memories", {
      scope: "user",
      tags: ["practice"],
      content: "A practice citing a session that isn't mine",
      sessionId: theirs,
    });
    expect(made.status).toBe(201);
    const core = await call("GET", `/core?project=${encodeURIComponent(key)}`);
    expect(core.body.items.map((i: { id: string }) => i.id)).not.toContain(
      made.body.id,
    );
  });
});

describe("memories/I7: a stuck first-memory proposal recovers into its own repo", () => {
  /** A session of carol's at `sessionKey`, and what a failed first write leaves:
   * a pending project proposal naming no project, only the repo extraction picked. */
  const stuck = async (sessionKey: string, projectKey: string) => {
    const up = await call(
      "POST",
      "/sessions",
      {
        project: { key: sessionKey },
        transcript: `a session in ${sessionKey}`,
      },
      carol,
    );
    expect(up.status).toBe(201);
    const [prop] = await t.db
      .insert(proposals)
      .values({
        projectId: null,
        projectKey,
        sessionId: up.body.id,
        content: `Stuck proposals for ${projectKey} land once the backlog runs`,
        scope: "project",
        confidence: 0.99,
      })
      .returning();
    return prop?.id as string;
  };
  const proposal = async (id: string) =>
    (await t.db.select().from(proposals).where(eq(proposals.id, id)))[0];
  const reaching = (...keys: string[]) => ({
    reposFor: async () => new Map(keys.map((key, i) => [key, i + 1])),
  });

  test("the backlog makes the project as its owner", async () => {
    const key = "path:/home/carol/stuck";
    const id = await stuck(key, key);
    const summary = await acceptBacklog(t.db, providers);
    expect(summary).toMatchObject({ created: 1, failed: 0, noAccess: 0 });
    const p = await projectRow(key);
    expect(p).toMatchObject({ key, name: "stuck", createdBy: carolId });
    const after = await proposal(id);
    expect(after?.status).toBe("accepted");
    const [m] = await t.db
      .select()
      .from(memories)
      .where(eq(memories.id, after?.memoryId as string));
    expect(m).toMatchObject({ projectId: p?.id, owner: "carol" });
  });

  test("a proposal extraction filed under another repo lands there, not in the session's", async () => {
    const sessionKey = "path:/home/carol/repo-a";
    const picked = "github.com/acme/repo-b";
    const id = await stuck(sessionKey, picked);
    const summary = await acceptBacklog(t.db, providers, {
      repoAccess: reaching(picked),
    });
    expect(summary).toMatchObject({ created: 1, noAccess: 0 });
    expect(await projectRow(sessionKey)).toBeUndefined();
    const b = await projectRow(picked);
    expect(b).toBeDefined();
    const [m] = await t.db
      .select()
      .from(memories)
      .where(eq(memories.id, (await proposal(id))?.memoryId as string));
    expect(m?.projectId).toBe(b?.id);
  });

  test("an owner who lost access to the repo is skipped and counted", async () => {
    const lost = "github.com/acme/repo-lost";
    const id = await stuck("path:/home/carol/repo-c", lost);
    const summary = await acceptBacklog(t.db, providers, {
      repoAccess: reaching(),
    });
    expect(summary).toMatchObject({ created: 0, noAccess: 1, failed: 0 });
    expect(await projectRow(lost)).toBeUndefined();
    expect(await proposal(id)).toMatchObject({
      status: "rejected",
      memoryId: null,
    });
  });

  test("without GitHub configured, a repo's proposal waits unchecked rather than being rejected", async () => {
    const repo = "github.com/acme/repo-unconfigured";
    const id = await stuck("path:/home/carol/repo-d", repo);
    try {
      const summary = await acceptBacklog(t.db, providers);
      expect(summary).toMatchObject({ created: 0, noAccess: 0, unchecked: 1 });
      expect(await proposal(id)).toMatchObject({ status: "pending" });
    } finally {
      await t.db.delete(proposals).where(eq(proposals.id, id));
    }
  });

  test("a lapsed sign-in leaves a repo's proposal unchecked and still accepts a practice", async () => {
    const repo = "github.com/acme/repo-lapsed";
    const factId = await stuck("path:/home/carol/repo-e", repo);
    const [prop] = await t.db
      .insert(proposals)
      .values({
        projectId: null,
        projectKey: repo,
        sessionId: (await proposal(factId))?.sessionId,
        content: "Write PR bodies for reviewers, not for the author",
        scope: "user",
        tags: ["practice"],
        confidence: 0.99,
      })
      .returning();
    const practiceId = prop?.id as string;
    try {
      const summary = await acceptBacklog(t.db, providers, {
        repoAccess: {
          reposFor: async () => {
            throw new ReauthRequired();
          },
        },
      });
      expect(summary).toMatchObject({ created: 1, noAccess: 0, unchecked: 1 });
      expect(await proposal(factId)).toMatchObject({ status: "pending" });
      expect(await proposal(practiceId)).toMatchObject({ status: "accepted" });
      expect(await projectRow(repo)).toBeUndefined();
    } finally {
      await t.db.delete(proposals).where(eq(proposals.id, factId));
    }
  });
});

describe("a practice moved into a new project, deleted mid-move", () => {
  test("leaves no project", async () => {
    const key = "github.com/acme/moved-then-deleted";
    const made = await call("POST", "/memories", {
      scope: "user",
      tags: ["practice"],
      content: "This practice is deleted while it moves",
    });
    expect(made.status).toBe(201);
    // Deletes the memory after the route reads it, just before its write.
    const racing = Object.create(t.db) as typeof t.db;
    racing.transaction = (async (work: never) => {
      await t.db.delete(memories).where(eq(memories.id, made.body.id));
      return t.db.transaction(work);
    }) as typeof t.db.transaction;
    const racingApp = createApp(racing, providers);
    const res = await racingApp.request(`/api/memories/${made.body.id}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${alice}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tags: [], project: { key } }),
    });
    expect(res.status).toBe(404);
    expect(await projectRow(key)).toBeUndefined();
  });
});
