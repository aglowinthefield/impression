import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../App";
import type { VillageMap, Words } from "./data";

const now = Math.floor(Date.now() / 1000);
const HOUR = 3600;
const LAST_EVENING = now - 7 * HOUR;
const FULL =
  "The poller asks twelve times a minute, <img src=x onerror=alert(1)> because the vendor bans anyone who asks more often. Raise it only after they agree in writing.";

let asked: { method: string; path: string; body?: unknown }[];
let map: VillageMap;
let words: Words;
const reads = () => asked.filter((a) => a.path === "/village").length;

beforeEach(() => {
  asked = [];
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
    scope: "team",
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
      if (method === "PUT") {
        delete map.houses[0]?.doubt;
        words = { ...words, doubt: null };
        return Response.json({});
      }
      const answers: Record<string, unknown> = {
        "/whoami": { name: "ada" },
        "/projects": { items: [] },
        "/setup": { name: "ada", memories: 2 },
        "/village": map,
        "/village/houses/m2": words,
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
    body: { stale: false },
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
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(reads()).toBe(1);
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(reads()).toBe(2);
  clock.mockRestore();
});
