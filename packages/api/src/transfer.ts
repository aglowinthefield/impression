import { and, eq, gt, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import {
  conceptMembersVisible,
  projectIdCond,
  ensureProject,
  findProject,
  memoryVisible,
  projectFor,
} from "./access.js";
import type { AuthEnv } from "./auth.js";
import type { Db } from "./db/client.js";
import {
  anchors,
  conceptMemories,
  concepts,
  memories,
  memoryColumns,
  projects,
} from "./db/schema.js";
import {
  anchorInput,
  MAX_FIELD_CHARS,
  tagSchema,
  TEAM_REFUSED,
  touchesTeam,
  withAnchors,
} from "./memories.js";
import type { Providers } from "./providers/index.js";
import { scrub } from "./scrub.js";

// Moving a person's memories between servers: `GET /memories/export` pages out
// what they can see, and `POST /memories/import` writes a batch of an export
// file as theirs. Ids are kept, so a rerun, a concurrent import and supersede
// links all come down to `on conflict (id) do nothing`.

export const EXPORT_FORMAT = "impression-memories";
export const EXPORT_VERSION = 1;
const PAGE_MAX = 500;
const IMPORT_MAX = 200;
/**
 * A save takes 10,000 characters and is scrubbed after, and a placeholder can
 * be more than twice as long as what it replaces, so an export can hold more.
 */
const IMPORT_CONTENT_MAX = 30_000;

const bad = (message: string) => ({ error: message });

const exportQuery = z.object({
  project: z.string().min(1).optional(),
  after: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_MAX).default(PAGE_MAX),
});

const time = z.iso.datetime({ offset: true }).transform((s) => new Date(s));

const field = z.string().min(1).max(MAX_FIELD_CHARS);

const importedMemory = z
  .object({
    id: z.uuid(),
    scope: z.enum(["user", "project", "team"]),
    project: field.nullable(),
    owner: field,
    content: z.string().trim().min(1).max(IMPORT_CONTENT_MAX),
    pathPrefix: field.nullable(),
    tags: z.array(tagSchema).max(10),
    confidence: z.number().min(0).max(1).nullable(),
    status: z.enum(["active", "possibly_stale", "superseded", "retired"]),
    staleReason: z.string().max(MAX_FIELD_CHARS).nullable(),
    supersededBy: z.uuid().nullable(),
    agent: field.nullable(),
    anchors: z
      .array(
        anchorInput.extend({
          symbol: z.string().trim().min(1).max(MAX_FIELD_CHARS).nullable(),
        }),
      )
      .max(20),
    createdAt: time,
    updatedAt: time,
    checkedAt: time.nullable(),
  })
  .refine((m) => (m.scope === "user") === (m.project === null), {
    message: "a user memory has no project, and other scopes have one",
  });

const importBody = z.object({
  principal: field,
  memories: z.array(importedMemory).max(IMPORT_MAX),
});

export interface ImportSummary {
  imported: number;
  alreadyThere: number;
  duplicate: number;
  noAccess: number;
  notYours: number;
  notEmbedded: number;
}

/** A lost `on conflict` race: another import wrote this id first. */
class AlreadyThere extends Error {}
/** Someone else's `path:` project took the key since it was checked. */
class NoAccess extends Error {}

export function transferRoutes(db: Db, providers: Providers) {
  const app = new Hono<AuthEnv>();

  /**
   * One page of the memories the caller can see, every status, ordered by id
   * so a long export neither skips nor repeats rows that change under it.
   */
  app.get("/export", async (c) => {
    const parsed = exportQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json(bad(z.prettifyError(parsed.error)), 400);
    const q = parsed.data;
    const principal = c.get("principal");
    const access = c.get("access");
    const where: SQL[] = [await memoryVisible(db, access, principal)];
    if (q.project) {
      const p = await findProject(db, access, q.project);
      if (!p) return c.json(bad("project not found"), 404);
      where.push(eq(memories.projectId, p.id));
    }
    if (q.after) where.push(gt(memories.id, q.after));
    const rows = await db
      .select({ m: memoryColumns, projectKey: projects.key })
      .from(memories)
      .leftJoin(projects, eq(memories.projectId, projects.id))
      .where(and(...where))
      .orderBy(memories.id)
      .limit(q.limit + 1);
    const page = rows.slice(0, q.limit);
    const ids = page.map((r) => r.m.id);
    // Only the caller's own concepts: another person's grouping is theirs (memories/I2).
    const named = ids.length
      ? await db
          .select({ memoryId: conceptMemories.memoryId, name: concepts.name })
          .from(conceptMemories)
          .innerJoin(concepts, eq(concepts.id, conceptMemories.conceptId))
          .where(
            and(
              inArray(conceptMemories.memoryId, ids),
              eq(concepts.owner, principal),
              conceptMembersVisible,
              await projectIdCond(db, access, concepts.projectId),
            ),
          )
          .orderBy(concepts.name)
      : [];
    const conceptsOf = new Map<string, string[]>();
    for (const n of named)
      conceptsOf.set(n.memoryId, [
        ...(conceptsOf.get(n.memoryId) ?? []),
        n.name,
      ]);
    const items = await withAnchors(
      db,
      page.map(({ m, projectKey }) => ({
        id: m.id,
        scope: m.scope,
        project: projectKey,
        owner: m.owner,
        author: m.author,
        agent: m.agent,
        content: m.content,
        pathPrefix: m.pathPrefix,
        tags: m.tags,
        confidence: m.confidence,
        status: m.status,
        staleReason: m.staleReason,
        supersededBy: m.supersededBy,
        concepts: conceptsOf.get(m.id) ?? [],
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        checkedAt: m.checkedAt,
      })),
    );
    return c.json({
      items: items.map(({ anchors: a, ...m }) => ({
        ...m,
        anchors: a.map(({ path, symbol, commitSha }) => ({
          path,
          symbol,
          commitSha,
        })),
      })),
      next: rows.length > q.limit ? (ids.at(-1) ?? null) : null,
    });
  });

  /**
   * Writes a batch of an export as the caller's memories. Each memory commits on
   * its own, so a dropped connection keeps what landed and a rerun adds the rest.
   * No model call but one batched embedding of what landed.
   */
  app.post("/import", async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const head = z
      .object({ format: z.unknown(), version: z.unknown() })
      .safeParse(raw);
    if (!head.success || head.data.format !== EXPORT_FORMAT)
      return c.json(bad("not an Impression memory export"), 400);
    if (head.data.version !== EXPORT_VERSION)
      return c.json(
        bad(
          `export format version ${String(head.data.version)} is not one this server reads (it reads ${EXPORT_VERSION})`,
        ),
        400,
      );
    const parsed = importBody.safeParse(raw);
    if (!parsed.success) return c.json(bad(z.prettifyError(parsed.error)), 400);
    const { principal: exporter, memories: batch } = parsed.data;
    // Before anything is written, so none of the batch lands.
    if (touchesTeam(c, ...batch.map((m) => m.scope)))
      return c.json(TEAM_REFUSED, 403);
    const me = c.get("principal");
    const access = c.get("access");

    const sum: ImportSummary = {
      imported: 0,
      alreadyThere: 0,
      duplicate: 0,
      noAccess: 0,
      notYours: 0,
      notEmbedded: 0,
    };
    const existing = new Set(
      batch.length
        ? (
            await db
              .select({ id: memories.id })
              .from(memories)
              .where(
                inArray(
                  memories.id,
                  batch.map((m) => m.id),
                ),
              )
          ).map((r) => r.id)
        : [],
    );
    const landed: { id: string; content: string }[] = [];
    const projectOf = new Map<string, { id: string | null } | null>();
    for (const m of batch) {
      if (existing.has(m.id)) {
        sum.alreadyThere++;
        continue;
      }
      if (m.project && !projectOf.has(m.project))
        projectOf.set(m.project, await projectFor(db, access, m.project));
      const project = m.project
        ? (projectOf.get(m.project) ?? null)
        : { id: null };
      if (!project) {
        sum.noAccess++;
        continue;
      }
      // Each teammate imports their own, so authorship stays true.
      if (m.owner !== exporter) {
        sum.notYours++;
        continue;
      }
      const content = scrub(m.content).text;
      try {
        const id = await db.transaction(async (tx) => {
          // A new project commits with its first memory, as `storeMemory` does.
          const projectId =
            project.id ??
            (m.project ? await ensureProject(tx, m.project, access) : null);
          if (m.project && !projectId) throw new NoAccess();
          if (projectId) projectOf.set(m.project as string, { id: projectId });
          const [twin] = await tx
            .select({ id: memories.id })
            .from(memories)
            .where(
              and(
                eq(memories.owner, me),
                eq(memories.scope, m.scope),
                projectId
                  ? eq(memories.projectId, projectId)
                  : sql`${memories.projectId} IS NULL`,
                inArray(memories.status, ["active", "possibly_stale"]),
                eq(memories.content, content),
              ),
            )
            // A concurrent import of this same memory is already there, not a duplicate.
            .orderBy(sql`${memories.id} = ${m.id} desc`)
            .limit(1);
          if (twin?.id === m.id) throw new AlreadyThere();
          if (twin) return null;
          // History lands as it was. It links only to a successor that is here,
          // is the importer's, and is where a newer version of this memory could
          // be: another of their own memories in no project, or one in the same
          // project, shared or not. Otherwise there is no link.
          const successor = m.supersededBy
            ? ((
                await tx
                  .select({ id: memories.id })
                  .from(memories)
                  .where(
                    and(
                      eq(memories.id, m.supersededBy),
                      eq(memories.owner, me),
                      projectId
                        ? and(
                            eq(memories.projectId, projectId),
                            inArray(memories.scope, ["project", "team"]),
                          )
                        : and(
                            isNull(memories.projectId),
                            eq(memories.scope, "user"),
                          ),
                    ),
                  )
              )[0]?.id ?? null)
            : null;
          const [row] = await tx
            .insert(memories)
            .values({
              id: m.id,
              scope: m.scope,
              projectId,
              owner: me,
              author: me,
              agent: m.agent,
              content,
              pathPrefix: m.pathPrefix,
              tags: [...new Set(m.tags)],
              confidence: m.confidence,
              status: m.status,
              staleReason: m.staleReason && scrub(m.staleReason).text,
              supersededBy: successor,
              createdAt: m.createdAt,
              updatedAt: m.updatedAt,
              checkedAt: m.checkedAt,
            })
            .onConflictDoNothing({ target: memories.id })
            .returning({ id: memories.id });
          if (!row) throw new AlreadyThere();
          if (m.anchors.length > 0)
            await tx
              .insert(anchors)
              .values(m.anchors.map((a) => ({ ...a, memoryId: row.id })));
          return row.id;
        });
        if (id) {
          sum.imported++;
          landed.push({ id, content });
        } else sum.duplicate++;
      } catch (err) {
        if (err instanceof AlreadyThere) sum.alreadyThere++;
        else if (err instanceof NoAccess) {
          if (m.project) projectOf.set(m.project, null);
          sum.noAccess++;
        } else throw err;
      }
    }

    // One embedding call for what landed. A failure leaves the vectors null:
    // the memories are saved, full-text search finds them, and a re-embed fills them in.
    if (landed.length > 0) {
      try {
        const vectors = await providers.embeddings.embed(
          landed.map((l) => l.content),
        );
        for (const [i, l] of landed.entries()) {
          const v = vectors[i];
          if (!v) {
            sum.notEmbedded++;
            continue;
          }
          await db
            .update(memories)
            .set({
              embedding: v,
              embeddingModel: providers.embeddings.model,
              embeddingDim: providers.embeddings.dimensions,
            })
            .where(and(eq(memories.id, l.id), eq(memories.content, l.content)));
        }
      } catch (err) {
        console.error(
          `embedding failed for ${landed.length} imported memories:`,
          err instanceof Error ? err.message : err,
        );
        sum.notEmbedded = landed.length;
      }
    }
    return c.json(sum);
  });

  return app;
}
