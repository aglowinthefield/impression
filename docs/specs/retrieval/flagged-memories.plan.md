---
issue: https://github.com/aglowinthefield/impression/issues/164
budget_usd: 5
---

## Approach

The API already marks a memory possibly stale through `PUT /memories/:id/staleness`, for any memory the caller can see, and the CLI's `keep` clears it. The `flag` tool is a thin call to that route, so agents get the same flag a person sets, with no new endpoint or status. The route starts scrubbing the reason with the same scrubber as memory text, since the reason is shown to later agents. The tool aborts its request after 10 s; the other tools keep their behaviour.

The reason is text one agent writes and later agents read in a warning. That is no new channel: `add` already lets an agent write memory text that later agents read, so the reason gets the same treatment as memory text and no more.

Search fuses the vector and full-text ranks by reciprocal rank, `1 / (60 + rank)` per list. The two rank queries also return each candidate's status, and a flagged candidate's rank in each list gets 10 added before the sum, the sort and the cut to the limit. With the constant at 60, scores are flat: halving the score instead would put a flagged first match below an active fiftieth match in a single list, which hides it in nearly every search. An offset of 10 keeps it above weak matches. Prompt searches (`source: "prompt"`) add `status = 'active'` to their filter instead (AC7), so the offset applies to the MCP `search` tool and the dashboard.

The staleness route reads the memory's status before its transaction, so two flags at once both log `flagged`. The status read moves into the transaction under a row lock, so the second flag sees the first and logs nothing (AC3).

A recheck that keeps a memory sets it active today, which would clear an agent's flag on a check that never saw the flag's reason and answers "keep" whenever the files don't settle it. Keep now leaves the status and reason as they were (AC8). The recheck test that expects keep to clear the flag changes with it.

Options it beat:
- An `update` tool for agents: only the author may edit, so it fails on most team memories, and it skips the staleness check's rule that only contradicting code may rewrite a memory.
- Rechecking on flag: author-only, and memories without anchors give the model nothing to read, so it answers "keep" on nearly every flag.
- Sorting every flagged memory below every active one, or halving its score: either way a flagged memory vanishes whenever the limit fills with weak active matches, which is most searches in a busy project.
- Showing ids in injected text so agents can flag without searching: every session pays the tokens, for a step that is rare.
- Leaving it to `add`: extraction supersedes a contradicted memory only when its model links the two, and nothing can say "this is gone".

One task: the tool, the ranking and the recheck change are one behaviour and small together.

## Data model and contracts

- MCP: new tool `flag` with input `{ id: uuid, reason: string(1..1000) }`. Calls `PUT /memories/:id/staleness` with `{ stale: true, reason }`, aborted after 10 s. Answers per AC2, or an error per AC4 and AC5.
- `POST /search`: same request and response. Order changes per AC6. A prompt search returns active memories only (AC7).
- `POST /memories/:id/recheck`: a `keep` verdict no longer changes `status` or `staleReason`. The `kept` event is unchanged.
- `PUT /memories/:id/staleness`: same request and response. The reason is scrubbed before it is stored. The status read and the event happen in one transaction under a row lock.
- No schema change.

## Invariants

- retrieval/I1: holds. Search still filters through `memoryVisible`; the flag route uses `findVisible`.
- retrieval/I2: exception, approved by the Self on #166: prompt searches stop serving flagged memories. The Persona's I2 changes in this PR to: "Superseded and retired memories reach an agent only when it asks for that status. Session start and the per-prompt search serve active memories only. Other searches serve active and possibly stale ones, rank a stale one lower, and mark it with a warning."
- retrieval/I3: holds. Floors are unchanged; the ranking change only lowers flagged memories.
- retrieval/I4: holds. What search returns is still logged as served.
- retrieval/I5: holds. The status comes from the rank queries, which run whether or not the embedding call fails.
- retrieval/I6: holds. Session start is untouched.
- retrieval/I7: holds. Path narrowing is untouched.
- Outside this domain: agents/I1 holds, since a failed or timed-out flag is an error result the agent reads, never a thrown error or a wait past 10 s. memories/I1 holds once the reason is scrubbed. memories/I3 holds, since a flag never deletes. memories/I5 holds, since the demotion needs nobody to act.

## Tasks

- [ ] t1: Add the `flag` tool to the MCP server, leave flagged memories out of prompt searches and rank them 10 places lower in other searches, move the staleness route's status read into a locked transaction, and make a recheck `keep` leave the flag. Tests: `packages/mcp/src/server.test.ts` (the call and answer; a malformed id refused with no request; a 404 answered as not found; a server that never answers gives up at 10 s on a fake clock), `packages/api/src/search.test.ts` (two equal matches, the flagged one second; a flagged first match above an active twelfth; the same with the embedding call failing; a prompt search whose best match is flagged returns it nowhere), `packages/api/src/memories.test.ts` (two flags at once log one event and leave one reason; a reflag replaces the reason; a teammate flags a team memory; a reason with a token is stored scrubbed; a flag on a superseded memory gets 409; keep returns the memory to session start), `packages/api/src/recheck.test.ts` (keep leaves the flag and moves the anchors, rewrite gives an active memory). Changeset: minor. Criteria: AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8, AC9
