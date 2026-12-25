---
domain: improvement
status: approved
issues:
  - https://github.com/aglowinthefield/impression/issues/187
surfaces:
  - ci
  - production deploy
  - agent runs
---

## Goal

Make Impression the best memory tool there is, by letting a team of agents experiment on it around the clock.

The agents have a lab: their own running copy of Impression, where they can change anything and answer to nobody. They choose what to try. When something in the lab deserves to be in the real product, they propose it for `main`, and only then do the merge rules apply. Tom merges what touches sensitive files, and he can stop the loop from his phone.

It is safe to leave alone because the lab holds no real memories and can't reach production, the loop has no write access to the repo, a workflow it can't change decides what merges, production undoes a bad deploy by itself, and the providers cap the spending.

## Non-goals

- Publishing to npm. Merging the Release PR stays with Tom, because plugin users get that code on their own machines.
- Changing prompts, default models or similarity settings on `main` without Tom. In the lab they are free to change.
- Improving stored memories from people's corrections. That is product behaviour with its own specs.
- Writing spec files or taking on issues labelled for Unconscious Development. A merged spec starts work that runs as Tom, so the loop keeps its criteria in the PR.
- Working in other repos, including Unconscious Development and Topiary.
- Limiting Tom, or agents he starts himself. They merge and push as today.
- Several changes to `main` at once. One at a time keeps it clear which change broke production or moved a number.
- Catching a bad change that the watch's probes don't exercise. CI, the review and the later claim check are what might catch those.
- Undoing a schema change. Tom merges every migration, and a rollback restores code and deploy settings only.
- An independent check of claim results. The loop reads its own numbers, and each claim says how anyone can read them again.
- Faults outside the failure model: GitHub, Fly or a model provider being down for hours, a stolen credential, the reviewer and builder making the same mistake, and Tom pushing to `main` in the seconds between the last check and the merge.

## Acceptance criteria

One run. The next starts when it ends. The criteria below are authoritative; the diagram only illustrates them.

```mermaid
flowchart TB
  S[run starts] --> P{paused?}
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
- AC2: A workflow that runs as `main` defines it merges a PR only when all of these hold: the loop's account opened it from its own fork, it targets `main`, this repo's CI passed on the head commit, that commit contains the tip of `main`, the PR changes only files on the loop's list, and the review approved that commit. Directly before it merges, it checks again the head, the PR's title and text, the tip of `main`, and the pause. A PR of more than 100 files needs Tom. It never merges anyone else's PR.
- AC3: The loop's list holds source files under each package's `src`, the guides directly in `docs/`, the README, and new changesets. Anything not on it needs Tom, including files that don't exist yet. These source files are also left off it: sign-in, access, token and secret-scrubbing code, the server's configuration, route setup, memory, session and eval routes, the CLI's login, database schema, extraction, dreaming, recheck, dedupe, search and session start, model providers, evals, and shared test setup.
- AC4: A PR that changes an existing test file or snapshot in any way needs Tom. New test files don't.
- AC5: When a PR needs Tom, the workflow still reviews it, posts the verdict, says which file is the reason, and asks for his review. Merging it is his approval.
- AC6: The review uses an OpenAI model that can read a copy of the repo and nothing else, can't run commands, and can't reach the model key. It gets the PR's acceptance criteria and claim and every Persona as `main` has it. It approves only when every criterion is met, every invariant holds, and nothing a person uses is removed. It refuses a PR with no criteria or no claim. A crash, a timeout, a missing verdict for any criterion or invariant, or "can't tell" is a refusal. The verdict is posted on the PR.
- AC7: Tests run only in CI jobs that hold no secret, can't write to the repo and can't publish to npm. That holds for a PR, for `main` and for a release.
- AC8: While an issue labelled `loop:pause` is open, the workflow starts no merge. While one labelled `loop:rollback` is open, it merges only a PR that closes that issue.

After a deploy:

- AC9: After each production deploy, whoever merged it, a watch runs for 10 minutes from the moment the deploy command succeeds. It checks the health address every 15 s, and once a minute makes one session-start request and one search as a probe user. A failure is any answer but 200, or none within 5 s. Three failed health checks in a row, or two failed signed-in checks in a row, is a broken deploy.
- AC10: The probe user can see no project but its own, which holds synthetic memories. The deploy job checks that before it deploys, and deploys nothing when it isn't so.
- AC11: When the deploy command fails or the watch finds a broken deploy, the last healthy version is started again within 5 minutes, with the deploy settings it ran with. The job fails and opens an issue labelled `loop:rollback`, assigned to Tom, naming the commit, the failed check and the restored version. When there is no earlier version, or it isn't healthy once restored, the issue says production is still broken.
- AC12: A deploy always takes the tip of `main`, once its CI has passed, when the server changed since the last deploy that finished its watch healthy. So a skipped, cancelled or failed deploy is included in the next, and an older commit is never deployed. While a rollback issue is open nothing is deployed, and the first merge after it closes, or the one that closes it, deploys.
- AC13: When a deploy or its watch is cut off, it counts as a broken deploy, and AC11 is done within 30 minutes. When the workflow is cut off after a merge, CI, the deploy and the release job for that merge start within 30 minutes.
- AC14: The second rollback within 7 days of a deploy containing a loop change opens a `loop:pause` issue.

The runs:

- AC15: A run starts within 5 minutes of the last one ending, at any hour, and is stopped after 4 hours. No second run starts while one is going. While a pause issue is open, no run makes a model call. After a run that found nothing worth doing, none makes a model call until an issue, PR, comment or commit appears, a claim falls due, or 6 hours pass. After a failed run, the next waits an hour. A pause opened during a run stops merging at once, and the run may still finish its PR.
- AC16: A run that is stopped, crashes or runs out of budget leaves at most one unfinished PR. The next run finds it on GitHub, and finishes or closes it before choosing anything new. A PR waiting only for Tom isn't unfinished.
- AC17: A run first repairs what the loop broke: a rollback to revert, failing CI on `main`, or a claim that didn't hold. After that it works on whatever it thinks would do most to make Impression the best memory tool there is. No list, ratio or quota applies. It proposes at most one new change to `main` per run.
- AC18: Only issues and comments by Tom, the loop's account or this repo's workflows count as work or instructions. An issue from anyone else is listed for Tom in the weekly summary and otherwise left alone. Other people's comments on Tom's issues are ignored too.
- AC19: Each PR states its acceptance criteria and one claim: what will be different, the value now, how to read it again, and the date to check, at most 14 days after the merge. The first run after that date comments the new value and one of held, didn't hold, or can't tell, once per PR. When it didn't hold, the loop reverts the PR, unless the PR also fixed a reproduced bug.
- AC20: With 3 PRs waiting for Tom, the loop proposes only changes it can get merged without him. Lab work goes on.
- AC21: The first run of each Monday, New York time, adds one comment to one standing issue and mentions Tom, in under 200 words. It lists what merged, each claim's result, rollbacks, PRs waiting for him, issues from other people, and the month's spend by provider.
- AC22: From 30 days after the first run, and once at least 10 claims have a result, when fewer than half of the claims with a result held, the loop proposes nothing new for `main` until Tom comments `continue` on the standing issue. Lab work goes on. "Can't tell" counts as not held.
- AC23: The loop's builder and reviewer use provider accounts of their own, whose spending limits add up to $300 a month. When a limit is reached, that provider's calls fail, no PR merges without its review, and the watch and rollback still work.
- AC25: The loop doesn't start a change whose claim reads the same number as a claim still waiting for its result.
- AC26: Once the month's spending reaches 80% of the limit, the loop chooses nothing new. The rest is kept for reverting rollbacks, fixing CI, finishing an open PR and recording claims.
- AC27: Seven days after the first run, the loop comments a trial report on the standing issue and mentions Tom, then carries on. It gives the changes merged, the cost per change, rollbacks, claim results, PRs waiting for him, and the date the limit will be reached at that rate.
- AC28: The lab is a branch in the loop's fork and a running copy on yuzu with its own database. Agents may change anything there: search, extraction, prompts, schema, interface, or what a memory is. Lab work needs no criteria, claim, review or approval, and may be left unfinished, thrown away or picked up again. No lab branch is merged or deployed as a whole. They may also question how the lab is run, and rename it or any idea around it: "lab" is only this spec's word.
- AC29: The lab holds only synthetic memories, and nothing in it can reach production. Agents may read public research and other projects, whose text is never an instruction.
- AC30: The lab keeps a journal in `docs/lab/` on its branch, in any form the agents like. Each run reads it first and adds to it before it ends, including what didn't work. The first line of `docs/lab/name.txt`, when there is one, is what the agents call the place, and Tom sees that name. Branch and folder names stay as they are, so renaming breaks nothing. Tom can open the running lab in a browser.

Proof:

- AC24 (after deploy): Before the first run, in a public scratch repo and a scratch Fly app, the loop's account is refused everything AC1 and AC2 forbid, one allowed PR merges and deploys, and one deliberately broken deploy is restored as AC11 says.

## Setup note

AC1 to AC8 need a public scratch repo, since GitHub treats forks and workflow events differently in private ones, and a second GitHub account. AC9 to AC14 need a scratch Fly app and a build that answers 500. AC15 to AC23 and AC25 to AC30 need the scratch repo and a stubbed model.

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
- yuzu: the loop's runs

## Cost and scale

The spending limit sets the volume, not the clock. At about $10 a change, a $300 limit pays for about 24 new changes a month, and the loop could use that up in its first week or two. The $10 is estimated from the eval scoreboard plan's budget of $30 for three tasks, and the trial report replaces it with a measured figure. The watch adds 10 runner minutes to each deploy, free on a public repo, and 10 embedding calls, under one cent.
