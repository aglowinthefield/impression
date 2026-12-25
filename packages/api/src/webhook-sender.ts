import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { request } from "node:https";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Access, ADMIN_ACCESS, memoryVisible } from "./access.js";
import { ReauthRequired, type RepoAccess } from "./repo-access.js";
import type { Db, Queryer } from "./db/client.js";
import {
  apiTokens,
  memories,
  projects,
  webhookDeliveries,
  webhooks,
} from "./db/schema.js";
import {
  mayHavePrevious,
  memoryLockName,
  PASS_BY,
  webhookTakes,
} from "./events.js";
import { toDto } from "./memories.js";
import { startSweeps } from "./sweep-timer.js";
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
/** Room past the timeout for a sender to record an attempt's result. */
const RECORD_MS = 30_000;
/** How long a claimed attempt is the claimer's: past the timeout, with room to record the result. */
export const LEASE_MS = TIMEOUT_MS + RECORD_MS;
/** At least this long between two sweeps, which paces a webhook's deliveries. */
export const SWEEP_MS = 15_000;
/** Finished deliveries older than this are removed. */
const KEEP_DAYS = 30;
/** Attempts one sweep makes at most. */
const CLAIM_LIMIT = 50;
const PER_WEBHOOK = 10;
const PARALLEL = 4;
const PRUNE_LIMIT = 1000;
/** Rows one sweep settles at most, per kind, when their leases ran out. */
const EXPIRE_LIMIT = 100;

export type DeliveryState =
  | "pending"
  | "sending"
  | "delivered"
  | "failed"
  | "cancelled";

export type DeliveryEvent =
  /** A sweep claims it: the attempt counts now, so a crash still uses one up. */
  | { type: "claim" }
  /**
   * The attempt finished: answered, failed to connect, or erred before its
   * POST (a failure that counts like any other). `webhookActive` is false once
   * the webhook was disabled or deleted. A 2xx is delivered even if stopped:
   * the receiver got it.
   */
  | { type: "answered"; ok: boolean; webhookActive: boolean }
  /** The claimer died: its lease ran out before it recorded a result. */
  | { type: "leaseExpired" }
  /**
   * The webhook was disabled or deleted. What waits is cancelled; an attempt
   * under way is marked stopped, so it ends delivered on a 2xx and cancelled
   * otherwise, never retried.
   */
  | { type: "webhookStopped" }
  /** A finished delivery is old enough to remove. */
  | { type: "prune" };

export interface Delivery {
  state: DeliveryState;
  attempts: number;
  /** Its webhook was disabled while it was being sent. Set only while `sending`. */
  stopped?: boolean;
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
      if (e.ok) return { state: "delivered", attempts: d.attempts };
      if (!e.webhookActive || d.stopped)
        return { state: "cancelled", attempts: d.attempts };
      return {
        state: d.attempts >= MAX_ATTEMPTS ? "failed" : "pending",
        attempts: d.attempts,
      };
    case "leaseExpired":
      if (d.state !== "sending") return null;
      if (d.stopped) return { state: "cancelled", attempts: d.attempts };
      return {
        state: d.attempts >= MAX_ATTEMPTS ? "failed" : "pending",
        attempts: d.attempts,
      };
    case "webhookStopped":
      if (d.state === "pending") return { ...d, state: "cancelled" };
      if (d.state === "sending" && !d.stopped) return { ...d, stopped: true };
      return null;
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
  repoAccess?: Pick<RepoAccess, "reposFor">;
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
  /** The last prune stopped at PRUNE_LIMIT, so more old rows may be left. */
  private pruneCapped = false;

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

  /**
   * POSTs one signed body. Never throws; a failure is in the result. One timer
   * bounds the whole attempt, from the DNS lookup through connect, TLS, the
   * request write and the response headers; the body is never read. So a POST
   * ends within the timeout, well inside the lease `own` renews.
   */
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
   * One pass: settle leases that ran out, send what is due, and prune old rows.
   * Each of PARALLEL workers claims one row, sends it, then claims the next, so
   * a claim's lease starts just before its own POST, never while it waits
   * behind others. Returns how many attempts it made.
   */
  async sweep(): Promise<number> {
    try {
      await this.expire();
      const per = new Map<string, number>();
      let made = 0;
      const worker = async () => {
        while (made < CLAIM_LIMIT) {
          made++; // held before the claim, so workers never pass the cap
          const full = [...per].flatMap(([id, n]) =>
            n >= PER_WEBHOOK ? [id] : [],
          );
          const c = await this.claim(full);
          if (!c) {
            made--;
            return;
          }
          per.set(c.webhook_id, (per.get(c.webhook_id) ?? 0) + 1);
          await this.attempt(c);
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, worker));
      await this.prune();
      this.metrics.inc(
        "impression_webhook_sweeps_total",
        "Webhook delivery sweeps.",
        { result: "ok" },
      );
      return made;
    } catch (err) {
      this.metrics.inc(
        "impression_webhook_sweeps_total",
        "Webhook delivery sweeps.",
        { result: "error" },
      );
      throw err;
    }
  }

  /** Sweeps now, when woken, and when a retry is due or a lease runs out. */
  start() {
    return startSweeps("webhook", SWEEP_MS, async () => {
      await this.sweep();
      return this.nextDue();
    });
  }

  /**
   * Milliseconds until the next waiting delivery is due or the next lease runs
   * out, another process's included. Zero when old rows are left to prune,
   * negative when overdue, null when nothing waits.
   */
  async nextDue(): Promise<number | null> {
    if (this.pruneCapped) return 0;
    const [row] = await this.db.execute<{ ms: number | null }>(sql`
      SELECT ceil(extract(epoch FROM min(
        CASE state WHEN 'pending' THEN next_attempt_at ELSE lease_until END
      ) - clock_timestamp()) * 1000)::float8 AS ms
      FROM webhook_deliveries WHERE state IN ('pending', 'sending')`);
    return row?.ms ?? null;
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
   * of a webhook that is no longer active, or was stopped while they were being
   * sent, are cancelled. EXPIRE_LIMIT of each a sweep; the next takes the rest.
   */
  private async expire() {
    const stopped = await this.db.execute<{ id: string }>(sql`
      UPDATE webhook_deliveries u
      SET state = 'cancelled', finished_at = now(), lease_until = NULL
      WHERE u.id IN (
        SELECT d.id FROM webhook_deliveries d
        JOIN webhooks w ON w.id = d.webhook_id
        WHERE (w.state <> 'active' OR d.stopped)
          AND (d.state = 'pending' OR (d.state = 'sending' AND d.lease_until <= now()))
        LIMIT ${EXPIRE_LIMIT})
        AND (u.state = 'pending' OR (u.state = 'sending' AND u.lease_until <= now()))
      RETURNING u.id`);
    this.count("cancelled", stopped.length);
    const due = await this.db.execute<{ id: string; webhook_id: string }>(sql`
      SELECT id, webhook_id FROM webhook_deliveries
      WHERE state = 'sending' AND lease_until <= now() AND attempts >= ${MAX_ATTEMPTS}
        AND NOT stopped
      ORDER BY lease_until, id
      LIMIT ${EXPIRE_LIMIT}`);
    let failed = 0;
    for (const f of due)
      if (await this.failExpired(f.id, f.webhook_id)) failed++;
    this.count("failed", failed);
  }

  /**
   * Fails one delivery whose 8th attempt's lease ran out, and disables its
   * webhook if that is due, in one transaction: a crash between the two would
   * leave the webhook active for good. Locks the webhook first, then the row,
   * the order deleting a webhook takes them in. False if the row moved on.
   */
  private failExpired(id: string, webhookId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT 1 FROM webhooks WHERE id = ${webhookId} FOR NO KEY UPDATE`,
      );
      const [d] = await tx.execute<{ created_at: string }>(sql`
        UPDATE webhook_deliveries
        SET state = 'failed', finished_at = now(), lease_until = NULL,
          last_error = 'the last attempt never finished'
        WHERE id = ${id} AND state = 'sending' AND lease_until <= now()
          AND attempts >= ${MAX_ATTEMPTS} AND NOT stopped
          AND EXISTS (SELECT 1 FROM webhooks w
            WHERE w.id = webhook_id AND w.state = 'active')
        RETURNING created_at`);
      if (!d) return false;
      await disableIfFailing(tx, webhookId, d.created_at);
      return true;
    });
  }

  /**
   * Claims the next due delivery, of a webhook not in `skip`, for a send that
   * starts now: counts the attempt and takes a lease in one statement. Rows
   * another sweep holds are skipped. Commits before the POST, so no
   * transaction stays open across HTTP. A claim alone doesn't license a POST:
   * `own` checks it again just before it.
   */
  async claim(skip: string[] = []): Promise<Claimed | null> {
    const [c] = await this.db.execute<Claimed & { reclaimed: boolean }>(sql`
      WITH due AS (
        SELECT d.id, d.state = 'sending' AS reclaimed FROM webhook_deliveries d
        JOIN webhooks w ON w.id = d.webhook_id
        WHERE w.state = 'active' AND d.attempts < ${MAX_ATTEMPTS} AND NOT d.stopped AND (
          (d.state = 'pending' AND d.next_attempt_at <= now())
          OR (d.state = 'sending' AND d.lease_until <= now()))
          ${
            skip.length > 0
              ? sql`AND d.webhook_id NOT IN (${sql.join(
                  skip.map((i) => sql`${i}::uuid`),
                  sql`, `,
                )})`
              : sql``
          }
        ORDER BY d.next_attempt_at, d.id
        LIMIT 1
        FOR UPDATE OF d SKIP LOCKED)
      UPDATE webhook_deliveries u
      SET state = 'sending', attempts = u.attempts + 1,
        lease_until = clock_timestamp() + ${this.leaseMs} * interval '1 millisecond'
      FROM due WHERE u.id = due.id
      RETURNING u.id, u.webhook_id, u.event_id, u.memory_id, u.type, u.attempts,
        u.created_at, due.reclaimed`);
    if (!c) return null;
    // A claimer died mid-attempt: its attempt counted, and ends here.
    if (c.reclaimed) this.count("expired");
    const { reclaimed: _, ...claimed } = c;
    return claimed;
  }

  /**
   * Sends one claimed attempt and records its result. Every claim uses up an
   * attempt: an error before the POST is recorded as a failed one, retried on
   * the normal schedule, so an error that keeps recurring still ends at 8.
   * Only a claim that stands down (another sweep took the row, or it is gone)
   * records nothing.
   */
  async attempt(c: Claimed) {
    let posted = false;
    try {
      await this.send(c, () => {
        posted = true;
      });
    } catch (err) {
      console.error(
        `webhook delivery ${c.id} (webhook ${c.webhook_id}) failed to send:`,
        err instanceof Error ? err.message : err,
      );
      // After the POST, a failed record leaves the lease to run out instead.
      if (!posted)
        await this.finish(c, {
          status: null,
          error: "not sent: the delivery couldn't be prepared",
          blocked: false,
        }).catch(() => {});
    }
  }

  private async send(c: Claimed, posting: () => void) {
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
        await stopDeliveries(tx, w.id);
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
    // The memory locks are session-level, so a send that reads memory text
    // holds one connection of its own until its POST ends.
    const held: { conn?: Awaited<ReturnType<Db["$client"]["reserve"]>> } = {};
    let r: AttemptResult | "gone" | "disowned";
    try {
      const hold = async (ids: string[]) => {
        const conn = (held.conn ??= await this.db.$client.reserve());
        for (const id of [...new Set(ids)].sort())
          await conn`SELECT pg_advisory_lock_shared(hashtextextended(${memoryLockName(id)}, 0))`;
      };
      const payload = await this.payload(c, w, hold);
      if (!payload) r = "gone";
      else if (!(await this.own(c))) r = "disowned";
      else {
        posting();
        r = await this.post(url, secret, c.id, JSON.stringify(payload));
      }
    } finally {
      if (held.conn) {
        await held.conn`SELECT pg_advisory_unlock_all()`.catch(() => {});
        held.conn.release();
      }
    }
    // Recorded after the locks are let go, so a hard delete waits on the POST alone.
    if (r === "disowned") return this.standDown(c);
    if (r === "gone")
      return this.finish(
        c,
        {
          status: null,
          error: "not sent: the change is gone, or its memory left the project",
          blocked: false,
        },
        true,
      );
    return this.finish(c, r);
  }

  /**
   * Run immediately before a POST. True if this claim still holds the row and
   * may send it: the row exists (a hard delete since the payload was read took
   * it with its event), is still this claim's (`attempts` is the claim's token:
   * another sweep that reclaimed it counted one more), wasn't stopped, and its
   * webhook is active. Then renews the lease past the POST's timeout, so no
   * other sweep can claim the row while the POST is under way.
   */
  private async own(c: Claimed): Promise<boolean> {
    const leaseMs = Math.max(this.leaseMs, this.timeoutMs + RECORD_MS);
    const rows = await this.db.execute(sql`
      UPDATE webhook_deliveries d
      SET lease_until = clock_timestamp() + ${leaseMs} * interval '1 millisecond'
      FROM webhooks w
      WHERE d.id = ${c.id} AND d.state = 'sending' AND d.attempts = ${c.attempts}
        AND NOT d.stopped AND w.id = d.webhook_id AND w.state = 'active'
      RETURNING d.id`);
    return rows.length > 0;
  }

  /**
   * A claim that may not send: if its webhook stopped, the row is cancelled
   * unsent. If another sweep holds it now, or it is gone, nothing is recorded.
   */
  private async standDown(c: Claimed) {
    const cancelled = await this.db.execute(sql`
      UPDATE webhook_deliveries d
      SET state = 'cancelled', finished_at = now(), lease_until = NULL,
        last_error = 'not sent: the webhook was disabled'
      WHERE d.id = ${c.id} AND d.state = 'sending' AND d.attempts = ${c.attempts}
        AND (d.stopped OR NOT EXISTS (
          SELECT 1 FROM webhooks w WHERE w.id = d.webhook_id AND w.state = 'active'))
      RETURNING d.id`);
    this.count("cancelled", cancelled.length);
  }

  /**
   * Records an attempt's result on the delivery and its webhook, if this claim
   * still holds the row: a webhook deleted meanwhile took the row with it.
   */
  private async finish(c: Claimed, r: AttemptResult, drop = false) {
    const ok = r.status !== null && r.status >= 200 && r.status < 300;
    const outcome = await this.db.transaction(async (tx) => {
      // The webhook, then its delivery: the order disabling and deleting a
      // webhook take them in, so neither deadlocks with this.
      // NO KEY, so it doesn't wait on memory changes, whose deliveries hold
      // a key-share lock on the webhook until they commit.
      const [w] = await tx.execute<{ state: string }>(
        sql`SELECT state FROM webhooks WHERE id = ${c.webhook_id} FOR NO KEY UPDATE`,
      );
      // A webhook deleted mid-send took the row with it; the attempt is
      // still counted, as cancelled.
      if (!w) return "cancelled" as const;
      // Only the claim that still holds the row records a result: one that
      // another sweep took over has counted one more attempt.
      const [d] = await tx.execute<{
        created_at: string;
        stopped: boolean;
      }>(sql`
        SELECT created_at, stopped FROM webhook_deliveries
        WHERE id = ${c.id} AND state = 'sending' AND attempts = ${c.attempts}
        FOR UPDATE`);
      if (!d) return null;
      const next = nextDelivery(
        { state: "sending", attempts: c.attempts, stopped: d.stopped },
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
    this.pruneCapped = gone.count >= PRUNE_LIMIT;
    return gone.count;
  }

  /** A subscription can outlive the owner's access. Manual tokens have no GitHub account. */
  private async accessFor(owner: string) {
    const [account] = await this.db
      .select({ userId: apiTokens.userId })
      .from(apiTokens)
      .where(
        and(eq(apiTokens.name, owner), sql`${apiTokens.userId} IS NOT NULL`),
      )
      .limit(1);
    if (!account?.userId) return ADMIN_ACCESS();
    const { userId } = account;
    try {
      const repos = await this.opts.repoAccess?.reposFor(userId);
      return new Access(false, userId, repos ?? new Map());
    } catch (err) {
      if (!(err instanceof ReauthRequired)) throw err;
      return new Access(false, userId, new Map());
    }
  }

  /**
   * The body of one attempt, read now: the change from its event row, and the
   * memories as they are at send time, leaving out any this webhook may no
   * longer get. Null when that is the changed memory, or the change is gone.
   * `hold` takes the memories' locks (`memoryLockName`) before they are read.
   */
  async payload(
    c: Claimed,
    webhook: Receiver,
    hold: (memoryIds: string[]) => Promise<void> = async () => {},
  ) {
    if (c.type === "memory.deleted") {
      // After deletion there is no memory left to check, only the subscription.
      if (webhook.projectId) {
        const access = await this.accessFor(webhook.owner);
        const ids = await access.projectIds(this.db);
        if (ids && !ids.includes(webhook.projectId)) return null;
      }
      return {
        type: c.type,
        timestamp: iso(c.created_at),
        data: {
          event: { kind: "deleted", actor: "person" },
          memory: { id: c.memory_id },
          related: [],
        },
      };
    }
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
    const access = await this.accessFor(webhook.owner);
    await hold([memoryId, ...related]);
    const memoryRows = await readMemories(
      this.db,
      [memoryId, ...related],
      webhook,
      access,
    );
    const memory = memoryRows.get(memoryId);
    if (!memory) return null;
    const previous =
      c.type !== "memory.updated" || !mayHavePrevious(webhook.projectId, d)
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

/** Whose memories a webhook gets, and from which project (null for all). */
type Receiver = Pick<typeof webhooks.$inferSelect, "owner" | "projectId">;

/** Memories by id as the memory API returns them, only those `webhook` may get, anchors left out. */
async function readMemories(
  db: Db,
  ids: string[],
  webhook: Receiver,
  access: Access,
) {
  const rows = await db
    .select({ m: memories, key: projects.key })
    .from(memories)
    .leftJoin(projects, eq(projects.id, memories.projectId))
    .where(
      and(
        inArray(memories.id, ids),
        eq(memories.owner, webhook.owner),
        await memoryVisible(db, access, webhook.owner),
        webhookTakes(
          sql`${webhook.projectId}::uuid`,
          sql`${memories.projectId}`,
          sql`('practice' = ANY(${memories.tags}))`,
        ),
      ),
    );
  return new Map(rows.map((r) => [r.m.id, toDto(r.m, r.key)]));
}

/** Cancels a webhook's waiting deliveries. */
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
 * For a webhook being disabled: cancels what waits, and marks what is being
 * sent stopped. That attempt finishes and is recorded, then cancelled, never
 * retried, even if the webhook is enabled again before it answers. One
 * statement, so a row a sweep claims meanwhile is caught as `sending`.
 */
export async function stopDeliveries(db: Queryer, webhookId: string) {
  await db.execute(sql`
    UPDATE webhook_deliveries SET
      state = CASE WHEN state = 'pending' THEN 'cancelled'::webhook_delivery_state ELSE state END,
      finished_at = CASE WHEN state = 'pending' THEN now() ELSE finished_at END,
      lease_until = CASE WHEN state = 'pending' THEN NULL ELSE lease_until END,
      stopped = stopped OR state = 'sending'
    WHERE webhook_id = ${webhookId} AND state IN ('pending', 'sending')`);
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
    await stopDeliveries(db, webhookId);
    console.error(`webhook ${webhookId} disabled: its deliveries keep failing`);
  }
}
