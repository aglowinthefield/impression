import { DAY, type House } from "./data";

/** How a memory was doing at one moment. The slider moves the moment. */
export interface Standing {
  /** False before it was learned, when there is no house. */
  built: boolean;
  versions: number;
  isNew: boolean;
  doubted: boolean;
  /** It says the code is wrong. */
  objects: boolean;
  gone: boolean;
  /** Days since an agent was given it or a person tended it. */
  quiet: number;
  /** 0 clear, 1 dusted, 2 covered, 3 buried. */
  cover: 0 | 1 | 2 | 3;
  /** An agent was here in the last week. */
  lit: boolean;
  /** An agent was here since last evening. */
  warm: boolean;
  uses: number;
}

/** Six in the evening before `t`. Night is what happened since. */
export function evening(t: number): number {
  const d = new Date(t);
  d.setHours(18, 0, 0, 0);
  if (d.getTime() > t - 6 * 3_600_000) d.setDate(d.getDate() - 1);
  return d.getTime();
}

/**
 * The house your agents called at most in the week before `t`. The cat sleeps there.
 * `tied` when others were called at as often.
 */
export function catHouse(
  houses: House[],
  t: number,
): { house: number; tied: boolean } | null {
  let best: { house: number; tied: boolean } | null = null;
  let most = 1;
  houses.forEach((h, i) => {
    // A day's calls count from noon, which can be before the house was built.
    if ((h.built[0] ?? 0) > t || (h.retired !== null && h.retired <= t)) return;
    const n = h.calls.filter((at) => at > t - 7 * DAY && at <= t).length;
    if (n < most) return;
    best = {
      house: best && n === most ? best.house : i,
      tied: !!best && n === most,
    };
    most = n;
  });
  return best;
}

export function standing(h: House, t: number): Standing {
  const versions = h.built.filter((at) => at <= t).length;
  const born = h.built[0] ?? 0;
  const called = h.calls;
  let uses = called.length;
  while (uses > 0 && (called[uses - 1] as number) > t) uses--;
  const last = Math.max(
    called[uses - 1] ?? 0,
    h.built[versions - 1] ?? 0,
    h.tended <= t ? h.tended : 0,
  );
  const quiet = (t - last) / DAY;
  const tonight = evening(t);
  const gone = h.retired !== null && h.retired <= t;
  return {
    built: versions > 0,
    versions,
    isNew: born <= t && born >= tonight,
    doubted: !gone && h.doubt !== null && h.doubt.at <= t,
    objects: !gone && h.objects !== null && h.objects <= t,
    gone,
    quiet,
    cover: quiet < 21 ? 0 : quiet < 45 ? 1 : quiet < 90 ? 2 : 3,
    lit: (called[uses - 1] ?? 0) > t - 7 * DAY,
    warm: (called[uses - 1] ?? 0) >= tonight,
    uses,
  };
}
