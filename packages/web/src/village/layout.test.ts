import { expect, test } from "vitest";
import { type House, short, unpack, type VillageData } from "./data";
import { clearSpot, layOut, route } from "./layout";
import { paletteFor } from "./palette";
import { catHouse, evening, standing } from "./state";

const NOW = new Date(2026, 11, 25, 9).getTime();
const DAY = 86_400_000;

const house = (n: number, more: Partial<House> = {}): House => ({
  id: `m${n}`,
  root: `m${n}`,
  project: "p1",
  concept: null,
  title: `memory ${n}`,
  kind: null,
  fenced: false,
  mine: true,
  built: [NOW - 200 * DAY],
  doubt: null,
  objects: null,
  retired: null,
  calls: [],
  tended: NOW - 200 * DAY,
  ...more,
});
const world = (
  houses: House[],
  more: Partial<VillageData> = {},
): VillageData => ({
  now: NOW,
  you: "ada",
  total: houses.length,
  tracksFrom: NOW - 8 * DAY,
  usual: 0,
  projects: [{ id: "p1", key: "github.com/a/one", name: "a/one" }],
  concepts: [],
  houses,
  visits: [],
  ...more,
});
const lane = (id: string, project = "p1") => ({
  id,
  project,
  name: id,
  at: 0,
});
const gap = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.hypot(a.x - b.x, (a.y - b.y) / 0.66);

test("houses stand clear of each other, however many there are", () => {
  // A big repo before its first dream, one with lanes, and one lane that is far too long.
  const plain = Array.from({ length: 400 }, (_, i) => house(i));
  const lanes = ["a", "b", "c"].map((id) => lane(id, "p2"));
  const rest = Array.from({ length: 300 }, (_, i) =>
    house(1000 + i, {
      project: "p2",
      concept: i < 180 ? "a" : i < 200 ? "b" : "c",
    }),
  );
  const l = layOut(
    world([...plain, ...rest], {
      concepts: lanes,
      projects: [
        { id: "p1", key: "github.com/a/one", name: "a/one" },
        { id: "p2", key: "github.com/a/two", name: "a/two" },
      ],
    }),
  );
  expect(l.plots).toHaveLength(700);
  let nearest = Number.POSITIVE_INFINITY;
  l.plots.forEach((p, i) => {
    for (const q of l.plots.slice(i + 1))
      nearest = Math.min(nearest, gap(p, q));
  });
  expect(nearest).toBeGreaterThan(20);
});

test("a new memory moves nobody", () => {
  const concepts = [lane("a"), lane("b")];
  const some = Array.from({ length: 30 }, (_, i) =>
    house(i, { concept: i % 2 ? "a" : "b" }),
  );
  const before = layOut(world(some, { concepts }));
  const after = layOut(
    world([...some, house(99, { concept: "a" })], { concepts }),
  );
  before.plots.forEach((p, i) => {
    expect([after.plots[i]?.x, after.plots[i]?.y]).toEqual([p.x, p.y]);
  });
});

test("a memory that leaves a lane doesn't pull its neighbours along", () => {
  const some = Array.from({ length: 12 }, (_, i) => house(i, { concept: "a" }));
  const before = layOut(world(some, { concepts: [lane("a")] }));
  const after = layOut(
    world(some.slice(1), { concepts: [lane("a")] }),
    before.seats,
  );
  after.plots.forEach((p, i) => {
    expect([p.x, p.y]).toEqual([
      before.plots[i + 1]?.x,
      before.plots[i + 1]?.y,
    ]);
  });
});

test("an agent's walk passes every door it called at", () => {
  const some = Array.from({ length: 12 }, (_, i) =>
    house(i, { concept: i < 6 ? "a" : "b" }),
  );
  const l = layOut(world(some, { concepts: [lane("a"), lane("b")] }));
  const [walk = []] = route(l, {
    stops: [
      [2, 0],
      [9, 3],
      [4, 5],
    ],
  });
  for (const i of [2, 9, 4])
    expect(
      Math.min(
        ...walk.map((p) => gap(p, l.plots[i] as (typeof l.plots)[number])),
      ),
    ).toBeLessThan(20);
});

test("what covers a house is how long nobody has come", () => {
  const h = house(0);
  const cover = (days: number) =>
    standing({ ...h, calls: [NOW - days * DAY] }, NOW).cover;
  expect([1, 30, 60, 120].map(cover)).toEqual([0, 1, 2, 3]);
  // Saying it still holds clears it, whoever last called.
  expect(standing({ ...h, tended: NOW - DAY }, NOW).cover).toBe(0);
});

test("the slider shows a memory as it was", () => {
  const h = house(0, {
    built: [NOW - 100 * DAY, NOW - 10 * DAY],
    doubt: { by: "bo", at: NOW - 2 * DAY },
  });
  expect(standing(h, NOW - 101 * DAY).built).toBe(false);
  expect(standing(h, NOW - 50 * DAY)).toMatchObject({
    versions: 1,
    doubted: false,
  });
  expect(standing(h, NOW)).toMatchObject({ versions: 2, doubted: true });
});

test("unused memories go under snow in winter and ivy in July, and stand out from the ground", () => {
  const light = (hex: string) => {
    const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) =>
      Number.parseInt(hex.slice(i, i + 2), 16),
    );
    return 0.3 * r + 0.59 * g + 0.11 * b;
  };
  for (const [month, covering] of [
    [0, "snow"],
    [6, "ivy"],
    [9, "ivy"],
  ] as const)
    for (const night of [false, true]) {
      const p = paletteFor(new Date(2026, month, 15).getTime(), night);
      expect(p.covering).toBe(covering);
      expect(Math.abs(light(p.cover) - light(p.ground))).toBeGreaterThan(15);
    }
});

test("the red flag stands out from the ground at night, whatever the season", () => {
  const shine = (hex: string) => {
    const [r = 0, g = 0, b = 0] = [1, 3, 5]
      .map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
  };
  for (let month = 0; month < 12; month++) {
    const p = paletteFor(new Date(2026, month, 15).getTime(), true);
    expect(shine(p.alarm) / shine(p.ground)).toBeGreaterThan(3);
  }
});

test("a label moves just far enough to cover nothing, and stays put when it can", () => {
  const half = { w: 30, h: 10 };
  const at = { x: 0, y: 0 };
  expect(clearSpot(at, 0, half, [])).toEqual(at);
  const house = { x0: -20, y0: -30, x1: 20, y1: 5 };
  const y = clearSpot(at, Math.PI / 2, half, [house])?.y;
  expect(y).toBeGreaterThanOrEqual(house.y1 + half.h);
  expect(y).toBeLessThan(30);
  const all = { x0: -999, y0: -999, x1: 999, y1: 999 };
  expect(clearSpot(at, 0, half, [all])).toBeNull();
});

test("the cat sleeps at the house used most this week, and at none when nobody called", () => {
  const calls = (...days: number[]) => days.map((d) => NOW - d * DAY);
  const some = [
    house(0, { calls: calls(30, 20, 19, 18) }),
    house(1, { calls: calls(2, 1) }),
    house(2, { calls: calls(3, 2, 1), retired: NOW - DAY / 2 }),
  ];
  expect(catHouse(some, NOW)).toEqual({ house: 1, tied: false });
  // Before it was retired, and before anybody called.
  expect(catHouse(some, NOW - 0.6 * DAY)).toEqual({ house: 2, tied: false });
  expect(catHouse(some, NOW - 9 * DAY)).toBeNull();
  // Called at as often as the first.
  const tie = house(3, { calls: calls(5, 4) });
  expect(catHouse([...some, tie], NOW)).toEqual({ house: 1, tied: true });
  // Its calls count from noon, and it was built after that.
  const late = house(4, { built: [NOW], calls: calls(0.2, 0.2, 0.2) });
  expect(catHouse([late], NOW - 0.1 * DAY)).toBeNull();
  expect(catHouse([late], NOW)?.house).toBe(0);
});

test("last evening began at six", () => {
  const at = (day: number, h: number) => new Date(2026, 11, day, h).getTime();
  expect(evening(at(25, 9))).toBe(at(24, 18));
  expect(evening(at(25, 20))).toBe(at(24, 18));
  expect(evening(at(25, 1))).toBe(at(24, 18));
});

test("calls are exact while there are footprints, and by day before that", () => {
  const today = Math.floor(NOW / DAY) * DAY;
  const since = (today - 365 * DAY) / 1000;
  const d = unpack(
    {
      you: "ada",
      total: 1,
      since,
      tracksFrom: (today - 8 * DAY) / 1000,
      usual: 1,
      projects: [{ id: "p1", key: "github.com/a/one", name: "a/one" }],
      concepts: [],
      houses: [
        {
          id: "m",
          project: 0,
          title: "m",
          built: [since],
          calls: [300, 2, 365, 1],
        },
      ],
      visits: [
        { key: "s", project: 0, agent: "pi", at: today / 1000, stops: [0, 2] },
      ],
    },
    NOW,
  );
  const old = today - 65 * DAY + DAY / 2;
  expect(d.houses[0]?.calls).toEqual([old, old, today + 120_000]);
  expect(d.houses[0]).toMatchObject({ root: "m", project: "p1", mine: false });
});

test("a map with nothing on it still has a green to stand on", () => {
  const l = layOut(world([], { projects: [] }));
  expect(l.hamlets).toHaveLength(1);
  expect(l.plots).toEqual([]);
});

test("repos with the same name show their owners", () => {
  const p = (id: string, name: string) => ({ id, key: name, name });
  const l = layOut(
    world(
      [house(1), house(2, { project: "p2" }), house(3, { project: "p3" })],
      {
        projects: [p("p1", "a/api"), p("p2", "b/api"), p("p3", "b/web")],
      },
    ),
  );
  expect(l.hamlets.map((h) => h.name).sort()).toEqual([
    "a/api",
    "b/api",
    "web",
  ]);
});

test("a title is cut between whole characters, in any script", () => {
  expect(short("Use `pnpm`, not npm")).toBe("Use pnpm, not npm");
  expect(short("snake_case__names stay", 60)).toBe("snake_case__names stay");
  const emoji = short("🦀".repeat(60), 45);
  expect(encodeURIComponent(emoji)).toBeTruthy();
  expect(short("x".repeat(200), 40).length).toBeLessThanOrEqual(41);
});
