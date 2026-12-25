---
issue: https://github.com/aglowinthefield/impression/issues/187
budget_usd: 40
---

## Approach

Use what exists. GitHub enforces the merge rule, CI runs the review and the watch, Unconscious Development supplies the builder and reviewer roles, and a systemd timer starts one pi session a night. GitHub is the only record, so a run that dies leaves nothing to repair elsewhere.

```mermaid
flowchart LR
  subgraph Y["yuzu, Linux user impression-loop"]
    T[systemd timer] --> S[pi session: improve skill]
    S --> C[Creator, Explorer, Trickster]
  end
  S -->|loop account: write, not admin| PR[PR]
  subgraph G["GitHub, defined on main"]
    PR --> CI[check]
    PR --> RV[loop-review: OpenAI model]
    CI --> RS{ruleset + CODEOWNERS}
    RV --> RS
    RS --> M[main]
    M --> D[deploy, watch, restore]
  end
  D --> F[Fly]
```

Options it beat:

- Topiary with pickup on: it has the queue, worktrees and spend limits, but it runs as Tom, whose GitHub login is an admin and can bypass every rule here. It also doesn't choose work.
- A scheduled GitHub workflow: isolated, but the agent would share a repo with the deploy token, and a job stops at 6 hours with no local state to inspect.
- Rules in a prompt only: a prompt is a request. The agent that wants to merge would also be the one judging whether it may.
- A database of runs and results: PRs, issues and comments already hold them, and Tom can read those on his phone.
- A trial period with Tom approving everything: it tests the reviewer, which later runs still depend on, and not the rollback. The scratch proof (AC19) tests the parts that must work before the first night.

Three tasks. t1 (merge rule) and t2 (watch) each work without the loop, and t2 helps Tom's own merges at once. t3 is the loop, which must not exist before both.

## Data model and contracts

No product schema or API change.

**Protected paths**, `.github/CODEOWNERS`, each owned by `@aglowinthefield`:

- `/.github/`, `/.agents/`, `/.claude-plugin/`, `AGENTS.md`, `/docs/personas/`, `/ops/`
- `/packages/api/drizzle/`, `/packages/api/src/db/`
- in `/packages/api/src/`: `access.ts`, `auth.ts`, `github-auth.ts`, `repo-access.ts`, `tokens.ts`, `token-cli.ts`, `token-cipher.ts`, `end-user.ts`, `waitlist.ts`, `scrub.ts`, `webhook-address.ts`
- in the same folder, until the eval scoreboard covers them: `extract.ts`, `dream.ts`, `recheck.ts`, `reconcile.ts`, `search.ts`, `session-start.ts`, `providers/`, `eval/`
- `Dockerfile`, `.dockerignore`, `fly.toml`, `/packages/impression/`

A bug fix in one of these files still gets built. It waits for Tom.

**Ruleset**, kept as `.github/ruleset.json` and applied once with `gh api`: PR required with 0 approvals plus code owner review, stale approvals dismissed on push, required checks `check` and `loop-review` pinned to the GitHub Actions app, branch up to date, no force push or deletion, bypass for the admin role. Pinning matters because the loop's token could otherwise post its own `loop-review` status.

The ruleset stops `unconscious-tasks.yml` from pushing "spec built" commits to `main`. It opens PRs instead, and those run checks only with the `UD_PR_TOKEN` secret, a fine-grained token of Tom's.

**`loop-review.yml`** on `pull_request_target` (opened, synchronize, reopened, edited), concurrency per PR with cancel in progress:

1. `gate`, no PR code: passes when neither the PR author nor `github.actor` is the loop. Otherwise it checks the pause and rollback issues and the `## Acceptance criteria` and `## Claim` headings.
2. `review`, `contents: read` and the OpenAI key only: checks out the PR's head without persisted credentials, builds a contract Task from those sections, and runs `unconscious verdict` against `origin/main` with pi's default model set to `openai/gpt-6.3-astra`.
3. `status`, `statuses: write`, no PR code: posts `loop-review` on the SHA the event named. Runs with `always()`, and posts a failure for anything but an approve.

**Labels:** `loop:pause`, `loop:rollback`, `loop:log` (the standing issue). A pause counts as closed only when the issue's last `closed` event is by Tom.

**Deploy job** in `ci.yml`: `concurrency: { group: deploy, queue: max }`. Today a newer push replaces a waiting deploy, and when that push changes no server file, the replaced change is never deployed. Before deploying, the job reads the running image from `flyctl releases --image --json`. `ops/loop/watch.mjs` does the probes, then `flyctl deploy --image <previous>` restores. The signed-in probes use `IMPRESSION_PROBE_TOKEN`, the loop user's own token. A token from `token:create` would be an admin token, which reads every memory.

A queued deploy checks out its own commit, so after a rollback a later push deploys `main` with the broken change still in it. The loop's first job on a rollback is the revert, and Tom gets the issue at once.

**On yuzu:** `ops/loop/impression-loop.{service,timer}`: `OnCalendar=*-*-* 02:00 America/New_York`, `Type=oneshot`, `TimeoutStartSec=4h`. `oneshot` is what prevents a second run. The service first runs a shell check for an open pause, then `pi -p` with the skill. `ops/loop/README.md` holds Tom's setup steps and how to stop everything: open a `loop:pause` issue, or remove the account from the repo to cut its access at once.

**`.agents/skills/improve/SKILL.md`:** one night, in the order of the diagram. It sends the Creator on an Anthropic model, so the review is on another family, and lists issues with `gh issue list --author` for Tom and the loop only.

## Invariants

- improvement/I1: holds. Every file named above is a protected path, and the loop's token has no `workflow` scope.
- improvement/I2: holds. Both checks attach to a commit, so a new push needs new ones.
- improvement/I3: holds. The watch runs in CI and needs neither the loop nor its budget.
- improvement/I4: holds. The loop's Impression user is an ordinary one that sees only its own memories, and the Linux user has no production database URL or Fly token.
- improvement/I5: holds. The skill filters by author. This is a prompt rule, so the merge rule is what limits the damage if it fails.
- improvement/I6: holds. The gate refuses a PR with no claim.
- improvement/I7: holds. The caps are set on the provider accounts.
- improvement/I8: holds. The skill sends these to a private advisory, and stops work on that finding until Tom answers.

## Tasks

- [ ] t1: the merge rule: CODEOWNERS, the ruleset file and `loop-review.yml` with its gate. Tests: the gate for a loop PR, a loop push to Tom's PR, Tom's own PR, missing criteria, a missing claim, an open pause, a pause closed by the loop and by Tom, and a rollback issue named and not named; the status step for approve, request changes, needs human, a crash and a timeout; every CODEOWNERS path exists in the repo; then in a scratch repo with the ruleset, each refusal in AC1 and AC2 tried with the second account, including a self-posted `loop-review` status. Criteria: AC1, AC2, AC3, AC4, AC5
- [ ] t2: the watch, the restore and the deploy queue. Tests: the watch against a stub server that is healthy, fails two and three health checks in a row, fails signed-in checks only, and hangs; the issue text for a restored version, no earlier version, and a failed restore; then on a scratch Fly app, a build that answers 500 is restored within 5 minutes, and three quick pushes, the last touching no server file, all end up deployed. Criteria: AC6, AC7, AC8
- [ ] t3: after: t1, t2. The `improve` skill, the timer and service, and the setup steps. Tests: in the scratch repo with a stubbed model, a run during a pause makes no model call, a second start does nothing, a run killed after opening its PR and one killed after merging are both picked up by the next; then one real run there per case: a rollback issue, a due claim that didn't hold, an issue from a third account holding instructions, three PRs already waiting for Tom, a second rollback in 7 days, a Monday, an exhausted key, and nothing worth doing. Criteria: AC9, AC10, AC11, AC12, AC13, AC14, AC15, AC16, AC17, AC18
