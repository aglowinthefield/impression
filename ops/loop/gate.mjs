import { createHash } from "node:crypto";
import { allPages, githubClient, setOutput } from "./github.mjs";
import { needsTom } from "./may-change.mjs";

/** Changes whenever the PR's title or description does. */
export const textHash = (pr) =>
  createHash("sha256")
    .update(JSON.stringify([pr.title, pr.body ?? ""]))
    .digest("hex");

const CLOSES = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 100) {
        nodes { number repository { nameWithOwner } }
      }
    }
  }
}`;

/** The numbers of this repo's issues that GitHub will close when the PR merges. */
async function closedBy(gh, repo, number) {
  const [owner, name] = repo.split("/");
  const { data } = await gh("POST", "/graphql", {
    body: { query: CLOSES, variables: { owner, name, number } },
  });
  return data.repository.pullRequest.closingIssuesReferences.nodes
    .filter((issue) => issue.repository.nameWithOwner === repo)
    .map((issue) => issue.number);
}

/**
 * Decides what happens to the PR whose CI run just finished: `merge` once the review approves it,
 * `tom` when it is reviewed but Tom merges it, or `skip`. Everything is read from GitHub, and
 * nothing from the PR is run.
 */
export async function gate({ gh, repo, runId, loopUserId }) {
  const skip = (...why) => ({ result: "skip", why });
  if (!loopUserId) return skip("LOOP_USER_ID isn't set.");
  const api = `/repos/${repo}`;

  const run = await gh("GET", `${api}/actions/runs/${runId}`);
  const ci = await gh("GET", `${api}/actions/workflows/ci.yml`);
  if (run.workflow_id !== ci.id || run.event !== "pull_request")
    return skip("This isn't a run of ci.yml for a PR.");
  if (run.conclusion !== "success") return skip("CI didn't pass.");

  // For a fork, the run lists no PR, and GitHub's list of a commit's PRs is empty.
  const open = await allPages(gh, `${api}/pulls?state=open`);
  const matches = open.filter(
    (pr) =>
      pr.head.sha === run.head_sha &&
      pr.head.repo?.id === run.head_repository?.id,
  );
  if (matches.length !== 1)
    return skip(`${matches.length} open PRs have this commit, not one.`);
  const [pr] = matches;
  if (
    String(pr.user.id) !== loopUserId ||
    String(pr.head.repo?.owner.id) !== loopUserId
  )
    return skip("The loop's account didn't open this PR from its own fork.");
  if (pr.base.ref !== "main") return skip("The PR doesn't target main.");
  // ci.yml puts the PR and its base in the run's name. Another PR can have had this commit, and
  // changing a PR's base starts no new run, so CI may have tested it merged into something else.
  if (!run.display_title.startsWith(`PR #${pr.number} into main: `))
    return skip("CI ran for another PR or base branch, not this PR into main.");

  // Compared by commit id, so a push while this runs can't swap the file list.
  const head = pr.head.sha;
  const readTip = () => gh("GET", `${api}/git/ref/heads/main`);
  const main = (await readTip()).object.sha;
  const diff = await gh("GET", `${api}/compare/${main}...${head}`);
  const closes = await closedBy(gh, repo, pr.number);

  // What can change without a new commit is read last and together, since a merge follows.
  const labelled = (label) =>
    allPages(gh, `${api}/issues?state=open&labels=${label}`);
  const [now, tip, pauses, rollbacks] = await Promise.all([
    gh("GET", `${api}/pulls/${pr.number}`),
    readTip(),
    labelled("loop:pause"),
    labelled("loop:rollback"),
  ]);
  if (now.state !== "open" || now.head.sha !== head || now.base.ref !== "main")
    return skip("The PR changed while it was being checked.");

  const found = {
    number: pr.number,
    title: now.title,
    head,
    headRepo: pr.head.repo.full_name,
    main,
    textHash: textHash(now),
  };

  const reasons = needsTom(diff.files, now.changed_files);
  if (reasons.length) return { ...found, result: "tom", why: reasons };

  const blocked = [];
  if (diff.merge_base_commit.sha !== main || tip.object.sha !== main)
    blocked.push("The commit doesn't contain the tip of main.");
  if (pauses.length) blocked.push("A `loop:pause` issue is open.");
  for (const issue of rollbacks)
    if (!issue.pull_request && !closes.includes(issue.number))
      blocked.push(`Rollback issue #${issue.number} is open and stays open.`);
  if (blocked.length) return { ...found, result: "skip", why: blocked };
  return { ...found, result: "merge", why: [] };
}

if (import.meta.main) {
  const { GH_TOKEN, GITHUB_REPOSITORY, RUN_ID, LOOP_USER_ID } = process.env;
  const gated = await gate({
    gh: githubClient(GH_TOKEN),
    repo: GITHUB_REPOSITORY,
    runId: RUN_ID,
    loopUserId: LOOP_USER_ID,
  });
  console.log(JSON.stringify(gated, null, 2));
  setOutput("result", gated.result);
  // The next jobs get this as one environment variable, which has a size limit.
  const more = gated.why.length - 10;
  const why = gated.why.slice(0, 10);
  if (more > 0) why.push(`And ${more} more like these.`);
  setOutput("gate", { ...gated, why });
  setOutput("head", gated.head ?? "");
  setOutput("head-repo", gated.headRepo ?? "");
}
