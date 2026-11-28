---
domain: agents
status: approved
issues:
  - https://github.com/aglowinthefield/impression/issues/107
surfaces:
  - cli
  - pi
  - api
---

## Goal

Impression changes memories without the person seeing it: extraction saves and merges them after a session, and the staleness check rewrites or retires them when their files change. The agent now tells the person, one line per change, the next time it talks to Impression, so they can see it learning and catch a wrong memory early. The lines go to the person, not the model, and cost no extra request.

## Non-goals

- Changes a person made themselves (edits, retires, undo in the dashboard, `impression backfill --undo`), and changes to other people's memories.
- One line per backfilled memory. A backfill run reports its own totals.
- Showing the lines to the model.
- A Stop hook for Claude Code or Codex, so their own session's changes could show before the session ends.

## Acceptance criteria

- AC1: When extraction saves a new memory from one of the person's sessions in a repo, the next session start or prompt in any agent (pi, Claude Code, Codex) in that repo, on that machine, shows `Impression saved: <memory>`.
- AC2: When extraction merges new detail into a memory or supersedes one, it shows `Impression updated: <memory now> (was: <memory before>)`.
- AC3: When the staleness check rewrites a memory, it shows `Impression updated: <memory now> (was: <memory before>; <file> changed in <short commit>)`. When it retires one, it shows `Impression retired: <memory> (<file> changed in <short commit>)`. A memory the check keeps shows nothing. With several files, the line names the first and how many more.
- AC4: Only changes Impression's extraction or staleness check made to the person's own memories are shown. Nothing a person did by hand, nothing from a backfill session, and no memory the person can no longer see.
- AC5: A notice shows at most 3 lines. With more changes, a fourth line says `…and N more: impression dashboard`. Memory text in a line is cut to 100 characters.
- AC6: Each change is shown once per machine. A change is marked shown only after it was shown: one that missed a request (the request timed out, failed, or the prompt was too short to search) shows on the next one. Two prompts at once on one machine show each change at most once between them.
- AC7: The first time a machine talks to Impression about a repo, it shows no changes from before that moment.
- AC8: In pi, a change from a chunk extracted mid-session shows on a later prompt of that same session.
- AC9: The lines reach the person and not the model's context, in every agent.
- AC10: The changes come back on the session-start and prompt responses Impression already sends; no new request is added. The prompt path stays inside its 2-second time box in every agent, and when the server is slow, down or errors, the agent shows nothing and carries on.
- AC11: A person can turn the lines off on a machine, in the saved config or with an environment variable. With them off, no agent shows a change line and the server runs no changes query for that machine's requests. Turning them back on starts from that moment, as in AC7.

## Setup note

A local API, a repo, and a fake extraction model so a test can make extraction save, merge and supersede, plus a staleness recheck that rewrites and retires (AC1–AC3). AC6 needs two prompt hooks run at once on one config folder. AC8 needs a pi session that sends a mid-session chunk.

## Surfaces touched

- pi extension: session start, each prompt
- Claude Code and Codex hooks: session start, each prompt
- API: the session-start and search responses, memory events

## Cost and scale

No model calls. One indexed query per session start and per prompt that searches, reading at most 4 events. One small cursor file per repo per machine. No new request.
