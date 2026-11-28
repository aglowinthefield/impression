---
issue: https://github.com/aglowinthefield/impression/issues/111
budget_usd: 10
---

## Approach

Two endpoints and two commands. Export reads what `memoryVisible` already allows, paged by id so a long export doesn't skip or repeat rows when memories change under it. Import writes rows directly instead of through `createMemory`: that path runs reconcile (an LLM call per memory, and merges or supersedes existing memories), sets the owner and timestamps itself, and can't keep an id. Import keeps the scrub, the project access check and the embedding provider that `createMemory` uses.

Ids are kept, not mapped. Memory ids are random uuids, so a collision with another server's row means the same memory, and keeping them makes reruns, concurrent imports and supersede links fall out of one `on conflict do nothing` on the primary key. The CLI sends the file in batches and orders memories so a successor arrives before what it superseded; a superseded memory keeps its link only if the successor row exists on the target when it lands.

Options it beat:
- Map ids to fresh ones: needs a mapping table or a second pass for supersede links, and a rerun can't tell what it already imported.
- Import through `createMemory` with `dedup: false`: loses ids, timestamps and status, and still couldn't set superseded or retired.
- Carry embeddings across: wrong whenever the target uses another model, and search would rank them without noticing (`search.ts` doesn't filter by model).
- Export through `GET /memories`: offset paging under concurrent writes skips rows, it hides retired and superseded rows by default, and its shape lacks checked time and concepts.

One task: the endpoints and commands are only useful together, and the whole change is one Creator vessel.

## Data model and contracts

No schema change.

Export document, version 1:

```ts
type ExportFile = {
  format: "impression-memories";
  version: 1;
  server: string;          // URL exported from
  principal: string;       // who exported
  exportedAt: string;      // ISO time
  memories: ExportedMemory[];
};
type ExportedMemory = {
  id: string;
  scope: "user" | "project" | "team";
  project: string | null;  // project key
  owner: string;
  author: string;
  agent: string | null;
  content: string;
  pathPrefix: string | null;
  tags: string[];
  confidence: number | null;
  status: "active" | "possibly_stale" | "superseded" | "retired";
  staleReason: string | null;
  supersededBy: string | null;
  anchors: { path: string; symbol: string | null; commitSha: string }[];
  concepts: string[];      // names, informational
  createdAt: string;
  updatedAt: string;
  checkedAt: string | null;
};
```

`GET /memories/export?project=<key>&after=<id>&limit=<n>`: memories visible to the caller, ordered by id, up to 500 per page, as `{ items: ExportedMemory[], next: string | null }`. The CLI pages until `next` is null and writes the document.

`POST /memories/import`: body `{ format, version, principal, memories: ExportedMemory[] }`, at most 200 memories. Refuses an unknown `format` or `version` with 400 before writing (AC17). For each memory, in order: skip if the id exists; resolve the project with the same access check `upsertProject` uses, skip as no access; apply AC10's rule for owners other than `principal`; scrub; skip an exact live duplicate; insert with `on conflict (id) do nothing` (a lost race counts as already there), owner and author set to the caller, session id null, `supersededBy` only if that row exists; insert anchors. Embeddings for the inserted rows go to the provider in one batch after the inserts; a failure leaves them null for the existing re-embed. Returns `{ imported, alreadyThere, duplicate, noAccess, notYours, notEmbedded }`.

CLI: `impression export [--project <key>]` and `impression import <file>`, added to `help.ts` and `bin.ts` like the other commands. A changeset (minor) and a README section on moving memories and on moving a whole server by database copy.

AC11's answer may add read-only Activity entries to the document and the import.

## Invariants

- memories/I1: holds. Import scrubs every memory's content before it is stored (AC13).
- memories/I2: holds. Export reads through `memoryVisible` (AC4); imported memories belong to the importer and land only in projects they can reach.
- memories/I3: holds. Import never deletes or overwrites a row; an existing id is skipped (AC7).
- memories/I4: holds. Superseded memories are inserted as they were and never edited afterwards; an existing superseded row is skipped.
- memories/I5: holds. Nothing waits on a person; the dream schedule regroups imported memories on its own.
- memories/I6: holds. Concepts are not imported, and import changes no memory a dream made.
- memories/I7: holds. A memory lands only in a project the importer can access on the target, and is dropped otherwise (AC9).
- memories/I8: holds. The only model calls are embeddings through the existing provider, which records them.
- memories/I9: holds. Import and export log no serves.

## Tasks

- [ ] t1: Export and import. The export endpoint and `impression export`; the import endpoint and `impression import` with batching, successor-first ordering and the summary; AC10 and AC11 per their answers; the README section and a changeset; API and CLI tests for each criterion. Criteria: AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8, AC9, AC10, AC11, AC12, AC13, AC14, AC15, AC16, AC17, AC18
