import { describe, expect, it } from "vitest";
import { HEAD, LOOP, MAIN, REPO, fakeGithub, loopPr } from "./fake-github.mjs";
import { gate, textHash } from "./gate.mjs";

const decide = (changes, loopUserId = String(LOOP)) =>
  gate({ gh: fakeGithub(changes).gh, repo: REPO, runId: 5, loopUserId });

const run = (changes) => ({
  workflow_id: 1,
  event: "pull_request",
  conclusion: "success",
  head_sha: HEAD,
  head_repository: { id: 900 },
  ...changes,
});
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
        run: run({ head_repository: { id: 901 } }),
        open: [loopPr({ user: { id: 666 }, head: strangersFork })],
      },
    ],
    [
      "a stranger's fork at the same commit",
      { run: run({ head_repository: { id: 901 } }) },
    ],
    [
      "the loop's PR from someone else's fork",
      {
        run: run({ head_repository: { id: 901 } }),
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
    ["a run of another workflow", { run: run({ workflow_id: 2 }) }],
    ["a run for a push", { run: run({ event: "push" }) }],
    ["a failed run", { run: run({ conclusion: "failure" }) }],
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

  it("sends Tom a PR whose base was changed, since CI tested the old one", async () => {
    expect(
      await decide({ events: [{ event: "base_ref_changed" }] }),
    ).toMatchObject({ result: "tom" });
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
