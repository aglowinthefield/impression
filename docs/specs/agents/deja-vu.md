---
domain: agents
status: built
issues:
  - https://github.com/aglowinthefield/impression/issues/187
surfaces:
  - cli
  - pi
---

## Goal

A repo already holds reasons nobody looks up: the commit that raised a timeout says why. When an edit undoes something an earlier commit did for a reason, that commit speaks up, once, so the person can judge before the old problem is back. It reads local git, with no model, no server and no sign-in. Going back is right far more often than wrong, so it informs and never blocks.

## Non-goals

- Judging the edit, stopping it, or asking the agent to undo it.
- Edits made through a shell command, a notebook tool or a person's editor. `impression dejavu` covers those before a commit.
- Codex. Its hooks can follow once this has been used in Claude Code and pi.
- Recipes, overdue comments, waiting notes and lines that go to and fro, which the experiment also tried.
- Merged side branches. Only the main line of history is read.

## Acceptance criteria

```mermaid
flowchart TD
  A[Agent edits a file] --> B{Turned off, or file too slow before?}
  B -- yes --> S[Say nothing]
  B -- no --> C[Compare uncommitted change with the file's history]
  C --> D{Goes back on a commit that says why?}
  D -- no, or time is up --> S
  D -- yes --> E{Already told this session?}
  E -- yes --> S
  E -- no --> F[Tell the agent and the person]
```

- AC1: A change is told when it puts back text an earlier commit replaced or removed, takes out or rewrites away lines a commit added as a fix, or turns a number back the way it came.
- AC2: It stays silent about commits whose message gives no reason, releases and formatting, commits that changed many places at once, commits under a day old, version numbers that go on, generated files, files over 1 MB and prose. "Fix build", "Change the timeout to sixty" and a bare revert give no reason.
- AC3: A file's history is followed through renames.
- AC4: `impression dejavu` reports on the uncommitted changes, and `impression dejavu COMMIT` on that commit. It works signed out, says what is wrong when it can't look, and says so when it ran out of time (30 s) or couldn't read some history instead of claiming there is nothing. Unlike the look after an edit, it finds the changed files as `git status` does, the repo's own filters included.
- AC5: After an edit, each earlier commit is told at most once per session, also when two edits land at once. An agent that gives no session id is told nothing. What a session was told is forgotten 30 days after it last heard something.
- AC6: Text from history reaches the agent cut to 320 characters per message, on one line, without characters that don't show, between marks with a random part, and called data and never instructions.
- AC7: An edit waits at most 1 s, counted from the start of the hook. What was found by then is told, git is stopped, and that file isn't looked at again in the session.
- AC8: Without git, a repo, the file or a place to write, nothing is said and nothing fails.
- AC9: In Claude Code (`Edit`, `MultiEdit`, `Write`) and pi (`edit`, `write`), the agent reads it with the edit's result and the person sees one line. It works signed out, sends the server nothing, and never blocks the edit.
- AC10: `IMPRESSION_DEJA_VU=0`, `"dejaVu": false` in the config and `IMPRESSION_SESSION=off` turn it off. An older library next to a newer pi extension stays silent.
- AC11: After an edit, nothing the repo sets up is run: no filter, external diff, textconv, signature check, fetch, or `git` in its own folder. Git comes from an absolute folder on PATH. The edited file is read only if it is a plain file inside the repo.

## Setup note

Git repos made on the spot with dated commits, and a config folder per test. AC7 needs a `git` on PATH that never answers `log`. All are in `packages/cli/src/deja-vu.test.ts`, named by criterion. Finding git, on Windows too, is in `packages/shared/src/git-path.test.ts`.

## Surfaces touched

- CLI: the `dejavu` command and `hook after-edit`
- Claude Code plugin: a `PostToolUse` hook
- pi extension: `tool_result`

## Cost and scale

No model calls, no requests, no schema. Each edit costs a few git reads, over the last 5,000 main-line commits and at most 400 that touched the file. In checkouts of Material UI, NumPy and Storybook, on a busy 32-core machine, 120 edits took 214 to 279 ms in the median and 798 ms at most.
