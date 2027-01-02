import { canonicalProjectKey } from "@impression/shared";
import { type SQL, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { canReach, findProject, memoryVisible } from "./access.js";
import type { AuthEnv } from "./auth.js";
import { type ChangesProject, changesField, changesSince } from "./changes.js";
import type { Db } from "./db/client.js";
import { memories, memoryColumns, projects } from "./db/schema.js";
import { toDto, withAnchors } from "./memories.js";
import { spoken } from "./objection.js";
import type { Providers } from "./providers/index.js";
import { logServes } from "./serves.js";

/**
 * Without a floor the vector leg returns its nearest neighbours even when none
 * is related. This default is a first guess for text-embedding-3-small; the
 * retrieval eval (#26) is where to tune it.
 */
export const DEFAULT_MIN_SIMILARITY = 0.3;
/** Added to the floor for strict searches. On the realistic-prompt eval, 0.3 to 0.4 cut injected memories from 2.2 to 1.8 per prompt for the same recall; with the text floor, precision rose to 0.6. */
export const STRICT_EXTRA = 0.1;

const body = z.object({
  query: z.string().trim().min(1).max(2000),
  scope: z.enum(["user", "project"]).optional(),
  project: z.string().min(1).transform(canonicalProjectKey).optional(),
  tag: z.string().min(1).optional(),
  /** Working path relative to the repo root. Memories narrowed to other paths are left out. */
  path: z.string().min(1).optional(),
  status: z
    .enum(["active", "possibly_stale", "superseded", "retired"])
    .optional(),
  limit: z.number().int().min(1).max(50).default(10),
  /** Cosine similarity floor for the vector leg, 0 to 1. Weaker matches are dropped. */
  minSimilarity: z.number().min(0).max(1).optional(),
  /** Raises the model's floor by STRICT_EXTRA. For injection into a prompt, where a wrong memory costs more than a missed one. */
  strict: z.boolean().optional(),
  /** The agent's own session id, recorded with what is served. Memories session start gave it are left out. Ignored when malformed. */
  session: z.string().min(1).max(200).optional().catch(undefined),
  agent: z.string().min(1).max(100).optional().catch(undefined),
  /** Also return, as `recalled`, the matches left out because session start gave them. For the person to see, so they aren't logged as served. */
  recall: z.boolean().optional(),
  /** "prompt" when a hook injects the results into a prompt, "web" for a person in the dashboard (not logged), otherwise an agent's search. */
  source: z.enum(["prompt", "search", "web"]).default("search"),
  /** The client's change-notice cursor, or "now". Left out when the person turned the notices off. */
  changesSince,
});

/** How long a finished search waits for `recalled`. */
const RECALL_LIMIT_MS = 150;
/** How many candidates each ranking contributes before fusion. */
const CANDIDATES = 50;
/** Reciprocal rank fusion constant. Larger values flatten the gap between ranks. */
const RRF_K = 60;
/** Ranks a flagged memory drops in each list. Enough to sink it below an equal match, not below weak ones. */
const FLAGGED_RANK_OFFSET = 10;
/** Share of the vector floor a full-text hit must still reach. */
const TEXT_FLOOR_SHARE = 0.8;

/** Turns free text into an OR query, so a long question still matches on any of its words. */
export function toTsQuery(text: string): string | null {
  const words = text.match(/[\p{L}\p{N}_]+/gu);
  return words && words.length > 0 ? words.join(" or ") : null;
}

export function searchRoutes(db: Db, providers: Providers) {
  const app = new Hono<AuthEnv>();

  app.post("/", async (c) => {
    const parsed = body.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: z.prettifyError(parsed.error) }, 400);
    const q = parsed.data;
    const principal = c.get("principal");

    const conds = [
      await memoryVisible(db, c.get("access"), principal, "m"),
      q.status
        ? sql`m.status = ${q.status}`
        : sql`m.status IN ('active', 'possibly_stale')`,
    ];
    // Injected text carries no warnings, so a flagged memory would look like any other.
    if (q.source === "prompt") conds.push(sql`m.status = 'active'`);
    if (q.scope) conds.push(sql`m.scope = ${q.scope}`);
    if (q.tag) conds.push(sql`${q.tag} = ANY(m.tags)`);
    let changesProject: ChangesProject | null = null;
    if (q.project) {
      const p = await findProject(db, c.get("access"), q.project);
      // A repo whose sessions left only practices has no project, but its practices' changes show.
      if (p || canReach(c.get("access"), q.project))
        changesProject = { id: p?.id ?? null, key: q.project };
      conds.push(p ? sql`m.project_id = ${p.id}` : sql`false`);
    }
    // What session start already gave this session is in its context; don't repeat it.
    const givenAtStart = q.session
      ? sql`EXISTS (SELECT 1 FROM memory_serves v WHERE v.memory_id = m.id AND v.session_key = ${q.session} AND v.principal = ${principal} AND v.source = 'core')`
      : null;
    if (q.path) {
      const path = q.path.replace(/^\/+|\/+$/g, "");
      conds.push(
        sql`(m.path_prefix IS NULL OR ${path} = m.path_prefix OR starts_with(${path}, m.path_prefix || '/'))`,
      );
    }
    const minSimilarity =
      q.minSimilarity ??
      (providers.embeddings.minSimilarity ?? DEFAULT_MIN_SIMILARITY) +
        (q.strict ? STRICT_EXTRA : 0);
    // Runs beside the search; it never changes which memories the search serves.
    const changes = changesField(
      db,
      c.get("access"),
      principal,
      changesProject,
      q.changesSince,
    );

    // Vector ranking. If the embedding call fails, search degrades to full text only.
    type Ranked = { id: string; status: string };
    const ranks = (rows: Ranked[]) =>
      rows.map((r, i) => ({
        id: r.id,
        rank: i + 1 + (r.status === "possibly_stale" ? FLAGGED_RANK_OFFSET : 0),
      }));
    let queryVector: string | null = null;
    let degraded = false;
    const failed = (err: unknown) => {
      degraded = true;
      console.error(
        "search embedding failed:",
        err instanceof Error ? err.message : err,
      );
    };
    try {
      const [vec] = await providers.embeddings.embed([q.query]);
      if (vec) queryVector = JSON.stringify(vec);
    } catch (err) {
      failed(err);
    }

    // A word match alone is weak evidence ("save" matches a memory about saving passwords).
    // When the query has an embedding, a text hit must also be at least loosely similar in meaning.
    const textFloor = queryVector
      ? sql`(m.embedding IS NULL OR 1 - (m.embedding <=> ${queryVector}::vector) >= ${minSimilarity * TEXT_FLOOR_SHARE})`
      : sql`true`;
    const tsq = toTsQuery(q.query);
    /** The best matches among the memories `where` allows, best first. */
    const best = async (
      on: Pick<Db, "execute">,
      where: SQL,
      onVectorError: (err: unknown) => void,
    ) => {
      let vectorRanks: { id: string; rank: number }[] = [];
      if (queryVector)
        try {
          const rows = await on.execute<Ranked>(sql`
          SELECT m.id, m.status FROM memories m
          WHERE ${where} AND m.embedding IS NOT NULL
            AND 1 - (m.embedding <=> ${queryVector}::vector) >= ${minSimilarity}
          ORDER BY m.embedding <=> ${queryVector}::vector
          LIMIT ${CANDIDATES}`);
          vectorRanks = ranks(rows);
        } catch (err) {
          onVectorError(err);
        }
      let textRanks: { id: string; rank: number }[] = [];
      if (tsq) {
        const rows = await on.execute<Ranked>(sql`
        SELECT m.id, m.status FROM memories m
        WHERE ${where} AND ${textFloor} AND m.search @@ websearch_to_tsquery('english', ${tsq})
        ORDER BY ts_rank_cd(m.search, websearch_to_tsquery('english', ${tsq})) DESC, m.id
        LIMIT ${CANDIDATES}`);
        textRanks = ranks(rows);
      }

      const scores = new Map<string, number>();
      for (const { id, rank } of [...vectorRanks, ...textRanks]) {
        scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + rank));
      }
      return [...scores.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, q.limit);
    };
    /** Only for show: a failure, or an answer slower than RECALL_LIMIT_MS, leaves it out. */
    const recall = async (on: Pick<Db, "execute">) => {
      if (!givenAtStart) return {};
      const where = sql.join(
        [
          ...conds,
          givenAtStart,
          // At the root, a memory narrowed to a path stays out, as at session start.
          ...(q.path ? [] : [sql`m.path_prefix IS NULL`]),
        ],
        sql` AND `,
      );
      const ids = (
        await best(on, where, (err) => {
          throw err;
        })
      ).map(([id]) => id);
      if (!ids.length) return { recalled: [] };
      // The same conditions again, so one made private since isn't shown.
      const rows = await on.execute<{ id: string; content: string }>(sql`
        SELECT m.id, m.content FROM memories m
        WHERE ${where} AND ${inArray(sql`m.id`, ids)}`);
      return {
        recalled: ids.flatMap((id) =>
          rows.filter((m) => m.id === id).map(({ content }) => ({ content })),
        ),
      };
    };
    // Postgres stops each of its queries too, so a slow one doesn't outlive the search for long.
    const recalling: Promise<object> = q.recall
      ? db
          .transaction(async (tx) => {
            await tx.execute(
              sql.raw(`SET LOCAL statement_timeout = ${RECALL_LIMIT_MS}`),
            );
            return recall(tx);
          })
          .catch(() => ({}))
      : Promise.resolve({});
    const recalled = () =>
      Promise.race([
        recalling,
        new Promise<object>((done) =>
          setTimeout(done, RECALL_LIMIT_MS, {}).unref(),
        ),
      ]);
    const top = await best(
      db,
      sql.join(
        givenAtStart ? [...conds, sql`NOT ${givenAtStart}`] : conds,
        sql` AND `,
      ),
      failed,
    );
    if (top.length === 0)
      return c.json({
        results: [],
        degraded,
        ...(await recalled()),
        ...(await changes),
      });

    const rows = await db
      .select({ m: memoryColumns, projectKey: projects.key })
      .from(memories)
      .leftJoin(projects, eq(memories.projectId, projects.id))
      .where(
        inArray(
          memories.id,
          top.map(([id]) => id),
        ),
      );
    const byId = new Map(rows.map((r) => [r.m.id, r]));

    const ranked = top.flatMap(([id, score]) => {
      const r = byId.get(id);
      if (!r) return [];
      return [
        {
          ...toDto(r.m, r.projectKey),
          // The dashboard shows the objection beside the text, to people only.
          ...(q.source === "web"
            ? { mine: r.m.owner === principal }
            : { content: spoken(r.m), objection: undefined }),
          score,
          stale: r.m.status === "possibly_stale",
          warning:
            r.m.status === "possibly_stale"
              ? `May be out of date: ${r.m.staleReason ?? "flagged stale"}`
              : null,
        },
      ];
    });
    const results = await withAnchors(db, ranked);
    // The log is what agents were handed; a person searching the dashboard isn't one.
    if (q.source !== "web")
      await logServes(
        db,
        results.map((r) => r.id),
        {
          source: q.source,
          principal,
          access: c.get("access"),
          projectId: changesProject?.id ?? null,
          sessionKey: q.session,
          agent: q.agent,
        },
      );
    return c.json({
      degraded,
      results,
      ...(await recalled()),
      ...(await changes),
    });
  });

  return app;
}
