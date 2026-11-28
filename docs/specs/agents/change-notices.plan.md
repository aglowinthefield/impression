---
issue: https://github.com/aglowinthefield/impression/issues/107
budget_usd: 15
---

## Approach

The server already records every change in `memory_events`, with the actor (extraction or the staleness check), the principal (for automation, the memory's owner), the session for extractions, and the commit and files for rechecks. So the change list is a query, not new bookkeeping.

The client keeps a cursor per repo on the machine and sends it with the session-start and search requests it already makes; the server returns the changes after it, and the client moves the cursor only after it has shown them. That gives once per machine without the server knowing what was shown (AC6), and a missed request loses nothing. A server-side "delivered" mark beat it on less client state, but a timed-out response would mark changes shown that nobody saw.

The cursor moves with a compare-and-set on the cursor file (write a temp file, rename over it only if the file still holds the cursor this request read; an exclusive lock file makes the check and the rename one step), so two prompts at once can't both show one change: the loser drops its lines.

The CLI prompt hook gets the same 2-second race around its request that pi already has, since this adds work to that path (agents/I2). Today only stdin is capped there.

This also stands on the retrieval and memories Personas. The extra query rides on retrieval's search and session-start responses without changing what memories they serve. It shows only the caller's own memories that they can still see (memories/I2) and writes nothing (memories/I3, I4).

One task: the server fields and the clients that read them are small and only useful together.

## Data model and contracts

Migration: an index on `memory_events (principal, created_at, id)`.

Request: `POST /search` and the session-start request accept `changesSince`: a cursor `<created_at ISO>|<event id>`, or `"now"` when the client has none (AC7).

Response: both add `changes: { items, more, cursor }`:
- `items`: up to 3, oldest first: `{ kind: "saved" | "updated" | "retired", content, previous?, file?, files?, commit? }`. `file` is the first file the check saw change, `files` how many it saw (`file` included), `commit` the full sha; the client shortens it.
- `more`: how many more changes after those 3, counted up to 100 so the query reads at most 103 rows; 100 means 100 or more, and the client prints "…and 99+ more".
- `cursor`: the newest matching event, the ones counted in `more` included, so the "…and N more" line covers them and they don't show again. Past the count cap, one more query finds the newest. For `"now"`, the latest event's cursor (or the request time when there is none).
- The changes query runs beside the search or session-start work, in its own transaction with a 300 ms statement timeout and a 300 ms race. When it doesn't finish in time or fails, the response leaves `changes` out; the memories never wait on it longer than that.

Selected events: `principal` is the caller; `actor` is extraction or the check; kinds `extracted`, `merged`, `superseded` from extraction, and `rewritten`, `retired` from the check; not `kept`; not undone; the event's session, when it has one, is not a backfill session; the memory is in the request's project, or is the caller's own practice, and the caller can still see it. `saved` is `extracted`; `updated` is `merged` (previous = detail.before), `superseded` (previous = the replaced memory) or `rewritten` (content = the stored replacement memory, detail.replacement, which the caller must also be able to see or the change is left out; previous = detail.before; file and commit from detail); `retired` takes file and commit from detail. A practice (user scope, no project) has no repo, so its change is returned only in the repo of the extraction session that made it; the staleness check records no repo, so a practice's check events are left out.

A merge's model-written text is scrubbed, as new memory text is, before it is stored, embedded and logged in the `merged` event, so a notice never shows a secret the model copied in. A merge that is only secrets once scrubbed is dropped, and the memory is left as it was.

Client:
- Cursor file: `~/.config/impression/changes/<project hash>`, holding the cursor.
- Malformed `changes`: `items` (an array), `more` (a whole number, 0 or more) and `cursor` must all be present with those types, and each item's `kind` and `content` must be valid and any of `previous`, `file`, `files`, `commit` that is present must have its type. Otherwise the client shows nothing and leaves the cursor.
- Hook output: the CLI waits until its stdout write has been flushed before it exits, so a large answer reaches the agent whole on a pipe whose reader is slow.
- Lines: built from `changes` per AC3 and AC5. Memory text, previous text and file names have every whitespace run (newlines too) collapsed to one space before the cut to 100 characters, so one change is one line.
- Claude Code and Codex: the lines go in `systemMessage`, after the existing "found N" line when there is one, for both session start and prompt; never in `additionalContext`.
- pi: `ctx.ui.notify` with the lines, at session start and before each prompt; never in the injected message. One notify per moment: at session start the change lines join any other notice in a single message, since pi replaces a notice still waiting to render with the next one.
- Prompt path: the CLI prompt hook has one 2-second budget from its start; reading stdin spends from it and the request races what is left, as pi races its 2 s.
- Off switch: `"showChanges": false` in the saved config, or `IMPRESSION_SHOW_CHANGES=0`, read the way `sendInstructions` is. Off, the client sends no `changesSince` (the server then runs no query) and deletes every repo's cursor file, so turning it back on starts from `"now"` in each repo. It first bumps a counter in `changes/reset`; a request remembers the counter when it starts and, under the cursor lock, writes no cursor once the counter has changed, so a request still in flight when the notices were turned off can't recreate a cursor at its old position. pi checks the setting at session start and before every prompt, searching or not, and clears the cursors whenever it is off. The README's configuration section documents it beside `sendInstructions`.

## Invariants

- agents/I1: holds. A failed, slow or malformed changes result shows nothing; the cursor is left as it was.
- agents/I2: holds. The changes ride on the existing request, and the CLI prompt hook gains the 2-second race pi has.
- agents/I3: holds. Uploads and extraction are unchanged.
- agents/I4: holds. Each agent's existing hook carries the lines; no new hook.
- agents/I5: holds. No new process.
- agents/I6: holds. The cursor file is keyed by the project key the hooks already resolve, so worktrees share one cursor.
- agents/I7: holds. Signed out, no request is made, so no lines.
- agents/I8: holds. Setup is unchanged.

## Tasks

- [x] t1: Change notices. Index migration; `changesSince` and `changes` on search and session start, with the selection above; cursor file with compare-and-set; the off switch; lines in `systemMessage` for Claude Code and Codex and in notify for pi; the 2-second race on the CLI prompt hook; API tests for selection (each kind, hand-made changes, backfill sessions, other people, invisible memories, `"now"`, more than 3) and CLI and pi tests for once-per-machine, two prompts at once, a timed-out request the model not getting the lines, and the off switch. Criteria: AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8, AC9, AC10, AC11
