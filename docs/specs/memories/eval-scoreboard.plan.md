---
issue: https://github.com/aglowinthefield/impression/issues/184
budget_usd: 30
---

## Approach

Main's eval runs go to a new `eval_runs` table in the production database, written through the API with an admin token. Grafana already reads that database, so the dashboard needs no new data source. The eval scripts stay where they are and gain `--record`, `--compare`, `--json` and `--report-only` through one shared module.

Untrusted PR code runs evals with model keys only and hands results to trusted jobs as artifacts. Only workflows that GitHub runs from main's definition hold the admin token or can write to the PR.

```mermaid
flowchart LR
  subgraph PRJ["evals.yml on pull_request: PR's code, model keys only"]
    EH[evals on head --json] --> AR[(artifact)]
    EB[evals on base --json] --> AR
  end
  subgraph TR["evals-trusted.yml on workflow_run: main's code"]
    AR --> V[validate JSON, render]
    V -->|head unchanged?| PR[edit bot's marked comment]
    CI[ci.yml finished on main] --> PF[preflight GET]
    PF --> E2[evals --record, env evals-main]
  end
  E2 -->|POST /api/evals/runs| API[Impression API on Fly]
  API --> DB[(Neon: eval_runs)]
  G[Grafana Cloud, grafana_ro] --> DB
```

Options it beat:
- A JSONL file that CI commits to the repo: pushes would race on one file, and Grafana couldn't chart it without another data source. The Self picked the production table on 2026-12-11.
- PR jobs fetching main's stored baseline: they would need an Impression token, and an admin token reads every memory (`access.ts:79`). Running the base in the same run needs none, and compares two runs made minutes apart.
- One PR job that runs the evals and comments: a PR can edit its own workflow, so a job running PR code with `pull-requests: write` could write any comment as the bot.
- An eval-scoped token kind: the main job runs reviewed code from main, and the `evals-main` environment keeps the token from every other branch, so a new scope would add a concept without narrowing anything.
- A job inside `ci.yml` after deploy: `ci.yml` has no manual trigger, and a dispatch would skip deploy and every job that needs it.
- A score gate that fails the PR: one model run is a noisy sample, and a gate on noise is a ratchet.

Three tasks. t1 is the server, recording and the dashboard, and must be deployed before t2's main job can store anything. t2 is the CI, split off because t1 holds 9 criteria and the CI needs the deployed routes. t3, the dreaming eval, needs its own fixture and scoring and ships on its own after t2.

## Data model and contracts

Table `eval_runs`, one migration:

| Column | Type | Note |
| --- | --- | --- |
| `id` | uuid primary key | chosen by the client (AC6) |
| `eval` | text | `extraction`, `retrieval` or `dreaming` |
| `commit_sha` | text | |
| `branch` | text | |
| `dirty` | boolean | uncommitted changes when it ran |
| `models` | jsonb | `{ llm, dreamLlm, embeddings }`, the ones used |
| `prompts` | jsonb | `{ name: sha256 }`, see below |
| `settings` | jsonb | effective floor, `STRICT_EXTRA`, `TEXT_FLOOR_SHARE`, `CANDIDATE_MIN_SIMILARITY`, `SAME_CONCEPT`, `SAME_NAME` |
| `scores` | jsonb | `{ metric: number \| null }` (AC2, AC13) |
| `cases` | jsonb | `[{ name, ...numbers, booleans or nulls }]` (AC3) |
| `input_tokens`, `output_tokens` | integer | summed over the run |
| `cost_micros` | integer null | null when any call had no known price (`usage.ts:58`) |
| `started_at`, `finished_at` | timestamptz | from the client |
| `created_at` | timestamptz | server time; orders baselines and charts |

Index on `(eval, branch, created_at)`. `TEXT_FLOOR_SHARE` in `search.ts:53` gets exported. The migration ends with a `DO` block that grants `SELECT ON eval_runs` to `grafana_ro` only when that role exists (AC14).

Prompt fingerprints hash the full prompt each eval would send for a fixed probe input: for extraction, `SYSTEM` and the user prompt around an empty transcript; for dreaming, `SYSTEM` and `buildDreamPrompt` on one fixed memory with no concepts. A change to the instructions or the template changes the hash, and case text never enters it.

Routes in `packages/api/src/evals.ts`, beside the existing eval routes. Both answer 403 when the authenticated token has a `userId` (AC7); missing and revoked tokens are refused by `requireAuth` first, as today:
- `POST /api/evals/runs`: a strict zod schema. Unknown keys are refused, case names are at most 200 characters with no line break, and every other case field is a number, boolean or null. `ON CONFLICT (id) DO NOTHING`, answering `{ id }` with 200 either way (AC3, AC6).
- `GET /api/evals/runs?eval=&branch=main&clean=true&limit=1`: `{ items }`, newest first by `created_at`.

`packages/api/src/eval/record.ts`, used by `cli.ts`, `extraction-cli.ts` and t3's dreaming CLI:
- reads `IMPRESSION_URL` and `IMPRESSION_EVAL_TOKEN`; commit, branch and dirty from `git`.
- passes a usage callback to `createProviders` to sum tokens and cost.
- `--record` posts after the run finishes, with a 10 s timeout, and prints per AC5 without changing the exit code.
- `--compare` fetches the baseline and prints the table (AC8).
- `--json <file>` writes the run as it would be posted.
- `--report-only` makes a finished run exit 0 even with failing cases, so only an unfinished run exits non-zero (AC11). Without it, exit codes stay as today.

The extraction eval parses replies strictly: a reply with no JSON object or no `memories` array is unfinished (AC4), while `{"memories": []}` is a valid empty extraction. The retrieval eval scores at `providers.embeddings.minSimilarity ?? DEFAULT_MIN_SIMILARITY` and that plus `STRICT_EXTRA`, adding them to its sweep when they aren't on the grid. It keeps each expected memory's rank per query and prompt, counts what comes back for cases that expect nothing, and aborts when a fixture memory has no embedding after it is stored or a search answers `degraded` (AC4).

CI, t2. The `paths` filter in both trigger points is `packages/api/src/extract.ts`, `dream.ts`, `search.ts`, `reconcile.ts`, `providers/**`, `eval/**`:
- `.github/workflows/evals.yml` on `pull_request` with that filter, `if:` the head repo is this repo, `concurrency: { group: evals-pr-${{ github.event.number }}, cancel-in-progress: true }`, `permissions: { contents: read }`, the Postgres service from `ci.yml`, and `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` only. It runs each eval with `--json --report-only` on the head and in a worktree of the merge base, and uploads the JSON files and the head SHA as an artifact.
- `.github/workflows/evals-trusted.yml`, which GitHub always runs from main's definition:
  - On `workflow_run` of `evals` completed: downloads the artifact, validates each file against the same zod schema the route uses, renders the comparison, reads the PR's current head with `gh api`, and only if it matches writes the comment. The comment is found by the `<!-- impression-evals -->` marker among comments by `github-actions[bot]`, paginated, and edited in place. `permissions: { pull-requests: write, actions: read }`.
  - On `workflow_run` of `ci` completed with `conclusion == 'success'` on main, when `git diff --name-only <head_sha>^ <head_sha>` touches the filter (merges here are squashed), and on `workflow_dispatch` on main: a job in the `evals-main` environment, which holds `IMPRESSION_EVAL_TOKEN` and allows only the `main` branch, with the Postgres service. It checks the token with `GET /api/evals/runs?limit=1`, requiring 200 and a JSON body with `items`, then runs each eval with `--record --report-only`.

`ops/grafana/evals.json`: a dashboard with a variable over `SELECT DISTINCT eval FROM eval_runs` and a repeated time series panel per value, `branch = 'main' AND NOT dirty`, one series per score key, commit in the tooltip. `push.sh` pushes it beside `dreams.json`.

The dreaming eval, t3: `eval/dream-fixture.ts` (52 synthetic memories, each tagged with its planted topic or none) and `eval/dream-cli.ts`. It inserts them into a `createTestDb` scratch database, calls `dream()` twice, reads `concepts` left-joined to `concept_memories` after each, and scores per AC13 with the target formula `buildDreamPrompt` uses (7 for 52 memories).

## Invariants

- memories/I1: holds. Stored runs hold case names and numbers only; the server refuses any other kind of field (AC3).
- memories/I2: holds. Eval runs contain no person's memories, and only admin tokens read or write them.
- memories/I3: holds. No memory row is touched; the dreaming eval runs in a scratch database.
- memories/I4: holds. No memory is edited.
- memories/I5: holds. The PR comment informs; nothing waits on it.
- memories/I6: holds. The dreaming eval groups scratch memories only and changes none of them.
- memories/I7: holds. No session's memories are stored.
- memories/I8: exception: eval CLIs make model calls outside the server against scratch databases, as the existing evals do. A recorded run stores its summed tokens and cost under the eval's name; calls in an unfinished or unrecorded run, and all PR job calls, are recorded nowhere. [NEEDS CLARIFICATION: approve I8 exception?]
  > **Open:** do you approve this exception to memories/I8, or should every eval model call also land in `usage_events`?
- memories/I9: holds. No dashboard search is involved.

## Tasks

- [ ] t1: `eval_runs` and its grant, the two admin-only routes, `record.ts` and its four flags, the strict extraction parse, the retrieval eval's floor, rank and abort changes, and the Grafana dashboard. Tests: route tests for 403 on a GitHub user's token on both routes, 401 with no token, 400 on an unknown field, a text case field and a long or multi-line case name, idempotent POST, and latest clean run on main for GET; record tests against a refusing, a stopped and a hanging server asserting each message and an unchanged exit code; a test that a run without the flag makes no request; a test that token and cost sums match the usage callback, with null cost for an unpriced model; exit-code tests for a finished run with failing cases, with and without `--report-only`, and for a crash; extraction parse tests for an unparseable reply and a valid empty one; retrieval tests with the fake provider for a floor off the grid, a prompt with two expected memories, a missing embedding and a degraded search; prompt-fingerprint tests showing a template change alters the hash and case text doesn't; compare rendering tests for a found, an empty and a failed lookup; a migration test with and without `grafana_ro`, checking the role gets only `SELECT` on `eval_runs`. Criteria: AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8, AC14
- [ ] t2: after: t1. `evals.yml`, `evals-trusted.yml` and the `evals-main` environment. Tests: the comparison renderer for a base with and without each eval; the artifact validation refusing a malformed file; the head check and the bot-and-marker comment lookup against a stubbed `gh`; the preflight against a 200 listing, a 403, and an HTML page; then one real PR that changes the extraction prompt, pushed twice in a row, showing one comment for the second commit, a PR with a missing model key showing a failed job, and a hand-started main run that stores. Criteria: AC9, AC10, AC11, AC12
- [ ] t3: after: t2. The dreaming eval and its fixture, recorded, compared and added to both workflows. Tests: scoring on fake dream replies with known groups, including no concepts, an area with no direct members, a concept of unfitting memories only, and a second run that splits a concept; a fake provider asserting exactly two dream calls and that the second prompt lists the first run's concepts; record and compare through the same tests as t1's, using the dreaming payload; then the t2 real PR repeated, showing all three evals in one comment. Criteria: AC13
