/** The line that tells the person their agents have had no memories for a while. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApiClient, createClient } from "@impression/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Agent } from "./hook-io.js";
import { promptOutput, sessionStartOutput } from "./hook-run.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LINE = JSON.stringify({
  systemMessage:
    "Impression hasn't loaded any memories for over an hour. To see why, run: npx @aglowinthefield/impression status",
});

const cwd = mkdtempSync(join(tmpdir(), "imp-outage-"));
const answers = (status: number, url = "http://imp", token = "imp_t") =>
  createClient(url, token, async () => new Response("{}", { status }));
const down = createClient("http://imp", "imp_t", async () => {
  throw new TypeError("fetch failed");
});
const up: ApiClient = {
  get: async () => ({ items: [{ content: "Use pnpm" }] }),
  post: async () => ({ results: [] }),
};
const start = (client: ApiClient = down, agent: Agent = "claude") =>
  sessionStartOutput(agent, { cwd }, client, { url: "http://imp" });
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  // One machine per test, with a person at it even when an agent runs the tests.
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "imp-outage-cfg-")));
  vi.stubEnv("IMPRESSION_SESSION", undefined);
  vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test("shown once a day, after an hour of failed session starts, and only to the person", async () => {
  expect(await start()).toBeNull();
  pass(59 * MINUTE);
  expect(await start()).toBeNull();
  pass(2 * MINUTE);
  expect(await start()).toBe(LINE);
  expect(await start(down, "codex")).toBeNull();
  pass(23 * HOUR);
  expect(await start()).toBeNull();
  pass(2 * HOUR);
  expect(await start(down, "codex")).toBe(LINE);
});

test.each<[string, () => Promise<unknown>]>([
  ["session start", () => start(up)],
  [
    "prompt",
    () => promptOutput("gemini", JSON.stringify({ cwd, prompt: "x" }), up, {}),
  ],
])(
  "a %s that gets an answer starts the hour again",
  async (_name, answered) => {
    await start();
    pass(2 * HOUR);
    await answered();
    expect(await start()).toBeNull();
    pass(2 * HOUR);
    expect(await start()).toBe(LINE);
  },
);

test("a server error counts, and other trouble doesn't", async () => {
  await start(answers(503));
  pass(2 * HOUR);
  // Local trouble: says nothing about the server, so the hour runs on.
  expect(await start(answers(200, "imp"))).toBeNull();
  expect(await start(answers(200, "localhost:3000"))).toBeNull();
  expect(await start(answers(200, "http://imp", "imp\nt"))).toBeNull();
  expect(await start(answers(503))).toBe(LINE);
});

test.each([400, 401, 429])("a %d is an answer", async (status) => {
  await start();
  pass(2 * HOUR);
  expect(await start(answers(status))).toBeNull();
  expect(await start()).toBeNull();
});

test.each(["", "garbage", "-5", "9999999999999"])(
  "a state file holding %j is replaced",
  async (text) => {
    const dir = join(process.env.XDG_CONFIG_HOME as string, "impression");
    mkdirSync(dir);
    writeFileSync(join(dir, "failing-since"), text);
    expect(await start()).toBeNull();
    pass(2 * HOUR);
    expect(await start()).toBe(LINE);
  },
);

test.each<[string, Agent, Record<string, string>]>([
  ["an agent that can't show it", "gemini", {}],
  ["a pi subagent", "claude", { PI_SUBAGENT_CHILD: "1" }],
  ["an agent another tool started", "codex", { IMPRESSION_SESSION: "read" }],
])(
  "%s stays quiet and leaves the line for the person",
  async (_n, agent, env) => {
    await start();
    pass(2 * HOUR);
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    expect(await start(down, agent)).toBeNull();
    for (const k of Object.keys(env)) vi.stubEnv(k, undefined);
    expect(await start()).toBe(LINE);
  },
);

test("a server that never answers counts as down, before the agent stops the hook", async () => {
  const server = createServer(() => {}).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const short = AbortSignal.timeout(50);
  const limit = vi.spyOn(AbortSignal, "timeout").mockReturnValue(short);
  const { port } = server.address() as AddressInfo;
  const silent = createClient(`http://127.0.0.1:${port}`, "imp_t");
  expect(await start(silent)).toBeNull();
  // Claude Code and Codex stop the hook after 10 seconds.
  expect(limit.mock.calls[0]?.[0]).toBeLessThan(9000);
  pass(2 * HOUR);
  expect(await start(silent)).toBe(LINE);
  server.closeAllConnections();
  server.close();
});
