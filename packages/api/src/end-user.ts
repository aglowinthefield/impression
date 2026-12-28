import { eq, inArray, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { END_USER_HEADER, type AuthEnv } from "./auth.js";
import { lockBackfillWrites } from "./backfill.js";
import type { Db } from "./db/client.js";
import {
  concepts,
  dreamRuns,
  evalTurns,
  memories,
  memoryRatings,
  memoryServes,
  proposals,
  sessions,
  userSettings,
  webhooks,
} from "./db/schema.js";
import { removeTeamTopics } from "./memories.js";

/**
 * Deletes everything stored for one end user, `owner` being `<token>/<id>`, in
 * one transaction, and counts each kind. Their memories in every status go,
 * with the anchors, events, serves, concept links and webhook deliveries that
 * cascade from them. Usage records stay: they hold no text, and the spend cap
 * reads them. Other people's memories are untouched.
 */
export async function forgetEndUser(db: Db, owner: string) {
  return db.transaction(async (tx) => {
    // A piece's extraction writes under this lock after checking its claim. One
    // already writing finishes first, and its rows are deleted below; one that
    // writes later finds its session gone and writes nothing.
    await lockBackfillWrites(tx, owner);
    // As in undo, lock replacements before the memories they replaced,
    // then siblings by id. Hard delete also locks the memory before touching
    // its proposals. A replacement can itself have been replaced.
    await tx.execute(sql`
      WITH RECURSIVE history AS (
        SELECT id, 0 AS depth FROM memories
        WHERE owner = ${owner} AND superseded_by IS NULL
        UNION ALL
        SELECT m.id, h.depth + 1 FROM memories m
        JOIN history h ON m.superseded_by = h.id
        WHERE m.owner = ${owner}
      )
      SELECT m.id FROM memories m JOIN history h ON m.id = h.id
      ORDER BY h.depth, m.id FOR NO KEY UPDATE OF m`);
    const theirMemories = tx
      .select({ id: memories.id })
      .from(memories)
      .where(eq(memories.owner, owner));
    const theirSessions = tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.owner, owner));

    // Counted before the memory delete cascades them away.
    const [served] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(memoryServes)
      .where(
        or(
          inArray(memoryServes.memoryId, theirMemories),
          eq(memoryServes.principal, owner),
        ),
      );
    const ratings = await tx
      .delete(memoryRatings)
      .where(eq(memoryRatings.owner, owner))
      .returning({ id: memoryRatings.memoryId });
    // Before sessions and memories, whose deletes would only null their links.
    const proposed = await tx
      .delete(proposals)
      .where(
        or(
          inArray(proposals.sessionId, theirSessions),
          inArray(proposals.memoryId, theirMemories),
        ),
      )
      .returning({ id: proposals.id });
    await removeTeamTopics(tx, eq(memories.owner, owner));
    const thought = await tx
      .delete(concepts)
      .where(eq(concepts.owner, owner))
      .returning({ id: concepts.id });
    // No `deleted` deliveries are queued, as a hard delete queues them: a
    // memory's webhooks are its owner's, and they go below in this transaction.
    const forgotten = await tx
      .delete(memories)
      .where(eq(memories.owner, owner))
      .returning({ id: memories.id });
    // Serves of team memories made to this end user.
    await tx.delete(memoryServes).where(eq(memoryServes.principal, owner));
    const talked = await tx
      .delete(sessions)
      .where(eq(sessions.owner, owner))
      .returning({ id: sessions.id });
    const runs = await tx
      .delete(dreamRuns)
      .where(eq(dreamRuns.owner, owner))
      .returning({ id: dreamRuns.id });
    const turns = await tx
      .delete(evalTurns)
      .where(eq(evalTurns.owner, owner))
      .returning({ id: evalTurns.id });
    const hooks = await tx
      .delete(webhooks)
      .where(eq(webhooks.owner, owner))
      .returning({ id: webhooks.id });
    const settings = await tx
      .delete(userSettings)
      .where(eq(userSettings.owner, owner))
      .returning({ id: userSettings.owner });
    return {
      memories: forgotten.length,
      sessions: talked.length,
      proposals: proposed.length,
      serves: served?.n ?? 0,
      ratings: ratings.length,
      concepts: thought.length,
      dreamRuns: runs.length,
      evalTurns: turns.length,
      webhooks: hooks.length,
      settings: settings.length,
    };
  });
}

/** `DELETE /api/end-user`: forgets the end user the header names. */
export function endUserRoutes(db: Db) {
  const app = new Hono<AuthEnv>();
  app.delete("/", async (c) => {
    if (!c.get("endUser"))
      return c.json({ error: `${END_USER_HEADER} is required` }, 400);
    return c.json(await forgetEndUser(db, c.get("principal")));
  });
  return app;
}
