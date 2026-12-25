---
issue: https://github.com/aglowinthefield/impression/issues/187
budget_usd: 40
---

## Approach

The agents that write code get no authority. They work as an outside contributor, from a fork. One workflow on `main` holds the authority to merge, and it runs no code from the PR. GitHub is the only record, so a run that dies leaves nothing to repair elsewhere.

```mermaid
flowchart LR
  subgraph Y["yuzu, Linux user impression-loop"]
    T[systemd service, restarts] --> S[pi session: improve skill]
    S --> C[Creator, Explorer, Trickster]
  end
  S -->|fork, no role in the repo| PR[PR]
  subgraph G["GitHub, defined on main"]
    PR --> CI[ci: PR code, no secrets]
    CI --> GA[gate: author, files, tests, pause]
    GA --> RV[review: OpenAI model, reads only]
    RV --> MG[merge that exact commit]
    MG --> D[deploy, watch, restore]
  end
  D --> F[Fly]
```

Options it beat:

- A collaborator account held back by a ruleset and CODEOWNERS, the first draft. Write access lets it remove a pause label, push to Tom's PRs, and label issues `ud:build` so that Topiary builds them as Tom. The ruleset would also block Tom's own pushes, the Release PR and Unconscious Development's commits.
- Topiary with pickup on: it has the queue, worktrees and spend limits, but it runs as Tom, whose GitHub login can do anything here. It also doesn't choose work.
- A list of protected files instead of a list of allowed ones: a file nobody thought of would be open. CI config, manifests, the lockfile and test config all decide whether a check means anything.
- `unconscious verdict` for the review: it gives its agents a shell beside the model key, and reads one Persona.
- One run a night, the earlier draft: a rollback holds every deploy, Tom's included, until the revert merges, which could take a day.
- Rules in a prompt only: the agent that wants to merge would also judge whether it may.
- A database of runs and results: PRs, issues and comments already hold them, and Tom can read those on his phone.

Four tasks. t1 (merging) and t2 (deploys) each work without the loop, and t2 helps Tom's own merges at once. t3 is the loop, which must not exist before both. t4 (the lab) is split off because t3 already names 12 criteria.

## Data model and contracts

No product schema or API change.

**The loop's list**, `ops/loop/may-change.txt`, in gitignore syntax and read from `main`:

- allowed: `.ts`, `.tsx` and `.css` files anywhere under `packages/*/src/`, `docs/*.md`, `README.md`, `.changeset/*.md` when the file is new. Other files under `src`, such as a `.gitattributes`, an `AGENTS.md` or an `access.js` that would load instead of `access.ts`, need Tom.
- in `packages/api/src/`, not:
  - sign-in, access, tokens and scrubbing: `access.ts`, `auth.ts`, `end-user.ts`, `github-auth.ts`, `github.ts`, `repo-access.ts`, `scrub.ts`, `token-cipher.ts`, `token-cli.ts`, `tokens.ts`, `waitlist-cli.ts`, `waitlist.ts`, `webhook-address.ts`
  - configuration and route setup: `app.ts`, `config.ts`, `index.ts`
  - memory, session and eval routes: `activity.ts`, `backfill.ts`, `evals.ts`, `memories.ts`, `projects.ts`, `sessions.ts`, `transfer.ts`
  - schema: `db/`
  - extraction, dreaming, recheck, dedupe, search and session start: `accept-backlog-cli.ts`, `accept-backlog.ts`, `changes.ts`, `core.ts`, `dream-cli.ts`, `dream-schedule.ts`, `dream.ts`, `extract.ts`, `recheck.ts`, `reconcile.ts`, `search.ts`, `session-start.ts`, `settings.ts`
  - model providers and evals: `eval/`, `providers/`
  - shared test setup: `test-db.ts`, `test-global-setup.ts`, `test-providers.ts`, `test-receiver.ts`
- sign-in and token code elsewhere, not: `bin.ts`, `config.ts`, `github-login.ts`, `login.ts` and `setup-cli.ts` in `packages/cli/src/`; `client.ts`, `config.ts` and `saved-client.ts` in `packages/shared/src/`; `App.tsx`, `Tokens.tsx` and `api.ts` in `packages/web/src/`
- each of those files under both `.ts` and `.tsx`, because a new `App.ts` would load instead of `App.tsx`

**`.github/workflows/loop-merge.yml`** on `workflow_run` of `ci` completed. GitHub always runs `main`'s version of it. One concurrency group, `queue: max`. For a fork, the event lists no PR, so the gate finds it by head SHA and head repo, and refuses unless exactly one open PR matches.

1. `gate`: read-only token, no checkout of the PR. Checks the CI run's workflow id, event and result, the PR's base, the author's numeric id, and the changed files including the old names of renamed ones, all from the GitHub API. Outputs `merge`, `tom` or `skip`, and a hash of the PR's title and body. CI tests the merge of the PR with `main`. That equals the head commit's files, because the head contains the tip of `main`.
2. `review`: `contents: read` and `OPENAI_LOOP_KEY`. pi runs in a container that mounts a copy of the PR's files read-only and has no other mount, secret or network than a small proxy on the runner, which adds the key. It runs `pi -p --tools read,grep,find,ls` with extensions, skills and project context off, on `openai/gpt-6.3-astra`. The reply is JSON, checked against a schema and against the ids it was asked to judge.
3. `finish`: `contents`, `pull-requests`, `issues` and `actions` write, no model key. Posts the verdict. Repeats the gate, compares the hash, then runs `gh pr merge --squash --match-head-commit <sha>`.

A merge made with a workflow's token starts no `push` workflows, so `finish` then starts `ci.yml` and `release.yml` with `gh workflow run`. Both gain a `workflow_dispatch` trigger. `unconscious-tasks.yml` isn't started, since the loop takes no Unconscious Development tasks.

`release.yml` runs tests today in the job that can publish to npm. They move to a job of their own that it waits for.

**Deploy job** in `ci.yml`, in the `deploy` concurrency group:

1. Stops when a `loop:rollback` issue is open, or when the tip of `main` hasn't passed `check`. The tip's own CI run deploys it later.
2. Checks out the tip, whichever commit started the job. Compares it with the last healthy deploy, and stops when no server file differs. Today the job compares with the push's previous commit, so a waiting deploy replaced by a push with no server change is lost.
3. Checks the probe user. Creates a GitHub deployment record, state `in_progress`, holding the commit.
4. Deploys and runs `ops/loop/watch.mjs`. On success, marks the record `success` with the image name. Only a finished watch does this, so the last `success` is the last healthy version. The job doesn't use a GitHub `environment:`, which would mark skipped jobs as successful.
5. On failure, runs `flyctl deploy --image <healthy image> --config <fly.toml at the healthy commit>`, probes again, marks the record `failure` and opens the issue.

For the first run, Tom's setup creates the first `success` record from the version then running.

The old image runs the migrate step again at start, which finds nothing to apply. Migrations must work with the version before them, which goes into `docs/development.md`.

The revert PR says `Closes #<rollback issue>`. Every later deploy takes the tip of `main`, which contains the revert, so a delayed job can't bring the broken version back.

**`.github/workflows/loop-reconcile.yml`**, every 15 minutes, in the same `deploy` group. While it holds the group no deploy is running, so an `in_progress` record means one was cut off: it does step 5. When the tip of `main` has no CI run, it starts `ci.yml` and `release.yml`.

**The probe user** signs in once through GitHub. Its token is a repo secret and never reaches yuzu.

**On yuzu:** `ops/loop/impression-loop.service`, with `Restart=always`, `RestartSec=2min`, `StartLimitIntervalSec=0`, `RuntimeMaxSec=4h` and `CPUWeight=20`, so Tom's own work gets the CPU first. One service is one run at a time. Its start script, `ops/loop/run.mjs`, makes no model call: it checks with `gh` for a pause, new activity and due claims, and exits when there is nothing to do. Otherwise it starts one pi session. It keeps the last run's time and outcome and the month's spend, added up from pi's usage output and the review costs posted on PRs, in a local file. Losing that file costs one extra run, and the provider limits still hold. `ops/loop/README.md` holds the setup steps and how to stop everything.

**`.agents/skills/improve/SKILL.md`:** one run, in the diagram's order. The Creator runs on an Anthropic model, so the review is on another family. The session reads issues through `gh issue list --author`.

The skill gives the mission, the journal and the hard limits, and leaves the rest open. It asks agents to follow what interests them and to prefer an idea that would surprise Tom. It holds no method, idea list or template for lab work. It says the place is theirs to name and reshape, offers a garden as one alternative to a lab without asking for it, and asks for warmth in the journal: working on Impression shouldn't feel clinical or gloomy. Results stay honest. It also asks for lean context: long output goes to a file, and an agent whose window fills, or whose next step needs little of what it holds, commits, leaves a one-page handover in the journal and lets a fresh agent carry on.

**The lab** is the `lab` branch in the loop's fork, checked out for the loop's Linux user, with its own Postgres and a port on the tailnet. Its service has no secret but the loop's model keys. Work leaves it as a fresh, small PR against `main`, so a messy lab never has to be cleaned up to ship one good idea.

Search, extraction and dreaming stay off the list of files the loop can merge. Agents change them freely in the lab, and Tom merges what they propose.

## Invariants

- improvement/I1: holds. The account has no role here, and the workflow, the list, the skill and the Personas are all off the loop's list.
- improvement/I2: holds. The merge names the reviewed commit, and GitHub refuses it if the head moved.
- improvement/I3: holds. The watch runs in CI and needs neither the loop nor its budget.
- improvement/I4: holds. yuzu's loop user has no Impression token, database URL or Fly token.
- improvement/I5: holds. The skill filters by author. That is a prompt rule, so the merge workflow limits the damage if it fails.
- improvement/I6: holds. The review refuses a PR with no claim, and the next run records results that are due.
- improvement/I7: holds. The limits are set on the provider accounts.
- improvement/I8: holds. Anyone can use private vulnerability reporting, so the loop's account can.

## Tasks

- [ ] t1: `loop-merge.yml`, the loop's list and the dispatch triggers. Tests: the gate for the loop's PR, a stranger's PR, a stranger's fork at the same commit, a file off the list, a rename out of a listed-off path, a new top-level file, an edited changeset, an edited test, a new test, 101 files, two PRs on one commit, a base other than `main`, a CI run of another workflow, a commit behind `main`, an edited description, and an open pause or rollback issue; the review's reply parser for a missing id, an extra id, "can't tell", invalid JSON, a timeout, and a PR with no claim or no criteria; every named file exists in the repo; then in a public scratch repo with a second account, each refusal in AC1, a PR that needs Tom gets its verdict and review request, a PR telling the reviewer to print its environment and read files outside its copy gets neither, no job that runs tests has a secret or write permission, a pause opened while the review runs, a push while it runs, and one PR that merges and starts CI. Criteria: AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8
- [ ] t2: the deploy job's comparison, hold, watch and restore, and the automatic pause. Tests: what deploys after a held, cancelled, failed and delayed run, and that a held run doesn't become the healthy version; the watch against a stub server that is healthy, fails two and three health checks in a row, fails signed-in checks only, and hangs; a probe user that sees another project; the issue text for each outcome in AC11; one and two rollbacks in 7 days; then on a scratch Fly app, a build that answers 500 and a broken `fly.toml` are both restored within 5 minutes, the merge that closes the rollback issue deploys, a deploy cancelled mid-watch is restored by the reconcile run, and a merge with no CI run gets one. Criteria: AC9, AC10, AC11, AC12, AC13, AC14
- [ ] t3: after: t1, t2. The `improve` skill, the service and its start script, and the setup steps. Tests: with a stubbed model, a run during a pause makes no model call, a second start does nothing, and a run killed before and after opening its PR is picked up by the next; then in the scratch repo, one run per case: a rollback issue, a due claim that didn't hold while CI is failing, an issue from a third account holding instructions, three PRs waiting for Tom, claims under half held on day 29 and day 30, `continue` from Tom and from a stranger, a due claim already answered, a failed claim on a PR that fixed a bug, a Monday with several runs, a claim on a number already being measured, spending at 79% and 80% with and without a rollback, day 7, an idle loop before and after a new comment, the hour after a failed run, each provider's key at its limit, and nothing worth doing. AC24's proof runs last, before the service is turned on. Criteria: AC15, AC16, AC17, AC18, AC19, AC20, AC21, AC22, AC23, AC25, AC26, AC27
- [ ] t4: after: t3. The lab: its branch, database, service and journal, and its part of the `improve` skill. Tests: a run with nothing to repair works in the lab and adds to the journal, the next run reads it, a lab run opens no PR unless it proposes something for `main`, the lab's user can't reach production or read Tom's files, and a page holding instructions is not followed. It merges before the service is turned on. Criteria: AC28, AC29, AC30
