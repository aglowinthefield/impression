import { type ApiClient, resolveProject } from "@impression/shared";
import { openChanges, type PendingChanges } from "./changes.js";
import { workedRepos } from "./worked-repos.js";

/** A memory as one line of a list, so none of it reads as another memory. */
const oneLine = (content: string) =>
  content.replace(/\s*[\r\n\u2028\u2029]\s*/g, " ");

/** Who is being served, so the server can log which memories reached which session. */
export interface ServeOptions {
  /** The agent's own session id. */
  session?: string;
  /** The agent name sessions are stored under, e.g. "claude-code" or "pi". */
  agent?: string;
  /**
   * Ask for change notices: true sends this repo's cursor, false deletes it. Leave
   * it out where nobody would see the lines.
   */
  showChanges?: boolean;
}

interface Core {
  items: { content: string; tags?: string[] }[];
  /** False when this request can't store sessions for the project (a repo the GitHub app doesn't reach). */
  reachable?: boolean;
  changes?: unknown;
}

/** What session start found: the text to inject, and whether this repo's sessions can be saved. */
export interface SessionStart {
  context: string | null;
  /** False when the server can't store sessions for this repo. Undefined from older servers. */
  reachable?: boolean;
  /** The project key and name the session resolves to. */
  key: string;
  name: string;
  /** How many memories the context holds. */
  count: number;
  /** The changes the server sent, for `acceptChanges` once they will be shown. */
  changes?: PendingChanges;
}

/**
 * Fetches the core memories for session start. Null when the API is unreachable.
 * A hook must never break the session, so every failure ends in null.
 */
export async function sessionStart(
  client: ApiClient,
  cwd: string,
  opts: ServeOptions & { budget?: number } = {},
): Promise<SessionStart | null> {
  try {
    const p = resolveProject(cwd);
    const qs = new URLSearchParams({
      project: p.key,
      budget: String(opts.budget ?? 800),
    });
    if (p.pathPrefix) qs.set("path", p.pathPrefix);
    if (opts.session) qs.set("session", opts.session);
    if (opts.agent) qs.set("agent", opts.agent);
    const changes = openChanges(p.key, opts.showChanges);
    if (changes) qs.set("changesSince", changes.since);
    const core = (await client.get(`/core?${qs}`)) as Core;
    const items = core.items ?? [];
    const practices = items.filter((i) => i.tags?.includes("practice"));
    const facts = items.filter((i) => !i.tags?.includes("practice"));
    const context = items.length
      ? [
          ...(practices.length > 0
            ? [
                "How this user likes to work (from Impression; follow these when they apply):",
                ...practices.map((i) => `- ${oneLine(i.content)}`),
              ]
            : []),
          ...(facts.length > 0
            ? [
                `Saved memories for ${p.name} (from Impression; use the impression search tool for more):`,
                ...facts.map((i) => `- ${oneLine(i.content)}`),
              ]
            : []),
        ].join("\n")
      : null;
    return {
      context,
      reachable: core.reachable,
      key: p.key,
      name: p.name,
      count: items.length,
      ...(changes
        ? { changes: { ...changes.pending, value: core.changes } }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Builds the text injected at session start, or null when there is nothing to
 * show or the API is unreachable.
 */
export async function sessionStartContext(
  client: ApiClient,
  cwd: string,
  opts: ServeOptions & { budget?: number } = {},
): Promise<string | null> {
  return (await sessionStart(client, cwd, opts))?.context ?? null;
}

/** Session-start notice when the plugin is installed but nobody signed in. */
export const NOT_SIGNED_IN =
  "Impression isn't signed in, so it won't remember this session. Run: npx @aglowinthefield/impression setup";

/** "1 memory", "4 memories". */
export const memoriesCount = (n: number) =>
  `${n} ${n === 1 ? "memory" : "memories"}`;

/**
 * One line for the person (not the agent) at session start, so they can see
 * Impression at work: how many memories it gave the agent, how to save one,
 * or why this repo's sessions can't be saved. A session that isn't `fresh`
 * (resumed, cleared or compacted) has had the tip already.
 */
export function sessionStartNotice(
  s: SessionStart | null,
  url: string,
  fresh = true,
): string | null {
  if (!s) return null;
  if (s.reachable === false)
    return `Impression can't reach ${s.key}, so this session won't be saved. Install the Impression GitHub app on that repo's account: ${url.replace(/\/+$/, "")}/start#repos`;
  if (!s.context && !fresh) return null;
  if (!s.context)
    return `Impression is on. To save a decision now, tell your agent: “Remember this in Impression.” Review memories at ${url.replace(/\/+$/, "")}.`;
  return `Impression gave the agent ${memoriesCount(s.count)} for ${s.name}.`;
}

/** How many memories a prompt context holds (its "- " lines). */
export const promptCount = (context: string) =>
  context.split("\n").filter((l) => l.startsWith("- ")).length;

/** What a prompt's search found: the text to inject, and the changes the server sent. */
export interface PromptSearch {
  context: string | null;
  changes?: PendingChanges;
}

/**
 * Memories relevant to one prompt, and the change notices that came with them.
 * Null when the API is unreachable. Run on every prompt, so it keeps the result short.
 */
export async function promptSearch(
  client: ApiClient,
  cwd: string,
  prompt: string,
  opts: ServeOptions & {
    limit?: number;
    /** When the prompt goes on, in epoch ms. Git work before the search stops there too. */
    deadline?: number;
    /** A pi session's active branch, to also search the repos it last worked in. */
    branch?: unknown[];
  } = {},
): Promise<PromptSearch | null> {
  try {
    const query = prompt.trim().slice(0, 2000);
    if (!query) return null;
    const p = resolveProject(cwd, opts.deadline);
    const changes = openChanges(p.key, opts.showChanges);
    const others = opts.branch
      ? workedRepos(opts.branch, cwd, p.key, opts.deadline)
      : [];
    const r = (await client.post("/search", {
      query,
      project: p.key,
      limit: opts.limit ?? 5,
      strict: true,
      source: "prompt",
      ...(others.length ? { alsoProjects: others } : {}),
      ...(p.pathPrefix ? { path: p.pathPrefix } : {}),
      ...(opts.session ? { session: opts.session } : {}),
      ...(opts.agent ? { agent: opts.agent } : {}),
      ...(changes ? { changesSince: changes.since } : {}),
    })) as {
      results?: { content: string; project?: string | null }[];
      changes?: unknown;
    };
    // Unnamed, the agent would take it to be about the repo the session is in.
    const from = (key?: string | null) =>
      key && others.includes(key)
        ? `In ${key.slice(key.indexOf("/") + 1)}: `
        : "";
    const context = r.results?.length
      ? [
          "Memories from Impression that match this prompt:",
          ...r.results.map((m) => `- ${from(m.project)}${oneLine(m.content)}`),
        ].join("\n")
      : null;
    return {
      context,
      ...(changes ? { changes: { ...changes.pending, value: r.changes } } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Memories relevant to one prompt, or null when none match or the API is
 * unreachable. Run on every prompt, so it keeps the result short.
 */
export async function promptContext(
  client: ApiClient,
  cwd: string,
  prompt: string,
  opts: ServeOptions & { limit?: number } = {},
): Promise<string | null> {
  return (await promptSearch(client, cwd, prompt, opts))?.context ?? null;
}
