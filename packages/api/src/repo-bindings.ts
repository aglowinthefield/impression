import { projectNameFromKey } from "@impression/shared";
import { sql } from "drizzle-orm";
import type { Db, Queryer, Tx } from "./db/client.js";
import { evalTurns, proposals, sessions } from "./db/schema.js";

export type Repos = ReadonlyMap<string, number>;

/** One parameter even for an installation with thousands of repos. */
export function repoPairs(repos: Repos) {
  return sql`SELECT key, value::bigint AS repo_id FROM jsonb_each_text(${JSON.stringify(Object.fromEntries(repos))}::jsonb)`;
}

/** The repos whose id matches their project's. A cached list is checked again. */
export async function availableRepos(db: Queryer, repos: Repos) {
  const allowed = new Map(repos);
  if (repos.size) {
    const blocked = await db.execute<{ key: string }>(sql`
      WITH repos AS (${repoPairs(repos)})
      SELECT r.key FROM repos r JOIN projects p ON lower(p.key) = r.key
        WHERE p.repo_id IS DISTINCT FROM r.repo_id OR p.key <> r.key
      UNION ALL
      SELECT r.key FROM repos r JOIN projects p USING (repo_id) WHERE p.key <> r.key`);
    for (const { key } of blocked) allowed.delete(key);
  }
  return allowed;
}

async function follow(tx: Tx, id: string, old: string, key: string) {
  // Session uploads do not make projects. The destination can already have
  // a copy of a backfill piece even when there is no project to collide with.
  const moved = await tx.execute(sql`
    UPDATE projects SET key = ${key}, name = ${projectNameFromKey(key)}
    WHERE id = ${id} AND key = ${old}
      AND NOT EXISTS (SELECT FROM projects WHERE lower(key) IN (lower(${old}), ${key}) AND id <> ${id})
      AND NOT EXISTS (
        SELECT FROM sessions WHERE source = 'backfill' AND piece_hash IS NOT NULL
          AND lower(project_key) IN (lower(${old}), ${key})
        GROUP BY owner, piece_hash HAVING count(*) > 1)
    RETURNING id`);
  if (!moved.length) return;
  for (const table of [sessions, proposals, evalTurns]) {
    await tx.execute(
      sql`UPDATE ${table} SET project_key = ${key} WHERE lower(project_key) = lower(${old})`,
    );
  }
  // Sessions list the repos they touched, so those keys move too, in order.
  await tx.execute(sql`
    UPDATE sessions SET candidates = (
      SELECT jsonb_agg(CASE WHEN lower(c->>'key') = lower(${old})
        THEN c || jsonb_build_object('key', ${key}::text, 'name', ${projectNameFromKey(key)}::text)
        ELSE c END ORDER BY n)
      FROM jsonb_array_elements(candidates) WITH ORDINALITY AS entries(c,n))
    WHERE jsonb_typeof(candidates) = 'array' AND EXISTS (
      SELECT FROM jsonb_array_elements(candidates) c WHERE lower(c->>'key') = lower(${old}))`);
}

/** Only a fresh answer may change bindings. No GitHub call while holding a lock. */
export async function settleRepos(db: Db, userId: string, repos: Repos) {
  // Most refreshes have nothing to change. Do not serialize them with writes.
  const current = await availableRepos(db, repos);
  if (current.size === repos.size) return current;
  return db.transaction(async (tx) => {
    // Serialize refreshes and project creation, including on older servers.
    await tx.execute(sql`LOCK TABLE projects IN SHARE ROW EXCLUSIVE MODE`);
    // A manual or old-server write is just as unproven as a pre-upgrade
    // project. Never use a client session id, or a session from before it
    // existed. Revoked sign-ins prove past names unless a manual token
    // shared one: there is no record of which token wrote the memory.
    await tx.execute(sql`
      WITH repos AS (${repoPairs(repos)}), mine AS (
        SELECT DISTINCT t.name FROM api_tokens t
        WHERE t.user_id = ${userId} AND t.source <> 'manual'
          AND NOT EXISTS (SELECT FROM api_tokens a WHERE a.name = t.name AND a.source = 'manual'))
      UPDATE projects p SET repo_id = r.repo_id
      FROM repos r WHERE lower(p.key) = r.key AND p.repo_id IS NULL
        AND NOT EXISTS (SELECT FROM projects x WHERE x.repo_id = r.repo_id OR (lower(x.key) = r.key AND x.id <> p.id))
        AND (EXISTS (SELECT FROM memories m JOIN mine ON mine.name = m.owner WHERE m.project_id = p.id)
          OR EXISTS (SELECT FROM sessions s JOIN mine ON mine.name = s.owner
            WHERE lower(s.project_key) = r.key AND s.created_at >= p.created_at))`);
    const moves = await tx.execute<{
      id: string;
      old: string;
      key: string;
    }>(sql`
      WITH repos AS (${repoPairs(repos)})
      SELECT p.id, p.key AS old, r.key FROM projects p JOIN repos r USING (repo_id)
      WHERE p.key <> r.key`);
    for (const m of moves) await follow(tx, m.id, m.old, m.key);

    return availableRepos(tx, repos);
  });
}
