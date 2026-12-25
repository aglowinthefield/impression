/**
 * The longest a sweep goes without running. Neon suspends a database after
 * about 5 idle minutes and bills for the time it is awake, so a fixed short
 * interval keeps it awake all month. This only has to catch what no request
 * and no due time announces: old rows to prune, and work a CLI queued.
 *
 * The limit: a process learns of work only from its own requests and sweeps.
 * If another process queues or claims a delivery and dies, one that is already
 * running and gets no requests can take this long to pick it up. Production
 * runs one server, whose restart sweeps at once, so we accept that.
 */
export const IDLE_MS = 6 * 3600_000;

export interface SweepTimer {
  /** Sweep soon: the database was just used, so there may be work, and it is awake. */
  wake(): void;
  stop(): void;
}

/**
 * Runs `sweep` now, then again when it says work is due, when woken, or after
 * IDLE_MS. Two sweeps never overlap, and start at least `restMs` apart.
 * `sweep` returns the milliseconds until its next work is due, or null when
 * none waits. After an error it tries again, waiting twice as long each time.
 */
export function startSweeps(
  name: string,
  restMs: number,
  sweep: () => Promise<number | null>,
): SweepTimer {
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Sweeping, or within `restMs` of the last sweep's start. */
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
    const started = performance.now();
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
    const rest = Math.max(0, Math.ceil(restMs - (performance.now() - started)));
    after(rest, () => {
      resting = false;
      if (woken || wait <= rest) void run();
      else after(Math.min(wait, IDLE_MS) - rest, run);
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
