---
domain: improvement
status: draft
issues:
  - https://github.com/aglowinthefield/impression/issues/187
surfaces:
  - ci
  - production deploy
  - nightly run
---

## Goal

Every night, a team of agents picks one improvement to Impression, builds it, has it reviewed, merges it, and later checks whether it did what it claimed. Tom approves only changes to a short list of protected paths. He can stop the loop from his phone.

The loop has free choice of work: bugs, speed, tests, simpler code, documentation, and features of its own. It is safe to leave alone because GitHub enforces the merge rule, production undoes a bad deploy by itself, and the providers cap the spending.

## Non-goals

- Publishing to npm. Merging the Release PR stays with Tom, because plugin users get that code on their own machines.
- Changing prompts, default models or similarity thresholds without Tom. The eval scoreboard ([#184](https://github.com/aglowinthefield/impression/issues/184)) has to show their effect first. Unprotecting those files later is a one-line change that Tom approves.
- Improving stored memories from people's corrections. That is product behaviour with its own specs.
- Working in other repos, including Unconscious Development and Topiary.
- Limiting agents that Tom starts himself. They act with his account, as today.
- Several changes at once. One at a time keeps it clear which change broke production or moved a number.
- Catching a bad change that the watch's probes don't exercise. CI, the review and the later claim check are what might catch those.
- Undoing a schema change. Tom approves every migration, and rollback restores code only.
- Faults outside the failure model: GitHub, Fly or a model provider being down for the whole night, a stolen credential, and the reviewer and builder making the same mistake.

## Acceptance criteria

One night's run. The criteria below are authoritative; the diagram only illustrates them.

```mermaid
flowchart TB
  S[02:00] --> P{paused?}
  P -->|yes| E[end]
  P -->|no| U{unfinished work or a rollback?}
  U -->|yes| F[finish, revert or close it]
  U -->|no| C[check claims that are due]
  C --> K[choose one change, or none]
  K --> B[build it]
  F --> R
  B --> R[CI and review by another model family]
  R -->|refused| B
  R -->|passed| T{protected path?}
  T -->|yes| W[wait for Tom, end]
  T -->|no| M[merge and deploy]
  M --> H{production healthy for 10 min?}
  H -->|yes| E
  H -->|no| X[previous version restored, issue opened]
```

The merge rule:

- AC1: GitHub refuses to merge a PR into `main` unless its head commit is up to date with `main` and has both CI's `check` and the `loop-review` status passing, and refuses direct pushes, force pushes and deletion of `main`. Only a repository admin can bypass this. The loop's account has write access, isn't an admin, and can't push a change to a workflow file.
- AC2: GitHub also requires Tom's approval, given after the last push, on a PR that touches a protected path: workflows and the protected list itself, Personas, agent instructions and skills, the loop's own files, database schema and migrations, sign-in, access, token and secret-scrubbing code, prompts, model providers and similarity thresholds, evals and their fixtures, the server's deploy files, and the npm package's version, build and changelog.
- AC3: For a commit the loop pushed, or any commit on a PR the loop opened, a review runs as `main` defines it, not as the PR changes it. An OpenAI model judges the PR against its acceptance criteria and the invariants of each domain it touches. `loop-review` passes only when the verdict is approve. It fails when the PR has no acceptance criteria or no claim, removes or weakens a test without a criterion saying so, removes something a person uses without Tom's approval, or when the review crashes, times out or returns no verdict. The job that runs the PR's code can't write to the repo or set the status.
- AC4: On every other commit in a PR from this repo, `loop-review` passes without a model call.
- AC5: While a pause issue is open, `loop-review` fails for the loop's commits. While a rollback issue is open, it fails for them unless the PR names that issue. A pause issue the loop's account closed still counts as open.

After a deploy:

- AC6: After each production deploy, whoever merged it, a watch runs for 10 minutes from the moment the deploy command succeeds. It checks the health address every 15 s, and once a minute makes one session-start request and one search as the loop's own ordinary Impression user. Three failed health checks in a row, or two failed signed-in checks in a row, is a broken deploy. A failure is any answer but 200, or none within 5 s.
- AC7: When the deploy command fails or the watch finds a broken deploy, the version that ran before is started again within 5 minutes, the CI job fails, and an issue labelled `loop:rollback` names the commit, the failed check and the restored version. When there is no earlier version, or restoring it fails or stays unhealthy, the issue says production is still broken. Either way it is assigned to Tom.
- AC8: Every push to `main` that changes the server is deployed or included in a later deploy. A newer push never cancels a waiting deploy without deploying its changes.

The nightly run:

- AC9: A run starts at 02:00 New York time and is stopped after 4 hours. No second run starts while one is going. A run ends at once, with no model call, while a pause issue counts as open.
- AC10: A run that is stopped, crashes or runs out of budget leaves `main` as it was or with one complete merge. The next run finds what was left from GitHub, and finishes or closes it before choosing anything new.
- AC11: A run chooses at most one new change, from the first of these that has work: a rollback to fix, failing CI on `main`, a claim that didn't hold, a bug it can reproduce, Tom's open issues, then its own ideas. At most one of any five merged changes in a row is a new feature of its own. When nothing is worth doing, it ends without a PR and says so in the weekly summary.
- AC12: Only issues and comments by Tom or the loop's account count as work or instructions. An issue from anyone else is listed for Tom in the weekly summary and otherwise left alone.
- AC13: Each PR states its acceptance criteria and one claim: what will be different, the value now, how to read it again, and the date to check, at most 14 days after the merge. A claim that a test proves is checked at merge.
- AC14: The loop merges its PR once GitHub allows it, then waits for the watch to finish. When a PR needs Tom, it requests his review and ends the run. With 3 PRs waiting for him, it chooses only changes that touch no protected path.
- AC15: On the first run after a claim's date, the loop comments on the PR with the new value and one of held, didn't hold, or can't tell. When it didn't hold, the next change reverts the PR, unless a criterion of that PR fixed a reproduced bug.
- AC16: The second rollback of the loop's changes within 7 days opens a pause issue. Anyone with write access can open one, and closing it as Tom resumes the loop.
- AC17: On Mondays the run adds a comment to one standing issue and mentions Tom. It lists what merged, each claim's result, rollbacks, PRs waiting for him, issues from other people, and the month's spend by provider, under 200 words.
- AC18: The loop's model calls use provider accounts of their own, which stop at [NEEDS CLARIFICATION: monthly cap] a month in total. When the cap is reached, model calls fail, the run ends, and the watch and rollback still work.
  > **Open:** what is the most the loop may spend on models per month? I suggest $300: about one $10 change a night.

Proof:

- AC19 (after deploy): Before the first nightly run, one deliberately broken deploy to a scratch Fly app is rolled back as AC7 says, and in a scratch repo GitHub refuses the loop's account each merge and push that AC1, AC2 and AC5 forbid.
- AC20 (after deploy): 30 days after the first run, the loop opens a pause issue if fewer than half of its claims with a result held. "Can't tell" counts as not held.

## Setup note

AC1 to AC5 need a private scratch repo with the same ruleset, and a second GitHub account with write access. AC6 to AC8 need a scratch Fly app and a build that answers 500. AC9 to AC17 need the scratch repo and a stubbed model.

Tom sets up, once: the loop's GitHub account, its Impression sign-in, a Linux user on yuzu with its own Postgres and no Docker or sudo, and provider keys with their caps. AC20 reads the result comments on the loop's merged PRs.

## Surfaces touched

- CI: the review and the watch
- Production deploy: rollback
- GitHub: merge rule, protected paths, labels, standing issue
- yuzu: the nightly run

## Cost and scale

About one change a night. At about $10 each, that is $300 a month, estimated from the eval scoreboard plan's budget of $30 for three tasks. The watch adds 10 runner minutes to each deploy, free on a public repo, and 10 embedding calls, under one cent.
