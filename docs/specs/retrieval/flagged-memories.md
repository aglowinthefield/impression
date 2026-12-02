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
- Changing the dashboard. Its review list already shows flagged memories.

## Acceptance criteria

What happens to a memory once it can be flagged. The criteria below are authoritative; the diagram only illustrates them.

```mermaid
stateDiagram-v2
  [*] --> active
  active --> possibly_stale: agent or person flags
  possibly_stale --> possibly_stale: flagged again (new reason), or check keeps it
  possibly_stale --> active: person clears the flag or edits the text
  possibly_stale --> superseded: check rewrites it, or a new memory replaces it
  possibly_stale --> retired: check or person retires it
  active --> superseded
  active --> retired
```

- AC1: The MCP server offers a `flag` tool beside `search` and `add`. It takes the memory's id, as search shows it in brackets, and a reason of 1 to 1000 characters. Its description tells the agent to use it when the code or the person contradicts a memory it was given, to say what contradicts it, and to save the correct fact with `add` when it knows it.
- AC2: Flagging a visible memory that is active sets its status to possibly stale with the given reason, logs one `flagged` event, and the tool answers `Flagged. It stays visible with a warning and ranks lower until someone clears it. [<id>]`. This works for any memory the caller can see, including project memories another person wrote.
- AC3: Flagging a memory that is already flagged replaces its reason with the new one and logs no second event. Two agents flagging one memory at once leave it flagged with one of the two reasons and one `flagged` event in all.
- AC4: Flagging an id that doesn't exist, isn't a memory the caller can see, or isn't a valid id answers an error naming the problem and changes nothing. Flagging a superseded or retired memory answers an error saying it can't be flagged and changes nothing.
- AC5: When the API is down, slow or the caller isn't signed in, the tool answers an error and the agent's session carries on (agents/I1).
- AC6: In search, a flagged memory scores half of what an active memory with the same vector and full-text ranks scores, before results are cut to the limit. So a flagged memory that matched as well as an active one ranks below it, and one that matched far better can still rank above it. It keeps its warning. This holds for every search: the MCP `search` tool, the per-prompt search, and the dashboard.
- AC7: The per-prompt search [NEEDS CLARIFICATION: leaves flagged memories out?]
  > **Open:** should the per-prompt search leave flagged memories out entirely, as session start does, or only rank them lower like every other search? Leaving them out follows retrieval/I3 (a wrong memory injected into a prompt costs more than a missed one) and changes the wording of retrieval/I2. Ranking them lower keeps a flagged memory reachable when nothing better matches.
- AC8: When the staleness check rechecks a flagged memory and keeps it, the memory stays flagged with its reason, and its anchors still move to the new commit. A check that rewrites or retires it does so as it does today, and the new memory from a rewrite is active.
- AC9: A person clearing the flag (keep in the dashboard or CLI), or editing the memory's text, returns it to active and to full rank in search.


## Setup note

A local API with two users who share a project, a fake embedding and model provider so search ranks are fixed and a recheck answers "keep", and the MCP server pointed at that API (AC1–AC4). AC5 needs the MCP server pointed at an address nothing listens on.

## Surfaces touched

- MCP server
- API: search ranking, the staleness check

## Cost and scale

None. A flag is one row update and at most one event row. The ranking change is arithmetic on results already fetched. No model or embedding call is added.
