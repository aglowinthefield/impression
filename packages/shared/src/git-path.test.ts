import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, expect, test } from "vitest";
import { gitPath } from "./git-path.js";

const root = mkdtempSync(join(tmpdir(), "git-path-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A folder holding a program called `name`. */
function folder(dir: string, name: string, mode = 0o755): string {
  const path = join(root, dir);
  mkdirSync(path);
  writeFileSync(join(path, name), "", { mode });
  return path;
}

test("takes the first absolute folder with a git that can be run", () => {
  const repo = relative(process.cwd(), folder("repo", "git"));
  const plain = folder("plain", "git", 0o644);
  mkdirSync(join(root, "folder", "git"), { recursive: true });
  const bin = folder("bin", "git");
  const path = [repo, "", ".", plain, join(root, "folder"), bin, root];
  expect(gitPath(path.join(":"), false)).toBe(join(bin, "git"));
});

test("on Windows, takes git.exe and never the folder it is started in", () => {
  const repo = relative(process.cwd(), folder("win-repo", "git.exe"));
  const bin = folder("win", "git.exe");
  expect(gitPath(`.;;${repo};"${bin}"`, true)).toBe(join(bin, "git.exe"));
});

test("never takes a git that a repo's packages bring", () => {
  mkdirSync(join(root, "node_modules"));
  const mine = folder("node_modules/.bin", "git");
  const bin = folder("bin-after", "git");
  expect(gitPath([mine, `${mine}/`, bin].join(":"), false)).toBe(
    join(bin, "git"),
  );
});

test("throws when there is no git, or none outside relative folders", () => {
  expect(() => gitPath("", false)).toThrow("git isn't on PATH");
  expect(() => gitPath(".:bin", false)).toThrow("git isn't on PATH");
});
