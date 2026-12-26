import { type SQL, sql } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { evalTurns, proposals, sessions } from "./db/schema.js";

/** A session's transcript is blanked this many days after its upload. */
const TRANSCRIPT_DAYS = 30;

const EXPIRED = sql`created_at < now() - ${TRANSCRIPT_DAYS} * interval '1 day'`;

/** What a request that needs a blanked transcript answers, with 410. */
export const TRANSCRIPT_GONE = {
  error: `this session's transcript was deleted after ${TRANSCRIPT_DAYS} days`,
};

/**
 * Clears what is no longer needed: transcripts and rating turns past
 * TRANSCRIPT_DAYS, and the vectors of accepted proposals (older servers stored
 * them). A backfill piece not yet extracted keeps its transcript, since a later
 * run extracts the stored copy. A hook upload goes whether or not its extraction
 * worked: clients ask for that once, right after the upload, and never again.
 * Session rows stay: backfill finds its pieces by `piece_hash`, and memories
 * point at their session.
 *
 * Each batch is its own short statement and skips rows in use, so a first run
 * over years of sessions never holds up a request.
 */
export async function forgetOld(db: Db, batch = 500) {
  const blank = async (
    table: typeof sessions | typeof proposals,
    set: SQL,
    due: SQL,
  ) => {
    let total = 0;
    for (;;) {
      const { count } = await db.execute(sql`
        WITH due AS (
          SELECT id FROM ${table} WHERE ${due}
          LIMIT ${batch} FOR NO KEY UPDATE SKIP LOCKED)
        UPDATE ${table} t SET ${set} FROM due WHERE t.id = due.id`);
      total += count;
      if (count < batch) return total;
    }
  };
  // Nothing adds or shows these any more; the table waits for a migration.
  await db.delete(evalTurns).where(EXPIRED);
  return {
    transcripts: await blank(
      sessions,
      sql`transcript = ''`,
      sql`transcript <> '' AND ${EXPIRED}
        AND (source = 'hook' OR extracted_at IS NOT NULL)`,
    ),
    embeddings: await blank(
      proposals,
      sql`embedding = NULL`,
      sql`embedding IS NOT NULL AND status = 'accepted'`,
    ),
  };
}

/**
 * Returns what to call after each request. Once a day that starts `forgetOld`,
 * so the cleanup only runs when the database is already awake.
 */
export function forgetDaily(db: Db): () => void {
  let next = 0;
  return () => {
    if (Date.now() < next) return;
    next = Date.now() + 24 * 3600_000;
    forgetOld(db).then(
      ({ transcripts, embeddings }) => {
        if (transcripts || embeddings)
          console.log(
            `cleared ${transcripts} old transcripts and ${embeddings} unused proposal embeddings`,
          );
      },
      (err) =>
        console.error(
          "clearing old transcripts failed:",
          err instanceof Error ? err.message : err,
        ),
    );
  };
}
