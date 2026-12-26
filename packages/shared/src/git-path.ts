import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  realpathSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** Also exclude absolute PATH entries in a checkout, including links into one. */
function inCheckout(file: string): boolean {
  let dir = dirname(file);
  while (dirname(dir) !== dir) {
    if (existsSync(join(dir, ".git"))) return true;
    dir = dirname(dir);
  }
  return false;
}

/**
 * An agent may name a file in another checkout, but a link in a checkout must
 * not choose it. Allow filesystem aliases above a repo, such as /tmp on macOS.
 */
export function checkoutPath(path: string): string | null {
  const absolute = resolve(path);
  const real = realpathSync(absolute);
  if (real !== absolute) {
    for (let p = absolute; dirname(p) !== p; p = dirname(p)) {
      if (lstatSync(p).isSymbolicLink() && inCheckout(p)) return null;
    }
  }
  return real;
}

/**
 * Git's full path, from the absolute folders on PATH. A bare "git" is also looked for in
 * the working directory on Windows, and anywhere PATH has a relative folder, so a repo
 * could bring its own. A package's bin folder is skipped for the same reason. Throws when there is none, as starting a missing one would.
 */
export function gitPath(
  path = process.env.PATH ?? "",
  windows = process.platform === "win32",
): string {
  for (const entry of path.split(windows ? ";" : ":")) {
    const dir = windows ? entry.replaceAll('"', "") : entry;
    // npm and pnpm put a repo's own programs first on PATH for its scripts.
    if (!isAbsolute(dir) || /[\\/]node_modules[\\/]\.bin[\\/]*$/.test(dir))
      continue;
    const file = join(dir, windows ? "git.exe" : "git");
    try {
      accessSync(file, constants.X_OK);
      if (
        statSync(file).isFile() &&
        !inCheckout(file) &&
        !inCheckout(realpathSync(file))
      )
        return file;
    } catch {}
  }
  throw new Error("git isn't on PATH");
}

/**
 * Git for local reads in an untrusted checkout. Never ask it to compare working
 * files: their attributes can start filters even for a name-only diff.
 */
export function gitCommand([command, ...args]: string[]) {
  if (!command) throw new Error("Missing git command");
  const diff = ["diff", "diff-tree", "log"].includes(command);
  return {
    file: gitPath(),
    args: [
      "--no-pager",
      "--literal-pathspecs",
      "-c",
      "core.quotepath=off",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "diff.submodule=short",
      "-c",
      "log.showSignature=false",
      "-c",
      "i18n.logOutputEncoding=UTF-8",
      command,
      ...(diff ? ["--no-ext-diff", "--no-textconv"] : []),
      ...args,
    ],
    env: {
      ...process.env,
      // Older git only knows the protocol restriction.
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "",
      GIT_CEILING_DIRECTORIES: tmpdir(),
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    },
  };
}

/** Raw output, including any trailing newline, or null if git couldn't answer. */
export function gitOutput(cwd: string, ...args: string[]): string | null {
  return runGit(cwd, args);
}

/** With `timeout` it throws when git is cut off, so that isn't taken for "no repo here". */
function runGit(cwd: string, args: string[], timeout?: number): string | null {
  try {
    const command = gitCommand(args);
    return execFileSync(command.file, command.args, {
      cwd,
      env: command.env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      ...(timeout ? { timeout, killSignal: "SIGKILL" as const } : {}),
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ETIMEDOUT") throw err;
    return null;
  }
}

export function gitLine(cwd: string, ...args: string[]): string | null {
  return gitOutput(cwd, ...args)?.trim() ?? null;
}

/** `gitLine` for work someone waits on: throws once `deadline`, in epoch ms, has passed. */
export function gitLineBy(
  deadline: number,
  cwd: string,
  ...args: string[]
): string | null {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error("no time left for git");
  return runGit(cwd, args, Math.ceil(left))?.trim() ?? null;
}
