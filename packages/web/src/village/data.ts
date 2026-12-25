/** What GET /api/village returns. See packages/api/src/village.ts. */
export interface House {
  id: string;
  root: string;
  project: string | null;
  concept: string | null;
  scope: "user" | "project" | "team";
  mine: boolean;
  owner: string;
  agent: string | null;
  tags: string[];
  versions: { id: string; text: string; at: number; reason: string }[];
  anchors: { path: string; symbol: string | null }[];
  doubt: {
    says: string;
    by: string | null;
    agent: string | null;
    at: number;
  } | null;
  /** `undo` is the event to undo, when it was yours to retire. */
  retired: { at: number; reason: string; undo: string | null } | null;
  tended: number;
}

export interface Visit {
  key: string;
  project: string | null;
  agent: string | null;
  at: number;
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
  houses: House[];
  visits: Visit[];
}

export const DAY = 86_400_000;
export const MINUTE = 60_000;

/** The first few words, for a sign or a row. Stops at a natural pause when there is one. */
export function short(text: string, max = 46): string {
  const plain = text.replace(/`/g, "");
  const pause = plain.slice(0, max).search(/[.:;] |, (?:because|so|and|but) /);
  if (pause > 14) return plain.slice(0, pause);
  if (plain.length <= max) return plain.replace(/\.$/, "");
  return `${plain.slice(0, plain.lastIndexOf(" ", max)).replace(/[,.;:]$/, "")}…`;
}
