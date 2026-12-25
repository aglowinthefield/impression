import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mayChange, needsTom, parseMayChange } from "./may-change.mjs";

const repoFiles = execFileSync("git", ["ls-files"], {
  cwd: new URL("../..", import.meta.url),
  encoding: "utf8",
})
  .trim()
  .split("\n");

const edited = (filename) => ({ filename, status: "modified" });
const added = (filename) => ({ filename, status: "added" });

describe("the loop's list", () => {
  it("names only files that exist", () => {
    const patterns = readFileSync(
      new URL("may-change.txt", import.meta.url),
      "utf8",
    )
      .split("\n")
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => line.replace(/^!/, ""));
    const unmatched = patterns.filter(
      (p) => !repoFiles.some(parseMayChange(p)),
    );
    expect(unmatched).toEqual([]);
  });

  it.each([
    "packages/api/src/usage.ts",
    "packages/web/src/Activity.tsx",
    "packages/web/src/styles.css",
    "packages/cli/src/deep/new-file.ts",
    "docs/using-impression.md",
    "README.md",
    ".changeset/new-thing.md",
  ])("holds %s", (path) => {
    expect(mayChange(path)).toBe(true);
  });

  it.each([
    // Sign-in, access, tokens, scrubbing
    "packages/api/src/auth.ts",
    "packages/api/src/repo-access.ts",
    "packages/api/src/token-cipher.ts",
    "packages/api/src/scrub.ts",
    "packages/cli/src/login.ts",
    "packages/cli/src/github-login.ts",
    "packages/shared/src/config.ts",
    "packages/web/src/api.ts",
    // Configuration, routes, schema
    "packages/api/src/config.ts",
    "packages/api/src/app.ts",
    "packages/api/src/memories.ts",
    "packages/api/src/transfer.ts",
    "packages/api/src/sessions.ts",
    "packages/api/src/evals.ts",
    "packages/api/src/db/schema.ts",
    "packages/api/src/db/new-table.ts",
    // Extraction, dreaming, recheck, dedupe, search, session start
    "packages/api/src/extract.ts",
    "packages/api/src/dream-schedule.ts",
    "packages/api/src/recheck.ts",
    "packages/api/src/reconcile.ts",
    "packages/api/src/search.ts",
    "packages/api/src/session-start.ts",
    // Providers, evals, shared test setup
    "packages/api/src/providers/openai.ts",
    "packages/api/src/eval/run.ts",
    "packages/api/src/test-db.ts",
    // What limits the loop
    ".github/workflows/loop-merge.yml",
    "ops/loop/may-change.txt",
    "docs/personas/improvement.md",
    "AGENTS.md",
    ".agents/skills/improve/SKILL.md",
    // Not a source file, or not where one belongs
    "packages/api/src/.gitattributes",
    "packages/api/src/AGENTS.md",
    "packages/api/src/access.js",
    "packages/api/package.json",
    "packages/pi/impression.ts",
    "docs/specs/memories/webhooks.md",
    "packages/cli/README.md",
    ".changeset/config.json",
    "new-top-level.ts",
    "pnpm-lock.yaml",
  ])("leaves off %s", (path) => {
    expect(mayChange(path)).toBe(false);
  });

  it("refuses a pattern it can't read", () => {
    expect(() => parseMayChange("docs/[ab].md")).toThrow("unsupported");
  });
});

describe("needsTom", () => {
  it("lets listed files, new tests and new changesets through", () => {
    expect(
      needsTom([
        edited("packages/api/src/usage.ts"),
        added("packages/api/src/usage-totals.test.ts"),
        added(".changeset/faster.md"),
      ]),
    ).toEqual([]);
  });

  it.each([
    ["an edited test", edited("packages/api/src/usage.test.ts")],
    [
      "a deleted test",
      { filename: "packages/api/src/usage.test.ts", status: "removed" },
    ],
    [
      "a renamed test",
      {
        filename: "packages/api/src/old-usage.ts",
        previous_filename: "packages/api/src/usage.test.ts",
        status: "renamed",
      },
    ],
    ["an edited changeset", edited(".changeset/faster.md")],
    ["a new top-level file", added("vitest.config.ts")],
    [
      "a rename out of a path off the list",
      {
        filename: "packages/api/src/usage-search.ts",
        previous_filename: "packages/api/src/search.ts",
        status: "renamed",
      },
    ],
    ["an edited snapshot", edited("packages/web/src/__snapshots__/a.test.ts")],
  ])("sends Tom %s, naming the file", (_, file) => {
    const [reason] = needsTom([file]);
    expect(reason).toContain(file.previous_filename ?? file.filename);
  });

  it("sends Tom 101 files but not 100", () => {
    const files = Array.from({ length: 101 }, (_, i) =>
      added(`packages/web/src/part-${i}.ts`),
    );
    expect(needsTom(files)).toEqual(["It changes more than 100 files."]);
    expect(needsTom(files.slice(1))).toEqual([]);
  });

  it("keeps a file name from adding text to the comment", () => {
    const [reason] = needsTom([added("a`\n\n@someone `")]);
    expect(reason).toBe("`a???@someone ?` isn't on the loop's list.");
  });
});
