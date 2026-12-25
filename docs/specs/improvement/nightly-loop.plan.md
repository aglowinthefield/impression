---
issue: https://github.com/aglowinthefield/impression/issues/187
budget_usd: 40
---

## Approach

The agents that write code get no authority. They work as an outside contributor, from a fork. One workflow on `main` holds the authority to merge, and it runs no code from the PR. GitHub is the only record, so a run that dies leaves nothing to repair elsewhere.

```mermaid
flowchart LR
  subgraph Y["yuzu, Linux user impression-loop"]
    T[systemd timer] --> S[pi session: improve skill]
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
- Rules in a prompt only: the agent that wants to merge would also judge whether it may.
- A database of runs and results: PRs, issues and comments already hold them, and Tom can read those on his phone.

Three tasks. t1 (merging) and t2 (deploys) each work without the loop, and t2 helps Tom's own merges at once. t3 is the loop, which must not exist before both.

## Data model and contracts

No product schema or API change.

**The loop's list**, `ops/loop/may-change.txt`, in gitignore syntax and read from `main`:

- allowed: `packages/*/src/**`, `docs/**`, `README.md`, `.changeset/*.md` when the file is new
- not `docs/personas/**`
- in `packages/api/src/`, not `db/`, `providers/`, `eval/`, `app.ts`, `access.ts`, `auth.ts`, `github-auth.ts`, `github.ts`, `repo-access.ts`, `tokens.ts`, `token-cli.ts`, `token-cipher.ts`, `end-user.ts`, `waitlist.ts`, `waitlist-cli.ts`, `scrub.ts`, `webhook-address.ts`, `extract.ts`, `dream.ts`, `recheck.ts`, `reconcile.ts`, `search.ts`, `session-start.ts`, `core.ts`, `test-db.ts`, `test-global-setup.ts`, `test-providers.ts`, `test-receiver.ts`

`memories.ts` and `sessions.ts` stay allowed. They call the scrubber and the access checks, so the review judges memories/I1 and I2 on them, and AC4 keeps their existing tests in force.

**`.github/workflows/loop-merge.yml`** on `workflow_run` of `ci` completed. GitHub always runs `main`'s version of it. One concurrency group, `queue: max`. For a fork, the event lists no PR, so the gate finds it by head SHA and head repo.

1. `gate`: read-only token, no checkout of the PR. Compares the author's numeric id, the CI result, the changed files including the old names of renamed ones, and removed lines in test files, all from the GitHub API. Outputs `merge`, `tom` or `skip`.
2. `review`: `contents: read` and `OPENAI_LOOP_KEY`. Fetches the PR's files as data, installs nothing from them, and runs `pi -p --tools read,grep,find,ls` with extensions, skills and project context off, on `openai/gpt-6.3-astra`. The reply is JSON, checked against a schema and against the ids it was asked to judge.
3. `finish`: `contents`, `pull-requests`, `issues` and `actions` write, no model key. Posts the verdict, with the key's value redacted. Repeats the gate, then runs `gh pr merge --squash --match-head-commit <sha>`.

A merge made with a workflow's token starts no `push` workflows, so `finish` then starts `ci.yml` and `release.yml` with `gh workflow run`. Both gain a `workflow_dispatch` trigger, and the deploy job accepts it on `main`.

**Deploy job** in `ci.yml`:

- It runs in the `production` environment, so GitHub records each deploy's commit and result. The last successful record is the last healthy deploy.
- It compares its commit with that one, not with the push's previous commit. Today, when a newer push replaces a waiting deploy and changes no server file, the replaced change is never deployed.
- It skips a commit that is an ancestor of the deployed one, and every commit while a `loop:rollback` issue is open.
- It saves the running image from `flyctl releases --image --json` and `fly.toml` from the last healthy commit. `ops/loop/watch.mjs` probes, and `flyctl deploy --image <previous> --config <previous fly.toml>` restores.
- The old image runs the migrate step again at start, which finds nothing to apply. Migrations must work with the version before them, which goes into `docs/development.md`.

The revert PR says `Closes #<rollback issue>`, so merging it lifts the hold before its deploy starts.

**The probe user** signs in once through GitHub. Its token is a repo secret and never reaches yuzu.

**On yuzu:** `ops/loop/impression-loop.{service,timer}`: `OnCalendar=*-*-* 04:00 America/New_York`, clear of the hour that daylight saving skips, `Type=oneshot`, `TimeoutStartSec=4h`. `oneshot` prevents a second run. The service checks for a pause with `gh` before it starts pi. `ops/loop/README.md` holds the setup steps and how to stop everything.

**`.agents/skills/improve/SKILL.md`:** one night, in the diagram's order. The Creator runs on an Anthropic model, so the review is on another family. The session reads issues through `gh issue list --author`.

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

- [ ] t1: `loop-merge.yml`, the loop's list and the dispatch triggers. Tests: the gate for the loop's PR, a stranger's PR, a stranger's fork at the same commit, a file off the list, a rename out of a listed-off path, a new top-level file, an edited changeset, a removed test line, an added test, a commit behind `main`, and an open pause or rollback issue; the review's reply parser for a missing id, an extra id, "can't tell", invalid JSON and a timeout; every named file exists in the repo; then in a public scratch repo with a second account, each refusal in AC1, a pause opened while the review runs, a push while it runs, and one PR that merges and starts CI. Criteria: AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8
- [ ] t2: the deploy job's comparison, hold, watch and restore, and the automatic pause. Tests: which commit range deploys after a skipped, cancelled, failed and older run; the watch against a stub server that is healthy, fails two and three health checks in a row, fails signed-in checks only, and hangs; a probe user that sees another project; the issue text for each outcome in AC11; one and two rollbacks in 7 days; then on a scratch Fly app, a build that answers 500 and a broken `fly.toml` are both restored within 5 minutes, and the merge that closes the rollback issue deploys. Criteria: AC9, AC10, AC11, AC12, AC13
- [ ] t3: after: t1, t2. The `improve` skill, the timer and service, and the setup steps. Tests: with a stubbed model, a run during a pause makes no model call, a second start does nothing, and a run killed before and after opening its PR is picked up by the next; then in the scratch repo, one run per case: a rollback issue, a due claim that didn't hold while CI is failing, an issue from a third account holding instructions, three PRs waiting for Tom, claims under half held on day 29 and day 30, a Monday, a key at its limit, and nothing worth doing. Criteria: AC14, AC15, AC16, AC17, AC18, AC19, AC20, AC21, AC22
