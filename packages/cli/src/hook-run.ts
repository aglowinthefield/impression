import { spawn } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ApiClient, createClient } from "@impression/shared";
import { acceptChanges } from "./changes.js";
import { loadConfig } from "./config.js";
import { AFTER_EDIT_MS, dejaVuAfterEdit } from "./deja-vu-voice.js";
import {
  memoriesCount,
  NOT_SIGNED_IN,
  promptCount,
  promptSearch,
  sessionStart,
  sessionStartNotice,
} from "./hook.js";
import {
  type Agent,
  agentArg,
  type HookInput,
  foreignHost,
  formatAfterEdit,
  formatPrompt,
  formatSessionStart,
  hookCwd,
  hookSessionId,
  hookTranscript,
  parseHookInput,
  sessionAgent,
  sessionMode,
  showsNotice,
} from "./hook-io.js";
import {
  LATE_LIMIT_MS,
  latePrompt,
  type MissedPrompt,
  startLatePrompt,
  takeLate,
} from "./late-prompt.js";
import { recheckProject, startRecheck } from "./recheck.js";
import { lastEntries, sendSession } from "./session-end.js";
import { writeOut } from "./write-out.js";

/** Stdin as text. Gives up after `ms`, and reads nothing from a terminal. */
function readStdin(ms: number): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let data = "";
    process.stdin.on("data", (d) => {
      data += d;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
    setTimeout(() => resolve(data), ms).unref();
  });
}

/** How long the prompt hook waits for the server before the prompt goes on without it (agents/I2). */
export const PROMPT_TIMEOUT_MS = 2000;

const LATE = Symbol("late");

/** `p`'s result, or LATE once `ms` pass first. */
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof LATE> {
  return Promise.race([
    p,
    new Promise<typeof LATE>((r) => setTimeout(r, ms, LATE).unref()),
  ]);
}

/** Memory lines from two searches under the first one's header, each line once. */
function mergeContexts(a: string | null, b: string | null): string | null {
  if (!a || !b) return a ?? b;
  return [...new Set([...a.split("\n"), ...b.split("\n")])].join("\n");
}

const foundNotice = (context: string | null) =>
  context
    ? `Impression found ${memoriesCount(promptCount(context))} for this prompt.`
    : null;

/** Joins the lines of a notice for the person, or null when there are none. */
const noticeOf = (lines: (string | null)[]) =>
  lines.filter((l): l is string => !!l).join("\n") || null;

/**
 * The session-start hook's output: memories for the agent, and for the person a
 * notice plus any change lines. Change lines go only where the person sees them.
 */
export async function sessionStartOutput(
  agent: Agent,
  input: HookInput,
  client: ApiClient,
  config: { url: string; showChanges?: boolean },
): Promise<string | null> {
  const start = await sessionStart(client, hookCwd(input), {
    session: hookSessionId(input),
    agent: sessionAgent(agent),
    showChanges: showsNotice(agent) ? config.showChanges : undefined,
  });
  const lines = showsNotice(agent) ? acceptChanges(start?.changes) : [];
  return formatSessionStart(
    agent,
    start?.context ?? null,
    noticeOf([
      sessionStartNotice(
        start,
        config.url,
        !input.source || input.source === "startup",
      ),
      ...lines,
    ]),
  );
}

/**
 * The prompt hook's output. The search, and the change notices that ride on it,
 * get PROMPT_TIMEOUT_MS; a late answer shows nothing and leaves the cursor alone.
 * `onLate` then gets the prompt, to ask again without anyone waiting. Memories an
 * earlier prompt missed that way come first.
 */
export async function promptOutput(
  agent: Agent,
  stdin: string,
  client: ApiClient,
  config: { showChanges?: boolean },
  timeoutMs = PROMPT_TIMEOUT_MS,
  onLate?: (missed: MissedPrompt) => void,
): Promise<string | null> {
  // pi pipes the prompt text itself; the other agents send their hook JSON.
  const input = agent === "pi" ? {} : parseHookInput(stdin);
  const prompt = agent === "pi" ? stdin : (input.prompt ?? "");
  const session = hookSessionId(input);
  const transcript = hookTranscript(input);
  const answer = await within(
    promptSearch(client, hookCwd(input), prompt, {
      session,
      entries: lastEntries(transcript),
      agent: sessionAgent(agent),
      showChanges: showsNotice(agent) ? config.showChanges : undefined,
    }),
    timeoutMs,
  );
  if (answer === LATE && session)
    onLate?.({ cwd: hookCwd(input), prompt, session, transcript });
  const r = answer === LATE ? null : answer;
  const ctx = mergeContexts(takeLate(session), r?.context ?? null);
  const lines = showsNotice(agent) ? acceptChanges(r?.changes) : [];
  return formatPrompt(agent, ctx, noticeOf([foundNotice(ctx), ...lines]));
}

/**
 * The prompt hook from its start: reading stdin and the search share one
 * PROMPT_TIMEOUT_MS budget (agents/I2), so the search gets only what reading left.
 */
export async function promptHook(
  agent: Agent,
  read: (ms: number) => Promise<string>,
  client: ApiClient,
  config: { showChanges?: boolean },
  budgetMs = PROMPT_TIMEOUT_MS,
  onLate?: (missed: MissedPrompt) => void,
): Promise<string | null> {
  const deadline = Date.now() + budgetMs;
  const stdin = await read(budgetMs);
  return promptOutput(
    agent,
    stdin,
    client,
    config,
    Math.max(0, deadline - Date.now()),
    onLate,
  );
}

/**
 * `impression hook <sub> --agent <agent>`. A hook without `--agent` was written by an
 * older setup; it does nothing, so it can't run alongside a plugin's hook. Neither does
 * a hook running inside an agent it wasn't written for.
 */
export async function runHook(
  sub: string | undefined,
  args: string[],
  afterEditMs = AFTER_EDIT_MS,
): Promise<void> {
  const agent = agentArg(args);
  if (!agent || foreignHost(agent)) return;
  const mode = sessionMode();
  if (mode === "off" || (mode === "read" && sub === "session-end")) return;
  const config = loadConfig();
  if (sub === "after-edit") {
    // Reads local files only, so it works signed out and never asks the server.
    // Counted from the start of this process, which the edit has waited for too.
    const left = () => afterEditMs - performance.now();
    const input = parseHookInput(await readStdin(Math.max(0, left())));
    const session = hookSessionId(input);
    const voice = config.dejaVu
      ? await dejaVuAfterEdit(hookCwd(input), input.tool_input?.file_path, {
          session,
          limitMs: left(),
        })
      : null;
    const late = takeLate(session);
    const context = noticeOf([late, voice?.context ?? null]);
    const notice = noticeOf([foundNotice(late), voice?.notice ?? null]);
    if (context && notice)
      await writeOut(`${formatAfterEdit(agent, context, notice)}\n`);
    return;
  }
  if (!config.token) {
    // The plugin is installed but nobody signed in: say so once per session.
    if (sub === "session-start") {
      const out = formatSessionStart(agent, null, NOT_SIGNED_IN);
      if (out) await writeOut(`${out}\n`);
    }
    return;
  }
  const client = () => createClient(config.url, config.token as string);

  if (sub === "session-start") {
    const input = parseHookInput(await readStdin(1000));
    const out = await sessionStartOutput(agent, input, client(), config);
    if (out) await writeOut(`${out}\n`);
    startRecheck(hookCwd(input), agent);
    return;
  }

  if (sub === "recheck") {
    const cwd = cwdArg(args);
    if (!cwd) return;
    await Promise.race([
      recheckProject(client(), cwd),
      new Promise((r) => setTimeout(r, 120_000).unref()),
    ]);
    return;
  }

  if (sub === "prompt") {
    const out = await promptHook(
      agent,
      readStdin,
      client(),
      config,
      PROMPT_TIMEOUT_MS,
      (missed) => startLatePrompt(agent, missed),
    );
    if (out) await writeOut(`${out}\n`);
    return;
  }

  if (sub === "late-prompt") {
    const session = flagArg(args, "--session");
    if (session)
      await within(
        latePrompt(client(), session, { agent: sessionAgent(agent) }),
        LATE_LIMIT_MS,
      );
    return;
  }

  if (sub === "session-end") {
    const extract = args.includes("--extract");
    const upload = args.indexOf("--upload");
    if (upload >= 0) {
      await uploadCopy(args[upload + 1], agent, extract, client());
      return;
    }
    const input = parseHookInput(await readStdin(2000));
    const transcript = hookTranscript(input);
    if (!transcript) return;
    handOff(transcript, hookCwd(input), hookSessionId(input), agent, extract);
  }
}

/**
 * Agents give a session-end hook a second or two before cancelling it, so the upload
 * runs in a detached child. The transcript is copied first: the agent may delete it
 * (pi does) or keep appending to it once the hook returns.
 * On Windows the detached child has no console, so every console program it runs
 * (git) opens its own window unless it is spawned with `windowsHide: true`.
 */
function handOff(
  transcript: string,
  cwd: string,
  sessionKey: string | undefined,
  agent: Agent,
  extract: boolean,
): void {
  try {
    const dir = mkdtempSync(join(tmpdir(), "impression-end-"));
    copyFileSync(transcript, join(dir, "transcript"));
    writeFileSync(
      join(dir, "input.json"),
      JSON.stringify({ cwd, session_id: sessionKey }),
    );
    const child = spawn(
      process.execPath,
      [
        process.argv[1] as string,
        "hook",
        "session-end",
        "--agent",
        agent,
        "--upload",
        dir,
        ...(extract ? ["--extract"] : []),
      ],
      { detached: true, stdio: "ignore", cwd },
    );
    child.on("error", () => rmSync(dir, { recursive: true, force: true }));
    child.unref();
  } catch {}
}

/** The checkout `hook recheck` works on, from `--cwd <dir>`. */
export const cwdArg = (args: string[]) => flagArg(args, "--cwd");

/** The value after `name`, unless it is missing or another flag. */
function flagArg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  const v = i >= 0 ? args[i + 1] : undefined;
  return v && !v.startsWith("--") ? v : undefined;
}

/** The detached half: sends the copied transcript, then removes the copy. */
async function uploadCopy(
  dir: string | undefined,
  agent: Agent,
  extract: boolean,
  client: ReturnType<typeof createClient>,
): Promise<void> {
  if (!dir || dirname(dir) !== tmpdir().replace(/\/$/, "")) return;
  try {
    const { cwd, session_id } = JSON.parse(
      readFileSync(join(dir, "input.json"), "utf8"),
    );
    await Promise.race([
      sendSession(
        client,
        { transcript_path: join(dir, "transcript"), cwd, session_id },
        {
          extract,
          agent: sessionAgent(agent),
          sendInstructions: loadConfig().sendInstructions,
        },
      ),
      new Promise((r) => setTimeout(r, 120_000).unref()),
    ]);
  } catch {
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
