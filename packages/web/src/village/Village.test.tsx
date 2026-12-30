import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../App";
import { unpack, type VillageMap, type Words } from "./data";
import { houseBox } from "./draw";
import { layOut } from "./layout";
import { birdAt, signPlaces } from "./MapView";
import { paletteFor } from "./palette";
import { standing } from "./state";

const now = Math.floor(Date.now() / 1000);
const HOUR = 3600;
const LAST_EVENING = now - 7 * HOUR;
const FULL =
  "The poller asks twelve times a minute, <img src=x onerror=alert(1)> because the vendor bans anyone who asks more often. Raise it only after they agree in writing.";

let asked: { method: string; path: string; body?: unknown }[];
let map: VillageMap;
let words: Words;
/** Paths the server refuses, with the status and its words. */
let refuse: Record<string, [status: number, error: string]>;
let results: { id: string }[];
let summary: string;
const reads = () => asked.filter((a) => a.path === "/village").length;

beforeEach(() => {
  asked = [];
  refuse = {};
  results = [];
  summary = "";
  map = {
    you: "ada",
    total: 2,
    since: now - 365 * 24 * HOUR,
    tracksFrom: now - 8 * 24 * HOUR,
    usual: 1,
    projects: [{ id: "p1", key: "github.com/acme/quay", name: "acme/quay" }],
    concepts: [
      { id: "c1", project: 0, name: "Polling", at: LAST_EVENING - HOUR * 99 },
    ],
    houses: [
      {
        id: "m2",
        root: "m1",
        project: 0,
        concept: 0,
        title: FULL.slice(0, 84),
        mine: true,
        built: [now - 90 * 24 * HOUR, now - 9 * 24 * HOUR],
        doubt: { by: "bo", at: now - 30 * HOUR },
      },
      {
        id: "m3",
        project: 0,
        title: "Deploy from main.",
        built: [now - 90 * 24 * HOUR],
      },
    ],
    visits: [],
  };
  words = {
    owner: "ada",
    agent: "pi",
    versions: [
      {
        text: "The poller asks as often as it likes.",
        at: now - 90 * 24 * HOUR,
        reason: "",
      },
      { text: FULL, at: now - 9 * 24 * HOUR, reason: "The vendor banned us." },
    ],
    anchors: [{ path: "src/poll.ts", symbol: "EVERY" }],
    doubt: {
      says: "The limit went up.",
      by: "bo",
      agent: null,
      at: now - 30 * HOUR,
    },
    objection: null,
    retired: null,
    together: [],
  };
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("impression.token", "imp_ok");
  history.replaceState(null, "", "/");
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduced-motion"),
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private seen: () => void) {}
      observe() {
        this.seen();
      }
      disconnect() {}
    },
  );
  // jsdom measures nothing and draws nothing; the map only needs to be somewhere.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  // It has no layout either: what is let go is let go on the map.
  document.elementFromPoint = () => document.querySelector(".land canvas");
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const path = url.replace("/api", "");
      const method = init.method ?? "GET";
      asked.push({
        method,
        path,
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      const no = refuse[path];
      if (no) return Response.json({ error: no[1] }, { status: no[0] });
      if (method === "PATCH" || method === "DELETE") return Response.json({});
      if (method === "PUT") {
        delete map.houses[0]?.doubt;
        delete map.houses[0]?.objects;
        words = { ...words, doubt: null, objection: null };
        return Response.json({});
      }
      const answers: Record<string, unknown> = {
        "/whoami": { name: "ada" },
        "/projects": { items: [] },
        "/setup": { name: "ada", memories: 2 },
        "/search": { results },
        "/village": map,
        "/village/houses/m2": words,
        "/village/lanes/c1": { summary },
      };
      return path in answers
        ? Response.json(answers[path])
        : Response.json({ error: "not found" }, { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("open the map, choose a disputed house, read it and say it is right", async () => {
  render(<App />);
  const row = await screen.findByRole("button", { name: /^The poller asks/ });
  // Nothing beyond the title is fetched until a door opens.
  expect(asked.some((a) => a.path.startsWith("/village/houses"))).toBe(false);
  fireEvent.click(row);

  expect(
    await screen.findByText(/only after they agree in writing/),
  ).toBeTruthy();
  expect(location.search).toBe("?house=m1");
  expect(screen.getByText("The limit went up.")).toBeTruthy();
  expect(
    screen.getByText("The poller asks as often as it likes."),
  ).toBeTruthy();
  expect(screen.getByText("src/poll.ts#EVERY")).toBeTruthy();
  // HTML in a memory is words, never elements.
  expect(document.querySelector(".says img")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "The memory is right" }));
  await screen.findByRole("button", { name: "Still true" });
  expect(asked).toContainEqual({
    method: "PUT",
    path: "/memories/m2/staleness",
    body: { stale: false, objection: null },
  });
  expect(screen.queryByText("The limit went up.")).toBeNull();
  expect(location.search).toBe("?house=m1");
});

test("arrow keys on the map open a house, and Escape closes it", async () => {
  render(<App />);
  const land = await screen.findByRole("application");
  fireEvent.keyDown(land, { key: "ArrowRight" });
  await waitFor(() => expect(location.search).toMatch(/house=m[13]/));
  expect(document.querySelector("article.house")).toBeTruthy();
  fireEvent.keyDown(land, { key: "Escape" });
  expect(location.search).toBe("");
});

test("Escape goes back from a house to the search results before clearing the search", async () => {
  results = [{ id: "m2" }];
  render(<App />);
  const box = await screen.findByLabelText("Search memories");
  box.focus();
  fireEvent.change(box, { target: { value: "poller" } });
  await screen.findByText("1 house");
  fireEvent.keyDown(box, { key: "Enter" });
  expect(location.search).toBe("?house=m1");
  fireEvent.keyDown(box, { key: "Escape" });
  expect(location.search).toBe("");
  expect(screen.getByText("1 house")).toBeTruthy();
  expect(box).toHaveProperty("value", "poller");
  expect(document.activeElement).toBe(box);
  fireEvent.keyDown(box, { key: "Escape" });
  expect(box).toHaveProperty("value", "");
});

test("every house can be reached through the list, without the map", async () => {
  render(<App />);
  const list = await screen.findByRole("complementary");
  const press = (name: RegExp) => {
    const b = [...list.querySelectorAll("button")].find((x) =>
      name.test(x.textContent ?? ""),
    );
    expect(b).toBeTruthy();
    fireEvent.click(b as HTMLButtonElement);
  };
  press(/^quay/);
  press(/^The outskirts/);
  press(/^Deploy from main/);
  expect(location.search).toBe("?house=m3");
});

test("a link to a house you can't see says so", async () => {
  history.replaceState(null, "", "/village?house=nobody");
  render(<App />);
  expect(await screen.findByText(/isn't on your map/)).toBeTruthy();
});

test("a full map says how many it leaves out", async () => {
  map.total = 5200;
  render(<App />);
  expect((await screen.findByText(/has room for/)).textContent).toMatch(
    /2 of 5,200 memories/,
  );
});

test("the map is read again on return after a while, and never while hidden", async () => {
  render(<App />);
  await screen.findByRole("application");
  expect(reads()).toBe(1);
  const hidden = vi.spyOn(document, "hidden", "get");
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(reads()).toBe(1);
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(reads()).toBe(2);
});

/** Comes back to the tab after a while, so the map is read again. */
const comeBack = async () => {
  const before = reads();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(reads()).toBe(before + 1));
};

test("a refused map takes every memory off the page", async () => {
  render(<App />);
  await screen.findByRole("button", { name: /^The poller asks/ });
  refuse["/village"] = [403, "no"];
  await comeBack();
  expect((await screen.findByRole("alert")).textContent).toMatch(/didn't load/);
  expect(screen.queryByRole("application")).toBeNull();
  expect(document.body.textContent).not.toMatch(/poller/);
});

test("a token that has ended goes back to sign-in at once", async () => {
  render(<App />);
  await screen.findByRole("application");
  refuse["/village"] = [401, "invalid token"];
  await comeBack();
  expect(await screen.findByLabelText("API token")).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/poller/);
});

test("when the server is only away, the map stays and says it may be old", async () => {
  render(<App />);
  const row = await screen.findByRole("button", { name: /^The poller asks/ });
  refuse["/village"] = [500, "oops"];
  await comeBack();
  expect((await screen.findByRole("alert")).textContent).toMatch(/may be old/);
  expect(row.isConnected).toBe(true);
});

test("another account in another tab replaces the page, and a late answer to the first is dropped", async () => {
  const answer = vi.mocked(fetch).getMockImplementation() as typeof fetch;
  const first = map;
  let late: (() => void) | undefined;
  render(<App />);
  await screen.findByRole("button", { name: /^The poller asks/ });
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const { authorization } = (init as RequestInit).headers as Record<
      string,
      string
    >;
    if (url === "/api/village" && authorization === "Bearer imp_ok") {
      asked.push({ method: "GET", path: "/village" });
      await new Promise<void>((go) => {
        late = go;
      });
      return Response.json(first);
    }
    return answer(url, init);
  });
  await comeBack();
  map = { ...map, you: "bo", total: 0, houses: [], concepts: [], projects: [] };
  localStorage.setItem("impression.token", "imp_bo");
  window.dispatchEvent(new StorageEvent("storage"));
  expect(await screen.findByText("Room to settle")).toBeTruthy();
  late?.();
  await new Promise((r) => setTimeout(r, 20));
  expect(document.body.textContent).not.toMatch(/poller/);
});

test("a memory you may no longer read loses its words", async () => {
  history.replaceState(null, "", "/?house=m1");
  render(<App />);
  await screen.findByText(/only after they agree in writing/);
  refuse["/village/houses/m2"] = [404, "not found"];
  await comeBack();
  expect((await screen.findByRole("alert")).textContent).toMatch(
    /isn't here any more/,
  );
  expect(document.querySelector("article")?.textContent).not.toMatch(/poller/);
  // The map still has its title, so it is read again too, and once is enough.
  await waitFor(() => expect(reads()).toBe(3));
  await new Promise((r) => setTimeout(r, 20));
  expect(reads()).toBe(3);
});

const object = (mine: boolean) => {
  const house = map.houses[0] as VillageMap["houses"][number];
  delete house.doubt;
  if (!mine) delete house.mine;
  house.objects = now - 30 * HOUR;
  words = {
    ...words,
    owner: mine ? "ada" : "bo",
    doubt: null,
    objection: { says: "The code polls 40 times.", at: now - 30 * HOUR },
  };
};

test.each([
  ["The memory is right", "PUT", "/memories/m2/staleness"],
  ["The change was meant", "DELETE", "/memories/m2"],
])(
  "the author settles an objection in one step: %s",
  async (name, method, path) => {
    object(true);
    render(<App />);
    await screen.findByText("One memory objects to the code");
    fireEvent.click(screen.getByRole("button", { name: /^The poller asks/ }));
    expect(await screen.findByText("The code polls 40 times.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Still true" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name }));
    await waitFor(() =>
      expect(asked.some((a) => a.method === method && a.path === path)).toBe(
        true,
      ),
    );
  },
);

test("a teammate reads the objection but can't settle it", async () => {
  object(false);
  history.replaceState(null, "", "/?house=m1");
  render(<App />);
  expect(await screen.findByText("The code polls 40 times.")).toBeTruthy();
  expect(screen.getByText(/Only bo can settle it/)).toBeTruthy();
  for (const name of [
    "The memory is right",
    "The change was meant",
    "Still true",
  ])
    expect(screen.queryByRole("button", { name })).toBeNull();
});

test("an objection the map hasn't heard of still shows before it can be settled", async () => {
  object(true);
  delete map.houses[0]?.objects;
  history.replaceState(null, "", "/?house=m1");
  render(<App />);
  expect(await screen.findByText("The code polls 40 times.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Still true" })).toBeNull();
});

test("a rewrite never overwrites somebody else's, and keeps the draft", async () => {
  history.replaceState(null, "", "/?house=m1");
  render(<App />);
  await screen.findByText(/only after they agree in writing/);
  const said = "this memory changed since you opened it, so nothing was saved";
  refuse["/memories/m2"] = [409, said];
  fireEvent.click(screen.getByRole("button", { name: "Rewrite" }));
  const box = screen.getByLabelText("What it should say");
  fireEvent.change(box, { target: { value: "Ask less often." } });
  // Somebody else's wording arrives while the draft is open.
  words = {
    ...words,
    versions: [{ text: "Newer words.", at: now, reason: "" }],
  };
  await comeBack();
  await screen.findByText("Newer words.");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect((await screen.findByRole("alert")).textContent).toBe(said);
  expect(asked.find((a) => a.method === "PATCH")?.body).toEqual({
    content: "Ask less often.",
    expectedContent: FULL,
  });
  expect(
    (screen.getByLabelText("What it should say") as HTMLTextAreaElement).value,
  ).toBe("Ask less often.");
});

test("an objection that arrived since is shown, not settled", async () => {
  history.replaceState(null, "", "/?house=m1");
  delete map.houses[0]?.doubt;
  words = { ...words, doubt: null };
  render(<App />);
  const right = await screen.findByRole("button", { name: "Still true" });
  await waitFor(() => expect(right).toHaveProperty("disabled", false));
  object(true);
  refuse["/memories/m2/staleness"] = [409, "the objection changed"];
  fireEvent.click(right);
  expect(await screen.findByText("The code polls 40 times.")).toBeTruthy();
  expect(screen.getByText("the objection changed")).toBeTruthy();
  expect(asked.find((a) => a.method === "PUT")?.body).toEqual({
    stale: false,
    objection: null,
  });
  // Now it is in front of them, so the next answer names it.
  delete refuse["/memories/m2/staleness"];
  const settle = screen.getByRole("button", { name: "The memory is right" });
  await waitFor(() => expect(settle).toHaveProperty("disabled", false));
  fireEvent.click(settle);
  await waitFor(() =>
    expect(asked.findLast((a) => a.method === "PUT")?.body).toEqual({
      stale: false,
      objection: "The code polls 40 times.",
    }),
  );
});

test.each([403, 404])(
  "a change refused with %s takes what you may no longer see off the page",
  async (status) => {
    history.replaceState(null, "", "/?house=m1");
    render(<App />);
    const right = await screen.findByRole("button", {
      name: "The memory is right",
    });
    await waitFor(() => expect(right).toHaveProperty("disabled", false));
    map = { ...map, total: 1, houses: map.houses.slice(1) };
    refuse["/memories/m2/staleness"] = [status, "no"];
    fireEvent.click(right);
    expect(await screen.findByText(/isn't on your map/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/poller/);
  },
);

/** Walks from the letter to the lane called Polling. */
const openLane = async () => {
  render(<App />);
  const [village] = await screen.findAllByRole("button", { name: /^quay/ });
  fireEvent.click(village as HTMLElement);
  const [lane] = await screen.findAllByRole("button", { name: /^Polling/ });
  fireEvent.click(lane as HTMLElement);
};

test("a lane's summary is read again with the map", async () => {
  summary = "How often we ask.";
  await openLane();
  await screen.findByText("How often we ask.");
  summary = "Ask less.";
  await comeBack();
  expect(await screen.findByText("Ask less.")).toBeTruthy();
});

test("a refused lane has the map read again, once", async () => {
  refuse["/village/lanes/c1"] = [404, "not found"];
  await openLane();
  await waitFor(() => expect(reads()).toBe(2));
  await new Promise((r) => setTimeout(r, 20));
  expect(reads()).toBe(2);
});

test("a match that leaves the map leaves the results, and no other takes its place", async () => {
  results = [{ id: "m3" }];
  render(<App />);
  const box = await screen.findByLabelText("Search memories");
  fireEvent.change(box, { target: { value: "deploy" } });
  await screen.findByText("1 house");
  // It was the last house; then a different one is last.
  map = { ...map, total: 1, houses: map.houses.slice(0, 1) };
  results = [];
  await comeBack();
  await screen.findByText("Nothing about “deploy”");
  expect(document.querySelector(".indoors .rows")?.childElementCount).toBe(0);
});

test("what is behind the robin's words doesn't answer the mouse", async () => {
  render(<App />);
  const land = await screen.findByRole("application");
  const caption = () => land.querySelector(".caption");
  let over = { clientX: 0, clientY: 0, pointerType: "mouse" };
  for (let x = -450; x < 450 && !caption(); x += 20)
    for (let y = -300; y < 300 && !caption(); y += 20) {
      over = { ...over, clientX: x, clientY: y };
      fireEvent.pointerMove(land, over);
    }
  expect(caption()).toBeTruthy();
  fireEvent.pointerMove(screen.getByText(/Bo says this is wrong/), over);
  expect(caption()).toBeNull();
  fireEvent.pointerMove(land, over);
  expect(caption()).toBeTruthy();
});

test("a lane's sign covers no house or flag", () => {
  const house = map.houses[0] as VillageMap["houses"][number];
  map.houses = Array.from({ length: 40 }, (_, i) => ({
    ...house,
    id: `h${i}`,
    root: `h${i}`,
    concept: i % 4,
  }));
  map.concepts = [0, 1, 2, 3].map((i) => ({
    id: `c${i}`,
    project: 0,
    name: "Alerts",
    at: 0,
  }));
  const data = unpack(map, now * 1000);
  const layout = layOut(data);
  const signs = document.createElement("div");
  const lanes = layout.hamlets.flatMap((v) => v.lanes);
  for (const l of lanes) {
    const s = document.createElement("button");
    Object.assign(s.dataset, { x: l.sign.x, y: l.sign.y, turn: 0 });
    signs.append(s);
  }
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(60);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(22);
  const scene = {
    layout,
    houses: data.houses,
    standings: data.houses.map((h) => standing(h, data.now)),
    trails: [],
    palette: paletteFor(data.now, true),
    found: null,
    rise: () => 1,
  };
  let free = 0;
  for (const z of [0.7, 1, 1.7]) {
    for (const q of signPlaces(signs, scene, z)) {
      if (!q.free) continue;
      free++;
      layout.plots.forEach((p, i) => {
        const b = houseBox(
          data.houses[i] as (typeof data.houses)[number],
          scene.standings[i] as (typeof scene.standings)[number],
          p,
        );
        const beside = q.x + 30 <= b.x0 * z || q.x - 30 >= b.x1 * z;
        const below = q.y - 11 >= b.y1 * z;
        // Clear of the flag as well.
        const above = q.y + 11 <= (p.y - 22) * z - 17;
        expect(beside || below || above).toBe(true);
      });
    }
  }
  expect(free).toBeGreaterThan(0);
  // Bigger than any gap there is, so it waits until there is room.
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(9000);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(9000);
  expect(signPlaces(signs, scene, 1).some((q) => q.free)).toBe(false);
});

test("the robin's words keep off names, and sliding the view measures no sign again", async () => {
  const ink: unknown = new Proxy(() => ink, {
    get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : ink),
    set: () => true,
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    ink as null,
  );
  vi.stubGlobal("Path2D", class {});
  const measured = vi
    .spyOn(HTMLElement.prototype, "offsetWidth", "get")
    .mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(50);
  // The whole of a village above her words and one name across the way.
  localStorage.setItem(
    "impression.village.camera",
    JSON.stringify({ x: 0, y: 0, z: 0.5 }),
  );
  render(<App />);
  const words = await screen.findByText(/Bo says this is wrong/);
  const name = await waitFor(() => {
    const el = document.querySelector<HTMLElement>(".village-name");
    expect(el?.style.transform).toBeTruthy();
    expect(words.style.transform).toBeTruthy();
    return el as HTMLElement;
  });
  const spot = (el: HTMLElement) =>
    (el.style.transform.match(/-?\d+/g) ?? []).map(Number) as [number, number];
  const [nx, ny] = spot(name);
  const [x, y] = spot(words);
  expect(name.style.visibility).toBe("");
  expect(
    x >= nx + 100 || x + 200 <= nx - 100 || y >= ny + 25 || y + 50 <= ny - 25,
  ).toBe(true);

  const signs = () =>
    measured.mock.contexts.filter((el) =>
      (el as HTMLElement).matches("[data-x]"),
    ).length;
  const before = signs();
  const land = screen.getByRole("application");
  const at = { pointerId: 1, clientX: 0, clientY: 0 };
  land.setPointerCapture = () => {};
  fireEvent.pointerDown(land, at);
  fireEvent.pointerMove(land, { ...at, clientX: 40 });
  await waitFor(() => expect(spot(name)[0]).toBe(nx + 40));
  expect(signs()).toBe(before);
});

test("a press let go on the robin's words picks nothing behind them", async () => {
  render(<App />);
  const land = await screen.findByRole("application");
  land.setPointerCapture = () => {};
  const over = { pointerId: 1, clientX: 0, clientY: 0, pointerType: "mouse" };
  for (let x = -450; x < 450 && !land.querySelector(".caption"); x += 20)
    for (let y = -300; y < 300 && !land.querySelector(".caption"); y += 20)
      fireEvent.pointerMove(
        land,
        Object.assign(over, { clientX: x, clientY: y }),
      );
  const words = screen.getByText(/Bo says this is wrong/);
  const onMap = document.elementFromPoint;
  document.elementFromPoint = () => words;
  fireEvent.pointerDown(land, over);
  fireEvent.pointerUp(land, over);
  expect(location.search).toBe("");
  document.elementFromPoint = onMap;
  fireEvent.pointerDown(land, over);
  fireEvent.pointerUp(land, over);
  expect(location.search).toContain("house=");
});

test("the panel says why the cat sleeps where it does", async () => {
  const [first] = map.houses;
  if (first) first.calls = [364, 2];
  history.replaceState(null, "", "/?house=m1");
  render(<App />);
  expect(await screen.findByText(/the one they used most/)).toBeTruthy();
  cleanup();
  if (map.houses[1]) map.houses[1].calls = [364, 2];
  render(<App />);
  expect(
    await screen.findByText(/one of the most used this week/),
  ).toBeTruthy();
});

test("with reduced motion the robin is there at once", () => {
  const to = { x: 10, y: 20 };
  const bird = { at: to, from: to, to, since: 0 };
  expect(birdAt(bird, 300, false).flying).toBe(true);
  expect(birdAt(bird, 300, true)).toEqual({ at: to, flying: false });
});

test("a crowded map slides its picture only while that covers half the view", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("Path2D", class {});
  let clock = 1000;
  let frames: FrameRequestCallback[] = [];
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) =>
    frames.push(f),
  );
  vi.stubGlobal("cancelAnimationFrame", () => {});
  /** How much of the land each frame's slid picture covered. */
  let slides: number[] = [];
  /** Lines drawn on the land itself. */
  let strokes = 0;
  const inks = new WeakMap<HTMLCanvasElement, unknown>();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    function (this: HTMLCanvasElement) {
      if (inks.has(this)) return inks.get(this) as null;
      // Looked up once: thousands of lines are drawn, and each lookup is slow.
      const isLand = this === document.querySelector(".land canvas");
      const known: Record<string, unknown> = {
        canvas: this,
        stroke: () => {
          if (isLand) strokes++;
        },
        drawImage: (_: unknown, x: number, y: number, w = 0, h = 0) => {
          if (!isLand) return;
          const over = (at: number, size: number, all: number) =>
            Math.max(0, Math.min(all, at + size) - Math.max(0, at)) / all;
          slides.push(over(x, w, this.width) * over(y, h, this.height));
        },
      };
      const ink = new Proxy(known, {
        get: (o, k: string) => o[k] ?? (() => {}),
        set: () => true,
      });
      inks.set(this, ink);
      return ink as unknown as null;
    },
  );
  const run = (ms: number) => {
    slides = [];
    strokes = 0;
    for (const end = clock + ms; clock < end;) {
      clock += 16;
      const due = frames;
      frames = [];
      for (const f of due) f(clock);
    }
  };

  map.projects = [0, 1, 2, 3, 4].map((i) => ({
    id: `p${i}`,
    key: `github.com/acme/v${i}`,
    name: `acme/v${i}`,
  }));
  map.concepts = Array.from({ length: 50 }, (_, i) => ({
    id: `c${i}`,
    project: i % 5,
    name: `Topic ${i}`,
    at: 0,
  }));
  map.houses = Array.from({ length: 1000 }, (_, i) => ({
    id: `h${i}`,
    project: i % 5,
    concept: i % 50,
    title: `Memory ${i}`,
    mine: true,
    built: [now - 90 * 24 * HOUR],
    // The robin's house, in another village from the one that is opened.
    ...(i === 999 ? { doubt: { by: "bo", at: now - 30 * HOUR } } : {}),
  }));
  history.replaceState(null, "", "/?house=h0");
  render(<App />);
  const land = await screen.findByRole("application");
  // The walk to a linked house starts a moment after the map is up.
  // Not Testing Library's waitFor: that runs again on each change this makes.
  await vi.waitFor(() => {
    run(1000);
    expect(land.querySelector(".signs")).toHaveProperty(
      "dataset.height",
      "low",
    );
  });

  fireEvent.click(screen.getByTitle("Whole valley (0)"));
  run(1000);
  expect(slides.length).toBeGreaterThan(10);
  expect(Math.min(...slides)).toBeGreaterThanOrEqual(0.5);

  fireEvent.keyDown(document.body, { key: "r" });
  expect(location.search).toBe("?house=h999");
  run(1000);
  expect(slides.length).toBeGreaterThan(10);
  expect(Math.min(...slides)).toBeGreaterThanOrEqual(0.5);

  // A short drag draws nothing again until it rests.
  fireEvent.click(screen.getByTitle("Whole valley (0)"));
  run(1000);
  const at = { pointerId: 1, clientX: 0, clientY: 0 };
  land.setPointerCapture = () => {};
  fireEvent.pointerDown(land, at);
  fireEvent.pointerMove(land, { ...at, clientX: 40 });
  run(100);
  expect(slides.length).toBeGreaterThan(0);
  expect(strokes).toBe(0);
  run(200);
  expect(strokes).toBeGreaterThan(0);
});
