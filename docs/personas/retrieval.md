---
domain: retrieval
owner: aglowinthefield
status: confirmed
---

## Scope

Which memories reach an agent, and in what form: the session-start set (`GET /core`), search (`POST /search`) for the per-prompt hook and the MCP `search` tool, ranking, similarity floors, budgets and path narrowing, the serve log, and the text the CLI and the pi extension inject. The concept version of session start in `session-start.ts` runs only in its eval so far.

How the hooks and the extension run inside each agent belongs to agents. How memories are made and kept right belongs to memories.

## Invariants

What this domain refuses. Each id is written in full as `retrieval/I1` elsewhere. Ids are permanent; a retired invariant keeps its id out of use.

| Id | Rule | Sources |
|---|---|---|
| I1 | Retrieval returns only memories the person can see. Session start and search both filter through `memoryVisible`; see memories/I2. | [core.ts:81](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/core.ts#L81)<br>[search.ts:72](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/search.ts#L72) |
| I2 | Superseded and retired memories reach an agent only when it asks for that status. Session start and the per-prompt search serve active memories only. Other searches serve active and possibly stale ones, rank a stale one lower, and mark it with a warning. | [core.ts:80](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/core.ts#L80)<br>[search.ts:78](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/search.ts#L78)<br>[search.ts:119](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/search.ts#L119)<br>[search.ts:193](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/search.ts#L193) |
| I3 | Injection into a prompt is strict, because a wrong memory costs more than a missed one. Prompt searches raise the similarity floor by 0.1, and a full-text hit must reach 80% of the floor. | [search.ts:19](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/search.ts#L19)<br>[search.ts:147](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/search.ts#L147)<br>[hook.ts:138](https://github.com/aglowinthefield/impression/blob/main/packages/cli/src/hook.ts#L138) |
| I4 | Every memory handed to an agent is logged in `memory_serves` with its source, session and agent, and a failed log write never fails the request. Dashboard searches aren't logged; see memories/I9. | [serves.ts:9](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/serves.ts#L9)<br>[core.ts:106](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/core.ts#L106)<br>[search.ts:201](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/search.ts#L201) |
| I5 | Search still answers when the embedding call fails: it falls back to full text and reports `degraded`. | [search.ts:138](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/search.ts#L138) |
| I6 | The session-start set fits its token budget: 800 by default, 50 to 20,000. It sits in every session's context. Practices take at most a quarter of it while other memories want the room, and only those learned in this project; the rest goes by confidence, then newest. | [core.ts:16](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/core.ts#L16)<br>[core.ts:70](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/core.ts#L70)<br>[core.ts:83](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/core.ts#L83) |
| I7 | A memory narrowed to a path reaches only sessions working in that path or below it. At the repo root, session start leaves path-narrowed memories out. | [core.ts:97](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/core.ts#L97)<br>[search.ts:97](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/search.ts#L97) |

## Where agents differ

Two things reach only pi:

- **An answer that comes after the prompt's 2 seconds.** pi's extension lives as long as the session, so it keeps the one search it made and drops the answer when the person sends another prompt, changes session or branch, or signs out. A hook ends with its prompt. Handing its answer on would take a file holding prompts or memories, or a process that outlives it, and nothing would tell either that the person moved on. omp is left out because adding a message there would start a turn.
- **Memories from another repo the session works in.** pi records each tool call with its result, including the calls a codemode script made, and which branch is active. Only reading or changing a file there counts: the text of a command doesn't prove where it ran. The other agents' transcripts aren't read for this, so their prompts search only the session's own repo. A wrong guess would show one client's memories in another's session.

A search returns at most one memory from other repos (`ELSEWHERE_LIMIT`).

An idea for hook agents, not built or tried: the server finishes a search its hook gave up on, so it could keep that answer in memory for a minute under the account, session and prompt, and the hook that runs after an edit could collect it. That needs no file, no lasting process and no second search, but it costs a request per edit, and a newer prompt has to clear the answer.

## Proposed invariants

- A memory enters a pi session's context at most once. The extension's `seen` set holds the session-start set, what each prompt found and what a resumed branch already had. After a move in `/tree` it still counts what the branch left behind was given.
  - Breaks when: a prompt matches a memory that session start already gave. The Claude Code and Codex hooks keep no `seen` set at all, so they repeat a memory on every matching prompt.
  - To confirm: count repeated memories across turns of a few pi session logs with `parseSession` in `packages/shared/src/pi-session.ts`.

## Standing questions

- How much latency does it add before the agent's reply, at a few thousand memories? Every prompt waits on search for up to 2 s (agents/I2).
- Does it raise the memories injected per prompt without raising precision?
- Does it change what the serve log counts?

## Cost model

Search makes one embedding call (OpenAI, 768 dimensions) and no other model call, so each prompt of 15 characters or more costs one embedding. Session start makes no model call.

## Key files

- `packages/api/src/core.ts`: `GET /core`, the session-start set.
- `packages/api/src/search.ts`: `POST /search`, hybrid vector and full-text ranking fused by rank.
- `packages/api/src/serves.ts`: the serve log.
- `packages/api/src/session-start.ts`: the concept map version of session start, used by its eval.
- `packages/cli/src/hook.ts`: builds the session-start and per-prompt text, and the notice the person sees.
- `packages/pi/impression.ts`: per-session dedupe and the in-session count in pi's footer.
- `packages/api/src/eval/`: the first-prompt, retrieval, latency and session-start evals.

## Recent decisions

The decision log lives in the vault: `Impression/Decisions.md`.

- 2026-11-15: the session-start eval compares helpful share over the lines that differ between versions.
- 2026-11-14: concepts reach agents in the session-start payload, each with its top memories, in one response. Not built yet.

## How to run things here

`pnpm lint && pnpm typecheck && pnpm test` from the root; API tests start the compose Postgres, so Docker must be running. From `packages/api`, with `OPENAI_API_KEY` set: `pnpm eval` sweeps the similarity floor for hit@3, MRR and off-topic hits, `pnpm eval:latency [sizes...]` splits per-prompt latency into the embedding call and the database, and `pnpm eval:session-start` compares the concept map against the top-N set. After `pnpm build`, `pnpm eval:first-prompt` sends invented prompts through the real pi extension and reports how often the right memory arrives, what comes with it and the wait. It takes any embedding provider; run it with production's before changing `ELSEWHERE_LIMIT` or setting a floor for practice triggers.
