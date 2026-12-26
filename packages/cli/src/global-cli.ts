import {
  type SpawnSyncOptionsWithStringEncoding,
  spawnSync,
} from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join, posix, win32 } from "node:path";
import { PACKAGE } from "./update-check.js";

/**
 * The `impression` command for the review commands (`status`, `list`, `retire`...).
 * The agent plugins don't need it: they run the CLI bundled in their own package.
 * `npx ... setup` leaves nothing behind, so setup offers the global install.
 */
export const CLI_INSTALL: [string, string[]] = ["npm", ["i", "-g", PACKAGE]];
const CLI_LINE = CLI_INSTALL.flat().join(" ");

/**
 * Whether `impression` is on PATH. Skips npx's temporary bin directories, which
 * hold the command only while `npx @aglowinthefield/impression setup` runs.
 */
export function cliOnPath(
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = existsSync,
  windows = process.platform === "win32",
): boolean {
  const names = windows ? ["impression.cmd", "impression.exe"] : ["impression"];
  return (env.PATH ?? env.Path ?? "")
    .split(windows ? ";" : delimiter)
    .filter((dir) => dir && !/[\\/]_npx[\\/]/.test(dir))
    .some((dir) => names.some((n) => exists(join(dir, n))));
}

/**
 * The environment for an install command, without the places a repo could keep its own
 * npm or claude: relative folders on PATH, the node_modules/.bin folders npx puts first,
 * and on Windows the working directory, where cmd.exe looks before PATH.
 */
export function installEnv(
  env: NodeJS.ProcessEnv,
  windows = process.platform === "win32",
): NodeJS.ProcessEnv {
  const { isAbsolute } = windows ? win32 : posix;
  const sep = windows ? ";" : ":";
  const safe = (dir: string) =>
    isAbsolute(dir) && !/[\\/]node_modules[\\/]\.bin[\\/]*$/i.test(dir);
  const out: NodeJS.ProcessEnv = { ...env };
  for (const [key, value] of Object.entries(env))
    if (windows ? key.toUpperCase() === "PATH" : key === "PATH")
      // An empty PATH would mean the working directory.
      out[key] =
        value
          ?.split(sep)
          .filter((dir) => safe(windows ? dir.replaceAll('"', "") : dir))
          .join(sep) || (windows ? "" : "/usr/bin:/bin");
  if (windows) out.NoDefaultCurrentDirectoryInExePath = "1";
  return out;
}

/**
 * Runs an install command. On Windows npm, claude, codex, pi and omp are `.cmd`
 * shims, which spawn can't start without a shell (ENOENT), so the line goes through
 * cmd.exe there. Callers pass fixed arguments that need no quoting.
 */
export function runCommand(
  command: string,
  args: string[],
  opts: Omit<SpawnSyncOptionsWithStringEncoding, "encoding">,
  windows = process.platform === "win32",
) {
  const env = installEnv(opts.env ?? process.env);
  const o = { ...opts, env, encoding: "utf8" as const };
  return windows
    ? spawnSync([command, ...args].join(" "), { ...o, shell: true })
    : spawnSync(command, args, o);
}

/**
 * Installs the global CLI unless it's already there. `ask` is the person's answer
 * (absent when setup runs without questions, which means yes). Returns a line for
 * setup's summary, or undefined when there's nothing to say.
 */
export async function offerGlobalCli(opts: {
  onPath: boolean;
  dryRun?: boolean;
  ask?: () => Promise<boolean>;
  install: (command: string, args: string[]) => boolean;
}): Promise<string | undefined> {
  if (opts.onPath) return undefined;
  if (opts.dryRun) return `cli: would run ${CLI_LINE}`;
  if (opts.ask && !(await opts.ask()))
    return `cli: skipped. For impression status, list and update, run: ${CLI_LINE}`;
  return opts.install(...CLI_INSTALL)
    ? "cli: installed the impression command"
    : `cli: install failed. Run it yourself: ${CLI_LINE}`;
}
