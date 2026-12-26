---
domain: retrieval
status: draft
issues:
  - https://github.com/aglowinthefield/impression/issues/134
surfaces:
  - api
---

## Goal

A practice learned in one project reaches a session in another when the prompt is about the moment it is for. Session start shows only practices learned in the current project, and prompt search skips practices altogether, so today "review Ida's pull request" never brings up "When reviewing a pull request, read the tests first".

## What we know

- Searching whole practices was tried and failed: off-topic hits per prompt rose from 0.33 to 0.83 (#134). Most came from full-text matches on common words.
- On the invented prompts in `packages/api/src/eval/first-prompt.txt`, 1 of the 8 memories the practice prompts want arrives today, and that one is a project fact.
- The same prompts, compared by embedding only, with a local model (`nomic-embed-text-v1.5`) and the trigger cut out by a regular expression:

| Compared with | Right practice, similarity | Highest wrong ones |
|---|---|---|
| The whole practice | 0.56 to 0.71 | 0.64, 0.62, 0.61 |
| Its trigger only | 0.49, then 0.64 to 0.79 | 0.66, 0.60, 0.58 |

A floor of 0.62 on the trigger finds 6 of 7 with one wrong match. That is seven practice prompts and nine practices, too few to set a floor from, and production uses another embedding model whose similarities differ.

## Non-goals

- No change to session start or to how practices are ranked there.
- No full-text matching of practices in prompt search.
- No model call while a prompt waits, beyond the one embedding it makes now.

## Proposal

Each practice gets a trigger: the few words that say when it applies. It is stored with its own embedding in new nullable columns, so an old server keeps working beside them. A strict prompt search compares the prompt's embedding with triggers as well, and adds at most one practice.

```mermaid
flowchart TD
  A[Practice saved or edited] --> B[Take its trigger]
  B --> C[Embed and store the trigger]
  D[Prompt] --> E[Embed the prompt once]
  E --> F[Search project memories, as now]
  E --> G[Nearest trigger above its own floor]
  C --> G
  F --> H[Memories for the agent]
  G -->|at most one| H
```

## Acceptance criteria

- AC1: A prompt that matches a practice's trigger gets that practice, whichever project it was learned in.
- AC2: A prompt gets at most one practice this way, and none that session start already gave the session.
- AC3: A practice with no stored trigger behaves as it does today.
- AC4: On the realistic-prompt eval with the production embedding model, off-topic hits per prompt rise by at most 0.1 and hit@3 doesn't fall.

## Decisions

1. Extraction writes the trigger with the practice, since the model already has the context. A regular expression costs nothing but misses practices that don't open with "When" or "Before".
2. Practices already stored get their triggers once, from the backfill model.
3. The floor comes from one run of the realistic-prompt eval with the production embedding model, before this is approved.

## Setup note

AC1 to AC3 run in API tests with the fake embedder and made-up practices from two projects. AC4 is the eval, run by hand before the change lands.

## Surfaces touched

- API

## Cost and scale

One more embedding when a practice is saved or its text changes, and one more indexed lookup per prompt.
