import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import { memoryEvents, projects, sessions, users } from "./db/schema.js";
import { type EventActor, type EventKind, logEvent } from "./events.js";
import type { RepoAccess } from "./repo-access.js";
import { MORE_CAP } from "./changes.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createApp>;
beforeAll(async () => {
  t = await createTestDb();
  app = createApp(t.db, fakeProviders());
});
afterAll(() => t.drop());

const project = { key: "github.com/acme/changes" };

interface Changes {
  items: Record<string, unknown>[];
  more: number;
  cursor: string;
}

const call = (
  tok: string,
  method: string,
  path: string,
  body?: unknown,
  via = app,
) =>
  via.request(`/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${tok}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** A memory made through the API, as a person makes one. */
const add = async (
  tok: string,
  content: string,
  extra: Record<string, unknown> = {},
  via = app,
) => {
  const res = await call(
    tok,
    "POST",
    "/memories",
    { scope: "project", project, content, dedup: false, ...extra },
    via,
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
};

/** An event as extraction or the staleness check records it. */
const event = (
  memoryId: string,
  kind: EventKind,
  actor: EventActor,
  principal: string,
  detail: Record<string, unknown> = {},
  sessionId: string | null = null,
) => logEvent(t.db, memoryId, kind, { actor, principal, sessionId }, detail);

const core = async (
  tok: string,
  since?: string,
  key = project.key,
  via = app,
) => {
  const qs = new URLSearchParams({ project: key });
  if (since) qs.set("changesSince", since);
  const res = await call(tok, "GET", `/core?${qs}`, undefined, via);
  expect(res.status).toBe(200);
  return ((await res.json()) as { changes?: Changes }).changes;
};

const search = async (tok: string, since?: string) => {
  const res = await call(tok, "POST", "/search", {
    query: "anything at all",
    project: project.key,
    source: "prompt",
    ...(since === undefined ? {} : { changesSince: since }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { changes?: Changes }).changes;
};

/** A fresh person, so each test sees only its own events. */
let n = 0;
const person = async () => {
  const name = `p${++n}`;
  return { name, tok: await createToken(t.db, name) };
};

const session = async (
  owner: string,
  source: "hook" | "backfill",
  key = project.key,
) => {
  const [s] = await t.db
    .insert(sessions)
    .values({
      projectKey: key,
      owner,
      transcript: "",
      source,
    })
    .returning();
  return s?.id as string;
};

describe("changesSince on session start and search", () => {
  test("left out, no changes field; a malformed cursor is ignored", async () => {
    const { tok } = await person();
    expect(await core(tok)).toBeUndefined();
    expect(await search(tok)).toBeUndefined();
    expect(await core(tok, "yesterday|nope")).toBeUndefined();
    expect(
      await core(
        tok,
        "2026-99-99T00:00:00.000000Z|00000000-0000-0000-0000-000000000000",
      ),
    ).toBeUndefined();
  });

  test('"now" shows nothing from before and gives a cursor after it', async () => {
    const { name, tok } = await person();
    // No events yet: the cursor is taken from the clock.
    const empty = await core(tok, "now");
    expect(empty?.items).toEqual([]);
    expect(empty?.more).toBe(0);
    expect(empty?.cursor).toMatch(/^\d{4}-.+Z\|[0-9a-f-]{36}$/);

    const id = await add(tok, "Old memory");
    await event(id, "extracted", "extraction", name);
    const now = await search(tok, "now");
    expect(now).toEqual({ items: [], more: 0, cursor: now?.cursor });
    expect(await core(tok, now?.cursor)).toEqual({
      items: [],
      more: 0,
      cursor: now?.cursor,
    });
    // A cursor from the clock still finds a change made after it.
    const { name: n2, tok: t2 } = await person();
    const clock = (await core(t2, "now"))?.cursor as string;
    const id2 = await add(t2, "Made after the clock cursor");
    await event(id2, "extracted", "extraction", n2);
    expect((await core(t2, clock))?.items).toEqual([
      { kind: "saved", content: "Made after the clock cursor" },
    ]);
  });

  test("each kind extraction and the check make, oldest first; kept shows nothing", async () => {
    const { name, tok } = await person();
    const start = (await core(tok, "now"))?.cursor as string;

    const saved = await add(tok, "Use pnpm");
    await event(saved, "extracted", "extraction", name);
    const merged = await add(tok, "Run tests with vitest, in watch mode");
    await event(merged, "merged", "extraction", name, {
      before: "Run tests with vitest",
      after: "Run tests with vitest, in watch mode",
    });
    const old = await add(tok, "Deploy with fly deploy");
    const fresh = await add(tok, "Deploy from CI on merge");
    await event(fresh, "superseded", "extraction", name, {
      replaced: [
        { id: old, content: "Deploy with fly deploy", status: "active" },
      ],
    });
    const first = await core(tok, start);
    expect(first?.items).toEqual([
      { kind: "saved", content: "Use pnpm" },
      {
        kind: "updated",
        content: "Run tests with vitest, in watch mode",
        previous: "Run tests with vitest",
      },
      {
        kind: "updated",
        content: "Deploy from CI on merge",
        previous: "Deploy with fly deploy",
      },
    ]);
    expect(first?.more).toBe(0);

    const kept = await add(tok, "The API listens on 3000");
    await event(kept, "kept", "check", name, {
      commitSha: "abcdef1234567",
      files: ["src/index.ts"],
    });
    const rewritten = await add(tok, "The API reads PORT");
    // The replacement as stored, after scrubbing; the event keeps the model's raw text.
    const replacement = await add(tok, "The API reads PORT, default 8080");
    await event(rewritten, "rewritten", "check", name, {
      commitSha: "abcdef1234567",
      files: ["src/index.ts", "src/config.ts", "README.md"],
      before: "The API reads PORT",
      after: "The API reads PORT, default 8080, token sk-raw",
      content: "The API reads PORT, default 8080, token sk-raw",
      replacement,
    });
    const retired = await add(tok, "Auth lives in auth.js");
    await event(retired, "retired", "check", name, {
      commitSha: "0123456789abc",
      files: ["src/auth.js"],
    });
    const second = await search(tok, first?.cursor);
    expect(second?.items).toEqual([
      {
        kind: "updated",
        content: "The API reads PORT, default 8080",
        previous: "The API reads PORT",
        file: "src/index.ts",
        files: 3,
        commit: "abcdef1234567",
      },
      {
        kind: "retired",
        content: "Auth lives in auth.js",
        file: "src/auth.js",
        files: 1,
        commit: "0123456789abc",
      },
    ]);
    expect(await core(tok, second?.cursor)).toEqual({
      items: [],
      more: 0,
      cursor: second?.cursor,
    });
  });

  test("hand-made and undone changes show nothing", async () => {
    const { name, tok } = await person();
    const start = (await core(tok, "now"))?.cursor as string;
    const id = await add(tok, "Written by hand");
    await call(tok, "PATCH", `/memories/${id}`, { content: "Edited by hand" });
    await call(tok, "DELETE", `/memories/${id}`);
    const undone = await add(tok, "Extracted, then undone");
    const e = await event(undone, "extracted", "extraction", name);
    await t.db
      .update(memoryEvents)
      .set({ undoneBy: e })
      .where(eq(memoryEvents.id, e));
    // A person's hand-made change logged as theirs, even of a kind extraction makes.
    await event(id, "merged", "person", name, { before: "a", after: "b" });
    expect((await core(tok, start))?.items).toEqual([]);
  });

  test("changes from a backfill session show nothing; from an agent's session they show", async () => {
    const { name, tok } = await person();
    const start = (await core(tok, "now"))?.cursor as string;
    const back = await add(tok, "From a backfill");
    await event(
      back,
      "extracted",
      "extraction",
      name,
      {},
      await session(name, "backfill"),
    );
    const live = await add(tok, "From a live session");
    await event(
      live,
      "extracted",
      "extraction",
      name,
      {},
      await session(name, "hook"),
    );
    expect((await core(tok, start))?.items).toEqual([
      { kind: "saved", content: "From a live session" },
    ]);
  });

  test("other people's changes show nothing, even in the same repo", async () => {
    const me = await person();
    const other = await person();
    const start = (await core(me.tok, "now"))?.cursor as string;
    const theirs = await add(other.tok, "Someone else's memory");
    await event(theirs, "extracted", "extraction", other.name);
    const team = await add(other.tok, "Someone else's team memory");
    const shared = await call(other.tok, "PATCH", `/memories/${team}`, {
      scope: "team",
    });
    expect(shared.status).toBe(200);
    await event(team, "extracted", "extraction", other.name);
    expect((await core(me.tok, start))?.items).toEqual([]);
  });

  test("only this repo's memories, and practices only in the repo whose session changed them", async () => {
    const { name, tok } = await person();
    const other = "github.com/acme/other";
    const start = (await core(tok, "now"))?.cursor as string;
    const otherStart = (await core(tok, "now", other))?.cursor as string;
    const elsewhere = await add(tok, "About another repo", {
      project: { key: other },
    });
    await event(elsewhere, "extracted", "extraction", name);
    const practice = (content: string) =>
      add(tok, content, {
        scope: "user",
        project: undefined,
        tags: ["practice"],
      });
    const here = await practice("Open a PR instead of pushing to main");
    await event(
      here,
      "extracted",
      "extraction",
      name,
      {},
      await session(name, "hook"),
    );
    const there = await practice("Squash before merging");
    await event(
      there,
      "extracted",
      "extraction",
      name,
      {},
      await session(name, "hook", other),
    );
    const nowhere = await practice("Write the test first");
    await event(nowhere, "extracted", "extraction", name);
    // The staleness check records no repo, so a practice's check events stay out.
    await event(here, "retired", "check", name, {
      commitSha: "abcdef1234567",
      files: ["src/a.ts"],
    });
    const plain = await add(tok, "A user memory that isn't a practice", {
      scope: "user",
      project: undefined,
    });
    await event(plain, "extracted", "extraction", name);
    expect((await core(tok, start))?.items).toEqual([
      { kind: "saved", content: "Open a PR instead of pushing to main" },
    ]);
    expect((await core(tok, otherStart, other))?.items).toEqual([
      { kind: "saved", content: "About another repo" },
      { kind: "saved", content: "Squash before merging" },
    ]);
  });

  test("a practice from a session in a repo with no project shows there", async () => {
    const { name, tok } = await person();
    const bare = "github.com/acme/practices-only-changes";
    const start = (await core(tok, "now", bare))?.cursor as string;
    const made = await add(tok, "Rebase before opening a PR", {
      scope: "user",
      project: undefined,
      tags: ["practice"],
    });
    await event(
      made,
      "extracted",
      "extraction",
      name,
      {},
      await session(name, "hook", bare),
    );
    expect((await core(tok, start, bare))?.items).toEqual([
      { kind: "saved", content: "Rebase before opening a PR" },
    ]);
  });

  test("a practice citing another person's session doesn't show in that session's repo", async () => {
    const me = await person();
    const other = await person();
    const secret = "github.com/acme/someone-elses-repo";
    const theirs = await session(other.name, "hook", secret);
    const start = (await core(me.tok, "now", secret))?.cursor as string;
    // A caller may name any session id when they add a memory.
    await add(me.tok, "Probe for a session's repo", {
      scope: "user",
      project: undefined,
      tags: ["practice"],
      agent: "extraction",
      sessionId: theirs,
    });
    expect((await core(me.tok, start, secret))?.items).toEqual([]);
  });

  test("a rewrite whose replacement the person can't see, or that is gone, shows nothing", async () => {
    const { name, tok } = await person();
    const other = await person();
    const start = (await core(tok, "now"))?.cursor as string;
    const old = await add(tok, "The API reads PORT");
    const hidden = await add(other.tok, "Someone else's private memory");
    await event(old, "rewritten", "check", name, {
      before: "The API reads PORT",
      after: "x",
      replacement: hidden,
    });
    const gone = await add(tok, "The API listens on 3000");
    await event(gone, "rewritten", "check", name, {
      before: "The API listens on 3000",
      after: "y",
      replacement: "00000000-0000-0000-0000-000000000001",
    });
    await event(gone, "rewritten", "check", name, { before: "z", after: "y" });
    expect(await core(tok, start)).toEqual({
      items: [],
      more: 0,
      cursor: start,
    });
  });

  test("a memory the person can no longer see shows nothing, nor replaced text they can't see", async () => {
    await t.db
      .update(projects)
      .set({ repoId: 1 })
      .where(eq(projects.key, project.key));
    const repos = new Set([project.key]);
    const gated = createApp(t.db, fakeProviders(), {
      repoAccess: {
        reposFor: async () => new Map([...repos].map((key) => [key, 1])),
      } as unknown as RepoAccess,
    });
    const [u] = await t.db
      .insert(users)
      .values({ githubId: 4242, login: "gwen" })
      .returning();
    const tok = await createToken(t.db, "gwen", { userId: u?.id });
    const start = (await core(tok, "now", project.key, gated))
      ?.cursor as string;
    const id = await add(tok, "Gwen's memory in the repo", {}, gated);
    await event(id, "extracted", "extraction", "gwen");
    // Replaced text from a teammate's memory Gwen can't see stays out.
    const other = await person();
    const hidden = await add(other.tok, "Someone else's private memory");
    const fresh = await add(tok, "Gwen's newer memory", {}, gated);
    await event(fresh, "superseded", "extraction", "gwen", {
      replaced: [
        {
          id: hidden,
          content: "Someone else's private memory",
          status: "active",
        },
      ],
    });
    expect((await core(tok, start, project.key, gated))?.items).toEqual([
      { kind: "saved", content: "Gwen's memory in the repo" },
      { kind: "updated", content: "Gwen's newer memory" },
    ]);
    repos.clear();
    expect((await core(tok, start, project.key, gated))?.items).toEqual([]);
  });

  test("more than 3: three lines, a count, and a cursor past all of them", async () => {
    const { name, tok } = await person();
    const start = (await core(tok, "now"))?.cursor as string;
    for (let i = 1; i <= 5; i++) {
      const id = await add(tok, `Memory ${i}`);
      await event(id, "extracted", "extraction", name);
    }
    const r = await core(tok, start);
    expect(r?.items.map((i) => i.content)).toEqual([
      "Memory 1",
      "Memory 2",
      "Memory 3",
    ]);
    expect(r?.more).toBe(2);
    expect(await search(tok, r?.cursor)).toEqual({
      items: [],
      more: 0,
      cursor: r?.cursor,
    });
  });

  test(`"more" counts at most ${MORE_CAP}, and the cursor still skips past all of them`, async () => {
    const { name, tok } = await person();
    const start = (await core(tok, "now"))?.cursor as string;
    const total = 3 + MORE_CAP + 2;
    const ids = await Promise.all(
      Array.from({ length: total }, (_, i) => add(tok, `Memory ${i}`)),
    );
    for (const id of ids) await event(id, "extracted", "extraction", name);
    const r = await core(tok, start);
    expect(r?.items).toHaveLength(3);
    expect(r?.more).toBe(MORE_CAP);
    expect(await core(tok, r?.cursor)).toEqual({
      items: [],
      more: 0,
      cursor: r?.cursor,
    });
  });

  test("a slow changes query doesn't hold up the memories: the response goes without it", async () => {
    const { name, tok } = await person();
    const start = (await core(tok, "now"))?.cursor as string;
    const id = await add(tok, "Deploys go through CI");
    await event(id, "extracted", "extraction", name);
    // Another connection holds memory_events, so the changes query can't finish.
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    const holder = t.sql.begin(async (tx) => {
      await tx`LOCK TABLE memory_events IN ACCESS EXCLUSIVE MODE`;
      locked();
      await released;
    });
    await isLocked;
    // Both answers come back while the lock is still held: they never waited on it.
    try {
      const res = await call(tok, "POST", "/search", {
        query: "Deploys go through CI",
        project: project.key,
        source: "prompt",
        changesSince: start,
      });
      const body = (await res.json()) as {
        results: { content: string }[];
        changes?: unknown;
      };
      expect(body.results.map((m) => m.content)).toContain(
        "Deploys go through CI",
      );
      expect(body.changes).toBeUndefined();
      const res2 = await call(
        tok,
        "GET",
        `/core?${new URLSearchParams({ project: project.key, changesSince: start })}`,
      );
      const core2 = (await res2.json()) as {
        items: { content: string }[];
        changes?: unknown;
      };
      expect(core2.items.map((m) => m.content)).toContain(
        "Deploys go through CI",
      );
      expect(core2.changes).toBeUndefined();
    } finally {
      release();
      await holder;
    }
    // Once the table is free the change is still there to show.
    expect((await core(tok, start))?.items).toEqual([
      { kind: "saved", content: "Deploys go through CI" },
    ]);
  });
});
