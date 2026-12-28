import { and, eq, exists, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { canonicalProjectKey } from "@impression/shared";
import { z } from "zod";
import { type Access, canReach, findProject, memoryVisible } from "./access.js";
import type { AuthEnv } from "./auth.js";
import type { Db, Queryer } from "./db/client.js";
import { memories, proposals, sessions, usageEvents } from "./db/schema.js";
import { logEvent } from "./events.js";
import {
  MAX_PROMPT_CHARS,
  SYSTEM,
  StaleDedup,
  type Writer,
} from "./extract.js";
import {
  type LlmProvider,
  type Providers,
  SHORT_REPLY_TOKENS,
} from "./providers/index.js";
import { costMicros } from "./usage.js";

/** The usage operation backfill extraction records, so a person's spend can be summed. */
export const BACKFILL_OPERATION = "backfill";

/** An agent's end user may cost at most this in extraction, in all, whatever the instance's backfill budget. */
export const END_USER_BUDGET_USD = 1;

/** The lifetime backfill budget of the request's person: the instance's, capped for an end user. */
export function budgetFor(endUser: string | null, budgetUsd: number) {
  return endUser === null
    ? budgetUsd
    : Math.min(budgetUsd, END_USER_BUDGET_USD);
}

/**
 * Output tokens priced into each piece's estimate: more than extraction's longest
 * replies usually take, not the most it allows (`SHORT_REPLY_TOKENS`), which would
 * quote people several times the real cost. See `PIECES_AT_ESTIMATE` for what
 * longer replies can add.
 */
export const ESTIMATE_OUTPUT_TOKENS = 2000;

/**
 * How many of a person's pieces in flight are held against the budget at their
 * estimate: as many as the CLI sends at once. Any more are held at the longest reply
 * allowed. So long replies can pass the budget by three pieces' excess at most,
 * $0.18 on Sonnet 5.5, however many requests come at once.
 */
const PIECES_AT_ESTIMATE = 3;

/** A claim on a piece's extraction older than this is abandoned, by a crash or a lost request. */
export const CLAIM_MINUTES = 15;

/**
 * How long a backfill extraction's model call may take before it is aborted
 * and nothing is written. Well under `CLAIM_MINUTES`, so a live request never
 * outlives its claim.
 */
export const EXTRACT_DEADLINE_MS = 5 * 60_000;

/** Pieces in one plan request. A default run sends about 150. */
const MAX_PLAN_PIECES = 5000;

/** What a person has spent on backfill extraction, in millionths of a dollar. */
export async function backfillSpentMicros(
  db: Queryer,
  access: Access,
  principal: string,
): Promise<number> {
  const [row] = await db
    .select({
      total: sql<string | null>`sum(${usageEvents.costMicros})`,
    })
    .from(usageEvents)
    .where(
      and(
        eq(usageEvents.operation, BACKFILL_OPERATION),
        spenderIs(access, principal),
      ),
    );
  return Number(row?.total ?? 0);
}

/** Usage rows that are this person's spend. */
function spenderIs(access: Access, principal: string) {
  // A GitHub user's spend follows them across tokens; an admin token has only its name.
  return access.userId
    ? eq(usageEvents.userId, access.userId)
    : eq(usageEvents.principal, principal);
}

/**
 * Estimated cost in millionths of a dollar of extracting pieces of these sizes:
 * about 4 characters a token for the transcript (cut as extraction cuts it) and
 * the extraction prompt, plus `outputTokens` each. 0 for a model with no known price.
 * The dedup checks, on the cheaper `LLM_MODEL`, are counted as spend but not estimated.
 */
export function estimateMicros(
  llm: LlmProvider,
  chars: number[],
  outputTokens = ESTIMATE_OUTPUT_TOKENS,
): number {
  const promptTokens = Math.ceil(SYSTEM.length / 4);
  let total = 0;
  for (const c of chars) {
    total +=
      costMicros({
        kind: "completion",
        provider: llm.provider ?? "anthropic",
        model: llm.model,
        inputTokens:
          promptTokens + Math.ceil(Math.min(c, MAX_PROMPT_CHARS) / 4),
        outputTokens,
      }) ?? 0;
  }
  return total;
}

/**
 * What extracting a session did, read back from its memory events: `saved` new
 * memories, `updated` existing ones it superseded or merged into, and each of
 * those memories with its text and confidence now. `replaces` is the memory an
 * update superseded, or for a merge the memory's own id, since it was changed
 * in place. Read the same way however often it is asked. Only the session
 * owner's memories count: a memory written by hand can name any session.
 */
export async function extractionResult(
  db: Db,
  sessionId: string,
  access: Access,
  owner: string,
) {
  const rows = await db.execute<{
    kind: string;
    id: string;
    content: string;
    confidence: number;
    replaced: string | null;
  }>(sql`
    SELECT e.kind, m.id, m.content, m.confidence,
      e.detail -> 'replaced' -> 0 ->> 'id' AS replaced
    FROM memory_events e
    JOIN memories m ON m.id = e.memory_id
    JOIN sessions s ON s.id = e.session_id AND s.owner = m.owner
    WHERE e.session_id = ${sessionId} AND e.actor = 'extraction'
      AND ${await memoryVisible(db, access, owner, "m")}
      AND e.kind IN ('extracted', 'superseded', 'merged')
    ORDER BY e.created_at, e.id`);
  const saved = rows.filter((r) => r.kind === "extracted").length;
  return {
    saved,
    updated: rows.length - saved,
    memories: rows.map((r) => ({
      id: r.id,
      content: r.content,
      confidence: Number(r.confidence),
      replaces: r.kind === "merged" ? r.id : r.replaced,
    })),
  };
}

/**
 * Takes a backfill piece for extraction. Returns the claim, the stored
 * `extracting_at` as Postgres prints it (microseconds, which a Date would cut),
 * or null when the piece is extracted already or another request holds a live
 * claim on it.
 */
export async function claimPiece(
  db: Queryer,
  id: string,
): Promise<string | null> {
  const [claimed] = await db
    .update(sessions)
    .set({ extractingAt: sql`now()` })
    .where(
      and(
        eq(sessions.id, id),
        isNull(sessions.extractedAt),
        sql`(${sessions.extractingAt} IS NULL OR ${sessions.extractingAt} < now() - make_interval(mins => ${CLAIM_MINUTES}))`,
      ),
    )
    .returning({ at: sql<string>`${sessions.extractingAt}::text` });
  return claimed?.at ?? null;
}

/** Whether this row's claim is still `claim`, the one a request took. */
const holds = (id: string, claim: string) =>
  and(
    eq(sessions.id, id),
    sql`${sessions.extractingAt} = ${claim}::timestamptz`,
  );

/**
 * Marks a claimed piece extracted, only if the claim is still this request's.
 * False when the claim expired and another request took the piece over.
 */
export async function finishPiece(
  db: Queryer,
  id: string,
  claim: string,
): Promise<boolean> {
  const rows = await db
    .update(sessions)
    .set({ extractedAt: sql`now()`, extractingAt: null })
    .where(holds(id, claim))
    .returning({ id: sessions.id });
  return rows.length > 0;
}

/** Thrown inside the write transaction when the claim is no longer this request's. */
export class ClaimLost extends Error {
  constructor() {
    super("backfill claim taken over");
    this.name = "ClaimLost";
  }
}

/** How many of the person's backfill pieces are extracted: it grows each time one writes. */
async function piecesWritten(db: Queryer, owner: string) {
  const [r] = await db
    .select({ n: sql<string>`count(*)` })
    .from(sessions)
    .where(
      and(
        eq(sessions.owner, owner),
        eq(sessions.source, "backfill"),
        sql`${sessions.extractedAt} IS NOT NULL`,
      ),
    );
  return Number(r?.n ?? 0);
}

/**
 * Takes the per-person lock a backfill piece's writes run under, until the
 * transaction ends. Forgetting an end user takes it too, so it never deletes
 * between a piece's claim check and its writes.
 */
export async function lockBackfillWrites(tx: Queryer, owner: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`backfill-write:${owner}`}, 0))`,
  );
}

/**
 * Extraction's writer for a backfill piece. Each attempt notes how many of
 * the person's pieces are written before extraction's dedup reads, which run
 * outside any transaction with every model and embedding call. The writes then
 * run in one transaction holding a per-person lock, one piece's at a time:
 * it locks the piece's row and checks the claim is still `claim`, throws
 * `StaleDedup` when another piece wrote since the attempt began (so extraction
 * checks again against that piece's memories), runs the writes and marks the
 * piece extracted. A request whose claim expired and was taken over writes
 * nothing (`ClaimLost`). The row lock makes a takeover wait until this
 * commits, by which time the piece is extracted and can't be claimed.
 * `settle` runs before the transaction: extraction passes its usage inserts,
 * so the piece's spend is recorded before its claim stops counting.
 */
export function writeUnderClaim(
  db: Db,
  owner: string,
  id: string,
  claim: string,
  settle?: () => Promise<unknown>,
): () => Promise<Writer> {
  return async () => {
    const seen = await piecesWritten(db, owner);
    return async (work) => {
      await settle?.();
      await db.transaction(async (tx) => {
        await lockBackfillWrites(tx, owner);
        const held = await tx
          .select({ id: sessions.id })
          .from(sessions)
          .where(holds(id, claim))
          .for("update");
        if (held.length === 0) throw new ClaimLost();
        if ((await piecesWritten(tx, owner)) !== seen) throw new StaleDedup();
        await work(tx);
        if (!(await finishPiece(tx, id, claim))) throw new ClaimLost();
      });
    };
  };
}

export type Admission =
  | { claim: string }
  | { claim: null; overBudget: true; spentMicros: number }
  | { claim: null; overBudget: false };

/**
 * Admits a backfill piece to extraction against the person's budget, and
 * claims it. One transaction holding a per-person advisory lock, so two
 * requests can't both pass on the same headroom, reading spend and claims in
 * one statement: refuses when recorded spend,
 * plus the estimates of the person's other unexpired claims, plus this piece's
 * estimate, would pass the budget. Estimates are `estimateMicros`, as the plan
 * prices pieces, except that beyond `PIECES_AT_ESTIMATE` at once they allow for the
 * longest reply. `claim: null` without `overBudget` means the piece is
 * extracted already or another request holds it.
 */
export async function admitPiece(
  db: Db,
  llm: LlmProvider,
  access: Access,
  s: { id: string; owner: string; transcript: string },
  budgetMicros: number,
): Promise<Admission> {
  return db.transaction(async (tx) => {
    // Spend follows a GitHub user across tokens, so the lock does too.
    const who = access.userId ?? `principal:${s.owner}`;
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`backfill:${who}`}, 0))`,
    );
    // One statement, so spend and claims are read at one moment: a piece
    // that finishes meanwhile counts as one or the other, since it records
    // its spend before it gives up its claim.
    const [row] = await tx.execute<{
      spent: string | null;
      chars: number[] | null;
    }>(sql`
      SELECT
        (SELECT sum(${usageEvents.costMicros}) FROM ${usageEvents}
          WHERE ${usageEvents.operation} = ${BACKFILL_OPERATION}
            AND ${spenderIs(access, s.owner)}) AS spent,
        (SELECT array_agg(char_length(${sessions.transcript})) FROM ${sessions}
          WHERE ${sessions.owner} = ${s.owner}
            AND ${sessions.source} = 'backfill'
            AND ${sessions.extractedAt} IS NULL
            AND ${sessions.id} <> ${s.id}
            AND ${sessions.extractingAt} >= now() - make_interval(mins => ${CLAIM_MINUTES})) AS chars`);
    const spent = Number(row?.spent ?? 0);
    const inFlight = [
      ...(row?.chars ?? []).map((c) => Number(c)),
      s.transcript.length,
    ];
    const committed =
      spent +
      estimateMicros(llm, inFlight.slice(0, PIECES_AT_ESTIMATE)) +
      estimateMicros(
        llm,
        inFlight.slice(PIECES_AT_ESTIMATE),
        SHORT_REPLY_TOKENS,
      );
    if (committed > budgetMicros)
      return { claim: null, overBudget: true, spentMicros: spent };
    const claim = await claimPiece(tx, s.id);
    return claim ? { claim } : { claim: null, overBudget: false };
  });
}

/** Gives a claim back after a failure, unless another request has taken the piece over. */
export async function releasePiece(db: Db, id: string, claim: string) {
  await db.update(sessions).set({ extractingAt: null }).where(holds(id, claim));
}

const planBody = z.object({
  /** The project key, or `{ key }` as sessions take it. */
  project: z
    .union([
      z.string().min(1),
      z.object({ key: z.string().min(1) }).transform((p) => p.key),
    ])
    .transform(canonicalProjectKey),
  pieces: z
    .array(
      z.object({
        sessionKey: z.string().min(1).max(200).optional(),
        hash: z
          .string()
          .regex(/^[0-9a-f]{64}$/i, "hash must be a sha256 hex digest")
          .transform((h) => h.toLowerCase()),
        chars: z.number().int().min(0),
      }),
    )
    .max(MAX_PLAN_PIECES),
});

export function backfillRoutes(
  db: Db,
  providers: Providers,
  opts: { budgetUsd: number },
) {
  const app = new Hono<AuthEnv>();

  /**
   * Which pieces are new, already extracted by a backfill ("done"), or from a
   * session the hooks uploaded ("live"), with the new pieces' estimate and the
   * caller's budget. Reads only the caller's own sessions.
   */
  app.post("/plan", async (c) => {
    const parsed = planBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: z.prettifyError(parsed.error) }, 400);
    const { project: key, pieces } = parsed.data;
    const owner = c.get("principal");

    const hashes = [...new Set(pieces.map((x) => x.hash))];
    const done = new Set<string>();
    if (hashes.length) {
      const rows = await db
        .select({ hash: sessions.pieceHash })
        .from(sessions)
        .where(
          and(
            eq(sessions.owner, owner),
            eq(sessions.projectKey, key),
            eq(sessions.source, "backfill"),
            c.get("access").keyCond(sessions.projectKey),
            inArray(sessions.pieceHash, hashes),
            sql`${sessions.extractedAt} IS NOT NULL`,
          ),
        );
      for (const r of rows) if (r.hash) done.add(r.hash);
    }
    const keys = [
      ...new Set(pieces.flatMap((x) => (x.sessionKey ? [x.sessionKey] : []))),
    ];
    const live = new Set<string>();
    if (keys.length) {
      const rows = await db
        .selectDistinct({ key: sessions.sessionKey })
        .from(sessions)
        .where(
          and(
            eq(sessions.owner, owner),
            eq(sessions.source, "hook"),
            c.get("access").keyCond(sessions.projectKey),
            inArray(sessions.sessionKey, keys),
          ),
        );
      for (const r of rows) if (r.key) live.add(r.key);
    }

    const out = pieces.map((x) => ({
      hash: x.hash,
      status: done.has(x.hash)
        ? ("done" as const)
        : x.sessionKey && live.has(x.sessionKey)
          ? ("live" as const)
          : ("new" as const),
    }));
    const newChars = pieces
      .filter((_, i) => out[i]?.status === "new")
      .map((x) => x.chars);
    const spent = await backfillSpentMicros(db, c.get("access"), owner);
    return c.json({
      pieces: out,
      estimateUsd: estimateMicros(providers.backfillLlm, newChars) / 1e6,
      budgetUsd: budgetFor(c.get("endUser"), opts.budgetUsd),
      spentUsd: spent / 1e6,
      model: providers.backfillLlm.model,
    });
  });

  /**
   * Retires the caller's live memories that extraction wrote from backfilled
   * sessions of a project and filed in that project (or as the person's own
   * practices), each with an event so it can be undone. Superseded and retired
   * memories are history and stay as they are. 404 for a project the caller
   * can't see, as the other project routes answer.
   */
  app.post("/undo", async (c) => {
    const project = c.req.query("project");
    if (!project) return c.json({ error: "project is required" }, 400);
    const key = canonicalProjectKey(project);
    const owner = c.get("principal");
    // Someone who lost access to the repo can't change memories others there see.
    // Without a project the caller can see (its sessions left only practices, or
    // the `path:` key's project is someone else's), it is undone by key, as long
    // as the caller could upload sessions there and did.
    const access = c.get("access");
    const p = await findProject(db, access, key);
    if (
      !p &&
      (!canReach(access, key) ||
        (
          await db
            .select({ id: sessions.id })
            .from(sessions)
            .where(and(eq(sessions.owner, owner), eq(sessions.projectKey, key)))
            .limit(1)
        ).length === 0)
    )
      return c.json({ error: "project not found" }, 404);
    const retired = await db.transaction(async (tx) => {
      const rows = await tx
        .select({
          id: memories.id,
          status: memories.status,
          staleReason: memories.staleReason,
          supersededBy: memories.supersededBy,
          sessionId: memories.sessionId,
        })
        .from(memories)
        .innerJoin(sessions, eq(memories.sessionId, sessions.id))
        .where(
          and(
            eq(memories.owner, owner),
            eq(sessions.owner, owner),
            eq(sessions.projectKey, key),
            eq(sessions.source, "backfill"),
            inArray(memories.status, ["active", "possibly_stale"]),
            // Only memories filed in this repo, or the person's own practices;
            // never ones extraction filed in another repo the session touched.
            or(
              p ? eq(memories.projectId, p.id) : undefined,
              and(eq(memories.scope, "user"), isNull(memories.projectId)),
            ),
            // Only memories extraction wrote from this session, not a manual
            // memory that names it. Only extraction writes proposals, and a
            // memory one created is no older than the proposal; a memory one
            // merged into is. (A memory event isn't proof: a manual memory
            // with `agent: "extraction"` logs one too.)
            exists(
              tx
                .select({ one: sql`1` })
                .from(proposals)
                .where(
                  and(
                    eq(proposals.memoryId, memories.id),
                    eq(proposals.sessionId, memories.sessionId),
                    lte(proposals.createdAt, memories.createdAt),
                  ),
                ),
            ),
          ),
        )
        .for("update", { of: memories });
      if (rows.length === 0) return 0;
      await tx
        .update(memories)
        .set({ status: "retired", updatedAt: new Date() })
        .where(
          inArray(
            memories.id,
            rows.map((r) => r.id),
          ),
        );
      for (const r of rows)
        await logEvent(
          tx,
          r.id,
          "retired",
          {
            actor: "person",
            principal: owner,
            sessionId: r.sessionId,
            reason: "backfill undone",
          },
          {
            previous: {
              status: r.status,
              staleReason: r.staleReason,
              supersededBy: r.supersededBy,
            },
          },
        );
      return rows.length;
    });
    return c.json({ retired });
  });

  return app;
}
