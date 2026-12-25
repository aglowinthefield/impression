import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * `impression setup`: finds installed agent harnesses and wires Impression into each.
 * pi gets the package entry; Claude Code, Codex and omp get their plugins installed
 * through their own CLIs (or the commands printed, when that fails), and lose the
 * hooks and MCP entries earlier setups wrote. Idempotent, keeps unrelated
 * settings, and backs up each file before changing it.
 *
 * oh-my-pi (omp) loads the pi package, but its extensions can't register an MCP
 * server, so setup adds one to omp's mcp.json that runs the package's bundled server.
 * It also runs `omp install` when the package isn't there yet.
 *
 * Opencode is left out: its config is JSONC and its hooks are plugins, neither of which
 * this writes safely.
 */

export const HARNESSES = ["claude", "pi", "codex", "omp"] as const;
export type Harness = (typeof HARNESSES)[number];

export interface SetupOptions {
  home: string;
  dryRun?: boolean;
  only?: Harness;
  /** The harnesses to set up, as picked by the person. Overrides `only`. */
  agents?: Harness[];
  /** Suffix for backup files. Defaults to a timestamp. */
  stamp?: string;
  /**
   * Runs an install command, returning whether it succeeded. Setup uses it for
   * agents whose own CLI installs the package (omp). Without it, setup prints the command.
   */
  install?: (command: string, args: string[]) => boolean;
}

export interface Change {
  harness: Harness;
  file: string;
  what: string;
  status: "added" | "updated" | "unchanged" | "removed";
}

export interface SetupResult {
  changes: Change[];
  notes: string[];
  /** Harnesses not found on this machine. */
  missing: Harness[];
  /** Agents that still need the manual install commands in `notes`. */
  failed: Harness[];
  backups: string[];
}

export const CLAUDE_INSTALL = [
  "claude plugin marketplace add aglowinthefield/impression",
  "claude plugin install impression@impression",
];
export const CODEX_INSTALL = [
  "codex plugin marketplace add aglowinthefield/impression",
  "codex plugin add impression@impression",
];
const MCP = "impression-mcp";
/** pi installs this package itself, extension and MCP server included. */
export const PI_PACKAGE = "npm:@aglowinthefield/impression";
export const OMP_INSTALL = [`omp install ${PI_PACKAGE}`];

/** Where `omp install` puts the package's MCP server, under the home directory. */
const OMP_MCP_SCRIPT = [
  ".omp",
  "plugins",
  "node_modules",
  "@aglowinthefield",
  "impression",
  "dist",
  "impression-mcp.js",
];

type Json = Record<string, unknown>;
interface HookGroup {
  matcher?: string;
  hooks?: { type?: string; command?: string }[];
}

function readJson(file: string): Json {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  if (!text.trim()) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`${file} is not a JSON object`);
  return parsed as Json;
}

function obj(parent: Json, key: string): Json {
  const v = parent[key];
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Json;
  const fresh: Json = {};
  parent[key] = fresh;
  return fresh;
}

/** An Impression hook, from PATH or from a checkout (`node .../impression/.../bin.js hook ...`). */
const IMPRESSION_HOOK =
  /impression\S*(\s\S+)*\shook (session-start|session-end|prompt)\b/;

/** Removes the Impression hooks an earlier setup wrote. Returns how many. */
function removeHooks(hooks: unknown): number {
  if (!hooks || typeof hooks !== "object") return 0;
  let n = 0;
  const all = hooks as Record<string, unknown>;
  for (const [event, value] of Object.entries(all)) {
    if (!Array.isArray(value)) continue;
    const groups = (value as HookGroup[]).flatMap((g) => {
      const kept = (g.hooks ?? []).filter(
        (h) => !IMPRESSION_HOOK.test(h.command ?? ""),
      );
      n += (g.hooks?.length ?? 0) - kept.length;
      return kept.length ? [{ ...g, hooks: kept }] : g.hooks?.length ? [] : [g];
    });
    if (groups.length || !value.length) all[event] = groups;
    else delete all[event];
  }
  return n;
}

/** Removes the `impression` MCP server setup wrote (run from PATH); one pointed elsewhere stays. */
function removeMcp(servers: unknown): boolean {
  const s = servers as Json | undefined;
  const cur = s?.impression as Json | undefined;
  if (!s || cur?.command !== MCP) return false;
  delete s.impression;
  return true;
}

class Writer {
  backups: string[] = [];
  constructor(private opts: SetupOptions) {}
  stamp = () =>
    this.opts.stamp ??
    new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);

  write(file: string, text: string) {
    const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (before === text || this.opts.dryRun) return;
    if (before !== undefined) {
      const backup = `${file}.impression-backup-${this.stamp()}`;
      copyFileSync(file, backup);
      this.backups.push(backup);
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  /** Loads a JSON file, applies `fn`, and writes only if the data changed. */
  edit(file: string, fn: (data: Json) => void) {
    const data = readJson(file);
    const before = JSON.stringify(data);
    fn(data);
    if (JSON.stringify(data) !== before)
      this.write(file, `${JSON.stringify(data, null, 2)}\n`);
  }
}

/** Config files still holding Impression hooks an earlier setup wrote. The plugins replace them. */
export function oldHookFiles(home: string = homedir()): string[] {
  return [
    join(home, ".claude", "settings.json"),
    join(home, ".codex", "hooks.json"),
  ].filter((f) => {
    try {
      return IMPRESSION_HOOK.test(readFileSync(f, "utf8"));
    } catch {
      return false;
    }
  });
}

/** "" when the file is missing or unreadable. */
function readText(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** Which harnesses have a config directory on this machine. */
export function detect(home: string): Record<Harness, boolean> {
  return {
    claude: existsSync(join(home, ".claude")),
    pi: existsSync(join(home, ".pi", "agent")),
    codex: existsSync(join(home, ".codex")),
    omp: existsSync(join(home, ".omp")),
  };
}

export const HARNESS_NAMES: Record<Harness, string> = {
  claude: "Claude Code",
  pi: "pi",
  codex: "Codex",
  omp: "oh-my-pi",
};

export function setup(opts: SetupOptions): SetupResult {
  const { home } = opts;
  const w = new Writer(opts);
  const changes: Change[] = [];
  const notes: string[] = [];
  const missing: Harness[] = [];
  const failed: Harness[] = [];
  const want = (h: Harness) =>
    opts.agents ? opts.agents.includes(h) : !opts.only || opts.only === h;
  const found = detect(home);

  /**
   * Installs a plugin with its agent's own CLI, unless `done` says it's there. Records
   * the outcome, or prints the commands when they can't run or fail.
   */
  const plugin = (
    harness: Harness,
    file: string,
    commands: string[],
    done: boolean,
  ) => {
    const status = done ? "unchanged" : "added";
    if (done || opts.dryRun) {
      changes.push({ harness, file, what: "plugin", status });
      return;
    }
    const ok =
      opts.install !== undefined &&
      commands.every((c) => {
        const [cmd, ...args] = c.split(" ");
        return opts.install?.(cmd as string, args) ?? false;
      });
    if (ok) changes.push({ harness, file, what: "plugin", status });
    else {
      failed.push(harness);
      notes.push(
        `${harness}: install the plugin with\n  ${commands.join("\n  ")}`,
      );
    }
  };

  // omp is newer and rarer, so it is only reported missing when asked for by name.
  for (const h of HARNESSES)
    if (
      want(h) &&
      !found[h] &&
      (h !== "omp" || opts.only === "omp" || opts.agents?.includes("omp"))
    )
      missing.push(h);

  if (want("claude") && found.claude) {
    // Claude Code installs the plugin, which brings the hooks and MCP server.
    // Take out what earlier setups wrote, so nothing runs twice.
    const file = join(home, ".claude", "settings.json");
    if (existsSync(file))
      w.edit(file, (settings) => {
        const n = removeHooks(settings.hooks);
        if (n)
          changes.push({
            harness: "claude",
            file,
            what: "old hooks",
            status: "removed",
          });
      });
    const mcpFile = join(home, ".claude.json");
    if (existsSync(mcpFile))
      w.edit(mcpFile, (cfg) => {
        if (removeMcp(cfg.mcpServers))
          changes.push({
            harness: "claude",
            file: mcpFile,
            what: "old MCP server",
            status: "removed",
          });
      });
    const installed = join(
      home,
      ".claude",
      "plugins",
      "installed_plugins.json",
    );
    plugin(
      "claude",
      installed,
      CLAUDE_INSTALL,
      readText(installed).includes('"impression@impression"'),
    );
  }

  if (want("pi") && found.pi) {
    // The npm package is a pi package, so pi installs, updates and loads it. Earlier
    // setups pointed "extensions" at the file and added an MCP entry run from PATH;
    // take those out so nothing loads twice.
    const file = join(home, ".pi", "agent", "settings.json");
    w.edit(file, (settings) => {
      const pkgs = (
        Array.isArray(settings.packages) ? settings.packages : []
      ) as unknown[];
      const has = pkgs.some((p) => {
        const src = typeof p === "string" ? p : (p as Json)?.source;
        return (
          typeof src === "string" && src.split(/@(?=[^/]*$)/)[0] === PI_PACKAGE
        );
      });
      if (!has) pkgs.push(PI_PACKAGE);
      settings.packages = pkgs;
      changes.push({
        harness: "pi",
        file,
        what: "package",
        status: has ? "unchanged" : "added",
      });

      if (Array.isArray(settings.extensions)) {
        const list = settings.extensions as unknown[];
        const kept = list.filter(
          (p) =>
            !(typeof p === "string" && /(^|\/)pi\/impression\.ts$/.test(p)),
        );
        if (kept.length < list.length) {
          settings.extensions = kept;
          changes.push({
            harness: "pi",
            file,
            what: "old extension path",
            status: "removed",
          });
        }
      }
    });

    const mcpFile = join(home, ".pi", "agent", "mcp.json");
    if (existsSync(mcpFile))
      w.edit(mcpFile, (cfg) => {
        const servers = cfg.mcpServers as Json | undefined;
        const cur = servers?.impression as Json | undefined;
        // Only the entry setup wrote; one someone pointed elsewhere stays.
        if (servers && cur?.command === MCP) {
          delete servers.impression;
          changes.push({
            harness: "pi",
            file: mcpFile,
            what: "old MCP server",
            status: "removed",
          });
        }
      });
  }

  if (want("codex") && found.codex) {
    const file = join(home, ".codex", "hooks.json");
    if (existsSync(file))
      w.edit(file, (cfg) => {
        if (removeHooks(cfg.hooks))
          changes.push({
            harness: "codex",
            file,
            what: "old hooks",
            status: "removed",
          });
      });
    const toml = join(home, ".codex", "config.toml");
    if (existsSync(toml)) {
      const text = readFileSync(toml, "utf8");
      // Only the table setup wrote: `[mcp_servers.impression]` run from PATH.
      const next = text.replace(
        /^\[mcp_servers\.impression\]\ncommand = "impression-mcp"\n(\n(?=\[))?/m,
        "",
      );
      if (next !== text) {
        w.write(toml, next);
        changes.push({
          harness: "codex",
          file: toml,
          what: "old MCP server",
          status: "removed",
        });
      }
    }
    const done = readText(toml).includes('[plugins."impression@impression"]');
    plugin("codex", toml, CODEX_INSTALL, done);
    if (!done)
      notes.push("codex: trust the Impression hooks in /hooks to turn them on");
  }

  if (want("omp") && found.omp) {
    const mcpFile = join(home, ".omp", "agent", "mcp.json");
    w.edit(mcpFile, (cfg) => {
      const servers = obj(cfg, "mcpServers");
      const cur = servers.impression as Json | undefined;
      const entry = { command: "node", args: [join(home, ...OMP_MCP_SCRIPT)] };
      // An entry someone pointed elsewhere stays.
      if (cur && JSON.stringify(cur) !== JSON.stringify(entry)) {
        changes.push({
          harness: "omp",
          file: mcpFile,
          what: "MCP server (kept your own)",
          status: "unchanged",
        });
        return;
      }
      servers.impression = entry;
      changes.push({
        harness: "omp",
        file: mcpFile,
        what: "MCP server",
        status: cur ? "unchanged" : "added",
      });
    });
    plugin(
      "omp",
      join(home, ".omp", "plugins"),
      OMP_INSTALL,
      existsSync(join(home, ...OMP_MCP_SCRIPT)),
    );
  }

  return { changes, notes, missing, failed, backups: w.backups };
}

export function setupOutro(
  { missing, failed }: SetupResult,
  {
    dryRun,
    signedIn,
    url,
  }: { dryRun: boolean; signedIn: boolean; url: string },
): string {
  if (dryRun) return "Preview only. No changes made.";
  const next: string[] = [];
  if (missing.length)
    next.push("Open the missing agents once, then run setup again.");
  if (failed.length) {
    const names = new Intl.ListFormat("en").format(
      failed.map((h) => HARNESS_NAMES[h]),
    );
    next.push(`To finish setting up ${names}, run the install commands above.`);
  }
  if (!signedIn)
    next.push(
      `Not signed in yet. Run: npx @aglowinthefield/impression login --url ${url} --github\nIf your server gave you a token, use --token imp_... instead of --github.`,
    );
  return next.length
    ? next.join("\n")
    : "Done. Start a session in a repo Impression can reach.";
}

export function formatSetup(r: SetupResult, dryRun = false): string {
  const lines = r.changes.map(
    (c) =>
      `${c.harness}: ${c.what} ${dryRun && c.status !== "unchanged" ? `would be ${c.status}` : c.status} (${c.file})`,
  );
  if (r.missing.length) lines.push(`not found: ${r.missing.join(", ")}`);
  lines.push(...r.notes);
  for (const b of r.backups) lines.push(`backup: ${b}`);
  if (!lines.length) lines.push("No supported agent found.");
  return lines.join("\n");
}
