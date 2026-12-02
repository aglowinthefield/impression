import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createServer, FLAG_TIMEOUT_MS, workDir } from "./server.js";

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "imp-mcp-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  git("init", "-q");
  git("remote", "add", "origin", "git@github.com:acme/ex.git");
  return dir;
}

async function connect(
  post: (path: string, body: unknown, signal?: AbortSignal) => unknown,
) {
  const calls: { path: string; body: unknown }[] = [];
  const server = createServer({
    client: {
      get: async (path) => {
        calls.push({ path, body: undefined });
        return post(path, undefined);
      },
      post: async (path, body) => {
        calls.push({ path, body });
        return post(path, body);
      },
      put: async (path, body, signal) => {
        calls.push({ path, body });
        return post(path, body, signal);
      },
    },
    cwd: repo(),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(a);
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as {
      content: { text: string }[];
      isError?: boolean;
    };
  return { call, calls };
}

describe("mcp tools", () => {
  test("search sends the project key and lists results with stale warnings", async () => {
    const { call, calls } = await connect(() => ({
      results: [
        { id: "1", content: "Use pnpm", warning: null },
        { id: "2", content: "Fly deploy", warning: "May be out of date: gone" },
      ],
    }));
    const r = await call("search", { query: "how to install" });
    expect(calls[0]).toMatchObject({
      path: "/search",
      body: { query: "how to install", project: "github.com/acme/ex" },
    });
    expect(r.content[0]?.text).toBe(
      "- Use pnpm [1]\n- Fly deploy (May be out of date: gone) [2]",
    );
  });

  test("search with no hits says so", async () => {
    const { call } = await connect(() => ({ results: [] }));
    expect((await call("search", { query: "x" })).content[0]?.text).toBe(
      "No matching memories.",
    );
  });

  test("add saves a project memory and reports duplicates", async () => {
    const { call, calls } = await connect(() => ({
      id: "9",
      outcome: "duplicate",
    }));
    const r = await call("add", { content: "Use pnpm" });
    expect(calls[0]).toMatchObject({
      path: "/memories",
      body: {
        scope: "project",
        content: "Use pnpm",
        project: { key: "github.com/acme/ex", name: "ex" },
        agent: "mcp",
      },
    });
    expect(r.content[0]?.text).toBe("Already known, nothing added. [9]");
  });

  test("add with user scope sends no project", async () => {
    const { call, calls } = await connect(() => ({
      id: "7",
      outcome: "created",
    }));
    const r = await call("add", { content: "Prefers fish", scope: "user" });
    expect(calls[0]).toEqual({
      path: "/memories",
      body: { scope: "user", content: "Prefers fish", agent: "mcp" },
    });
    expect(r.content[0]?.text).toBe("Saved. [7]");
  });

  test("API errors come back as tool errors", async () => {
    const { call } = await connect(() => {
      throw new Error("Impression API 401: invalid token");
    });
    const r = await call("search", { query: "x" });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain("401");
  });
});

describe("flag", () => {
  const ID = "0b7e3c1a-5d2f-4e8b-9a6c-1f2e3d4c5b6a";
  afterEach(() => vi.useRealTimers());

  test("flags the memory with the reason and says what follows", async () => {
    const { call, calls } = await connect(() => ({ id: ID }));
    const r = await call("flag", { id: ID, reason: "deploys moved to Render" });
    expect(calls).toEqual([
      {
        path: `/memories/${ID}/staleness`,
        body: { stale: true, reason: "deploys moved to Render" },
      },
    ]);
    expect(r.isError).toBeUndefined();
    expect(r.content[0]?.text).toBe(
      `Flagged. Session start leaves it out, and search ranks it lower with your reason as a warning, until someone clears it. [${ID}]`,
    );
  });

  test("an id that isn't a UUID is refused before any request", async () => {
    const { call, calls } = await connect(() => ({}));
    const r = await call("flag", { id: "12", reason: "wrong" });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain("Not a memory id");
    expect(calls).toEqual([]);
  });

  test.each([
    ["Impression API 404: not found", "Not found: no memory you can see"],
    [
      "Impression API 409: a retired memory can't change staleness",
      "can't be flagged",
    ],
    ["fetch failed", "Can't reach the Impression API (fetch failed)"],
    ["Not signed in. Run: impression login", "Not signed in"],
  ])("%s is answered as an error", async (thrown, answer) => {
    const { call } = await connect(() => {
      throw new Error(thrown);
    });
    const r = await call("flag", { id: ID, reason: "wrong" });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain(answer);
  });

  test("gives up when the API doesn't answer in time", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const { call } = await connect(
      (_path, _body, s) =>
        new Promise((_, reject) => {
          signal = s;
          s?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    let done = false;
    const pending = call("flag", { id: ID, reason: "wrong" }).finally(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(FLAG_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const r = await pending;
    expect(signal?.aborted).toBe(true);
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain("may not have been saved");
  });
});

describe("workDir", () => {
  test("uses the workspace Codex sends with a tool call, else cwd", () => {
    const dir = repo();
    const meta = {
      "x-codex-turn-metadata": {
        workspaces: { "/no/such/dir": {}, [dir]: { has_changes: false } },
      },
    };
    expect(workDir(meta, "/plugin")).toBe(dir);
    expect(workDir(undefined, "/plugin")).toBe("/plugin");
    expect(workDir({ callId: "x" }, "/plugin")).toBe("/plugin");
  });
});
