/** What GET /api/village sends. Times are in seconds. See packages/api/src/village.ts. */
export interface VillageMap {
  you: string;
  total: number;
  since: number;
  tracksFrom: number;
  usual: number;
  projects: { id: string; key: string; name: string }[];
  concepts: { id: string; project: number; name: string; at: number }[];
  houses: {
    id: string;
    root?: string;
    project?: number;
    concept?: number;
    title: string;
    kind?: House["kind"];
    fenced?: true;
    mine?: true;
    built: number[];
    tended?: number;
    doubt?: { by: string | null; at: number };
    objects?: number;
    retired?: number;
    calls?: number[];
  }[];
  visits: {
    key: string;
    project?: number;
    agent: string | null;
    at: number;
    stops: number[];
  }[];
}

/** What GET /api/village/houses/:id sends when a door opens. Times are in seconds. */
export interface Words {
  owner: string;
  agent: string | null;
  versions: { text: string; at: number; reason: string }[];
  anchors: { path: string; symbol: string | null }[];
  doubt: {
    says: string;
    by: string | null;
    agent: string | null;
    at: number;
  } | null;
  /** What it says is wrong with the code. Only its author can settle it. */
  objection: { says: string; at: number } | null;
  /** `undo` is the event to undo, when it was yours to retire. */
  retired: { at: number; reason: string; undo: string | null } | null;
  together: { id: string; times: number }[];
}

/** One memory, with every time in milliseconds. */
export interface House {
  id: string;
  root: string;
  project: string | null;
  concept: string | null;
  /** The start of its text. The rest comes when its panel opens. */
  title: string;
  kind: "decision" | "gotcha" | "command" | "setup" | null;
  fenced: boolean;
  mine: boolean;
  /** When it was learned, then each time its words changed. */
  built: number[];
  tended: number;
  doubt: { by: string | null; at: number } | null;
  /** When a check found code that breaks its reason. */
  objects: number | null;
  retired: number | null;
  /** When your agents were given it, oldest first. Before the last week only the day is known. */
  calls: number[];
}

export interface Visit {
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
  /** Memories there are to show. More than `houses` when the map is full. */
  total: number;
  /** Footprints before this are gone. */
  tracksFrom: number;
  /** Your sessions in a day, lately. */
  usual: number;
  projects: { id: string; key: string; name: string }[];
  concepts: { id: string; project: string; name: string; at: number }[];
  houses: House[];
  visits: Visit[];
}

export const DAY = 86_400_000;
export const MINUTE = 60_000;

/** Turns what the server sends into what the map works with. */
export function unpack(map: VillageMap, clock: number): VillageData {
  const projectOf = (i?: number) =>
    i === undefined ? null : (map.projects[i]?.id ?? null);
  const visits = map.visits.map((v): Visit => ({
    key: v.key,
    project: projectOf(v.project),
    agent: v.agent,
    at: v.at * 1000,
    stops: Array.from({ length: v.stops.length / 2 }, (_, i) => [
      v.stops[i * 2] as number,
      v.stops[i * 2 + 1] as number,
    ]),
  }));
  const exact = map.houses.map((): number[] => []);
  for (const v of visits)
    for (const [h, after] of v.stops) exact[h]?.push(v.at + after * MINUTE);
  const newest = map.houses.map((h) =>
    Math.max(
      h.built.at(-1) ?? 0,
      h.tended ?? 0,
      h.objects ?? 0,
      h.retired ?? 0,
    ),
  );
  // This clock can run behind the server's. Nothing on the map is from the future.
  const now = Math.max(clock, ...newest.map((s) => s * 1000), ...exact.flat());
  return {
    now,
    you: map.you,
    total: map.total,
    tracksFrom: map.tracksFrom * 1000,
    usual: map.usual,
    projects: map.projects,
    concepts: map.concepts.map((c) => ({
      ...c,
      project: projectOf(c.project) ?? "",
      at: c.at * 1000,
    })),
    houses: map.houses.map((h, i): House => {
      const built = h.built.map((s) => s * 1000);
      return {
        id: h.id,
        root: h.root ?? h.id,
        project: projectOf(h.project),
        concept:
          h.concept === undefined
            ? null
            : (map.concepts[h.concept]?.id ?? null),
        title: h.title,
        kind: h.kind ?? null,
        fenced: h.fenced ?? false,
        mine: h.mine ?? false,
        built,
        tended: h.tended ? h.tended * 1000 : (built.at(-1) ?? 0),
        doubt: h.doubt ? { by: h.doubt.by, at: h.doubt.at * 1000 } : null,
        objects: h.objects ? h.objects * 1000 : null,
        retired: h.retired ? h.retired * 1000 : null,
        calls: callsOf(h.calls ?? [], exact[i] ?? [], map.since * 1000, now),
      };
    }),
    visits,
  };
}

/** Noon stands in for the calls of a day whose footprints are gone. */
function callsOf(
  days: number[],
  exact: number[],
  since: number,
  now: number,
): number[] {
  const out = [...exact];
  for (let i = 0; i < days.length; i += 2) {
    const from = since + (days[i] as number) * DAY;
    const known = exact.filter((t) => t >= from && t < from + DAY).length;
    const noon = Math.min(now, from + DAY / 2);
    for (let n = known; n < (days[i + 1] as number); n++) out.push(noon);
  }
  return out.sort((a, b) => a - b);
}

/** The first few words, for a sign or a row. Stops at a natural pause when there is one. */
export function short(text: string, max = 46): string {
  const plain = text
    .replace(/`|\*\*|^\s*(?:#+|>|-)\s/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const pause = plain.slice(0, max).search(/[.:;] |, (?:because|so|and|but) /);
  if (pause > 14) return plain.slice(0, pause);
  if (plain.length <= max) return plain.replace(/\.$/, "");
  const space = plain.lastIndexOf(" ", max);
  // A long word, or a language without spaces, is cut between whole characters.
  const cut =
    space > max / 3
      ? plain.slice(0, space)
      : plain.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
  return `${cut.replace(/[,.;:]$/, "")}…`;
}
