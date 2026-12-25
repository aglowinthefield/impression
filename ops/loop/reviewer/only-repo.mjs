import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

/**
 * A pi extension that keeps the reviewer's tools inside the working directory, the copy of the
 * PR. It resolves links first and hands the tool the resolved path, so both read the same file.
 */
export default function onlyRepo(pi) {
  const root = realpathSync(process.cwd());
  pi.on("tool_call", (event) => {
    try {
      const path = realpathSync(resolve(root, event.input.path ?? "."));
      if (path === root || path.startsWith(root + sep)) {
        event.input.path = path;
        return;
      }
    } catch {}
    return { block: true, reason: "Only files in the PR's copy can be read." };
  });
}
