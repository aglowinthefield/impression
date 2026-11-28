import { and, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { type Access, memoryVisible } from "./access.js";
import type { Db } from "./db/client.js";
import { memories } from "./db/schema.js";
import { PASS_BY } from "./events.js";
import { PRACTICE_TAG } from "./extract.js";

/** Lines a notice shows; the rest are counted in `more`. */
export const CHANGES_SHOWN = 3;

/** Stands in for an event id in a cursor taken from the clock, when the person has no events yet. */
const NO_EVENT = "00000000-0000-0000-0000-000000000000";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `changesSince` on search and session start: `<created_at ISO>|<event id>`, or
 * `"now"` from a client with no cursor yet. Anything else is ignored, so a bad
 * cursor costs the notice, never the request.
 */
export const changesSince = z
  .string()
  .max(100)
  .refine((v) => v === "now" || parseCursor(v) !== null)
  .optional()
  .catch(undefined);

function parseCursor(v: string): { at: string; id: string } | null {
  const i = v.lastIndexOf("|");
  if (i < 0) return null;
  const at = v.slice(0, i);
  const id = v.slice(i + 1);
  if (!/^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/.test(at) || Number.isNaN(Date.parse(at)))
    return null;
  return UUID.test(id) ? { at, id } : null;
}

export interface ChangeItem {
  kind: "saved" | "updated" | "retired";
  content: string;
  previous?: string;
  /** The first file the staleness check saw change. */
  file?: string;
  /** How many files it saw change, `file` included. */
  files?: number;
  commit?: string;
}

export interface Changes {
  items: ChangeItem[];
  /** Changes after `items` that the notice only counts. */
  more: number;
  /** The newest change counted, so the client shows none of them again. */
  cursor: string;
}

interface Row extends Record<string, unknown> {
  id: string;
  at: string;
  kind: string;
  detail: Record<string, unknown>;
  content: string;
  total: number | string;
  last_at: string;
  last_id: string;
}

/** Microsecond-precise text, so a cursor never skips or repeats an event. */
const atText = (col: string) =>
  sql.raw(
    `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  );

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/**
 * What Impression's extraction and staleness check changed in the caller's memories
 * since `since`, for the change notices. Only the caller's own changes (an
 * automation event's principal is the memory's owner), never a person's edits or
 * undone changes, nothing from a backfill session, and only memories in the
 * project or the caller's practices that they can still see.
 */
export async function changesFor(
  db: Db,
  access: Access,
  principal: string,
  projectId: string | null,
  since: string,
): Promise<Changes> {
  if (since === "now") {
    const [latest] = await db.execute<{ at: string; id: string }>(sql`
      SELECT ${atText("created_at")} AS at, id FROM memory_events
      WHERE principal = ${principal}
      ORDER BY created_at DESC, id DESC LIMIT 1`);
    if (latest)
      return { items: [], more: 0, cursor: `${latest.at}|${latest.id}` };
    const [clock] = await db.execute<{ at: string }>(
      sql`SELECT ${atText("now()")} AS at`,
    );
    return { items: [], more: 0, cursor: `${clock?.at}|${NO_EVENT}` };
  }
  const after = parseCursor(since);
  if (!after) return { items: [], more: 0, cursor: since };

  const visible = await memoryVisible(db, access, principal, "m");
  const practice = sql`(m.scope = 'user' AND m.owner = ${principal} AND ${PRACTICE_TAG} = ANY(m.tags))`;
  const inScope = projectId
    ? sql`(m.project_id = ${projectId} OR ${practice})`
    : practice;
  const rows = (await db.execute<Row>(sql`
    SELECT e.id, ${atText("e.created_at")} AS at, e.kind, e.detail, m.content,
      count(*) OVER () AS total,
      first_value(${atText("e.created_at")}) OVER newest AS last_at,
      first_value(e.id) OVER newest AS last_id
    FROM memory_events e
    JOIN memories m ON m.id = e.memory_id
    LEFT JOIN sessions s ON s.id = e.session_id
    WHERE e.principal = ${principal}
      AND (e.created_at, e.id) > (${after.at}::timestamptz, ${after.id}::uuid)
      AND ((e.actor = 'extraction' AND e.kind IN ('extracted', 'merged', 'superseded')
            AND coalesce(e.detail->>'by', '') <> ${PASS_BY})
        OR (e.actor = 'check' AND e.kind IN ('rewritten', 'retired')))
      AND e.undone_by IS NULL
      AND s.source IS DISTINCT FROM 'backfill'
      AND ${inScope}
      AND ${visible}
    WINDOW newest AS (ORDER BY e.created_at DESC, e.id DESC)
    ORDER BY e.created_at, e.id
    LIMIT ${CHANGES_SHOWN}`)) as Row[];
  const first = rows[0];
  if (!first) return { items: [], more: 0, cursor: since };

  // Text a superseded memory replaced is shown only when the caller can still see it.
  const replacedIds = rows.flatMap((r) =>
    r.kind === "superseded" ? replacedOf(r).map((x) => x.id) : [],
  );
  const seen = new Set<string>();
  if (replacedIds.length > 0) {
    const ok = await db
      .select({ id: memories.id })
      .from(memories)
      .where(
        and(
          inArray(memories.id, replacedIds),
          await memoryVisible(db, access, principal),
        ),
      );
    for (const r of ok) seen.add(r.id);
  }

  const items = rows.map((r): ChangeItem => {
    const d = r.detail ?? {};
    const files = Array.isArray(d.files)
      ? d.files.filter((f): f is string => typeof f === "string")
      : [];
    const where = {
      ...(files[0] ? { file: files[0], files: files.length } : {}),
      ...(str(d.commitSha) ? { commit: str(d.commitSha) } : {}),
    };
    switch (r.kind) {
      case "extracted":
        return { kind: "saved", content: r.content };
      case "merged":
        return {
          kind: "updated",
          content: str(d.after) ?? r.content,
          ...(str(d.before) ? { previous: str(d.before) } : {}),
        };
      case "superseded": {
        const before = replacedOf(r)
          .filter((x) => seen.has(x.id))
          .map((x) => x.content);
        return {
          kind: "updated",
          content: r.content,
          ...(before.length ? { previous: before.join(" / ") } : {}),
        };
      }
      case "rewritten":
        return {
          kind: "updated",
          content: str(d.after) ?? str(d.content) ?? r.content,
          previous: str(d.before) ?? r.content,
          ...where,
        };
      default:
        return { kind: "retired", content: r.content, ...where };
    }
  });
  return {
    items,
    more: Math.max(0, Number(first.total) - items.length),
    cursor: `${first.last_at}|${first.last_id}`,
  };
}

function replacedOf(r: Row): { id: string; content: string }[] {
  const v = r.detail?.replaced;
  return Array.isArray(v)
    ? v.filter(
        (x): x is { id: string; content: string } =>
          !!x && typeof x.id === "string" && typeof x.content === "string",
      )
    : [];
}

/**
 * The `changes` field for a response, or nothing when the client sent no cursor
 * (the notices are off there) or the query failed. A failure here never fails the
 * search or session start it rides on.
 */
export async function changesField(
  db: Db,
  access: Access,
  principal: string,
  projectId: string | null,
  since: string | undefined,
): Promise<{ changes?: Changes }> {
  if (!since) return {};
  try {
    return {
      changes: await changesFor(db, access, principal, projectId, since),
    };
  } catch (err) {
    console.error(
      "change notices failed:",
      err instanceof Error ? err.message : err,
    );
    return {};
  }
}
