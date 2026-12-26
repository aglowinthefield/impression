import type { VillageData } from "./data";

/**
 * Where everything stands. A house's plot depends only on what was there before
 * it, so new memories never move old ones and you can learn your way around.
 */

export interface Point {
  x: number;
  y: number;
}
export interface Lane {
  id: string;
  village: string;
  name: string;
  /** When a dream put the sign up. Null for the outskirts, which have none. */
  at: number | null;
  /** The middle of the lane, walking out from the green. */
  path: Point[];
  houses: number[];
  sign: Point;
  tint: number;
}
export interface Hamlet {
  id: string;
  name: string;
  centre: Point;
  radius: number;
  lanes: Lane[];
}
export interface Plot extends Point {
  lane: Lane;
  /** How far along the lane's path its door is. */
  step: number;
}
export interface Tree extends Point {
  size: number;
  seed: number;
}
export interface Layout {
  hamlets: Hamlet[];
  /** Same order as the houses in the data. */
  plots: Plot[];
  roads: Point[][];
  stream: Point[];
  trees: Tree[];
  hills: { x: number; y: number; w: number; h: number }[];
  bounds: { x0: number; y0: number; x1: number; y1: number };
}

/** Something a label must not cover. */
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
/** The nearest place to `at` where a label covers nothing in the way, looking first towards `turn`. Null when there is none. */
export function clearSpot(
  at: Point,
  turn: number,
  half: { w: number; h: number },
  boxes: Box[],
): Point | null {
  const far = 120;
  const hits = (p: Point, more: number) => (b: Box) =>
    p.x + half.w + more > b.x0 &&
    p.x - half.w - more < b.x1 &&
    p.y + half.h + more > b.y0 &&
    p.y - half.h - more < b.y1;
  const near = boxes.filter(hits(at, far));
  for (let d = 0; d <= far; d += 6)
    for (const a of [0, 0.8, -0.8, 1.6, -1.6, 2.4, -2.4, Math.PI]) {
      const p = {
        x: at.x + Math.cos(turn + a) * d,
        y: at.y + Math.sin(turn + a) * d,
      };
      if (!near.some(hits(p, 0))) return p;
    }
  return null;
}

export const HOME = "home";
/** The land is seen from above and to the south, so north-south is squashed. */
const TILT = 0.66;
/** Twelve ways out of a green, in the order they are taken. */
const WAYS = [0, 6, 3, 9, 1, 7, 4, 10, 2, 8, 5, 11];
const LANE_STEPS = 110;
/** Newcomers no dream has placed yet share unnamed lanes, this many to each. */
const PER_UNNAMED_LANE = 14;

/** Which plot on which lane each house (by `root`) had last time. Keeps them there when a lane loses one. */
export type Seats = Record<string, [lane: string, slot: number]>;

export function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++)
    h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
/** A steady stream of numbers from 0 to 1 for one seed. */
export function dice(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Points in squares, so asking who is nearby doesn't mean asking everyone. */
class Nearby {
  private squares = new Map<string, Point[]>();
  constructor(private side: number) {}
  add(p: Point) {
    const k = this.key(p, 0, 0);
    const here = this.squares.get(k);
    if (here) here.push(p);
    else this.squares.set(k, [p]);
  }
  within(p: Point, reach: number): boolean {
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (const q of this.squares.get(this.key(p, dx, dy)) ?? [])
          if (flat(q, p) < reach) return true;
    return false;
  }
  private key(p: Point, dx: number, dy: number) {
    return `${Math.floor(p.x / this.side) + dx},${Math.floor(p.y / this.side) + dy}`;
  }
}
const flat = (a: Point, b: Point) => Math.hypot(a.x - b.x, (a.y - b.y) / TILT);

/** The repo's own name. Two owners' repos can share one, and then both show their owner. */
const lastPart = (name: string) => name.split("/").at(-1) || name;

export function layOut(
  data: VillageData,
  remembered: Seats = {},
): Layout & { seats: Seats } {
  const hamlets: Hamlet[] = [];
  const plots = new Array<Plot>(data.houses.length);
  const seats: Seats = {};
  const seen = new Set<string>();
  const twins = new Set<string>();
  for (const p of data.projects) {
    const name = lastPart(p.name);
    if (seen.has(name)) twins.add(name);
    seen.add(name);
  }
  const places = [
    ...data.projects.map((p) => ({
      id: p.id,
      name: twins.has(lastPart(p.name)) ? p.name : lastPart(p.name),
    })),
    { id: HOME, name: "home" },
  ];
  for (const place of places) {
    const mine = data.houses.flatMap((h, i) =>
      (h.project ?? HOME) === place.id ? [i] : [],
    );
    if (mine.length > 0)
      hamlets.push(settle(place, mine, data, remembered, seats, plots));
  }
  // Before the first memory there is a green, with room round it.
  if (hamlets.length === 0)
    hamlets.push({
      id: HOME,
      name: "your village",
      centre: { x: 0, y: 0 },
      radius: 150,
      lanes: [],
    });
  site(hamlets, plots);

  const used = hamlets.flatMap((h) => [
    { x: h.centre.x - h.radius, y: h.centre.y - h.radius * TILT },
    { x: h.centre.x + h.radius, y: h.centre.y + h.radius * TILT },
  ]);
  const snap = (n: number, out: number) => (Math.floor(n / 300) + out) * 300;
  const bounds = {
    x0: snap(Math.min(0, ...used.map((p) => p.x)), 0),
    y0: snap(Math.min(0, ...used.map((p) => p.y)), 0),
    x1: snap(Math.max(0, ...used.map((p) => p.x)), 1),
    y1: snap(Math.max(0, ...used.map((p) => p.y)), 1),
  };
  const hub = hamlets[0]?.centre ?? { x: 0, y: 0 };
  const roads = hamlets
    .slice(1)
    .map((h, i) => wander(hub, h.centre, i % 2 ? 70 : -70));
  const stream = soften(
    wander(
      { x: bounds.x0 - 500, y: bounds.y0 },
      { x: bounds.x1 + 500, y: bounds.y1 },
      -170,
      5,
    ).map((p) => bendAround(p, hamlets)),
  );

  const standing = new Nearby(90);
  for (const p of [...roads.flat(), ...stream, ...plots]) standing.add(p);
  for (const h of hamlets)
    for (const l of h.lanes) for (const p of l.path) standing.add(p);
  const trees: Tree[] = [];
  const hills: Layout["hills"] = [];
  // Each square of land grows its own, so a new house fells a tree and leaves the forest.
  for (let gx = snap(bounds.x0, -2); gx < bounds.x1 + 600; gx += 150)
    for (let gy = snap(bounds.y0, -2); gy < bounds.y1 + 600; gy += 150) {
      const roll = dice(hash(`${gx},${gy}`));
      const at = { x: gx + roll() * 150, y: gy + roll() * 150 };
      if (
        roll() < 0.13 &&
        hamlets.every((h) => flat(h.centre, at) > h.radius + 150)
      )
        hills.push({ ...at, w: 90 + roll() * 130, h: 26 + roll() * 34 });
      const many = roll() < 0.62 ? 1 + roll() * 7 : 0;
      for (let k = 0; k < many; k++) {
        const tree = {
          x: at.x + (roll() - 0.5) * 120,
          y: at.y + (roll() - 0.5) * 66,
          size: 0.7 + roll() * 0.7,
          seed: Math.floor(roll() * 1e9),
        };
        const green = hamlets.some((h) => flat(h.centre, tree) < 74);
        if (!green && !standing.within(tree, 38)) trees.push(tree);
      }
    }
  return { hamlets, plots, roads, stream, trees, hills, bounds, seats };
}

/** Lays out one village around a green at nought, nought. */
function settle(
  place: { id: string; name: string },
  mine: number[],
  data: VillageData,
  remembered: Seats,
  seats: Seats,
  plots: Plot[],
): Hamlet {
  const lanes: Lane[] = [];
  const add = (id: string, name: string, at: number | null, way: number) => {
    lanes.push({
      id,
      name,
      at,
      village: place.id,
      path: lanePath(place.name, way),
      houses: [],
      sign: { x: 0, y: 0 },
      tint: way,
    });
  };
  const named = data.concepts.filter((c) => c.project === place.id);
  named.forEach((c, i) => add(c.id, c.name, c.at, i));
  const names = new Set(named.map((c) => c.id));
  const newcomers = mine.filter(
    (i) => !names.has(data.houses[i]?.concept ?? ""),
  );
  // Unnamed lanes are taken from the other end, so new names don't disturb them.
  const spare = Math.ceil(newcomers.length / PER_UNNAMED_LANE);
  for (let i = 0; i < spare; i++) {
    const ring = Math.floor((names.size + i) / 12);
    // Before the first dream every lane is unnamed, so they start at the green.
    const way = names.size === 0 ? i : ring * 12 + 11 - (i % 12);
    add(
      `${place.id}:${i}`,
      "",
      null,
      lanes.some((l) => l.tint === way) ? names.size + i : way,
    );
  }

  // Every plot is measured out before anyone builds, nearest the green first.
  const free = lanes.map((): { at: Point; step: number }[] => []);
  const taken = new Nearby(60);
  const ways = new Nearby(60);
  for (const l of lanes) for (const p of l.path) ways.add(p);
  for (let step = 2; step < LANE_STEPS - 1; step += 2)
    lanes.forEach((lane, i) => {
      const here = lane.path[step] as Point;
      const next = lane.path[step + 1] as Point;
      const len = Math.hypot(next.x - here.x, next.y - here.y);
      for (const side of [1, -1]) {
        const off = 27 + dice(hash(`${lane.tint}/${step}/${side}`))() * 7;
        const at = {
          x: here.x - ((next.y - here.y) / len) * off * side,
          y: here.y + ((next.x - here.x) / len) * off * side * 0.8,
        };
        if (flat(at, { x: 0, y: 0 }) < 74) continue;
        if (taken.within(at, 47) || ways.within(at, 23)) continue;
        taken.add(at);
        free[i]?.push({ at, step });
      }
    });

  const build = (lane: Lane, slot: number, i: number) => {
    const slots = free[lanes.indexOf(lane)] ?? [];
    // Houses past the end of a full lane stand in the fields round it, wherever there is room.
    const last = slots.at(-1) ?? { at: lane.path.at(-1) as Point, step: 0 };
    for (let n = 1; slots.length <= slot; n++) {
      const at = {
        x: last.at.x + Math.cos(n * 2.4) * 16 * Math.sqrt(n),
        y: last.at.y + Math.sin(n * 2.4) * 16 * Math.sqrt(n) * TILT,
      };
      if (taken.within(at, 47) || ways.within(at, 23)) continue;
      taken.add(at);
      slots.push({ at, step: last.step });
    }
    const spot = slots[slot] as { at: Point; step: number };
    plots[i] = { ...spot.at, lane, step: spot.step };
    lane.houses.push(i);
    const root = data.houses[i]?.root;
    if (root) seats[root] = [lane.id, slot];
  };
  const waiting = lanes.map((): number[] => []);
  mine.forEach((i) => {
    const h = data.houses[i];
    const lane = names.has(h?.concept ?? "")
      ? lanes.findIndex((l) => l.id === h?.concept)
      : names.size + Math.floor(newcomers.indexOf(i) / PER_UNNAMED_LANE);
    waiting[lane]?.push(i);
  });
  lanes.forEach((lane, l) => {
    const full = new Set<number>();
    const rest: number[] = [];
    for (const i of waiting[l] ?? []) {
      const seat = remembered[data.houses[i]?.root ?? ""];
      if (seat?.[0] === lane.id && !full.has(seat[1])) {
        full.add(seat[1]);
        build(lane, seat[1], i);
      } else rest.push(i);
    }
    let slot = 0;
    for (const i of rest) {
      while (full.has(slot)) slot++;
      full.add(slot);
      build(lane, slot, i);
    }
    lane.houses.sort((a, b) => a - b);
    const end = Math.max(0, ...lane.houses.map((i) => plots[i]?.step ?? 0));
    lane.path = lane.path.slice(0, end + 4);
    lane.sign = lane.path.at(-1) as Point;
  });
  return {
    ...place,
    centre: { x: 0, y: 0 },
    radius: Math.max(
      150,
      ...mine.map((i) => flat(plots[i] as Plot, { x: 0, y: 0 })),
    ),
    lanes: lanes.filter((l) => l.houses.length > 0),
  };
}

/** The first lanes start at the green. Later ones start further out, where there is room between them. */
function lanePath(village: string, way: number): Point[] {
  const roll = dice(hash(`${village}/${way}`));
  const ring = Math.floor(way / 12);
  const nth = way % 12;
  const start = (nth < 4 ? 62 : nth < 8 ? 120 : 165) + ring * 330;
  const turn = (((WAYS[nth] ?? 0) + ring / 2) / 12) * Math.PI * 2 + 0.1;
  const bend = (roll() - 0.5) * 0.9;
  return Array.from({ length: LANE_STEPS }, (_, s) => {
    const r = start + s * 10;
    const a = turn + bend * Math.min(1, s / 56) + Math.sin(s / 6 + way) * 0.05;
    return { x: Math.cos(a) * r, y: Math.sin(a) * r * TILT };
  });
}

/**
 * Gives each village a site: the first in the middle, each later one at the
 * first place going round where it fits. Room is measured in wide steps, so a
 * village seldom outgrows its site.
 */
function site(hamlets: Hamlet[], plots: Plot[]) {
  const room = (h: Hamlet) => Math.ceil(h.radius / 80) * 80;
  const settled: Hamlet[] = [];
  for (const h of hamlets) {
    let at = { x: 0, y: 0 };
    for (
      let i = 0;
      settled.some((o) => flat(o.centre, at) < room(o) + room(h) + 40);
      i++
    ) {
      const r = 300 + i * 9;
      const a = -0.5 + i * 2.4;
      at = { x: Math.cos(a) * r * 1.15, y: Math.sin(a) * r * TILT * 0.8 };
    }
    h.centre = at;
    const shift = (p: Point) => ({ x: p.x + at.x, y: p.y + at.y });
    for (const l of h.lanes) {
      l.path = l.path.map(shift);
      l.sign = shift(l.sign);
      for (const i of l.houses)
        Object.assign(plots[i] as Plot, shift(plots[i] as Plot));
    }
    settled.push(h);
  }
}

function soften(line: Point[]): Point[] {
  let out = line;
  for (let n = 0; n < 24; n++)
    out = out.map((p, i) => {
      const a = out[i - 1] ?? p;
      const b = out[i + 1] ?? p;
      return { x: (a.x + p.x * 2 + b.x) / 4, y: (a.y + p.y * 2 + b.y) / 4 };
    });
  return out;
}

function wander(a: Point, b: Point, sway: number, waves = 2): Point[] {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  const n = Math.ceil(len / 14);
  return Array.from({ length: n + 1 }, (_, i) => {
    const t = i / n;
    const off = Math.sin(t * Math.PI) * Math.sin(t * Math.PI * waves) * sway;
    return {
      x: a.x + (b.x - a.x) * t - ((b.y - a.y) / len) * off,
      y: a.y + (b.y - a.y) * t + ((b.x - a.x) / len) * off,
    };
  });
}

/** Water goes round a village, not through it. */
function bendAround(p: Point, hamlets: Hamlet[]): Point {
  let out = p;
  for (const h of hamlets) {
    const d = flat(out, h.centre);
    const keep = h.radius + 70;
    if (d >= keep) continue;
    const a = Math.atan2((out.y - h.centre.y) / TILT - 1, out.x - h.centre.x);
    out = {
      x: h.centre.x + Math.cos(a) * keep,
      y: h.centre.y + Math.sin(a) * keep * TILT,
    };
  }
  return out;
}

/**
 * The way an agent walks: from the green, up each lane to the door, and on to
 * the next. One walk per village, since practices live in a village of their own.
 */
export function route(
  layout: Layout,
  visit: { stops: [number, number][] },
): Point[][] {
  const walks = new Map<string, Plot[]>();
  for (const [i] of visit.stops) {
    const p = layout.plots[i];
    if (!p) continue;
    const walk = walks.get(p.lane.village);
    if (walk) walk.push(p);
    else walks.set(p.lane.village, [p]);
  }
  return [...walks.values()].map(walkPast);
}

function walkPast(stops: Plot[]): Point[] {
  const out: Point[] = [];
  let from: Plot | undefined;
  for (const to of stops) {
    const lane = to.lane.path;
    if (from?.lane === to.lane)
      out.push(
        ...(to.step >= from.step
          ? lane.slice(from.step, to.step + 1)
          : lane.slice(to.step, from.step + 1).reverse()),
      );
    else {
      if (from) out.push(...from.lane.path.slice(0, from.step + 1).reverse());
      out.push(...lane.slice(0, to.step + 1));
    }
    const at = lane[Math.min(to.step, lane.length - 1)] as Point;
    out.push(
      { x: at.x + (to.x - at.x) * 0.72, y: at.y + (to.y + 2 - at.y) * 0.72 },
      at,
    );
    from = to;
  }
  return out;
}
