---
issue: https://github.com/aglowinthefield/impression/issues/170
budget_usd: 20
---

## Approach

An end user is a principal. `requireAuth` reads `X-Impression-End-User`, checks it, and sets `principal` to `<token name>/<id>` and `endUser` to the id. Every route already keys ownership on `principal` (memories, sessions, settings, ratings, concepts, serves, usage, backfill spend), so this one change partitions all of them. `memoryVisible` already limits non-team memories to their owner.

- Keying on the token's name rather than its id keeps an end user's memories through a token rotation.
- `requireAuth` refuses the header from a GitHub token (`userId` set). Otherwise a GitHub login that matches an admin token's name would reach that token's end users.
- GitHub logins can't contain `/`, and `token:create` starts refusing it, so an end user's owner can't collide with a real principal.

An agent is a project with an `agent:` key. `canReach` and `canSeeKey` already let only admin tokens reach a key that is neither a GitHub repo nor `path:`, so access needs no change: uploads and memory writes answer 404, and session start and search filter an unseen project to nothing. `projectNameFromKey` strips the prefix.

Conversations go up as backfill pieces (`source: "backfill"`), which covers most of AC9, AC10, AC11 and AC16. That path already:

- stores a piece once per owner, project and text;
- extracts it at most once, under a claim that lapses after 15 minutes;
- writes only while the claim holds;
- refuses past the owner's spend cap.

`POST /api/sessions` refuses `source: "hook"` for an agent key, so no upload skips the claim and the cap. The Silk instance sets `BACKFILL_MODEL` to its extraction model and `BACKFILL_BUDGET_USD=1`, the $1 lifetime cap per end user.

`extractProposals` picks its instructions by project key, and an `agent:` key gets a conversation prompt in place of `SYSTEM`.

Candidate repos, anchors and practices don't apply. Extraction ignores the session's candidates for an agent key, so every memory lands in the uploaded project, and code drops any practice or anchor the model returns.

Options it beat:
- An end-user column on every owned table: touches every query and index for what the owner string already carries.
- A project-kind column for agents: a migration for one bit the key already carries.
- An instance-wide "conversation mode" setting: forks behaviour per deploy, so one test suite can't cover both.
- Hook uploads for conversations: they extract again on every request and have no spend cap.
- Running mem0 for Rabbit: a second memory service without supersede, activity and undo.

Two tasks. t1 is access control and deletion, reviewed for leaks between end users. t2 is a prompt and a schedule change, reviewed by reading extractions.

## Data model and contracts

No schema change.

- Header `X-Impression-End-User`, matching `^[A-Za-z0-9._:-]{1,128}$`. `AuthEnv` gains `endUser: string | null`.
- `token:create <name>` exits non-zero when the name contains `/`.
- Project keys `agent:<name>`. `projectNameFromKey("agent:rabbit")` returns `rabbit`.
- Uploading a conversation: `POST /api/sessions` with `{ project: { key: "agent:rabbit" }, transcript, source: "backfill", startedAt?, sessionKey? }`, then `POST /api/sessions/:id/extract`. Both existing.
- `DELETE /api/end-user` needs the header and runs as one transaction:
  1. Take the `backfill-write:<owner>` advisory lock that `writeUnderClaim` holds, so an extraction write in progress finishes first and a later one finds its claim gone.
  2. Count serve records, both on the end user's memories and with the end user as principal, before the memory delete cascades them away.
  3. Delete proposals whose session is the end user's.
  4. Delete memories, queueing `deleted` webhook deliveries first as the hard delete does. Anchors, events, serves and deliveries cascade.
  5. Delete serve records with the end user as principal, then sessions, ratings, settings, concepts, dream runs, eval turns and webhooks.
  6. Return `{ memories, sessions, proposals, serves, ratings, concepts, dreamRuns, evalTurns, webhooks, settings }`.
- Team guard: every route that changes a memory (create, edit, scope change, flag, clear, retire, undo, delete) returns 403 when `endUser` is set and the memory is, or would become, team scope.
- Dreams: `dueDreams` skips projects whose key starts with `agent:`. `POST /api/dream` returns 400 for one.
- `POST /api/sessions/:id/extract` gains `memories: { id, content, confidence, replaces: string | null }[]`, read from the session's extraction events (`extracted`, `superseded`, `merged`), the same rows `extractionCounts` counts. The repeat answer for an extracted piece builds it the same way. Clients that read only the counts are unaffected.

## Invariants

- memories/I1: holds. Conversations go through the same scrub as transcripts, and their memories through the same scrub as any memory.
- memories/I2: holds. Each end user is their own principal, so `memoryVisible` keeps their memories from other end users and from the bare token (AC1). The team guard stops an end user's request from writing what others would see (AC4).
- memories/I3: exception: forget hard-deletes an end user's rows at the agent's request. The end user doesn't call the API themselves; the token holder sends forget when the end user asks or their account is deleted. Automation still deletes nothing.
- memories/I4: holds. Superseded memories are deleted by forget, never edited.
- memories/I5: holds. Nothing waits on a person.
- memories/I6: holds. No dream runs for agent projects.
- memories/I7: holds. An end user's memories land only in the agent project the conversation was uploaded to, which only admin tokens reach.
- memories/I8: holds. Extraction records usage as before, under the end user's principal.
- memories/I9: holds. No dashboard search changes.

## Tasks

- [ ] t1: End users and agent projects. The header in `requireAuth` with its 400, the `/` refusal in `token:create`, `agent:` names, the team guard on every memory-changing route, `DELETE /api/end-user`, and the README section. API tests: two end users of one token isolated across session start, search, list and fetch by id (AC1); bad ids (AC2); no header, a GitHub token sending the header, the token-name refusal, and a new token with a revoked token's name (AC3); each guarded route (AC4); a GitHub token on an agent key (AC5); a team memory served to both end users (AC6); forget's counts and leftovers, a scan of every text column for the end user's strings, and a second forget (AC13, AC14, AC15); forget while a backfill extraction is paused inside `writeUnderClaim` after its lock, and while one is paused before it (AC16). Criteria: AC1, AC2, AC3, AC4, AC5, AC6, AC13, AC14, AC15, AC16, AC17
- [ ] t2: Conversation extraction. after: t1. The conversation prompt for `agent:` keys, ignoring candidates and dropping practices and anchors, refusing `source: "hook"` uploads to agent keys, the saved memories in the extract response, `dueDreams` and `POST /api/dream` skipping agent projects, and the $1 lifetime cap per end user. API tests with the stub provider: the prompt sent and the dropped practice and anchor (AC7); every extracted memory's owner, project and scope with a candidate naming another agent project (AC8); a hook upload refused, the extraction time on new and repeated uploads, and a second extract request (AC9); a model failure retried and a lapsed claim retried (AC10); a 402 past the cap with the conversation kept (AC11); no due dream and a refused manual one (AC12); the saved and updated memories listed in the first response and again on a repeat request (AC19). Criteria: AC7, AC8, AC9, AC10, AC11, AC12, AC19
