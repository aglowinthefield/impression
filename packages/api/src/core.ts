import { canonicalProjectKey } from "@impression/shared";
import { and, eq, isNull, or, type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { canReach, findProject, memoryVisible } from "./access.js";
import type { AuthEnv } from "./auth.js";
import { type ChangesProject, changesField, changesSince } from "./changes.js";
import type { Db } from "./db/client.js";
import { memories, sessions } from "./db/schema.js";
import { PRACTICE_TAG } from "./extract.js";
import { spoken } from "./objection.js";
import { logServes } from "./serves.js";

const query = z.object({
  project: z.string().min(1).transform(canonicalProjectKey).optional(),
  /** A dashboard preview must not count as a delivery to an agent. */
  source: z.literal("web").optional().catch(undefined),
  /** Working path relative to the repo root. */
  path: z.string().min(1).optional(),
  /** Rough token budget for the whole set. */
  budget: z.coerce.number().int().min(50).max(20_000).default(800),
  /** The agent's own session id, recorded with what is served. Ignored when malformed. */
  session: z.string().min(1).max(200).optional().catch(undefined),
  agent: z.string().min(1).max(100).optional().catch(undefined),
  /** The client's change-notice cursor, or "now". Left out when the person turned the notices off. */
  changesSince,
});

/** Rough token count: about four characters each. */
export const estimateTokens = (s: string) => Math.ceil(s.length / 4);

export interface CoreItem {
  id: string;
  content: string;
  tags: string[];
}

/** Share of the budget practices may take while other memories still want room. */
export const PRACTICE_SHARE = 0.25;

/** How many memories that object are looked at for that share, best first. */
const MAX_OBJECTING = 20;
/** Share of the budget memories that object to the code may take before the rest. */
export const OBJECTION_SHARE = 0.4;

/**
 * Picks the core set from the memories matching `where`, until the budget runs out.
 * Memories that aren't practices fill all but PRACTICE_SHARE of the budget first,
 * practices then get their share plus whatever that left unused, and other
 * memories take any room practices didn't need. Within each group: confidence
 * (unrated counts as middling), then newest. Memories that object to the code go
 * first, up to OBJECTION_SHARE; past that they wait in their usual place.
 */
export async function coreSet(
  db: Db,
  where: SQL[],
  budget: number,
  previewFor?: string,
): Promise<{ items: CoreItem[]; tokens: number }> {
  const best = sql`coalesce(${memories.confidence}, 0.5) desc, ${memories.createdAt} desc, ${memories.id} desc`;
  // Each group gets its own row limit, so many practices can't push every other memory past it.
  const ranked = (group: SQL) =>
    db
      .select({
        id: memories.id,
        content: memories.content,
        tags: memories.tags,
        status: memories.status,
        objection: memories.objection,
        place: sql<number>`(row_number() over (order by ${best}))::int`,
        // Only the dashboard needs scope. Never send owner names to agents.
        ...(previewFor
          ? {
              scope: memories.scope,
              editable: sql<boolean>`${memories.owner} = ${previewFor}`,
            }
          : {}),
      })
      .from(memories)
      .where(and(...where, group))
      // A few that object, then those that don't, then the rest, so neither kind crowds out the other.
      .orderBy(
        sql`case when ${memories.objection} is null then 1
          when row_number() over (partition by ${memories.objection} is null order by ${best}) <= ${MAX_OBJECTING} then 0
          else 2 end`,
        sql`${best}`,
      )
      .limit(200 + MAX_OBJECTING);
  const isPracticeSql = sql`${PRACTICE_TAG} = ANY(${memories.tags})`;
  const [practiceRows, otherRows] = await Promise.all([
    ranked(isPracticeSql),
    ranked(sql`NOT (${isPracticeSql})`),
  ]);
  const rows = [...otherRows, ...practiceRows];
  const isPractice = (m: (typeof rows)[number]) =>
    m.tags.includes(PRACTICE_TAG);
  const chosen = new Set<(typeof rows)[number]>();
  let used = 0;
  const fill = (group: typeof rows, limit: number) => {
    for (const m of group) {
      if (chosen.has(m)) continue;
      const cost = estimateTokens(spoken(m)) + 2;
      if (used + cost > limit) continue;
      used += cost;
      chosen.add(m);
    }
  };
  fill(
    rows.filter((m) => m.objection),
    Math.floor(budget * OBJECTION_SHARE),
  );
  const first = new Set(chosen);
  const usual = [...rows].sort((a, b) => a.place - b.place);
  const others = usual.filter((m) => !isPractice(m));
  fill(others, budget - Math.floor(budget * PRACTICE_SHARE));
  fill(usual.filter(isPractice), budget);
  fill(others, budget);
  const rest = [...others, ...usual.filter(isPractice)];
  const items = [
    ...first,
    ...rest.filter((m) => chosen.has(m) && !first.has(m)),
  ].map((m) => ({
    id: m.id,
    // The dashboard edits the memory's own words, so it gets them without the warning.
    content: previewFor ? m.content : spoken(m),
    tags: m.tags,
    ...(previewFor
      ? {
          scope: m.scope,
          editable: m.editable,
          objecting: spoken(m) !== m.content,
        }
      : {}),
  }));
  return { items, tokens: used };
}

/**
 * Whether a practice fits the project key: it was learned in a session there,
 * whether or not that project holds memories. Only the memory owner's own
 * sessions count, so citing someone else's session reveals nothing of it.
 * Memories that aren't practices always pass.
 */
export function practiceFits(projectKey: string | null): SQL {
  if (!projectKey) return sql`NOT (${PRACTICE_TAG} = ANY(${memories.tags}))`;
  return sql`(NOT (${PRACTICE_TAG} = ANY(${memories.tags}))
    OR EXISTS (SELECT 1 FROM ${sessions} s WHERE s.id = ${memories.sessionId} AND s.owner = ${memories.owner} AND s.project_key = ${projectKey}))`;
}

/**
 * The small set worth showing at session start: see `coreSet` for the order and
 * the practices' share. Only practices that fit the project are offered.
 * Flagged-stale and superseded memories are left out. Stops at the budget.
 */
export function coreRoutes(db: Db) {
  const app = new Hono<AuthEnv>();

  app.get("/", async (c) => {
    const parsed = query.safeParse(c.req.query());
    if (!parsed.success)
      return c.json({ error: z.prettifyError(parsed.error) }, 400);
    const q = parsed.data;
    const principal = c.get("principal");

    const where: SQL[] = [
      eq(memories.status, "active"),
      await memoryVisible(db, c.get("access"), principal),
    ];
    let changesProject: ChangesProject | null = null;
    if (q.project) {
      const p = await findProject(db, c.get("access"), q.project);
      // A repo whose sessions left only practices has no project, but its practices' changes show.
      if (p || canReach(c.get("access"), q.project))
        changesProject = { id: p?.id ?? null, key: q.project };
      // User memories without a project still apply everywhere.
      where.push(
        p
          ? (or(
              eq(memories.projectId, p.id),
              isNull(memories.projectId),
            ) as SQL)
          : isNull(memories.projectId),
      );
    }
    where.push(practiceFits(changesProject?.key ?? null));
    if (!q.path) where.push(isNull(memories.pathPrefix));
    else {
      const path = q.path.replace(/^\/+|\/+$/g, "");
      where.push(
        sql`(${memories.pathPrefix} IS NULL OR ${path} = ${memories.pathPrefix} OR starts_with(${path}, ${memories.pathPrefix} || '/'))`,
      );
    }

    const [{ items, tokens: used }, changes] = await Promise.all([
      coreSet(db, where, q.budget, q.source === "web" ? principal : undefined),
      changesField(
        db,
        c.get("access"),
        principal,
        changesProject,
        q.changesSince,
      ),
    ]);
    if (q.source !== "web")
      await logServes(
        db,
        items.map((i) => i.id),
        {
          source: "core",
          principal,
          access: c.get("access"),
          projectId: changesProject?.id ?? null,
          sessionKey: q.session,
          agent: q.agent,
        },
      );
    return c.json({
      items,
      tokens: used,
      budget: q.budget,
      // Lets session start tell the person when this repo's sessions can't be saved.
      ...(q.project ? { reachable: canReach(c.get("access"), q.project) } : {}),
      ...changes,
    });
  });

  return app;
}
