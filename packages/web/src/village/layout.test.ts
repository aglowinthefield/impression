import { expect, test } from "vitest";
import type { House, VillageData } from "./data";
import { layOut, route } from "./layout";
import { calls, evening, standing } from "./state";

const NOW = new Date(2026, 11, 25, 9).getTime();
const DAY = 86_400_000;

const house = (n: number, more: Partial<House> = {}): House => ({
  id: `m${n}`,
  root: `m${n}`,
  project: "p1",
  concept: null,
  scope: "team",
  mine: true,
  owner: "ada",
  agent: "pi",
  tags: [],
  versions: [
    { id: `m${n}`, text: `memory ${n}`, at: NOW - 200 * DAY, reason: "" },
  ],
  anchors: [],
  doubt: null,
  retired: null,
  tended: NOW - 200 * DAY,
  ...more,
});
const world = (
  houses: House[],
  more: Partial<VillageData> = {},
): VillageData => ({
  now: NOW,
  you: "ada",
  projects: [{ id: "p1", key: "github.com/a/one", name: "a/one", at: 0 }],
  concepts: [],
  houses,
  visits: [],
  ...more,
});
const lane = (id: string, project = "p1") => ({
  id,
  project,
  name: id,
  summary: "",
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
        { id: "p1", key: "github.com/a/one", name: "a/one", at: 0 },
        { id: "p2", key: "github.com/a/two", name: "a/two", at: 1 },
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
  const cover = (days: number) => standing(h, [NOW - days * DAY], NOW).cover;
  expect([1, 30, 60, 120].map(cover)).toEqual([0, 1, 2, 3]);
  // Saying it still holds clears it, whoever last called.
  expect(standing({ ...h, tended: NOW - DAY }, [], NOW).cover).toBe(0);
});

test("the slider shows a memory as it was", () => {
  const h = house(0, {
    versions: [
      { id: "old", text: "five", at: NOW - 100 * DAY, reason: "" },
      { id: "m0", text: "ten", at: NOW - 10 * DAY, reason: "It changed." },
    ],
    doubt: { says: "no", by: "bo", agent: null, at: NOW - 2 * DAY },
  });
  expect(standing(h, [], NOW - 101 * DAY).built).toBe(false);
  expect(standing(h, [], NOW - 50 * DAY)).toMatchObject({
    text: "five",
    doubted: false,
  });
  expect(standing(h, [], NOW)).toMatchObject({
    text: "ten",
    doubted: true,
    versions: 2,
  });
});

test("last evening began at six", () => {
  const at = (day: number, h: number) => new Date(2026, 11, day, h).getTime();
  expect(evening(at(25, 9))).toBe(at(24, 18));
  expect(evening(at(25, 20))).toBe(at(24, 18));
  expect(evening(at(25, 1))).toBe(at(24, 18));
});

test("each call counts for the house it was made at", () => {
  const visits = [
    {
      key: "s",
      project: "p1",
      agent: "pi",
      at: NOW,
      stops: [[1, 2]] as [number, number][],
    },
  ];
  expect(calls(world([house(0), house(1)], { visits }))).toEqual([
    [],
    [NOW + 120_000],
  ]);
});
