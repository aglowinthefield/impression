import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { checkoutPath } from "./git-path.js";

/** Read at most `limit` bytes. Inside a checkout, no link may choose the file. */
export function readPlainFile(
  file: string,
  limit: number,
  root?: string,
  prefix = false,
): Buffer | null {
  let fd: number | undefined;
  try {
    const path = realpathSync(file);
    if (root !== undefined) {
      const dir = checkoutPath(root);
      const name = relative(root, file);
      if (
        !dir ||
        !name ||
        isAbsolute(name) ||
        name === ".." ||
        name.startsWith(`..${sep}`) ||
        path !== join(dir, name)
      )
        return null;
    }
    const before = lstatSync(path);
    if (!before.isFile()) return null;
    // Don't block on a pipe or follow a link substituted between checks.
    fd = openSync(
      path,
      constants.O_RDONLY |
        (constants.O_NONBLOCK ?? 0) |
        (constants.O_NOFOLLOW ?? 0),
    );
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      (!prefix && stat.size > limit)
    )
      return null;
    const bytes = Buffer.alloc(Math.min(stat.size, limit));
    return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
