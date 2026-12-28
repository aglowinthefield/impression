import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { Db, Tx } from "./db/client.js";
import { apiTokens, dreamRuns, memories } from "./db/schema.js";
import {
  DreamError,
  type DreamResult,
  dream,
  isGrouped,
  MAX_DREAM_MEMORIES,
  notPractice,
  REPLY_DEADLINE_MS,
} from "./dream.js";
import type { LlmProvider, ModelUsage } from "./providers/index.js";
import { startSweeps } from "./sweep-timer.js";
import { costMicros, withUsageContext } from "./usage.js";

export type DreamTrigger = "manual" | "daily" | "admin";

/** Fewer memories than this aren't worth grouping. */
export const MIN_DREAM_MEMORIES = 8;
/**
 * At least this long between two looks for due runs. The last look can come
 * this long after the last request, and keeps the database awake.
 */
export const SWEEP_MS = 60_000;

const MANUAL_LIMIT = 10;
const claimLock = sql`select pg_advisory_xact_lock(hashtext('dream-schedule'))`;

/** Called under claimLock. The claim commits before the model is asked. */
async function startRun(
  tx: Tx,
  llm: LlmProvider,
  projectId: string,
  owner: string,
  trigger: DreamTrigger,
): Promise<string> {
  if (trigger !== "daily") {
    // Allow a minute beyond the reply deadline, then treat an unfinished run as abandoned.
    const [recent] = await tx.execute<{
      running: boolean | null;
      manual: number;
    }>(sql`
      select bool_or(project_id = ${projectId} and finished_at is null
        and started_at > now() - ${REPLY_DEADLINE_MS + 60_000} * interval '1 millisecond') as running,
        count(*) filter (where trigger = 'manual')::int as manual
      from dream_runs where owner = ${owner} and started_at > now() - interval '24 hours'`);
    if (recent?.running)
      throw new DreamError(
        "Impression is already grouping your memories in this project.",
        409,
      );
    if (trigger === "manual" && recent && recent.manual >= MANUAL_LIMIT)
      throw new DreamError(
        `You can use Regroup ${MANUAL_LIMIT} times in 24 hours across all projects. Try again later.`,
        429,
      );
  }
  const [run] = await tx
    .insert(dreamRuns)
    .values({ projectId, owner, trigger, model: llm.model })
    .returning({ id: dreamRuns.id });
  if (!run) throw new Error("dream run insert returned nothing");
  return run.id;
}

/**
 * Runs one dream and records it in `dream_runs`, with what it changed and what
 * it cost. A failed run is recorded with its error and rethrown. A scheduled
 * run passes the `startedRun` it already recorded.
 */
export async function runDream(
  db: Db,
  llm: LlmProvider,
  projectId: string,
  owner: string,
  trigger: DreamTrigger,
  userId?: string | null,
  startedRun?: string,
): Promise<DreamResult> {
  const runId =
    startedRun ??
    (await db.transaction(async (tx) => {
      await tx.execute(claimLock);
      return startRun(tx, llm, projectId, owner, trigger);
    }));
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
      .where(eq(dreamRuns.id, runId));
    return result;
  } catch (err) {
    await db
      .update(dreamRuns)
      .set({
        finishedAt: sql`now()`,
        costMicros: cost(),
        error: (err as Error).message.slice(0, 500),
      })
      .where(eq(dreamRuns.id, runId));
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
 * run at least doubles the count, so there are only ever a few.
 *
 * Projects too large for a run are left out: it would only fail. So is an
 * agent's project: concepts per end user would cost a model call per person.
 */
export async function dueDreams(
  db: Db | Tx,
): Promise<{ projectId: string; owner: string }[]> {
  const isTeam = sql`${memories.scope} = 'team'`;
  const succeeded = sql`(error is null and finished_at is not null)`;
  const rows = await db.execute<{ project_id: string; owner: string }>(sql`
    with each as (
      select project_id, owner,
        count(*) filter (where ${isGrouped} and not ${isTeam}) as own,
        count(*) filter (where ${isGrouped} and ${isTeam}) as team,
        max(updated_at) filter (where ${notPractice} and not ${isTeam}) as own_changed,
        max(updated_at) filter (where ${notPractice} and ${isTeam}) as team_changed
      from ${memories} where project_id is not null
      group by project_id, owner
    ),
    people as (
      select project_id, owner,
        own + sum(team) over project as n,
        greatest(own_changed, max(team_changed) over project) as changed
      from each window project as (partition by project_id)
    )
    select p.project_id, p.owner
    from people p
    join projects pr on pr.id = p.project_id and not starts_with(pr.key, 'agent:')
    left join lateral (
      select started_at, memories, ${succeeded} as ok from dream_runs
      where project_id = p.project_id and owner = p.owner
      order by started_at desc limit 1
    ) last on true
    left join lateral (
      select started_at, memories, concepts from dream_runs
      where project_id = p.project_id and owner = p.owner and ${succeeded}
      order by started_at desc limit 1
    ) last_ok on true
    where p.n between ${MIN_DREAM_MEMORIES} and ${MAX_DREAM_MEMORIES}
      and (last.started_at is null
        or (last.ok and p.n >= 2 * last.memories)
        or (last.started_at < now() - interval '1 day'
          and (p.n is distinct from last_ok.memories or p.changed > last_ok.started_at
            -- Unsharing a retired memory can remove a topic without changing the live count.
            or last_ok.concepts > (select count(*) from concepts c
              where c.project_id = p.project_id and c.owner = p.owner))))
  `);
  return rows.map((r) => ({ projectId: r.project_id, owner: r.owner }));
}

/**
 * Runs every due dream, one at a time. A failure is logged and doesn't stop the
 * rest. A project can wait long for its turn, so it is checked again as its run
 * is recorded, under a lock another server's sweep waits for.
 */
export async function sweepDreams(db: Db, llm: LlmProvider): Promise<number> {
  let ran = 0;
  for (const d of await dueDreams(db)) {
    try {
      const run = await db.transaction(async (tx) => {
        await tx.execute(claimLock);
        const stillDue = (await dueDreams(tx)).some(
          (o) => o.projectId === d.projectId && o.owner === d.owner,
        );
        return stillDue
          ? startRun(tx, llm, d.projectId, d.owner, "daily")
          : null;
      });
      if (!run) continue;
      await runDream(db, llm, d.projectId, d.owner, "daily", undefined, run);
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
