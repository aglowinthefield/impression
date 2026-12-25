import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { memoryVisible } from "./access.js";
import type { AuthEnv } from "./auth.js";
import type { Db } from "./db/client.js";

/** One wording of a memory. `reason` says why it replaced the one before. */
export interface VillageVersion {
  id: string;
  text: string;
  at: number;
  reason: string;
}

/** A memory through all its rewrites. `id` is the wording that is current. */
export interface VillageHouse {
  id: string;
  /** Its first wording's id, which rewrites never change. */
  root: string;
  project: string | null;
  concept: string | null;
  scope: "user" | "project" | "team";
  mine: boolean;
  owner: string;
  agent: string | null;
  tags: string[];
  versions: VillageVersion[];
  anchors: { path: string; symbol: string | null }[];
  /** Somebody doubts it: what they said, who and when. */
  doubt: {
    says: string;
    by: string | null;
    agent: string | null;
    at: number;
  } | null;
  /** `undo` is the event to undo, when it was yours to retire. */
  retired: { at: number; reason: string; undo: string | null } | null;
  /** When somebody last changed it or said it still holds. */
  tended: number;
}

/** One of your agents' sessions that was handed memories, and which, in order. Teammates' sessions are theirs. */
export interface VillageVisit {
  key: string;
  project: string | null;
  agent: string | null;
  at: number;
  /** House index and minutes after `at`. */
  stops: [house: number, after: number][];
}

export interface VillageData {
  now: number;
  you: string;
  projects: { id: string; key: string; name: string; at: number }[];
  concepts: {
    id: string;
    project: string;
    name: string;
    summary: string;
    at: number;
  }[];
  houses: VillageHouse[];
  visits: VillageVisit[];
}

interface MemoryRow extends Record<string, unknown> {
  id: string;
  project_id: string | null;
  scope: VillageHouse["scope"];
  owner: string;
  agent: string | null;
  tags: string[];
  content: string;
  status: string;
  stale_reason: string | null;
  superseded_by: string | null;
  concept: string | null;
  created: number;
  updated: number;
}

const ms = (col: string) =>
  sql.raw(`(extract(epoch from ${col}) * 1000)::float8`);

function byMemory<T extends { memory_id: string }>(rows: T[]) {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const here = out.get(r.memory_id);
    if (here) here.push(r);
    else out.set(r.memory_id, [r]);
  }
  return out;
}

/** Everything the village draws, in one read. It changes nothing. */
export function villageRoutes(db: Db) {
  const app = new Hono<AuthEnv>();
  app.get("/", async (c) => {
    const me = c.get("principal");
    const visible = await memoryVisible(db, c.get("access"), me, "m");
    const [rows, anchorRows, events, concepts, served] = await Promise.all([
      db.execute<MemoryRow>(sql`
        SELECT m.id, m.project_id, m.scope, m.owner, m.agent, m.tags, m.content, m.status,
          m.stale_reason, m.superseded_by, ${ms("m.created_at")} AS created, ${ms("m.updated_at")} AS updated,
          (SELECT c.id FROM concept_memories cm JOIN concepts c ON c.id = cm.concept_id
           WHERE cm.memory_id = m.id AND c.owner = ${me} ORDER BY c.created_at LIMIT 1) AS concept
        FROM memories m WHERE ${visible} ORDER BY m.created_at, m.id`),
      db.execute<{ memory_id: string; path: string; symbol: string | null }>(
        sql`SELECT a.memory_id, a.path, a.symbol FROM anchors a JOIN memories m ON m.id = a.memory_id WHERE ${visible} ORDER BY a.path`,
      ),
      db.execute<{
        id: string;
        memory_id: string;
        kind: string;
        reason: string;
        before: string | null;
        principal: string | null;
        agent: string | null;
        at: number;
      }>(sql`
        SELECT e.id, e.memory_id, e.kind, e.reason, e.principal, e.detail->>'agent' AS agent, e.detail->>'before' AS before, ${ms("e.created_at")} AS at
        FROM memory_events e JOIN memories m ON m.id = e.memory_id
        WHERE ${visible} AND e.kind IN ('rewritten', 'superseded', 'merged', 'edited', 'retired', 'flagged') AND e.undone_by IS NULL
        ORDER BY e.created_at`),
      db.execute<{
        id: string;
        project: string;
        name: string;
        summary: string;
        at: number;
      }>(sql`
        SELECT id, project_id AS project, name, summary, ${ms("created_at")} AS at
        FROM concepts WHERE owner = ${me} ORDER BY created_at, id`),
      db.execute<{
        memory_id: string;
        key: string;
        project: string | null;
        agent: string | null;
        at: number;
      }>(sql`
        SELECT s.memory_id, coalesce(s.session_key, s.id::text) AS key, s.project_id AS project,
          s.agent, ${ms("s.created_at")} AS at
        FROM memory_serves s JOIN memories m ON m.id = s.memory_id
        WHERE ${visible} AND s.principal = ${me} AND s.created_at > now() - interval '1 year'
        ORDER BY s.created_at`),
    ]);

    const byId = new Map(rows.map((r) => [r.id, r]));
    const before = new Map<string, MemoryRow[]>();
    for (const r of rows)
      if (r.superseded_by && byId.has(r.superseded_by))
        before.set(r.superseded_by, [
          ...(before.get(r.superseded_by) ?? []),
          r,
        ]);
    const eventsOf = byMemory(events);
    const anchorsOf = byMemory(anchorRows);
    const lastEvent = (id: string, ...kinds: string[]) =>
      eventsOf.get(id)?.findLast((e) => kinds.includes(e.kind));
    const houseOf = new Map<string, number>();
    const houses: VillageHouse[] = [];
    for (const r of rows) {
      // Replaced: part of its successor's house, or gone if you can't see the successor.
      if (r.status === "superseded" || byId.has(r.superseded_by ?? ""))
        continue;
      // Walk back through what it replaced, oldest first.
      const chain: MemoryRow[] = [];
      const seen = new Set<string>();
      const visit = (m: MemoryRow) => {
        if (seen.has(m.id)) return;
        seen.add(m.id);
        for (const b of before.get(m.id) ?? []) visit(b);
        chain.push(m);
      };
      visit(r);
      for (const m of chain) houseOf.set(m.id, houses.length);
      const flag = lastEvent(r.id, "flagged");
      const gone = lastEvent(r.id, "retired");
      houses.push({
        id: r.id,
        root: (chain[0] as MemoryRow).id,
        project: r.project_id,
        concept: chain.findLast((m) => m.concept)?.concept ?? null,
        scope: r.scope,
        mine: r.owner === me,
        owner: r.owner,
        agent: r.agent,
        tags: r.tags,
        versions: chain.flatMap((m, i) => {
          // A person's rewrite changes the memory in place and keeps the old words in its event.
          const edits = (eventsOf.get(m.id) ?? []).filter(
            (e) => e.kind === "edited" && e.before !== null,
          );
          const texts = [...edits.map((e) => e.before as string), m.content];
          return texts.map((text, n) => ({
            id: m.id,
            text,
            at: edits[n - 1]?.at ?? m.created,
            reason:
              i && n === 0
                ? (lastEvent(m.id, "rewritten", "superseded", "merged")
                    ?.reason ?? "")
                : "",
          }));
        }),
        anchors: (anchorsOf.get(r.id) ?? []).map((a) => ({
          path: a.path,
          symbol: a.symbol,
        })),
        doubt:
          r.status === "possibly_stale"
            ? {
                says: r.stale_reason ?? "",
                by: flag?.principal ?? null,
                agent: flag?.agent ?? null,
                at: flag?.at ?? r.updated,
              }
            : null,
        retired:
          r.status === "retired"
            ? {
                at: gone?.at ?? r.updated,
                reason: gone?.reason ?? "",
                undo: r.owner === me ? (gone?.id ?? null) : null,
              }
            : null,
        tended: r.updated,
      });
    }

    const visits = new Map<string, VillageVisit>();
    for (const s of served) {
      const house = houseOf.get(s.memory_id);
      if (house === undefined) continue;
      const { key } = s;
      const v = visits.get(key) ?? {
        key,
        project: s.project,
        agent: s.agent,
        at: Math.round(s.at),
        stops: [],
      };
      visits.set(key, v);
      if (!v.stops.some(([h]) => h === house))
        v.stops.push([house, Math.round((s.at - v.at) / 60_000)]);
    }
    const ids = new Set(houses.map((h) => h.project));
    const projects = await db.execute<VillageData["projects"][number]>(
      sql`SELECT id, key, name, ${ms("created_at")} AS at FROM projects ORDER BY created_at, id`,
    );
    return c.json({
      now: Date.now(),
      you: me,
      projects: projects.filter((p) => ids.has(p.id)),
      concepts: concepts.filter((x) => ids.has(x.project)),
      houses,
      visits: [...visits.values()],
    } satisfies VillageData);
  });
  return app;
}
