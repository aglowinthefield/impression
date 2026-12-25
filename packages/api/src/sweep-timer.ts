/**
 * The longest a sweep goes without running. Neon suspends a database after
 * about 5 idle minutes and bills for the time it is awake, so a fixed short
 * interval keeps it awake all month. This only has to catch what no request
 * and no due time announces: old rows to prune, and work a CLI queued.
 */
export const IDLE_MS = 6 * 3600_000;

export interface SweepTimer {
  /** Sweep soon: the database was just used, so there may be work, and it is awake. */
  wake(): void;
  stop(): void;
}

/**
 * Runs `sweep` now, then again when it says work is due, when woken, or after
 * IDLE_MS, but never within `restMs` of the last one ending. `sweep` returns
 * the milliseconds until its next work is due, or null when none waits. After
 * an error it tries again, waiting twice as long each time.
 */
export function startSweeps(
  name: string,
  restMs: number,
  sweep: () => Promise<number | null>,
): SweepTimer {
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Sweeping, or within `restMs` of the last sweep. */
  let resting = false;
  let woken = false;
  let stopped = false;
  let failures = 0;
  const after = (ms: number, then: () => void) => {
    if (stopped) return;
    timer = setTimeout(then, ms);
    timer.unref();
  };
  const run = async () => {
    resting = true;
    woken = false;
    let wait: number;
    try {
      wait = (await sweep()) ?? IDLE_MS;
      failures = 0;
    } catch (err) {
      console.error(
        `${name} sweep failed:`,
        err instanceof Error ? err.message : err,
      );
      wait = restMs * 2 ** ++failures;
    }
    after(restMs, () => {
      resting = false;
      if (woken) void run();
      else after(Math.min(wait, IDLE_MS) - restMs, run);
    });
  };
  void run();
  return {
    wake() {
      woken = true;
      if (resting || stopped) return;
      clearTimeout(timer);
      void run();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
