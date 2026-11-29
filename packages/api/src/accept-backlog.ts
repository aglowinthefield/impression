import { asc, eq, sql } from "drizzle-orm";
import { ADMIN_ACCESS, Access } from "./access.js";
import type { Db } from "./db/client.js";
import { apiTokens, proposals, sessions } from "./db/schema.js";
import { acceptProposal } from "./extract.js";
import type { Providers } from "./providers/index.js";
import { ReauthRequired, type RepoAccess } from "./repo-access.js";
import { getExtractionFloor } from "./settings.js";

/** Consecutive failures after which the run stops: the providers are likely down. */
export const MAX_CONSECUTIVE_FAILURES = 3;

export interface BacklogSummary {
  /** New memories. */
  created: number;
  /** New memories that replaced older ones. */
  superseded: number;
  /** Matched an active memory. */
  duplicates: number;
  /** Folded into an active memory. */
  merged: number;
  belowFloor: number;
  /** Nothing left after scrubbing. */
  empty: number;
  /** Its session is gone, so there is no owner to accept it for. Left pending. */
  noOwner: number;
  /**
   * Its owner can't reach its repo now. Rejected, or left pending when their
   * GitHub sign-in has lapsed and their access can't be checked.
   */
  noAccess: number;
  /** Dry run only: at or above the floor, would go through acceptance. */
  toAccept: number;
  /** Errored, including when dedup couldn't run. Put back to pending. */
  failed: number;
  /** Stopped after too many failures in a row. */
  aborted: boolean;
}

/**
 * One-off: empties the old review queue. Every pending proposal at or above its
 * owner's extraction floor is accepted the way extraction now does it, so
 * near-copies of active memories are dropped. The ones below the floor are
 * marked rejected with no reviewedAt: no person rejected them, so extraction's
 * repeat check (which only looks at reviewed rejections) ignores them.
 *
 * A proposal is never added unchecked: if the embedding or the dedup LLM call
 * fails, it goes back to pending and counts as failed. The run stops after
 * MAX_CONSECUTIVE_FAILURES in a row. `limit` takes only the oldest N pending.
 *
 * Each is filed under the repo extraction picked for it, and only if its owner
 * can reach that repo now: `repoAccess` gives a GitHub owner's repos, as for
 * their requests. Without it a GitHub owner reaches only their `path:` projects.
 */
export async function acceptBacklog(
  db: Db,
  providers: Providers,
  opts: {
    dryRun?: boolean;
    limit?: number;
    repoAccess?: Pick<RepoAccess, "reposFor">;
  } = {},
): Promise<BacklogSummary> {
  const query = db
    .select({
      id: proposals.id,
      confidence: proposals.confidence,
      sessionId: proposals.sessionId,
      owner: sessions.owner,
      projectKey: proposals.projectKey,
      // The GitHub user behind the owner, whose repo access the proposal needs.
      ownerUserId: sql<
        string | null
      >`(SELECT ${apiTokens.userId} FROM ${apiTokens} WHERE ${apiTokens.name} = ${sessions.owner} AND ${apiTokens.userId} IS NOT NULL LIMIT 1)`,
    })
    .from(proposals)
    .leftJoin(sessions, eq(sessions.id, proposals.sessionId))
    .where(eq(proposals.status, "pending"))
    .orderBy(asc(proposals.createdAt), asc(proposals.id));
  const rows = await (opts.limit !== undefined
    ? query.limit(opts.limit)
    : query);
  const summary: BacklogSummary = {
    created: 0,
    superseded: 0,
    duplicates: 0,
    merged: 0,
    belowFloor: 0,
    empty: 0,
    noOwner: 0,
    noAccess: 0,
    toAccept: 0,
    failed: 0,
    aborted: false,
  };
  let failedInARow = 0;
  const floors = new Map<string, number>();
  for (const r of rows) {
    if (!r.owner) {
      summary.noOwner++;
      continue;
    }
    try {
      let floor = floors.get(r.owner);
      if (floor === undefined) {
        floor = await getExtractionFloor(db, r.owner);
        floors.set(r.owner, floor);
      }
      if (r.confidence < floor) {
        summary.belowFloor++;
        if (!opts.dryRun)
          await db
            .update(proposals)
            .set({ status: "rejected" })
            .where(eq(proposals.id, r.id));
        continue;
      }
      if (opts.dryRun) {
        summary.toAccept++;
        continue;
      }
      // Stored as the owner would store it now: a repo they lost is out of reach.
      let access = ADMIN_ACCESS();
      if (r.ownerUserId) {
        try {
          const repos = opts.repoAccess
            ? await opts.repoAccess.reposFor(r.ownerUserId)
            : new Set<string>();
          access = new Access(false, r.ownerUserId, repos);
        } catch (err) {
          if (!(err instanceof ReauthRequired)) throw err;
          summary.noAccess++;
          continue;
        }
      }
      const outcome = await acceptProposal(db, providers, r.id, r.owner, {
        projectKey: r.projectKey,
        sessionId: r.sessionId,
        requireDedup: true,
        access,
      });
      failedInARow = 0;
      if (outcome === "created") summary.created++;
      else if (outcome === "superseded") summary.superseded++;
      else if (outcome === "duplicate") summary.duplicates++;
      else if (outcome === "merged") summary.merged++;
      else if (outcome === "empty") summary.empty++;
      else if (outcome === "noAccess") summary.noAccess++;
    } catch (err) {
      console.error(
        `proposal ${r.id} failed:`,
        err instanceof Error ? err.message : err,
      );
      summary.failed++;
      if (!opts.dryRun)
        await db
          .update(proposals)
          .set({ status: "pending", memoryId: null })
          .where(eq(proposals.id, r.id))
          .catch(() => {});
      if (++failedInARow >= MAX_CONSECUTIVE_FAILURES) {
        summary.aborted = true;
        break;
      }
    }
  }
  return summary;
}
