---
domain: memories
status: draft
issues:
  - https://github.com/aglowinthefield/impression/issues/111
surfaces:
  - api
  - cli
---

## Goal

A self-hostable tool should make leaving, and moving between servers, easy. Today a person's memories can only be read one page at a time, and nothing loads them into another server. `impression export` writes every memory a person can see to one file, and `impression import` loads that file into another server as that person's memories, history included, with no model calls beyond embedding each memory again.

## Non-goals

- No whole-server move. Other people's private memories stay invisible to everyone, admin included, so an operator moving a server copies the database instead. The README says so.
- No sessions or transcripts. An imported memory keeps no link to the session that made it.
- No concepts on import. The export lists each memory's concept names so the file reads on its own, but import drops them; the target's dream schedule regroups the imported memories once enough of them land.
- No near-duplicate merging on import. Only an exact copy is skipped; a reworded twin lands beside the original.
- No other file formats. mem0's export, CSV and the like are separate work.
- No dashboard or MCP export. The CLI and its API endpoints only.
- No undo for an import. Imported memories are the person's own and can be retired or deleted like any other; a rerun adds nothing twice.
- No ratings, serve counts or usage. They describe how one server used a memory.

## Acceptance criteria

- AC1: `impression export` writes one JSON document to stdout holding every memory the caller can see on the server, in every status: active, possibly stale, superseded and retired. A summary line (count and server) goes to stderr, so `impression export > memories.json` leaves only the document in the file.
- AC2: `impression export --project <key>` writes only the memories in that project. Practices and other user-scoped memories without a project are left out.
- AC3: Each exported memory carries its id, scope, project key, owner, author, agent, content, path prefix, tags, confidence, status, stale reason, the id it was superseded by, its anchors (path, symbol, commit), its concept names, and its created, updated and last-checked times. The document carries a format version, the server it came from, the exporting principal and the export time. It carries no embedding vectors and no session ids.
- AC4: The export never contains a memory the caller can't see: another person's private memory, or any memory in a project the caller can no longer reach.
- AC5: `impression import <file>` loads the file into the server the CLI is signed in to, and prints counts for each outcome: imported, already there, duplicate, no access, not yours, and not embedded.
- AC6: An imported memory keeps its id, scope, content, path prefix, tags, confidence, status, stale reason, anchors, agent, and created, updated and last-checked times. Its owner and author are the importing principal.
- AC7: A memory whose id already exists on the target is skipped and counted as already there, whoever owns the existing row, and that row is unchanged. Running the same import twice adds nothing the second time.
- AC8: A memory whose scrubbed text exactly matches a live memory of the importer's in the same project and scope is skipped and counted as a duplicate.
- AC9: A memory in a project the importer can't reach on the target, or would not be allowed to create, is skipped and counted as no access. A `path:` project the importer exports and imports is theirs on the target.
- AC10: A team memory owned by someone other than the exporting principal is [NEEDS CLARIFICATION: skipped or adopted?].
  > **Open:** import puts every memory under the importer. Should a teammate's team memory in the file be skipped and counted as not yours (each teammate imports their own), or imported as the importer's own (one person can carry a team's shared memories over, but becomes their author)?
- AC11: Activity history is [NEEDS CLARIFICATION: carried or dropped?].
  > **Open:** "history" in the issue could mean the superseded and retired rows (AC1, AC6, AC12 carry these) or also the Activity log of what extraction, the staleness check and the person did to each memory. Carrying the log means undo entries pointing at sessions and states the target never had. Drop it, or carry it as read-only entries with undo disabled?
- AC12: When a superseded memory and the memory that superseded it both land, the link between them holds on the target. When the successor doesn't land, the superseded memory still lands, with no successor.
- AC13: Content is scrubbed for secrets on import. A token in a memory's text in the file is stored redacted.
- AC14: Every imported memory is embedded with the target server's embedding model, and records that model and dimension. Import makes no LLM calls. A memory whose embedding fails is still imported, counted as not embedded, and found by full-text search.
- AC15: An import stopped midway (a dropped connection, a killed CLI) leaves every memory it already wrote intact, and rerunning it imports only the rest.
- AC16: Two imports of the same file running at once leave each memory on the target exactly once.
- AC17: A file with a format version the target doesn't know, or that isn't an export, is refused with a message naming the problem, and nothing is written.
- AC18: Export then import between two servers, one signed in through `IMPRESSION_URL` and `IMPRESSION_TOKEN` for the call, works without logging out of the other.

## Setup note

AC1 to AC17 run in API and CLI tests against the test database: one database stands in for both servers, with the source rows deleted between export and import, or a second database for AC18 and AC16. AC14's failed embedding uses a stub provider that throws. AC18 can also be run by hand against a local dev server and impression.quest.

## Surfaces touched

- API
- CLI
- README

## Cost and scale

Export makes no model calls: paged reads of the caller's visible memories and their anchors. At a heavy prod user's few thousand memories the file is a few megabytes.

Import makes no LLM calls and one embedding per memory, batched. 5,000 memories of about 80 tokens is 400k tokens, under $0.01 on OpenAI's small embedding model and free on Ollama. Landing 20 memories in a project queues one dream for the importer there, about $0.02 to $0.06, as any 20 new memories would. Storage is the same rows the source server held, minus vectors, sessions and concepts.
