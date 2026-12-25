import { readFileSync } from "node:fs";

/** A PR of more files than this needs Tom, whatever they are. */
const MAX_FILES = 100;

const TEST_FILE = /(^|\/)__(tests|snapshots)__\/|\.(test|spec)\.[^/]+$|\.snap$/;

function toRegExp(pattern) {
  const source = pattern
    .replace(/[.+^${}()|]/g, "\\$&")
    .replace(/\*\*\/|\/\*\*$|\*/g, (stars) =>
      stars === "**/" ? "(?:.*/)?" : stars === "/**" ? "/.*" : "[^/]*",
    );
  return new RegExp(`^${source}$`, "s");
}

/** Reads the list (may-change.txt) into a function that says whether a path is on it. */
export function parseMayChange(text) {
  const rules = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      if (/[?[\]\\]/.test(line))
        throw new Error(`may-change.txt: unsupported pattern: ${line}`);
      const off = line.startsWith("!");
      return { off, match: toRegExp(off ? line.slice(1) : line) };
    });
  return (path) => rules.findLast((r) => r.match.test(path))?.off === false;
}

export const mayChange = parseMayChange(
  readFileSync(new URL("may-change.txt", import.meta.url), "utf8"),
);

/** A path from a PR as inline code, with nothing in it that could end the code span. */
const code = (path) => `\`${path.replace(/[`\p{Cc}]/gu, "?")}\``;

/** Whether an entry of GitHub's list names every path it changes. */
const isComplete = (file) =>
  Boolean(file.filename) &&
  (["added", "removed", "modified", "changed"].includes(file.status) ||
    (file.status === "renamed" && Boolean(file.previous_filename)));

/**
 * Why Tom has to merge a PR that changes `files`, as GitHub's compare API lists them. Empty when
 * the loop may change every one. A rename counts as a change to both names. `count` is how many
 * files GitHub says the PR changes, in case the list is cut short.
 */
export function needsTom(files, count) {
  if (count > MAX_FILES) return [`It changes more than ${MAX_FILES} files.`];
  if (!files?.length || files.length !== count || !files.every(isComplete))
    return ["GitHub's list of its files is incomplete."];
  return files.flatMap((file) => {
    const names = [file.filename, file.previous_filename].filter(Boolean);
    const isNew = file.status === "added";
    return names.flatMap((name) => {
      if (!mayChange(name)) return [`${code(name)} isn't on the loop's list.`];
      if (isNew) return [];
      if (name.startsWith(".changeset/"))
        return [`${code(name)} is an existing changeset.`];
      if (TEST_FILE.test(name))
        return [`${code(name)} is an existing test or snapshot.`];
      return [];
    });
  });
}
