/**
 * Change notices end to end on the client: the Claude Code and Codex hooks and the
 * pi extension against a fake server that keeps changes behind a cursor, as the
 * API does. Requests the test holds open stand in for a slow server.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiClient } from "@impression/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChangeItem } from "./changes.js";
import { cursorPath, openChanges } from "./changes.js";
import { promptHook, promptOutput, sessionStartOutput } from "./hook-run.js";

const KEY = "github.com/acme/notices";

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "imp-notice-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync(
    "git",
    ["remote", "add", "origin", `git@${KEY.replace("/", ":")}.git`],
    {
      cwd: dir,
    },
  );
  return dir;
};

const cursorOf = (n: number) =>
  `2026-01-01T00:00:00.${String(n).padStart(6, "0")}Z|00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

/** Holds every request open until the test releases it. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => {
    open = r;
  });
  return { promise, open };
}

/** The API's changes, behind a cursor; see changes.ts in the API. */
class FakeServer {
  private changes: { cursor: string; item: ChangeItem }[] = [];
  private seq = 0;
  /** `changesSince` of each request, null when it sent none. */
  readonly since: (string | null)[] = [];
  results: { content: string }[] = [];
  fail = false;
  private held: Promise<void> | null = null;
  private waiters: { n: number; resolve: () => void }[] = [];

  save(content: string) {
    this.changes.push({
      cursor: cursorOf(++this.seq),
      item: { kind: "saved", content },
    });
  }

  /** Holds requests until the returned function is called. */
  hold(): () => void {
    const g = gate();
    this.held = g.promise;
    return () => {
      this.held = null;
      g.open();
    };
  }

  /** Resolves once `n` requests have reached the server. */
  arrived(n: number): Promise<void> {
    if (this.since.length >= n) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ n, resolve }));
  }

  private answer(since: string | null) {
    this.since.push(since);
    for (const w of this.waiters.filter((w) => this.since.length >= w.n))
      w.resolve();
    if (!since) return undefined;
    const latest = this.changes.at(-1)?.cursor ?? cursorOf(0);
    if (since === "now") return { items: [], more: 0, cursor: latest };
    const after = this.changes.filter((c) => c.cursor > since);
    return {
      items: after.slice(0, 3).map((c) => c.item),
      more: Math.max(0, after.length - 3),
      cursor: after.at(-1)?.cursor ?? since,
    };
  }

  private async respond<T>(body: T): Promise<T> {
    if (this.held) await this.held;
    if (this.fail) throw new Error("Impression API 500: down");
    return body;
  }

  client(): ApiClient {
    return {
      get: async (path) => {
        const qs = new URLSearchParams(path.split("?")[1]);
        const changes = this.answer(qs.get("changesSince"));
        return this.respond({ items: [], ...(changes ? { changes } : {}) });
      },
      post: async (_path, body) => {
        const since = (body as { changesSince?: string }).changesSince ?? null;
        const changes = this.answer(since);
        return this.respond({
          results: this.results,
          ...(changes ? { changes } : {}),
        });
      },
    };
  }
}

let cwd: string;
let server: FakeServer;
const saved = process.env.XDG_CONFIG_HOME;
beforeEach(() => {
  cwd = repo();
  server = new FakeServer();
  // The cursor files live beside the config, one folder per test: one machine.
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "imp-notice-cfg-"));
});
afterEach(() => {
  vi.useRealTimers();
  if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = saved;
});

describe("Claude Code and Codex hooks", () => {
  const on = { url: "http://imp", showChanges: true };
  const prompt = (
    agent: "claude" | "codex" | "gemini" = "claude",
    config = on,
  ) =>
    promptOutput(
      agent,
      JSON.stringify({ cwd, prompt: "how do we deploy this service" }),
      server.client(),
      config,
    );
  const start = (agent: "claude" | "codex" = "codex", config = on) =>
    sessionStartOutput(agent, { cwd }, server.client(), config);
  const parse = (out: string | null) =>
    out
      ? (JSON.parse(out) as {
          systemMessage?: string;
          hookSpecificOutput?: { additionalContext?: string };
        })
      : null;

  test("a new machine shows nothing from before; a change then shows once, in any agent", async () => {
    server.save("Before this machine");
    expect(parse(await prompt())?.systemMessage).toBeUndefined();
    expect(server.since).toEqual(["now"]);

    server.save("Use pnpm");
    expect(parse(await start("codex"))?.systemMessage).toBe(
      "Impression is on. To save a decision now, tell your agent: “Remember this in Impression.” Review memories at http://imp.\nImpression saved: Use pnpm",
    );
    // Shown once on this machine: Claude Code's next prompt doesn't repeat it.
    expect(await prompt("claude")).toBeNull();
  });

  test("the lines reach the person, not the model", async () => {
    await prompt();
    server.save("Deploys go through CI");
    server.results = [{ content: "Deploy with fly" }];
    const out = parse(await prompt("claude"));
    expect(out?.systemMessage).toBe(
      "Impression found 1 memory for this prompt.\nImpression saved: Deploys go through CI",
    );
    expect(out?.hookSpecificOutput?.additionalContext).toBe(
      "Memories from Impression that match this prompt:\n- Deploy with fly",
    );
    expect(out?.hookSpecificOutput?.additionalContext).not.toContain(
      "Impression saved",
    );
  });

  test("agents that can't show a notice don't ask for changes", async () => {
    server.results = [{ content: "Deploy with fly" }];
    await prompt("gemini");
    expect(server.since).toEqual([null]);
    expect(existsSync(cursorPath(KEY))).toBe(false);
  });

  test("two prompts at once show a change once between them", async () => {
    await prompt();
    server.save("Use pnpm");
    const release = server.hold();
    const both = Promise.all([prompt("claude"), prompt("codex")]);
    await server.arrived(3);
    release();
    const messages = (await both).map((o) => parse(o)?.systemMessage ?? null);
    expect(
      messages.filter((m) => m === "Impression saved: Use pnpm"),
    ).toHaveLength(1);
    expect(messages.filter((m) => m === null)).toHaveLength(1);
    expect(await prompt()).toBeNull();
  });

  test("a timed-out request shows nothing, gives up at 2 s, and its change shows next time", async () => {
    await prompt();
    server.save("Use pnpm");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const release = server.hold();
    const late = prompt();
    await server.arrived(2);
    vi.advanceTimersByTime(1999);
    let done = false;
    void late.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    vi.advanceTimersByTime(1);
    expect(await late).toBeNull();
    // The answer arrives after the hook gave up: the cursor stays.
    release();
    vi.useRealTimers();
    expect(parse(await prompt())?.systemMessage).toBe(
      "Impression saved: Use pnpm",
    );
  });

  test("reading stdin and the search share one 2-second budget from the hook's start", async () => {
    await prompt();
    server.save("Use pnpm");
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const stdin = gate();
    const read = vi.fn<(ms: number) => Promise<string>>(async () => {
      await stdin.promise;
      return JSON.stringify({ cwd, prompt: "how do we deploy this service" });
    });
    const release = server.hold();
    let done = false;
    const late = promptHook("claude", read, server.client(), on).then((o) => {
      done = true;
      return o;
    });
    expect(read).toHaveBeenCalledWith(2000);
    // Stdin takes 1.5 s; the search then has the 0.5 s left, not 2 s more.
    vi.advanceTimersByTime(1500);
    stdin.open();
    await server.arrived(2);
    vi.advanceTimersByTime(499);
    await Promise.resolve();
    expect(done).toBe(false);
    vi.advanceTimersByTime(1);
    expect(await late).toBeNull();
    release();
    vi.useRealTimers();
    expect(parse(await prompt())?.systemMessage).toBe(
      "Impression saved: Use pnpm",
    );
  });

  test("a failed request shows nothing, and its change shows next time", async () => {
    await prompt();
    server.save("Use pnpm");
    server.fail = true;
    expect(await prompt()).toBeNull();
    server.fail = false;
    expect(parse(await prompt())?.systemMessage).toBe(
      "Impression saved: Use pnpm",
    );
  });

  test("a 3-character prompt that finds no memories still searches and shows its changes", async () => {
    await prompt();
    server.save("Use pnpm");
    const out = await promptOutput(
      "claude",
      JSON.stringify({ cwd, prompt: "yes" }),
      server.client(),
      on,
    );
    expect(server.since).toHaveLength(2);
    expect(parse(out)).toEqual({ systemMessage: "Impression saved: Use pnpm" });
    // Shown, so the cursor moved: the next prompt has nothing left.
    expect(await prompt()).toBeNull();
  });

  test("a request that started before the notices were turned off can't bring the cursor back", async () => {
    // A machine's first request asks from "now"; it has no cursor to compare.
    server.save("Made while on");
    const release = server.hold();
    const late = prompt();
    await server.arrived(1);
    // Turned off while it waits: the off hook clears every cursor.
    openChanges(KEY, false);
    release();
    expect(await late).toBeNull();
    expect(existsSync(cursorPath(KEY))).toBe(false);
    server.save("Made while off");
    // Back on: nothing from before this moment.
    expect(await prompt()).toBeNull();
    expect(server.since.at(-1)).toBe("now");
    server.save("Made after");
    expect(parse(await prompt())?.systemMessage).toBe(
      "Impression saved: Made after",
    );
  });

  test("turned off: no lines, no cursor sent, and back on starts from then", async () => {
    const off = { ...on, showChanges: false };
    await prompt();
    expect(existsSync(cursorPath(KEY))).toBe(true);
    server.save("Made while on");
    expect(await prompt("claude", off)).toBeNull();
    expect(parse(await start("codex", off))?.systemMessage).toBe(
      "Impression is on. To save a decision now, tell your agent: “Remember this in Impression.” Review memories at http://imp.",
    );
    expect(server.since.slice(1)).toEqual([null, null]);
    expect(existsSync(cursorPath(KEY))).toBe(false);
    server.save("Made while off");
    // Back on: nothing from before this moment.
    expect(await prompt()).toBeNull();
    expect(server.since.at(-1)).toBe("now");
    server.save("Made after");
    expect(parse(await prompt())?.systemMessage).toBe(
      "Impression saved: Made after",
    );
  });
});

describe("pi extension", () => {
  const PI = new URL("../../pi/impression.ts", import.meta.url).href;

  type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
  /** One pi session on this machine, with the CLI library from source. */
  const session = async (config = { showChanges: true }, hasUI = true) => {
    const lib = await import("./lib.js");
    const handlers: Record<string, Handler> = {};
    const sendMessage = vi.fn<(message: unknown, opts: unknown) => void>();
    const fakeCli = {
      ...lib,
      loadConfig: () => ({ url: "http://imp", token: "imp_t", ...config }),
      createSavedClient: () => server.client(),
      startRecheck: () => {},
    };
    const mod = await import(/* @vite-ignore */ PI);
    mod.default(
      {
        on: (name: string, fn: Handler) => (handlers[name] = fn),
        sendMessage,
      },
      {
        loadCli: async () => fakeCli,
      },
    );
    const notify = vi.fn<(text: string, type?: string) => void>();
    const ctx = {
      cwd,
      hasUI,
      ui: { notify, setStatus: () => {} },
      sessionManager: { getEntries: () => [], getSessionId: () => "s1" },
    };
    const shown = () =>
      notify.mock.calls
        .map((c) => c[0])
        .filter((t) => t.includes("Impression saved"));
    return {
      notify,
      sendMessage,
      shown,
      start: () => handlers.session_start?.({}, ctx),
      prompt: (text = "how do we deploy this service") =>
        handlers.before_agent_start?.(
          { prompt: text, messageType: "user" },
          ctx,
        ) as Promise<{ message?: { content?: string } } | undefined>,
    };
  };

  test("a change from mid-session shows on a later prompt, once per machine, never to the model", async () => {
    server.save("Before this machine");
    const a = await session();
    await a.start();
    expect(a.shown()).toEqual([]);

    server.save("Use pnpm");
    server.results = [{ content: "Deploy with fly" }];
    const reply = await a.prompt();
    expect(a.shown()).toEqual(["Impression saved: Use pnpm"]);
    expect(reply?.message?.content).toContain("- Deploy with fly");
    expect(reply?.message?.content).not.toContain("Impression saved");

    // A chunk extracted mid-session: the next prompt of the same session shows it.
    server.save("Deploys go through CI");
    await a.prompt("and how about staging?");
    expect(a.shown()).toEqual([
      "Impression saved: Use pnpm",
      "Impression saved: Deploys go through CI",
    ]);

    // Another session on this machine has nothing left to show.
    const b = await session();
    await b.start();
    await b.prompt();
    expect(b.shown()).toEqual([]);
  });

  test("session start with no memories says everything in one notify, change lines included", async () => {
    const first = await session();
    await first.start();
    server.save("Use pnpm");
    const a = await session();
    await a.start();
    // pi replaces a notice still waiting to render with the next, so one call per moment.
    expect(a.notify).toHaveBeenCalledTimes(1);
    const [text] = a.notify.mock.calls[0] ?? [];
    expect(text).toContain("Impression saved: Use pnpm");
    expect(text?.split("\n").length).toBeGreaterThan(1);
  });

  test("a short prompt makes no request; its change waits for the next one", async () => {
    const a = await session();
    await a.start();
    server.save("Use pnpm");
    const before = server.since.length;
    await a.prompt("yes");
    expect(server.since.length).toBe(before);
    expect(a.shown()).toEqual([]);
    await a.prompt();
    expect(a.shown()).toEqual(["Impression saved: Use pnpm"]);
  });

  test("a timed-out prompt shows nothing, and its change shows next time", async () => {
    const a = await session();
    await a.start();
    server.save("Use pnpm");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const release = server.hold();
    const late = a.prompt();
    await server.arrived(2);
    vi.advanceTimersByTime(2000);
    expect(await late).toBeUndefined();
    release();
    vi.useRealTimers();
    expect(a.shown()).toEqual([]);
    await a.prompt();
    expect(a.shown()).toEqual(["Impression saved: Use pnpm"]);
  });

  /** A prompt that went on after 2 s while the server still held its search. */
  const missed = async (a: Awaited<ReturnType<typeof session>>) => {
    server.results = [{ content: "Deploy with fly" }];
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const release = server.hold();
    const prompt = a.prompt();
    await server.arrived(2);
    vi.advanceTimersByTime(2000);
    expect(await prompt).toBeUndefined();
    vi.useRealTimers();
    return release;
  };
  const settled = () => new Promise((r) => setTimeout(r, 20));

  test("memories a timed-out prompt missed follow without starting a turn, once", async () => {
    const a = await session();
    await a.start();
    const release = await missed(a);
    expect(a.sendMessage).not.toHaveBeenCalled();
    release();
    await settled();
    expect(a.sendMessage.mock.calls).toEqual([
      [
        {
          customType: "impression",
          content:
            "Memories from Impression that match this prompt:\n- Deploy with fly",
          display: false,
        },
        { triggerTurn: false },
      ],
    ]);
    // The agent has it now, so the next match says nothing.
    expect(await a.prompt()).toBeUndefined();
  });

  test("a late answer never lands in the session that came after", async () => {
    const a = await session();
    await a.start();
    const release = await missed(a);
    const next = a.start();
    release();
    await next;
    await settled();
    expect(a.sendMessage).not.toHaveBeenCalled();
  });

  test("two sessions prompting at once show a change once between them", async () => {
    const a = await session();
    const b = await session();
    await a.start();
    await b.start();
    server.save("Use pnpm");
    const release = server.hold();
    const both = Promise.all([a.prompt(), b.prompt()]);
    await server.arrived(4);
    release();
    await both;
    expect([...a.shown(), ...b.shown()]).toEqual([
      "Impression saved: Use pnpm",
    ]);
  });

  test("without a UI nothing is asked for, so the change waits for a session that shows it", async () => {
    const a = await session();
    await a.start();
    server.save("Use pnpm");
    const quiet = await session({ showChanges: true }, false);
    await quiet.start();
    await quiet.prompt();
    expect(server.since.slice(1)).toEqual([null, null]);
    await a.prompt();
    expect(a.shown()).toEqual(["Impression saved: Use pnpm"]);
  });

  test("turned off mid-session, a short prompt that makes no request still clears the cursors", async () => {
    const config = { showChanges: true };
    const a = await session(config);
    await a.start();
    expect(existsSync(cursorPath(KEY))).toBe(true);
    config.showChanges = false;
    const before = server.since.length;
    await a.prompt("yes");
    expect(server.since.length).toBe(before);
    expect(existsSync(cursorPath(KEY))).toBe(false);
    server.save("Made while off");
    config.showChanges = true;
    await a.prompt();
    expect(server.since.at(-1)).toBe("now");
    expect(a.shown()).toEqual([]);
  });

  test("turned off: no lines and no cursor sent; back on starts from then", async () => {
    const a = await session();
    await a.start();
    server.save("Made while on");
    const off = await session({ showChanges: false });
    await off.start();
    await off.prompt();
    expect(off.shown()).toEqual([]);
    expect(server.since.slice(1)).toEqual([null, null]);
    expect(existsSync(cursorPath(KEY))).toBe(false);
    const back = await session();
    await back.start();
    await back.prompt();
    expect(back.shown()).toEqual([]);
    expect(server.since.slice(3)).toEqual(["now", expect.stringMatching(/\|/)]);
  });
});
