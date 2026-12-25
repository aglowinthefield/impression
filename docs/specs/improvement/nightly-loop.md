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

Every night, a team of agents picks one improvement to Impression, builds it, has it reviewed, gets it merged, and later checks whether it did what it claimed. Tom merges only the changes that touch sensitive files. He can stop the loop from his phone.

The loop has free choice of work: bugs, speed, tests, simpler code, documentation, and features of its own. It is safe to leave alone because it has no write access to the repo, a workflow it can't change decides what merges, production undoes a bad deploy by itself, and the providers cap the spending.

## Non-goals

- Publishing to npm. Merging the Release PR stays with Tom, because plugin users get that code on their own machines.
- Changing prompts, default models or similarity settings in the listed files without Tom. The eval scoreboard ([#184](https://github.com/aglowinthefield/impression/issues/184)) has to show their effect first. Tom can open those files to the loop later.
- Improving stored memories from people's corrections. That is product behaviour with its own specs.
- Working in other repos, including Unconscious Development and Topiary.
- Limiting Tom, or agents he starts himself. They merge and push as today.
- Several changes at once. One at a time keeps it clear which change broke production or moved a number.
- Catching a bad change that the watch's probes don't exercise. CI, the review and the later claim check are what might catch those.
- Undoing a schema change. Tom merges every migration, and a rollback restores code and deploy settings only.
- An independent check of claim results. The loop reads its own numbers, and each claim says how anyone can read them again.
- Faults outside the failure model: GitHub, Fly or a model provider being down for the whole night, a stolen credential, the reviewer and builder making the same mistake, and Tom pushing to `main` in the seconds between the last check and the merge.

## Acceptance criteria

One night's run. The criteria below are authoritative; the diagram only illustrates them.

```mermaid
flowchart TB
  S[04:00] --> P{paused?}
  P -->|yes| E[end]
  P -->|no| C[record results of claims that are due]
  C --> U{unfinished PR?}
  U -->|yes| B[build or fix it]
  U -->|no| K[choose one change, or none]
  K --> B
  B --> O[PR from the loop's fork, CI runs]
  O --> G{only files the loop may change?}
  G -->|no| W[review posted, Tom merges or closes]
  G -->|yes| R{review by another model family}
  R -->|refused| B
  R -->|approved, not paused| M[workflow merges and deploys]
  M --> H{production healthy for 10 min?}
  H -->|yes| E
  H -->|no| X[previous version restored, issue opened]
```

Merging:

- AC1: The loop's GitHub account has no role in the repo. It can open issues and PRs and comment, as anyone can. GitHub refuses it a push, a merge, a label, a commit status, and closing or editing Tom's issues.
- AC2: A workflow that runs as `main` defines it merges a PR only when all of these hold: the loop's account opened it from its own fork, CI passed on the head commit, that commit contains the tip of `main`, the PR changes only files on the loop's list, and the review approved that commit. It checks the head, the tip of `main` and the pause again directly before it merges. It never merges anyone else's PR.
- AC3: The loop's list holds source files under each package's `src`, `docs/` outside the Personas, the README, and new changesets. Anything not on it needs Tom, including files that don't exist yet. These source files are also left off it: sign-in, access, token and secret-scrubbing code, the server's route setup, database schema, extraction, dreaming, recheck, dedupe, search and session start, model providers, evals, and shared test setup.
- AC4: A PR that removes or changes a line in an existing test file or snapshot needs Tom.
- AC5: When a PR needs Tom, the workflow still reviews it, posts the verdict, says which file is the reason, and asks for his review. Merging it is his approval.
- AC6: The review uses an OpenAI model with read-only file tools and no way to run commands. It gets the PR's acceptance criteria and claim and every Persona as `main` has it. It approves only when every criterion is met, every invariant holds, and nothing a person uses is removed. It refuses a PR with no criteria or no claim. A crash, a timeout, a missing verdict for any criterion or invariant, or "can't tell" is a refusal. The verdict is posted on the PR.
- AC7: The PR's code runs only in CI jobs that hold no secret and can't write to the repo.
- AC8: While an issue labelled `loop:pause` is open, the workflow merges nothing. While one labelled `loop:rollback` is open, it merges only a PR that closes that issue.

After a deploy:

- AC9: After each production deploy, whoever merged it, a watch runs for 10 minutes from the moment the deploy command succeeds. It checks the health address every 15 s, and once a minute makes one session-start request and one search as a probe user. A failure is any answer but 200, or none within 5 s. Three failed health checks in a row, or two failed signed-in checks in a row, is a broken deploy.
- AC10: The probe user can see no project but its own, which holds synthetic memories. The deploy job checks that before the watch, and fails without restoring anything when it isn't so.
- AC11: When the deploy command fails or the watch finds a broken deploy, the last healthy version is started again within 5 minutes, with the deploy settings it ran with. The job fails and opens an issue labelled `loop:rollback`, assigned to Tom, naming the commit, the failed check and the restored version. When there is no earlier version, or it isn't healthy once restored, the issue says production is still broken.
- AC12: A deploy covers every server change since the last healthy deploy, so a skipped, cancelled or failed one is included in the next. A commit older than the deployed one is never deployed. While a rollback issue is open nothing is deployed, and the first merge after it closes, or the one that closes it, deploys.
- AC13: The second rollback within 7 days of a deploy containing a loop change opens a `loop:pause` issue.

The nightly run:

- AC14: A run starts at 04:00 New York time and is stopped after 4 hours. No second run starts while one is going. A run ends at once, with no model call, while a pause issue is open. A pause opened during a run stops merging at once, and the run may still finish its PR.
- AC15: A run that is stopped, crashes or runs out of budget leaves at most one open PR of that night. The next run finds it on GitHub, and finishes or closes it before choosing anything new.
- AC16: A run chooses at most one new change, from the first of these that has work: a rollback to revert, failing CI on `main`, a claim that didn't hold, a bug it can reproduce, Tom's open issues, then its own ideas. At most one of any five merged changes in a row is a new feature of its own. When nothing is worth doing, it opens no PR and says so in the weekly summary.
- AC17: Only issues and comments by Tom, the loop's account or this repo's workflows count as work or instructions. An issue from anyone else is listed for Tom in the weekly summary and otherwise left alone.
- AC18: Each PR states its acceptance criteria and one claim: what will be different, the value now, how to read it again, and the date to check, at most 14 days after the merge. The first run after that date comments the new value and one of held, didn't hold, or can't tell. When it didn't hold, the loop reverts the PR, unless the PR also fixed a reproduced bug.
- AC19: With 3 PRs waiting for Tom, the loop chooses only changes it can get merged without him.
- AC20: On Mondays the run adds a comment to one standing issue and mentions Tom, in under 200 words. It lists what merged, each claim's result, rollbacks, PRs waiting for him, issues from other people, and the month's spend by provider.
- AC21: From 30 days after the first run, when fewer than half of the claims with a result held, the loop chooses nothing new until Tom comments `continue` on the standing issue. "Can't tell" counts as not held.
- AC22: The loop's builder and reviewer use provider accounts of their own, whose spending limits add up to [NEEDS CLARIFICATION: monthly cap] a month. When a limit is reached, model calls fail, nothing merges, and the watch and rollback still work.
  > **Open:** what is the most the loop may spend on models per month? I suggest $300: about one $10 change a night.

Proof:

- AC23 (after deploy): Before the first nightly run, in a public scratch repo and a scratch Fly app, the loop's account is refused everything AC1 and AC2 forbid, one allowed PR merges and deploys, and one deliberately broken deploy is restored as AC11 says.

## Setup note

AC1 to AC8 need a public scratch repo, since GitHub treats forks and workflow events differently in private ones, and a second GitHub account. AC9 to AC13 need a scratch Fly app and a build that answers 500. AC14 to AC21 need the scratch repo and a stubbed model.

Tom sets up, once:

- the loop's GitHub account and its fork, and approval of its first CI run
- the probe user's Impression sign-in, with its token stored only as a GitHub secret
- a Linux user on yuzu with its own Postgres and no Docker or sudo
- provider accounts with their limits
- private vulnerability reporting on this repo

## Surfaces touched

- CI: the merge workflow and the review
- Production deploy: what a deploy covers, the watch and the restore
- GitHub: labels and the standing issue
- yuzu: the nightly run

## Cost and scale

About one change a night. At about $10 each, that is $300 a month, estimated from the eval scoreboard plan's budget of $30 for three tasks. The watch adds 10 runner minutes to each deploy, free on a public repo, and 10 embedding calls, under one cent.
