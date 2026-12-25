import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveProject } from "@impression/shared";

/** How far back to look, in entries of the branch: about the last few turns. */
const RECENT_ENTRIES = 60;
/** Every prompt waits for this, so it looks at few checkouts and has its own short limit. */
const RECENT_CHECKOUTS = 10;
const RECENT_REPOS = 2;
const LIMIT_MS = 300;

/** A tool call that ran and succeeded. */
interface Ran {
  name: string;
  arguments?: { path?: unknown };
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

/** The checkout holding the file a call read or changed, or null. */
function checkoutOf(call: Ran, cwd: string): string | null {
  const path = call.arguments?.path;
  if (!["read", "edit", "write"].includes(call.name)) return null;
  if (typeof path !== "string" || !path) return null;
  try {
    const file = realpathSync(
      resolve(cwd, path.replace(/^~(?=\/|$)/, homedir())),
    );
    if (!statSync(file).isFile()) return null;
    for (let dir = dirname(file); ; dir = dirname(dir)) {
      if (existsSync(join(dir, ".git"))) return dir;
      if (dir === dirname(dir)) return null;
    }
  } catch {
    return null;
  }
}

/**
 * Keys of the other repos whose files a pi session last read or changed, latest first,
 * from its active branch. A wrong repo would show one client's memories in another's
 * session, so a command never counts (its text doesn't prove where it ran), and git is
 * asked every time, as a folder can come to hold another repo.
 */
export function workedRepos(
  branch: unknown[],
  cwd: string,
  sessionKey: string,
  deadline = Infinity,
): string[] {
  const by = Math.min(deadline, Date.now() + LIMIT_MS);
  const checkouts = new Set<string>();
  const repos = new Set<string>();
  try {
    for (const call of ranCalls(branch as PiEntry[])) {
      const dir = checkoutOf(call, cwd);
      if (!dir || checkouts.has(dir)) continue;
      checkouts.add(dir);
      const { key } = resolveProject(dir, by);
      if (!key.startsWith("path:") && key !== sessionKey) repos.add(key);
      if (repos.size >= RECENT_REPOS || checkouts.size >= RECENT_CHECKOUTS)
        break;
    }
  } catch {
    // Other repos are a bonus: the session's own is searched without them.
  }
  return [...repos];
}
