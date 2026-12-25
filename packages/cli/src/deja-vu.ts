/**
 * What a repo's own history has to say about a change. When a change puts back what an
 * earlier commit replaced, takes out what one added as a fix, or turns a number back the
 * way it came, that commit's message says why it was the other way. Reads local git
 * only: no model, no server, no sign-in.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { gitPath } from "@impression/shared";

interface Hunk {
  file: string;
  line: number;
  minus: string[];
  plus: string[];
}

interface Commit {
  sha: string;
  /** Seconds since 1970. */
  time: number;
  author: string;
  message: string;
}

/** A place where a change goes back on an earlier commit. */
export interface WalkBack {
  file: string;
  line: number;
  /** `put-back`: old text is back. `taken-out`: a fix is gone. `turned`: a number goes back the way it came. */
  kind: "put-back" | "taken-out" | "turned";
  /** The text before the earlier commit, and after it. Empty when it only added or removed. */
  before: string;
  after: string;
  /** What the change made of it. */
  now: string;
  commit: { sha: string; author: string; date: string; why: string };
}

export interface WalkBacks {
  found: WalkBack[];
  /** Changed files worth a look, and how many of their histories were read in time. */
  files: number;
  read: number;
}

const DAY = 86_400;
/** A longer hunk in history says little about one line of it. */
const MAX_THEN_LINES = 8;
/** A commit with more hunks than this changed things wholesale. */
const MAX_COMMIT_HUNKS = 12;
/** Commits read per file, newest first. */
const HISTORY = 400;
const MAX_RENAMES = 5;
/** A longer hunk or line is generated or moved text, and comparing it takes long. */
const MAX_EDIT_LINES = 40;
const MAX_LINE_CHARS = 500;
/** How much may be rewritten at once for a fix lost in it to still be news. */
const MAX_REWRITE_LINES = 12;
const MAX_MESSAGE_CHARS = 8000;
const MAX_WHY_CHARS = 320;
/** More git output than this is a generated file's. */
const MAX_GIT_CHARS = 16_000_000;
/** A bigger file is generated or data. Comparing it would hold up the agent. */
const MAX_FILE_BYTES = 1_000_000;
/** One commit's change to one file: at most all of it, before and after. */
const MAX_PATCH_CHARS = 2 * MAX_FILE_BYTES;

/** Generated files, and prose, where going back means nothing. */
const SKIP_FILE =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|dist|build|vendor|node_modules|__snapshots__|locales?)(\/|$)|\.(snap|lock|min\.js|po|pot|svg|map|md|mdx|rst|txt)$|(^|\/)(changelog|changes|history)[^/]*$/i;
/** Lines that come and go for no reason worth telling. */
const DULL_LINE =
  /^\W*(import\b|from\b.*import|export .*from|use\b|\}? ?from\b|(const|let|var) .*require\(|__version__|"?version"?\s*[:=]|#include)|^[\w$]+,?$/;
/** Commits that move everything along: releases, merges, formatting. */
const CHORE =
  /^\W*(\w+(\([^)]*\))?!?: ?)?(release|bump|prepare|version|publish|v?\d+\.\d+|merge (branch|remote|master|main)|back to dev|\W*(auto-?)?format|run (black|prettier)|lint)\b/i;
/** Words of a commit that acted against a problem, rather than adding a feature. */
const AGAINST =
  /\b(fix(e[sd]|ing)?|bugs?|crash\w*|race|prevent\w*|avoid\w*|regress\w*|work ?-?arounds?|flak\w+|leak\w*|hang\w*|deadlock\w*|slow\w*|broken?|breaks|because|otherwise|security|fail(s|ed|ing|ure)?|error\w*|guard\w*|limit\w*)\b/i;
/** Words that make a subject line alone a reason. */
const REASON =
  /\b(because|since|so (that|it|we|they)|(in order )?to (avoid|prevent|stop|keep|support|allow|ensure|match|work)|instead of|too \w+|needs?|no longer|unused|causes?|caused|when|if|unless|until|without)\b/i;
/** Fixes to things around the code, which say nothing about the code. */
const FIXES_CHORE =
  /\bfix\w*( \w+)? (typos?|lint\w*|tests?|types?|typings?|docs?|builds?|ci|format\w*|merge|conflicts?)\b/i;

/**
 * Starts git for reading. It runs after every edit in whatever repo that is, so nothing
 * the repo sets up may run: git is taken from PATH, these commands never read the working
 * tree (which runs filters), and external diffs, textconv, signature checks and fetching
 * are off. Git then has no children of its own, so stopping it stops everything.
 */
function startGit(cwd: string, args: string[]) {
  const child = spawn(
    gitPath(),
    [
      "--literal-pathspecs",
      "-c",
      "core.quotepath=off",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      env: {
        ...process.env,
        // In a partial clone, history that isn't here stays unread. Older gits only
        // know the second of these.
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "none",
        // The folder a file is compared in is no repo, whatever is above it.
        GIT_CEILING_DIRECTORIES: tmpdir(),
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
  // Settles even when git isn't installed.
  const code = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", resolve);
  });
  const stdout = child.stdout.setEncoding("utf8");
  return {
    stdout,
    code,
    /** Closes its output too, which also ends the real git behind Windows' wrapper. */
    stop: () => {
      child.kill("SIGKILL");
      stdout.destroy();
    },
  };
}

/**
 * Git's output piece by piece. Throws when git fails, or once `signal` aborts. Git is
 * stopped when the reader leaves early.
 */
async function* readGit(
  cwd: string,
  args: string[],
  { signal, mayDiffer = false }: Omit<GitOptions, "maxChars"> = {},
): AsyncGenerator<string> {
  signal?.throwIfAborted();
  const { stdout, code, stop } = startGit(cwd, args);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    for await (const piece of stdout) {
      yield piece;
      signal?.throwIfAborted();
    }
    const ended = await code;
    if (ended !== 0 && !(mayDiffer && ended === 1))
      throw new Error(`git ${args[0]} failed`);
  } finally {
    signal?.removeEventListener("abort", stop);
    stop();
  }
}

/** All of git's output, or null when it failed, was too long or `signal` cut it off. */
async function git(
  cwd: string,
  args: string[],
  { maxChars = MAX_GIT_CHARS, ...opts }: GitOptions = {},
): Promise<string | null> {
  let out = "";
  try {
    for await (const piece of readGit(cwd, args, opts)) {
      out += piece;
      if (out.length > maxChars) return null;
    }
    return out;
  } catch {
    return null;
  }
}

interface GitOptions {
  signal?: AbortSignal | undefined;
  maxChars?: number;
  /** `git diff --no-index` ends with 1 when the files differ. */
  mayDiffer?: boolean;
}

/** The root of the checkout `dir` is in, or null outside one. */
export async function gitRoot(
  dir: string,
  signal?: AbortSignal | undefined,
): Promise<string | null> {
  const out = await git(dir, ["rev-parse", "--show-toplevel"], { signal });
  return out?.replace(/\r?\n$/, "") || null;
}

// Spelled out, so that a person's git config can't change what is read.
const PATCH = [
  "-U0",
  "--inter-hunk-context=0",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

/** The hunks of a patch. Those of a file that was only just created are left out. */
function hunksOf(patch: string): Hunk[] {
  const out: Hunk[] = [];
  let file: string | null = null;
  let created = false;
  let hunk: Hunk | null = null;
  for (const s of patch.split("\n")) {
    if (s.startsWith("diff --git ")) {
      file = null;
      hunk = null;
      created = false;
    } else if (!hunk && s.startsWith("--- ")) created = s === "--- /dev/null";
    else if (!hunk && s.startsWith("+++ "))
      file =
        !created && s.startsWith("+++ b/")
          ? s.slice(6).replace(/\t?\r?$/, "")
          : null;
    else if (s.startsWith("@@")) {
      hunk = file
        ? {
            file,
            line: Math.max(1, Number(/\+(\d+)/.exec(s)?.[1])),
            minus: [],
            plus: [],
          }
        : null;
      if (hunk) out.push(hunk);
    } else if (hunk && s[0] === "-") hunk.minus.push(s.slice(1).trim());
    else if (hunk && s[0] === "+") hunk.plus.push(s.slice(1).trim());
  }
  return out;
}

interface PastChange {
  commit: Commit;
  patch: string;
}

/**
 * The changes to `file` since it was made, newest first and as git finds them, then
 * those under the names it had before. `from` is where to start and, with `^`, where to
 * stop. Throws when they can't all be read.
 */
async function* historyOf(
  root: string,
  from: string[],
  file: string,
  signal?: AbortSignal,
): AsyncGenerator<PastChange> {
  let [name, [start = "", ...stop]] = [file, from];
  for (let renames = 0; renames <= MAX_RENAMES; renames++) {
    let made: string | undefined;
    for await (const past of changesTo(root, [start, ...stop], name, signal)) {
      if (/^--- \/dev\/null$/m.test(past.patch.slice(0, 2000))) {
        made = past.commit.sha;
        break;
      }
      yield past;
    }
    const before = made && (await nameBefore(root, made, name, signal));
    if (!made || !before) return;
    [name, start] = [before, `${made}^1`];
  }
}

/** The name `file` had before the commit that seems to have made it, or null if it is new. */
async function nameBefore(
  root: string,
  sha: string,
  file: string,
  signal?: AbortSignal,
): Promise<string | null> {
  // `git log --follow` does this too, and took ten times as long on numpy's big move.
  const moved = await git(
    root,
    ["diff-tree", "-r", "-z", "-M", "--diff-filter=R", "--name-status"].concat(
      `${sha}^1`,
      sha,
    ),
    { signal },
  );
  const fields = moved?.split("\0") ?? [];
  for (let i = 0; i + 2 < fields.length; i += 3)
    if (fields[i + 2] === file) return fields[i + 1] ?? null;
  return null;
}

async function* changesTo(
  root: string,
  range: string[],
  file: string,
  signal?: AbortSignal,
): AsyncGenerator<PastChange> {
  // A message can hold almost any text, but not a mark made up for this one read.
  const mark = randomUUID();
  const log = readGit(
    root,
    [
      "-c",
      "i18n.logOutputEncoding=UTF-8",
      "log",
      "--no-renames",
      "--first-parent",
      "-m",
      "-p",
      ...PATCH,
      "--no-show-signature",
      `-${HISTORY}`,
      `--format=${mark}+%H${mark}%ct${mark}%an${mark}%B${mark}`,
      ...range,
      "--",
      file,
    ],
    { signal },
  );
  const next = `${mark}+`;
  const parse = (record: string) => {
    const [sha = "", time, author = "", message = "", patch = ""] =
      record.split(mark);
    return {
      commit: {
        sha,
        time: Number(time),
        author,
        message: message.slice(0, MAX_MESSAGE_CHARS).trim(),
      },
      patch,
    };
  };
  let rest = "";
  for await (const piece of log) {
    const records = (rest + piece).split(next);
    rest = records.pop() ?? "";
    if (rest.length > MAX_PATCH_CHARS) throw new Error("too much history");
    for (const r of records) if (r) yield parse(r);
  }
  if (rest) yield parse(rest);
}

const text = (lines: string[]) => lines.filter(Boolean).join("\n");
/** Text without what formatters change. */
const bare = (s: string) => s.replace(/[\s;,'"`()]/g, "");

/** Whether `part` is in `whole` as neighbouring lines. */
const holds = (whole: string[], part: string[]) =>
  `\n${text(whole)}\n`.includes(`\n${text(part)}\n`);

const isShort = (h: Hunk, maxLines: number) =>
  Math.max(h.minus.length, h.plus.length) <= maxLines &&
  [...h.minus, ...h.plus].every((l) => l.length <= MAX_LINE_CHARS);

/** Lines whose numbers are versions: 3.10 comes after 3.9, and a floor only ever goes up. */
const VERSIONED =
  /[<>~^=]=?\s*["']?v?\d+\.\d|\d+\.\d+\.\d+|version|python|\bnode\b/i;
const NUMBER = /(?<![\w.])\d[\d_]*(?:\.\d+)?/g;

/** The one number two lines differ by, with where it stands, or null. */
function numberChange(a: string, b: string) {
  if (a === b || VERSIONED.test(a) || VERSIONED.test(b)) return null;
  if (a.replace(NUMBER, "#") !== b.replace(NUMBER, "#")) return null;
  const x = a.match(NUMBER) ?? [];
  const y = b.match(NUMBER) ?? [];
  const at = x.flatMap((n, i) => (n === y[i] ? [] : [i]));
  const [i] = at;
  if (at.length !== 1 || i === undefined) return null;
  const num = (s = "") => Number(s.replaceAll("_", ""));
  return { at: i, up: num(y[i]) > num(x[i]) };
}

type Hit = Pick<WalkBack, "kind" | "before" | "after" | "now">;

/** What `edit` goes back on in one earlier hunk of the same file, or null. `left` is the file now. */
function goesBack(edit: Hunk, then: Hunk, left: string): Hit | null {
  if (!isShort(then, MAX_EDIT_LINES)) return null;
  const before = text(then.minus);
  const after = text(then.plus);
  if (bare(before) === bare(after)) return null;
  if (Math.max(before.length, after.length) < 12) return null;
  if (
    isShort(then, MAX_THEN_LINES) &&
    ![...then.minus, ...then.plus].some((l) => DULL_LINE.test(l))
  ) {
    if (before && after) {
      if (
        holds(edit.minus, then.plus) &&
        holds(edit.plus, then.minus) &&
        !holds(edit.minus, then.minus) &&
        !holds(edit.plus, then.plus)
      )
        return { kind: "put-back", before, after, now: before };
    } else if (after) {
      // Clearing out a whole block says nothing about the one fix that was in it. A small
      // rewrite does lose it, when no line of the fix is left anywhere in the file.
      const most = text(edit.plus) ? MAX_REWRITE_LINES : 2 * then.plus.length;
      if (
        holds(edit.minus, then.plus) &&
        edit.minus.length <= most &&
        !then.plus.some((l) => bare(l).length > 3 && left.includes(bare(l)))
      )
        return { kind: "taken-out", before, after, now: "" };
    } else if (
      !text(edit.minus) &&
      holds(edit.plus, then.minus) &&
      edit.plus.length <= 2 * then.minus.length
    )
      return { kind: "put-back", before, after, now: before };
  }
  for (const was of edit.minus) {
    if (!then.plus.includes(was) || DULL_LINE.test(was)) continue;
    for (const now of edit.plus) {
      const turn = numberChange(was, now);
      if (!turn) continue;
      for (const first of then.minus) {
        const came = numberChange(first, was);
        if (came && came.at === turn.at && came.up !== turn.up)
          return {
            kind: first === now ? "put-back" : "turned",
            before: first,
            after: was,
            now,
          };
      }
    }
  }
  return null;
}

/** A message's subject and body, without trailers, template comments and links. */
function messageParts(message: string): { subject: string; body: string[] } {
  const [subject = "", ...rest] = message
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .map((l) => l.trim());
  return {
    subject,
    body: rest.filter(
      (l) =>
        l &&
        l !== subject &&
        !/^([\w-]+-by|git-svn-id|cc|change-id|--HG--|branch)\b ?:/i.test(l) &&
        !/^(--HG--|[-=*]{3,}|#+ .*|https?:\S+|- \[[ x]\].*)$/i.test(l) &&
        !/^\(cherry picked from commit|^This reverts commit \w+\.?$/i.test(l) &&
        !/^\W*((close[sd]?|fix(e[sd])?|resolve[sd]?|refs?|see|pr|issue)\W+)*(\S*#\d+|https?:\S+)\W*$/i.test(
          l,
        ),
    ),
  };
}

const wordCount = (s: string) => (s.match(/[a-z]{3,}/gi) ?? []).length;

/**
 * Whether a message says why: a sentence under the subject, or a subject that names the
 * problem. "Fix build", "Change the timeout to 60" and a bare revert don't.
 */
export function givesReason(message: string): boolean {
  const { subject, body } = messageParts(message);
  // A list is often only what a squash merge put together: "* wip", "* update the docs".
  const says = (l: string) =>
    wordCount(l) >= 5 &&
    (!/^[-*+] /.test(l) || AGAINST.test(l) || REASON.test(l));
  if (body.some(says)) return true;
  if (/^revert\b/i.test(subject)) return false;
  const said = subject
    .replace(/^\W*\w+(\([^)]*\))?!?: /, "")
    .replace(/\(?#\d+\)?/g, "");
  return (
    wordCount(said) > 3 &&
    !FIXES_CHORE.test(said) &&
    (AGAINST.test(subject) || REASON.test(said))
  );
}

/** A commit's reason on one line, cut to a few sentences. */
export function commitWhy(message: string): string {
  const { subject, body } = messageParts(message);
  return cut(
    [subject, body.join(" ")]
      .filter(Boolean)
      .join(/[.!?]$/.test(subject) ? " " : ". "),
    MAX_WHY_CHARS,
  );
}

/** Characters that don't show, and line breaks. */
const UNSEEN = /[\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\s]+/gu;

/**
 * Text from history as one plain line of at most `max` characters: no line breaks,
 * terminal codes or characters that don't show, which could hide or fake something.
 */
export function cut(s: string, max: number): string {
  const line = s
    .slice(0, max * 4)
    .replace(UNSEEN, " ")
    .trim();
  if (line.length <= max) return line;
  return `${line
    .slice(0, max - 3)
    .replace(/\s+\S*$/, "")
    .replace(/\p{Cs}/gu, "")}...`;
}

const isoDay = (seconds: number) =>
  new Date(seconds * 1000).toISOString().slice(0, 10);

/** Whether `path` is somewhere below `root`. */
function isBelow(root: string, path: string): boolean {
  const way = relative(root, path);
  return (
    way !== "" &&
    way !== ".." &&
    !way.startsWith(`..${sep}`) &&
    !isAbsolute(way)
  );
}

/** The text of a file in the checkout, or null unless it is a plain one of a sane size. */
function readText(root: string, file: string): string | null {
  let fd: number | undefined;
  try {
    const path = realpathSync(join(root, file));
    if (!isBelow(realpathSync(root), path)) return null;
    // Opening a pipe would wait for a writer. Windows has neither.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const bytes = Buffer.alloc(stat.size);
    return bytes.toString("utf8", 0, readSync(fd, bytes, 0, stat.size, 0));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** What is uncommitted in `file` and its text now, or null when that can't be compared. */
async function uncommitted(
  root: string,
  file: string,
  signal?: AbortSignal,
): Promise<{ hunks: Hunk[]; left: string } | null> {
  const now = readText(root, file);
  if (now === null) return null;
  const was = await git(root, ["cat-file", "blob", `HEAD:${file}`], {
    signal,
    maxChars: MAX_FILE_BYTES,
  });
  if (was === null || was.includes("\0") || now.includes("\0")) return null;
  // Compared outside the repo, where its filters don't apply.
  const dir = mkdtempSync(join(tmpdir(), "impression-"));
  try {
    for (const [name, content] of Object.entries({ was, now }))
      writeFileSync(join(dir, name), content.replaceAll("\r\n", "\n"));
    const patch = await git(
      dir,
      ["diff", "--no-index", ...PATCH, "--", "was", "now"],
      { signal, mayDiffer: true },
    );
    return patch === null ? null : { hunks: hunksOf(patch), left: now };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Called between steps of long work: every few milliseconds it lets the time limit and
 * the rest of the process in, which in pi is the person's session.
 */
function pacer(signal?: AbortSignal): () => Promise<void> {
  let last = performance.now();
  return async () => {
    if (performance.now() - last < 10) return;
    await new Promise((r) => setImmediate(r));
    signal?.throwIfAborted();
    last = performance.now();
  };
}

/**
 * The earlier commits a change goes back on, at most one for each place it touches, and
 * only commits that say why. Looks at the uncommitted changes, or at those of the commit
 * `rev`. Reads the main line of history, at most its last `depth` commits, and follows
 * files through renames. Once `signal` aborts it returns what it has, with `read` under
 * `files`.
 */
export async function walkBacks(
  root: string,
  opts: {
    path?: string;
    rev?: string;
    depth?: number;
    signal?: AbortSignal;
  } = {},
): Promise<WalkBacks> {
  const { path, rev, depth, signal } = opts;
  const base = rev ? `${rev}^1` : "HEAD";
  const result: WalkBacks = { found: [], files: 1, read: 0 };
  const edits = new Map<string, Hunk[]>();
  if (rev) {
    const patch = await git(
      root,
      ["diff", "--no-renames", ...PATCH, base, rev, "--"].concat(path ?? []),
      { signal },
    );
    if (patch === null) return result;
    for (const h of hunksOf(patch)) {
      const known = edits.get(h.file);
      if (known) known.push(h);
      else edits.set(h.file, [h]);
    }
  } else if (path) edits.set(path, []);
  else {
    // Only for somebody who asked: this looks at the working tree as `git status` does,
    // the repo's filters included.
    const names = await git(
      root,
      ["diff", "--name-only", "--no-renames", "--submodule=short", "-z", base],
      { signal },
    );
    if (names === null) return result;
    for (const name of names.split("\0")) if (name) edits.set(name, []);
  }
  for (const file of edits.keys()) if (SKIP_FILE.test(file)) edits.delete(file);
  result.files = edits.size;
  if (!edits.size) return result;

  const now = rev
    ? Number(
        await git(
          root,
          ["log", "-1", "--no-show-signature", "--format=%ct", rev],
          { signal },
        ),
      )
    : Date.now() / 1000;
  const cutoff =
    depth &&
    (
      await git(
        root,
        ["rev-parse", "--verify", "--quiet", `${base}~${depth}`],
        {
          signal,
        },
      )
    )?.trim();
  const from = cutoff ? [base, `^${cutoff}`] : [base];
  const wholesale = new Map<string, boolean>();
  const isWholesale = async (sha: string) => {
    const known = wholesale.get(sha);
    if (known !== undefined) return known;
    const all = await git(
      root,
      ["diff", "--no-renames", ...PATCH, `${sha}^1`, sha],
      { signal, maxChars: 1_000_000 },
    );
    const big = all === null || hunksOf(all).length > MAX_COMMIT_HUNKS;
    wholesale.set(sha, big);
    return big;
  };

  const pace = pacer(signal);

  /** Whether the message is one worth hearing, going by the commit alone. */
  const speaks = ({ time, message }: Commit) =>
    // Made today: whoever is editing still remembers it.
    now - time >= DAY &&
    !CHORE.test(message.slice(0, MAX_LINE_CHARS)) &&
    givesReason(message);

  const lookAt = async (file: string, committed: Hunk[]) => {
    const change = rev
      ? {
          hunks: committed,
          left:
            (await git(root, ["cat-file", "blob", `${rev}:${file}`], {
              signal,
            })) ?? "",
        }
      : await uncommitted(root, file, signal);
    signal?.throwIfAborted();
    const open = new Set(
      change?.hunks.filter((h) => isShort(h, MAX_EDIT_LINES)),
    );
    if (!change || !open.size) return;
    const left = bare(change.left);
    /** What `edit` goes back on in one commit's hunks. */
    const hitIn = async (edit: Hunk, then: Hunk[]) => {
      for (const t of then) {
        await pace();
        const hit = goesBack(edit, t, left);
        if (hit) return hit;
      }
      return null;
    };
    for await (const { commit, patch } of historyOf(root, from, file, signal)) {
      await pace();
      if (!speaks(commit)) continue;
      const then = hunksOf(patch);
      for (const edit of open) {
        const hit = await hitIn(edit, then);
        if (!hit) continue;
        open.delete(edit);
        if (hit.kind === "taken-out" && !AGAINST.test(commit.message)) continue;
        if (await isWholesale(commit.sha)) continue;
        result.found.push({
          file,
          line: edit.line,
          ...hit,
          commit: {
            sha: commit.sha.slice(0, 9),
            author: cut(commit.author, 60),
            date: isoDay(commit.time),
            why: commitWhy(commit.message),
          },
        });
      }
      if (!open.size) return;
    }
  };
  for (const [file, hunks] of edits) {
    if (signal?.aborted) break;
    try {
      await lookAt(file, hunks);
      result.read++;
    } catch {}
  }
  return result;
}

const code = (s: string) => `\`${cut(s.replaceAll("\n", " ⏎ "), 140)}\``;

/** "10 January 2025". */
export const longDay = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

/** What a change did to the earlier one: "puts back `a`, which had become `b`". */
export function walkedBack(w: WalkBack): string {
  if (w.kind === "taken-out") return `takes out ${code(w.after)}`;
  if (w.kind === "turned")
    return `makes it ${code(w.now)}, which was once ${code(w.before)} and became ${code(w.after)}`;
  return `puts back ${code(w.before)}, which had ${w.after ? `become ${code(w.after)}` : "been removed"}`;
}

const DEJA_VU_MS = 30_000;

/**
 * `impression dejavu [COMMIT]`: what a change goes back on, for a person or agent to
 * read. Throws, with a sentence for the person, when there is nothing it can look at.
 */
export async function dejaVu(
  cwd: string,
  commit?: string,
  limitMs = DEJA_VU_MS,
): Promise<string> {
  const signal = AbortSignal.timeout(limitMs);
  const stopped = `Stopped after ${limitMs / 1000} seconds`;
  const tooLate = `${stopped}, before anything was read.`;
  const root = await gitRoot(cwd, signal);
  if (signal.aborted) return tooLate;
  if (!root) throw new Error("Run this inside a git repo.");
  const resolve = async (name: string) =>
    (
      await git(
        root,
        [
          "rev-parse",
          "--verify",
          "--quiet",
          "--end-of-options",
          `${name}^{commit}`,
        ],
        { signal },
      )
    )?.trim();
  const rev = await resolve(commit ?? "HEAD");
  const parent = commit && rev ? await resolve(`${rev}^1`) : null;
  if (signal.aborted) return tooLate;
  if (!rev)
    throw new Error(
      commit ? `No commit named ${commit} here.` : "This repo has no commits.",
    );
  if (commit && !parent)
    throw new Error(`${commit} is the first commit; nothing came before it.`);
  const { found, files, read } = await walkBacks(root, {
    signal,
    ...(commit ? { rev } : {}),
  });
  const what = commit ? "That commit" : "Your uncommitted change";
  const missed =
    read < files
      ? `${signal.aborted ? stopped : "Some history couldn't be read"}: looked at ${read} of ${files} changed ${files === 1 ? "file" : "files"}.`
      : null;
  const commits = new Map<string, WalkBack[]>();
  for (const w of found)
    commits.set(w.commit.sha, [...(commits.get(w.commit.sha) ?? []), w]);
  return [
    found.length
      ? `${what} goes back on ${commits.size === 1 ? "an earlier commit" : `${commits.size} earlier commits`}:`
      : read || !missed
        ? `${what} goes back on no earlier commit that says why.`
        : null,
    ...[...commits.values()].map((places) => {
      const { author, date, sha, why } = (places[0] as WalkBack).commit;
      return [
        `${sha}, ${author}, ${longDay(date)}: "${why}"`,
        ...places.map(
          (w) => `  ${cut(w.file, 200)}:${w.line} ${walkedBack(w)}`,
        ),
      ].join("\n");
    }),
    missed,
  ]
    .filter(Boolean)
    .join("\n\n");
}
