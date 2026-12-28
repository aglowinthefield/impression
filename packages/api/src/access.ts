import { canonicalProjectKey, projectNameFromKey } from "@impression/shared";
import {
  and,
  eq,
  inArray,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import type { Db, Queryer, Tx } from "./db/client.js";
import { projects } from "./db/schema.js";
import { availableRepos, repoPairs, type Repos } from "./repo-bindings.js";

/**
 * What a request may see. Tokens from `token:create` are admin: every project.
 * GitHub-signed-in people see projects for repos they can reach, plus their own
 * `path:` projects. Memory privacy (private to the author, or shared as team)
 * applies to everyone, admin or not.
 */
export class Access {
  private ids: Promise<string[] | null> | undefined;

  constructor(
    readonly admin: boolean,
    readonly userId: string | null,
    /** Lowercased `github.com/owner/repo` keys. */
    readonly repos: Repos,
  ) {}

  /** Ids of the projects this request may see. Null means all of them. */
  projectIds(db: Queryer): Promise<string[] | null> {
    this.ids ??= this.admin
      ? Promise.resolve(null)
      : db
          .select({ id: projects.id })
          .from(projects)
          .where(this.projectCond())
          .then((rows) => rows.map((r) => r.id));
    return this.ids;
  }

  /** Keys of every project this person can reach, whether or not it holds a memory or even exists yet. */
  async reachableKeys(db: Queryer): Promise<string[]> {
    const rows = await db
      .select({ key: projects.key })
      .from(projects)
      .where(this.projectCond());
    const others = rows
      .map((r) => r.key)
      .filter((key) => !this.repos.has(key.toLowerCase()));
    return [...this.repos.keys(), ...others];
  }

  /** SQL for "this projects row is visible". Only for non-admin access. */
  private projectCond(): SQL {
    const byRepo = sql`(${projects.key}, ${projects.repoId}) IN (${repoPairs(this.repos)})`;
    return this.userId
      ? (or(
          byRepo,
          and(
            sql`${projects.key} LIKE 'path:%'`,
            eq(projects.createdBy, this.userId),
          ),
        ) as SQL)
      : byRepo;
  }

  /**
   * SQL for "this project key column is visible", for rows that keep a key
   * rather than a project, such as sessions. A `path:` key needs a signed-in
   * person; callers also limit those rows to their owner. Undefined means no limit.
   */
  keyCond(col: SQLWrapper): SQL | undefined {
    if (this.admin) return undefined;
    const byRepo = this.repos.size
      ? sql`lower(${col}) IN (SELECT key FROM (${repoPairs(this.repos)}) r
          WHERE NOT EXISTS (SELECT FROM projects p WHERE lower(p.key) = r.key AND p.repo_id IS DISTINCT FROM r.repo_id))`
      : sql`false`;
    return this.userId
      ? (or(byRepo, sql`${col} LIKE 'path:%'`) as SQL)
      : byRepo;
  }

  canSeeProject({
    key,
    createdBy,
    repoId,
  }: typeof projects.$inferSelect): boolean {
    if (this.admin) return true;
    if (key.startsWith("path:"))
      return createdBy !== null && createdBy === this.userId;
    return repoId !== null && this.repos.get(key) === repoId;
  }
}

export const ADMIN_ACCESS = () => new Access(true, null, new Map());

/** A condition limiting a project id column to visible projects. Undefined means no limit. */
export async function projectIdCond(
  db: Db,
  a: Access,
  col: Parameters<typeof inArray>[0],
): Promise<SQL | undefined> {
  const ids = await a.projectIds(db);
  return ids === null ? undefined : inArray(col, ids);
}

/** Finds a project by key if this request may see it. */
export async function findProject(db: Queryer, a: Access, given: string) {
  const key = canonicalProjectKey(given);
  const [p] = await db.select().from(projects).where(eq(projects.key, key));
  return p && a.canSeeProject(p) ? p : null;
}

/**
 * The project `key` names, as this request may use it: its id, `id: null` when it
 * doesn't exist yet and this request may make it, or null when it may not use it.
 * Writes nothing, so a caller makes the project with its first memory (`ensureProject`).
 */
export async function projectFor(
  db: Queryer,
  a: Access,
  given: string,
): Promise<{ id: string | null } | null> {
  const key = canonicalProjectKey(given);
  const [p] = await db.select().from(projects).where(eq(projects.key, key));
  if (p) return a.canSeeProject(p) ? { id: p.id } : null;
  return canReach(a, key) ? { id: null } : null;
}

/**
 * Makes the project if it doesn't exist and returns its id, or null if this
 * request may not use it (another person's `path:` project took the key). Call it
 * in the transaction that writes the project's first memory, so the two commit
 * together. Without `a` the caller has checked access; the project is made with
 * no owner. The name always comes from the key, as the CLI names it; a name a
 * client sends is ignored.
 */
export async function ensureProject(
  db: Queryer,
  given: string,
  a?: Access,
): Promise<string | null> {
  const key = canonicalProjectKey(given);
  if (a && !canReach(a, key)) return null;
  // Not DO UPDATE: that locks the project row exclusively, and inside a
  // backfill's write transaction two pieces of one repo would deadlock.
  await db
    .insert(projects)
    .values({
      key,
      name: projectNameFromKey(key),
      repoId: a?.repos.get(key),
      createdBy: a && key.startsWith("path:") ? a.userId : null,
    })
    .onConflictDoNothing();
  const [p] = await db.select().from(projects).where(eq(projects.key, key));
  if (!p) return null;
  return !a || a.canSeeProject(p) ? p.id : null;
}

/** Within a visible project, even a retired member can have supplied the topic's words. */
export const conceptMembersVisible = sql`NOT EXISTS (
  SELECT 1 FROM concept_memories cm JOIN memories m ON m.id = cm.memory_id
  WHERE cm.concept_id = concepts.id AND m.scope <> 'team' AND m.owner <> concepts.owner
)`;

/**
 * SQL for "this memory is visible": your own user and project memories, plus team
 * memories in projects you can see. `alias` is the memories table's name in the query.
 */
export async function memoryVisible(
  db: Queryer,
  a: Access,
  me: string,
  alias = "memories",
): Promise<SQL> {
  const col = (n: string) => sql.raw(`${alias}.${n}`);
  const ids = await a.projectIds(db);
  const inProject =
    ids === null
      ? sql`true`
      : ids.length === 0
        ? sql`false`
        : sql`${col("project_id")} IN (${sql.join(
            ids.map((i) => sql`${i}::uuid`),
            sql`, `,
          )})`;
  return sql`((${col("scope")} <> 'team' AND ${col("owner")} = ${me} AND (${col("project_id")} IS NULL OR ${inProject})) OR (${col("scope")} = 'team' AND ${col("project_id")} IS NOT NULL AND ${inProject}))`;
}

/**
 * Whether this request may store sessions and memories under `key`. A `path:` key
 * is always yours; a GitHub repo needs the Impression app installed where you can see it.
 */
export function canReach(a: Access, key: string): boolean {
  return a.admin || key.startsWith("path:") || a.repos.has(key.toLowerCase());
}

/** Key-only writes must not slip between a rename and the move of its sessions.
 * Unlike a first memory, these writes cannot rely on a unique project insert. */
export async function lockProjectKeys(tx: Tx, access: Access, keys: string[]) {
  if (access.admin) return true;
  const repos = new Map<string, number>();
  for (const key of keys) {
    if (key.startsWith("path:")) continue;
    const id = access.repos.get(key);
    if (!id) return false;
    repos.set(key, id);
  }
  if (!repos.size) return true;
  await tx.execute(sql`LOCK TABLE projects IN SHARE MODE`);
  return (await availableRepos(tx, repos)).size === repos.size;
}
