import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { apiTokens, dreamRuns, memories } from "./db/schema.js";
import { type DreamResult, dream, isGrouped } from "./dream.js";
import type { LlmProvider, ModelUsage } from "./providers/index.js";
import { startSweeps } from "./sweep-timer.js";
import { costMicros, withUsageContext } from "./usage.js";

export type DreamTrigger = "manual" | "daily";

/** Fewer memories than this aren't worth grouping. */
export const MIN_DREAM_MEMORIES = 8;
/**
 * At least this long between two looks for due runs. The last look can come
 * this long after the last request, and keeps the database awake.
 */
export const SWEEP_MS = 60_000;

/**
 * Runs one dream and records it in `dream_runs`, with what it changed and what
 * it cost. A failed run is recorded with its error and rethrown.
 */
export async function runDream(
  db: Db,
  llm: LlmProvider,
  projectId: string,
  owner: string,
  trigger: DreamTrigger,
  userId?: string | null,
): Promise<DreamResult> {
  const [run] = await db
    .insert(dreamRuns)
    .values({ projectId, owner, trigger, model: llm.model })
    .returning({ id: dreamRuns.id });
  if (!run) throw new Error("dream run insert returned nothing");
  const tally: ModelUsage[] = [];
  const cost = () => {
    const each = tally.map(costMicros);
    return each.some((c) => c === null)
      ? null
      : each.reduce<number>((n, c) => n + (c ?? 0), 0);
  };
  try {
    const result = await withUsageContext(
      {
        userId: userId === undefined ? await userOf(db, owner) : userId,
        principal: owner,
        operation: "dream",
        tally,
      },
      () => dream(db, llm, projectId, owner),
    );
    await db
      .update(dreamRuns)
      .set({ ...result, finishedAt: sql`now()`, costMicros: cost() })
      .where(eq(dreamRuns.id, run.id));
    return result;
  } catch (err) {
    await db
      .update(dreamRuns)
      .set({
        finishedAt: sql`now()`,
        costMicros: cost(),
        error: (err as Error).message.slice(0, 500),
      })
      .where(eq(dreamRuns.id, run.id));
    throw err;
  }
}

/** The GitHub user behind a principal, for usage attribution. */
export async function userOf(db: Db, owner: string): Promise<string | null> {
  const [row] = await db
    .select({ userId: apiTokens.userId })
    .from(apiTokens)
    .where(and(eq(apiTokens.name, owner), isNotNull(apiTokens.userId)))
    .limit(1);
  return row?.userId ?? null;
}

/**
 * People and projects whose concepts are due: something changed since their last
 * successful run, and no run started in the past day. Manual and failed runs
 * hold off the next one too: both are paid for. Retiring a memory is a change,
 * and so is a different count, since imported memories keep their old dates.
 *
 * After a success, twice the memories it grouped don't wait for the day, so a
 * first run early in an import isn't what someone sees until tomorrow. Each such
 * run at least doubles the count, so there are only ever a few. An agent's project never dreams: concepts per end
 * user would cost a model call per person.
 */
export async function dueDreams(
  db: Db,
): Promise<{ projectId: string; owner: string }[]> {
  const rows = await db.execute<{ project_id: string; owner: string }>(sql`
    with people as (
      select distinct m.project_id, m.owner from memories m
      join projects pr on pr.id = m.project_id
      where m.scope in ('project', 'team')
        and not starts_with(pr.key, 'agent:')
    ),
    runs as (
      select project_id, owner,
        max(started_at) as last_any,
        max(started_at) filter (where error is null and finished_at is not null) as last_ok,
        (array_agg(memories order by started_at desc)
          filter (where error is null and finished_at is not null))[1] as grouped
      from dream_runs group by project_id, owner
    )
    select p.project_id, p.owner
    from people p
    left join runs r on r.project_id = p.project_id and r.owner = p.owner
    cross join lateral (select count(*) as n from ${memories}
      where ${isGrouped(sql`p.project_id`, sql`p.owner`)}) now_has
    where now_has.n >= ${MIN_DREAM_MEMORIES}
      and (r.last_any is null
        or (r.last_any = r.last_ok and now_has.n >= 2 * r.grouped)
        or (r.last_any < now() - interval '1 day'
          and (now_has.n is distinct from r.grouped
            or exists (select 1 from memories m
              where m.project_id = p.project_id
                and (m.scope = 'team' or m.owner = p.owner)
                and not ('practice' = any(m.tags))
                and m.updated_at > r.last_ok))))
  `);
  return rows.map((r) => ({ projectId: r.project_id, owner: r.owner }));
}

/** Runs every due dream, one at a time. A failure is logged and doesn't stop the rest. */
export async function sweepDreams(db: Db, llm: LlmProvider): Promise<number> {
  let ran = 0;
  for (const d of await dueDreams(db)) {
    try {
      await runDream(db, llm, d.projectId, d.owner, "daily");
      ran++;
    } catch (err) {
      console.error(`dream for ${d.owner} in ${d.projectId} failed:`, err);
    }
  }
  return ran;
}

/**
 * Looks for due runs now and when woken. Only a memory change or time passing
 * makes a run due, and the slow fallback covers time passing with no requests.
 */
export function startDreamSchedule(db: Db, llm: LlmProvider) {
  return startSweeps("dream", SWEEP_MS, async () => {
    await sweepDreams(db, llm);
    return null;
  });
}

/** The person's last finished run in the project, for the sidebar. */
export async function lastDream(db: Db, projectId: string, owner: string) {
  const [row] = await db
    .select({
      finishedAt: dreamRuns.finishedAt,
      trigger: dreamRuns.trigger,
      error: dreamRuns.error,
    })
    .from(dreamRuns)
    .where(
      and(
        eq(dreamRuns.projectId, projectId),
        eq(dreamRuns.owner, owner),
        isNotNull(dreamRuns.finishedAt),
      ),
    )
    .orderBy(desc(dreamRuns.startedAt))
    .limit(1);
  return row
    ? {
        finishedAt: row.finishedAt?.toISOString() ?? null,
        trigger: row.trigger,
        error: row.error,
      }
    : null;
}
