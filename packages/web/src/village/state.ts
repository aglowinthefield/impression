import { DAY, type House, MINUTE, type VillageData } from "./data";

/** How a memory was doing at one moment. The slider moves the moment. */
export interface Standing {
  /** Not learned yet, so there is no house. */
  built: boolean;
  /** Nought to one, for the first hours: a house going up. */
  text: string;
  versions: number;
  isNew: boolean;
  doubted: boolean;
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

/** When each house was called on, oldest first. */
export function calls(data: VillageData): number[][] {
  const out: number[][] = data.houses.map(() => []);
  for (const v of data.visits)
    for (const [h, after] of v.stops) out[h]?.push(v.at + after * MINUTE);
  for (const c of out) c.sort((a, b) => a - b);
  return out;
}

export function standing(h: House, called: number[], t: number): Standing {
  const versions = h.versions.filter((v) => v.at <= t);
  const now = versions.at(-1);
  const born = h.versions[0]?.at ?? 0;
  let uses = called.length;
  while (uses > 0 && (called[uses - 1] as number) > t) uses--;
  const last = Math.max(
    called[uses - 1] ?? 0,
    now?.at ?? 0,
    h.tended <= t ? h.tended : 0,
  );
  const quiet = (t - last) / DAY;
  const tonight = evening(t);
  const gone = h.retired !== null && h.retired.at <= t;
  return {
    built: now !== undefined,
    text: (now ?? h.versions[0])?.text ?? "",
    versions: versions.length,
    isNew: born <= t && born >= tonight,
    doubted: !gone && h.doubt !== null && h.doubt.at <= t,
    gone,
    quiet,
    cover: quiet < 21 ? 0 : quiet < 45 ? 1 : quiet < 90 ? 2 : 3,
    lit: (called[uses - 1] ?? 0) > t - 7 * DAY,
    warm: (called[uses - 1] ?? 0) >= tonight,
    uses,
  };
}
