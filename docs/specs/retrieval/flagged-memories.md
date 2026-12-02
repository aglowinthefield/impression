---
domain: retrieval
status: draft
issues:
  - https://github.com/aglowinthefield/impression/issues/164
surfaces:
  - mcp
  - api
---

## Goal

An agent that finds a memory it was given is wrong can only say so in its reply, and the memory keeps reaching every later session. Agents get a way to flag it, and a flagged memory ranks lower in search, so a wrong memory stops crowding out right ones. The flag is the whole action: nobody has to review it for the demotion to work (memories/I5), and a person can still clear, edit or retire it afterwards.

## Non-goals

- Agents editing, retiring or deleting a memory. A rewrite goes through the staleness check, which needs the anchored files and only rewrites when code contradicts the memory.
- Rechecking a memory when it is flagged. The check is author-only and reads anchored files, and many flagged memories have none, so it would answer "keep" on nearly all of them.
- Telling an agent's flag apart from a person's in Activity. Both act with the person's token, and the reason says what was found.
- Changing session start. It already leaves flagged memories out.
- Changing the dashboard. It lists flagged memories under its status filter, and has no way to clear a flag; the CLI's `keep` does that.
- Showing memory ids in the text injected at session start and per prompt. Each id costs tokens in every session, and an agent that wants to flag one of those memories can search for it to get its id.
- Limiting how often an agent flags. A flag is what a person can already do with the same token, and it is undone with `keep`.
- Undo of an earlier change stays blocked by a later flag or clear, as it is today for a person's flag: [#165](https://github.com/aglowinthefield/impression/issues/165).

## Acceptance criteria

What happens to a memory once it can be flagged. The criteria below are authoritative; the diagram only illustrates them.

```mermaid
stateDiagram-v2
  [*] --> active
  active --> possibly_stale: agent or person flags
  possibly_stale --> possibly_stale: flagged again (new reason), or check keeps it
  possibly_stale --> active: person keeps it, or the author edits the text
  possibly_stale --> superseded: check rewrites it, or a new memory replaces it
  possibly_stale --> retired: check or person retires it
  active --> superseded
  active --> retired
```

- AC1: The MCP server offers a `flag` tool beside `search` and `add`. It takes the memory's id, as search shows it in brackets, and a reason of 1 to 1000 characters. Its description tells the agent to use it when the code or the person contradicts a memory it was given, to search for the memory first when it came from session start or a prompt and so has no id, to say what contradicts it, and to save the correct fact with `add` when it knows it.
- AC2: Flagging a visible memory that is active sets its status to possibly stale with the given reason, scrubbed for secrets as memory text is (memories/I1), logs one `flagged` event, and the tool answers `Flagged. Session start leaves it out, and search ranks it lower with your reason as a warning, until someone clears it. [<id>]`. This works for any memory the caller can see: their own, and team memories another person wrote in a repo they can access.
- AC3: Flagging a memory that is already flagged replaces its reason with the new one and logs no second event. Two agents flagging one memory at once leave it flagged with one of the two reasons and one `flagged` event in all.
- AC4: Flagging an id that doesn't exist or isn't a memory the caller can see answers `not found`, the same for both, and changes nothing. An id that isn't a UUID is refused by the tool before any request, saying it isn't a memory id. Flagging a superseded or retired memory answers an error saying it can't be flagged and changes nothing.
- AC5: When the API is down or the caller isn't signed in, the tool answers an error saying so. When the API doesn't answer within 10 s, the tool gives up and says the flag may not have been saved. Either way the agent's session carries on (agents/I1).
- AC6: In search, a flagged memory scores as if it ranked 10 places lower in the vector list and in the full-text list it appears in, before results are cut to the limit. So a flagged memory that matched as well as an active one ranks below it, and one that ranked first still beats an active memory ranked twelfth or lower in the same lists. It keeps its warning. This holds for every search that serves flagged memories, including one that fell back to full text alone.
- AC7: The per-prompt search [NEEDS CLARIFICATION: leaves flagged memories out?]
  > **Open:** should the per-prompt search leave flagged memories out entirely, as session start does, or only rank them lower like every other search? The text injected per prompt shows no warnings, so a flagged memory reaches the model there looking like any other. Leaving them out follows retrieval/I3 (a wrong memory injected into a prompt costs more than a missed one) and changes the wording of retrieval/I2. Recommended: leave them out.
- AC8: When the staleness check rechecks a flagged memory and keeps it, the memory stays flagged with its reason, and its anchors still move to the new commit. A check that rewrites or retires it does so as it does today, and the new memory from a rewrite is active.
- AC9: Clearing the flag with the CLI's `keep`, or the author editing the memory's text, returns it to active, back in session start and scored without the penalty in search.


## Setup note

A local API with two users who can access one repo, a fake embedding and model provider so search ranks are fixed and a recheck answers "keep", and the MCP server pointed at that API (AC1–AC4). AC5 needs the MCP server pointed at an address nothing listens on, and one that accepts the request and never answers.

## Surfaces touched

- MCP server
- API: search ranking, the staleness check

## Cost and scale

None. A flag is one row update and at most one event row. The ranking change is arithmetic on results already fetched. No model or embedding call is added.
