import { describe, expect, it } from "vitest";
import {
  HEAD,
  LOOP,
  MAIN,
  REPO,
  ciRun,
  fakeGithub,
  loopPr,
} from "./fake-github.mjs";
import { gate, textHash } from "./gate.mjs";

const decide = (changes, loopUserId = String(LOOP)) =>
  gate({ gh: fakeGithub(changes).gh, repo: REPO, runId: 5, loopUserId });

const strangersFork = {
  sha: HEAD,
  repo: { id: 901, full_name: "eve/app", owner: { id: 666 } },
};

describe("gate", () => {
  it("lets the loop's PR go on to merge, with the commit it was judged at", async () => {
    expect(await decide()).toEqual({
      result: "merge",
      why: [],
      number: 12,
      title: "Show the total",
      head: HEAD,
      headRepo: "loop/app",
      main: MAIN,
      textHash: textHash(loopPr()),
    });
  });

  it.each([
    [
      "a stranger's PR",
      {
        run: ciRun({ head_repository: { id: 901 } }),
        open: [loopPr({ user: { id: 666 }, head: strangersFork })],
      },
    ],
    [
      "a stranger's fork at the same commit",
      { run: ciRun({ head_repository: { id: 901 } }) },
    ],
    [
      "the loop's PR from someone else's fork",
      {
        run: ciRun({ head_repository: { id: 901 } }),
        open: [loopPr({ head: strangersFork })],
      },
    ],
    [
      "a stranger's PR from the loop's fork",
      { open: [loopPr({ user: { id: 666 } })] },
    ],
    ["two PRs on one commit", { open: [loopPr(), loopPr({ number: 13 })] }],
    ["a closed PR", { open: [] }],
    ["a base other than main", { open: [loopPr({ base: { ref: "next" } })] }],
    ["a run of another workflow", { run: ciRun({ workflow_id: 2 }) }],
    ["a run for a push", { run: ciRun({ event: "push" }) }],
    ["a failed run", { run: ciRun({ conclusion: "failure" }) }],
    ["a commit behind main", { mergeBase: "c".repeat(40) }],
    [
      "an open pause issue",
      { issues: { "loop:pause": [{ number: 3 }], "loop:rollback": [] } },
    ],
  ])("skips %s", async (_, changes) => {
    expect((await decide(changes)).result).toBe("skip");
  });

  it("does nothing while LOOP_USER_ID isn't set", async () => {
    const gh = () => {
      throw new Error("called GitHub");
    };
    for (const loopUserId of [undefined, ""])
      expect(await gate({ gh, repo: REPO, runId: 5, loopUserId })).toEqual({
        result: "skip",
        why: ["LOOP_USER_ID isn't set."],
      });
  });

  it("finds the PR past the first page of open ones", async () => {
    const others = Array.from({ length: 100 }, (_, i) =>
      loopPr({ number: 100 + i, head: { sha: MAIN, repo: null } }),
    );
    expect(await decide({ open: [...others, loopPr()] })).toMatchObject({
      result: "merge",
      number: 12,
    });
  });

  it("sends changes to transcript deletion to Tom", async () => {
    const files = [
      { filename: "packages/api/src/forget.ts", status: "modified" },
    ];
    expect((await decide({ files })).result).toBe("tom");
  });

  it("sends Tom a PR with a file off the list, paused or behind main too", async () => {
    const files = [{ filename: "fly.toml", status: "modified" }];
    for (const more of [
      {},
      { mergeBase: "c".repeat(40) },
      { issues: { "loop:pause": [{ number: 3 }], "loop:rollback": [] } },
    ])
      expect(await decide({ files, ...more })).toMatchObject({
        result: "tom",
        why: ["`fly.toml` isn't on the loop's list."],
      });
  });

  it.each([
    ["an earlier PR into another branch", "PR #11 into next: Show the total"],
    ["an earlier PR into main", "PR #11 into main: Show the total"],
    ["this PR before its base changed", "PR #12 into next: Show the total"],
    ["a PR titled like one into main", "PR #12 into next: PR #12 into main: x"],
    ["a PR of a version of ci.yml that didn't name it", "Show the total"],
  ])("skips a commit whose CI ran for %s", async (_, display_title) => {
    expect(await decide({ run: ciRun({ display_title }) })).toMatchObject({
      result: "skip",
      why: ["CI ran for another PR or base branch, not this PR into main."],
    });
  });

  it("sends Tom a PR when GitHub lists fewer files than it changes", async () => {
    expect(await decide({ files: [], changedFiles: 1 })).toMatchObject({
      result: "tom",
    });
    expect(await decide({ changedFiles: 2 })).toMatchObject({ result: "tom" });
  });

  describe("while rollback issue #40 is open", () => {
    const issues = { "loop:pause": [], "loop:rollback": [{ number: 40 }] };
    const closing = (number, nameWithOwner = REPO) => ({
      number,
      repository: { nameWithOwner },
    });

    it("merges a PR that closes it", async () => {
      expect(await decide({ issues, closes: [closing(40)] })).toMatchObject({
        result: "merge",
      });
    });

    it.each([
      ["closes nothing", []],
      ["closes another issue", [closing(41)]],
      ["closes #40 of another repo", [closing(40, "eve/app")]],
    ])("skips a PR that %s", async (_, closes) => {
      expect(await decide({ issues, closes })).toMatchObject({
        result: "skip",
        why: ["Rollback issue #40 is open and stays open."],
      });
    });
  });

  it("hashes the title and the description apart", () => {
    const hash = (title, body) => textHash({ title, body });
    expect(hash("a", "b")).not.toBe(hash("a", "c"));
    expect(hash("ab", "")).not.toBe(hash("a", "b"));
    expect(hash("a", null)).toBe(hash("a", ""));
  });
});
