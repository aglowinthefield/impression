import { randomUUID } from "node:crypto";
import { projectNameFromKey } from "@impression/shared";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import {
  apiTokens,
  conceptMemories,
  concepts,
  dreamRuns,
  evalTurns,
  memories,
  memoryEvents,
  memoryRatings,
  memoryServes,
  projects,
  proposals,
  sessions,
  usageEvents,
  users,
  webhookDeliveries,
  webhooks,
} from "./db/schema.js";
import type { CompleteRequest, LlmProvider } from "./providers/index.js";
import type { RepoAccess } from "./repo-access.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";
import { UsageRecorder } from "./usage.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The backfill model: answers with one memory, `next`, and can hold a call open. */
class StubModel implements LlmProvider {
  readonly provider = "anthropic" as const;
  readonly model = "claude-haiku-5-5";
  next = "A fact";
  private held: { started: () => void; gate: Promise<void> } | null = null;
  constructor(private usage: UsageRecorder) {}

  hold() {
    const started = deferred();
    const gate = deferred();
    this.held = { started: started.resolve, gate: gate.promise };
    return { started: started.promise, release: gate.resolve };
  }

  async complete(_req: CompleteRequest) {
    const held = this.held;
    this.held = null;
    const content = this.next;
    if (held) {
      held.started();
      await held.gate;
    }
    void this.usage.record({
      kind: "completion",
      provider: "anthropic",
      model: this.model,
      inputTokens: 1000,
      outputTokens: 100,
    });
    return JSON.stringify({
      memories: [{ kind: "fact", content, confidence: 0.9, anchors: [] }],
    });
  }
}

let t: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createApp>;
let model: StubModel;
let rabbit: string;
let gus: string;
const AGENT = "agent:rabbit";
const HEADER = "X-Impression-End-User";

beforeAll(async () => {
  t = await createTestDb();
  model = new StubModel(new UsageRecorder(t.db));
  const repoAccess = {
    reposFor: async () => new Map([["github.com/acme/app", 1]]),
  } as unknown as RepoAccess;
  app = createApp(
    t.db,
    { ...fakeProviders(), backfillLlm: model },
    {
      repoAccess,
    },
  );
  const [u] = await t.db
    .insert(users)
    .values({ githubId: 1, login: "gus" })
    .returning();
  rabbit = await createToken(t.db, "rabbit");
  gus = await createToken(t.db, "gus", { userId: u?.id, source: "web" });
});
afterAll(() => t.drop());

const call = (
  token: string,
  endUser: string | null,
  method: string,
  path: string,
  body?: unknown,
) =>
  app.request(`/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(endUser === null ? {} : { [HEADER]: endUser }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** A request on the rabbit token for `endUser`, or as the token itself with null. */
const as = (endUser: string | null) => ({
  call: (method: string, path: string, body?: unknown) =>
    call(rabbit, endUser, method, path, body),
  async json<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
  ) {
    const res = await call(rabbit, endUser, method, path, body);
    return { status: res.status, body: (await res.json()) as T };
  },
});

/** Uploads a conversation for an end user, and returns its session id. */
async function converse(endUser: string, transcript: string) {
  const r = await as(endUser).json<{ id: string }>("POST", "/sessions", {
    project: { key: AGENT },
    transcript,
    source: "backfill",
  });
  expect(r.status).toBe(201);
  return r.body.id;
}

/** Uploads a conversation, extracts `fact` from it, and returns the memory's id. */
async function remember(endUser: string, fact: string) {
  const id = await converse(endUser, `user: ${fact}`);
  model.next = fact;
  const r = await as(endUser).json("POST", `/sessions/${id}/extract`, {});
  expect(r).toMatchObject({ status: 200, body: { saved: 1 } });
  const [m] = await t.db
    .select({ id: memories.id })
    .from(memories)
    .where(eq(memories.sessionId, id));
  return m?.id as string;
}

async function teamMemory(content: string) {
  const r = await as(null).json<{ id: string }>("POST", "/memories", {
    scope: "project",
    project: { key: AGENT },
    content,
  });
  expect(r.status).toBe(201);
  const shared = await as(null).json("PATCH", `/memories/${r.body.id}`, {
    scope: "team",
  });
  expect(shared).toMatchObject({ status: 200, body: { scope: "team" } });
  return r.body.id;
}

const ids = (items: { id: string }[]) => items.map((i) => i.id);
const core = async (endUser: string | null) =>
  ids(
    (
      await as(endUser).json<{ items: { id: string }[] }>(
        "GET",
        `/core?project=${AGENT}`,
      )
    ).body.items,
  );
const search = async (endUser: string | null, query: string) =>
  ids(
    (
      await as(endUser).json<{ results: { id: string }[] }>("POST", "/search", {
        query,
        project: AGENT,
      })
    ).body.results,
  );
const list = async (endUser: string | null) =>
  ids(
    (await as(endUser).json<{ items: { id: string }[] }>("GET", "/memories"))
      .body.items,
  );

describe("end users of one token", () => {
  let ana: string;
  let ben: string;
  beforeAll(async () => {
    ana = await remember("ana", "Ana is vegetarian and likes zqkale");
    ben = await remember("ben", "Ben is vegetarian and likes zqbeets");
  });

  test("store under <token>/<id>, and never see each other's memories", async () => {
    const [m] = await t.db
      .select({ owner: memories.owner, scope: memories.scope })
      .from(memories)
      .where(eq(memories.id, ana));
    expect(m).toEqual({ owner: "rabbit/ana", scope: "project" });
    const [s] = await t.db
      .select({ owner: sessions.owner })
      .from(sessions)
      .where(eq(sessions.owner, "rabbit/ben"));
    expect(s?.owner).toBe("rabbit/ben");

    expect(await core("ana")).toContain(ana);
    expect(await core("ana")).not.toContain(ben);
    expect(await core("ben")).toContain(ben);
    expect(await core("ben")).not.toContain(ana);

    expect(await search("ana", "vegetarian")).toEqual([ana]);
    expect(await search("ben", "vegetarian")).toEqual([ben]);
    expect(await search("ana", "zqbeets")).toEqual([]);

    expect(await list("ana")).toEqual([ana]);
    expect(await list("ben")).toEqual([ben]);
    expect((await as("ana").call("GET", `/memories/${ben}`)).status).toBe(404);
    expect((await as("ben").call("GET", `/memories/${ana}`)).status).toBe(404);
    expect((await as("ana").call("GET", `/memories/${ana}`)).status).toBe(200);
  });

  test("the token itself sees neither end user's memories", async () => {
    expect(await list(null)).not.toContain(ana);
    expect(await core(null)).not.toContain(ben);
    expect((await as(null).call("GET", `/memories/${ana}`)).status).toBe(404);
  });

  test("an agent project is named for the part after agent:", async () => {
    expect(projectNameFromKey("agent:rabbit")).toBe("rabbit");
    const [p] = await t.db
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.key, AGENT));
    expect(p?.name).toBe("rabbit");
  });
});

describe("the end-user header", () => {
  test.each([
    ["empty", ""],
    ["with a slash", "a/b"],
    ["with a space", "a b"],
    ["non-ASCII", "zoë"],
    ["129 characters", "x".repeat(129)],
  ])(
    "refuses an id that is %s with a 400 naming the header, reading and writing nothing",
    async (_, id) => {
      const fresh = await createToken(t.db, "fresh");
      const res = await call(fresh, id, "POST", "/memories", {
        scope: "project",
        project: { key: AGENT },
        content: "zqrefused memory",
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(HEADER);
      const stored = await t.db
        .select()
        .from(memories)
        .where(sql`${memories.content} LIKE 'zqrefused%'`);
      expect(stored).toEqual([]);
      // The token wasn't even looked up, so its last use isn't recorded.
      const [tok] = await t.db
        .select({ lastUsedAt: apiTokens.lastUsedAt })
        .from(apiTokens)
        .where(
          and(
            eq(apiTokens.name, "fresh"),
            sql`${apiTokens.lastUsedAt} IS NOT NULL`,
          ),
        );
      expect(tok).toBeUndefined();
    },
  );

  test("accepts 128 letters, digits, dots, underscores, colons and dashes", async () => {
    const id = `a.b_c:d-9${"x".repeat(119)}`;
    expect(id).toHaveLength(128);
    expect(await as(id).json("GET", "/whoami")).toMatchObject({
      status: 200,
      body: { name: `rabbit/${id}` },
    });
  });

  test("without it a request acts as the token", async () => {
    expect(await as(null).json("GET", "/whoami")).toMatchObject({
      body: { name: "rabbit" },
    });
  });

  test("a GitHub sign-in token that sends it gets a 403", async () => {
    const res = await call(gus, "ana", "GET", "/memories");
    expect(res.status).toBe(403);
  });

  test("token:create refuses a name with a slash", async () => {
    await expect(createToken(t.db, "rabbit/ana")).rejects.toThrow(/\//);
    expect(
      await t.db
        .select()
        .from(apiTokens)
        .where(eq(apiTokens.name, "rabbit/ana")),
    ).toEqual([]);
  });

  test("a new token with a revoked token's name reaches the same end users", async () => {
    const old = await createToken(t.db, "otter");
    const r = await call(old, "olga", "POST", "/memories", {
      scope: "project",
      project: { key: "agent:otter" },
      content: "Olga keeps bees",
    });
    const { id } = (await r.json()) as { id: string };
    const [row] = await t.db
      .select({ id: apiTokens.id })
      .from(apiTokens)
      .where(eq(apiTokens.name, "otter"));
    expect(
      (await call(old, null, "POST", `/tokens/${row?.id}/revoke`)).status,
    ).toBe(200);
    expect((await call(old, "olga", "GET", "/memories")).status).toBe(401);

    const rotated = await createToken(t.db, "otter");
    const res = await call(rotated, "olga", "GET", `/memories/${id}`);
    expect(await res.json()).toMatchObject({ id, owner: "otter/olga" });
  });
});

describe("team memories and end users", () => {
  let team: string;
  let own: string;
  beforeAll(async () => {
    team = await teamMemory("Rabbit closes on Sundays zqteam");
    own = await remember("cara", "Cara works night shifts zqnight");
  });

  test("a team memory reaches every end user's session start and search", async () => {
    for (const who of ["ana", "ben"]) {
      expect(await core(who)).toContain(team);
      expect(await search(who, "Sundays zqteam")).toContain(team);
    }
    const serves = await t.db
      .selectDistinct({ principal: memoryServes.principal })
      .from(memoryServes)
      .where(eq(memoryServes.memoryId, team));
    expect(serves.map((s) => s.principal).sort()).toEqual(
      expect.arrayContaining(["rabbit/ana", "rabbit/ben"]),
    );
  });

  const snapshot = async (id: string) => {
    const [m] = await t.db.select().from(memories).where(eq(memories.id, id));
    const events = await t.db
      .select({ id: memoryEvents.id })
      .from(memoryEvents)
      .where(eq(memoryEvents.memoryId, id));
    return { m, events: events.length };
  };

  test("an end user can't create a team memory", async () => {
    const r = await as("cara").call("POST", "/memories", {
      scope: "team",
      project: { key: AGENT },
      content: "zqsneaky team memory",
    });
    expect(r.status).toBe(403);
    expect(
      await t.db
        .select()
        .from(memories)
        .where(sql`${memories.content} LIKE 'zqsneaky%'`),
    ).toEqual([]);
  });

  test("an end user's import that holds a team memory is refused whole", async () => {
    const memory = (scope: string, content: string) => ({
      id: randomUUID(),
      scope,
      project: scope === "user" ? null : AGENT,
      owner: "rabbit/cara",
      content,
      pathPrefix: null,
      tags: [],
      confidence: null,
      status: "active",
      staleReason: null,
      supersededBy: null,
      agent: null,
      anchors: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      checkedAt: null,
    });
    const send = (who: string | null, memories: unknown[]) =>
      as(who).call("POST", "/memories/import", {
        format: "impression-memories",
        version: 1,
        principal: "rabbit/cara",
        memories,
      });
    const landed = async () =>
      (
        await t.db
          .select({ content: memories.content })
          .from(memories)
          .where(sql`${memories.content} LIKE 'zqimport%'`)
      ).map((m) => m.content);
    const own = memory("project", "zqimport own");
    const res = await send("cara", [own, memory("team", "zqimport team")]);
    expect(res.status).toBe(403);
    expect(await landed()).toEqual([]);
    expect((await send("cara", [own])).status).toBe(200);
    expect(await landed()).toEqual(["zqimport own"]);
    // The agent's own token may, as it may share a memory.
    expect((await send(null, [memory("team", "zqimport team")])).status).toBe(
      200,
    );
  });

  test("an end user can't share their own memory with the team", async () => {
    const before = await snapshot(own);
    expect(
      (await as("cara").call("PATCH", `/memories/${own}`, { scope: "team" }))
        .status,
    ).toBe(403);
    expect(await snapshot(own)).toEqual(before);
  });

  const addedEvent = async () =>
    (
      await t.db
        .select({ id: memoryEvents.id })
        .from(memoryEvents)
        .where(
          and(eq(memoryEvents.memoryId, team), eq(memoryEvents.kind, "added")),
        )
    )[0]?.id;

  test.each([
    ["edit", "PATCH", "", { content: "Rabbit opens on Sundays" }],
    ["edit its tags", "PATCH", "", { tags: ["hours"] }],
    ["flag", "PUT", "/staleness", { stale: true, reason: "moved" }],
    ["clear", "PUT", "/staleness", { stale: false }],
    ["retire", "DELETE", "", undefined],
    ["delete", "DELETE", "?hard=true", undefined],
    [
      "recheck",
      "POST",
      "/recheck",
      {
        reason: "moved",
        commitSha: "abcdef1",
        files: [{ path: "a.ts", content: "x" }],
        checked: [],
      },
    ],
  ])("an end user can't %s a team memory", async (_, method, suffix, body) => {
    const before = await snapshot(team);
    const r = await as("cara").call(method, `/memories/${team}${suffix}`, body);
    expect(r.status).toBe(403);
    expect(await snapshot(team)).toEqual(before);
  });

  test("an end user can't undo a change to a team memory", async () => {
    const before = await snapshot(team);
    const r = await as("cara").call(
      "POST",
      `/activity/${await addedEvent()}/undo`,
    );
    expect(r.status).toBe(403);
    expect(await snapshot(team)).toEqual(before);
  });

  test("an end user's hook upload is refused, so their extractions run under the forget lock", async () => {
    const r = await as("cara").call("POST", "/sessions", {
      project: { key: AGENT },
      transcript: "user: hi",
    });
    expect(r.status).toBe(400);
  });
});

describe("agent projects and GitHub sign-in", () => {
  let team: string;
  beforeAll(async () => {
    team = await teamMemory("Rabbit ships orders on Mondays zqmonday");
  });

  test("a GitHub token can't upload to or write a memory in an agent project", async () => {
    const upload = await call(gus, null, "POST", "/sessions", {
      project: { key: AGENT },
      transcript: "user: hi",
      source: "backfill",
    });
    expect(upload.status).toBe(404);
    const write = await call(gus, null, "POST", "/memories", {
      scope: "project",
      project: { key: AGENT },
      content: "zqgus memory",
    });
    expect(write.status).toBe(404);
  });

  test("a GitHub token gets no memories from an agent project at session start or search", async () => {
    const coreRes = await call(gus, null, "GET", `/core?project=${AGENT}`);
    const coreIds = ids(
      ((await coreRes.json()) as { items: { id: string }[] }).items,
    );
    expect(coreIds).not.toContain(team);
    for (const project of [AGENT, undefined]) {
      const res = await call(gus, null, "POST", "/search", {
        query: "Mondays zqmonday",
        ...(project ? { project } : {}),
      });
      const found = ids(
        ((await res.json()) as { results: { id: string }[] }).results,
      );
      expect(found).not.toContain(team);
    }
  });
});

/** Every text, JSON and array column in the database whose value mentions `marker`. */
async function textMentioning(marker: string) {
  const cols = await t.db.execute<{
    table_name: string;
    column_name: string;
  }>(sql`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public'
      AND data_type IN ('text', 'character varying', 'jsonb', 'json', 'ARRAY', 'tsvector')`);
  expect(cols.length).toBeGreaterThan(20);
  const hits: string[] = [];
  for (const c of cols) {
    const [r] = await t.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM ${sql.identifier(c.table_name)} WHERE ${sql.identifier(c.column_name)}::text ILIKE ${`%${marker}%`}`,
    );
    if (r?.n) hits.push(`${c.table_name}.${c.column_name}`);
  }
  return hits;
}

describe("forget", () => {
  const owner = "rabbit/dora";
  let team: string;
  let other: string;

  beforeAll(async () => {
    team = await teamMemory("Rabbit restocks on Fridays zqfriday");
    other = await remember("eli", "Eli runs zqeli marathons too");
    const dora = as("dora");
    const extracted = await remember(
      "dora",
      "Dora trains for the zqdora marathon",
    );
    // A memory edited, then retired, so its events hold the text.
    const added = await dora.json<{ id: string }>("POST", "/memories", {
      scope: "project",
      project: { key: AGENT },
      content: "Dora likes zqdora oat milk",
      anchors: [{ path: "zqdora.md", commitSha: "abcdef1" }],
    });
    await dora.json("PATCH", `/memories/${added.body.id}`, {
      content: "Dora likes zqdora soy milk",
    });
    await dora.call("DELETE", `/memories/${added.body.id}`);
    const stale = await dora.json<{ id: string }>("POST", "/memories", {
      scope: "project",
      project: { key: AGENT },
      content: "Dora walks a zqdora greyhound",
    });
    await dora.call("PUT", `/memories/${stale.body.id}/staleness`, {
      stale: true,
      reason: "zqdora rehomed it",
    });
    const old = await dora.json<{ id: string }>("POST", "/memories", {
      scope: "user",
      content: "Dora lives in zqdora Leeds",
    });
    await t.db
      .update(memories)
      .set({ status: "superseded", supersededBy: extracted })
      .where(eq(memories.id, old.body.id));
    // Serves of her own memories and of the team one.
    await dora.call("GET", `/core?project=${AGENT}&session=zqdora-1`);
    await dora.call("POST", "/search", {
      query: "Fridays zqfriday",
      project: AGENT,
      session: "zqdora-2",
    });
    await dora.call("PUT", "/settings", { extractionFloor: 0.5 });
    // Rows saved by older servers must still be erased.
    await t.db.insert(memoryRatings).values([
      { owner, memoryId: extracted, rating: "good" },
      { owner, memoryId: team, rating: "junk" },
    ]);
    await t.db.insert(evalTurns).values({
      owner,
      projectKey: AGENT,
      agentSessionId: "zqdora-turns",
      turnIndex: 0,
      prompt: "how is my zqdora training going",
      reply: "zqdora is on track",
      injected: ["Dora trains for the zqdora marathon"],
    });
    const [p] = await t.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.key, AGENT));
    const projectId = p?.id as string;
    await t.db.insert(concepts).values({
      projectId,
      owner,
      name: "zqdora running",
      summary: "zqdora trains for marathons",
    });
    // A topic saved before the memory became private must go with its source.
    const [topic] = await t.db
      .insert(concepts)
      .values({
        projectId,
        owner: "rabbit",
        name: "Old topic",
        summary: "zqdora running",
      })
      .returning();
    await t.db
      .insert(conceptMemories)
      .values({ conceptId: topic!.id, memoryId: extracted });
    await t.db.insert(dreamRuns).values({
      projectId,
      owner,
      trigger: "manual",
      model: "x",
      error: "zqdora failed",
    });
    const [w] = await t.db
      .insert(webhooks)
      .values({
        owner,
        urlSealed: "sealed",
        urlHost: "zqdora.example",
        secretSealed: "sealed",
        events: ["saved"],
      })
      .returning();
    await t.db.insert(webhookDeliveries).values({
      webhookId: w?.id as string,
      type: "memory.saved",
      lastError: "zqdora",
    });
    // An unextracted conversation too.
    await converse("dora", "user: zqdora unextracted chat");
  });

  test("without the header it gets a 400", async () => {
    expect((await as(null).call("DELETE", "/end-user")).status).toBe(400);
  });

  test("deletes every row of the end user, counts each, and leaves no text of theirs", async () => {
    const teamBefore = await t.db
      .select()
      .from(memories)
      .where(eq(memories.id, team));
    const otherBefore = await t.db
      .select()
      .from(memories)
      .where(eq(memories.id, other));
    expect((await textMentioning("zqdora")).length).toBeGreaterThan(5);
    const [served] = await t.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM memory_serves
      WHERE principal = ${owner}
        OR memory_id IN (SELECT id FROM memories WHERE owner = ${owner})`);
    expect(served?.n).toBeGreaterThanOrEqual(2);

    const r = await as("dora").json("DELETE", "/end-user");
    expect(r).toEqual({
      status: 200,
      body: {
        memories: 4,
        sessions: 2,
        proposals: 1,
        serves: served?.n,
        ratings: 2,
        concepts: 1,
        dreamRuns: 1,
        evalTurns: 1,
        webhooks: 1,
        settings: 1,
      },
    });

    expect(await textMentioning("zqdora")).toEqual([]);
    const owned = await t.db.execute<{ t: string }>(sql`
      SELECT 'memories' AS t FROM memories WHERE owner = ${owner}
      UNION ALL SELECT 'sessions' FROM sessions WHERE owner = ${owner}
      UNION ALL SELECT 'serves' FROM memory_serves WHERE principal = ${owner}
      UNION ALL SELECT 'events' FROM memory_events WHERE principal = ${owner}
      UNION ALL SELECT 'ratings' FROM memory_ratings WHERE owner = ${owner}
      UNION ALL SELECT 'settings' FROM user_settings WHERE owner = ${owner}`);
    expect(owned).toEqual([]);

    // Usage stays, with the owner, model and tokens.
    const usage = await t.db
      .select({
        model: usageEvents.model,
        inputTokens: usageEvents.inputTokens,
      })
      .from(usageEvents)
      .where(eq(usageEvents.principal, owner));
    expect(usage[0]).toEqual({ model: "claude-haiku-5-5", inputTokens: 1000 });

    expect(
      await t.db.select().from(memories).where(eq(memories.id, team)),
    ).toEqual(teamBefore);
    expect(
      await t.db.select().from(memories).where(eq(memories.id, other)),
    ).toEqual(otherBefore);
    expect((await as("eli").call("GET", `/memories/${other}`)).status).toBe(
      200,
    );

    const log = await as("dora").json("GET", "/debug/requests");
    expect(JSON.stringify(log.body)).not.toContain("zqdora marathon");
  });

  test("a second forget returns every count at zero", async () => {
    expect(await as("dora").json("DELETE", "/end-user")).toEqual({
      status: 200,
      body: {
        memories: 0,
        sessions: 0,
        proposals: 0,
        serves: 0,
        ratings: 0,
        concepts: 0,
        dreamRuns: 0,
        evalTurns: 0,
        webhooks: 0,
        settings: 0,
      },
    });
  });
});

describe("forget during another memory change", () => {
  // The other request reaches the memory first. If forget has already locked a
  // proposal or an older memory, the two requests can end up waiting on each other.
  async function race(
    user: string,
    id: string,
    start: () => ReturnType<typeof call>,
  ) {
    const waiting = (n: number) =>
      vi.waitFor(async () => {
        const rows = await t.db.execute(sql`
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        expect(rows).toHaveLength(n);
      });
    const [change, forget] = await t.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM memories WHERE id = ${id} FOR UPDATE`);
      const change = start();
      await waiting(1);
      const forget = as(user).call("DELETE", "/end-user");
      await waiting(2);
      return [change, forget] as const;
    });
    expect((await forget).status).toBe(200);
    return (await change).status;
  }

  test("forget waits for hard delete before deleting the proposal", async () => {
    const user = "jo";
    const id = await remember(user, "Jo takes the ferry");
    const result = await race(user, id, () =>
      as(user).call("DELETE", `/memories/${id}?hard=true`),
    );
    expect(result).toBe(204);
    expect(
      await t.db
        .select()
        .from(proposals)
        .where(eq(proposals.content, "Jo takes the ferry")),
    ).toEqual([]);
  });

  test("forget waits for undo on the replacement before locking older memories", async () => {
    const user = "kay";
    const old = randomUUID();
    const replacement = randomUUID();
    const owner = `rabbit/${user}`;
    await t.db.insert(memories).values([
      {
        id: old,
        scope: "user",
        owner,
        author: owner,
        content: "Kay lives near the square",
        status: "superseded",
        supersededBy: replacement,
      },
      {
        id: replacement,
        scope: "user",
        owner,
        author: owner,
        content: "Kay moved to the riverbank",
      },
    ]);
    const [event] = await t.db
      .insert(memoryEvents)
      .values({ memoryId: old, kind: "rewritten", detail: { replacement } })
      .returning({ id: memoryEvents.id });
    const result = await race(user, replacement, () =>
      as(user).call("POST", `/activity/${event?.id}/undo`),
    );
    expect(result).toBe(200);
    expect(
      await t.db.select().from(memories).where(eq(memories.owner, owner)),
    ).toEqual([]);
  });
});

describe("forget during an extraction", () => {
  /**
   * Polls until a session on the test database waits on a lock matching `cond`.
   * Matched by the waiting session's database, since `transactionid` locks carry
   * none and would otherwise match other test files' waits on the same server.
   */
  async function untilWaiting(cond: ReturnType<typeof sql>) {
    for (let i = 0; i < 200; i++) {
      const [r] = await t.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_locks
        JOIN pg_stat_activity a USING (pid)
        WHERE NOT granted AND ${cond} AND a.datname = current_database()`);
      if (r?.n) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("no lock wait appeared");
  }

  const leftovers = async (owner: string) => ({
    memories: await t.db
      .select()
      .from(memories)
      .where(eq(memories.owner, owner)),
    sessions: await t.db
      .select()
      .from(sessions)
      .where(eq(sessions.owner, owner)),
    proposals: await t.db
      .select()
      .from(proposals)
      .where(sql`${proposals.content} LIKE 'zqrace%'`),
  });

  test("one writing when forget starts finishes first, and forget deletes what it wrote", async () => {
    const id = await converse("finn", "user: zqrace finn chat");
    model.next = "zqrace Finn plays chess";
    const held = model.hold();
    const extraction = as("finn").json("POST", `/sessions/${id}/extract`, {});
    await held.started;
    // Lock the conversation's row, so the extraction's write stops on it
    // after taking the per-person write lock.
    const side = postgres(t.url, { max: 1 });
    const blocker = deferred();
    const locked = deferred();
    const tx = side.begin(async (s) => {
      await s`SELECT id FROM sessions WHERE id = ${id} FOR UPDATE`;
      locked.resolve();
      await blocker.promise;
    });
    await locked.promise;
    held.release();
    await untilWaiting(sql`locktype = 'transactionid'`);

    const forget = as("finn").json("DELETE", "/end-user");
    await untilWaiting(sql`locktype = 'advisory'`);
    blocker.resolve();
    await tx;
    await side.end();

    expect(await extraction).toMatchObject({ status: 200, body: { saved: 1 } });
    expect(await forget).toMatchObject({
      status: 200,
      body: { memories: 1, sessions: 1, proposals: 1 },
    });
    expect(await leftovers("rabbit/finn")).toEqual({
      memories: [],
      sessions: [],
      proposals: [],
    });
  });

  test("one that reaches its write after forget finds its conversation gone and writes nothing", async () => {
    const id = await converse("gia", "user: zqrace gia chat");
    model.next = "zqrace Gia paints";
    const held = model.hold();
    const extraction = as("gia").json("POST", `/sessions/${id}/extract`, {});
    await held.started;
    expect(await as("gia").json("DELETE", "/end-user")).toMatchObject({
      status: 200,
      body: { memories: 0, sessions: 1 },
    });
    held.release();
    expect((await extraction).status).toBe(409);
    expect(await leftovers("rabbit/gia")).toEqual({
      memories: [],
      sessions: [],
      proposals: [],
    });
  });
});
