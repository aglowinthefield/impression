---
domain: memories
status: draft
issues:
  - https://github.com/aglowinthefield/impression/issues/184
surfaces:
  - api
  - ci
  - grafana
---

## Goal

The extraction and retrieval evals run by hand and print to a terminal, and dreaming has no eval, so nothing compares a run with the last one. A prompt, model or threshold change can make memories worse, and only a manual rerun would show it. Main's eval scores are now stored on the server and charted in Grafana, and every PR that changes one of those settings gets a comment comparing its scores with its base. This is the base the later self-improvement loops are measured against.

## Non-goals

- Failing or blocking a PR because a score dropped. One run of a model eval is one noisy sample, and the comment is for the person merging.
- Repeating an eval to average out model noise. Each run is one sample.
- Storing runs from PRs. A PR's code is untrusted until merged, so PR jobs hold no Impression credential. They hold the model API keys, as the spec questions job already does.
- Recording the evals that read real sessions or a copy of the server's database (the session-start judge and the session inspector). The repo and its CI logs are public.
- Storing text a model wrote. Rows hold names and numbers only. CI logs still print what the model kept from the synthetic fixtures, as a local run does.
- Recording the latency eval. Its numbers depend on the machine it runs on.
- An eval for the staleness check, an eval set built from people's corrections, and proposing threshold changes. Each gets its own spec.
- Running evals on PRs from forks, which get no repository secrets.
- Telling a relevant edit from an unrelated one in the files that trigger evals. Any change to those files triggers them.
- A dashboard tab for eval runs. Grafana is where they're read.
- Faults outside the failure model: the model provider changing a pinned model's behaviour between two runs, an admin token holder sending false runs, and a CI runner clock far off true time.

## Acceptance criteria

How a PR's eval comment and main's stored runs come about. The criteria below are authoritative; the diagram only illustrates them.

```mermaid
flowchart TB
  P[push to a PR branch] --> T{touches a file that sets a prompt, default model, threshold or eval?}
  T -->|no| N[no eval, no comment]
  T -->|yes| C[cancel this PR's older eval run]
  C --> R[run each eval on the PR head and on its base, model keys only]
  R --> H{trusted job: run's commit still the PR head?}
  H -->|no| K[leave the comment as it was]
  H -->|yes| M[update the PR's one eval comment]
  MAIN[main's CI and deploy finished for such a change] --> R2[run each eval and store it]
  R2 --> G[Grafana charts it]
```

Storing runs:

- AC1: The extraction and retrieval evals each take an option to record. Without it, each prints and exits as it does today and stores nothing. With it, each run that finishes stores one eval run on the server: the eval's name, the commit it ran on, the branch, whether the working tree had uncommitted changes, the model names used, a fingerprint of each model prompt it exercised, covering both its instructions and the template the case text goes into, every similarity threshold and floor share search applies, its headline scores, its per-case results, total input and output tokens, cost (empty when a model has no known price), and start and finish times.
- AC2: The headline scores are, for extraction: cases passed and cases total. For retrieval: hit@3, MRR and off-topic share at the similarity floor search uses with that embedding provider; recall@5, precision, missed share, noise share and memories injected per prompt at the prompt floor (that floor plus the strict extra); and the minimum and maximum similarity of each pair group. Both floors are scored whatever values they hold, not only when they fall on the sweep's grid.
- AC3: Per-case results hold the case's fixture name and numbers only: for extraction, pass or fail and the counts of missing and forbidden items; for retrieval, the rank of each expected memory for each query and prompt (empty when it wasn't returned), and for prompts and off-topic queries that expect nothing, how many memories came back. The server refuses a run with a field it doesn't know, a case field that isn't a number, boolean or empty, or a case name over 200 characters or holding a line break, with 400 and stores nothing.
- AC4: A run whose cases fail still stores. A run that stops before it finishes stores nothing: a model error, a model reply the eval can't parse, a crash, a cancel, a fixture memory stored without an embedding, or a search that answered degraded. The last two print what failed.
- AC5: When the server refuses the run, the eval prints that it wasn't stored and the server's reason. When the server doesn't answer within 10 s or can't be reached, it prints that the run may not have been stored, with the run's id. Either way the eval's exit status is the one it would have had without recording.
- AC6: A run carries an id chosen before it is sent. Sending the same run twice stores it once and answers success both times.
- AC7: Storing and listing eval runs need an admin token, one made with `token:create` and not tied to a GitHub user. A signed-in token tied to a GitHub user gets 403 and nothing is stored. A missing or revoked token is refused as on every other route.

Comparing:

- AC8: Locally, with an option to compare, an eval prints each headline score beside the same score from main's latest stored run of that eval, with the difference, and names each model, prompt fingerprint or threshold that differs. "Latest" is the most recently stored run on main with a clean working tree. When the lookup succeeds and finds none, it says "no baseline on main". When the lookup fails, it says the baseline is unavailable and why, and prints the scores alone.

CI:

- AC9: On a push to a PR whose branch is in this repo and which changes a file that defines the extraction or dreaming prompt, a default model, search's similarity floors, the dedupe candidate floor, dreaming's matching thresholds, or an eval or its fixtures, CI runs every eval that can record on the PR's head and on the main commit it is based on. Those runs hold no Impression credential and no permission to write to the PR. A separate job, running the workflow as it is on main rather than as the PR changed it, keeps one comment on the PR, written by the CI bot, with both sets of scores, their differences, the changed models, prompts and thresholds, and both commits. Later runs edit that comment instead of adding another. When an eval doesn't exist on the base, the comment says so and shows the head's scores alone. Other PRs, and PRs from forks, run no eval and get no comment.
- AC10: A newer qualifying push to the same PR cancels that PR's eval run still in progress. Before writing the comment, the job checks that the commit it ran on is still the PR's head, and leaves the comment as it was when it isn't.
- AC11: The PR eval job fails only when an eval couldn't finish (AC4) or a model API key is missing. A lower score or a failing case leaves it passing.
- AC12: Once main's CI has finished, deploy included, for a commit that changes one of those files, CI runs every eval that can record on that commit and stores it. The same can be started by hand on main. The admin token is available only to jobs running on main. Before any eval starts, the job checks its token with a listing request; a missing token, or an answer that isn't a 200 listing, fails the job. A run that then fails to store warns as in AC5 and leaves the job passing.

Dreaming eval:

- AC13: The dreaming eval groups a fixed synthetic project into concepts with the dream model, in a scratch database, then runs a second dream over the same memories that sees the first run's stored concepts, as a later dream would. One run makes exactly two dream model calls. The project holds 48 memories planted in 6 topics of 8, plus 4 memories that fit no topic. From the first dream it scores: concepts made, the target dreaming set for 52 memories, the share of the 48 planted memories in no concept, the number of concepts holding one or two memories, the number of the 4 unfitting memories placed in a concept, and purity, the mean over concepts holding at least one planted memory of the share of those memories from its largest topic, empty when no concept holds one. Stability is the share of the 52 memories whose set of concept ids after the second dream equals the set after the first. It records, compares and runs in CI the way AC1, AC4 to AC6, AC8 and AC9 to AC12 describe for the other evals, with these as its headline scores and as its per-case results each concept of the first dream, areas without direct members included, with its member count and largest-topic share (empty when it holds no planted memory).

Grafana:

- AC14: The repo holds a Grafana dashboard with one panel per eval name found in stored runs, showing each headline score over time, one point per run stored on main with a clean working tree, labelled with its commit. Migrating a database with Grafana's read-only role lets that role read stored eval runs and grants it nothing else; a database without that role migrates without error.
- AC15 (after deploy): Within a day of the first qualifying main run, the production Grafana dashboard shows a point for each eval that can record, at that run's commit.

## Setup note

AC1 to AC8 and AC13 need a local API with an admin token, the compose Postgres, `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`. AC5 needs the API stopped, and an address that accepts the request and never answers. AC9 to AC11 need the repository secrets `ANTHROPIC_API_KEY` (already set) and `OPENAI_API_KEY`, and a PR from this repo that changes the extraction prompt. AC12 also needs an admin token for the production API as the secret `IMPRESSION_EVAL_TOKEN`. AC14 needs the compose Postgres with and without a `grafana_ro` role. AC15 needs Grafana Cloud after the first main run, and the query `SELECT eval, commit_sha, created_at FROM eval_runs WHERE branch = 'main' ORDER BY created_at DESC LIMIT 5`.

## Surfaces touched

- API: storing and listing eval runs
- Evals: the extraction, retrieval and new dreaming evals
- CI: an eval job on PRs and one after deploy on main
- Grafana: a dashboard, and the read-only role's grant

## Cost and scale

Estimated, not yet measured. One set of evals: extraction is 20 Haiku calls (a few cents), retrieval about 450 embedding calls on short texts (under one cent), dreaming 2 Sonnet calls (about $0.10). A PR push runs the set twice, head and base, so about $0.30; a main deploy runs it once, about $0.15. At about 20 qualifying pushes and 5 qualifying merges a month, that is about $7. A stored run is a few kilobytes; a thousand a year is a few megabytes.
