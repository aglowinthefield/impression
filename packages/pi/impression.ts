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
import { isAbsolute, join } from "node:path";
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
 * A client signed in as whoever is saved now, and `account`, which tells whether that
 * has changed since. In this process, so a search skips a node start-up. Null if the
 * library isn't loaded or nobody is signed in.
 */
// biome-ignore lint/suspicious/noExplicitAny: the library is loaded at runtime
function connect(cli: any) {
  try {
    if (!cli) return null;
    const { url, token } = cli.loadConfig();
    if (!token) return null;
    const client = cli.createClient(url, token, fetch, "pi");
    return { cli, client, account: `${url} ${token}` };
  } catch {
    return null;
  }
}

const SCRIPT =
  process.env.IMPRESSION_CLI ??
  local("../dist/impression.js", "../cli/dist/bin.js");

/** pi runs on node, so its own binary runs the CLI. omp runs on Bun, or as a compiled binary, so it uses node from PATH. */
const NODE = process.versions.bun ? onPath("node") : process.execPath;

/**
 * A program's full path. Started by its bare name it could come from the repo: Windows
 * looks in the working directory first, and PATH can hold a repo's own programs.
 */
function onPath(name: string): string {
  const windows = process.platform === "win32";
  const file = windows ? `${name}.exe` : name;
  const found = (process.env.PATH ?? "")
    .split(windows ? ";" : ":")
    .map((d) => (windows ? d.replaceAll('"', "") : d))
    .filter(
      (d) => isAbsolute(d) && !/[\\/]node_modules[\\/]\.bin[\\/]*$/i.test(d),
    )
    .map((d) => join(d, file))
    .find((f) => existsSync(f));
  // Not there: a path that doesn't exist fails quietly, as a missing program would.
  return found ?? fileURLToPath(new URL(file, import.meta.url));
}

/**
 * Runs the CLI in a detached node process that outlives this one, then deletes `dir`.
 * For the last chunk at shutdown: omp gives shutdown handlers 2 seconds, and
 * extraction takes longer.
 */
const HAND_OFF = `const [cli, bare, dir, input, ...args] = process.argv.slice(1);
const { execFileSync } = require("node:child_process");
try {
  execFileSync(cli ? process.execPath : bare, cli ? [cli, ...args] : args,
    { input, stdio: ["pipe", "ignore", "ignore"], timeout: 35000, windowsHide: true });
} catch {}
require("node:fs").rmSync(dir, { recursive: true, force: true });`;

function handOff(args: string[], cwd: string, input: string, dir: string) {
  try {
    const child = spawn(
      NODE,
      ["-e", HAND_OFF, SCRIPT ?? "", onPath("impression"), dir, input, ...args],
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
      : [onPath("impression"), args];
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

/** How long a prompt waits for its memories. */
const PROMPT_LIMIT_MS = 2_000;

/**
 * How long `pi -p` waits for a request. It stays open while one runs, so without this a
 * server that never answers would hang it.
 */
const PRINT_LIMIT_MS = 8_000;

/** `pi -p`. Older pi has no `mode`, so there it's any session without a UI. */
const isPrint = (ctx: { hasUI: boolean; mode?: string }) =>
  !ctx.hasUI && ctx.mode !== "json";
const printLimit = (ctx: Parameters<typeof isPrint>[0]) =>
  isPrint(ctx) ? AbortSignal.timeout(PRINT_LIMIT_MS) : undefined;

const FOUND_HEADER = "Memories from Impression that match this prompt:";
/** The agent may be done by then, so the text says which prompt it is about. */
const LATE_HEADER =
  "Memories from Impression that match the prompt before this, found after it started:";

/** The remembered memory trails off after this many characters. */
const THOUGHT_CHARS = 60;

/**
 * The footer while the agent works on a prompt that matched memories: how many, and the
 * start of the best match. On one line and without control characters, since it's drawn
 * in the terminal as is.
 */
function thought(lines: string[]): string {
  const text = (lines[0] ?? "")
    .replace(/^- /, "")
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
    .trim();
  const chars = [...text];
  const start =
    chars.length > THOUGHT_CHARS
      ? chars.slice(0, THOUGHT_CHARS).join("").trimEnd()
      : text.replace(/\.+$/, "");
  return `☁ ${lines.length} · ${start}…`;
}

const MCP_SCRIPT = local("../dist/impression-mcp.js", "../mcp/dist/bin.js");

/** What a prompt's search found. `recalled` is what session start already gave. */
type Found = {
  context?: string | null;
  recalled?: string[];
  changes?: unknown;
} | null;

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

  /** The memories among `text`'s lines, as they were given. */
  const memoryLines = (text: string) =>
    text.split("\n").filter((l) => l.startsWith("- "));
  /** The memories these session entries already hold. */
  const givenIn = (entries: unknown[]) =>
    entries.flatMap((e) => {
      const m = e as { customType?: string; content?: unknown };
      return m.customType === "impression" && typeof m.content === "string"
        ? memoryLines(m.content)
        : [];
    });

  // /impression lists what the footer counts. It reads the memories from the session's
  // own entries, so a resumed session shows what it was given before. Session-start
  // memories go in with the first prompt, so until then it lists those as waiting.
  if (typeof pi.registerCommand === "function")
    pi.registerCommand("impression", {
      description: "Show the memories Impression gave this session",
      handler: async (_args, ctx) => {
        try {
          const lines = givenIn(ctx.sessionManager.getEntries());
          const waiting = injected ? [] : memoryLines(context);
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
  type Footer = {
    hasUI: boolean;
    ui: { setStatus?(key: string, text: string | undefined): void };
  };
  /** Never throws: the memories still have to reach the agent. */
  const setFooter = (ctx: Footer, text: string | undefined) => {
    try {
      if (ctx.hasUI) ctx.ui.setStatus?.("impression", text);
    } catch {}
  };
  const showGiven = (ctx: Footer) => {
    setFooter(
      ctx,
      given > 0
        ? `Impression: ${given} ${given === 1 ? "memory" : "memories"} in this session`
        : undefined,
    );
  };
  /** Whether the agent is on a prompt, so a late answer can't leave its cloud behind. */
  let working = false;
  /** Shows what a search found as a cloud, memories the session already had included. */
  const showThought = (ctx: Footer, found: Found, fresh: string | null) => {
    // What is new to the session first, then what it had.
    const lines = [
      ...new Set([
        ...memoryLines(fresh ?? ""),
        ...memoryLines(found?.context ?? ""),
        ...(found?.recalled ?? []),
      ]),
    ];
    if (working && lines.length) setFooter(ctx, thought(lines));
  };
  const settle = (ctx: Footer) => {
    working = false;
    showGiven(ctx);
  };
  let injected = false;
  const seen = new Set<string>();
  /**
   * Goes up with every prompt and every change of session or branch. A search that
   * answers late is used only while this still has the value it started with.
   */
  let moment = 0;
  const moveOn = () => {
    moment++;
  };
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

  /** What a search found that this session wasn't given yet, as text for the agent. */
  const unseen = (
    header: string,
    found: string | null | undefined,
  ): string | null => {
    const lines = memoryLines(found ?? "").filter((l) => !seen.has(l));
    if (!lines.length) return null;
    for (const l of lines) seen.add(l);
    given += lines.length;
    return `${header}\n${lines.join("\n")}`;
  };

  // A message typed while the agent works is a new prompt too, and only `input` sees it.
  pi.on("input", moveOn);
  pi.on("session_tree", moveOn);

  pi.on("session_start", async (_event, ctx) => {
    moveOn();
    injected = false;
    seen.clear();
    // A resumed or forked session brings the memories its branch was given along.
    const { sessionManager: sm } = ctx;
    for (const l of givenIn(sm.getBranch?.() ?? sm.getEntries())) seen.add(l);
    given = 0;
    settle(ctx);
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
      signal: printLimit(ctx),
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
      for (const l of memoryLines(context)) seen.add(l);
      notifyAll(ctx, notices);
      return;
    }
    const start = await lib.cli.sessionStart(lib.client, ctx.cwd, {
      ...opts,
      onNoAnswer: () => {
        const text = ctx.hasUI ? cli.outageNotice() : null;
        if (text) notices.push({ text, warn: true });
      },
    });
    context = start?.context ?? "";
    for (const l of memoryLines(context)) seen.add(l);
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
    // Everything from here to the search's answer shares this limit (agents/I2).
    const deadline = Date.now() + PROMPT_LIMIT_MS;
    moveOn();
    working = true;
    clearIfOff(ctx);
    const parts: string[] = [];
    if (!injected && context) {
      injected = true;
      // Fetched when the session opened: not for someone who signed in or out since.
      if (connect(loaded)?.account === lib?.account) parts.push(context);
      else given = 0;
    }
    // Search on each substantial prompt, skipping memories already shown this session.
    // Change notices ride on the same request; a short prompt makes none, so its
    // changes wait for the next prompt that searches.
    const prompt = event.prompt?.trim() ?? "";
    const opts = {
      session: sessionId(ctx),
      agent: "pi",
      showChanges: showChanges(ctx),
      deadline,
      recall: ctx.hasUI,
      signal: printLimit(ctx),
    };
    // Older bundles have only promptContext.
    const search = (l: NonNullable<ReturnType<typeof connect>>) =>
      l.cli.promptSearch
        ? l.cli.promptSearch(l.client, ctx.cwd, prompt, opts)
        : l.cli
            .promptContext(l.client, ctx.cwd, prompt, opts)
            .then((context: string | null) => ({ context }));
    let result: Found = null;
    // Connected anew for each prompt, so no search runs as an account the person left.
    const asker = prompt.length >= MIN_PROMPT_CHARS ? connect(loaded) : null;
    if (asker) {
      const asked = moment;
      const sameAccount = () => connect(loaded)?.account === asker.account;
      const answer: Promise<Found> = search(asker);
      const late = Symbol();
      const first = await Promise.race([
        answer,
        new Promise<typeof late>((r) =>
          setTimeout(r, Math.max(0, deadline - Date.now()), late).unref(),
        ),
      ]);
      if (first !== late) result = sameAccount() ? first : null;
      // The server was asleep. The prompt goes on, and pi adds the answer once the running
      // tools are done, without making the agent take another step. omp would, so not there.
      // Nor in `pi -p`, which prints nothing when this comes after the agent's last message.
      else if (!process.versions.bun && !isPrint(ctx))
        void answer
          .then((r) => {
            if (asked !== moment || !sameAccount()) return;
            const content = unseen(LATE_HEADER, r?.context);
            if (!working) showGiven(ctx);
            showThought(ctx, r, content);
            if (content)
              pi.sendMessage(
                { customType: "impression", content, display: false },
                { triggerTurn: false },
              );
          })
          .catch(() => {});
    }
    // A late answer shows no changes and leaves the cursor, so they show next time.
    notifyAll(
      ctx,
      changeLines(ctx, result?.changes).map((text) => ({ text })),
    );
    const found = unseen(FOUND_HEADER, result?.context);
    showGiven(ctx);
    showThought(ctx, result, found);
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
  pi.on("agent_end", async (_event, ctx) => {
    settle(ctx);
    flush(ctx, CHUNK_CHARS);
  });

  pi.on("session_shutdown", async (event, ctx) => {
    moveOn();
    if ((event as { reason?: string }).reason === "reload") return;
    flush(ctx, 1, true);
  });
}
