import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { gitLine, gitOutput } from "./git-path.js";
import { readPlainFile } from "./plain-file.js";

export interface AnchorRef {
  path: string;
  symbol?: string | null;
  commitSha: string;
}

export type AnchorState = "ok" | "stale" | "unknown";

export interface AnchorCheck {
  state: AnchorState;
  /** Human-readable reason when not ok. */
  reason?: string;
}

const MAX_SYMBOL_FILE_BYTES = 1_000_000;

/** Compare commits only. Asking git about the working tree can run clean filters. */
function changedSince(repo: string, sha: string): Set<string> | null {
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return null;
  const out = gitOutput(
    repo,
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    sha,
    "HEAD",
    "--",
  );
  return out === null ? null : new Set(out.split("\0").filter(Boolean));
}

/** Git's blob id, without sending the working copy through git's filters. */
function matches(bytes: Buffer, id: string): boolean {
  return (
    createHash(id.length === 64 ? "sha256" : "sha1")
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex") === id
  );
}

/** A clean checkout may have CRLF where the blob has LF, as in déjà vu. */
function matchesIndex(
  repo: string,
  path: string,
  entry: string,
  fileMode: boolean,
): boolean {
  const [mode, id] = entry.split(" ");
  if (!id || (mode !== "100644" && mode !== "100755")) return false;
  const file = join(repo, path);
  const bytes = readPlainFile(file, 5_000_000, repo);
  if (!bytes) return false;
  if (fileMode && Boolean(lstatSync(file).mode & 0o100) !== (mode === "100755"))
    return false;
  if (matches(bytes, id)) return true;
  if (!bytes.includes("\r\n") || bytes.includes(0)) return false;
  const lf = bytes.toString("latin1").replaceAll("\r\n", "\n");
  return matches(Buffer.from(lf, "latin1"), id);
}

/** Staged changes, then compare just the anchored files with the index ourselves. */
export function dirtyPaths(
  repo: string,
  anchors: AnchorRef[],
): Set<string> | null {
  const paths = new Set(anchors.map((a) => a.path));
  if (!paths.size) return new Set();
  const staged = gitOutput(
    repo,
    "diff",
    "--cached",
    "--name-only",
    "--no-renames",
    "-z",
    "HEAD",
    "--",
  );
  const index = gitOutput(repo, "ls-files", "--stage", "-z");
  if (staged === null || index === null) return null;
  const fileMode =
    gitLine(repo, "config", "--bool", "core.filemode") === "true";
  const dirty = new Set(staged.split("\0").filter(Boolean));
  for (const entry of index.split("\0")) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    if (!paths.delete(path) || dirty.has(path)) continue;
    if (!matchesIndex(repo, path, entry.slice(0, tab), fileMode))
      dirty.add(path);
  }
  // New files have no index entry. An anchor may also name a directory.
  for (const path of paths) {
    const stat = lstatSync(join(repo, path), { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) dirty.add(path);
  }
  return dirty;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasSymbol(repo: string, file: string, symbol: string): boolean | null {
  try {
    const text = readPlainFile(file, MAX_SYMBOL_FILE_BYTES, repo);
    if (!text) return null;
    const re = new RegExp(`(?<![\\w$])${escapeRegExp(symbol)}(?![\\w$])`);
    return re.test(text.toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Checks anchors against a checkout, returning one result per input, in order.
 *
 * Stale means: the path is gone, the symbol is no longer in the file, or the
 * file changed since the recorded commit and the anchor has no symbol to
 * confirm it is still valid. A changed file whose symbol is still present is
 * ok: the symbol is the stronger signal. If the recorded commit is unknown to
 * this checkout the result is "unknown", never stale.
 *
 * Batch the working-copy checks in `dirty` and share `changed` between calls
 * on the same checkout to diff each commit once.
 */
export function verifyAnchors(
  repo: string,
  anchors: AnchorRef[],
  changed = new Map<string, Set<string> | null>(),
  dirty = dirtyPaths(repo, anchors),
): AnchorCheck[] {
  for (const a of anchors) {
    if (!changed.has(a.commitSha))
      changed.set(a.commitSha, changedSince(repo, a.commitSha));
  }

  return anchors.map((a): AnchorCheck => {
    const file = join(repo, a.path);
    if (!existsSync(file))
      return { state: "stale", reason: `${a.path} no longer exists` };

    const diff = changed.get(a.commitSha);
    if (diff === null || diff === undefined) {
      return {
        state: "unknown",
        reason: `commit ${a.commitSha.slice(0, 7)} not found in this checkout`,
      };
    }
    if (!dirty) return { state: "unknown" };
    if (!diff.has(a.path) && !dirty.has(a.path)) return { state: "ok" };

    if (a.symbol) {
      const found = hasSymbol(repo, file, a.symbol);
      if (found === null)
        return { state: "unknown", reason: `couldn't read ${a.path}` };
      return found
        ? { state: "ok" }
        : { state: "stale", reason: `${a.symbol} is no longer in ${a.path}` };
    }
    return {
      state: "stale",
      reason: `${a.path} changed since ${a.commitSha.slice(0, 7)}`,
    };
  });
}

/** Folds anchor checks into one verdict for the memory: stale if any anchor is, with the reasons joined. */
export function summarizeChecks(checks: AnchorCheck[]): AnchorCheck {
  const stale = checks.filter((c) => c.state === "stale");
  if (stale.length > 0)
    return { state: "stale", reason: stale.map((c) => c.reason).join("; ") };
  if (checks.length > 0 && checks.every((c) => c.state === "unknown")) {
    return { state: "unknown", reason: checks[0]?.reason };
  }
  return { state: "ok" };
}
