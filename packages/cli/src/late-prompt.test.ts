/**
 * The Claude Code hooks as real processes against a server whose search is slow the
 * first time: the prompt goes on, a detached search asks again, and the session's next
 * hook hands over what it found.
 */
import { execFile, execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

const FOUND = "Memories from Impression that match this prompt:";
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "imp-late-")));
const repo = (name: string) => {
  const dir = temp();
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync(
    "git",
    ["remote", "add", "origin", `git@github.com:acme/${name}.git`],
    { cwd: dir },
  );
  return dir;
};

let cwd: string;
let config: string;
let server: Server;
let asked: { query: string; session?: string; alsoProjects?: string[] }[];
let held: ServerResponse[];
/** Searches held open before the server answers at once. */
let slow: number;
let results: { content: string; project?: string }[];

beforeEach(async () => {
  cwd = repo("late");
  config = temp();
  asked = [];
  held = [];
  slow = 1;
  results = [{ content: "Slots use a lock" }];
  server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    asked.push(JSON.parse(body));
    if (asked.length <= slow) held.push(res);
    else res.end(JSON.stringify({ results }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
});
afterEach(() => {
  for (const r of held) r.destroy();
  server.close();
});

const BIN = new URL("./bin.ts", import.meta.url).pathname;
const hook = (sub: string, input: object = {}) =>
  new Promise<string | undefined>((resolve, reject) => {
    const { IMPRESSION_SESSION: _, ...env } = process.env;
    const child = execFile(
      process.execPath,
      [BIN, "hook", sub, "--agent", "claude"],
      {
        cwd,
        env: {
          ...env,
          // The detached search runs from source too.
          NODE_OPTIONS: `--import ${import.meta.resolve("tsx")}`,
          XDG_CONFIG_HOME: config,
          IMPRESSION_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          IMPRESSION_TOKEN: "imp_t",
        },
      },
      (err, out) =>
        err
          ? reject(err)
          : resolve(
              out
                ? JSON.parse(out).hookSpecificOutput?.additionalContext
                : undefined,
            ),
    );
    child.stdin?.end(JSON.stringify({ cwd, session_id: "s1", ...input }));
  });
const prompt = (text: string, input: object = {}) =>
  hook("prompt", { prompt: text, ...input });
const edit = (input: object = {}) =>
  hook("after-edit", {
    tool_input: { file_path: join(cwd, "a.ts") },
    ...input,
  });

const lateDir = () => join(config, "impression", "late");
/** The file with the detached search's answer, once it is there. */
async function found(): Promise<string> {
  for (let i = 0; i < 200; i++) {
    try {
      const name = readdirSync(lateDir()).find((n) => n.endsWith(".found"));
      if (name) return join(lateDir(), name);
    } catch {}
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("the detached search left nothing");
}

test("what a timed-out prompt missed comes after the next edit, once, in its own session", async () => {
  expect(await prompt("why did two people get one slot")).toBeUndefined();
  const file = await found();
  expect(asked.map((a) => [a.query, a.session])).toEqual([
    ["why did two people get one slot", "s1"],
    ["why did two people get one slot", "s1"],
  ]);
  expect(statSync(file).mode & 0o077).toBe(0);
  expect(await edit({ session_id: "s2" })).toBeUndefined();
  expect(await edit()).toBe(`${FOUND}\n- Slots use a lock`);
  expect(await edit()).toBeUndefined();
  // The edit itself asked the server nothing.
  expect(asked).toHaveLength(2);
  expect(readdirSync(lateDir())).toEqual([]);
}, 30_000);

test("without an edit it comes with the next prompt, each memory once", async () => {
  await prompt("why did two people get one slot");
  await found();
  results = [{ content: "Slots use a lock" }, { content: "Prices are in øre" }];
  expect(await prompt("and what does a slot cost")).toBe(
    `${FOUND}\n- Slots use a lock\n- Prices are in øre`,
  );
}, 30_000);

test("an answer nobody came for in ten minutes is dropped", async () => {
  await prompt("why did two people get one slot");
  const file = await found();
  const old = Date.now() / 1000 - 11 * 60;
  utimesSync(file, old, old);
  expect(await edit()).toBeUndefined();
  expect(readdirSync(lateDir())).toEqual([]);
}, 30_000);

test("both searches cover the repo the session last worked in, and its memories name it", async () => {
  const other = repo("other");
  const transcript = join(config, "t.jsonl");
  writeFileSync(
    transcript,
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            name: "Read",
            input: { file_path: join(other, "a.ts") },
          },
        ],
      },
    }),
  );
  results = [
    { content: "Slots use a lock", project: "github.com/acme/late" },
    { content: "Tides use datum", project: "github.com/acme/other" },
  ];
  await prompt("why is this a metre off", { transcript_path: transcript });
  await found();
  expect(asked.map((a) => a.alsoProjects)).toEqual([
    ["github.com/acme/other"],
    ["github.com/acme/other"],
  ]);
  expect(await edit()).toBe(
    `${FOUND}\n- Slots use a lock\n- In other: Tides use datum`,
  );
}, 30_000);
