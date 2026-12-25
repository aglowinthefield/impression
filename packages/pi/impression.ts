// pi extension: injects saved memories at session start and for each prompt, and sends the
// transcript to Impression when it ends. Shells out to the `impression` CLI, so it
// shares config (`impression login`) and fail-quietly behaviour with the Claude Code hooks.
//
// Also registers the Impression MCP server, so pi gets the search, add and flag tools, and
// /impression, which lists the memories given to this session.
//
// Install: `pi install npm:@aglowinthefield/impression`, or add this file's path to
// "extensions" in ~/.pi/agent/settings.json. Works from the npm package
// (`pi/impression.ts` beside `dist/`) and from a checkout (`packages/pi` beside
// `packages/cli/dist`). Falls back to `impression` on PATH. Override the CLI location
// with IMPRESSION_CLI.
//
// Also runs in oh-my-pi (omp), which loads pi packages but runs extensions in Bun and
// differs in a few events; the comments below say where.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** First of these paths (relative to this file) that exists, or undefined. */
function local(...paths: string[]) {
  return paths
    .map((p) => fileURLToPath(new URL(p, import.meta.url)))
    .find((p) => existsSync(p));
}

/** The CLI library, loaded into this process. Null if it can't be found. */
async function loadCli() {
  try {
    const path = local("../dist/lib.js", "../cli/dist/lib.js");
    return path ? await import(pathToFileURL(path).href) : null;
  } catch {
    return null;
  }
}

/**
 * A client for the per-prompt search, which then skips a node start-up and reuses one
 * HTTP connection. Null if the library isn't loaded or isn't signed in.
 */
// biome-ignore lint/suspicious/noExplicitAny: the library is loaded at runtime
function connect(cli: any) {
  try {
    if (!cli) return null;
    const { url, token } = cli.loadConfig();
    if (!token) return null;
    // The saved client picks up a re-login without a restart; older libraries lack it.
    const client = cli.createSavedClient
      ? cli.createSavedClient("pi", fetch)
      : cli.createClient(url, token, fetch, "pi");
    return { cli, client };
  } catch {
    return null;
  }
}

const SCRIPT =
  process.env.IMPRESSION_CLI ??
  local("../dist/impression.js", "../cli/dist/bin.js");

/** pi runs on node, so its own binary runs the CLI. omp runs on Bun, or as a compiled binary, so it uses node from PATH. */
const NODE = process.versions.bun ? "node" : process.execPath;

/**
 * Runs the CLI in a detached node process that outlives this one, then deletes `dir`.
 * For the last chunk at shutdown: omp gives shutdown handlers 2 seconds, and
 * extraction takes longer.
 */
const HAND_OFF = `const [cli, dir, input, ...args] = process.argv.slice(1);
const { execFileSync } = require("node:child_process");
try {
  execFileSync(cli ? process.execPath : "impression", cli ? [cli, ...args] : args,
    { input, stdio: ["pipe", "ignore", "ignore"], timeout: 35000, windowsHide: true });
} catch {}
require("node:fs").rmSync(dir, { recursive: true, force: true });`;

function handOff(args: string[], cwd: string, input: string, dir: string) {
  try {
    const child = spawn(
      NODE,
      ["-e", HAND_OFF, SCRIPT ?? "", dir, input, ...args],
      { cwd, detached: true, stdio: "ignore" },
    );
    child.on("error", () => rmSync(dir, { recursive: true, force: true }));
    child.unref();
  } catch {
    rmSync(dir, { recursive: true, force: true });
  }
}

function run(
  args: string[],
  cwd: string,
  opts: { input?: string; timeout: number },
): Promise<string> {
  return new Promise((resolve) => {
    const [cmd, argv] = SCRIPT
      ? [NODE, [SCRIPT, ...args]]
      : ["impression", args];
    const child = execFile(
      cmd,
      argv,
      { cwd, timeout: opts.timeout, encoding: "utf8" },
      (_err, stdout) => resolve(stdout ?? ""),
    );
    child.on("error", () => resolve(""));
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.input ?? "");
  });
}

/** Send a chunk once this much new text has built up. Each send costs one extraction call. */
const CHUNK_CHARS = 3000;

/** Prompts shorter than this ("yes", "continue") carry nothing to search on. */
const MIN_PROMPT_CHARS = 15;

const MCP_SCRIPT = local("../dist/impression-mcp.js", "../mcp/dist/bin.js");

/** Replaced in tests, which hand in the CLI library from source. */
interface Deps {
  // biome-ignore lint/suspicious/noExplicitAny: the library is loaded at runtime
  loadCli(): Promise<any>;
}

export default function (pi: ExtensionAPI, deps: Deps = { loadCli }) {
  // Set by tools that start agents: `off` turns Impression off, and `read` gives the
  // session memories but sends nothing back. The CLI's hooks read it the same way.
  const mode = process.env.IMPRESSION_SESSION?.trim().toLowerCase();
  if (mode === "off") return;
  // Runs the bundled server with this node, so it doesn't depend on what's on PATH.
  // An "impression" entry in mcp.json takes precedence over this one.
  if (MCP_SCRIPT && typeof pi.registerMcpServer === "function")
    pi.registerMcpServer("impression", {
      command: NODE,
      args: [MCP_SCRIPT],
    });

  // /impression lists what the footer counts. It reads the memories from the session's
  // own entries, so a resumed session shows what it was given before. Session-start
  // memories go in with the first prompt, so until then it lists those as waiting.
  if (typeof pi.registerCommand === "function")
    pi.registerCommand("impression", {
      description: "Show the memories Impression gave this session",
      handler: async (_args, ctx) => {
        try {
          const lines = ctx.sessionManager.getEntries().flatMap((e) => {
            const m = e as { customType?: string; content?: unknown };
            return m.customType === "impression" &&
              typeof m.content === "string"
              ? m.content.split("\n").filter((l) => l.startsWith("- "))
              : [];
          });
          const waiting = injected
            ? []
            : context.split("\n").filter((l) => l.startsWith("- "));
          const count = (n: number) =>
            `${n} ${n === 1 ? "memory" : "memories"}`;
          ctx.ui.notify(
            lines.length
              ? `Impression gave this session ${count(lines.length)}:\n${lines.join("\n")}`
              : waiting.length
                ? `Impression will give this session ${count(waiting.length)} with your first prompt:\n${waiting.join("\n")}`
                : "Impression hasn't given this session any memories.",
            "info",
          );
        } catch {}
      },
    });

  let context = "";
  /** Memories given to the agent this session, shown in the footer so the person sees Impression at work. */
  let given = 0;
  const showGiven = (ctx: {
    hasUI: boolean;
    ui: { setStatus?(key: string, text: string | undefined): void };
  }) => {
    if (ctx.hasUI && given > 0)
      ctx.ui.setStatus?.(
        "impression",
        `Impression: ${given} ${given === 1 ? "memory" : "memories"} in this session`,
      );
  };
  let injected = false;
  const seen = new Set<string>();
  /** Goes up when a session starts or ends, so a late answer never lands in another one. */
  let current = 0;
  let lib: ReturnType<typeof connect> = null;
  // biome-ignore lint/suspicious/noExplicitAny: the library is loaded at runtime
  let loaded: any = null;
  let sent = 0; // entries of the session file already sent
  let sending: Promise<void> = Promise.resolve();

  /**
   * Whether to ask for change notices: true sends the repo's cursor, false (turned
   * off) deletes it, and undefined leaves it alone. Without a UI nobody would see
   * the lines, so they aren't asked for and stay for a later session.
   */
  const showChanges = (ctx: { hasUI: boolean }): boolean | undefined => {
    try {
      const on = (lib?.cli ?? loaded)?.loadConfig().showChanges;
      if (on === false) return false;
      return ctx.hasUI && on === true ? true : undefined;
    } catch {
      return undefined;
    }
  };
  /**
   * Checked at session start and before every prompt, searching or not: while the
   * notices are off every repo's cursor is cleared, so turning them back on starts
   * from then even if no request went out meanwhile.
   */
  const clearIfOff = (ctx: { hasUI: boolean }) => {
    if (showChanges(ctx) !== false) return;
    try {
      (lib?.cli ?? loaded)?.clearChanges?.();
    } catch {}
  };
  /**
   * The lines saying what Impression changed, for the person and never the model.
   * Moves the cursor, so call it only when the lines will be shown.
   */
  const changeLines = (ctx: { hasUI: boolean }, pending: unknown): string[] => {
    if (!ctx.hasUI || !pending || !lib?.cli.acceptChanges) return [];
    try {
      return lib.cli.acceptChanges(pending);
    } catch {
      return [];
    }
  };
  /**
   * One notify for everything a moment has to say: pi replaces a notice still
   * waiting to render with the next one, so a second call would hide the first.
   */
  const notifyAll = (
    ctx: { hasUI: boolean; ui: { notify(text: string, type?: string): void } },
    notices: { text: string; warn?: boolean }[],
  ) => {
    if (!ctx.hasUI || !notices.length) return;
    ctx.ui.notify(
      notices.map((n) => n.text).join("\n"),
      notices.some((n) => n.warn) ? "warning" : "info",
    );
  };

  /** pi's id for the session, logged with the memories it is served. */
  const sessionId = (ctx: {
    sessionManager: { getSessionId?(): string | undefined };
  }): string | undefined => ctx.sessionManager.getSessionId?.() || undefined;

  /**
   * Sends session entries not sent yet as their own session, and queues extraction.
   * At shutdown the send is handed to a detached process, so exiting doesn't cut it off.
   */
  const flush = (
    ctx: {
      cwd: string;
      sessionManager: {
        getEntries(): unknown[];
        getSessionId?(): string | undefined;
      };
    },
    minChars: number,
    detach = false,
  ) => {
    if (mode === "read") return;
    const entries = ctx.sessionManager.getEntries();
    const fresh = entries.slice(sent);
    const text = fresh.map((e) => JSON.stringify(e)).join("\n");
    // Count only conversation text, not the system prompt or tool output.
    const talk = fresh.reduce((n: number, e) => {
      const m = (e as { type?: string; message?: { role?: string } }).message;
      const ok = m?.role === "user" || m?.role === "assistant";
      return ok ? n + JSON.stringify(m).length : n;
    }, 0);
    if (!fresh.length || talk < minChars) return;
    sent = entries.length;
    const args = ["hook", "session-end", "--extract", "--agent", "pi"];
    const write = () => {
      const dir = mkdtempSync(join(tmpdir(), "impression-"));
      const file = join(dir, "chunk.jsonl");
      writeFileSync(file, text);
      const input = JSON.stringify({
        transcript_path: file,
        cwd: ctx.cwd,
        session_id: sessionId(ctx),
      });
      return { dir, input };
    };
    if (detach) {
      try {
        const { dir, input } = write();
        handOff(args, ctx.cwd, input, dir);
      } catch {}
      return;
    }
    sending = sending.then(async () => {
      let dir: string | undefined;
      try {
        const w = write();
        dir = w.dir;
        await run(args, ctx.cwd, { input: w.input, timeout: 35_000 });
      } catch {
      } finally {
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    });
  };

  /** The memories in a search's answer not shown this session yet, as text for the agent. */
  const unseen = (
    ctx: Parameters<typeof showGiven>[0],
    context: string | null | undefined,
  ): string | null => {
    const found = (context ?? "")
      .split("\n")
      .filter((l) => l.startsWith("- ") && !seen.has(l));
    if (!found.length) return null;
    for (const l of found) seen.add(l);
    given += found.length;
    showGiven(ctx);
    return `Memories from Impression that match this prompt:\n${found.join("\n")}`;
  };

  /**
   * Hands over what a prompt's search found after the prompt went on without it. pi
   * adds it once the running tools are done, so the agent reads it with its next step,
   * and it never makes the agent take one more. omp would, so there it waits for the
   * next prompt.
   */
  const deliverLate = (content: string) =>
    pi.sendMessage(
      { customType: "impression", content, display: false },
      process.versions.bun ? { deliverAs: "nextTurn" } : { triggerTurn: false },
    );

  pi.on("session_start", async (_event, ctx) => {
    current++;
    injected = false;
    seen.clear();
    given = 0;
    if (ctx.hasUI) ctx.ui.setStatus?.("impression", undefined);
    sent = ctx.sessionManager.getEntries().length;
    const cli = await deps.loadCli();
    loaded = cli;
    clearIfOff(ctx);
    // Everything session start has for the person goes out in one notify, at the end.
    const notices: { text: string; warn?: boolean }[] = [];
    // After an update, show what changed, once. Checked only with a UI, so a print-mode
    // run doesn't use up the notice. pi (1.5+) already shows the package's CHANGELOG.md
    // under "Extension Updates", so only omp (on Bun) needs this one.
    if (ctx.hasUI && process.versions.bun) {
      const note = cli?.upgradeNotice?.(cli.VERSION);
      if (note) notices.push({ text: note });
    }
    lib = connect(cli);
    // The staleness check runs in a detached CLI process, at most once an hour per project.
    if (lib && SCRIPT)
      try {
        lib.cli.startRecheck?.(ctx.cwd, "pi", { script: SCRIPT, node: NODE });
      } catch {}
    const opts = {
      session: sessionId(ctx),
      agent: "pi",
      showChanges: showChanges(ctx),
    };
    if (!lib) {
      context = "";
      // Installed but nobody signed in: say so, or it looks like it works.
      if (cli?.NOT_SIGNED_IN)
        notices.push({ text: cli.NOT_SIGNED_IN, warn: true });
      notifyAll(ctx, notices);
      return;
    }
    // Older bundles have only sessionStartContext.
    if (!lib.cli.sessionStart) {
      context =
        (await lib.cli.sessionStartContext(lib.client, ctx.cwd, opts)) ?? "";
      notifyAll(ctx, notices);
      return;
    }
    const start = await lib.cli.sessionStart(lib.client, ctx.cwd, opts);
    context = start?.context ?? "";
    given = start?.count ?? 0;
    if (given > 0) {
      // Memories went in: a footer count, updated as prompts find more.
      showGiven(ctx);
    } else {
      // Nothing yet: one line saying this repo can't be saved, or memories are on their way.
      const notice = ctx.hasUI
        ? lib.cli.sessionStartNotice(start, lib.cli.loadConfig().url)
        : null;
      if (notice)
        notices.push({ text: notice, warn: start?.reachable === false });
    }
    for (const line of changeLines(ctx, start?.changes))
      notices.push({ text: line });
    notifyAll(ctx, notices);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    // pi marks the kind of message; omp has no `messageType`, and its only
    // non-prompt start is a revived subagent.
    const e = event as { messageType?: string; reason?: string };
    if (e.messageType !== undefined && e.messageType !== "user") return;
    if (e.reason === "revive") return;
    clearIfOff(ctx);
    const parts: string[] = [];
    if (!injected && context) {
      injected = true;
      parts.push(context);
    }
    // Search on each substantial prompt, skipping memories already shown this session.
    // Change notices ride on the same request; a short prompt makes none, so its
    // changes wait for the next prompt that searches.
    const prompt = event.prompt?.trim() ?? "";
    const opts = {
      session: sessionId(ctx),
      agent: "pi",
      showChanges: showChanges(ctx),
      entries: ctx.sessionManager.getEntries(),
    };
    // Older bundles have only promptContext.
    const search = (l: NonNullable<typeof lib>) =>
      l.cli.promptSearch
        ? l.cli.promptSearch(l.client, ctx.cwd, prompt, opts)
        : l.cli
            .promptContext(l.client, ctx.cwd, prompt, opts)
            .then((context: string | null) => ({ context }));
    type Found = { context?: string | null; changes?: unknown } | null;
    let result: Found = null;
    if (lib && prompt.length >= MIN_PROMPT_CHARS) {
      let late = false;
      const session = current;
      const answer: Promise<Found> = search(lib);
      result = await Promise.race([
        answer,
        new Promise<null>((r) =>
          setTimeout(() => {
            late = true;
            r(null);
          }, 2_000).unref(),
        ),
      ]);
      // The server or its database was asleep. The prompt goes on, and the answer follows.
      if (late)
        answer
          .then((r) => {
            const text = session === current && unseen(ctx, r?.context);
            if (text) deliverLate(text);
          })
          .catch(() => {});
    }
    // A late answer shows no changes and leaves the cursor, so they show next time.
    notifyAll(
      ctx,
      changeLines(ctx, result?.changes).map((text) => ({ text })),
    );
    const found = unseen(ctx, result?.context);
    if (found) parts.push(found);
    if (!parts.length) return;
    return {
      message: {
        customType: "impression",
        content: parts.join("\n\n"),
        display: false,
      },
    };
  });

  // After an edit, the earlier commit it goes back on is added to the tool's result, so
  // the agent reads it with the change still in mind. Reads local git only, within a
  // time limit, so it works signed out too. Older bundles don't have it.
  pi.on("tool_result", async (event, ctx) => {
    try {
      if (event.isError || !["edit", "write"].includes(event.toolName)) return;
      if (!loaded?.dejaVuAfterEdit || loaded.loadConfig().dejaVu === false)
        return;
      const voice = await loaded.dejaVuAfterEdit(ctx.cwd, event.input?.path, {
        session: sessionId(ctx),
      });
      if (!voice) return;
      notifyAll(ctx, [{ text: voice.notice }]);
      return {
        content: [
          ...event.content,
          { type: "text" as const, text: voice.context },
        ],
        // pi drops this when only `content` comes back.
        ...(event.structuredContent === undefined
          ? {}
          : { structuredContent: event.structuredContent }),
      };
    } catch {}
  });

  // Mid-conversation: after each settled run, send what's new once enough has built up.
  // omp has no `agent_settled`, so `agent_end` covers it there. In pi both fire, and
  // the second finds nothing new to send.
  pi.on("agent_settled", async (_event, ctx) => flush(ctx, CHUNK_CHARS));
  pi.on("agent_end", async (_event, ctx) => flush(ctx, CHUNK_CHARS));

  pi.on("session_shutdown", async (event, ctx) => {
    current++;
    if ((event as { reason?: string }).reason === "reload") return;
    flush(ctx, 1, true);
  });
}
