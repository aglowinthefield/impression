/**
 * A search that outlasts the prompt's 2 seconds, with the pi extension and the CLI
 * library from source.
 */
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { saveConfig } from "@impression/shared";
import { promptOutput } from "./hook-run.js";

const PI = new URL("../../pi/impression.ts", import.meta.url).href;
const PROMPT = "why did two people get one slot";
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "imp-pi-")));
function repo(slug: string): string {
  const dir = temp();
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  git("init", "-q");
  git("remote", "add", "origin", `git@github.com:${slug}.git`);
  return dir;
}

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
type Results = { content: string }[];

let cwd: string;
let entries: unknown[];
let branch: unknown[];
/** The server and token each search was sent with. */
let askedAs: string[];
/** Whether each request, session start's too, would stop on its own. */
let limited: boolean[];
/** Set to hold every search until the test calls `answer`. */
let hold: boolean;
let answer: (results: Results) => Promise<void>;
let results: Results;
/** Matches the server left out of `results`, since session start gave them. */
let recalled: Results;
let mode: string | undefined;
let on: Record<string, Handler>;
let sent: { content: string; opts: unknown }[];
let hasUI: boolean;
/** What Impression shows in pi's footer now. */
let footer: string | undefined;
let broken: boolean;

beforeEach(async () => {
  cwd = repo("acme/home");
  entries = [];
  branch = [];
  askedAs = [];
  limited = [];
  hold = false;
  mode = "json";
  results = [];
  recalled = [];
  on = {};
  sent = [];
  hasUI = false;
  footer = undefined;
  broken = false;
  vi.stubEnv("XDG_CONFIG_HOME", temp());
  vi.stubEnv("IMPRESSION_URL", undefined);
  vi.stubEnv("IMPRESSION_TOKEN", undefined);
  signIn("imp_a");
  const lib = await import("./lib.js");
  const reply = (json: unknown) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(json),
  });
  vi.stubGlobal(
    "fetch",
    (
      url: string,
      init: {
        headers: { authorization: string };
        body?: string;
        signal?: AbortSignal;
      },
    ) => {
      limited.push(!!init.signal);
      if (!init.body)
        return Promise.resolve(
          reply({ items: [{ content: "Given at the start" }] }),
        );
      askedAs.push(`${new URL(url).host} ${init.headers.authorization}`);
      if (!hold)
        return Promise.resolve(
          reply({
            results,
            ...(JSON.parse(init.body).recall ? { recalled } : {}),
          }),
        );
      return new Promise((resolve) => {
        answer = async (r) => {
          resolve(reply({ results: r }));
          await new Promise((done) => setImmediate(done));
        };
      });
    },
  );
  const mod = await import(/* @vite-ignore */ PI);
  mod.default(
    {
      on: (name: string, fn: Handler) => (on[name] = fn),
      sendMessage: (m: { content: string }, opts: unknown) =>
        sent.push({ content: m.content, opts }),
    },
    {
      loadCli: async () => ({
        ...lib,
        startRecheck: () => {},
      }),
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
/** Saves a sign-in, as `impression login` does; without a token, a sign-out. */
const signIn = (token?: string, url = "http://imp") =>
  saveConfig({ url, token });

const ctx = () => ({
  cwd,
  mode,
  hasUI,
  ui: {
    notify: () => {},
    setStatus: (_key: string, text: string | undefined) => {
      if (broken) throw new Error("no footer");
      footer = text;
    },
  },
  sessionManager: {
    getEntries: () => entries,
    getBranch: () => branch,
    getSessionId: () => "s1",
  },
});
const fire = (name: string, event: object = {}) => on[name]?.(event, ctx());
const prompt = async (text = PROMPT) => {
  const r = await fire("before_agent_start", {
    prompt: text,
    messageType: "user",
  });
  return (r as { message?: { content: string } } | undefined)?.message?.content;
};

describe("a search that outlasts the prompt", () => {
  /** A session whose latest prompt went on without its answer. */
  async function late() {
    await fire("session_start");
    results = [{ content: "Given before" }];
    await prompt();
    hold = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const went = prompt();
    vi.advanceTimersByTime(2000);
    expect(await went).toBeUndefined();
    vi.useRealTimers();
  }

  test("its one request is used when it comes, without what was given before", async () => {
    await late();
    await answer([
      { content: "Given at the start" },
      { content: "Given before" },
      { content: "Slots use a lock" },
    ]);
    expect(sent).toEqual([
      {
        content:
          "Memories from Impression that match the prompt before this, found after it started:\n- Slots use a lock",
        // Recorded for the agent's next step; never makes it take one.
        opts: { triggerTurn: false },
      },
    ]);
    expect(askedAs).toHaveLength(2);
  });

  test.each<[string, () => unknown]>([
    ["a newer prompt", () => prompt("yes")],
    ["a message typed while the agent works", () => fire("input")],
    ["a move in /tree", () => fire("session_tree")],
    ["/new, /resume or /fork", () => fire("session_shutdown")],
    ["a session that starts in its place", () => fire("session_start")],
    ["a sign-out", () => signIn()],
    ["another account", () => signIn("imp_b")],
  ])("%s drops it", async (_name, happens) => {
    await late();
    await happens();
    await answer([{ content: "Slots use a lock" }]);
    expect(sent).toEqual([]);
  });

  test.each([
    ["`pi -p`", "print"],
    ["pi too old to say its mode", undefined],
  ])("%s drops it, or it would print no answer", async (_name, running) => {
    mode = running;
    await late();
    await answer([{ content: "Slots use a lock" }]);
    expect(sent).toEqual([]);
  });

  test("a prompt after a change of account or server asks as the new one", async () => {
    await fire("session_start");
    signIn("imp_b", "http://imp-b");
    // Nor does the first prompt carry what the last account was given.
    expect(await prompt()).toBeUndefined();
    expect(askedAs).toEqual(["imp-b Bearer imp_b"]);
  });

  test("a prompt after a sign-out asks nothing", async () => {
    await fire("session_start");
    signIn();
    expect(await prompt()).toBeUndefined();
    expect(askedAs).toEqual([]);
  });

  test("an answer in time is dropped too when the account changed meanwhile", async () => {
    await fire("session_start");
    await prompt();
    hold = true;
    const went = prompt();
    signIn("imp_b");
    await answer([{ content: "Slots use a lock" }]);
    expect(await went).toBeUndefined();
  });

  test("a resumed session isn't given again what its entries hold", async () => {
    entries = [
      { customType: "impression", content: "Found:\n- Slots use a lock" },
    ];
    branch = entries;
    await fire("session_start");
    results = [{ content: "Slots use a lock" }];
    expect(await prompt()).not.toContain("Slots use a lock");
  });
});

describe("the cloud in the footer", () => {
  const COUNT = "Impression: 2 memories in this session";
  beforeEach(async () => {
    hasUI = true;
    mode = "tui";
    await fire("session_start");
  });

  test("shows the matches and the best one until the agent is done", async () => {
    results = [{ content: "Slots use a lock." }];
    await prompt();
    expect(footer).toBe("☁ 1 · Slots use a lock…");
    await fire("agent_end");
    expect(footer).toBe(COUNT);
  });

  test("counts what session start gave, after what is new, and the agent isn't given it again", async () => {
    await prompt();
    recalled = [{ content: "Given at the start" }];
    expect(await prompt()).toBeUndefined();
    expect(footer).toBe("☁ 1 · Given at the start…");
    results = [{ content: "New" }];
    expect(await prompt()).not.toContain("Given at the start");
    expect(footer).toBe("☁ 2 · New…");
    results = [{ content: "New" }, { content: "Newer" }];
    await prompt();
    expect(footer).toBe("☁ 3 · Newer…");
  });

  test("stays away when the next prompt matches nothing", async () => {
    results = [{ content: "Slots use a lock" }];
    await prompt();
    expect(footer).toContain("☁");
    results = [];
    await prompt();
    expect(footer).toBe(COUNT);
  });

  test("that can't be drawn still lets the agent have the memory", async () => {
    results = [{ content: "Slots use a lock" }];
    broken = true;
    expect(await prompt()).toContain("Slots use a lock");
  });

  test("trails off in a long memory, on one line without control characters", async () => {
    results = [{ content: `\u001b[31mred\t${"語".repeat(80)}` }];
    await prompt();
    expect(footer).toBe(`☁ 1 · [31mred ${"語".repeat(52)}…`);
  });

  test.each([
    ["while the agent works", false, "☁ 1 · Slots use a lock…"],
    ["after it is done", true, COUNT],
  ])("an answer that comes late, %s", async (_name, done, shown) => {
    hold = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const went = prompt();
    vi.advanceTimersByTime(2000);
    await went;
    vi.useRealTimers();
    if (done) await fire("agent_end");
    await answer([{ content: "Slots use a lock" }]);
    expect(footer).toBe(shown);
  });
});

test.each([
  ["print", true],
  ["json", false],
])("in mode %s, requests that stop on their own: %s", async (m, stop) => {
  mode = m;
  await fire("session_start");
  await prompt();
  expect(limited).toEqual([stop, stop]);
});

describe("git that hangs", () => {
  /** A git that never answers in `dir`. */
  const hangGitIn = (dir: string) => {
    const real = execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    const bin = temp();
    const body = `#!/bin/sh\ncase "$(pwd -P)" in ${dir}) exec sleep 20;; esac\nexec ${real} "$@"\n`;
    writeFileSync(join(bin, "git"), body);
    chmodSync(join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
  };
  const took = async (work: () => Promise<unknown>) => {
    const from = performance.now();
    await work();
    return performance.now() - from;
  };

  test("stops at the same 2 seconds, in pi and in a hook", async () => {
    await fire("session_start");
    hangGitIn(cwd);
    expect(await took(() => prompt())).toBeLessThan(2500);
    const input = JSON.stringify({ cwd, prompt: PROMPT });
    const client = { get: async () => ({}), post: async () => ({}) };
    expect(
      await took(() => promptOutput("claude", input, client, {}, 500)),
    ).toBeLessThan(1000);
    expect(askedAs).toEqual([]);
  }, 10_000);
});

test("a hook whose search is slow asks once, leaves nothing running and touches no file", async () => {
  let asked = 0;
  const server = createServer(() => asked++).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  // What an earlier version would have cleaned up: someone's old file behind a link.
  const home = temp();
  const theirs = temp();
  const old = join(theirs, "old.txt");
  writeFileSync(old, "");
  utimesSync(old, 1, 1);
  mkdirSync(join(home, "impression"));
  symlinkSync(theirs, join(home, "impression", "late"));
  await new Promise<void>((resolve) => {
    const child = execFile(
      process.execPath,
      [
        new URL("./bin.ts", import.meta.url).pathname,
        "hook",
        "prompt",
        "--agent",
        "claude",
      ],
      {
        cwd,
        env: {
          ...process.env,
          NODE_OPTIONS: `--import ${import.meta.resolve("tsx")}`,
          XDG_CONFIG_HOME: home,
          IMPRESSION_SESSION: "",
          IMPRESSION_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          IMPRESSION_TOKEN: "imp_t",
        },
      },
      () => resolve(),
    );
    child.stdin?.end(JSON.stringify({ cwd, session_id: "s1", prompt: PROMPT }));
  });
  // Long enough for a second process to start and ask.
  await new Promise((r) => setTimeout(r, 1500));
  server.closeAllConnections();
  server.close();
  expect(asked).toBe(1);
  expect(existsSync(old)).toBe(true);
  expect(readdirSync(theirs)).toEqual(["old.txt"]);
}, 15_000);
