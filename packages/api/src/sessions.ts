import { createHash } from "node:crypto";
import { canonicalProjectKey, isAgentKey, pieceHash } from "@impression/shared";
import { and, desc, eq, getTableColumns, gt, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { canReach, findProject, lockProjectKeys } from "./access.js";
import type { AuthEnv } from "./auth.js";
import {
  BACKFILL_OPERATION,
  ClaimLost,
  admitPiece,
  budgetFor,
  releasePiece,
  extractionResult,
  writeUnderClaim,
} from "./backfill.js";
import type { Db } from "./db/client.js";
import { sessions } from "./db/schema.js";
import {
  candidatesSchema,
  extractProposals,
  MAX_PROMPT_CHARS,
  type SessionCandidate,
} from "./extract.js";
import { TRANSCRIPT_GONE } from "./forget.js";
import type { ModelUsage, Providers } from "./providers/index.js";
import { scrub } from "./scrub.js";
import { costMicros, withUsageContext } from "./usage.js";

/** About 2 MB of text. Longer transcripts should be summarized by the client first. */
export const MAX_TRANSCRIPT_CHARS = 2_000_000;

/** Instruction text sent with an extract request. Longer input is cut. */
export const MAX_INSTRUCTIONS_CHARS = 20_000;

const extractBody = z.object({
  instructions: z.string().trim().min(1).optional(),
  /** The id marking the transcript's question forms. A malformed one is dropped, not a failed request. */
  forms: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .optional()
    .catch(undefined),
});

const body = z.object({
  project: z.object({
    key: z.string().min(1).transform(canonicalProjectKey),
    /**
     * Accepted so older clients still upload, and not kept: a project's name comes
     * from its key (`projectNameFromKey`), by the rule the CLI names it with.
     */
    name: z.string().min(1).optional(),
  }),
  /** The transcript, or a summary of it. */
  transcript: z.string().trim().min(1).max(MAX_TRANSCRIPT_CHARS),
  commitSha: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/i, "commitSha must be a hex git SHA")
    .optional(),
  agent: z.string().min(1).optional(),
  /** Repos the session's tool calls touched. Bad data is dropped, not a failed upload. */
  candidates: candidatesSchema.optional().catch(undefined),
  /** The agent's own session id. Malformed values are dropped, not a failed upload. */
  sessionKey: z.string().min(1).max(200).optional().catch(undefined),
  /** "backfill" for a piece of a past session, sent by `impression backfill`. */
  source: z.enum(["hook", "backfill"]).default("hook"),
  /** When a backfilled session started. */
  startedAt: z.iso.datetime({ offset: true }).optional(),
});

/** `path:` projects are local to one machine, so they never take another session's memories. */
function storedCandidates(list: SessionCandidate[] | undefined) {
  const kept = (list ?? []).filter((c) => !c.key.startsWith("path:"));
  return kept.length ? kept : null;
}

const { transcript: _transcript, ...withoutTranscript } =
  getTableColumns(sessions);

function dto(
  s: Omit<typeof sessions.$inferSelect, "transcript">,
  transcriptChars: number,
  redactions?: unknown,
) {
  return {
    id: s.id,
    project: s.projectKey,
    owner: s.owner,
    agent: s.agent,
    sessionKey: s.sessionKey,
    commitSha: s.commitSha,
    source: s.source,
    startedAt: s.startedAt,
    extractedAt: s.extractedAt,
    transcriptChars,
    createdAt: s.createdAt,
    ...(redactions ? { redactions } : {}),
  };
}

export function sessionRoutes(
  db: Db,
  providers: Providers,
  opts: { backfillBudgetUsd: number; backfillDeadlineMs: number },
) {
  const app = new Hono<AuthEnv>();

  app.post("/", async (c) => {
    const parsed = body.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: z.prettifyError(parsed.error) }, 400);
    const b = parsed.data;

    // Scrub before storing, so raw secrets never reach the database or the extractor.
    const clean = scrub(b.transcript);
    // A session makes no project: that waits for the first memory to land in it.
    if (!canReach(c.get("access"), b.project.key))
      return c.json({ error: "project not found" }, 404);
    // A hook upload is extracted again on every request, outside the claim, the
    // spend cap and the lock a forget takes, so a conversation is always a
    // backfill piece.
    if (
      (c.get("endUser") || isAgentKey(b.project.key)) &&
      b.source !== "backfill"
    )
      return c.json(
        {
          error:
            'a conversation with an end user, or in an agent: project, is uploaded with source "backfill"',
        },
        400,
      );
    const projectKey = b.project.key;
    const owner = c.get("principal");
    if (b.source === "backfill")
      return db.transaction(async (tx) => {
        if (!(await lockProjectKeys(tx, c.get("access"), [projectKey])))
          return c.json({ error: "project not found" }, 404);
        // A backfill piece is kept once per person and project for good, so a
        // rerun, a crash or a second machine never extracts it twice. The hash is
        // of the text as received, so the CLI can compute it without the scrubber.
        const hash = pieceHash(b.transcript);
        const existing = () =>
          tx
            .select()
            .from(sessions)
            .where(
              and(
                eq(sessions.owner, owner),
                eq(sessions.projectKey, projectKey),
                eq(sessions.source, "backfill"),
                eq(sessions.pieceHash, hash),
              ),
            )
            .limit(1);
        const [had] = await existing();
        const [s] = had
          ? []
          : await tx
              .insert(sessions)
              .values({
                projectKey,
                owner,
                agent: b.agent,
                commitSha: b.commitSha,
                transcript: clean.text,
                candidates: storedCandidates(b.candidates),
                sessionKey: b.sessionKey,
                source: "backfill",
                pieceHash: hash,
                startedAt: b.startedAt ? new Date(b.startedAt) : null,
              })
              .onConflictDoNothing()
              .returning(withoutTranscript);
        if (s) return c.json(dto(s, clean.text.length, clean.redactions), 201);
        // Lost a race with another upload of the same piece: hand back its row.
        const [dup] = had ? [had] : await existing();
        if (!dup) return c.json({ error: "upload failed, try again" }, 503);
        return c.json(
          {
            ...dto(dup, dup.transcript.length),
            duplicate: true,
            extracted: dup.extractedAt !== null,
          },
          200,
        );
      });
    // A hook that fires twice (two plugins, or a plugin beside an old setup hook)
    // sends the same chunk twice. Hand back the first copy, so it's stored and
    // extracted once. The two copies can arrive at once, so the lookup and the
    // insert run under a lock on this owner, project key and chunk.
    const lockKey = `hook-upload:${owner}:${projectKey}:${createHash("sha256").update(clean.text).digest("hex")}`;
    const out = await db.transaction(async (tx) => {
      if (!(await lockProjectKeys(tx, c.get("access"), [projectKey])))
        return null;
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
      );
      const [dup] = await tx
        .select(withoutTranscript)
        .from(sessions)
        .where(
          and(
            eq(sessions.owner, owner),
            eq(sessions.projectKey, projectKey),
            eq(sessions.source, "hook"),
            eq(sessions.transcript, clean.text),
            gt(sessions.createdAt, sql`now() - interval '1 day'`),
          ),
        )
        .limit(1);
      if (dup) return { dup };
      const [s] = await tx
        .insert(sessions)
        .values({
          projectKey,
          owner,
          agent: b.agent,
          commitSha: b.commitSha,
          transcript: clean.text,
          candidates: storedCandidates(b.candidates),
          sessionKey: b.sessionKey,
        })
        .returning(withoutTranscript);
      return { s: s! };
    });
    if (!out) return c.json({ error: "project not found" }, 404);
    if (out.dup)
      return c.json(
        { ...dto(out.dup, clean.text.length), duplicate: true },
        200,
      );
    return c.json(dto(out.s!, clean.text.length, clean.redactions), 201);
  });

  app.get("/", async (c) => {
    const project = c.req.query("project");
    const key = project && canonicalProjectKey(project);
    const rows = await db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.owner, c.get("principal")),
          c.get("access").keyCond(sessions.projectKey),
          key ? eq(sessions.projectKey, key) : undefined,
        ),
      )
      .orderBy(desc(sessions.createdAt))
      .limit(50);
    return c.json({ items: rows.map((r) => dto(r, r.transcript.length)) });
  });

  app.get("/:id", async (c) => {
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success)
      return c.json({ error: "not found" }, 404);
    const [r] = await db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.id, id),
          eq(sessions.owner, c.get("principal")),
          c.get("access").keyCond(sessions.projectKey),
        ),
      );
    if (!r) return c.json({ error: "not found" }, 404);
    return c.json(dto(r, r.transcript.length));
  });

  /** Runs extraction on a stored session and stores what it finds as memories. */
  app.post("/:id/extract", async (c) => {
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success)
      return c.json({ error: "not found" }, 404);
    const [s] = await db
      .select({
        ...withoutTranscript,
        // Extraction and its cost estimate use no more than this.
        transcript: sql<string>`right(${sessions.transcript}, ${MAX_PROMPT_CHARS})`,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, id),
          eq(sessions.owner, c.get("principal")),
          c.get("access").keyCond(sessions.projectKey),
        ),
      );
    if (!s) return c.json({ error: "not found" }, 404);
    // An extracted backfill piece still answers with what it saved.
    if (!s.transcript && !s.extractedAt) return c.json(TRANSCRIPT_GONE, 410);
    const parsed = extractBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: "bad request" }, 400);
    // Scrub like the transcript: instruction files can hold paths or keys.
    const instructions = parsed.data.instructions
      ? scrub(parsed.data.instructions.slice(0, MAX_INSTRUCTIONS_CHARS)).text
      : undefined;
    const input = {
      sessionId: s.id,
      // Null until a memory lands in the project; extraction makes it then.
      projectId:
        (await findProject(db, c.get("access"), s.projectKey))?.id ?? null,
      projectKey: s.projectKey,
      owner: s.owner,
      commitSha: s.commitSha,
      transcript: s.transcript,
      candidates: candidatesSchema.catch([]).parse(s.candidates ?? []),
      access: c.get("access"),
      ...(instructions ? { instructions } : {}),
      ...(parsed.data.forms ? { forms: parsed.data.forms } : {}),
    };
    if (s.source === "backfill") return extractPiece(c, s, input);
    try {
      const summary = await extractProposals(db, providers, input);
      return c.json(summary);
    } catch (err) {
      console.error(
        "extraction failed:",
        err instanceof Error ? err.message : err,
      );
      return c.json({ error: "extraction failed, try again" }, 502);
    }
  });

  /**
   * Extracts a backfill piece on the backfill model, once. Refuses when the
   * person's spend plus the estimates of their pieces in flight and this one
   * would pass the budget. The model, embedding and dedup calls are aborted at
   * the deadline, and the writes happen only while the claim is still this
   * request's.
   */
  async function extractPiece(
    c: Context<AuthEnv>,
    s: typeof sessions.$inferSelect,
    input: Parameters<typeof extractProposals>[2],
  ) {
    const earlier = async () => ({
      ...(await extractionResult(db, s.id, c.get("access"), s.owner)),
      costUsd: 0,
      alreadyExtracted: true,
    });
    if (s.extractedAt) return c.json(await earlier());
    const access = c.get("access");
    const budgetUsd = budgetFor(c.get("endUser"), opts.backfillBudgetUsd);
    const budget = Math.round(budgetUsd * 1e6);
    const admitted = await admitPiece(
      db,
      providers.backfillLlm,
      access,
      s,
      budget,
    );
    if (admitted.claim === null && admitted.overBudget)
      return c.json(
        {
          error: "backfill budget used up",
          spentUsd: admitted.spentMicros / 1e6,
          budgetUsd,
        },
        402,
      );
    const claim = admitted.claim;
    if (!claim) {
      const [now] = await db
        .select({ extractedAt: sessions.extractedAt })
        .from(sessions)
        .where(eq(sessions.id, s.id));
      if (now?.extractedAt) return c.json(await earlier());
      return c.json({ error: "piece is being extracted" }, 409);
    }
    const tally: ModelUsage[] = [];
    const costUsd = () =>
      tally.reduce((sum, u) => sum + (costMicros(u) ?? 0), 0) / 1e6;
    const inserts: Promise<void>[] = [];
    try {
      await withUsageContext(
        {
          userId: access.userId ?? null,
          principal: s.owner,
          operation: BACKFILL_OPERATION,
          tally,
          inserts,
        },
        () =>
          extractProposals(db, providers, {
            ...input,
            llm: providers.backfillLlm,
            signal: AbortSignal.timeout(opts.backfillDeadlineMs),
            // The piece's spend must be recorded before its claim stops
            // counting against the budget.
            writer: writeUnderClaim(db, s.owner, s.id, claim, () =>
              Promise.all(inserts),
            ),
          }),
      );
    } catch (err) {
      await Promise.all(inserts);
      // A claim that expired mid-run belongs to another request now: leave the
      // piece to it, and tell this client it isn't done, as for a live claim.
      if (err instanceof ClaimLost)
        return c.json({ error: "piece is being extracted" }, 409);
      await releasePiece(db, s.id, claim);
      console.error(
        "backfill extraction failed:",
        err instanceof Error ? err.message : err,
      );
      return c.json(
        { error: "extraction failed, try again", costUsd: costUsd() },
        502,
      );
    }
    // The spend must be summable before the next piece's budget check.
    await Promise.all(inserts);
    return c.json({
      ...(await extractionResult(db, s.id, c.get("access"), s.owner)),
      costUsd: costUsd(),
    });
  }

  return app;
}
