import { createHash } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { z } from "zod";
import { memoryVisible } from "./access.js";
import type { AuthEnv } from "./auth.js";
import type { Db } from "./db/client.js";

/** Most houses one map holds. Above it the browser takes too long over each frame. */
export const MAX_HOUSES = 2000;
/** Footprints of single sessions are kept this many days, and calls by day for a year. */
const TRACK_DAYS = 8;
const CALL_DAYS = 365;
/** Most sessions with footprints. The newest win. */
const MAX_VISITS = 400;
/** Characters of a memory the map carries: enough for a sign or a row. */
const TITLE_CHARS = 84;
/** Part of the ETag. Raise it when the shape of the map changes, so browsers drop their copy. */
const MAP_FORMAT = 1;

/**
 * A memory on the map, through all its rewrites. Times are in seconds. `project`
 * and `concept` are places in those lists. What is left out is false, none or empty.
 */
export interface VillageHouse {
  /** The current wording. */
  id: string;
  /** Its first wording's id, which rewrites never change. Left out when that is `id`. */
  root?: string;
  /** Left out for memories that go with you everywhere. */
  project?: number;
  concept?: number;
  /** The start of its text. */
  title: string;
  kind?: "decision" | "gotcha" | "command" | "setup";
  /** Only you can see it, in one project. */
  fenced?: true;
  mine?: true;
  /** When it was learned, then each time its words changed. */
  built: number[];
  /** When somebody last changed it or said it still holds, if later than `built`. */
  tended?: number;
  doubt?: { by: string | null; at: number };
  retired?: number;
  /** Days since `since` on which your agents were given it, each followed by how many sessions. */
  calls?: number[];
}

/** One of your agents' sessions that was handed memories, and which, in order. Teammates' sessions are theirs. */
export interface VillageVisit {
  key: string;
  project?: number;
  agent: string | null;
  at: number;
  /** House index and minutes after `at`, one after the other. */
  stops: number[];
}

export interface VillageMap {
  you: string;
  /** Memories you can see that are current or retired, on the map or not. */
  total: number;
  /** The midnight `calls` counts from. */
  since: number;
  /** The start of the time `visits` covers. */
  tracksFrom: number;
  /** Your sessions a day, over the last four weeks. */
  usual: number;
  projects: { id: string; key: string; name: string }[];
  concepts: { id: string; project: number; name: string; at: number }[];
  houses: VillageHouse[];
  visits: VillageVisit[];
}

/** The words behind one door, fetched when it opens. Times are in seconds. */
export interface VillageWords {
  owner: string;
  agent: string | null;
  scope: "user" | "project" | "team";
  /** Oldest first. `reason` says why it replaced the one before. */
  versions: { text: string; at: number; reason: string }[];
  anchors: { path: string; symbol: string | null }[];
  doubt: {
    says: string;
    by: string | null;
    agent: string | null;
    at: number;
  } | null;
  /** `undo` is the event to undo, when it was yours to retire. */
  retired: { at: number; reason: string; undo: string | null } | null;
  /** Memories your agents were given in the same sessions, and in how many. */
  together: { id: string; times: number }[];
}

const seconds = (col: string) => sql.raw(`extract(epoch from ${col})::int8`);
/** A session as one visit. Serves without a session key are a visit each. */
const VISIT = sql.raw("coalesce(s.session_key, s.id::text)");
/** Words changed in place: the event keeps what they were. */
const REWORDED = sql.raw(
  "e.kind IN ('edited', 'merged') AND e.detail->>'before' IS NOT NULL AND e.undone_by IS NULL",
);

/**
 * Reads for the village. It changes nothing, and shows only what `memoryVisible`
 * lets the Memories tab show.
 */
export function villageRoutes(
  db: Db,
  { maxHouses = MAX_HOUSES }: { maxHouses?: number } = {},
) {
  const app = new Hono<AuthEnv>();
  app.use(compress());

  /** Everything the map draws, or a 304 when nothing on it has changed. */
  app.get("/", async (c) => {
    const me = c.get("principal");
    const access = c.get("access");
    const visible = await memoryVisible(db, access, me, "m");
    // A sum, unlike a latest time, also moves when a slow transaction commits an older change.
    const [stamp] = await db.execute<{ total: number; state: string }>(sql`
      SELECT count(*) FILTER (WHERE m.status <> 'superseded')::int AS total,
        concat_ws('/', count(*), sum((extract(epoch from m.updated_at) * 1000000)::int8),
          (SELECT max(created_at) FROM memory_serves WHERE principal = ${me}),
          (SELECT concat(count(*), '-', max(updated_at)) FROM concepts WHERE owner = ${me})) AS state
      FROM memories m WHERE ${visible}`);
    const etag = `W/"${createHash("sha256")
      .update(
        JSON.stringify([
          MAP_FORMAT,
          maxHouses,
          me,
          await access.projectIds(db),
          stamp,
        ]),
      )
      .digest("base64url")
      .slice(0, 27)}"`;
    // The browser may keep the map, but asks each time whether it still holds.
    c.header("Cache-Control", "private, no-cache");
    c.header("Vary", "Authorization");
    c.header("ETag", etag);
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    return c.json(await readMap(db, me, visible, stamp?.total ?? 0, maxHouses));
  });

  app.get("/houses/:id", async (c) => {
    const id = c.req.param("id");
    const words = z.uuid().safeParse(id).success
      ? await readWords(
          db,
          c.get("principal"),
          await memoryVisible(db, c.get("access"), c.get("principal"), "m"),
          id,
        )
      : null;
    c.header("Cache-Control", "no-store");
    return words ? c.json(words) : c.json({ error: "not found" }, 404);
  });

  app.get("/lanes/:id", async (c) => {
    const id = c.req.param("id");
    const ids = await c.get("access").projectIds(db);
    const [lane] = z.uuid().safeParse(id).success
      ? await db.execute<{ summary: string; project: string }>(
          sql`SELECT summary, project_id AS project FROM concepts WHERE id = ${id} AND owner = ${c.get("principal")}`,
        )
      : [];
    c.header("Cache-Control", "no-store");
    return lane && (ids === null || ids.includes(lane.project))
      ? c.json({ summary: lane.summary })
      : c.json({ error: "not found" }, 404);
  });
  return app;
}

interface WordingRow extends Record<string, unknown> {
  id: string;
  superseded_by: string | null;
  concept: string | null;
  born: string;
  edits: string[] | null;
}
interface HouseRow extends WordingRow {
  project: string | null;
  title: string;
  kind: VillageHouse["kind"] | null;
  scope: string;
  mine: boolean;
  tended: string;
  doubted: boolean;
  doubt_by: string | null;
  doubt_at: string | null;
  retired_at: string | null;
}

async function readMap(
  db: Db,
  me: string,
  visible: SQL,
  total: number,
  maxHouses: number,
): Promise<VillageMap> {
  const today = Math.floor(Date.now() / 86_400_000) * 86_400;
  const since = today - CALL_DAYS * 86_400;
  const tracksFrom = today - TRACK_DAYS * 86_400;
  const wording = sql`m.id, m.superseded_by, ${seconds("m.created_at")} AS born,
    (SELECT c.id FROM concept_memories cm JOIN concepts c ON c.id = cm.concept_id
     WHERE cm.memory_id = m.id AND c.owner = ${me} ORDER BY c.created_at LIMIT 1) AS concept,
    (SELECT array_agg(${seconds("e.created_at")} ORDER BY e.created_at) FROM memory_events e
     WHERE e.memory_id = m.id AND ${REWORDED}) AS edits`;
  const last = (kind: string, col: string) =>
    sql.raw(`(SELECT ${col} FROM memory_events e WHERE e.memory_id = m.id AND e.kind = '${kind}'
      AND e.undone_by IS NULL ORDER BY e.created_at DESC LIMIT 1)`);
  const at = "extract(epoch from e.created_at)::int8";
  const [current, replaced] = await Promise.all([
    db.execute<HouseRow>(sql`
        SELECT ${wording}, m.project_id AS project, left(m.content, ${TITLE_CHARS}) AS title,
          (SELECT k FROM unnest(ARRAY['decision', 'gotcha', 'command', 'setup']) WITH ORDINALITY AS x(k, n)
           WHERE k = ANY(m.tags) ORDER BY n LIMIT 1) AS kind,
          m.scope, m.owner = ${me} AS mine, ${seconds("m.updated_at")} AS tended,
          m.status = 'possibly_stale' AS doubted,
          CASE WHEN m.status = 'possibly_stale' THEN ${last("flagged", "e.principal")} END AS doubt_by,
          CASE WHEN m.status = 'possibly_stale' THEN ${last("flagged", at)} END AS doubt_at,
          CASE WHEN m.status = 'retired' THEN coalesce(${last("retired", at)}, ${seconds("m.updated_at")}) END AS retired_at
        FROM memories m WHERE ${visible} AND m.status <> 'superseded'
        ORDER BY m.status = 'possibly_stale' DESC, m.status = 'retired', m.created_at DESC, m.id
        LIMIT ${maxHouses}`),
    db.execute<WordingRow>(sql`
        SELECT ${wording} FROM memories m WHERE ${visible} AND m.status = 'superseded'
        ORDER BY m.created_at DESC, m.id LIMIT ${maxHouses * 2}`),
  ]);
  const shown = `{${[...current, ...replaced].map((m) => m.id).join()}}`;
  const [concepts, called, visited, [recent]] = await Promise.all([
    db.execute<{ id: string; project: string; name: string; at: string }>(sql`
        SELECT id, project_id AS project, name, ${seconds("created_at")} AS at
        FROM concepts WHERE owner = ${me} ORDER BY created_at, id`),
    db.execute<{ memory: string; days: string }>(sql`
        SELECT memory, string_agg(day || ' ' || n, ' ' ORDER BY day) AS days
        FROM (SELECT s.memory_id AS memory, (${seconds("s.created_at")} - ${since}) / 86400 AS day,
            count(DISTINCT ${VISIT}) AS n
          FROM memory_serves s
          WHERE s.principal = ${me} AND s.created_at >= to_timestamp(${since})
            AND s.memory_id = ANY(${shown}::uuid[]) GROUP BY 1, 2) d
        GROUP BY memory`),
    db.execute<{
      key: string;
      project: string | null;
      agent: string | null;
      at: string;
      stops: string;
    }>(sql`
        SELECT key, min(project::text) AS project, min(agent) AS agent, min(at) AS at,
          string_agg(memory || ' ' || at, ' ' ORDER BY at) AS stops
        FROM (SELECT ${VISIT} AS key, s.memory_id AS memory, min(s.project_id::text) AS project,
            min(s.agent) AS agent, min(${seconds("s.created_at")}) AS at
          FROM memory_serves s
          WHERE s.principal = ${me} AND s.created_at >= to_timestamp(${tracksFrom}) GROUP BY 1, 2) d
        GROUP BY key ORDER BY min(at) DESC LIMIT ${MAX_VISITS}`),
    db.execute<{ n: number }>(sql`
        SELECT count(DISTINCT ${VISIT})::int AS n FROM memory_serves s
        WHERE s.principal = ${me} AND s.created_at > now() - interval '28 days'`),
  ]);
  const projectIds = [
    ...new Set(current.flatMap((m) => (m.project ? [m.project] : []))),
  ];
  const projects = projectIds.length
    ? await db.execute<VillageMap["projects"][number]>(
        sql`SELECT id, key, name FROM projects WHERE id IN (${sql.join(
          projectIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}) ORDER BY created_at, id`,
      )
    : [];
  const projectAt = new Map(projects.map((p, i) => [p.id, i]));
  const lanes = concepts.flatMap(({ project, at, ...x }) => {
    const p = projectAt.get(project);
    return p === undefined ? [] : [{ ...x, project: p, at: Number(at) }];
  });
  const laneAt = new Map(lanes.map((l, i) => [l.id, i]));

  const before = new Map<string, WordingRow[]>();
  for (const m of replaced)
    if (m.superseded_by)
      before.set(m.superseded_by, [...(before.get(m.superseded_by) ?? []), m]);
  const calls = new Map(called.map((s) => [s.memory, s.days]));
  const built = current.map((m) => {
    const wordings = history<WordingRow>(m, (id) => before.get(id) ?? []);
    const first = wordings[0] ?? m;
    const days = new Map<number, number>();
    for (const w of wordings) {
      const n = calls.get(w.id)?.split(" ").map(Number) ?? [];
      for (let i = 0; i < n.length; i += 2) {
        const day = n[i] as number;
        days.set(day, (days.get(day) ?? 0) + (n[i + 1] as number));
      }
    }
    const times = wordings
      .flatMap((w) => [w.born, ...(w.edits ?? [])].map(Number))
      .sort((a, b) => a - b);
    const lane = wordings.findLast((w) => laneAt.has(w.concept ?? ""))?.concept;
    const house: VillageHouse = {
      id: m.id,
      ...(first.id !== m.id && { root: first.id }),
      ...(m.project && { project: projectAt.get(m.project) }),
      ...(lane && { concept: laneAt.get(lane) }),
      title: m.title,
      ...(m.kind && { kind: m.kind }),
      ...(m.scope === "project" && { fenced: true }),
      ...(m.mine && { mine: true }),
      built: times,
      ...(Number(m.tended) > (times.at(-1) ?? 0) && {
        tended: Number(m.tended),
      }),
      ...(m.doubted && {
        doubt: { by: m.doubt_by, at: Number(m.doubt_at ?? m.tended) },
      }),
      ...(m.retired_at && { retired: Number(m.retired_at) }),
      ...(days.size > 0 && {
        calls: [...days].sort((a, b) => a[0] - b[0]).flat(),
      }),
    };
    return { house, wordings };
  });
  // By when it was first learned, so a rewrite keeps its place in the row.
  built.sort(
    (a, b) =>
      (a.house.built[0] as number) - (b.house.built[0] as number) ||
      (a.house.id < b.house.id ? -1 : 1),
  );
  const houseAt = new Map(
    built.flatMap(({ wordings }, i) => wordings.map((w) => [w.id, i] as const)),
  );
  const visits = visited.reverse().flatMap((v): VillageVisit[] => {
    const start = Number(v.at);
    const p = projectAt.get(v.project ?? "");
    const stops = new Map<number, number>();
    const s = v.stops.split(" ");
    for (let i = 0; i < s.length; i += 2) {
      const house = houseAt.get(s[i] as string);
      if (house !== undefined && !stops.has(house))
        stops.set(house, Math.round((Number(s[i + 1]) - start) / 60));
    }
    return stops.size === 0
      ? []
      : [
          {
            key: v.key,
            ...(p !== undefined && { project: p }),
            agent: v.agent,
            at: start,
            stops: [...stops].flat(),
          },
        ];
  });
  return {
    you: me,
    total,
    since,
    tracksFrom,
    usual: Math.round(((recent?.n ?? 0) / 28) * 100) / 100,
    projects: [...projects],
    concepts: lanes,
    houses: built.map((b) => b.house),
    visits,
  };
}

/** A memory and every wording it replaced, oldest first. */
function history<T extends { id: string }>(
  of: T,
  before: (id: string) => T[],
): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  const visit = (m: T) => {
    if (seen.has(m.id)) return;
    seen.add(m.id);
    for (const b of before(m.id)) visit(b);
    out.push(m);
  };
  visit(of);
  return out;
}

async function readWords(
  db: Db,
  me: string,
  visible: SQL,
  id: string,
): Promise<VillageWords | null> {
  const cols = sql.raw(
    "m.id, m.superseded_by, m.content, m.scope, m.status, m.stale_reason, m.owner, m.agent, m.created_at, m.updated_at",
  );
  const rows = await db.execute<{
    id: string;
    superseded_by: string | null;
    content: string;
    scope: VillageWords["scope"];
    status: string;
    stale_reason: string | null;
    owner: string;
    agent: string | null;
    born: string;
    tended: string;
  }>(sql`
    WITH RECURSIVE wording AS (
      SELECT ${cols} FROM memories m WHERE m.id = ${id} AND m.status <> 'superseded' AND ${visible}
      UNION
      SELECT ${cols} FROM memories m JOIN wording w ON m.superseded_by = w.id
      WHERE m.status = 'superseded' AND ${visible}
    )
    SELECT id, superseded_by, content, scope, status, stale_reason, owner, agent,
      ${seconds("created_at")} AS born, ${seconds("updated_at")} AS tended
    FROM wording ORDER BY created_at, id`);
  const m = rows.find((r) => r.id === id);
  if (!m) return null;
  const wordings = history(m, (w) => rows.filter((r) => r.superseded_by === w));
  const ids = sql.join(
    wordings.map((w) => sql`${w.id}::uuid`),
    sql`, `,
  );
  const [events, anchors, together] = await Promise.all([
    db.execute<{
      id: string;
      memory: string;
      kind: string;
      reason: string;
      before: string | null;
      principal: string | null;
      agent: string | null;
      at: string;
    }>(sql`
      SELECT e.id, e.memory_id AS memory, e.kind, e.reason, e.principal, e.detail->>'agent' AS agent,
        CASE WHEN ${REWORDED} THEN e.detail->>'before' END AS before, ${seconds("e.created_at")} AS at
      FROM memory_events e
      WHERE e.memory_id IN (${ids}) AND e.undone_by IS NULL
        AND e.kind IN ('rewritten', 'superseded', 'merged', 'edited', 'retired', 'flagged')
      ORDER BY e.created_at`),
    db.execute<{ path: string; symbol: string | null }>(
      sql`SELECT DISTINCT path, symbol FROM anchors WHERE memory_id = ${id} ORDER BY path, symbol`,
    ),
    db.execute<{ id: string; times: number }>(sql`
      WITH called AS (
        SELECT session_key FROM memory_serves
        WHERE memory_id IN (${ids}) AND principal = ${me} AND session_key IS NOT NULL
        GROUP BY 1 ORDER BY max(created_at) DESC LIMIT 200)
      SELECT m.id, count(DISTINCT s.session_key)::int AS times
      FROM called JOIN memory_serves s USING (session_key) JOIN memories m ON m.id = s.memory_id
      WHERE s.principal = ${me} AND m.id NOT IN (${ids})
        AND m.status IN ('active', 'possibly_stale') AND ${visible}
      GROUP BY m.id HAVING count(DISTINCT s.session_key) > 2
      ORDER BY times DESC, m.id LIMIT 30`),
  ]);
  const latest = (memory: string, ...kinds: string[]) =>
    events.findLast((e) => e.memory === memory && kinds.includes(e.kind));
  const flag = latest(id, "flagged");
  const gone = latest(id, "retired");
  return {
    owner: m.owner,
    // Extraction names itself as the agent, which tells a person nothing.
    agent: m.agent === "extraction" ? null : m.agent,
    scope: m.scope,
    versions: wordings.flatMap((w, i) => {
      const edits = events.filter(
        (e) => e.memory === w.id && e.before !== null,
      );
      // A supersede is logged on the new memory, the staleness check's rewrite on the old one.
      const why =
        latest(w.id, "superseded") ??
        latest(wordings[i - 1]?.id ?? "", "rewritten");
      return [...edits.map((e) => e.before as string), w.content].map(
        (text, n) => ({
          text,
          at: Number(edits[n - 1]?.at ?? w.born),
          reason: n === 0 ? (i && why?.reason) || "" : "",
        }),
      );
    }),
    anchors: [...anchors],
    doubt:
      m.status === "possibly_stale"
        ? {
            says: m.stale_reason ?? "",
            by: flag?.principal ?? null,
            agent: flag?.agent ?? null,
            at: Number(flag?.at ?? m.tended),
          }
        : null,
    retired:
      m.status === "retired"
        ? {
            at: Number(gone?.at ?? m.tended),
            reason: gone?.reason ?? "",
            undo: m.owner === me ? (gone?.id ?? null) : null,
          }
        : null,
    together: [...together],
  };
}
