import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { resolveProject } from "@impression/shared";

/** How far back to look, in entries of the branch: about the last few turns. */
const RECENT_ENTRIES = 60;
/** Every prompt waits for this, so it looks at few folders and has its own short limit. */
const RECENT_DIRS = 10;
const RECENT_REPOS = 2;
const LIMIT_MS = 300;

/** A tool call that ran and succeeded. */
interface Ran {
  name: string;
  arguments?: { path?: unknown; command?: unknown };
}
interface PiEntry {
  message?: {
    role?: string;
    content?: unknown;
    toolCallId?: string;
    isError?: boolean;
    /** What a codemode script really called, which its code can't tell. */
    nestedCalls?: { calls?: (Ran & { status?: string })[] };
  };
}

/** The branch's successful tool calls, latest first. A call without a result didn't run. */
function ranCalls(branch: PiEntry[]): Ran[] {
  const done = new Set<string>();
  const out: Ran[] = [];
  for (const { message: m } of branch.slice(-RECENT_ENTRIES).reverse()) {
    if (m?.role === "toolResult") {
      if (!m.isError && m.toolCallId) done.add(m.toolCallId);
      for (const c of (m.nestedCalls?.calls ?? []).toReversed())
        if (c.status === "ok") out.push(c);
    } else if (m?.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content.toReversed())
        if (b?.type === "toolCall" && done.has(b.id)) out.push(b);
    }
  }
  return out;
}

/** A command's working directory when it opens with a plain `cd`. Nothing else in it counts. */
const OPENING_CD = /^\s*cd\s+([^\s;&|()<>'"`$\\*?[\]{}#]+)[ \t]*(?:&&|;|\n|$)/;

/** The folder a call really worked in, or null: a file it read or changed, or where it ran. */
function folderOf(call: Ran, cwd: string): string | null {
  const { path, command } = call.arguments ?? {};
  const file = ["read", "edit", "write"].includes(call.name);
  const given = file
    ? path
    : call.name === "bash" && typeof command === "string"
      ? OPENING_CD.exec(command)?.[1]
      : undefined;
  if (typeof given !== "string" || !given) return null;
  try {
    const real = realpathSync(
      resolve(cwd, given.replace(/^~(?=\/|$)/, homedir())),
    );
    const stat = statSync(real);
    if (file) return stat.isFile() ? dirname(real) : null;
    return stat.isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** A folder's repo is looked up once per process; null when it has no remote. */
const repoOf = new Map<string, string | null>();

/**
 * Keys of the other repos a pi session's last tool calls worked in, latest first, from
 * its active branch. A wrong repo would show one client's memories in another's session,
 * so only calls that ran and succeeded count, never text that names a path.
 */
export function workedRepos(
  branch: unknown[],
  cwd: string,
  sessionKey: string,
  deadline = Infinity,
): string[] {
  const by = Math.min(deadline, Date.now() + LIMIT_MS);
  const dirs = new Set<string>();
  const repos = new Set<string>();
  try {
    for (const call of ranCalls(branch as PiEntry[])) {
      const dir = folderOf(call, cwd);
      if (!dir || dirs.has(dir)) continue;
      dirs.add(dir);
      let key = repoOf.get(dir);
      if (key === undefined) {
        const found = resolveProject(dir, by).key;
        key = found.startsWith("path:") ? null : found;
        repoOf.set(dir, key);
      }
      if (key && key !== sessionKey) repos.add(key);
      if (repos.size >= RECENT_REPOS || dirs.size >= RECENT_DIRS) break;
    }
  } catch {
    // Other repos are a bonus: the session's own is searched without them.
  }
  return [...repos];
}
