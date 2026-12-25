import { describe, expect, it } from "vitest";
import { HEAD, LOOP, MAIN, REPO, fakeGithub, loopPr } from "./fake-github.mjs";
import { finish, verdictComment } from "./finish.mjs";
import { gate } from "./gate.mjs";

const approved = {
  approved: true,
  why: "",
  verdicts: [{ id: "AC1", verdict: "yes", evidence: "time.ts:4 shows it" }],
  costUsd: 0.5,
};
const refused = {
  ...approved,
  approved: false,
  why: "Not every answer is yes.",
};

/** Gates a PR, lets `meanwhile` happen during its review, then finishes it. */
async function through({ start, meanwhile = () => {}, review = approved }) {
  const { gh, state } = fakeGithub(start);
  const check = () =>
    gate({ gh, repo: REPO, runId: 5, loopUserId: String(LOOP) });
  const gated = await check();
  meanwhile(state);
  await finish({ gh, repo: REPO, owner: "tom", gated, review, check });
  return state.writes;
}
const calls = (writes) => writes.map((w) => w.call);

const MERGED = [
  "POST /issues/12/comments",
  "PUT /pulls/12/merge",
  "POST /actions/workflows/ci.yml/dispatches",
  "POST /actions/workflows/release.yml/dispatches",
];

describe("finish", () => {
  it("posts the verdict, merges the reviewed commit and starts CI and the release", async () => {
    const writes = await through({});
    expect(calls(writes)).toEqual(MERGED);
    expect(writes[0].body.body).toContain(`**Review: approved** for ${HEAD}`);
    expect(writes[1].body).toEqual({
      merge_method: "squash",
      sha: HEAD,
      commit_title: "Show the total (#12)",
      commit_message: `Merged by loop-merge. Reviewed commit: ${HEAD}`,
    });
    expect(writes[2].body).toEqual({ ref: "main" });
  });

  it("only posts a refusal", async () => {
    const writes = await through({ review: refused });
    expect(calls(writes)).toEqual(["POST /issues/12/comments"]);
    expect(writes[0].body.body).toContain("**Review: refused**");
  });

  it.each([
    ["approved", approved],
    ["refused", refused],
  ])(
    "names the file and asks Tom for his review when he is needed and it is %s",
    async (_, review) => {
      const files = [{ filename: "fly.toml", status: "modified" }];
      const writes = await through({ start: { files }, review });
      expect(calls(writes)).toEqual([
        "POST /issues/12/comments",
        "POST /pulls/12/requested_reviewers",
      ]);
      expect(writes[0].body.body).toContain("`fly.toml`");
      expect(writes[1].body).toEqual({ reviewers: ["tom"] });
    },
  );

  const pushed = "d".repeat(40);
  const changes = [
    [
      "a push",
      (state) => {
        const head = { ...state.open[0].head, sha: pushed };
        state.open = [loopPr({ head })];
      },
    ],
    [
      "an edited title",
      (state) => {
        state.open = [loopPr({ title: "Something else" })];
      },
    ],
    [
      "an edited description",
      (state) => {
        state.open = [loopPr({ body: "Closes #1" })];
      },
    ],
    [
      "a commit on main",
      (state) => {
        state.main = pushed;
        state.mergeBase = MAIN;
      },
    ],
    [
      "a pause",
      (state) => {
        state.issues["loop:pause"] = [{ number: 3 }];
      },
    ],
    [
      "a rollback",
      (state) => {
        state.issues["loop:rollback"] = [{ number: 40 }];
      },
    ],
    [
      "the PR being closed",
      (state) => {
        state.open = [];
      },
    ],
  ];
  const NOT_MERGED = ["POST /issues/12/comments", "POST /issues/12/comments"];

  it.each(changes)(
    "doesn't merge after %s during the review",
    async (_, meanwhile) => {
      const writes = await through({ meanwhile });
      expect(calls(writes)).toEqual(NOT_MERGED);
      expect(writes[1].body.body).toContain("Approved but not merged");
    },
  );

  it.each(changes)(
    "doesn't merge after %s during the last check",
    async (_, change) => {
      const closing = [{ number: 41, repository: { nameWithOwner: REPO } }];
      const start = {
        closes: closing,
        issues: { "loop:pause": [], "loop:rollback": [{ number: 41 }] },
      };
      // Closing issues are the slowest to read, so what changes meanwhile must be read after.
      const meanwhile = (state) => {
        state.onCall = (route) => {
          if (route === "/graphql") change(state);
        };
      };
      expect(calls(await through({ start, meanwhile }))).toEqual(NOT_MERGED);
    },
  );

  it("fails without starting anything when GitHub refuses the merge", async () => {
    const { gh, state } = fakeGithub({
      refuses: (route) => route.endsWith("/merge"),
    });
    const check = () =>
      gate({ gh, repo: REPO, runId: 5, loopUserId: String(LOOP) });
    const gated = await check();
    await expect(
      finish({ gh, repo: REPO, owner: "tom", gated, review: approved, check }),
    ).rejects.toThrow("refused");
    expect(calls(state.writes)).toEqual(["POST /issues/12/comments"]);
  });

  it("still starts the release, then fails, when CI can't be started", async () => {
    const { gh, state } = fakeGithub({
      refuses: (route) => route.includes("/ci.yml/"),
    });
    const check = () =>
      gate({ gh, repo: REPO, runId: 5, loopUserId: String(LOOP) });
    const gated = await check();
    await expect(
      finish({ gh, repo: REPO, owner: "tom", gated, review: approved, check }),
    ).rejects.toThrow(AggregateError);
    expect(calls(state.writes)).toContain(MERGED[3]);
  });
});

describe("verdictComment", () => {
  it("keeps the model's text from mentioning people or hiding text", () => {
    const evidence = "ask @someone <!-- hidden -->\n| a | b |";
    const text = verdictComment(
      { result: "merge", head: HEAD, why: [] },
      { ...refused, verdicts: [{ id: "AC1", verdict: "no", evidence }] },
      "https://run",
    );
    expect(text).not.toMatch(/@someone|<!--|\| a \|/);
    expect(text).toContain("Review cost: $0.50");
  });
});
