import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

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
      if (statSync(file).isFile()) return file;
    } catch {}
  }
  throw new Error("git isn't on PATH");
}
