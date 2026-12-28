import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  max,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import {
  type Access,
  ensureProject,
  findProject,
  memoryVisible,
  projectFor,
} from "./access.js";
import type { AuthEnv } from "./auth.js";
import type { Db, Queryer, Tx } from "./db/client.js";
import {
  anchors,
  conceptMemories,
  concepts,
  type MemoryRow,
  memories,
  memoryColumns,
  memoryServes,
  projects,
} from "./db/schema.js";
import {
  type EventSource,
  logEvent,
  memoryLockKey,
  queueDeliveries,
  placeBefore,
} from "./events.js";
import type { Providers } from "./providers/index.js";
import {
  decide,
  findCandidates,
  markSuperseded,
  rankCandidates,
  type ScoredCandidate,
} from "./reconcile.js";
import { isEmptyAfterScrub, type Redaction, scrub } from "./scrub.js";

// Same value as PRACTICE_TAG in extract.ts, which imports this file.
const PRACTICE_TAG = "practice";

/** Statuses a memory can still be merged into; the others are history. */
const LIVE: MemoryRow["status"][] = ["active", "possibly_stale"];

/**
 * The longest a text field beside the content may be, on a save as on an
 * import, so an import takes whatever an export holds.
 */
export const MAX_FIELD_CHARS = 10_000;

const projectRef = z.object({
  key: z.string().min(1).max(MAX_FIELD_CHARS),
  name: z.string().min(1).max(MAX_FIELD_CHARS).optional(),
});

/** A repo-relative path. Absolute paths and `..` would point outside the checkout. */
export const anchorPath = z
  .string()
  .trim()
  .max(MAX_FIELD_CHARS)
  .transform((p) => p.replace(/^(\.\/)+/, ""))
  .refine(
    (p) => p.length > 0 && !p.startsWith("/") && !p.split("/").includes(".."),
    {
      message: "anchor path must be relative to the repo root",
    },
  );

export const anchorInput = z.object({
  path: anchorPath,
  symbol: z.string().trim().min(1).max(MAX_FIELD_CHARS).optional(),
  /** Commit the memory was recorded at. */
  commitSha: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/i, "commitSha must be a hex git SHA"),
});

export const tagSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,29}$/, "tags are lowercase words and dashes");

const createBody = z.object({
  // Memories start private. An author shares one by patching it to team scope.
  scope: z.enum(["user", "project"]),
  content: z.string().trim().min(1).max(10_000),
  project: projectRef.optional(),
  pathPrefix: z.string().min(1).max(MAX_FIELD_CHARS).nullable().optional(),
  tags: z.array(tagSchema).max(10).default([]),
  confidence: z.number().min(0).max(1).optional(),
  agent: z.string().min(1).max(MAX_FIELD_CHARS).optional(),
  sessionId: z.uuid().optional(),
  /** Set false to skip the duplicate and contradiction check. */
  dedup: z.boolean().default(true),
  anchors: z.array(anchorInput).max(20).default([]),
});

const patchBody = z
  .object({
    content: z.string().trim().min(1).max(10_000),
    pathPrefix: z.string().min(1).max(MAX_FIELD_CHARS).nullable(),
    tags: z.array(tagSchema).max(10),
    /** "team" shares the memory with everyone who can see the project. Only the author can change it. */
    scope: z.enum(["project", "team"]),
    /** Needed when removing "practice": where the memory goes back to. */
    project: projectRef,
    /**
     * The text the edit started from. When given, the edit is refused if the
     * memory has since changed or been retired, instead of overwriting it.
     */
    expectedContent: z.string(),
  })
  .partial()
  .refine(
    ({ expectedContent: _e, ...b }) => Object.keys(b).length > 0,
    "nothing to update",
  );

const statuses = ["active", "possibly_stale", "superseded", "retired"] as const;

const listQuery = z.object({
  scope: z.enum(["user", "project", "team"]).optional(),
  project: z.string().min(1).optional(),
  status: z.enum(statuses).optional(),
  tag: tagSchema.optional(),
  /** A concept of yours (its subtopics included), or "none" for project memories in none of yours. */
  concept: z.union([z.uuid(), z.literal("none")]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

/** The API shape of a memory. Leaves out the embedding and search vector. */
export type AnchorDto = {
  id: string;
  path: string;
  symbol: string | null;
  commitSha: string;
};

/**
 * Adds how often each memory reached one of `principal`'s agents, and when it last
 * did, in one query. This is what tells a person their memories are being used.
 */
export async function withUse<T extends { id: string }>(
  db: Queryer,
  items: T[],
  principal: string,
): Promise<(T & { uses: number; lastUsedAt: string | null })[]> {
  if (items.length === 0) return [];
  const rows = await db
    .select({
      memoryId: memoryServes.memoryId,
      uses: count(),
      last: max(memoryServes.createdAt),
    })
    .from(memoryServes)
    .where(
      and(
        inArray(
          memoryServes.memoryId,
          items.map((i) => i.id),
        ),
        eq(memoryServes.principal, principal),
      ),
    )
    .groupBy(memoryServes.memoryId);
  const by = new Map(rows.map((r) => [r.memoryId, r]));
  return items.map((i) => {
    const r = by.get(i.id);
    return {
      ...i,
      uses: r?.uses ?? 0,
      lastUsedAt: r?.last ? new Date(r.last).toISOString() : null,
    };
  });
}

/** Adds each memory's anchors in one query. */
export async function withAnchors<T extends { id: string }>(
  db: Queryer,
  items: T[],
): Promise<(T & { anchors: AnchorDto[] })[]> {
  if (items.length === 0) return [];
  const rows = await db
    .select({
      id: anchors.id,
      memoryId: anchors.memoryId,
      path: anchors.path,
      symbol: anchors.symbol,
      commitSha: anchors.commitSha,
    })
    .from(anchors)
    .where(
      inArray(
        anchors.memoryId,
        items.map((i) => i.id),
      ),
    )
    .orderBy(anchors.createdAt, anchors.path, anchors.id);
  const by = new Map<string, AnchorDto[]>();
  for (const { memoryId, ...a } of rows)
    by.set(memoryId, [...(by.get(memoryId) ?? []), a]);
  return items.map((i) => ({ ...i, anchors: by.get(i.id) ?? [] }));
}

export function toDto(m: MemoryRow, projectKey: string | null) {
  return {
    id: m.id,
    scope: m.scope,
    project: projectKey,
    owner: m.owner,
    content: m.content,
    pathPrefix: m.pathPrefix,
    status: m.status,
    staleReason: m.staleReason,
    objection: m.objection,
    confidence: m.confidence,
    tags: m.tags,
    author: m.author,
    agent: m.agent,
    sessionId: m.sessionId,
    supersededBy: m.supersededBy,
    embeddingModel: m.embeddingModel,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

const bad = (message: string) => ({ error: message });

/** Drop summaries made for teammates before a memory or its membership disappears.
 * Deleting the parent leaves its other subtopics in place, with no parent. */
export async function removeTeamTopics(tx: Tx, affected: SQL) {
  // Wait for groupings holding key-share locks, then read the memberships they saved.
  await tx.execute(
    sql`SELECT id FROM memories WHERE ${affected} ORDER BY id FOR UPDATE`,
  );
  await deleteTopicsAndAreas(tx, affected);
}

/** Deleting sibling topics can lock the same areas in different orders. Take
 * this lock after the memory locks, never while waiting for a grouping to save. */
export async function deleteTopicsAndAreas(tx: Tx, affected: SQL) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(0, hashtext('team-topics'))`,
  );
  await tx.execute(sql`
    DELETE FROM concepts WHERE id IN (
      SELECT unnest(ARRAY[concepts.id, concepts.parent_id])
      FROM concepts JOIN concept_memories cm ON cm.concept_id = concepts.id
      JOIN memories ON memories.id = cm.memory_id
      WHERE concepts.owner <> memories.owner AND ${affected}
    )`);
}

/**
 * Whether an end user's request would change a memory that is, or would become,
 * team scope. Every end user of the agent sees a team memory, so one end user's
 * conversation must never write one. Such a request gets `TEAM_REFUSED`, a 403.
 */
export function touchesTeam(
  c: Context<AuthEnv>,
  ...scopes: (string | undefined)[]
): boolean {
  return Boolean(c.get("endUser")) && scopes.includes("team");
}
export const TEAM_REFUSED = bad("an end user can't change a team memory");

/**
 * How close a memory stored under a project made while this one was being
 * planned must be to count as the same fact. The write can't ask the model, so
 * only near-copies are caught.
 */
const RACED_DUPLICATE_MIN_SIMILARITY = 0.95;

/** A memory being edited was deleted before the edit's write. */
class MemoryGone extends Error {}

/**
 * Embeds a memory's content and stores the vector with its model and dimension.
 * Failure is logged, not thrown: the memory is already saved and stays findable
 * by full text, and a later re-embed can fill the vector in.
 */
export async function embedMemory(
  db: Queryer,
  providers: Providers,
  id: string,
  content: string,
) {
  try {
    const [vector] = await providers.embeddings.embed([content]);
    if (!vector) return;
    await db
      .update(memories)
      .set({
        embedding: vector,
        embeddingModel: providers.embeddings.model,
        embeddingDim: providers.embeddings.dimensions,
      })
      // An edit or undo can finish while the provider is still working.
      .where(and(eq(memories.id, id), eq(memories.content, content)));
  } catch (err) {
    console.error(
      `embedding failed for memory ${id}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

export type CreateInput = z.infer<typeof createBody>;

export interface CreateOptions {
  /** Throw instead of storing when the dedup check can't run: no vector, or the LLM failed. */
  requireDedup?: boolean;
  /** A vector already computed for this exact content. Used only if scrubbing leaves the content unchanged. */
  embedding?: number[] | null;
  /**
   * Who the Activity entry names. Defaults to extraction for `agent: "extraction"`
   * and to the principal otherwise. False when the caller logs its own entry.
   */
  event?: EventSource | false;
  /**
   * Changes the dedup candidates before they are ranked for the LLM.
   * Extraction swaps in what its earlier items will write. `extra` fetches
   * that many more stored candidates, to stand in for ones `adjust` drops.
   */
  candidates?: {
    extra: number;
    adjust: (found: ScoredCandidate[], vector: number[]) => ScoredCandidate[];
  };
  /** Aborts the dedup check's model call. */
  signal?: AbortSignal;
}

/**
 * What storing a memory will write, worked out with every embedding and model
 * call done, so `storeMemory` only touches the database.
 */
export interface MemoryPlan {
  /** Null for a user memory, or for a project memory whose project doesn't exist yet. */
  projectId: string | null;
  /**
   * The project to make with this memory, in the transaction that writes it, so a
   * project and its first memory commit together. Null when there is none to make.
   */
  newProject: { key: string; access?: Access } | null;
  /** The input, its content scrubbed. */
  b: CreateInput;
  redactions: Redaction[];
  event: EventSource | false;
  vector: number[] | null;
  verdict:
    | {
        action: "duplicate";
        id: string;
        /** The existing memory's text, as the dedup check saw it. */
        before: string;
        merged: string | null;
        /** The merged text's vector; null when there is no merge or embedding failed. */
        mergedVector: number[] | null;
      }
    | { action: "add"; supersedes: string[] };
}

/**
 * Works out what storing a memory will do: resolve the project, scrub, embed,
 * and run the dedup check. Writes nothing, not even a missing project row, which
 * `storeMemory` makes with the memory, and holds no transaction, so the model
 * and embedding calls never wait inside one.
 */
export async function planMemory(
  db: Queryer,
  providers: Providers,
  principal: string,
  b: CreateInput,
  access?: Access,
  opts: CreateOptions = {},
): Promise<
  { plan: MemoryPlan } | { status: 404 | 422; body: ReturnType<typeof bad> }
> {
  let projectId: string | null = null;
  let newProject: MemoryPlan["newProject"] = null;
  if (b.project) {
    const p = access
      ? await projectFor(db, access, b.project.key)
      : {
          id:
            (
              await db
                .select({ id: projects.id })
                .from(projects)
                .where(eq(projects.key, b.project.key))
            )[0]?.id ?? null,
        };
    if (!p) return { status: 404 as const, body: bad("project not found") };
    projectId = p.id;
    if (!projectId)
      newProject = { key: b.project.key, ...(access ? { access } : {}) };
  }

  const clean = scrub(b.content);
  if (clean.redactions.length > 0 && isEmptyAfterScrub(clean.text)) {
    return {
      status: 422 as const,
      body: bad("content is only secrets or personal data, nothing was stored"),
    };
  }
  const unchanged = clean.text === b.content;
  const event: EventSource | false =
    opts.event === undefined
      ? {
          actor: b.agent === "extraction" ? "extraction" : "person",
          principal,
          sessionId: b.sessionId ?? null,
        }
      : opts.event;
  b = { ...b, content: clean.text };

  // Embed first, so similar memories can be found before anything is written.
  let vector: number[] | null =
    unchanged && opts.embedding ? opts.embedding : null;
  if (!vector) {
    try {
      vector = (await providers.embeddings.embed([b.content]))[0] ?? null;
    } catch (err) {
      console.error(
        "embedding failed on create:",
        err instanceof Error ? err.message : err,
      );
    }
  }
  if (opts.requireDedup && b.dedup && !vector)
    throw new Error("no embedding, so the dedup check could not run");

  const plan = (verdict: MemoryPlan["verdict"]): { plan: MemoryPlan } => ({
    plan: {
      projectId,
      newProject,
      b,
      redactions: clean.redactions,
      event,
      vector,
      verdict,
    },
  });
  if (!(b.dedup && vector)) return plan({ action: "add", supersedes: [] });
  const found = await findCandidates(
    db,
    { scope: b.scope, projectId, owner: principal },
    vector,
    opts.candidates?.extra ?? 0,
  );
  const candidates = rankCandidates(
    opts.candidates?.adjust(found, vector) ?? found,
  );
  const verdict = await decide(providers.llm, b.content, candidates, {
    strict: opts.requireDedup,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (verdict.action === "duplicate") {
    const before = candidates.find((c) => c.id === verdict.id)?.content ?? "";
    // The model wrote this text, so it is scrubbed like new memory text before it
    // is stored, embedded or shown in a change notice.
    // A merge that was only secrets is dropped, as such a new memory would be.
    const clean = verdict.merged ? scrub(verdict.merged) : null;
    const merged =
      clean &&
      clean.text !== before &&
      !(clean.redactions.length > 0 && isEmptyAfterScrub(clean.text))
        ? clean.text
        : null;
    let mergedVector: number[] | null = null;
    if (merged) {
      try {
        mergedVector = (await providers.embeddings.embed([merged]))[0] ?? null;
      } catch (err) {
        console.error(
          `embedding failed for memory ${verdict.id}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
    return plan({
      action: "duplicate",
      id: verdict.id,
      before,
      merged,
      mergedVector,
    });
  }
  return plan({
    action: "add",
    supersedes: verdict.action === "supersede" ? verdict.ids : [],
  });
}

/**
 * Writes what `planMemory` worked out: the merge into a duplicate, or the new
 * memory with its anchors and the memories it supersedes. Makes no model or
 * embedding call, so it is safe inside a transaction holding locks.
 */
export async function storeMemory(
  db: Queryer,
  providers: Providers,
  principal: string,
  plan: MemoryPlan,
) {
  const { b, event, vector } = plan;
  let { verdict } = plan;
  if (verdict.action === "duplicate") {
    const dup = verdict;
    const { merged } = dup;
    const row = await db.transaction(async (tx) => {
      // The target may have been superseded or retired since the plan was made.
      // History is never edited, so the memory is stored as new instead.
      const [target] = await tx
        .select({
          status: memories.status,
          content: memories.content,
          projectId: memories.projectId,
          tags: memories.tags,
        })
        .from(memories)
        .where(eq(memories.id, dup.id))
        .for("update");
      if (!target || !LIVE.includes(target.status)) return null;
      if (merged) {
        await tx
          .update(memories)
          .set({
            content: merged,
            updatedAt: new Date(),
            embedding: dup.mergedVector,
            embeddingModel: dup.mergedVector
              ? providers.embeddings.model
              : null,
            embeddingDim: dup.mergedVector
              ? providers.embeddings.dimensions
              : null,
          })
          .where(eq(memories.id, dup.id));
        if (event)
          await logEvent(tx, dup.id, "merged", event, {
            before: dup.before,
            after: merged,
            // Edited since the plan was made, `before` may be from elsewhere.
            ...(target.content === dup.before ? placeBefore(target) : {}),
          });
      } else {
        await tx
          .update(memories)
          .set({ updatedAt: new Date() })
          .where(eq(memories.id, dup.id));
      }
      // The caller's anchors describe the same fact at a newer commit, so keep them.
      if (b.anchors.length > 0) {
        await tx
          .insert(anchors)
          .values(b.anchors.map((a) => ({ ...a, memoryId: dup.id })));
      }
      const [r] = await tx
        .select(memoryColumns)
        .from(memories)
        .where(eq(memories.id, dup.id));
      return r;
    });
    if (row) {
      const [withA] = await withAnchors(db, [
        toDto(row as MemoryRow, b.project?.key ?? null),
      ]);
      return {
        status: 200 as const,
        body: {
          ...withA,
          outcome: merged ? "merged" : "duplicate",
          redactions: plan.redactions,
        },
      };
    }
    verdict = { action: "add", supersedes: [] };
  }
  const { supersedes } = verdict;

  const created = await db.transaction(async (tx) => {
    // A new project is made here, with its first memory, so neither commits alone.
    const projectId =
      plan.projectId ??
      (plan.newProject
        ? await ensureProject(tx, plan.newProject.key, plan.newProject.access)
        : null);
    if (plan.newProject && !projectId) return null;
    if (plan.newProject && projectId && b.dedup && vector) {
      // The plan found no project, so its dedup check saw nothing. Another write
      // may have made the project and its first memory since: the insert above
      // waited for it to commit, so its memories show now. A near-copy from
      // another session is a duplicate; this session's own earlier memories
      // were already weighed against this one before the write.
      const [twin] = await tx.execute<{ id: string; content: string }>(sql`
        SELECT m.id, m.content FROM memories m
        WHERE m.scope = ${b.scope} AND m.owner = ${principal}
          AND m.project_id = ${projectId}
          AND m.status IN ('active', 'possibly_stale')
          AND m.embedding IS NOT NULL
          ${b.sessionId ? sql`AND m.session_id IS DISTINCT FROM ${b.sessionId}` : sql``}
          AND 1 - (m.embedding <=> ${JSON.stringify(vector)}::vector) >= ${RACED_DUPLICATE_MIN_SIMILARITY}
        ORDER BY m.embedding <=> ${JSON.stringify(vector)}::vector
        LIMIT 1`);
      if (twin) return { twin, projectId };
    }
    const [m] = await tx
      .insert(memories)
      .values({
        scope: b.scope,
        projectId,
        owner: principal,
        content: b.content,
        pathPrefix: b.pathPrefix ?? null,
        tags: [...new Set(b.tags)],
        confidence: b.confidence,
        author: principal,
        agent: b.agent,
        sessionId: b.sessionId,
        ...(vector
          ? {
              embedding: vector,
              embeddingModel: providers.embeddings.model,
              embeddingDim: providers.embeddings.dimensions,
            }
          : {}),
      })
      .returning(memoryColumns);
    const row = m as MemoryRow;
    if (b.anchors.length > 0) {
      await tx
        .insert(anchors)
        .values(b.anchors.map((a) => ({ ...a, memoryId: row.id })));
    }
    let replaced: { id: string; content: string; status: string }[] = [];
    if (supersedes.length > 0) {
      replaced = await tx
        .select({
          id: memories.id,
          content: memories.content,
          status: memories.status,
        })
        .from(memories)
        .where(
          and(
            inArray(memories.id, supersedes),
            inArray(memories.status, ["active", "possibly_stale"]),
          ),
        );
      await markSuperseded(tx, supersedes, row.id);
    }
    if (event) {
      const kind =
        replaced.length > 0
          ? "superseded"
          : event.actor === "extraction"
            ? "extracted"
            : "added";
      await logEvent(
        tx,
        row.id,
        kind,
        event,
        replaced.length > 0 ? { replaced } : {},
      );
    }
    return row;
  });
  // Someone else's `path:` project took the key since the plan was made.
  if (!created) return { status: 404 as const, body: bad("project not found") };
  if ("twin" in created)
    return storeMemory(db, providers, principal, {
      ...plan,
      projectId: created.projectId,
      newProject: null,
      verdict: {
        action: "duplicate",
        id: created.twin.id,
        before: created.twin.content,
        merged: null,
        mergedVector: null,
      },
    });
  const [createdDto] = await withAnchors(db, [
    toDto(created, b.project?.key ?? null),
  ]);
  return {
    status: 201 as const,
    body: {
      ...createdDto,
      outcome: supersedes.length > 0 ? "superseded" : "created",
      supersedes,
      redactions: plan.redactions,
    },
  };
}

/**
 * Stores a memory: scrub, embed, dedup, insert, anchors. Shared by the create
 * route and proposal acceptance. The caller validates scope and project. Pass
 * `access` to refuse projects the caller can't see; internal callers that act on a
 * project they already checked omit it.
 */
export async function createMemory(
  db: Queryer,
  providers: Providers,
  principal: string,
  b: CreateInput,
  access?: Access,
  opts: CreateOptions = {},
) {
  const planned = await planMemory(db, providers, principal, b, access, opts);
  if (!("plan" in planned)) return planned;
  return storeMemory(db, providers, principal, planned.plan);
}

export function memoryRoutes(db: Db, providers: Providers) {
  const app = new Hono<AuthEnv>();

  async function projectKeyOf(id: string | null): Promise<string | null> {
    if (!id) return null;
    const [p] = await db
      .select({ key: projects.key })
      .from(projects)
      .where(eq(projects.id, id));
    return p?.key ?? null;
  }

  /** Your own memories, plus team memories in projects you can see. */
  async function findVisible(id: string, a: Access, principal: string) {
    const [m] = await db
      .select(memoryColumns)
      .from(memories)
      .where(and(eq(memories.id, id), await memoryVisible(db, a, principal)));
    return m ?? null;
  }

  app.post("/", async (c) => {
    const raw = await c.req.json().catch(() => null);
    if (touchesTeam(c, raw?.scope)) return c.json(TEAM_REFUSED, 403);
    const parsed = createBody.safeParse(raw);
    if (!parsed.success) return c.json(bad(z.prettifyError(parsed.error)), 400);
    const b = parsed.data;

    if (b.scope === "project" && !b.project) {
      return c.json(bad("project is required for project scope"), 400);
    }
    if (b.scope === "user" && b.project) {
      return c.json(bad("project must be omitted for user scope"), 400);
    }
    const r = await createMemory(
      db,
      providers,
      c.get("principal"),
      b,
      c.get("access"),
    );
    return c.json(r.body, r.status);
  });

  app.get("/review", async (c) => {
    const principal = c.get("principal");
    const rows = await db
      .select({ m: memoryColumns, projectKey: projects.key })
      .from(memories)
      .leftJoin(projects, eq(memories.projectId, projects.id))
      .where(
        and(
          eq(memories.status, "possibly_stale"),
          await memoryVisible(db, c.get("access"), principal),
        ),
      )
      .orderBy(memories.updatedAt, memories.id)
      .limit(200);
    return c.json({
      items: await withAnchors(
        db,
        rows.map((r) => toDto(r.m, r.projectKey)),
      ),
    });
  });

  app.get("/", async (c) => {
    const parsed = listQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json(bad(z.prettifyError(parsed.error)), 400);
    const q = parsed.data;
    const principal = c.get("principal");

    const where: SQL[] = [await memoryVisible(db, c.get("access"), principal)];
    if (q.scope) where.push(eq(memories.scope, q.scope));
    if (q.status) where.push(eq(memories.status, q.status));
    else
      where.push(
        ne(memories.status, "retired"),
        ne(memories.status, "superseded"),
      );
    if (q.tag) where.push(sql`${q.tag} = ANY(${memories.tags})`);
    if (q.concept === "none") {
      where.push(
        isNotNull(memories.projectId),
        sql`not exists (select 1 from ${conceptMemories} cm join ${concepts} c on c.id = cm.concept_id where cm.memory_id = ${memories.id} and c.owner = ${principal} and c.project_id = ${memories.projectId})`,
      );
    } else if (q.concept) {
      where.push(
        sql`exists (select 1 from ${conceptMemories} cm join ${concepts} c on c.id = cm.concept_id where cm.memory_id = ${memories.id} and c.owner = ${principal} and (c.id = ${q.concept} or c.parent_id = ${q.concept}))`,
      );
    }
    if (q.project) {
      const p = await findProject(db, c.get("access"), q.project);
      // Your user-scoped memories (practices) belong to no project and apply in all of them.
      where.push(
        p
          ? (or(
              eq(memories.projectId, p.id),
              and(eq(memories.scope, "user"), isNull(memories.projectId)),
            ) as SQL)
          : (and(
              eq(memories.scope, "user"),
              isNull(memories.projectId),
            ) as SQL),
      );
    }

    const rows = await db
      .select({ m: memoryColumns, projectKey: projects.key })
      .from(memories)
      .leftJoin(projects, eq(memories.projectId, projects.id))
      .where(and(...where))
      .orderBy(
        // What a person can settle comes first; in history it is settled already.
        ...(q.status ? [] : [sql`${memories.objection} is null`]),
        desc(memories.createdAt),
        desc(memories.id),
      )
      .limit(q.limit)
      .offset(q.offset);
    return c.json({
      items: await withUse(
        db,
        await withAnchors(
          db,
          rows.map((r) => ({
            ...toDto(r.m, r.projectKey),
            mine: r.m.owner === principal,
          })),
        ),
        principal,
      ),
      limit: q.limit,
      offset: q.offset,
    });
  });

  app.get("/:id", async (c) => {
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) return c.json(bad("not found"), 404);
    const m = await findVisible(id, c.get("access"), c.get("principal"));
    if (!m) return c.json(bad("not found"), 404);
    const [dto] = await withAnchors(db, [
      toDto(m, await projectKeyOf(m.projectId)),
    ]);
    return c.json(dto);
  });

  app.patch("/:id", async (c) => {
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) return c.json(bad("not found"), 404);
    const parsed = patchBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(bad(z.prettifyError(parsed.error)), 400);
    const existing = await findVisible(id, c.get("access"), c.get("principal"));
    if (!existing) return c.json(bad("not found"), 404);
    if (touchesTeam(c, existing.scope, parsed.data.scope))
      return c.json(TEAM_REFUSED, 403);
    if (existing.owner !== c.get("principal")) {
      return c.json(bad("only the author can edit a memory"), 403);
    }
    if (existing.status === "superseded") {
      return c.json(
        bad("superseded memories are history and can't be edited"),
        409,
      );
    }

    const b = parsed.data;
    if (b.scope && (existing.scope === "user" || !existing.projectId)) {
      return c.json(
        bad("only a project memory can be shared with the team"),
        400,
      );
    }
    if (b.content !== undefined) {
      const clean = scrub(b.content);
      if (clean.redactions.length > 0 && isEmptyAfterScrub(clean.text)) {
        return c.json(
          bad("content is only secrets or personal data, nothing was stored"),
          422,
        );
      }
      b.content = clean.text;
    }
    const contentChanged =
      b.content !== undefined && b.content !== existing.content;
    // The "practice" tag is what makes a memory yours everywhere: adding it moves
    // the memory to user scope, removing it moves it back to the given project.
    const principal = c.get("principal");
    const wasPractice = existing.tags.includes(PRACTICE_TAG);
    const isPractice = b.tags?.includes(PRACTICE_TAG);
    let move: {
      scope: "user" | "project" | "team";
      projectId: string | null;
    } | null = null;
    if (b.tags && isPractice && existing.scope === "project") {
      if (existing.owner !== principal) {
        return c.json(bad("only the author can make a memory a practice"), 403);
      }
      move = { scope: "user", projectId: null };
    } else if (
      b.tags &&
      !isPractice &&
      wasPractice &&
      existing.scope === "user"
    ) {
      if (!b.project) {
        return c.json(
          bad("project is required to remove the practice tag"),
          400,
        );
      }
      const p = await projectFor(db, c.get("access"), b.project.key);
      if (!p) return c.json(bad("project not found"), 404);
      move = { scope: "project", projectId: p.id };
    }
    const { project: _p, expectedContent, ...fields } = b;
    const m = await db
      .transaction(async (tx) => {
        // A project the move names is made here, with the memory it gains.
        if (move?.scope === "project" && !move.projectId && b.project) {
          move.projectId = await ensureProject(
            tx,
            b.project.key,
            c.get("access"),
          );
          if (!move.projectId) return null;
        }
        const [m] = await tx
          .update(memories)
          .set({
            ...fields,
            // A path prefix is a place in one repo, meaningless once a memory applies everywhere.
            ...(move?.scope === "user" ? { pathPrefix: null } : {}),
            // New text answers what the old text objected to, and a practice is never rechecked.
            ...(contentChanged || move?.scope === "user"
              ? { objection: null }
              : {}),
            ...move,
            ...(b.tags ? { tags: [...new Set(b.tags)] } : {}),
            updatedAt: new Date(),
            // Rewriting a flagged memory is the "update" review outcome.
            ...(contentChanged && existing.status === "possibly_stale"
              ? { status: "active" as const, staleReason: null }
              : {}),
            // The old vector describes the old text. Clear it so search never ranks on stale meaning.
            ...(contentChanged
              ? { embedding: null, embeddingModel: null, embeddingDim: null }
              : {}),
          })
          .where(
            and(
              eq(memories.id, id),
              ...(expectedContent === undefined
                ? []
                : [
                    eq(memories.content, expectedContent),
                    inArray(memories.status, ["active", "possibly_stale"]),
                  ]),
            ),
          )
          .returning(memoryColumns);
        // Deleted, or no longer what the edit started from, since it was read:
        // roll back, so a project made above goes too.
        if (!m) throw new MemoryGone();
        if (fields.scope === "project" || move?.scope === "user")
          await removeTeamTopics(tx, eq(memories.id, id));
        if (contentChanged)
          await logEvent(
            tx,
            id,
            "edited",
            { actor: "person", principal },
            {
              before: existing.content,
              after: b.content,
              ...placeBefore(existing),
              previous: {
                status: existing.status,
                staleReason: existing.staleReason,
              },
            },
          );
        return m;
      })
      .catch((err) => {
        if (err instanceof MemoryGone) return undefined;
        throw err;
      });
    if (m === null) return c.json(bad("project not found"), 404);
    if (!m && expectedContent !== undefined)
      return c.json(
        bad("this memory changed since you opened it, so nothing was saved"),
        409,
      );
    if (!m) return c.json(bad("not found"), 404);
    let row = m as MemoryRow;
    if (contentChanged) {
      await embedMemory(db, providers, id, row.content);
      const [fresh] = await db
        .select(memoryColumns)
        .from(memories)
        .where(eq(memories.id, id));
      row = fresh ?? row;
    }
    const [dto] = await withAnchors(db, [
      toDto(row, await projectKeyOf(row.projectId)),
    ]);
    return c.json(dto);
  });

  /**
   * Records the result of an anchor check done against a checkout. The server
   * has no repo, so the client verifies (see `verifyAnchors` in shared) and
   * reports here. `stale: false` says the memory is right: it clears a
   * possibly_stale flag and an objection to the code, which only the author can.
   * With `objection`, what the person saw (null for none), it changes nothing if
   * the memory now says something else.
   */
  app.put("/:id/staleness", async (c) => {
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) return c.json(bad("not found"), 404);
    const parsed = z
      .discriminatedUnion("stale", [
        z.object({
          stale: z.literal(true),
          reason: z.string().trim().min(1).max(1000),
        }),
        z.object({
          stale: z.literal(false),
          objection: z.string().nullish(),
        }),
      ])
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(bad(z.prettifyError(parsed.error)), 400);
    const visible = await findVisible(id, c.get("access"), c.get("principal"));
    if (!visible) return c.json(bad("not found"), 404);
    if (touchesTeam(c, visible.scope)) return c.json(TEAM_REFUSED, 403);
    // Later agents read the reason in a warning, so it is scrubbed like memory text.
    const reason = parsed.data.stale ? scrub(parsed.data.reason).text : null;
    const m = await db.transaction(async (tx) => {
      // Locked, so of two flags at once only the first sees an active memory and logs.
      const [existing] = await tx
        .select(memoryColumns)
        .from(memories)
        .where(eq(memories.id, id))
        .for("update");
      if (!existing || !LIVE.includes(existing.status)) return existing ?? null;
      if (
        reason === null &&
        existing.objection !== null &&
        existing.owner !== c.get("principal")
      )
        return "not the author";
      if (
        !parsed.data.stale &&
        parsed.data.objection !== undefined &&
        parsed.data.objection !== existing.objection
      )
        return "unseen objection";
      const [m] = await tx
        .update(memories)
        .set({
          status: reason === null ? "active" : "possibly_stale",
          staleReason: reason,
          ...(reason === null ? { objection: null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(memories.id, id))
        .returning(memoryColumns);
      if (
        m &&
        (m.status !== existing.status || m.objection !== existing.objection)
      )
        await logEvent(
          tx,
          id,
          reason === null ? "cleared" : "flagged",
          {
            actor: "person",
            principal: c.get("principal"),
            reason: reason ?? "",
          },
          {
            previous: {
              status: existing.status,
              staleReason: existing.staleReason,
            },
            ...(reason === null && existing.objection !== null
              ? { settled: true }
              : {}),
          },
        );
      return m ?? null;
    });
    if (m === "not the author")
      return c.json(bad("only the author can settle an objection"), 403);
    if (m === "unseen objection")
      return c.json(
        bad("the memory's objection changed since you read it"),
        409,
      );
    if (!m) return c.json(bad("not found"), 404);
    if (!LIVE.includes(m.status))
      return c.json(bad(`a ${m.status} memory can't change staleness`), 409);
    const [dto] = await withAnchors(db, [
      toDto(m, await projectKeyOf(m.projectId)),
    ]);
    return c.json(dto);
  });

  /** Retires the memory (kept as history). `?hard=true` deletes the row. */
  app.delete("/:id", async (c) => {
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) return c.json(bad("not found"), 404);
    const existing = await findVisible(id, c.get("access"), c.get("principal"));
    if (!existing) return c.json(bad("not found"), 404);
    if (touchesTeam(c, existing.scope)) return c.json(TEAM_REFUSED, 403);
    if (existing.owner !== c.get("principal")) {
      return c.json(bad("only the author can delete a memory"), 403);
    }

    if (c.req.query("hard") === "true") {
      // Its events go with it, and their unsent deliveries with them. What is
      // queued instead carries the id alone, so no text leaves after the delete.
      await db.transaction(async (tx) => {
        // Waits for webhook POSTs already carrying its text; any that start
        // after this commits read it gone.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(${memoryLockKey(id)})`,
        );
        const [gone] = await tx
          .select({
            owner: memories.owner,
            projectId: memories.projectId,
            tags: memories.tags,
          })
          .from(memories)
          .where(eq(memories.id, id))
          .for("update");
        if (!gone) return;
        // Webhooks before their delivery rows, the order deleting a webhook
        // takes them in: queue the `deleted` deliveries (which lock their
        // webhooks) before the delete cascades to the memory's other
        // deliveries. They carry `memory_id`, no foreign key, so they stay.
        await queueDeliveries(tx, "deleted", gone, { memoryId: id });
        await removeTeamTopics(tx, eq(memories.id, id));
        await tx.delete(memories).where(eq(memories.id, id));
      });
      return c.body(null, 204);
    }
    const m = await db.transaction(async (tx) => {
      const [m] = await tx
        .update(memories)
        .set({ status: "retired", updatedAt: new Date() })
        .where(eq(memories.id, id))
        .returning(memoryColumns);
      if (existing.status !== "retired")
        await logEvent(
          tx,
          id,
          "retired",
          { actor: "person", principal: c.get("principal") },
          {
            previous: {
              status: existing.status,
              staleReason: existing.staleReason,
              supersededBy: existing.supersededBy,
            },
          },
        );
      return m;
    });
    return c.json(
      toDto(m as MemoryRow, await projectKeyOf((m as MemoryRow).projectId)),
    );
  });

  return app;
}
