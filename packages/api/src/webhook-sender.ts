import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { request } from "node:https";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db, Queryer } from "./db/client.js";
import {
  memories,
  projects,
  webhookDeliveries,
  webhooks,
} from "./db/schema.js";
import { PASS_BY } from "./events.js";
import { toDto } from "./memories.js";
import { tokenCipher } from "./token-cipher.js";
import { Metrics } from "./usage.js";
import {
  type AddressPolicy,
  BlockedAddress,
  checkLiteralHost,
  guardedLookup,
} from "./webhook-address.js";

/** A delivery is tried this many times, the first included, then marked failed. */
export const MAX_ATTEMPTS = 8;
/** Seconds after the first attempt each retry is due (spec AC6). */
export const RETRY_AFTER_S = [30, 120, 600, 1800, 7200, 28_800, 86_400];
/** An attempt fails unless the receiver answers within this. */
export const TIMEOUT_MS = 10_000;
/** How long a claimed attempt is the claimer's: past the timeout, with room to record the result. */
export const LEASE_MS = TIMEOUT_MS + 30_000;
/** How often the sweep runs. */
export const SWEEP_MS = 15_000;
/** Finished deliveries older than this are removed. */
const KEEP_DAYS = 30;
const CLAIM_LIMIT = 50;
const PER_WEBHOOK = 10;
const PARALLEL = 4;
const PRUNE_LIMIT = 1000;

export type DeliveryState =
  | "pending"
  | "sending"
  | "delivered"
  | "failed"
  | "cancelled";

export type DeliveryEvent =
  /** A sweep claims it: the attempt counts now, so a crash still uses one up. */
  | { type: "claim" }
  /** The attempt finished. `webhookActive` is false once the webhook was disabled or deleted. */
  | { type: "answered"; ok: boolean; webhookActive: boolean }
  /** The claimer died: its lease ran out before it recorded a result. */
  | { type: "leaseExpired" }
  /** The webhook was disabled or deleted. */
  | { type: "webhookStopped" }
  /** A finished delivery is old enough to remove. */
  | { type: "prune" };

export interface Delivery {
  state: DeliveryState;
  attempts: number;
}

/**
 * The delivery state machine (webhooks plan). Returns the next state, "pruned"
 * when the row goes, or null when the event doesn't apply in this state.
 * The sweep's SQL follows it; the finish step calls it directly.
 */
export function nextDelivery(
  d: Delivery,
  e: DeliveryEvent,
): Delivery | "pruned" | null {
  const finished =
    d.state === "delivered" || d.state === "failed" || d.state === "cancelled";
  switch (e.type) {
    case "claim":
      return d.state === "pending" && d.attempts < MAX_ATTEMPTS
        ? { state: "sending", attempts: d.attempts + 1 }
        : null;
    case "answered":
      if (d.state !== "sending") return null;
      if (e.ok) return { ...d, state: "delivered" };
      if (!e.webhookActive) return { ...d, state: "cancelled" };
      return {
        ...d,
        state: d.attempts >= MAX_ATTEMPTS ? "failed" : "pending",
      };
    case "leaseExpired":
      if (d.state !== "sending") return null;
      return {
        ...d,
        state: d.attempts >= MAX_ATTEMPTS ? "failed" : "pending",
      };
    case "webhookStopped":
      return d.state === "pending" ? { ...d, state: "cancelled" } : null;
    case "prune":
      return finished ? "pruned" : null;
  }
}

/** Milliseconds from a failed attempt until the next, from AC6's schedule, give or take 20 %. */
export function retryDelayMs(attempts: number, rand = Math.random): number {
  const at = RETRY_AFTER_S[attempts - 1] ?? (RETRY_AFTER_S.at(-1) as number);
  const prev = attempts > 1 ? (RETRY_AFTER_S[attempts - 2] as number) : 0;
  return Math.round((at - prev) * 1000 * (0.8 + 0.4 * rand()));
}

/** A new signing secret: `whsec_` and 32 random bytes, base64, as Standard Webhooks has it. */
export function newSecret(): string {
  return `whsec_${randomBytes(32).toString("base64")}`;
}

/** The Standard Webhooks signature: HMAC-SHA256 over `id.timestamp.body`. */
export function sign(
  secret: string,
  id: string,
  timestamp: number,
  body: string,
): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

export interface AttemptResult {
  /** The receiver's status, or null when it never answered. */
  status: number | null;
  error: string | null;
  /** The host resolved to an address webhooks may not reach. */
  blocked: boolean;
}

export interface WebhookOptions extends AddressPolicy {
  /** Extra CA certificates to trust: tests' local receiver. */
  ca?: string | Buffer;
  timeoutMs?: number;
  leaseMs?: number;
  metrics?: Metrics;
}

interface Claimed extends Record<string, unknown> {
  id: string;
  webhook_id: string;
  event_id: string | null;
  memory_id: string | null;
  type: string;
  attempts: number;
  created_at: string | Date;
}

const iso = (d: string | Date) => new Date(d).toISOString();

/**
 * Sends webhook deliveries. Holds the key webhook URLs and secrets are sealed
 * with, and the address policy every send goes through. Logs carry delivery
 * and webhook ids, never a URL.
 */
export class Webhooks {
  private cipher: ReturnType<typeof tokenCipher>;
  readonly metrics: Metrics;
  private timeoutMs: number;
  private leaseMs: number;

  constructor(
    private db: Db,
    /** The GitHub client secret the sealing key is derived from. */
    secret: string,
    readonly opts: WebhookOptions = {},
  ) {
    this.cipher = tokenCipher(secret, "webhooks");
    this.metrics = opts.metrics ?? new Metrics();
    this.timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
    this.leaseMs = opts.leaseMs ?? LEASE_MS;
  }

  seal(plain: string) {
    return this.cipher.seal(plain);
  }

  open(sealed: string) {
    return this.cipher.open(sealed);
  }

  /** POSTs one signed body. Never throws; a failure is in the result. */
  post(
    rawUrl: string,
    secret: string,
    id: string,
    body: string,
  ): Promise<AttemptResult> {
    let url: URL;
    try {
      url = new URL(rawUrl);
      checkLiteralHost(url.hostname, this.opts);
    } catch (err) {
      return Promise.resolve({
        status: null,
        error: err instanceof BlockedAddress ? err.message : "invalid URL",
        blocked: err instanceof BlockedAddress,
      });
    }
    const timestamp = Math.floor(Date.now() / 1000);
    return new Promise((resolve) => {
      let done = false;
      const finish = (r: AttemptResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(r);
      };
      const req = request(
        {
          hostname: url.hostname.replace(/^\[|\]$/g, ""),
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
            "user-agent": "Impression-Webhooks/1",
            "webhook-id": id,
            "webhook-timestamp": String(timestamp),
            "webhook-signature": sign(secret, id, timestamp, body),
          },
          // A fresh connection each time, so every attempt resolves and checks again.
          agent: false,
          lookup: guardedLookup(this.opts),
          ...(this.opts.ca ? { ca: this.opts.ca } : {}),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          res.destroy();
          const ok = status >= 200 && status < 300;
          finish({
            status,
            error: ok
              ? null
              : status >= 300 && status < 400
                ? `redirected with ${status}, not followed`
                : `answered ${status}`,
            blocked: false,
          });
        },
      );
      const timer = setTimeout(
        () =>
          req.destroy(
            new Error(`no answer within ${this.timeoutMs / 1000} seconds`),
          ),
        this.timeoutMs,
      );
      req.on("error", (err) => {
        const blocked =
          err instanceof BlockedAddress ||
          err.message.startsWith("blocked address");
        finish({ status: null, error: err.message.slice(0, 500), blocked });
      });
      req.end(body);
    });
  }

  /**
   * One pass: settle leases that ran out, claim what is due, send it, and prune
   * old rows. Returns how many attempts it made.
   */
  async sweep(): Promise<number> {
    try {
      await this.expire();
      const claimed = await this.claim();
      let next = 0;
      const worker = async () => {
        while (next < claimed.length) {
          const c = claimed[next++] as Claimed;
          await this.attempt(c).catch((err) =>
            console.error(
              `webhook delivery ${c.id} (webhook ${c.webhook_id}) failed to send:`,
              err instanceof Error ? err.message : err,
            ),
          );
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, worker));
      await this.prune();
      this.metrics.inc(
        "impression_webhook_sweeps_total",
        "Webhook delivery sweeps.",
        { result: "ok" },
      );
      return claimed.length;
    } catch (err) {
      this.metrics.inc(
        "impression_webhook_sweeps_total",
        "Webhook delivery sweeps.",
        { result: "error" },
      );
      throw err;
    }
  }

  /** Sweeps every SWEEP_MS. A sweep still running makes the next one skip. */
  start(every = SWEEP_MS): () => void {
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        await this.sweep();
      } catch (err) {
        console.error(
          "webhook sweep failed:",
          err instanceof Error ? err.message : err,
        );
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(tick, every);
    timer.unref();
    return () => clearInterval(timer);
  }

  private count(outcome: string, by = 1) {
    if (by > 0)
      this.metrics.inc(
        "impression_webhook_deliveries_total",
        "Webhook delivery attempts, by outcome.",
        { outcome },
        by,
      );
  }

  /**
   * Leases that ran out: a claimer died mid-attempt. With attempts left the row
   * is claimable again (claim reads it as pending); with none it is failed. Rows
   * of a webhook that is no longer active are cancelled, whatever their state.
   */
  private async expire() {
    const stopped = await this.db.execute<{ id: string }>(sql`
      UPDATE webhook_deliveries d
      SET state = 'cancelled', finished_at = now(), lease_until = NULL
      FROM webhooks w
      WHERE w.id = d.webhook_id AND w.state <> 'active'
        AND (d.state = 'pending' OR (d.state = 'sending' AND d.lease_until <= now()))
      RETURNING d.id`);
    this.count("cancelled", stopped.length);
    const failed = await this.db.execute<{
      id: string;
      webhook_id: string;
      created_at: string;
    }>(sql`
      UPDATE webhook_deliveries
      SET state = 'failed', finished_at = now(), lease_until = NULL,
        last_error = 'the last attempt never finished'
      WHERE state = 'sending' AND lease_until <= now() AND attempts >= ${MAX_ATTEMPTS}
      RETURNING id, webhook_id, created_at`);
    for (const f of failed)
      await this.db.transaction((tx) =>
        disableIfFailing(tx, f.webhook_id, f.created_at),
      );
    this.count("failed", failed.length);
  }

  /**
   * Claims due deliveries, at most CLAIM_LIMIT and PER_WEBHOOK each, counting
   * the attempt and taking a lease in the same statement. Rows another sweep
   * holds are skipped, so no two send one delivery at once. Commits before any
   * POST, so no transaction stays open across HTTP.
   */
  async claim(): Promise<Claimed[]> {
    return this.db.transaction(async (tx) => {
      const due = await tx.execute<{ id: string; webhook_id: string }>(sql`
        SELECT d.id, d.webhook_id FROM webhook_deliveries d
        JOIN webhooks w ON w.id = d.webhook_id
        WHERE w.state = 'active' AND d.attempts < ${MAX_ATTEMPTS} AND (
          (d.state = 'pending' AND d.next_attempt_at <= now())
          OR (d.state = 'sending' AND d.lease_until <= now()))
        ORDER BY d.next_attempt_at, d.id
        LIMIT ${CLAIM_LIMIT * 4}
        FOR UPDATE OF d SKIP LOCKED`);
      const per = new Map<string, number>();
      const ids: string[] = [];
      for (const d of due) {
        const n = per.get(d.webhook_id) ?? 0;
        if (n >= PER_WEBHOOK) continue;
        per.set(d.webhook_id, n + 1);
        ids.push(d.id);
        if (ids.length >= CLAIM_LIMIT) break;
      }
      if (ids.length === 0) return [];
      return tx.execute<Claimed>(sql`
        UPDATE webhook_deliveries
        SET state = 'sending', attempts = attempts + 1,
          lease_until = clock_timestamp() + ${this.leaseMs} * interval '1 millisecond'
        WHERE id IN (${sql.join(
          ids.map((i) => sql`${i}::uuid`),
          sql`, `,
        )})
        RETURNING id, webhook_id, event_id, memory_id, type, attempts, created_at`);
    });
  }

  /** Builds and sends one claimed attempt, then records its result. */
  async attempt(c: Claimed) {
    const [w] = await this.db
      .select()
      .from(webhooks)
      .where(eq(webhooks.id, c.webhook_id));
    if (!w) return; // Deleted: its deliveries went with it.
    const url = this.open(w.urlSealed);
    const secret = this.open(w.secretSealed);
    if (!url || !secret) {
      await this.db.transaction(async (tx) => {
        await tx
          .update(webhooks)
          .set({ state: "disabled", disabledReason: "secret_unreadable" })
          .where(and(eq(webhooks.id, w.id), eq(webhooks.state, "active")));
        await cancelPending(tx, w.id);
      });
      console.error(
        `webhook ${w.id} disabled: its URL or secret can't be read with the current key`,
      );
      return this.finish(c, {
        status: null,
        error: "the webhook's URL or secret can't be read",
        blocked: false,
      });
    }
    const payload = await this.payload(c, w.owner);
    const r = payload
      ? await this.post(url, secret, c.id, JSON.stringify(payload))
      : { status: null, error: "the change is gone", blocked: false };
    return this.finish(c, r, payload === null);
  }

  /**
   * Records an attempt's result on the delivery and its webhook, if this claim
   * still holds the row: a webhook deleted meanwhile took the row with it.
   */
  private async finish(c: Claimed, r: AttemptResult, drop = false) {
    const ok = r.status !== null && r.status >= 200 && r.status < 300;
    const outcome = await this.db.transaction(async (tx) => {
      // The delivery, then its webhook: the same order as everywhere else.
      const [d] = await tx.execute<{ created_at: string }>(sql`
        SELECT created_at FROM webhook_deliveries
        WHERE id = ${c.id} AND state = 'sending' AND attempts = ${c.attempts}
        FOR UPDATE`);
      if (!d) return null;
      // NO KEY, so it doesn't wait on memory changes, whose deliveries hold
      // a key-share lock on the webhook until they commit.
      const [w] = await tx.execute<{ state: string }>(
        sql`SELECT state FROM webhooks WHERE id = ${c.webhook_id} FOR NO KEY UPDATE`,
      );
      if (!w) return null;
      const next = nextDelivery(
        { state: "sending", attempts: c.attempts },
        {
          type: "answered",
          ok,
          webhookActive: w.state === "active" && !drop,
        },
      ) as Delivery;
      const state = next.state;
      const finished = state !== "pending";
      await tx
        .update(webhookDeliveries)
        .set({
          state,
          lastStatus: r.status,
          lastError: r.error,
          leaseUntil: null,
          ...(finished ? { finishedAt: sql`now()` } : {}),
          ...(state === "pending"
            ? {
                nextAttemptAt: sql`clock_timestamp() + ${retryDelayMs(c.attempts)} * interval '1 millisecond'`,
              }
            : {}),
        })
        .where(eq(webhookDeliveries.id, c.id));
      await tx
        .update(webhooks)
        .set({
          lastStatus: r.status,
          lastError: r.error,
          ...(ok
            ? { lastSuccessAt: sql`now()` }
            : { lastFailureAt: sql`now()` }),
        })
        .where(eq(webhooks.id, c.webhook_id));
      if (state === "failed")
        await disableIfFailing(tx, c.webhook_id, d.created_at);
      return state;
    });
    if (!outcome) return;
    this.count(
      r.blocked
        ? "blocked"
        : outcome === "pending"
          ? "retry"
          : (outcome as string),
    );
    if (outcome === "failed")
      console.error(
        `webhook delivery ${c.id} (webhook ${c.webhook_id}) failed after ${c.attempts} attempts: ${r.error}`,
      );
  }

  /** Removes finished deliveries older than KEEP_DAYS, PRUNE_LIMIT a sweep. */
  async prune(): Promise<number> {
    const gone = await this.db.execute(sql`
      DELETE FROM webhook_deliveries WHERE id IN (
        SELECT id FROM webhook_deliveries
        WHERE finished_at IS NOT NULL
          AND state IN ('delivered', 'failed', 'cancelled')
          AND finished_at < now() - ${KEEP_DAYS} * interval '1 day'
        LIMIT ${PRUNE_LIMIT})`);
    return gone.count;
  }

  /**
   * The body of one attempt, read now: the change from its event row, and the
   * memories as they are at send time. Null when the change is gone.
   */
  async payload(c: Claimed, owner: string) {
    if (c.type === "memory.deleted")
      return {
        type: c.type,
        timestamp: iso(c.created_at),
        data: {
          event: { kind: "deleted", actor: "person" },
          memory: { id: c.memory_id },
          related: [],
        },
      };
    if (!c.event_id) return null;
    const [e] = await this.db.execute<{
      id: string;
      memory_id: string;
      kind: string;
      actor: string;
      reason: string;
      session_id: string | null;
      detail: Record<string, unknown>;
      undoes: string | null;
      created_at: string;
      source: string | null;
      undoes_kind: string | null;
      undoes_detail: Record<string, unknown> | null;
    }>(sql`
      SELECT e.id, e.memory_id, e.kind, e.actor, e.reason, e.session_id, e.detail,
        e.undoes, e.created_at, s.source, u.kind AS undoes_kind, u.detail AS undoes_detail
      FROM memory_events e
      LEFT JOIN sessions s ON s.id = e.session_id
      LEFT JOIN memory_events u ON u.id = e.undoes
      WHERE e.id = ${c.event_id}`);
    if (!e) return null;
    const d = e.detail ?? {};
    const ids = (v: unknown) =>
      Array.isArray(v)
        ? v.flatMap((x) => (typeof x?.id === "string" ? [x.id as string] : []))
        : [];
    const str = (v: unknown) => (typeof v === "string" ? [v] : []);
    const memoryId =
      e.kind === "rewritten" && typeof d.replacement === "string"
        ? d.replacement
        : e.memory_id;
    let related: string[] = [];
    if (e.kind === "superseded") related = ids(d.replaced);
    if (e.kind === "rewritten") related = [e.memory_id];
    if (e.kind === "undone") {
      // What the undo put back, or retired, besides its own memory.
      const u = e.undoes_detail ?? {};
      if (e.undoes_kind === "superseded") related = ids(u.replaced);
      if (e.undoes_kind === "rewritten") related = str(u.replacement);
    }
    const memoryRows = await readMemories(
      this.db,
      [memoryId, ...related],
      owner,
    );
    const memory = memoryRows.get(memoryId);
    if (!memory) return null;
    const previous =
      c.type !== "memory.updated"
        ? undefined
        : e.kind === "undone"
          ? d.contentBefore
          : d.before;
    return {
      type: c.type,
      timestamp: iso(e.created_at),
      data: {
        event: {
          id: e.id,
          kind: e.kind,
          actor: d.by === PASS_BY ? "pass" : e.actor,
          reason: e.reason,
          ...(e.session_id ? { sessionId: e.session_id } : {}),
          ...(e.source ? { source: e.source } : {}),
          ...(e.undoes
            ? { undoes: { id: e.undoes, kind: e.undoes_kind } }
            : {}),
        },
        memory,
        related: related.flatMap((r) => {
          const m = memoryRows.get(r);
          return m ? [m] : [];
        }),
        ...(typeof previous === "string" ? { previous } : {}),
      },
    };
  }

  /**
   * POSTs a signed `webhook.test` event now and records the answer on the
   * webhook. It is no delivery, so it doesn't count as the webhook's last success.
   */
  async sendTest(w: typeof webhooks.$inferSelect) {
    const url = this.open(w.urlSealed);
    const secret = this.open(w.secretSealed);
    if (!url || !secret)
      return {
        status: null,
        error: "the webhook's URL or secret can't be read; add it again",
      };
    const body = JSON.stringify({
      type: "webhook.test",
      timestamp: new Date().toISOString(),
      data: { webhook: { id: w.id } },
    });
    const r = await this.post(url, secret, randomUUID(), body);
    await this.db
      .update(webhooks)
      .set({ lastStatus: r.status, lastError: r.error })
      .where(eq(webhooks.id, w.id));
    return { status: r.status, error: r.error };
  }
}

/** Memories by id as the memory API returns them, only `owner`'s, anchors left out. */
async function readMemories(db: Db, ids: string[], owner: string) {
  const rows = await db
    .select({ m: memories, key: projects.key })
    .from(memories)
    .leftJoin(projects, eq(projects.id, memories.projectId))
    .where(and(inArray(memories.id, ids), eq(memories.owner, owner)));
  return new Map(rows.map((r) => [r.m.id, toDto(r.m, r.key)]));
}

/** Cancels a webhook's waiting deliveries. One being sent finishes, and is cancelled then. */
export async function cancelPending(db: Queryer, webhookId: string) {
  await db
    .update(webhookDeliveries)
    .set({ state: "cancelled", finishedAt: sql`now()`, leaseUntil: null })
    .where(
      and(
        eq(webhookDeliveries.webhookId, webhookId),
        eq(webhookDeliveries.state, "pending"),
      ),
    );
}

/**
 * After a delivery failed for good: disables its webhook, and cancels what it
 * has waiting, unless a delivery to it succeeded since the failed one was made.
 */
async function disableIfFailing(
  db: Queryer,
  webhookId: string,
  createdAt: string | Date,
) {
  const [w] = await db.execute<{ id: string }>(sql`
    UPDATE webhooks SET state = 'disabled', disabled_reason = 'failing'
    WHERE id = ${webhookId} AND state = 'active'
      AND (last_success_at IS NULL OR last_success_at < ${iso(createdAt)}::timestamptz)
    RETURNING id`);
  if (w) {
    await cancelPending(db, webhookId);
    console.error(`webhook ${webhookId} disabled: its deliveries keep failing`);
  }
}
