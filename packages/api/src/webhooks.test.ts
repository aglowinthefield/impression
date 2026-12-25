import { readFileSync } from "node:fs";
import { createServer as createTcpServer, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { eq, sql } from "drizzle-orm";
import { Webhook } from "standardwebhooks";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import type { GithubConfig } from "./config.js";
import { createDb } from "./db/client.js";
import {
  memories,
  memoryEvents,
  proposals,
  sessions,
  webhookDeliveries,
  webhooks,
} from "./db/schema.js";
import { logEvent } from "./events.js";
import { renameOwner } from "./owner-rename.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";
import { type Hit, type Receiver, startReceiver } from "./test-receiver.js";
import type { Resolver } from "./webhook-address.js";
import {
  newSecret,
  SWEEP_MS,
  TIMEOUT_MS,
  Webhooks,
  type WebhookOptions,
} from "./webhook-sender.js";

const cfg: GithubConfig = {
  clientId: "cid",
  clientSecret: "client-secret",
  allowedAccounts: ["acme"],
  appSlug: null,
  publicUrl: null,
};

let t: Awaited<ReturnType<typeof createTestDb>>;
let rx: Receiver;
let hooks: Webhooks;
let app: ReturnType<typeof createApp>;
let alice: string;
let bob: string;
/** What the fake model answers next, for dedup and the staleness check. */
let reply: (prompt: string) => string = () => "";

/** Every host is the local receiver. */
const local: Resolver = async () => [{ address: "127.0.0.1", family: 4 }];

function sender(opts: WebhookOptions = {}, db = t.db) {
  return new Webhooks(db, cfg.clientSecret, {
    allowPrivate: true,
    resolve: local,
    ca: rx.ca,
    timeoutMs: 1000,
    ...opts,
  });
}

beforeAll(async () => {
  t = await createTestDb();
  rx = await startReceiver();
  const providers = fakeProviders();
  providers.llm = { model: "fake", complete: async (r) => reply(r.prompt) };
  hooks = sender();
  app = createApp(t.db, providers, {
    github: cfg,
    githubClient: {} as never,
    webhooks: hooks,
  });
  alice = await createToken(t.db, "alice");
  bob = await createToken(t.db, "bob");
});
afterAll(async () => {
  await rx.close();
  await t.drop();
});
beforeEach(async () => {
  await t.db.delete(webhooks);
  rx.reset();
  reply = () => "";
});

const A = "github.com/acme/hooks-a";
const B = "github.com/acme/hooks-b";

function call(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  on = app,
) {
  return on.request(`/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function json(res: Response | Promise<Response>, status?: number) {
  const r = await res;
  // oxlint-disable-next-line typescript/no-explicit-any -- response bodies are checked field by field
  const body: any = r.status === 204 ? null : await r.json();
  if (status !== undefined && r.status !== status)
    throw new Error(
      `expected ${status}, got ${r.status}: ${JSON.stringify(body)}`,
    );
  return body;
}

/** Registers a webhook for `token` at the receiver and returns it with its secret. */
async function addHook(
  token: string,
  b: { events?: string[]; project?: string; url?: string } = {},
) {
  return json(
    call(token, "POST", "/settings/webhooks", {
      url: b.url ?? rx.url(),
      events: b.events ?? [
        "saved",
        "updated",
        "retired",
        "superseded",
        "deleted",
      ],
      ...(b.project ? { project: b.project } : {}),
    }),
    201,
  ) as Promise<{ id: string; secret: string }>;
}

/** Saves a memory; a project memory in A unless `b` says otherwise. */
async function remember(
  token: string,
  content: string,
  b: Record<string, unknown> = {},
) {
  return json(
    call(token, "POST", "/memories", {
      scope: "project",
      project: { key: A },
      content,
      ...b,
    }),
  ) as Promise<{ id: string; status?: string }>;
}

/** Sweeps until nothing is due, and returns what the receiver got. */
async function drain(h = hooks, max = 50): Promise<Hit[]> {
  for (let i = 0; (await h.sweep()) > 0; i++)
    if (i >= max) throw new Error(`drain: still sending after ${max} sweeps`);
  return rx.hits;
}

/** Waits for `ready`, polling, and fails the test if it isn't within `ms`. */
async function until(
  what: string,
  ready: () => Promise<boolean> | boolean,
  ms = 5000,
) {
  const end = Date.now() + ms;
  while (!(await ready()))
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    else await new Promise((r) => setImmediate(r));
}

const deliveries = () => t.db.select().from(webhookDeliveries);

async function eventOf(memoryId: string, kind: string) {
  const [e] = await t.db
    .select()
    .from(memoryEvents)
    .where(
      sql`${memoryEvents.memoryId} = ${memoryId} AND ${memoryEvents.kind} = ${kind}`,
    );
  return e?.id as string;
}

describe("settings routes", () => {
  test("creating and rotating show the secret; nothing else does, nor the URL", async () => {
    const url = rx.url("/hook/private-path?token=zzz");
    await remember(alice, "a first memory in A makes the project");
    const h = await addHook(alice, {
      url,
      events: ["saved", "deleted", "saved"],
      project: A,
    });
    expect(h).toMatchObject({
      host: `localhost:${rx.port}`,
      events: ["saved", "deleted"],
      project: A,
      enabled: true,
      disabledReason: null,
    });
    expect(h.secret).toMatch(/^whsec_/);

    const others = [
      await json(call(alice, "GET", "/settings/webhooks"), 200),
      await json(
        call(alice, "PATCH", `/settings/webhooks/${h.id}`, {
          events: ["updated"],
          project: null,
        }),
        200,
      ),
      await json(call(alice, "POST", `/settings/webhooks/${h.id}/test`), 200),
    ];
    for (const o of others) {
      const text = JSON.stringify(o);
      expect(text).not.toContain("private-path");
      expect(text).not.toContain("whsec_");
    }
    expect(others[0].items).toHaveLength(1);
    expect(others[1]).toMatchObject({ events: ["updated"], project: null });
    expect(others[2]).toEqual({ status: 200, error: null });

    const rotated = await json(
      call(alice, "POST", `/settings/webhooks/${h.id}/rotate`),
      200,
    );
    expect(rotated.secret).toMatch(/^whsec_/);
    expect(rotated.secret).not.toBe(h.secret);
  });

  test("Send test POSTs a signed webhook.test event", async () => {
    const h = await addHook(alice);
    expect(
      await json(call(alice, "POST", `/settings/webhooks/${h.id}/test`), 200),
    ).toEqual({ status: 200, error: null });
    const [hit] = rx.hits;
    expect(
      new Webhook(h.secret).verify(hit?.body ?? "", hitHeaders(hit)),
    ).toMatchObject({
      type: "webhook.test",
      data: { webhook: { id: h.id } },
    });
    rx.answer(() => ({ status: 503 }));
    expect(
      await json(call(alice, "POST", `/settings/webhooks/${h.id}/test`), 200),
    ).toEqual({ status: 503, error: "answered 503" });
    expect(
      (await json(call(alice, "GET", "/settings/webhooks"))).items[0],
    ).toMatchObject({
      lastStatus: 503,
      lastError: "answered 503",
      lastSuccessAt: null,
    });
  });

  test("the URL and secret are sealed at rest", async () => {
    const h = await addHook(alice, { url: rx.url("/hook/sealed-path") });
    const [row] = await t.db
      .select()
      .from(webhooks)
      .where(eq(webhooks.id, h.id));
    const stored = JSON.stringify(row);
    expect(stored).not.toContain("sealed-path");
    expect(stored).not.toContain(h.secret.slice(6));
    expect(row?.urlHost).toBe(`localhost:${rx.port}`);
  });

  test("a sixth webhook is refused", async () => {
    for (let i = 0; i < 5; i++) await addHook(alice);
    const res = await call(alice, "POST", "/settings/webhooks", {
      url: rx.url(),
      events: ["saved"],
    });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/5 webhooks/);
    // Bob has his own five.
    await addHook(bob);
  });

  test("only its owner sees or changes a webhook", async () => {
    const h = await addHook(alice);
    expect((await json(call(bob, "GET", "/settings/webhooks"))).items).toEqual(
      [],
    );
    for (const [m, p] of [
      ["PATCH", ""],
      ["POST", "/rotate"],
      ["POST", "/test"],
      ["DELETE", ""],
    ] as const)
      expect(
        (
          await call(bob, m, `/settings/webhooks/${h.id}${p}`, {
            enabled: false,
          })
        ).status,
      ).toBe(404);
  });

  test.each([
    ["http://example.com/hook", /https/],
    ["https://u:p@example.com/hook", /username or password/],
    ["https://db.internal/hook", /internal host/],
    ["https://app.flycast/hook", /internal host/],
    ["https://loop.test/", /loopback/],
    ["https://private.test/", /private/],
    ["https://cgnat.test/", /carrier-grade NAT/],
    ["https://bench.test/", /benchmarking/],
    ["https://mapped.test/", /::ffff:10\.0\.0\.1/],
    ["https://link.test/", /link-local/],
    ["https://[::1]/", /loopback/],
  ])("refuses %s with a reason", async (url, why) => {
    const strict = createApp(t.db, fakeProviders(), {
      github: cfg,
      githubClient: {} as never,
      webhooks: new Webhooks(t.db, cfg.clientSecret, {
        resolve: async (host) =>
          ({
            "loop.test": [{ address: "127.0.0.1", family: 4 }],
            "private.test": [
              { address: "93.184.216.34", family: 4 },
              { address: "192.168.1.9", family: 4 },
            ],
            "cgnat.test": [{ address: "100.64.0.1", family: 4 }],
            "bench.test": [{ address: "198.18.0.1", family: 4 }],
            "mapped.test": [{ address: "::ffff:10.0.0.1", family: 6 }],
            "link.test": [{ address: "fe80::1", family: 6 }],
          })[host] ?? [{ address: "93.184.216.34", family: 4 }],
      }),
    });
    const res = await call(
      alice,
      "POST",
      "/settings/webhooks",
      { url, events: ["saved"] },
      strict,
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(why);
  });

  test("refuses no events or an unknown one", async () => {
    for (const events of [[], ["kept"]])
      expect(
        (
          await call(alice, "POST", "/settings/webhooks", {
            url: rx.url(),
            events,
          })
        ).status,
      ).toBe(400);
  });

  test("without GitHub sign-in there is no key, and no webhook routes", async () => {
    const plain = createApp(t.db, fakeProviders());
    expect(
      (await call(alice, "GET", "/settings/webhooks", undefined, plain)).status,
    ).toBe(404);
  });

  test("renaming an owner keeps their webhooks with them", async () => {
    const carol = await createToken(t.db, "carol");
    const h = await addHook(carol);
    await renameOwner(t.db, "carol", "carol-gh");
    const [row] = await t.db
      .select()
      .from(webhooks)
      .where(eq(webhooks.id, h.id));
    expect(row?.owner).toBe("carol-gh");
    const carolGh = await createToken(t.db, "carol-gh");
    expect(
      (await json(call(carolGh, "GET", "/settings/webhooks"))).items,
    ).toHaveLength(1);
    // And the renamed owner's memories reach it.
    await remember(carolGh, "carol's memory after the rename", {
      scope: "user",
      project: undefined,
    });
    expect((await drain()).map((x) => x.json.type)).toEqual(["memory.saved"]);
  });
});

function hitHeaders(hit: Hit | undefined) {
  const h = hit?.headers ?? {};
  return {
    "webhook-id": String(h["webhook-id"]),
    "webhook-timestamp": String(h["webhook-timestamp"]),
    "webhook-signature": String(h["webhook-signature"]),
  };
}

describe("what is sent (AC4, AC5)", () => {
  /** The one delivery the receiver got, its signature checked. */
  async function one(secret: string) {
    const hits = await drain();
    expect(hits.map((h) => h.json.type)).toHaveLength(1);
    const hit = hits[0] as Hit;
    expect(hit.headers["webhook-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Webhook(secret).verify(hit.body, hitHeaders(hit))).toEqual(
      hit.json,
    );
    rx.reset();
    return hit.json;
  }
  const none = async () => {
    expect(await drain()).toEqual([]);
  };

  test("a person saves a memory: saved, with the memory as the API returns it", async () => {
    const h = await addHook(alice);
    const m = await remember(alice, "Deploys go through fly");
    const body = await one(h.secret);
    const [ev] = await t.db
      .select()
      .from(memoryEvents)
      .where(eq(memoryEvents.memoryId, m.id));
    expect(body).toEqual({
      type: "memory.saved",
      timestamp: ev?.createdAt.toISOString(),
      data: {
        event: { id: ev?.id, kind: "added", actor: "person", reason: "" },
        memory: {
          ...(await json(call(alice, "GET", `/memories/${m.id}`))),
          anchors: undefined,
        },
        related: [],
      },
    });
    expect(body.data.memory).not.toHaveProperty("anchors");
  });

  test("extraction saves a memory: saved, with its session and source", async () => {
    const h = await addHook(alice);
    const [s] = await t.db
      .insert(sessions)
      .values({ projectKey: A, owner: "alice", transcript: "x" })
      .returning();
    const m = await remember(alice, "Extraction found the cache is redis", {
      agent: "extraction",
      sessionId: s?.id,
    });
    expect((await one(h.secret)).data).toMatchObject({
      event: {
        kind: "extracted",
        actor: "extraction",
        sessionId: s?.id,
        source: "hook",
      },
      memory: { id: m.id },
    });
  });

  test("a backfill's change is sent like any other, with source backfill", async () => {
    const h = await addHook(alice);
    const [s] = await t.db
      .insert(sessions)
      .values({
        projectKey: A,
        owner: "alice",
        transcript: "x",
        source: "backfill",
        pieceHash: "piece-1",
      })
      .returning();
    const [p] = await t.db
      .insert(proposals)
      .values({
        projectKey: A,
        sessionId: s?.id,
        content: "c",
        confidence: 0.9,
      })
      .returning();
    const m = await remember(alice, "Backfill found the queue is sqs", {
      agent: "extraction",
      sessionId: s?.id,
    });
    await t.db
      .update(proposals)
      .set({ memoryId: m.id })
      .where(eq(proposals.id, p?.id as string));
    expect((await one(h.secret)).data.event).toMatchObject({
      kind: "extracted",
      source: "backfill",
    });

    // Undoing the backfill retires it: retired, still from the backfill session.
    await json(
      call(alice, "POST", `/backfill/undo?project=${encodeURIComponent(A)}`),
      200,
    );
    const body = await one(h.secret);
    expect(body).toMatchObject({
      type: "memory.retired",
      data: {
        event: {
          kind: "retired",
          actor: "person",
          reason: "backfill undone",
          source: "backfill",
        },
        memory: { id: m.id, status: "retired" },
        related: [],
      },
    });
  });

  test("a merge and an edit: updated, with the text before", async () => {
    const h = await addHook(alice);
    const m = await remember(alice, "Tests run with vitest");
    await one(h.secret);
    reply = () =>
      JSON.stringify({
        action: "duplicate",
        id: m.id,
        merged: "Tests run with vitest in watch mode",
      });
    await remember(alice, "Tests run with vitest, in watch mode");
    expect(await one(h.secret)).toMatchObject({
      type: "memory.updated",
      data: {
        event: { kind: "merged" },
        memory: { id: m.id, content: "Tests run with vitest in watch mode" },
        related: [],
        previous: "Tests run with vitest",
      },
    });
    reply = () => "";
    await json(
      call(alice, "PATCH", `/memories/${m.id}`, {
        content: "Tests run with vitest --run",
      }),
      200,
    );
    expect(await one(h.secret)).toMatchObject({
      type: "memory.updated",
      data: {
        event: { kind: "edited", actor: "person" },
        memory: { id: m.id, content: "Tests run with vitest --run" },
        previous: "Tests run with vitest in watch mode",
      },
    });
  });

  test("a new memory supersedes old ones: superseded, with the replaced memories", async () => {
    const h = await addHook(alice);
    const old = await remember(alice, "The API listens on port 3000");
    await one(h.secret);
    reply = () => JSON.stringify({ action: "supersede", ids: [old.id] });
    const m = await remember(alice, "The API listens on port 8080");
    expect(await one(h.secret)).toMatchObject({
      type: "memory.superseded",
      data: {
        event: { kind: "superseded" },
        memory: { id: m.id, status: "active" },
        related: [{ id: old.id, status: "superseded", supersededBy: m.id }],
      },
    });

    // Undo of the supersede: retired, with the memories restored.
    await json(
      call(
        alice,
        "POST",
        `/activity/${await eventOf(m.id, "superseded")}/undo`,
      ),
      200,
    );
    expect(await one(h.secret)).toMatchObject({
      type: "memory.retired",
      data: {
        event: { kind: "undone", undoes: { kind: "superseded" } },
        memory: { id: m.id, status: "retired" },
        related: [{ id: old.id, status: "active" }],
      },
    });
  });

  const recheck = (id: string) =>
    call(alice, "POST", `/memories/${id}/recheck`, {
      reason: "src/a.ts changed",
      commitSha: "b".repeat(40),
      files: [{ path: "src/a.ts", content: "export const x = 1" }],
      checked: [],
    });
  const anchored = {
    dedup: false,
    anchors: [{ path: "src/a.ts", commitSha: "a".repeat(40) }],
  };

  test("the staleness check rewrites: superseded, the replacement with the old memory", async () => {
    const h = await addHook(alice);
    const old = await remember(alice, "x lives in src/a.ts as 2", anchored);
    await one(h.secret);
    reply = () =>
      JSON.stringify({
        action: "rewrite",
        content: "x lives in src/a.ts as 1",
      });
    const out = await json(recheck(old.id), 200);
    const body = await one(h.secret);
    expect(body).toMatchObject({
      type: "memory.superseded",
      data: {
        event: {
          kind: "rewritten",
          actor: "check",
          reason: "src/a.ts changed",
        },
        memory: { id: out.replacement.id, content: "x lives in src/a.ts as 1" },
        related: [{ id: old.id, status: "superseded" }],
      },
    });

    // Undo of the rewrite: updated, the memory restored, the replacement it retired.
    await json(
      call(
        alice,
        "POST",
        `/activity/${await eventOf(old.id, "rewritten")}/undo`,
      ),
      200,
    );
    expect(await one(h.secret)).toMatchObject({
      type: "memory.updated",
      data: {
        event: { kind: "undone", undoes: { kind: "rewritten" } },
        memory: { id: old.id, status: "active" },
        related: [{ id: out.replacement.id, status: "retired" }],
        previous: "x lives in src/a.ts as 2",
      },
    });
  });

  test("the check or a person retires; undo brings it back: retired, then updated", async () => {
    const h = await addHook(alice);
    const a = await remember(alice, "y lives in src/a.ts", anchored);
    const b = await remember(alice, "Use pnpm, not npm");
    rx.reset();
    await drain();
    rx.reset();
    reply = () => JSON.stringify({ action: "retire", why: "y is gone" });
    await json(recheck(a.id), 200);
    expect(await one(h.secret)).toMatchObject({
      type: "memory.retired",
      data: {
        event: { kind: "retired", actor: "check" },
        memory: { id: a.id },
        related: [],
      },
    });
    await json(call(alice, "DELETE", `/memories/${b.id}`), 200);
    expect(await one(h.secret)).toMatchObject({
      type: "memory.retired",
      data: {
        event: { kind: "retired", actor: "person" },
        memory: { id: b.id, status: "retired" },
      },
    });
    await json(
      call(alice, "POST", `/activity/${await eventOf(b.id, "retired")}/undo`),
      200,
    );
    expect(await one(h.secret)).toMatchObject({
      type: "memory.updated",
      data: {
        event: { kind: "undone", actor: "person", undoes: { kind: "retired" } },
        memory: { id: b.id, status: "active" },
        related: [],
        previous: "Use pnpm, not npm",
      },
    });
  });

  test("undo of a save retires; undo of an edit restores the text", async () => {
    const h = await addHook(alice);
    const a = await remember(alice, "Logs go to stdout");
    await one(h.secret);
    await json(
      call(alice, "PATCH", `/memories/${a.id}`, {
        content: "Logs go to stderr",
      }),
      200,
    );
    await one(h.secret);
    await json(
      call(alice, "POST", `/activity/${await eventOf(a.id, "edited")}/undo`),
      200,
    );
    expect(await one(h.secret)).toMatchObject({
      type: "memory.updated",
      data: {
        event: { kind: "undone", undoes: { kind: "edited" } },
        memory: { id: a.id, content: "Logs go to stdout" },
        previous: "Logs go to stderr",
      },
    });
    const b = await remember(alice, "Queues are in sqs");
    await one(h.secret);
    await json(
      call(alice, "POST", `/activity/${await eventOf(b.id, "added")}/undo`),
      200,
    );
    expect(await one(h.secret)).toMatchObject({
      type: "memory.retired",
      data: {
        event: { kind: "undone", undoes: { kind: "added" } },
        memory: { id: b.id, status: "retired" },
        related: [],
      },
    });
  });

  test("hard delete: deleted with the id only, and earlier unsent deliveries dropped", async () => {
    await remember(alice, "a memory in B makes the project", {
      project: { key: B },
    });
    const h = await addHook(alice, { project: A });
    const other = await addHook(alice, { project: B, events: ["deleted"] });
    const noDeletes = await addHook(alice, { events: ["saved"] });
    const m = await remember(alice, "Secrets live in 1password");
    await json(
      call(alice, "PATCH", `/memories/${m.id}`, {
        content: "Secrets live in vault",
      }),
      200,
    );
    expect((await deliveries()).length).toBe(3); // saved twice, updated once
    await json(call(alice, "DELETE", `/memories/${m.id}?hard=true`), 204);
    const left = await deliveries();
    expect(
      left.map((d) => [d.webhookId, d.type, d.memoryId, d.eventId]),
    ).toEqual([[h.id, "memory.deleted", m.id, null]]);
    const hits = await drain();
    expect(hits).toHaveLength(1);
    expect(hits[0]?.json).toEqual({
      type: "memory.deleted",
      timestamp: expect.any(String),
      data: {
        event: { kind: "deleted", actor: "person" },
        memory: { id: m.id },
        related: [],
      },
    });
    expect(hits[0]?.body).not.toMatch(/1password|vault/);
    expect(
      new Webhook(h.secret).verify(hits[0]?.body ?? "", hitHeaders(hits[0])),
    ).toBeTruthy();
    void other;
    void noDeletes;
  });

  test("kept, flagged, cleared, tags, scope and a merge with no new text send nothing", async () => {
    await addHook(alice);
    await addHook(bob);
    const m = await remember(alice, "z lives in src/a.ts", anchored);
    await drain();
    rx.reset();
    reply = () => JSON.stringify({ action: "keep" });
    await json(recheck(m.id), 200);
    await json(
      call(alice, "PUT", `/memories/${m.id}/staleness`, {
        stale: true,
        reason: "maybe",
      }),
      200,
    );
    await json(
      call(alice, "PUT", `/memories/${m.id}/staleness`, { stale: false }),
      200,
    );
    reply = () => JSON.stringify({ action: "duplicate", id: m.id });
    expect(await remember(alice, "z lives in src/a.ts still")).toMatchObject({
      id: m.id,
      outcome: "duplicate",
    });
    await json(
      call(alice, "PATCH", `/memories/${m.id}`, { tags: ["infra"] }),
      200,
    );
    await json(
      call(alice, "PATCH", `/memories/${m.id}`, { scope: "team" }),
      200,
    );
    await none();
    expect(await deliveries()).toHaveLength(1); // only the save
  });
});

describe("who gets a change (AC3)", () => {
  test("by owner, event and project; a project webhook never gets practices", async () => {
    await remember(alice, "a memory in B makes the project", {
      project: { key: B },
    });
    const all = await addHook(alice, { url: rx.url("/all") });
    const inA = await addHook(alice, { url: rx.url("/a"), project: A });
    const inB = await addHook(alice, { url: rx.url("/b"), project: B });
    const savesOnly = await addHook(alice, {
      url: rx.url("/saves"),
      events: ["saved"],
    });
    const off = await addHook(alice, { url: rx.url("/off") });
    await json(
      call(alice, "PATCH", `/settings/webhooks/${off.id}`, { enabled: false }),
      200,
    );
    const bobs = await addHook(bob, { url: rx.url("/bob") });

    const inAMem = await remember(alice, "A uses postgres 17");
    await remember(alice, "I like small commits", {
      scope: "user",
      project: undefined,
      tags: ["practice"],
    });
    await json(
      call(alice, "PATCH", `/memories/${inAMem.id}`, {
        content: "A uses postgres 18",
      }),
      200,
    );
    const got = (await drain()).map((h) => `${h.path} ${h.json.type}`).sort();
    expect(got).toEqual(
      [
        "/a memory.saved",
        "/a memory.updated",
        "/all memory.saved",
        "/all memory.saved",
        "/all memory.updated",
        "/saves memory.saved",
        "/saves memory.saved",
      ].sort(),
    );
    void inA;
    void inB;
    void savesOnly;
    void bobs;
    void all;
  });

  test("a change waiting for a project webhook isn't sent once its memory leaves the project", async () => {
    await remember(alice, "a memory in B makes the project", {
      project: { key: B },
    });
    await addHook(alice, { url: rx.url("/all") });
    await addHook(alice, { url: rx.url("/a"), project: A });
    const toPractice = await remember(alice, "Alice likes terse replies");
    const toB = await remember(alice, "Alice moved this one along");
    const stays = await remember(alice, "A deploys on Fridays");
    const patch = (id: string, b: unknown) =>
      json(call(alice, "PATCH", `/memories/${id}`, b), 200);
    await patch(toPractice.id, { tags: ["practice"] });
    await patch(toPractice.id, { content: "Alice's private words" });
    await patch(toB.id, { tags: ["practice"] });
    await patch(toB.id, { tags: [], project: { key: B } });
    await drain();
    const got = (path: string) =>
      rx.hits
        .filter((h) => h.path === path)
        .map((h) => h.json.data.memory.id as string);
    expect(got("/a")).toEqual([stays.id]);
    expect(got("/all").sort()).toEqual(
      [toPractice.id, toPractice.id, toB.id, stays.id].sort(),
    );
    const unsent = (await deliveries()).filter((d) => d.state !== "delivered");
    expect(unsent.map((d) => d.state)).toEqual(["cancelled", "cancelled"]);
  });

  test("a project webhook gets the text before a change only if it could have had it then", async () => {
    await addHook(alice, { url: rx.url("/all") });
    await addHook(alice, { url: rx.url("/a"), project: A });
    const m = await remember(alice, "Alice's private words");
    const patch = (b: unknown) =>
      json(call(alice, "PATCH", `/memories/${m.id}`, b), 200);
    const sent = async () => {
      await drain();
      const got = Object.fromEntries(
        rx.hits.map((h) => [
          h.path,
          [h.json.data.memory.content, h.json.data.previous],
        ]),
      );
      rx.reset();
      return got;
    };
    await patch({ tags: ["practice"] });
    await sent();

    await patch({ tags: [], project: { key: A }, content: "one" });
    expect(await sent()).toEqual({
      "/all": ["one", "Alice's private words"],
      "/a": ["one", undefined],
    });
    await patch({ content: "two" });
    expect(await sent()).toEqual({
      "/all": ["two", "one"],
      "/a": ["two", "one"],
    });
    const [edit] = await t.db
      .select({ id: memoryEvents.id })
      .from(memoryEvents)
      .where(
        sql`${memoryEvents.memoryId} = ${m.id} AND detail->>'after' = 'two'`,
      );
    await json(call(alice, "POST", `/activity/${edit?.id}/undo`), 200);
    expect(await sent()).toEqual({
      "/all": ["one", "two"],
      "/a": ["one", "two"],
    });

    // Logged before events said where the memory was.
    await patch({ content: "three" });
    await t.db
      .update(memoryEvents)
      .set({ detail: sql`${memoryEvents.detail} - 'placeBefore'` })
      .where(eq(memoryEvents.memoryId, m.id));
    expect(await sent()).toEqual({
      "/all": ["three", "one"],
      "/a": ["three", undefined],
    });
  });

  test("a merge tells a project webhook the text before", async () => {
    await addHook(alice, { url: rx.url("/a"), project: A });
    const m = await remember(alice, "Tests run with vitest");
    await drain();
    rx.reset();
    reply = () =>
      JSON.stringify({ action: "duplicate", id: m.id, merged: "Merged text" });
    await remember(alice, "Tests run with vitest, in watch mode");
    await drain();
    reply = () => "";
    expect(rx.hits.map((h) => h.json.data.previous)).toEqual([
      "Tests run with vitest",
    ]);
  });

  test("a project webhook gets no related memory from outside its project", async () => {
    await addHook(alice, { url: rx.url("/all") });
    await addHook(alice, { url: rx.url("/a"), project: A });
    const old = await remember(alice, "A used mysql", { dedup: false });
    const next = await remember(alice, "A uses postgres", { dedup: false });
    await drain();
    rx.reset();
    await logEvent(
      t.db,
      next.id,
      "superseded",
      { actor: "extraction", principal: "alice" },
      { replaced: [{ id: old.id }] },
    );
    await t.db
      .update(memories)
      .set({ scope: "user", projectId: null, tags: ["practice"] })
      .where(eq(memories.id, old.id));
    await drain();
    const related = Object.fromEntries(
      rx.hits.map((h) => [
        h.path,
        h.json.data.related.map((m: { id: string }) => m.id),
      ]),
    );
    expect(related).toEqual({ "/all": [old.id], "/a": [] });
  });

  test("a teammate's team memory never reaches your webhooks, even in a repo you can see", async () => {
    await addHook(alice, { url: rx.url("/alice") });
    await addHook(alice, { url: rx.url("/alice-a"), project: A });
    await addHook(bob, { url: rx.url("/bob") });
    const m = await remember(bob, "Bob's shared rule for A");
    await json(call(bob, "PATCH", `/memories/${m.id}`, { scope: "team" }), 200);
    await json(
      call(bob, "PATCH", `/memories/${m.id}`, {
        content: "Bob's shared rule for A, v2",
      }),
      200,
    );
    await json(call(bob, "DELETE", `/memories/${m.id}`), 200);
    const got = (await drain()).map((h) => `${h.path} ${h.json.type}`);
    expect(got.sort()).toEqual([
      "/bob memory.retired",
      "/bob memory.saved",
      "/bob memory.updated",
    ]);
    for (const h of rx.hits)
      expect(JSON.stringify(h.json)).not.toContain("alice");
  });
});

describe("transactions (AC11)", () => {
  test("a change that rolls back sends nothing", async () => {
    await addHook(alice);
    const m = await remember(
      alice,
      "to be changed in a rolled-back transaction",
    );
    await drain();
    rx.reset();
    await expect(
      t.db.transaction(async (tx) => {
        await tx
          .update(memories)
          .set({ status: "retired" })
          .where(eq(memories.id, m.id));
        await logEvent(tx, m.id, "retired", {
          actor: "person",
          principal: "alice",
        });
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    expect(await deliveries()).toHaveLength(1);
    expect(await drain()).toEqual([]);
  });

  test("a change that commits late is still delivered", async () => {
    await addHook(alice);
    const m = await remember(alice, "a memory retired by a slow transaction");
    await drain();
    rx.reset();
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let logged = () => {};
    const inside = new Promise<void>((r) => {
      logged = r;
    });
    const slow = t.db.transaction(async (tx) => {
      await tx
        .update(memories)
        .set({ status: "retired" })
        .where(eq(memories.id, m.id));
      await logEvent(tx, m.id, "retired", {
        actor: "person",
        principal: "alice",
      });
      logged();
      await held;
    });
    await inside;
    // A change that starts later and commits first.
    await remember(alice, "a memory saved while the slow one is open");
    expect((await drain()).map((h) => h.json.type)).toEqual(["memory.saved"]);
    release();
    await slow;
    expect((await drain()).map((h) => h.json.type)).toEqual([
      "memory.saved",
      "memory.retired",
    ]);
  });
});

describe("retries and failure (AC6, AC8)", () => {
  /** Makes every waiting delivery due now. */
  const due = () =>
    t.db.execute(
      sql`UPDATE webhook_deliveries SET next_attempt_at = now() WHERE state = 'pending'`,
    );

  test("tries 8 times on the schedule with one webhook-id, then fails and disables the webhook", async () => {
    const h = await addHook(alice);
    rx.answer(() => ({ status: 500 }));
    const m = await remember(alice, "a memory the receiver keeps refusing");
    const before = Date.now();
    await drain();
    const [d1] = await deliveries();
    expect(d1).toMatchObject({
      state: "pending",
      attempts: 1,
      lastStatus: 500,
      lastError: "answered 500",
    });
    const wait =
      (d1 as { nextAttemptAt: Date }).nextAttemptAt.getTime() - before;
    expect(wait).toBeGreaterThan(23_000);
    expect(wait).toBeLessThan(37_000);

    for (let i = 2; i <= 7; i++) {
      await due();
      await drain();
    }
    // Another change, queued when the first fails for good, is cancelled with it.
    await remember(alice, "a memory queued before the failure");
    await due();
    await drain();
    const rows = await deliveries();
    const first = rows.find((r) => r.attempts === 8);
    expect(first).toMatchObject({ state: "failed" });
    const mine = rx.hits.filter((x) => x.json.data.memory.id === m.id);
    expect(mine).toHaveLength(8);
    expect(new Set(mine.map((x) => x.headers["webhook-id"]))).toEqual(
      new Set([first?.id]),
    );
    const [w] = await t.db.select().from(webhooks).where(eq(webhooks.id, h.id));
    expect(w).toMatchObject({ state: "disabled", disabledReason: "failing" });
    expect((await deliveries()).map((d) => d.state).sort()).toEqual([
      "cancelled",
      "failed",
    ]);

    // Never tried again.
    rx.reset();
    await due();
    expect(await drain()).toEqual([]);

    // Re-enabling sends only what changes from then on.
    await json(
      call(alice, "PATCH", `/settings/webhooks/${h.id}`, { enabled: true }),
      200,
    );
    expect(await drain()).toEqual([]);
    const fresh = await remember(alice, "a memory saved after re-enabling");
    expect((await drain()).map((x) => x.json.data.memory.id)).toEqual([
      fresh.id,
    ]);
  });

  test("a webhook that succeeded since the failed delivery was made stays enabled", async () => {
    const h = await addHook(alice);
    const bad = await remember(alice, "the receiver refuses this one");
    rx.answer((hit) => ({
      status: hit.json.data.memory.id === bad.id ? 500 : 204,
    }));
    await drain();
    await remember(alice, "the receiver takes this one");
    await drain();
    for (let i = 2; i <= 8; i++) {
      await t.db.execute(
        sql`UPDATE webhook_deliveries SET next_attempt_at = now() WHERE state = 'pending'`,
      );
      await drain();
    }
    expect((await deliveries()).map((d) => d.state).sort()).toEqual([
      "delivered",
      "failed",
    ]);
    const [w] = await t.db.select().from(webhooks).where(eq(webhooks.id, h.id));
    expect(w?.state).toBe("active");
  });

  /** Makes disabling a webhook fail, so a test can see what rolls back with it. */
  async function refuseDisable() {
    await t.db.execute(sql`
      CREATE OR REPLACE FUNCTION refuse_disable() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disable refused'; END $$`);
    await t.db.execute(sql`
      CREATE TRIGGER refuse_disable BEFORE UPDATE OF state ON webhooks
      FOR EACH ROW WHEN (NEW.state = 'disabled') EXECUTE FUNCTION refuse_disable()`);
    return () =>
      t.db.execute(sql`DROP TRIGGER refuse_disable ON webhooks`).then(() => {});
  }

  test("an expired 8th attempt is failed in the transaction that disables its webhook", async () => {
    const h = await addHook(alice);
    await remember(alice, "a memory whose last sender dies before recording");
    await t.db.execute(sql`UPDATE webhook_deliveries SET attempts = 7`);
    expect((await sender().claim())?.attempts).toBe(8); // ...and never sends.
    await t.db.execute(
      sql`UPDATE webhook_deliveries SET lease_until = now() - interval '1 second'`,
    );
    const allow = await refuseDisable();
    try {
      await expect(sender().sweep()).rejects.toThrow();
      // The disable failed, so the failed mark rolled back with it.
      expect(await deliveries()).toMatchObject([
        { state: "sending", attempts: 8 },
      ]);
    } finally {
      await allow();
    }
    await sender().sweep();
    expect(await deliveries()).toMatchObject([{ state: "failed" }]);
    const [w] = await t.db.select().from(webhooks).where(eq(webhooks.id, h.id));
    expect(w).toMatchObject({ state: "disabled", disabledReason: "failing" });
  });

  test("an 8th attempt that fails is marked failed in the transaction that disables its webhook", async () => {
    const h = await addHook(alice);
    rx.answer(() => ({ status: 500 }));
    await remember(alice, "a memory whose 8th answer is a 500");
    await t.db.execute(sql`UPDATE webhook_deliveries SET attempts = 7`);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const allow = await refuseDisable();
    try {
      await sender().sweep();
      expect(err).toHaveBeenCalled();
      expect(await deliveries()).toMatchObject([
        { state: "sending", attempts: 8 },
      ]);
    } finally {
      await allow();
    }
    await t.db.execute(
      sql`UPDATE webhook_deliveries SET lease_until = now() - interval '1 second'`,
    );
    await sender().sweep();
    expect(await deliveries()).toMatchObject([{ state: "failed" }]);
    const [w] = await t.db.select().from(webhooks).where(eq(webhooks.id, h.id));
    expect(w).toMatchObject({ state: "disabled", disabledReason: "failing" });
  });

  test("a redirect, a timeout and a refused connection each fail the attempt", async () => {
    await addHook(alice, { url: rx.url("/redirect") });
    await addHook(alice, { url: rx.url("/slow") });
    await addHook(alice, { url: "https://localhost:1/closed" });
    const never = gate();
    rx.answer(async (hit) => {
      if (hit.path === "/redirect")
        return { status: 302, headers: { location: rx.url("/elsewhere") } };
      await never.promise; // answers only after the sender gave up
      return { status: 200 };
    });
    await remember(alice, "a memory nobody takes");
    await drain(sender({ timeoutMs: 100 }));
    never.open();
    const rows = await deliveries();
    expect(rows.every((r) => r.state === "pending" && r.attempts === 1)).toBe(
      true,
    );
    expect(rows.map((r) => r.lastError).sort()).toEqual(
      [
        "connect ECONNREFUSED 127.0.0.1:1",
        "no answer within 0.1 seconds",
        "redirected with 302, not followed",
      ].sort(),
    );
    expect(rx.hits.map((h) => h.path).sort()).toEqual(["/redirect", "/slow"]);
  });

  test("log lines carry ids, never the URL", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await addHook(alice, { url: rx.url("/hook/log-secret-path?k=v") });
      rx.answer(() => ({ status: 500 }));
      await remember(alice, "a memory whose deliveries fail into the log");
      await drain();
      await t.db.execute(
        sql`UPDATE webhook_deliveries SET attempts = 7, next_attempt_at = now()`,
      );
      await drain();
      expect(spy).toHaveBeenCalled();
      const lines = [...spy.mock.calls, ...log.mock.calls].map((c) =>
        c.join(" "),
      );
      for (const l of lines) {
        expect(l).not.toContain("log-secret-path");
        expect(l).not.toContain(rx.url(""));
      }
    } finally {
      spy.mockRestore();
      log.mockRestore();
    }
  });
});

describe("one timer bounds the whole attempt (AC6, AC12)", () => {
  /** A server on a free port that hands each connection to `serve`; closes with the test. */
  async function server(
    tls: boolean,
    serve: (s: Socket) => void,
  ): Promise<{ url: string; close: () => Promise<void> }> {
    const open = new Set<Socket>();
    const track = (s: Socket) => {
      open.add(s);
      s.on("error", () => {});
      s.on("close", () => open.delete(s));
      serve(s);
    };
    const srv = tls
      ? createTlsServer({ key: rx.key, cert: rx.ca }, track)
      : createTcpServer(track);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    return {
      url: `https://localhost:${port}/hook`,
      close: () => {
        for (const s of open) s.destroy();
        return new Promise((r) => srv.close(() => r()));
      },
    };
  }

  const timedOut = {
    status: null,
    error: `no answer within ${TIMEOUT_MS / 1000} seconds`,
    blocked: false,
  };

  /** POSTs to `url` on fake timers: still waiting 1 ms short of TIMEOUT_MS once `ready`, and returns what it ends with at TIMEOUT_MS. */
  async function endsAtTimeout(
    url: string,
    ready: () => boolean,
    opts: WebhookOptions = {},
  ) {
    const h = sender({ timeoutMs: TIMEOUT_MS, ...opts });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const p = h.post(url, newSecret(), "msg_bound", "{}").finally(() => {
        settled = true;
      });
      await until("the attempt to reach its phase", ready);
      vi.advanceTimersByTime(TIMEOUT_MS - 1);
      await new Promise((r) => setImmediate(r));
      expect(settled).toBe(false);
      vi.advanceTimersByTime(1);
      return await p;
    } finally {
      vi.useRealTimers();
    }
  }

  test("a DNS lookup that never answers", async () => {
    let asked = false;
    expect(
      await endsAtTimeout(rx.url(), () => asked, {
        resolve: () => {
          asked = true;
          return new Promise(() => {});
        },
      }),
    ).toEqual(timedOut);
  });

  test("a receiver that accepts the connection and never starts TLS", async () => {
    let accepted = false;
    const s = await server(false, () => {
      accepted = true;
    });
    try {
      expect(await endsAtTimeout(s.url, () => accepted)).toEqual(timedOut);
    } finally {
      await s.close();
    }
  });

  test("a receiver that takes the request and never answers", async () => {
    let asked = false;
    const s = await server(true, (sock) =>
      sock.once("data", () => {
        asked = true;
      }),
    );
    try {
      expect(await endsAtTimeout(s.url, () => asked)).toEqual(timedOut);
    } finally {
      await s.close();
    }
  });

  test("a receiver that trickles its headers and never finishes them", async () => {
    let lines = 0;
    const timers: NodeJS.Timeout[] = [];
    const s = await server(true, (sock) =>
      sock.once("data", () => {
        sock.write("HTTP/1.1 200 OK\r\n");
        timers.push(
          setInterval(() => {
            sock.write(`x-pad-${lines++}: 1\r\n`);
          }, 5),
        );
      }),
    );
    try {
      expect(await endsAtTimeout(s.url, () => lines >= 3)).toEqual(timedOut);
    } finally {
      for (const i of timers) clearInterval(i);
      await s.close();
    }
  });

  test("a receiver that trickles its body: the attempt ends at the headers", async () => {
    const timers: NodeJS.Timeout[] = [];
    const s = await server(true, (sock) =>
      sock.once("data", () => {
        sock.write("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n");
        timers.push(setInterval(() => sock.write("1\r\nx\r\n"), 5));
      }),
    );
    try {
      const h = sender({ timeoutMs: TIMEOUT_MS });
      expect(await h.post(s.url, newSecret(), "msg_body", "{}")).toEqual({
        status: 200,
        error: null,
        blocked: false,
      });
    } finally {
      for (const i of timers) clearInterval(i);
      await s.close();
    }
  });
});

describe("the address guard at send time (AC7)", () => {
  test("a host that later points at a private address reaches nothing", async () => {
    let address = "93.184.216.34";
    const strictHooks = new Webhooks(t.db, cfg.clientSecret, {
      resolve: async () => [{ address, family: 4 }],
      ca: rx.ca,
      timeoutMs: 1000,
    });
    const strict = createApp(t.db, fakeProviders(), {
      github: cfg,
      githubClient: {} as never,
      webhooks: strictHooks,
    });
    await json(
      call(
        alice,
        "POST",
        "/settings/webhooks",
        { url: rx.url("/hook", "hook.example.test"), events: ["saved"] },
        strict,
      ),
      201,
    );
    address = "127.0.0.1";
    await remember(alice, "a memory for a host that moved");
    await drain(strictHooks);
    expect(rx.hits).toEqual([]);
    const [d] = await deliveries();
    expect(d).toMatchObject({
      state: "pending",
      attempts: 1,
      lastStatus: null,
    });
    expect(d?.lastError).toBe("blocked address 127.0.0.1 (loopback)");
    expect(strictHooks.metrics.render()).toContain(
      'impression_webhook_deliveries_total{outcome="blocked"} 1',
    );
  });
});

describe("two sweeps, crashes and stopped webhooks (AC12, AC13, AC14)", () => {
  test("two processes on one database never send one delivery twice", async () => {
    await addHook(alice);
    await addHook(alice, { url: rx.url("/second") });
    // Each sweep has 4 workers, so 8 POSTs held at once means both are sending.
    const eight = arrivals(8);
    rx.answer(async () => {
      eight.tick();
      await eight.promise;
      return { status: 200 };
    });
    for (let i = 0; i < 12; i++)
      await remember(alice, `memory number ${i} for two sweeps`, {
        dedup: false,
      });
    const other = createDb(t.url);
    try {
      const a = sender();
      const b = sender({}, other.db);
      for (let i = 0; ; i++) {
        const [x, y] = await Promise.all([a.sweep(), b.sweep()]);
        if (x + y === 0) break;
        if (i >= 20) throw new Error("two sweeps: still sending after 20");
      }
    } finally {
      await other.close();
    }
    const ids = rx.hits.map((h) => h.headers["webhook-id"]);
    expect(ids).toHaveLength(24);
    expect(new Set(ids).size).toBe(24);
    expect(
      (await deliveries()).every(
        (d) => d.state === "delivered" && d.attempts === 1,
      ),
    ).toBe(true);
  });

  test("a process that dies mid-attempt leaves it to be retried after its lease, with the same webhook-id", async () => {
    await addHook(alice);
    await remember(alice, "a memory whose first sender dies");
    const c = await sender().claim(); // ...and never sends or records anything.
    expect(c?.attempts).toBe(1);
    expect(await sender().claim()).toBeNull(); // the lease holds
    await t.db.execute(
      sql`UPDATE webhook_deliveries SET lease_until = now() - interval '1 second'`,
    );
    await drain();
    expect(rx.hits.map((h) => h.headers["webhook-id"])).toEqual([c?.id]);
    expect(await deliveries()).toMatchObject([
      { state: "delivered", attempts: 2 },
    ]);
  });

  test("a crash on the 8th attempt fails the delivery", async () => {
    await addHook(alice);
    await remember(alice, "a memory whose last sender dies");
    await t.db.execute(sql`UPDATE webhook_deliveries SET attempts = 7`);
    await sender().claim();
    await t.db.execute(
      sql`UPDATE webhook_deliveries SET lease_until = now() - interval '1 second'`,
    );
    await drain();
    expect(rx.hits).toEqual([]);
    expect(await deliveries()).toMatchObject([
      { state: "failed", attempts: 8 },
    ]);
  });

  test("disabling mid-flight cancels what waits; the attempt under way is recorded, not retried", async () => {
    const h = await addHook(alice);
    const got = arrivals(1);
    const held = gate();
    rx.answer(async () => {
      got.tick();
      await held.promise;
      return { status: 500 };
    });
    await remember(alice, "a memory being sent while its webhook is disabled");
    const sweep = hooks.sweep();
    await got.promise;
    await remember(alice, "a memory queued while the first is being sent");
    await json(
      call(alice, "PATCH", `/settings/webhooks/${h.id}`, { enabled: false }),
      200,
    );
    held.open();
    await sweep;
    const rows = await deliveries();
    expect(rows.map((r) => [r.state, r.attempts, r.lastStatus]).sort()).toEqual(
      [
        ["cancelled", 0, null],
        ["cancelled", 1, 500],
      ],
    );
    const [w] = await t.db.select().from(webhooks).where(eq(webhooks.id, h.id));
    expect(w).toMatchObject({
      state: "disabled",
      disabledReason: "by_you",
      lastStatus: 500,
    });
    expect(rx.hits).toHaveLength(1);
  });

  test("deleting mid-flight drops its deliveries; the attempt under way finishes", async () => {
    const h = await addHook(alice);
    const got = arrivals(1);
    const held = gate();
    rx.answer(async () => {
      got.tick();
      await held.promise;
      return { status: 500 };
    });
    await remember(alice, "a memory being sent while its webhook is deleted");
    const metered = sender();
    const sweep = metered.sweep();
    await got.promise;
    await json(call(alice, "DELETE", `/settings/webhooks/${h.id}`), 204);
    held.open();
    await sweep;
    expect(await deliveries()).toEqual([]);
    expect(rx.hits).toHaveLength(1);
    expect(metered.metrics.render()).toContain(
      'impression_webhook_deliveries_total{outcome="cancelled"} 1',
    );
  });
});

/** A promise a test opens when it chooses. */
function gate() {
  let open = () => {};
  const promise = new Promise<void>((r) => {
    open = r;
  });
  return { promise, open };
}

/** Opens once `n` requests have reached the receiver. */
function arrivals(n: number) {
  const g = gate();
  let seen = 0;
  return {
    promise: g.promise,
    tick() {
      if (++seen >= n) g.open();
    },
  };
}

/** Holds `hooks.payload` once: `built` opens when the body is read, and the POST waits for `go`. */
function holdAfterPayload(h = hooks) {
  const built = gate();
  const go = gate();
  const real = h.payload.bind(h);
  let first = true;
  const spy = vi.spyOn(h, "payload").mockImplementation(async (...args) => {
    const p = await real(...args);
    if (first) {
      first = false;
      built.open();
      await go.promise;
    }
    return p;
  });
  return {
    built: built.promise,
    go: go.open,
    restore: () => spy.mockRestore(),
  };
}

/** Resolves once a session waits on an advisory lock in this database, or `stop` says so. */
async function lockWaiter(stop: () => boolean = () => false) {
  await until("a session to wait on an advisory lock", async () => {
    if (stop()) return true;
    const [r] = await t.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
    return (r?.n ?? 0) > 0;
  });
}

const idsOf = (hits: Hit[]) =>
  hits.map((h) => h.headers["webhook-id"] as string);

describe("who owns an attempt (AC5, AC8, AC12, AC14, AC15)", () => {
  test("an 8th attempt that waits behind slow receivers is sent, never failed unsent", async () => {
    const h = await addHook(alice);
    for (let i = 0; i < 6; i++)
      await remember(alice, `memory ${i} for a slow receiver`, {
        dedup: false,
      });
    // Each is on its last attempt, so a lease that runs out unsent would fail it.
    await t.db.execute(sql`UPDATE webhook_deliveries SET attempts = 7`);
    const held = gate();
    const four = arrivals(4);
    let n = 0;
    rx.answer(async () => {
      four.tick();
      if (++n <= 4) await held.promise;
      return { status: 200 };
    });
    const a = sender();
    const sweepA = a.sweep(); // its 4 workers are held
    await four.promise;
    const inFlight = idsOf(rx.hits);
    // A slow receiver outlasts any lease a claim took on rows A hasn't reached.
    await t.db.execute(sql`
      UPDATE webhook_deliveries SET lease_until = now() - interval '1 second'
      WHERE state = 'sending' AND id NOT IN (${sql.join(
        inFlight.map((i) => sql`${i}::uuid`),
        sql`, `,
      )})`);
    const other = createDb(t.url);
    try {
      expect(await sender({}, other.db).sweep()).toBe(2);
    } finally {
      await other.close();
    }
    held.open();
    await sweepA;
    const ids = idsOf(rx.hits);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    const rows = await deliveries();
    expect(rows.map((r) => [r.state, r.attempts])).toEqual(
      Array.from({ length: 6 }, () => ["delivered", 8]),
    );
    const [w] = await t.db.select().from(webhooks).where(eq(webhooks.id, h.id));
    expect(w?.state).toBe("active");
  });

  test("an error before the POST counts as a failed attempt, so one that always recurs fails at 8", async () => {
    const h = await addHook(alice);
    await remember(alice, "a memory whose payload can never be read");
    vi.spyOn(hooks, "payload").mockRejectedValue(new Error("db hiccup"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = Date.now();
    expect(await hooks.sweep()).toBe(1);
    expect(err).toHaveBeenCalled();
    const [d1] = await deliveries();
    expect(d1).toMatchObject({
      state: "pending",
      attempts: 1,
      lastError: "not sent: the delivery couldn't be prepared",
    });
    // On the normal retry schedule, not straight back into the next sweep.
    const wait =
      (d1 as { nextAttemptAt: Date }).nextAttemptAt.getTime() - before;
    expect(wait).toBeGreaterThan(23_000);
    // Capped: a loop that gave attempts back would run all 20 sweeps.
    for (let i = 0; i < 20; i++) {
      await t.db.execute(
        sql`UPDATE webhook_deliveries SET next_attempt_at = now() WHERE state = 'pending'`,
      );
      if ((await hooks.sweep()) === 0) break;
    }
    expect(rx.hits).toEqual([]);
    expect(await deliveries()).toMatchObject([
      { state: "failed", attempts: 8 },
    ]);
    const [w] = await t.db.select().from(webhooks).where(eq(webhooks.id, h.id));
    expect(w).toMatchObject({ state: "disabled", disabledReason: "failing" });
  });

  test("a late answer from a lost lease doesn't overwrite the new owner's result", async () => {
    await addHook(alice);
    await remember(alice, "a memory whose first sender stalls");
    const held = gate();
    const one = arrivals(1);
    let n = 0;
    rx.answer(async () => {
      one.tick();
      if (++n === 1) {
        await held.promise;
        return { status: 500 };
      }
      return { status: 200 };
    });
    const sweepA = sender().sweep();
    await one.promise;
    // A stalls past its lease mid-POST; B takes the row over and delivers it.
    await t.db.execute(
      sql`UPDATE webhook_deliveries SET lease_until = now() - interval '1 second'`,
    );
    expect(await sender().sweep()).toBe(1);
    held.open();
    await sweepA;
    expect(await deliveries()).toMatchObject([
      { state: "delivered", attempts: 2, lastStatus: 200 },
    ]);
  });

  test("a memory hard-deleted after its change was read and before the sender locks it is not sent", async () => {
    await addHook(alice);
    const m = await remember(alice, "Secrets live in 1password");
    // Pause the sender after it read the event, before it takes the memory's lock.
    const reached = gate();
    const go = gate();
    const real = hooks.payload.bind(hooks);
    vi.spyOn(hooks, "payload").mockImplementation((c, owner, hold) =>
      real(c, owner, async (ids) => {
        reached.open();
        await go.promise;
        await hold?.(ids);
      }),
    );
    const sweep = hooks.sweep();
    await reached.promise;
    await json(call(alice, "DELETE", `/memories/${m.id}?hard=true`), 204);
    go.open();
    await sweep;
    vi.restoreAllMocks();
    await drain();
    expect(rx.hits.map((h) => h.json.type)).toEqual(["memory.deleted"]);
    for (const hit of rx.hits) expect(hit.body).not.toMatch(/1password/);
  });

  test("a hard delete waits for a POST under way, and no POST after it carries the text", async () => {
    await addHook(alice);
    const m = await remember(alice, "Secrets live in 1password");
    // At each arrival: was the memory still there? Text may leave only then.
    const present: boolean[] = [];
    rx.answer(async (hit) => {
      if (hit.json.type !== "memory.deleted")
        present.push(
          (
            await t.db
              .select({ id: memories.id })
              .from(memories)
              .where(eq(memories.id, m.id))
          ).length > 0,
        );
      return { status: 200 };
    });
    // Hold the first POST after the sender checked it still owns the claim.
    const called = gate();
    const go = gate();
    const real = hooks.post.bind(hooks);
    let first = true;
    vi.spyOn(hooks, "post").mockImplementation(async (...args) => {
      if (first) {
        first = false;
        called.open();
        await go.promise;
      }
      return real(...args);
    });
    const sweep = hooks.sweep();
    await called.promise;
    let settled = false;
    const del = json(
      call(alice, "DELETE", `/memories/${m.id}?hard=true`),
      204,
    ).finally(() => {
      settled = true;
    });
    // Either the delete finishes now, or it waits on the sender's lock.
    await Promise.race([del, lockWaiter(() => settled)]);
    go.open();
    await sweep;
    await del;
    await drain();
    expect(present).toEqual([true]);
    expect(rx.hits.map((h) => h.json.type)).toEqual([
      "memory.saved",
      "memory.deleted",
    ]);
  });

  test("disable then re-enable while a POST is held: its result is recorded, it is cancelled, never sent again", async () => {
    const h = await addHook(alice);
    const held = gate();
    const one = arrivals(1);
    rx.answer(async () => {
      one.tick();
      await held.promise;
      return { status: 500 };
    });
    await remember(alice, "a memory sent while its webhook goes off and on");
    const sweep = hooks.sweep();
    await one.promise;
    const path = `/settings/webhooks/${h.id}`;
    await json(call(alice, "PATCH", path, { enabled: false }), 200);
    await json(call(alice, "PATCH", path, { enabled: true }), 200);
    held.open();
    await sweep;
    expect(await deliveries()).toMatchObject([
      { state: "cancelled", attempts: 1, lastStatus: 500 },
    ]);
    rx.reset();
    await t.db.execute(
      sql`UPDATE webhook_deliveries SET next_attempt_at = now(), lease_until = now()`,
    );
    await drain();
    expect(rx.hits).toEqual([]);
  });

  test("disabled while a POST is held, a 2xx answer is delivered: the receiver got it", async () => {
    const h = await addHook(alice);
    const held = gate();
    const one = arrivals(1);
    rx.answer(async () => {
      one.tick();
      await held.promise;
      return { status: 204 };
    });
    await remember(alice, "a memory delivered while its webhook goes off");
    const sweep = hooks.sweep();
    await one.promise;
    await json(
      call(alice, "PATCH", `/settings/webhooks/${h.id}`, { enabled: false }),
      200,
    );
    held.open();
    await sweep;
    expect(await deliveries()).toMatchObject([
      { state: "delivered", attempts: 1, lastStatus: 204 },
    ]);
    rx.reset();
    await json(
      call(alice, "PATCH", `/settings/webhooks/${h.id}`, { enabled: true }),
      200,
    );
    await drain();
    expect(rx.hits).toEqual([]);
  });

  test("disable then re-enable between claim and POST: nothing is sent, and it is cancelled", async () => {
    const h = await addHook(alice);
    await remember(alice, "a memory claimed just before its webhook goes off");
    const hold = holdAfterPayload();
    try {
      const sweep = hooks.sweep();
      await hold.built;
      const path = `/settings/webhooks/${h.id}`;
      await json(call(alice, "PATCH", path, { enabled: false }), 200);
      await json(call(alice, "PATCH", path, { enabled: true }), 200);
      hold.go();
      await sweep;
    } finally {
      hold.restore();
    }
    await drain();
    expect(rx.hits).toEqual([]);
    expect(await deliveries()).toMatchObject([{ state: "cancelled" }]);
  });
});

describe("webhook changes racing memory changes", () => {
  /** Fewest rounds that still failed before the fix (10 in 100 did then). */
  const ROUNDS = 30;
  test("deleting, disabling and rotating webhooks while sweeps run never fails a memory save", async () => {
    const other = createDb(t.url);
    const statuses: number[] = [];
    try {
      const a = sender();
      const b = sender({}, other.db);
      for (let i = 0; i < ROUNDS; i++) {
        const gone = await addHook(alice);
        const kept = await addHook(alice, { url: rx.url("/second") });
        const path = `/settings/webhooks/${kept.id}`;
        const res = await Promise.all([
          call(alice, "POST", "/memories", {
            scope: "project",
            project: { key: A },
            content: `racing memory number ${i}`,
            dedup: false,
          }),
          call(alice, "DELETE", `/settings/webhooks/${gone.id}`),
          call(alice, "PATCH", path, { enabled: false }),
          call(alice, "POST", `${path}/rotate`),
          a.sweep(),
          b.sweep(),
        ]);
        for (const r of res) if (r instanceof Response) statuses.push(r.status);
        // Both sweeps are done, so nothing they claimed is left mid-send.
        const stuck = await t.db
          .select()
          .from(webhookDeliveries)
          .where(eq(webhookDeliveries.state, "sending"));
        expect(stuck).toEqual([]);
        await json(call(alice, "DELETE", path), 204);
      }
    } finally {
      await other.close();
    }
    expect(statuses.filter((s) => s >= 500)).toEqual([]);
    expect(statuses).toHaveLength(ROUNDS * 4);
  });
});

/** Resolves once `n` sessions on this database wait on a lock. */
async function lockWaiters(n: number) {
  await until(`${n} sessions to wait on a lock`, async () => {
    const [r] = await t.db.execute<{ n: number }>(sql`
      SELECT count(DISTINCT l.pid)::int AS n FROM pg_locks l
      JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = current_database()`);
    return (r?.n ?? 0) >= n;
  });
}

describe("lock order: webhooks before their delivery rows", () => {
  for (const first of ["hard delete", "webhook delete"] as const)
    test(`a hard delete and a webhook delete held at a shared delivery row, the ${first} first, both finish`, async () => {
      const gone = await addHook(alice);
      const kept = await addHook(alice, {
        url: rx.url("/second"),
        events: ["saved", "deleted"],
      });
      const m = await remember(alice, "a memory deleted with its webhook");
      const [shared] = (await deliveries()).filter(
        (d) => d.webhookId === gone.id,
      );
      // The barrier: a row lock both deletes need, held until both wait.
      const locked = gate();
      const release = gate();
      const holder = t.db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT 1 FROM webhook_deliveries WHERE id = ${shared?.id} FOR UPDATE`,
        );
        locked.open();
        await release.promise;
      });
      await locked.promise;
      const hard = () => call(alice, "DELETE", `/memories/${m.id}?hard=true`);
      const hook = () => call(alice, "DELETE", `/settings/webhooks/${gone.id}`);
      const a = first === "hard delete" ? hard() : hook();
      await lockWaiters(1);
      const b = first === "hard delete" ? hook() : hard();
      await lockWaiters(2);
      release.open();
      await holder;
      const statuses = (await Promise.all([a, b])).map((r) => r.status);
      expect(statuses).toEqual([204, 204]);
      const left = await deliveries();
      expect(left.map((d) => [d.webhookId, d.type, d.memoryId])).toEqual([
        [kept.id, "memory.deleted", m.id],
      ]);
    });
});

describe("pruning and metrics (AC17, AC18)", () => {
  test("finished deliveries older than 30 days are removed", async () => {
    const h = await addHook(alice);
    const values = (
      state: "delivered" | "failed" | "cancelled" | "pending",
      days: number,
    ) => ({
      webhookId: h.id,
      type: "memory.deleted",
      memoryId: h.id,
      state,
      finishedAt:
        state === "pending" ? null : sql`now() - ${days} * interval '1 day'`,
      createdAt: sql`now() - ${days} * interval '1 day'`,
      nextAttemptAt: sql`now() + interval '1 hour'`,
    });
    await t.db
      .insert(webhookDeliveries)
      .values([
        values("delivered", 31),
        values("failed", 40),
        values("cancelled", 31),
        values("delivered", 29),
        values("pending", 31),
      ] as never);
    await hooks.sweep();
    const left = (await deliveries()).map((d) => d.state).sort();
    expect(left).toEqual(["delivered", "pending"]);
  });

  test("attempts are counted by outcome", async () => {
    const metered = sender();
    await addHook(alice);
    await remember(alice, "a memory counted in the metrics");
    await drain(metered);
    const text = metered.metrics.render();
    expect(text).toContain(
      'impression_webhook_deliveries_total{outcome="delivered"} 1',
    );
    expect(text).toContain('impression_webhook_sweeps_total{result="ok"}');
  });

  test("a lease that ran out below 8 attempts is counted as expired when reclaimed", async () => {
    const metered = sender();
    await addHook(alice);
    await remember(alice, "a memory whose first sender dies");
    expect((await sender().claim())?.attempts).toBe(1); // ...and never sends.
    await t.db.execute(
      sql`UPDATE webhook_deliveries SET lease_until = now() - interval '1 second'`,
    );
    await drain(metered);
    const text = metered.metrics.render();
    expect(text).toContain(
      'impression_webhook_deliveries_total{outcome="expired"} 1',
    );
    expect(text).toContain(
      'impression_webhook_deliveries_total{outcome="delivered"} 1',
    );
    expect(await deliveries()).toMatchObject([
      { state: "delivered", attempts: 2 },
    ]);
  });

  test("the stalled-sweep alert fires when a waiting delivery is 15 minutes overdue", async () => {
    const rules = JSON.parse(
      readFileSync(
        new URL("../../../ops/grafana/alerts.json", import.meta.url),
        "utf8",
      ),
    ).rules as { uid: string; data: { model: { rawSql?: string } }[] }[];
    const query = rules.find((r) => r.uid === "webhook-sweep-stalled")?.data[0]
      ?.model.rawSql;
    expect(query).toBeTruthy();
    const value = async () =>
      Number(
        (await t.db.execute<{ value: number }>(sql.raw(query as string)))[0]
          ?.value,
      );
    const h = await addHook(alice);
    const row = {
      webhookId: h.id,
      type: "memory.deleted",
      memoryId: h.id,
    };
    await t.db.insert(webhookDeliveries).values({
      ...row,
      nextAttemptAt: sql`now() - interval '14 minutes'`,
    } as never);
    expect(await value()).toBe(0);
    await t.db.insert(webhookDeliveries).values({
      ...row,
      nextAttemptAt: sql`now() - interval '16 minutes'`,
    } as never);
    expect(await value()).toBe(1);
  });
});

describe("the sweep's schedule", () => {
  /** Starts sweeping on fake timers; `swept` waits until `n` sweeps ended. */
  function start(h: Webhooks) {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const due = vi.spyOn(h, "nextDue");
    const timer = h.start();
    const swept = (n: number) =>
      until(`sweep ${n}`, () => {
        vi.advanceTimersByTime(0); // The receiver answers on a 0 ms timer.
        return due.mock.settledResults[n - 1]?.type === "fulfilled";
      });
    return { timer, due, swept };
  }

  test("with nothing waiting, it leaves the database alone for hours", async () => {
    const h = sender();
    const sweep = vi.spyOn(h, "sweep");
    const { timer, due, swept } = start(h);
    await swept(1);
    expect(await due.mock.results[0]?.value).toBeNull();
    await vi.advanceTimersByTimeAsync(5 * 3600_000);
    expect(sweep).toHaveBeenCalledTimes(1);
    timer.stop();
  });

  test("a prune that hits its cap is followed by another soon", async () => {
    const h = sender();
    const hook = await addHook(alice);
    await t.db.execute(sql`
      INSERT INTO webhook_deliveries (webhook_id, memory_id, type, state, finished_at)
      SELECT ${hook.id}::uuid, gen_random_uuid(), 'memory.deleted', 'delivered',
        now() - interval '31 days'
      FROM generate_series(1, 1001)`);
    const { timer, due, swept } = start(h);
    await swept(1);
    expect(await deliveries()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    await swept(2);
    expect(await deliveries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5 * 3600_000);
    expect(due).toHaveBeenCalledTimes(2);
    timer.stop();
  });

  test("a change is sent once its request ends, and retried when due", async () => {
    const h = sender();
    let wake = () => {};
    const waking = createApp(t.db, fakeProviders(), {
      github: cfg,
      githubClient: {} as never,
      webhooks: h,
      onRequest: () => wake(),
    });
    await addHook(alice);
    rx.answer(() => ({ status: rx.hits.length === 1 ? 500 : 200 }));
    const { timer, due, swept } = start(h);
    wake = timer.wake;
    await swept(1);
    await vi.advanceTimersByTimeAsync(3600_000);

    // Someone without a token can't cause a sweep.
    expect(
      (await call("nope", "GET", "/memories", undefined, waking)).status,
    ).toBe(401);
    await json(
      call(
        alice,
        "POST",
        "/memories",
        { scope: "project", project: { key: A }, content: "sent right away" },
        waking,
      ),
    );
    await swept(2);
    expect(due).toHaveBeenCalledTimes(2);
    expect(rx.hits).toHaveLength(1);
    const wait = (await due.mock.results[1]?.value) as number;
    expect(wait).toBeGreaterThan(20_000);
    expect(wait).toBeLessThanOrEqual(36_000);

    await t.db.execute(
      sql`UPDATE webhook_deliveries SET next_attempt_at = now() WHERE state = 'pending'`,
    );
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(due).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await swept(3);
    expect(rx.hits).toHaveLength(2);
    expect(await due.mock.results[2]?.value).toBeNull();
    timer.stop();
  });

  test("starting sends what a crashed process queued, and waits for its lease", async () => {
    const h = sender();
    await addHook(alice);
    await remember(alice, "claimed by a process that died");
    await sender({ leaseMs: 40_000 }).claim();
    await remember(alice, "queued by a process that died");
    const { timer, due, swept } = start(h);
    await swept(1);
    expect(rx.hits).toHaveLength(1);
    const wait = (await due.mock.results[0]?.value) as number;
    expect(wait).toBeGreaterThan(20_000);
    expect(wait).toBeLessThanOrEqual(40_000);

    await t.db.execute(
      sql`UPDATE webhook_deliveries SET lease_until = now() WHERE state = 'sending'`,
    );
    await vi.advanceTimersByTimeAsync(wait);
    await swept(2);
    expect(rx.hits).toHaveLength(2);
    expect((await deliveries()).map((d) => d.state)).toEqual([
      "delivered",
      "delivered",
    ]);
    timer.stop();
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
