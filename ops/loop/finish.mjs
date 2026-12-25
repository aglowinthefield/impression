import { gate } from "./gate.mjs";
import { githubClient } from "./github.mjs";

/** Text the model wrote, on one line, that can't mention anyone or hide anything in the comment. */
const plain = (text) =>
  text
    .replace(/\s+/g, " ")
    .replace(/[<>&|]/g, (c) => `&#${c.charCodeAt(0)};`)
    .replace(/@/g, "@\u200b");

/** The comment that posts the review of `gated.head`. */
export function verdictComment(gated, review, runUrl) {
  const lines = [
    `**Review: ${review.approved ? "approved" : "refused"}** for ${gated.head}`,
  ];
  if (review.why) lines.push(plain(review.why));
  if (gated.result === "tom")
    lines.push(
      `Tom has to merge this one:\n\n${gated.why.map((w) => `- ${w}`).join("\n")}`,
    );
  if (review.verdicts.length)
    lines.push(
      [
        "| Id | Verdict | Evidence |",
        "| --- | --- | --- |",
        ...review.verdicts.map(
          (v) => `| ${v.id} | ${v.verdict} | ${plain(v.evidence)} |`,
        ),
      ].join("\n"),
    );
  lines.push(
    `Review cost: $${(review.costUsd ?? 0).toFixed(2)}. [Run](${runUrl})`,
  );
  return lines.join("\n\n");
}

/**
 * Posts the verdict. Then asks Tom for his review when the PR needs him, or repeats the gate and
 * merges the reviewed commit. `check` runs the gate again.
 */
export async function finish({
  gh,
  repo,
  owner,
  gated,
  review,
  check,
  runUrl,
}) {
  const pr = `/repos/${repo}/pulls/${gated.number}`;
  const comment = (body) =>
    gh("POST", `/repos/${repo}/issues/${gated.number}/comments`, {
      body: { body },
    });

  await comment(verdictComment(gated, review, runUrl));
  if (gated.result === "tom") {
    await gh("POST", `${pr}/requested_reviewers`, {
      body: { reviewers: [owner] },
    });
    return;
  }
  if (gated.result !== "merge" || review.approved !== true) return;

  const now = await check();
  const blocked = now.result === "merge" ? [] : [...now.why];
  if (now.result === "merge") {
    if (now.number !== gated.number || now.head !== gated.head)
      blocked.push("The commit changed.");
    if (now.main !== gated.main) blocked.push("The tip of main changed.");
    if (now.textHash !== gated.textHash)
      blocked.push("The title or description changed.");
  }
  if (blocked.length) {
    await comment(
      `Approved but not merged:\n\n${blocked.map((w) => `- ${w}`).join("\n")}`,
    );
    return;
  }

  await gh("PUT", `${pr}/merge`, {
    body: {
      merge_method: "squash",
      sha: gated.head,
      commit_title: `${now.title} (#${gated.number})`,
      // Without this GitHub uses the commits' messages, which nobody reviewed and which could
      // close any issue.
      commit_message: `Merged by loop-merge. Reviewed commit: ${gated.head}`,
    },
  });

  // A merge made with a workflow's token starts no `push` workflows.
  const started = await Promise.allSettled(
    ["ci.yml", "release.yml"].map((workflow) =>
      gh("POST", `/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
        body: { ref: "main" },
      }),
    ),
  );
  const failed = started.filter((s) => s.status === "rejected");
  if (failed.length) throw new AggregateError(failed.map((f) => f.reason));
}

if (import.meta.main) {
  const env = process.env;
  const gh = githubClient(env.GH_TOKEN);
  const repo = env.GITHUB_REPOSITORY;
  await finish({
    gh,
    repo,
    owner: env.GITHUB_REPOSITORY_OWNER,
    gated: JSON.parse(env.GATE),
    review: env.REVIEW
      ? JSON.parse(env.REVIEW)
      : { approved: false, why: "The review didn't finish.", verdicts: [] },
    check: () =>
      gate({ gh, repo, runId: env.RUN_ID, loopUserId: env.LOOP_USER_ID }),
    runUrl: `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`,
  });
}
