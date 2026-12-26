import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  gitOutput,
  dirtyPaths,
  type AnchorRef,
  type ApiClient,
  configPath,
  resolveProject,
  summarizeChecks,
  verifyAnchors,
} from "@impression/shared";

const HOUR = 60 * 60 * 1000;
/** Memories sent to the model per run, so one big refactor can't run up a bill. */
export const MAX_RECHECKS = 20;
/** The server shows the model at most this much file text in total, so no file needs more. */
const MAX_FILE_CHARS = 40_000;
/** Files per recheck and length of the reason, as the server accepts them. */
const MAX_FILES = 20;
const MAX_REASON = 1000;
/** Bigger files are generated or binary, not something a memory describes. */
const MAX_READ_BYTES = 5_000_000;
/** Matches the server's page size for `/memories/anchored`. */
const PAGE = 500;
const MAX_PAGES = 20;
/** A lock older than this was left by a process that died holding it. */
const STALE_LOCK_MS = 60_000;

const throttleDir = (env: NodeJS.ProcessEnv) =>
  join(dirname(configPath(env)), "recheck");

/**
 * True at most once an hour per project, recording the run as it answers, so
 * sessions opened together don't all start a check. Each project has its own
 * timestamp file, written under a lock and replaced by rename, so concurrent
 * sessions can't both claim or lose another project's time. Any error means false.
 * The outage notice claims its day here too, under a name no project has.
 */
export function claimRecheck(
  projectKey: string,
  opts: { env?: NodeJS.ProcessEnv; now?: number; everyMs?: number } = {},
): boolean {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  try {
    const dir = throttleDir(env);
    mkdirSync(dir, { recursive: true });
    const file = join(
      dir,
      createHash("sha256").update(projectKey).digest("hex").slice(0, 32),
    );
    const lock = `${file}.lock`;
    let fd: number;
    try {
      fd = openSync(lock, "wx");
    } catch {
      // Another session is claiming right now. A lock left by a crash is cleared for the next one.
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS)
          rmSync(lock, { force: true });
      } catch {}
      return false;
    }
    try {
      let prev = Number.NaN;
      try {
        prev = Number(readFileSync(file, "utf8"));
      } catch {}
      // A time far in the future came from a wrong clock, and doesn't hold.
      if (Math.abs(now - prev) < (opts.everyMs ?? HOUR)) return false;
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, String(now));
      renameSync(tmp, file);
      return true;
    } finally {
      closeSync(fd);
      rmSync(lock, { force: true });
    }
  } catch {
    return false;
  }
}

/**
 * A file as committed at HEAD: null if HEAD doesn't have it, undefined if it
 * can't be sent (too big, a symlink, a submodule or a directory). The working
 * tree is never read, so the check judges what anchors move to.
 */
function headFile(root: string, path: string): string | null | undefined {
  if (gitOutput(root, "cat-file", "-e", `HEAD:${path}`) === null) return null;
  const entry = gitOutput(root, "ls-tree", "-l", "HEAD", "--", path) ?? "";
  const m = /^(\d+) (\w+) \S+ +(\d+|-)\t/.exec(entry);
  if (!m || m[1] === "120000" || m[2] !== "blob") return undefined;
  if (Number(m[3]) > MAX_READ_BYTES) return undefined;
  return gitOutput(root, "cat-file", "blob", `HEAD:${path}`) ?? undefined;
}

/** What the server accepts of the commits behind a recheck. */
const MAX_MESSAGES = 10_000;
const MAX_DIFF = 20_000;
/** Commits looked through for the one that brought in the memory's version of its files. */
const MAX_COMMITS = 50;

/**
 * The commit in HEAD's history whose `paths` are as they were at `sha`: `sha`
 * itself, or after a rebase or squash merge the newest commit that left them the
 * same. Undefined when there is none, such as on another branch.
 */
function sameFilesInHistory(
  root: string,
  sha: string,
  paths: string[],
): string | undefined {
  if (gitOutput(root, "merge-base", "--is-ancestor", sha, "HEAD") !== null)
    return sha;
  const fork = gitOutput(root, "merge-base", sha, "HEAD")?.trim();
  if (!fork) return undefined;
  const since = gitOutput(
    root,
    "log",
    "--format=%H",
    `--max-count=${MAX_COMMITS}`,
    `${fork}..HEAD`,
    "--",
    ...paths,
  );
  return [...(since ?? "").split("\n"), fork]
    .filter(Boolean)
    .find(
      (c) =>
        gitOutput(root, "diff", "--quiet", sha, c, "--", ...paths) !== null,
    );
}

/**
 * The messages and diff of the commits that changed `paths` since `shas`, so the
 * check can tell a deliberate change from a careless one. Undefined when git
 * can't say exactly which commits those were, or their messages don't all fit:
 * a memory must not object because its answer was left out.
 */
function changeSince(
  root: string,
  shas: string[],
  paths: string[],
): { message: string; diff: string } | undefined {
  const [sha, ...others] = [...new Set(shas)];
  if (!sha || others.length > 0) return undefined;
  const from = sameFilesInHistory(root, sha, paths);
  if (!from) return undefined;
  const range = `${from}..HEAD`;
  // Full history, since a pull request's title is on its merge commit.
  const message = gitOutput(
    root,
    "log",
    "--full-history",
    "--format=%B",
    range,
    "--",
    ...paths,
  )?.trim();
  if (!message || message.length > MAX_MESSAGES) return undefined;
  const diff = gitOutput(root, "diff", "--no-color", range, "--", ...paths);
  return diff ? { message, diff: clip(diff, MAX_DIFF) } : undefined;
}

/**
 * Whether a file `HEAD` doesn't have was already gone at the anchor's commit, with
 * no commit touching it since. A memory that objects keeps such an anchor, so that
 * restoring the file is noticed; until then there is nothing new to check.
 */
const stillGone = (root: string, a: AnchorRef) =>
  gitOutput(root, "cat-file", "-e", `HEAD:${a.path}`) === null &&
  gitOutput(root, "cat-file", "-e", `${a.commitSha}:${a.path}`) === null &&
  gitOutput(
    root,
    "log",
    "-1",
    "--format=%H",
    `${a.commitSha}..HEAD`,
    "--",
    a.path,
  ) === "";

interface Anchored {
  id: string;
  anchors: (AnchorRef & { id: string })[];
}

async function listAnchored(
  client: ApiClient,
  project: string,
): Promise<Anchored[]> {
  const all: Anchored[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const { items } = (await client.get(
      `/memories/anchored?${new URLSearchParams({ project, offset: String(page * PAGE) })}`,
    )) as { items: Anchored[] };
    all.push(...(items ?? []));
    if ((items?.length ?? 0) < PAGE) break;
  }
  return all;
}

const clip = (s: string, n: number) =>
  s.length > n ? `${s.slice(0, n - 3)}...` : s;

/**
 * Checks the project's anchored memories against HEAD of this checkout and sends
 * each stale one, with its changed files as committed and the commits that
 * changed them, to the server to keep, rewrite, retire or object. Memories with an
 * anchored path that has uncommitted changes wait until it is committed. Only the
 * anchors checked here are reported as checked, so the server leaves the rest
 * alone. Returns how many were sent. Never throws.
 */
export async function recheckProject(
  client: ApiClient,
  cwd: string,
  limit = MAX_RECHECKS,
): Promise<number> {
  try {
    const root = gitOutput(cwd, "rev-parse", "--show-toplevel")?.trim();
    const head = root && gitOutput(root, "rev-parse", "HEAD")?.trim();
    if (!root || !head) return 0;
    const p = resolveProject(cwd);
    const items = await listAnchored(client, p.key);
    const dirty = dirtyPaths(
      root,
      items.flatMap((m) => m.anchors),
    );
    if (!dirty) return 0;
    const changed = new Map<string, Set<string> | null>();
    let sent = 0;
    for (const m of items) {
      if (sent >= limit) break;
      if (
        m.anchors.some(
          (a) => dirty.has(a.path) || !/^[0-9a-f]{7,64}$/i.test(a.commitSha),
        )
      )
        continue;
      const checks = verifyAnchors(root, m.anchors, changed, dirty).map(
        (check, i) => {
          const a = m.anchors[i];
          return check.state === "stale" && a && stillGone(root, a)
            ? { state: "ok" as const }
            : check;
        },
      );
      const summary = summarizeChecks(checks);
      if (summary.state !== "stale") continue;
      const paths = [
        ...new Set(
          m.anchors
            .filter((_, i) => checks[i]?.state === "stale")
            .map((a) => a.path),
        ),
      ].slice(0, MAX_FILES);
      const files = paths.map((path) => {
        const content = headFile(root, path);
        if (typeof content !== "string") return { path, content };
        return content.length > MAX_FILE_CHARS
          ? {
              path,
              content: content.slice(0, MAX_FILE_CHARS),
              size: content.length,
            }
          : { path, content };
      });
      // An unreadable file would look deleted to the server, which drops its anchor.
      if (files.some((f) => f.content === undefined)) continue;
      const sentPaths = new Map(files.map((f) => [f.path, f.content]));
      const checked = m.anchors.flatMap((a, i) => {
        const state = checks[i]?.state;
        if (state === "ok") return [{ id: a.id }];
        if (state !== "stale" || !sentPaths.has(a.path)) return [];
        // Stale with its file still there and a symbol: the symbol is what went.
        return a.symbol && sentPaths.get(a.path) !== null
          ? [{ id: a.id, symbolGone: true }]
          : [{ id: a.id }];
      });
      const change = changeSince(
        root,
        m.anchors
          .filter(
            (a, i) => checks[i]?.state === "stale" && sentPaths.has(a.path),
          )
          .map((a) => a.commitSha),
        paths,
      );
      sent++;
      try {
        await client.post(`/memories/${m.id}/recheck`, {
          reason: clip(summary.reason ?? "anchored files changed", MAX_REASON),
          commitSha: head,
          files,
          checked,
          ...(change ? { change } : {}),
        });
      } catch {}
    }
    return sent;
  } catch {
    return 0;
  }
}

/**
 * The staleness check reads files and waits on the model, too slow for session
 * start, so it runs as `hook recheck` in a detached child, at most once an hour
 * per project. `script` is the CLI's entry file; the hooks run inside it, the pi
 * extension passes its own path. Outside a git checkout nothing starts. Returns
 * whether a check started. Never throws.
 */
export function startRecheck(
  cwd: string,
  agent: string,
  opts: { script?: string; env?: NodeJS.ProcessEnv; node?: string } = {},
): boolean {
  try {
    const script = opts.script ?? process.argv[1];
    if (!script) return false;
    const key = resolveProject(cwd).key;
    if (key.startsWith("path:")) return false;
    if (!claimRecheck(key, { env: opts.env })) return false;
    const child = spawn(
      opts.node ?? process.execPath,
      [script, "hook", "recheck", "--agent", agent, "--cwd", cwd],
      { detached: true, stdio: "ignore", cwd, env: opts.env ?? process.env },
    );
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
