import { type SQL, sql } from "drizzle-orm";
import type { Queryer } from "./db/client.js";
import { memoryEvents } from "./db/schema.js";

export type EventKind = (typeof memoryEvents.$inferInsert)["kind"];
export type EventActor = "extraction" | "check" | "person" | "pass";

/**
 * The one-time scope pass (run on 2026-11-28, then removed) has no value in the
 * actor column. Its events are stored as extraction's with this in `detail.by`,
 * and Activity reads them back as "pass", so they stay visible and undoable.
 */
export const PASS_BY = "scope-pass";

/** Who made a change, as createMemory and the routes pass it to `logEvent`. */
export interface EventSource {
  actor: EventActor;
  principal: string;
  sessionId?: string | null;
  reason?: string;
}

/**
 * The advisory lock that keeps a memory's text from leaving after a hard
 * delete, keyed `hashtextextended(name, 0)`. A webhook sender holds it shared,
 * from before it reads the memory until its POST ends; the hard delete takes it
 * exclusive, in its transaction, before it deletes. So a delete waits for POSTs
 * already under way, and any POST that starts after it commits reads the
 * memory gone.
 */
export const memoryLockName = (memoryId: string) =>
  `webhook-memory:${memoryId}`;
export const memoryLockKey = (memoryId: string) =>
  sql`hashtextextended(${memoryLockName(memoryId)}, 0)`;

/** The changes a webhook can pick. */
export const WEBHOOK_EVENTS = [
  "saved",
  "updated",
  "retired",
  "superseded",
  "deleted",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/**
 * The webhook event a change sends, or null when it sends nothing (spec AC4).
 * An undo maps by the kind it reverses, which `detail.kind` holds.
 */
export function webhookEventOf(
  kind: EventKind,
  detail: Record<string, unknown>,
): Exclude<WebhookEvent, "deleted"> | null {
  switch (kind) {
    case "extracted":
    case "added":
      return "saved";
    case "merged":
    case "edited":
      return "updated";
    case "superseded":
    case "rewritten":
      return "superseded";
    case "retired":
      return "retired";
    case "undone":
      switch (detail.kind) {
        case "extracted":
        case "added":
        case "superseded":
          return "retired";
        case "retired":
        case "rewritten":
        case "merged":
        case "edited":
          return "updated";
        default:
          return null;
      }
    default:
      // kept, flagged, cleared, objected
      return null;
  }
}

/**
 * Queues a delivery of one change for each webhook that hears about it: enabled,
 * picked the event, owned by the memory's owner, and for the memory's project or
 * for none (a webhook with a project never gets practices). Runs on the change's
 * transaction, so the deliveries commit with it or not at all. It reads only
 * `webhooks` and `memory`, so webhook data can't fail the change. It locks the
 * webhooks it picks FOR KEY SHARE, as the foreign key check would: a webhook
 * deleted meanwhile is skipped, or waits for the change, never fails it. The
 * lock doesn't block recording a result, which takes FOR NO KEY UPDATE.
 */
export async function queueDeliveries(
  db: Queryer,
  event: WebhookEvent,
  memory: { owner: string; projectId: string | null; tags: string[] },
  ref: { eventId: string } | { memoryId: string },
) {
  await db.execute(sql`
    INSERT INTO webhook_deliveries (webhook_id, event_id, memory_id, type)
    SELECT w.id, ${"eventId" in ref ? ref.eventId : null}::uuid,
      ${"memoryId" in ref ? ref.memoryId : null}::uuid, ${`memory.${event}`}
    FROM webhooks w
    WHERE ${matching(event, sql`${memory.owner}`, sql`${memory.projectId}::uuid`, sql`${memory.tags.includes("practice")}::boolean`)}
    FOR KEY SHARE OF w`);
}

function matching(
  event: WebhookEvent,
  owner: SQL,
  projectId: SQL,
  isPractice: SQL,
): SQL {
  return sql`w.owner = ${owner} AND w.state = 'active'
      AND ${event} = ANY(w.events)
      AND ${webhookTakes(sql`w.project_id`, projectId, isPractice)}`;
}

/**
 * Whether a webhook for project `hookProject`, or for all when null, may get a
 * memory: a webhook with a project takes only that project's, never practices.
 * Asked when a change is queued and again when it is sent, since the memory may
 * have moved in between.
 */
export function webhookTakes(
  hookProject: SQL,
  projectId: SQL,
  isPractice: SQL,
): SQL {
  return sql`(${hookProject} IS NULL OR (${hookProject} = ${projectId} AND NOT ${isPractice}))`;
}

/**
 * Where a memory was before a change, for the event's `detail`: with
 * `mayHavePrevious`, it decides which webhooks may get the text from then.
 */
export const placeBefore = (m: {
  projectId: string | null;
  tags: string[];
}) => ({
  placeBefore: {
    projectId: m.projectId,
    practice: m.tags.includes("practice"),
  },
});

/**
 * Whether a webhook for project `hookProject`, or for all when null, could have
 * had the text before a change, by the rule of `webhookTakes`. An event that
 * doesn't say where the memory was counts as no for a webhook with a project.
 */
export function mayHavePrevious(
  hookProject: string | null,
  detail: Record<string, unknown>,
): boolean {
  if (hookProject === null) return true;
  const was = detail.placeBefore as
    | ReturnType<typeof placeBefore>["placeBefore"]
    | undefined;
  return was?.projectId === hookProject && was.practice === false;
}

/**
 * Records one change to a memory, and queues its webhook deliveries. Call it on
 * the same transaction as the change, so a change never exists without its entry
 * and its deliveries.
 */
export async function logEvent(
  db: Queryer,
  memoryId: string,
  kind: EventKind,
  source: EventSource,
  detail: Record<string, unknown> = {},
): Promise<string> {
  const [row] = await db
    .insert(memoryEvents)
    .values({
      memoryId,
      kind,
      actor: source.actor === "pass" ? "extraction" : source.actor,
      principal: source.principal,
      sessionId: source.sessionId ?? null,
      reason: source.reason ?? "",
      detail: source.actor === "pass" ? { ...detail, by: PASS_BY } : detail,
    })
    .returning({ id: memoryEvents.id });
  const id = (row as { id: string }).id;
  const event = webhookEventOf(kind, detail);
  // One indexed lookup on webhooks, which finds nothing for a person with none.
  if (event)
    await db.execute(sql`
      INSERT INTO webhook_deliveries (webhook_id, event_id, type)
      SELECT w.id, ${id}::uuid, ${`memory.${event}`}
      FROM memories m JOIN webhooks w ON ${matching(event, sql`m.owner`, sql`m.project_id`, sql`('practice' = ANY(m.tags))`)}
      WHERE m.id = ${memoryId}
      FOR KEY SHARE OF w`);
  return id;
}
