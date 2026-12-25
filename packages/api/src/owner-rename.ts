import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db, Queryer } from "./db/client.js";

/**
 * Moves everything one owner name wrote onto another. A person signing in with GitHub
 * is a new owner (their login), so this carries over what an earlier `token:create`
 * name wrote. It also repairs data after a GitHub login rename.
 */
export async function renameOwner(db: Queryer, from: string, to: string) {
  return db.transaction(async (tx) => {
    const n = async (q: ReturnType<typeof sql>) => (await tx.execute(q)).count;
    // A rating the new owner already gave the same memory wins.
    await tx.execute(
      sql`DELETE FROM memory_ratings r WHERE r.owner = ${from} AND EXISTS (SELECT 1 FROM memory_ratings x WHERE x.memory_id = r.memory_id AND x.owner = ${to})`,
    );
    // The old owner's concepts and dream runs go. Moved memories count as
    // changed, so the schedule regroups them into the new owner's concepts.
    const concepts = await n(sql`DELETE FROM concepts WHERE owner = ${from}`);
    await tx.execute(sql`DELETE FROM dream_runs WHERE owner = ${from}`);
    // A backfill piece both names stored is kept once, as its unique index
    // needs: the new owner's row, unless only the old owner's was extracted.
    // What pointed at the dropped row moves to the kept one.
    const pairs = await tx.execute<{
      fid: string;
      tid: string;
      keepFrom: boolean;
    }>(sql`
      SELECT f.id AS fid, t.id AS tid,
        (f.extracted_at IS NOT NULL AND t.extracted_at IS NULL) AS "keepFrom"
      FROM sessions f JOIN sessions t
        ON t.owner = ${to} AND t.source = 'backfill'
        AND t.project_key = f.project_key AND t.piece_hash = f.piece_hash
      WHERE f.owner = ${from} AND f.source = 'backfill'`);
    for (const p of pairs) {
      const [keep, drop] = p.keepFrom ? [p.fid, p.tid] : [p.tid, p.fid];
      for (const table of ["memories", "proposals", "memory_events"])
        await tx.execute(
          sql`UPDATE ${sql.identifier(table)} SET session_id = ${keep} WHERE session_id = ${drop}`,
        );
      await tx.execute(sql`DELETE FROM sessions WHERE id = ${drop}`);
    }
    // Settings the new owner already has win.
    await tx.execute(
      sql`DELETE FROM user_settings WHERE owner = ${from} AND EXISTS (SELECT 1 FROM user_settings WHERE owner = ${to})`,
    );
    await tx.execute(
      sql`UPDATE user_settings SET owner = ${to} WHERE owner = ${from}`,
    );
    // Keep an existing account id. Only manual-token rows take the new login's id.
    const account = sql`coalesce(user_id, (SELECT id FROM users WHERE login = ${to} ORDER BY last_login_at DESC LIMIT 1))`;
    return {
      memories: await n(
        sql`UPDATE memories SET owner = ${to}, updated_at = now() WHERE owner = ${from}`,
      ),
      authored: await n(
        sql`UPDATE memories SET author = ${to} WHERE author = ${from}`,
      ),
      sessions: await n(
        sql`UPDATE sessions SET owner = ${to} WHERE owner = ${from}`,
      ),
      // Backfill spend follows the person, so their budget doesn't start over.
      // A GitHub user's spend is summed by user id, so rows without one take
      // the new name's user, if it is one.
      usageEvents: await n(
        sql`UPDATE usage_events SET principal = ${to}, user_id = ${account} WHERE principal = ${from}`,
      ),
      serves: await n(
        sql`UPDATE memory_serves SET principal = ${to}, user_id = ${account} WHERE principal = ${from}`,
      ),
      evalTurns: await n(
        sql`UPDATE eval_turns SET owner = ${to} WHERE owner = ${from}`,
      ),
      ratings: await n(
        sql`UPDATE memory_ratings SET owner = ${to} WHERE owner = ${from}`,
      ),
      // Webhooks follow the person. Merging two names can leave more than the
      // limit of five; adding another is refused until some are deleted.
      webhooks: await n(
        sql`UPDATE webhooks SET owner = ${to} WHERE owner = ${from}`,
      ),
      // A notice says what somebody else changed, so the changes follow the person too.
      events: await n(
        sql`UPDATE memory_events SET principal = ${to} WHERE principal = ${from}`,
      ),
      concepts,
    };
  });
}

/** Archive each spelling separately. No token may move with its data and stay usable. */
export async function freeOwner(db: Db, login: string) {
  return db.transaction(async (tx) => {
    const spellings = (name: string) =>
      tx.execute<{ owner: string }>(sql`
      SELECT DISTINCT owner FROM (
        SELECT owner FROM memories UNION ALL SELECT author FROM memories
        UNION ALL SELECT owner FROM sessions UNION ALL SELECT owner FROM webhooks
        UNION ALL SELECT owner FROM eval_turns UNION ALL SELECT owner FROM memory_ratings
        UNION ALL SELECT owner FROM user_settings UNION ALL SELECT owner FROM concepts
        UNION ALL SELECT owner FROM dream_runs UNION ALL SELECT principal FROM usage_events
        UNION ALL SELECT principal FROM memory_serves UNION ALL SELECT principal FROM memory_events
        UNION ALL SELECT name FROM api_tokens
        UNION ALL SELECT login FROM users
      ) names WHERE lower(owner) = lower(${name})`);
    const archives = [];
    for (const { owner } of await spellings(login)) {
      const archive = `${owner} (archived ${randomUUID()})`;
      if ((await spellings(archive)).length)
        throw new Error("Archive name already used");
      await renameOwner(tx, owner, archive);
      await tx.execute(
        sql`UPDATE api_tokens SET name = ${archive}, revoked_at = coalesce(revoked_at, now()) WHERE name = ${owner}`,
      );
      await tx.execute(
        sql`UPDATE users SET login = ${archive} WHERE login = ${owner}`,
      );
      archives.push(archive);
    }
    return archives;
  });
}
