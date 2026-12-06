import { and, eq, inArray, sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import {
  anchors,
  memories,
  projects,
  sessions,
  usageEvents,
} from "./db/schema.js";
import { dueDreams } from "./dream-schedule.js";
import {
  CONVERSATION_SYSTEM,
  PROJECTS_SYSTEM,
  projectTargets,
} from "./extract.js";
import type { CompleteRequest, LlmProvider } from "./providers/index.js";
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

/**
 * The extraction model: replies with `reply`, records each request, and can
 * fail its next call or hold it open.
 */
class StubModel implements LlmProvider {
  readonly provider = "anthropic" as const;
  readonly model = "claude-haiku-5-5";
  requests: CompleteRequest[] = [];
  reply: unknown[] = [];
  fail = false;
  private held: { started: () => void; gate: Promise<void> } | null = null;
  constructor(private usage: UsageRecorder) {}

  hold() {
    const started = deferred();
    const gate = deferred();
    this.held = { started: started.resolve, gate: gate.promise };
    return { started: started.promise, release: gate.resolve };
  }

  async complete(req: CompleteRequest) {
    this.requests.push(req);
    const held = this.held;
    this.held = null;
    const reply = this.reply;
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
    if (this.fail) {
      this.fail = false;
      throw new Error("model unavailable");
    }
    return JSON.stringify({ memories: reply });
  }
}

/**
 * The dedup model: a new memory with `zqlyon` supersedes the candidate that has
 * it, one with `zqoat` merges into the candidate that has it, and anything else
 * is added.
 */
const dedup: LlmProvider = {
  model: "fake",
  async complete({ prompt }) {
    const [, existing = "", added = ""] =
      prompt.match(
        /^Existing memories:\n([\s\S]*)\n\nNew memory:\n([\s\S]*)$/,
      ) ?? [];
    const id = (word: string) =>
      existing
        .split("\n")
        .find((l) => l.includes(word))
        ?.match(/^\[([^\]]+)\]/)?.[1];
    if (added.includes("zqlyon") && id("zqlyon"))
      return JSON.stringify({ action: "supersede", ids: [id("zqlyon")] });
    if (added.includes("zqoat") && id("zqoat"))
      return JSON.stringify({
        action: "duplicate",
        id: id("zqoat"),
        merged: added,
      });
    return JSON.stringify({ action: "add" });
  },
};

let t: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createApp>;
let model: StubModel;
let rabbit: string;
const AGENT = "agent:rabbit";
const HEADER = "X-Impression-End-User";

beforeAll(async () => {
  t = await createTestDb();
  model = new StubModel(new UsageRecorder(t.db));
  // The instance's backfill budget is above $1, so the end user's own cap is what stops them.
  app = createApp(
    t.db,
    { ...fakeProviders(), llm: dedup, backfillLlm: model },
    { backfillBudgetUsd: 10 },
  );
  rabbit = await createToken(t.db, "rabbit");
});
afterAll(() => t.drop());
beforeEach(() => {
  model.requests = [];
  model.reply = [];
  model.fail = false;
});

async function call<T = Record<string, unknown>>(
  endUser: string | null,
  method: string,
  path: string,
  body?: unknown,
) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${rabbit}`,
      "content-type": "application/json",
      ...(endUser === null ? {} : { [HEADER]: endUser }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
}

type Upload = { id: string; extractedAt: string | null; duplicate?: true };

const upload = (endUser: string, transcript: string, extra = {}) =>
  call<Upload>(endUser, "POST", "/sessions", {
    project: { key: AGENT },
    transcript,
    source: "backfill",
    ...extra,
  });

type Listed = {
  id: string;
  content: string;
  confidence: number;
  replaces: string | null;
};
type Extraction = {
  saved: number;
  updated: number;
  memories: Listed[];
  alreadyExtracted?: true;
  error?: string;
  spentUsd?: number;
  budgetUsd?: number;
};

const extract = (endUser: string, id: string) =>
  call<Extraction>(endUser, "POST", `/sessions/${id}/extract`, {});

/** Uploads a conversation whose extraction the model answers with `reply`, and extracts it. */
async function converse(endUser: string, transcript: string, reply: unknown[]) {
  const up = await upload(endUser, transcript);
  expect(up.status).toBe(201);
  model.reply = reply;
  const res = await extract(endUser, up.body.id);
  expect(res.status).toBe(200);
  return { id: up.body.id, res: res.body };
}

const fact = (content: string, extra = {}) => ({
  kind: "fact",
  content,
  confidence: 0.9,
  anchors: [],
  ...extra,
});

const fromSession = (sessionId: string) =>
  t.db.select().from(memories).where(eq(memories.sessionId, sessionId));

const piece = async (id: string) =>
  (await t.db.select().from(sessions).where(eq(sessions.id, id)))[0];

describe("the conversation instructions", () => {
  test("extraction sends the conversation prompt and drops a practice and an anchor", async () => {
    // A commit would keep a coding session's anchors; a conversation still has none.
    const up = await upload(
      "ana",
      "user: I'm vegetarian, and always answer me in French",
      { commitSha: "a".repeat(40) },
    );
    expect(up.status).toBe(201);
    model.reply = [
      fact("Is vegetarian zqveg", {
        anchors: [{ path: "src/diet.ts", symbol: "veg" }],
      }),
      {
        kind: "practice",
        otherRepos: true,
        content: "Always answer in French zqfrench",
        confidence: 0.9,
      },
    ];
    expect((await extract("ana", up.body.id)).status).toBe(200);
    expect(model.requests).toHaveLength(1);
    const [req] = model.requests;
    expect(req?.system).toBe(CONVERSATION_SYSTEM);
    expect(req?.prompt).toContain("I'm vegetarian");

    const saved = await fromSession(up.body.id);
    expect(saved.map((m) => m.content)).toEqual(["Is vegetarian zqveg"]);
    expect(saved.some((m) => m.tags.includes("practice"))).toBe(false);
    const anchored = await t.db
      .select()
      .from(anchors)
      .where(
        inArray(
          anchors.memoryId,
          saved.map((m) => m.id),
        ),
      );
    expect(anchored).toEqual([]);
  });
});

describe("where an end user's memories land", () => {
  test("every memory is the end user's own, in the uploaded agent project, whatever else the upload names", async () => {
    const up = await upload("ben", "user: I keep bees and plan to sell honey", {
      candidates: [
        { key: "agent:other", edits: 9, reads: 0, files: [] },
        { key: "github.com/acme/app", edits: 9, reads: 0, files: [] },
      ],
    });
    expect(up.status).toBe(201);
    model.reply = [
      fact("Keeps bees zqbees", { project: "agent:other" }),
      fact("Plans to sell honey zqhoney", { project: "github.com/acme/app" }),
      {
        kind: "practice",
        otherRepos: true,
        content: "Wants short answers zqshort",
        confidence: 0.9,
      },
    ];
    const res = await extract("ben", up.body.id);
    expect(res).toMatchObject({ status: 200, body: { saved: 2 } });
    // The prompt offers no other project to pick.
    expect(model.requests[0]?.system).not.toContain(PROJECTS_SYSTEM);
    expect(model.requests[0]?.prompt).not.toContain("agent:other");

    const [agent] = await t.db
      .select()
      .from(projects)
      .where(eq(projects.key, AGENT));
    const saved = await fromSession(up.body.id);
    expect(saved).toHaveLength(2);
    for (const m of saved)
      expect(m).toMatchObject({
        owner: "rabbit/ben",
        projectId: agent?.id,
        scope: "project",
      });
    const others = await t.db
      .select()
      .from(projects)
      .where(inArray(projects.key, ["agent:other", "github.com/acme/app"]));
    expect(others).toEqual([]);
    // Nothing extraction wrote for any end user is team- or user-scoped.
    const wide = await t.db
      .select({ id: memories.id })
      .from(memories)
      .where(
        and(
          eq(memories.agent, "extraction"),
          inArray(memories.scope, ["team", "user"]),
        ),
      );
    expect(wide).toEqual([]);
  });

  test("a coding session that names an agent project can't file a memory there", () => {
    const targets = projectTargets({
      sessionId: "s",
      projectId: null,
      projectKey: "github.com/acme/app",
      owner: "rabbit",
      commitSha: null,
      transcript: "t",
      candidates: [
        { key: AGENT, edits: 9, reads: 0, files: [] },
        { key: "github.com/acme/lib", edits: 1, reads: 0, files: [] },
      ],
    });
    expect(targets.map((x) => x.key)).toEqual([
      "github.com/acme/app",
      "github.com/acme/lib",
    ]);
  });
});

describe("storing a conversation", () => {
  test("a hook upload to an agent project gets a 400, with or without an end user", async () => {
    for (const endUser of [null, "cara"]) {
      const r = await call(endUser, "POST", "/sessions", {
        project: { key: AGENT },
        transcript: "user: hi zqhook",
        source: "hook",
      });
      expect(r.status).toBe(400);
    }
    const stored = await t.db
      .select()
      .from(sessions)
      .where(eq(sessions.projectKey, AGENT));
    expect(stored.some((s) => s.transcript.includes("zqhook"))).toBe(false);
  });

  test("the same text is stored once, every response carries its extraction time, and it is extracted once", async () => {
    const text = "user: I'm learning the cello zqcello";
    const first = await upload("cara", text);
    expect(first).toMatchObject({ status: 201, body: { extractedAt: null } });
    const again = await upload("cara", text);
    expect(again).toMatchObject({
      status: 200,
      body: { id: first.body.id, duplicate: true, extractedAt: null },
    });
    // Another end user's identical conversation is their own.
    const other = await upload("dan", text);
    expect(other.status).toBe(201);
    expect(other.body.id).not.toBe(first.body.id);

    model.reply = [fact("Is learning the cello zqcello")];
    const done = await extract("cara", first.body.id);
    expect(done).toMatchObject({ status: 200, body: { saved: 1 } });
    const after = await upload("cara", text);
    expect(after.status).toBe(200);
    expect(after.body.id).toBe(first.body.id);
    expect(after.body.extractedAt).toBe(
      (await piece(first.body.id))?.extractedAt?.toISOString(),
    );

    const repeat = await extract("cara", first.body.id);
    expect(repeat).toMatchObject({
      status: 200,
      body: { saved: 1, alreadyExtracted: true },
    });
    expect(model.requests).toHaveLength(1);
    expect(await fromSession(first.body.id)).toHaveLength(1);
  });
});

describe("retrying an extraction", () => {
  test("a conversation whose model call failed is extracted on the next request, once", async () => {
    const up = await upload("eve", "user: I work night shifts zqnight");
    model.reply = [fact("Works night shifts zqnight")];
    model.fail = true;
    expect((await extract("eve", up.body.id)).status).toBe(502);
    expect(await piece(up.body.id)).toMatchObject({
      extractedAt: null,
      extractingAt: null,
    });
    expect(await fromSession(up.body.id)).toEqual([]);

    const retried = await extract("eve", up.body.id);
    expect(retried).toMatchObject({ status: 200, body: { saved: 1 } });
    expect(await fromSession(up.body.id)).toHaveLength(1);
  });

  test("a claim older than 15 minutes is taken over, and the first request writes nothing", async () => {
    const up = await upload("eve", "user: I have two cats zqcats");
    model.reply = [fact("Has two cats zqcats")];
    // A live claim holds the conversation.
    const held = model.hold();
    const first = extract("eve", up.body.id);
    await held.started;
    expect((await extract("eve", up.body.id)).status).toBe(409);

    // It lapses, as when the first request stalls.
    await t.db
      .update(sessions)
      .set({ extractingAt: sql`now() - interval '16 minutes'` })
      .where(eq(sessions.id, up.body.id));
    const second = await extract("eve", up.body.id);
    expect(second).toMatchObject({ status: 200, body: { saved: 1 } });

    held.release();
    expect((await first).status).toBe(409);
    expect(await fromSession(up.body.id)).toHaveLength(1);
  });
});

describe("the $1 cap per end user", () => {
  test("past $1 extraction gets a 402 with the spend, a forget doesn't reset it, and the conversation stays", async () => {
    await t.db.insert(usageEvents).values({
      principal: "rabbit/fay",
      operation: "backfill",
      kind: "completion",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      inputTokens: 1,
      outputTokens: 1,
      costMicros: 1_000_000,
    });
    const forget = await call("fay", "DELETE", "/end-user");
    expect(forget.status).toBe(200);

    const up = await upload("fay", "user: I'm allergic to nuts zqnuts");
    model.reply = [fact("Is allergic to nuts zqnuts")];
    const res = await extract("fay", up.body.id);
    expect(res).toMatchObject({
      status: 402,
      body: { spentUsd: 1, budgetUsd: 1 },
    });
    expect(model.requests).toEqual([]);
    expect(await piece(up.body.id)).toMatchObject({
      extractedAt: null,
      extractingAt: null,
    });
    expect(await fromSession(up.body.id)).toEqual([]);

    // The token itself has the instance's budget, not the end user's cap.
    const own = await call<Upload>(null, "POST", "/sessions", {
      project: { key: AGENT },
      transcript: "user: rabbit's own notes zqown",
      source: "backfill",
    });
    await t.db.insert(usageEvents).values({
      principal: "rabbit",
      operation: "backfill",
      kind: "completion",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      inputTokens: 1,
      outputTokens: 1,
      costMicros: 1_500_000,
    });
    expect(
      (await call(null, "POST", `/sessions/${own.body.id}/extract`, {})).status,
    ).toBe(200);
  });
});

describe("dreams", () => {
  test("the schedule never queues an agent project, and a manual dream for one gets a 400", async () => {
    const [agent] = await t.db
      .select()
      .from(projects)
      .where(eq(projects.key, AGENT));
    const [repo] = await t.db
      .insert(projects)
      .values({ key: "github.com/acme/dreamy", name: "dreamy" })
      .returning();
    const add = (projectId: string, owner: string) =>
      t.db.insert(memories).values(
        Array.from({ length: 10 }, (_, i) => ({
          projectId,
          scope: "project" as const,
          owner,
          author: owner,
          content: `${owner} memory ${i}`,
        })),
      );
    await add(agent!.id, "rabbit/gil");
    await add(repo!.id, "rabbit");

    const due = await dueDreams(t.db);
    expect(due.map((d) => d.projectId)).toContain(repo?.id);
    expect(due.map((d) => d.projectId)).not.toContain(agent?.id);

    for (const endUser of [null, "gil"]) {
      const r = await call(endUser, "POST", `/dream?project=${AGENT}`);
      expect(r.status).toBe(400);
    }
  });
});

describe("what an extraction lists", () => {
  test("each saved and updated memory, and the same list on a repeat request", async () => {
    const before = await converse(
      "hal",
      "user: I live in Lyon and drink oat milk",
      [fact("Lives in Lyon zqlyon"), fact("Drinks oat milk zqoat")],
    );
    const [lyon, oat] = ["zqlyon", "zqoat"].map((w) =>
      before.res.memories.find((m) => m.content.includes(w)),
    );
    expect(before.res).toMatchObject({ saved: 2, updated: 0 });
    expect(lyon).toMatchObject({ confidence: 0.9, replaces: null });

    const { id, res } = await converse(
      "hal",
      "user: I moved to Paris, I take oat milk without sugar, and I paint",
      [
        fact("Lives in Paris now zqlyon", { confidence: 0.8 }),
        fact("Drinks oat milk without sugar zqoat"),
        fact("Paints watercolours zqpaint", { confidence: 0.75 }),
      ],
    );
    expect(res).toMatchObject({ saved: 1, updated: 2 });
    const paris = (await fromSession(id)).find((m) =>
      m.content.includes("Paris"),
    );
    const paint = (await fromSession(id)).find((m) =>
      m.content.includes("zqpaint"),
    );
    expect(res.memories).toHaveLength(3);
    expect(res.memories).toEqual(
      expect.arrayContaining([
        {
          id: paris?.id,
          content: "Lives in Paris now zqlyon",
          confidence: 0.8,
          replaces: lyon?.id,
        },
        {
          id: oat?.id,
          content: "Drinks oat milk without sugar zqoat",
          confidence: 0.9,
          replaces: oat?.id,
        },
        {
          id: paint?.id,
          content: "Paints watercolours zqpaint",
          confidence: 0.75,
          replaces: null,
        },
      ]),
    );

    const repeat = await extract("hal", id);
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({ alreadyExtracted: true });
    expect(repeat.body.memories).toEqual(res.memories);
    // The first conversation still lists what it saved.
    const first = await extract("hal", before.id);
    expect(first.body.memories.map((m) => m.id).sort()).toEqual(
      [lyon?.id, oat?.id].sort(),
    );
  });

  test("never another end user's memory that names the conversation", async () => {
    const { id, res } = await converse("ivy", "user: I sail zqsail", [
      fact("Sails zqsail"),
    ]);
    const forged = await call("jo", "POST", "/memories", {
      scope: "project",
      project: { key: AGENT },
      content: "Jo's secret zqforged",
      agent: "extraction",
      sessionId: id,
    });
    expect(forged.status).toBe(201);
    const repeat = await extract("ivy", id);
    expect(repeat.body).toMatchObject({ saved: 1, updated: 0 });
    expect(repeat.body.memories).toEqual(res.memories);
  });
});
