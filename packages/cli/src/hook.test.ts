import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  sessionStart,
  sessionStartContext,
  sessionStartNotice,
} from "./hook.js";

// An answer clears the outage marker beside the config, so not the real one.
beforeEach(() => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "imp-hook-cfg-")));
});

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "imp-hook-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync(
    "git",
    ["remote", "add", "origin", "git@github.com:acme/ex.git"],
    { cwd: dir },
  );
  return dir;
};

describe("sessionStartContext", () => {
  test("lists memories under a header and asks for the project", async () => {
    let path = "";
    const text = await sessionStartContext(
      {
        get: async (p) => {
          path = p;
          return { items: [{ content: "Use pnpm" }, { content: "No ORMs" }] };
        },
        post: async () => null,
      },
      repo(),
    );
    expect(path).toBe("/core?project=github.com%2Facme%2Fex&budget=800");
    expect(text).toBe(
      "Saved memories for ex (from Impression; use the impression search tool for more):\n- Use pnpm\n- No ORMs",
    );
  });
  test("practices get their own section first", async () => {
    const text = await sessionStartContext(
      {
        get: async () => ({
          items: [
            { content: "Run nitpick on prod forks", tags: ["practice"] },
            { content: "Use pnpm", tags: [] },
          ],
        }),
        post: async () => null,
      },
      repo(),
    );
    expect(text).toBe(
      "How this user likes to work (from Impression; follow these when they apply):\n- Run nitpick on prod forks\nSaved memories for ex (from Impression; use the impression search tool for more):\n- Use pnpm",
    );
  });
  test("nothing to show gives null", async () => {
    const c = { get: async () => ({ items: [] }), post: async () => null };
    expect(await sessionStartContext(c, repo())).toBeNull();
  });
  test("API failure gives null, not a throw", async () => {
    const c = {
      get: async () => {
        throw new Error("down");
      },
      post: async () => null,
    };
    expect(await sessionStartContext(c, repo())).toBeNull();
  });
});

test("promptContext lists matching memories and is null on failure", async () => {
  const { promptContext } = await import("./hook.js");
  const ok = {
    post: async () => ({ results: [{ content: "use pnpm" }] }),
  } as never;
  expect(await promptContext(ok, "/tmp", "how do I install")).toBe(
    "Memories from Impression that match this prompt:\n- use pnpm",
  );
  const none = { post: async () => ({ results: [] }) } as never;
  expect(await promptContext(none, "/tmp", "x")).toBeNull();
  const down = {
    post: async () => {
      throw new Error("down");
    },
  } as never;
  expect(await promptContext(down, "/tmp", "x")).toBeNull();
  expect(await promptContext(ok, "/tmp", "  ")).toBeNull();
});

test("session and agent reach /core and /search", async () => {
  const { promptContext } = await import("./hook.js");
  let path = "";
  await sessionStartContext(
    {
      get: async (p) => {
        path = p;
        return { items: [] };
      },
      post: async () => null,
    },
    repo(),
    { session: "s-1", agent: "pi" },
  );
  expect(new URLSearchParams(path.split("?")[1]).get("session")).toBe("s-1");
  expect(new URLSearchParams(path.split("?")[1]).get("agent")).toBe("pi");

  const bodies: unknown[] = [];
  const c = {
    get: async () => null,
    post: async (_p: string, b: unknown) => {
      bodies.push(b);
      return { results: [] };
    },
  };
  await promptContext(c, repo(), "how do I install", {
    session: "s-1",
    agent: "claude-code",
  });
  await promptContext(c, repo(), "how do I install");
  expect(bodies[0]).toMatchObject({
    session: "s-1",
    agent: "claude-code",
    source: "prompt",
  });
  expect(bodies[1]).toMatchObject({ source: "prompt" });
  expect(bodies[1]).not.toHaveProperty("session");
});

describe("sessionStartNotice", () => {
  const client = (reply: unknown) => ({
    get: async () => reply,
    post: async () => null,
  });

  test("warns when the repo can't be reached", async () => {
    const s = await sessionStart(
      client({ items: [], reachable: false }),
      repo(),
    );
    expect(sessionStartNotice(s, "https://x.test/")).toBe(
      "Impression can't reach github.com/acme/ex, so this session won't be saved. Install the Impression GitHub app on that repo's account: https://x.test/start#repos",
    );
  });

  test("says it's on when there's nothing yet, and how many memories went in otherwise", async () => {
    const empty = await sessionStart(
      client({ items: [], reachable: true }),
      repo(),
    );
    const notice = sessionStartNotice(empty, "https://x.test/");
    expect(notice).toContain("Impression is on");
    expect(notice).toContain("Remember this in Impression");
    expect(notice).toContain("https://x.test");
    // Resumed, cleared or compacted: the person has read it.
    expect(sessionStartNotice(empty, "https://x.test/", false)).toBeNull();
    const full = await sessionStart(
      client({
        items: [{ content: "Use pnpm" }, { content: "No ORMs" }],
        reachable: true,
      }),
      repo(),
    );
    expect(full?.count).toBe(2);
    expect(sessionStartNotice(full, "https://x.test")).toBe(
      "Impression gave the agent 2 memories for ex.",
    );
    expect(sessionStartNotice(null, "https://x.test")).toBeNull();
  });
});
