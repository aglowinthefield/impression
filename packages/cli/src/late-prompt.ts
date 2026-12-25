/**
 * What a prompt's search finds after the prompt went on without it. A hook is a
 * process per event, so a detached one asks again and leaves the answer in a file for
 * the session's next hook to hand over: after an edit, or with the next prompt.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type ApiClient, configPath } from "@impression/shared";
import { promptSearch, type ServeOptions } from "./hook.js";
import type { Agent } from "./hook-io.js";
import { lastEntries } from "./session-end.js";

/** How long the detached search waits. A sleeping database wakes in seconds. */
export const LATE_LIMIT_MS = 30_000;
/** Past this the agent has moved on, and the memories would only be in the way. */
const STALE_MS = 10 * 60_000;

const lateDir = (env: NodeJS.ProcessEnv) =>
  join(dirname(configPath(env)), "late");

/** A session's file. `kind` is "ask" for the question and "found" for its answer. */
const lateFile = (
  session: string,
  kind: "ask" | "found",
  env: NodeJS.ProcessEnv,
) =>
  join(
    lateDir(env),
    `${createHash("sha256").update(session).digest("hex").slice(0, 16)}.${kind}`,
  );

/** Replaces the file in one step, readable by this person only: it holds prompt or memory text. */
function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

/** Reads and removes the file. Of two hooks at once only one gets it. Null when missing or old. */
function take(file: string): string | null {
  const mine = `${file}.${randomUUID()}`;
  try {
    renameSync(file, mine);
  } catch {
    return null;
  }
  try {
    if (Date.now() - statSync(mine).mtimeMs > STALE_MS) return null;
    return readFileSync(mine, "utf8");
  } catch {
    return null;
  } finally {
    rmSync(mine, { force: true });
  }
}

/** Deletes what no hook came back for. */
function sweep(env: NodeJS.ProcessEnv): void {
  for (const name of readdirSync(lateDir(env))) {
    const file = join(lateDir(env), name);
    try {
      if (Date.now() - statSync(file).mtimeMs > STALE_MS)
        rmSync(file, { force: true });
    } catch {}
  }
}

/** A prompt whose search ran out of time. */
export interface MissedPrompt {
  cwd: string;
  prompt: string;
  session: string;
  /** The session's transcript, for the other repos it last worked in. */
  transcript?: string;
}

/** Asks again in a process that outlives this hook. Never throws. */
export function startLatePrompt(agent: Agent, missed: MissedPrompt): void {
  try {
    const { session, prompt } = missed;
    const env = process.env;
    put(
      lateFile(session, "ask", env),
      JSON.stringify({ ...missed, prompt: prompt.slice(0, 2000) }),
    );
    sweep(env);
    const child = spawn(
      process.execPath,
      [
        process.argv[1] as string,
        "hook",
        "late-prompt",
        "--agent",
        agent,
        "--session",
        session,
      ],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    child.on("error", () => {});
    child.unref();
  } catch {}
}

/** The detached half: searches for the session's missed prompt and keeps what it finds. */
export async function latePrompt(
  client: ApiClient,
  session: string,
  opts: Pick<ServeOptions, "agent">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    const { cwd, prompt, transcript } = JSON.parse(
      take(lateFile(session, "ask", env)) ?? "null",
    ) as MissedPrompt;
    const r = await promptSearch(client, cwd, prompt, {
      ...opts,
      session,
      entries: lastEntries(transcript),
    });
    if (r?.context) put(lateFile(session, "found", env), r.context);
  } catch {}
}

/** The memories an earlier prompt of this session missed, once. Null when there are none. */
export function takeLate(
  session: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return session ? take(lateFile(session, "found", env)) : null;
}
