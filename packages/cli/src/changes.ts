/**
 * Change notices: one line for the person each time Impression's extraction or
 * staleness check changed one of their memories. The server returns the changes
 * after a cursor this machine keeps per repo; the cursor moves only once the lines
 * are about to be shown, with a compare-and-set, so a change shows once per machine
 * and a request that missed loses nothing.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { configPath } from "@impression/shared";

/** One change as the server sends it. */
export interface ChangeItem {
  kind: "saved" | "updated" | "retired";
  content: string;
  previous?: string;
  file?: string;
  /** How many files the staleness check saw change, `file` included. */
  files?: number;
  commit?: string;
}

export interface Changes {
  items: ChangeItem[];
  more: number;
  cursor: string;
}

/** What a request asked for, carried to `acceptChanges` with the server's answer. */
export interface PendingChanges {
  key: string;
  /** The cursor file's text when the request was made; null when there was none. */
  read: string | null;
  /**
   * The reset file's text when the request was made. Turning the notices off
   * rewrites it, so a request that started before then can't write a cursor.
   * Left out by callers that predate it, which then skip the check.
   */
  reset?: string | null;
  /** The response's `changes` field, unchecked. */
  value?: unknown;
}

/** Memory text in a line is cut to this many characters. */
export const LINE_TEXT = 100;

/** The server counts `more` up to this; at it, the line says "99+". */
const MORE_CAP = 100;

/** A lock older than this was left by a hook that died; it is cleared. */
const STALE_LOCK_MS = 10_000;

const CURSOR = /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z\|[0-9a-f-]{36}$/i;

/** The folder holding every repo's cursor file on this machine. */
const cursorDir = (env: NodeJS.ProcessEnv) =>
  join(dirname(configPath(env)), "changes");

/**
 * Rewritten, with a counter one higher, each time the notices are found off. A
 * request remembers it when it starts and writes no cursor once it has changed.
 */
const resetPath = (env: NodeJS.ProcessEnv) => join(cursorDir(env), "reset");

/**
 * Turns the notices off on this machine: bumps the reset counter, then deletes
 * every repo's cursor, so turning them back on starts from then in each repo and
 * a request still in flight can't bring an old cursor back. Never throws.
 */
export function clearChanges(env: NodeJS.ProcessEnv = process.env): void {
  try {
    const dir = cursorDir(env);
    const reset = resetPath(env);
    const n = Number.parseInt(readText(reset) ?? "0", 10);
    mkdirSync(dir, { recursive: true });
    const tmp = `${reset}.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, String((Number.isFinite(n) ? n : 0) + 1));
    renameSync(tmp, reset);
    for (const f of readdirSync(dir))
      if (f !== "reset") rmSync(join(dir, f), { recursive: true, force: true });
  } catch {}
}

/** The cursor file for a project key: one per repo, shared by its clones and worktrees. */
export function cursorPath(
  key: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return join(cursorDir(env), hash);
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * The `changesSince` to send, or undefined to send none. With `show` false every
 * repo's cursor is deleted, so turning the notices back on starts from then in
 * each repo, not only the one the hook ran in. With
 * `show` undefined (an agent that can't show the lines) nothing is touched.
 * Never throws.
 */
export function openChanges(
  key: string,
  show: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { since: string; pending: PendingChanges } | undefined {
  try {
    const file = cursorPath(key, env);
    if (show === false) clearChanges(env);
    if (!show) return undefined;
    const reset = readText(resetPath(env));
    const read = readText(file);
    const since = read && CURSOR.test(read.trim()) ? read.trim() : "now";
    return { since, pending: { key, read, reset } };
  } catch {
    return undefined;
  }
}

/**
 * Moves the cursor from `read` to `next`, only if the file still holds `read`. A
 * lock file makes the check and the rename one step, so of two hooks that read
 * the same cursor only one moves it. False when another hook got there first, or
 * when `reset` is given and the notices were turned off since it was read.
 */
export function moveCursor(
  key: string,
  read: string | null,
  next: string,
  env: NodeJS.ProcessEnv = process.env,
  reset?: string | null,
): boolean {
  try {
    const file = cursorPath(key, env);
    mkdirSync(dirname(file), { recursive: true });
    const lock = `${file}.lock`;
    let fd: number;
    try {
      fd = openSync(lock, "wx");
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS)
          rmSync(lock, { force: true });
      } catch {}
      return false;
    }
    try {
      if (readText(file) !== read) return false;
      if (reset !== undefined && readText(resetPath(env)) !== reset)
        return false;
      if (read === next) return true;
      const tmp = `${file}.${process.pid}.${randomUUID()}`;
      writeFileSync(tmp, next);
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

const isStr = (v: unknown): v is string => typeof v === "string";
const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0;
/** An optional field: absent, or of the right type. */
const optional = (v: unknown, ok: (v: unknown) => boolean) =>
  v === undefined || ok(v);

/**
 * The response's `changes`, or null when it is missing or malformed: `items`,
 * `more` and `cursor` must all be there with the right types, and so must every
 * item field that is present (agents/I1).
 */
export function parseChanges(v: unknown): Changes | null {
  if (!v || typeof v !== "object") return null;
  const c = v as Record<string, unknown>;
  if (!Array.isArray(c.items) || !isStr(c.cursor) || !CURSOR.test(c.cursor))
    return null;
  if (!isCount(c.more)) return null;
  const items: ChangeItem[] = [];
  for (const raw of c.items) {
    if (!raw || typeof raw !== "object") return null;
    const i = raw as Record<string, unknown>;
    if (!isStr(i.content)) return null;
    if (i.kind !== "saved" && i.kind !== "updated" && i.kind !== "retired")
      return null;
    if (
      !optional(i.previous, isStr) ||
      !optional(i.file, isStr) ||
      !optional(i.files, (n) => isCount(n) && n > 0) ||
      !optional(i.commit, isStr)
    )
      return null;
    items.push({
      kind: i.kind,
      content: i.content,
      ...(isStr(i.previous) ? { previous: i.previous } : {}),
      ...(isStr(i.file) ? { file: i.file } : {}),
      ...(isCount(i.files) ? { files: i.files } : {}),
      ...(isStr(i.commit) ? { commit: i.commit } : {}),
    });
  }
  return { items, more: c.more, cursor: c.cursor };
}

/** One line of text (memory text or a file name): whitespace runs, newlines too, become one space, then it is cut to LINE_TEXT characters. */
export function cut(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > LINE_TEXT ? `${flat.slice(0, LINE_TEXT - 1)}…` : flat;
}

/** "src/a.ts changed in abc1234", "src/a.ts and 2 more changed in abc1234". */
function changedIn(i: ChangeItem): string | null {
  if (!i.file) return null;
  const others = (i.files ?? 1) - 1;
  const file = cut(i.file);
  const files = others > 0 ? `${file} and ${others} more` : file;
  return i.commit
    ? `${files} changed in ${i.commit.slice(0, 7)}`
    : `${files} changed`;
}

/** The notice: a line per change, at most 3, and one counting the rest. */
export function changeLines(c: Changes): string[] {
  const lines = c.items.slice(0, 3).map((i) => {
    const where = changedIn(i);
    if (i.kind === "saved") return `Impression saved: ${cut(i.content)}`;
    if (i.kind === "retired")
      return `Impression retired: ${cut(i.content)}${where ? ` (${where})` : ""}`;
    const notes = [
      ...(i.previous ? [`was: ${cut(i.previous)}`] : []),
      ...(where ? [where] : []),
    ];
    return `Impression updated: ${cut(i.content)}${notes.length ? ` (${notes.join("; ")})` : ""}`;
  });
  const more = c.more + Math.max(0, c.items.length - 3);
  if (more > 0)
    lines.push(
      `…and ${more >= MORE_CAP ? `${MORE_CAP - 1}+` : more} more: impression dashboard`,
    );
  return lines;
}

/**
 * The lines to show for a request's answer, after moving the cursor past them.
 * Empty when there is nothing, the answer is malformed, or another hook on this
 * machine moved the cursor first (it shows them). Call it only when the lines will
 * be shown: a change counts as shown once this returns it.
 */
export function acceptChanges(
  pending: PendingChanges | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  try {
    if (!pending) return [];
    const c = parseChanges(pending.value);
    if (!c) return [];
    if (!moveCursor(pending.key, pending.read, c.cursor, env, pending.reset))
      return [];
    return changeLines(c);
  } catch {
    return [];
  }
}
