/**
 * What one prompt gets in pi, with the extension and the CLI library from source: a
 * search that outlasts the prompt's 2 seconds, and the other repos the session works in.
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
  writeFileSync(join(dir, "a.ts"), "");
  return dir;
}

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
type Search = { alsoProjects?: string[] };
type Results = { content: string; project?: string }[];

let cwd: string;
let entries: unknown[];
let branch: unknown[];
let searches: Search[];
/** The server and token each search was sent with. */
let askedAs: string[];
/** Set to hold every search until the test calls `answer`. */
let hold: boolean;
let answer: (results: Results) => Promise<void>;
let results: Results;
let on: Record<string, Handler>;
let sent: { content: string; opts: unknown }[];

beforeEach(async () => {
  cwd = repo("acme/home");
  entries = [];
  branch = [];
  searches = [];
  askedAs = [];
  hold = false;
  results = [];
  on = {};
  sent = [];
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
      init: { headers: { authorization: string }; body?: string },
    ) => {
      if (!init.body)
        return Promise.resolve(
          reply({ items: [{ content: "Given at the start" }] }),
        );
      searches.push(JSON.parse(init.body));
      askedAs.push(`${new URL(url).host} ${init.headers.authorization}`);
      if (!hold) return Promise.resolve(reply({ results }));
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
  hasUI: false,
  ui: {},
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
    expect(searches).toHaveLength(2);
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

  test("a prompt after a change of account or server asks as the new one", async () => {
    await fire("session_start");
    signIn("imp_b", "http://imp-b");
    await prompt();
    expect(askedAs).toEqual(["imp-b Bearer imp_b"]);
  });

  test("a prompt after a sign-out asks nothing", async () => {
    await fire("session_start");
    signIn();
    await prompt();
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

/** A tool call and its result, as pi keeps them. */
const ran = (name: string, args: object, result: object = {}) => {
  const id = Math.random().toString();
  return [
    {
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id, name, arguments: args }],
      },
    },
    {
      message: {
        role: "toolResult",
        toolCallId: id,
        isError: false,
        ...result,
      },
    },
  ];
};

describe("the other repos a session works in", () => {
  let other: string;
  beforeEach(() => {
    other = repo("client/app");
  });
  const searched = async (...calls: unknown[][]) => {
    branch = calls.flat();
    entries = branch;
    await prompt();
    return searches.at(-1)?.alsoProjects;
  };
  const OTHER = ["github.com/client/app"];

  test("a file read or edited there counts, also from a codemode script", async () => {
    await fire("session_start");
    const path = join(other, "a.ts");
    expect(await searched(ran("read", { path }))).toEqual(OTHER);
    expect(await searched(ran("edit", { path }))).toEqual(OTHER);
    const calls = [{ name: "read", status: "ok", arguments: { path } }];
    expect(
      await searched(ran("codemode", { code: "" }, { nestedCalls: { calls } })),
    ).toEqual(OTHER);
  });

  test("a folder whose repo was replaced counts as the repo it is now", async () => {
    await fire("session_start");
    const read = ran("read", { path: join(other, "a.ts") });
    expect(await searched(read)).toEqual(OTHER);
    const url = "git@github.com:rival/app.git";
    execFileSync("git", ["remote", "set-url", "origin", url], { cwd: other });
    expect(await searched(read)).toEqual(["github.com/rival/app"]);
  });

  test("commands, text that names it, failed calls and files that don't exist never do", async () => {
    await fire("session_start");
    const path = join(other, "a.ts");
    const failed = [{ name: "read", status: "error", arguments: { path } }];
    for (const call of [
      ran("bash", { command: `cd ${other} && ls` }),
      ran("bash", { command: `cd\n${other}; true` }),
      ran("bash", { command: `echo "cd ${other} && ls"` }),
      ran("bash", { command: `echo ${path}` }),
      ran("bash", { command: `cat ${path}; git -C ${other} log` }),
      ran("read", { path: join(other, "gone.ts") }),
      ran("read", { path: other }),
      ran("read", { path }, { isError: true }),
      ran("read", { path }).slice(0, 1),
      ran("codemode", { code: `tools.read({ path: "${path}" })` }),
      ran("codemode", { code: "" }, { nestedCalls: { calls: failed } }),
      [{ message: { role: "user", content: `look at ${path}` } }],
    ])
      expect({ call, also: await searched(call) }).toEqual({
        call,
        also: undefined,
      });
  });

  test("a branch the person left doesn't count", async () => {
    await fire("session_start");
    entries = ran("read", { path: join(other, "a.ts") });
    await prompt();
    expect(searches.at(-1)?.alsoProjects).toBeUndefined();
  });

  test("its memories name owner and repo", async () => {
    await fire("session_start");
    results = [
      { content: "Slots use a lock", project: "github.com/acme/home" },
      { content: "Tides use datum", project: "github.com/client/app" },
    ];
    branch = ran("read", { path: join(other, "a.ts") });
    entries = branch;
    expect(await prompt()).toContain(
      "\n- Slots use a lock\n- In client/app: Tides use datum",
    );
  });

  test("a memory of several lines stays one line under its label", async () => {
    await fire("session_start");
    results = [
      {
        content: "Tides use datum:\r\n- never mean sea level\n\n- see docs",
        project: "github.com/client/app",
      },
    ];
    branch = ran("read", { path: join(other, "a.ts") });
    expect((await prompt())?.split("\n").slice(-2)).toEqual([
      "Memories from Impression that match this prompt:",
      "- In client/app: Tides use datum: - never mean sea level - see docs",
    ]);
  });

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

  test("git that hangs there costs the prompt a moment, not its own repo's memories", async () => {
    await fire("session_start");
    results = [{ content: "Slots use a lock" }];
    branch = ran("read", { path: join(other, "a.ts") });
    entries = branch;
    hangGitIn(other);
    let got: string | undefined;
    expect(await took(async () => (got = await prompt()))).toBeLessThan(1500);
    expect(got).toContain("Slots use a lock");
    expect(searches.at(-1)?.alsoProjects).toBeUndefined();
  }, 10_000);

  test("git that hangs in the session's own repo stops at the same 2 seconds, in pi and in a hook", async () => {
    await fire("session_start");
    hangGitIn(cwd);
    expect(await took(() => prompt())).toBeLessThan(2500);
    const input = JSON.stringify({ cwd, prompt: PROMPT });
    const client = { get: async () => ({}), post: async () => ({}) };
    expect(
      await took(() => promptOutput("claude", input, client, {}, 500)),
    ).toBeLessThan(1000);
    expect(searches).toEqual([]);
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
