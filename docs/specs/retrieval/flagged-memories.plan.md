---
issue: https://github.com/aglowinthefield/impression/issues/164
budget_usd: 5
---

## Approach

The API already marks a memory possibly stale through `PUT /memories/:id/staleness`, for any memory the caller can see, and the CLI's `keep` clears it. The `flag` tool is a thin call to that route, so agents get the same flag a person sets, with no new endpoint or status.

Search fuses the vector and full-text ranks by reciprocal rank. The two rank queries also return each candidate's status, and a flagged candidate's fused score is multiplied by 0.5 before the sort and the cut to the limit. A flagged memory that ranks first in both lists then scores about what an active memory first in one list scores, so it drops below close matches but still shows when nothing else matches well.

The staleness route reads the memory's status before its transaction, so two flags at once both log `flagged`. The status read moves into the transaction under a row lock, so the second flag sees the first and logs nothing (AC3).

A recheck that keeps a memory sets it active today, which would clear an agent's flag on a check that never saw the flag's reason and answers "keep" whenever the files don't settle it. Keep now leaves the status and reason as they were (AC8). The recheck test that expects keep to clear the flag changes with it.

Options it beat:
- An `update` tool for agents: only the author may edit, so it fails on most team memories, and it skips the staleness check's rule that only contradicting code may rewrite a memory.
- Rechecking on flag: author-only, and memories without anchors give the model nothing to read, so it answers "keep" on nearly every flag.
- Sorting every flagged memory below every active one: a flagged memory would vanish whenever the limit fills with weak active matches, which is most searches in a busy project.
- Leaving it to `add`: extraction supersedes a contradicted memory only when its model links the two, and nothing can say "this is gone".

One task: the tool, the ranking and the recheck change are one behaviour and small together.

## Data model and contracts

- MCP: new tool `flag` with input `{ id: uuid, reason: string(1..1000) }`. Calls `PUT /memories/:id/staleness` with `{ stale: true, reason }`. Answers per AC2, or an error with the API's message per AC4 and AC5.
- `POST /search`: same request and response. Order changes per AC6, and per AC7 once answered.
- `POST /memories/:id/recheck`: a `keep` verdict no longer changes `status` or `staleReason`. The `kept` event is unchanged.
- `PUT /memories/:id/staleness`: same request and response. The status read and the event happen in one transaction under a row lock.
- No schema change.

## Invariants

- retrieval/I1: holds. Search still filters through `memoryVisible`; the flag route uses `findVisible`.
- retrieval/I2: holds. Search still serves active and flagged memories, with the warning; only the order changes. If AC7 is answered "leave them out", this becomes an exception and I2's wording changes to say prompt searches serve active memories only.
- retrieval/I3: holds. Floors are unchanged; the ranking change only lowers flagged memories.
- retrieval/I4: holds. What search returns is still logged as served.
- retrieval/I5: holds. The status comes from the rank queries, which run whether or not the embedding call fails.
- retrieval/I6: holds. Session start is untouched.
- retrieval/I7: holds. Path narrowing is untouched.
- Outside this domain: agents/I1 holds, since a failed flag is an error result the agent reads, never a thrown error. memories/I3 holds, since a flag never deletes. memories/I5 holds, since the demotion needs nobody to act.

## Tasks

- [ ] t1: Add the `flag` tool to the MCP server, halve a flagged memory's fused score in search, move the staleness route's status read into a locked transaction, and make a recheck `keep` leave the flag. Tests: `packages/mcp/src/server.test.ts` (the tool's call, answer and error), `packages/api/src/search.test.ts` (two equal matches, the flagged one second; a much better flagged match still first), `packages/api/src/memories.test.ts` (two flags at once log one event; flag a superseded memory gets 409), `packages/api/src/recheck.test.ts` (keep leaves the flag, rewrite gives an active memory). Changeset: minor. Criteria: AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8, AC9
