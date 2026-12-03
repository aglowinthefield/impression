---
domain: memories
status: approved
issues:
  - https://github.com/aglowinthefield/impression/issues/170
surfaces:
  - api
  - readme
---

## Goal

An agent that talks with many people, such as Silk's Rabbit, needs to remember each person separately. Today Impression keeps memories per signed-in principal, so one service token would pour every end user into one pool, and extraction only reads coding sessions. With this change, one token serves many end users: each request names the end user it is for, every memory stays private to that end user and that agent, extraction reads conversations, and the agent can forget an end user in one call. Silk runs its own instance of Impression for this.

## Non-goals

- No change to how coding agents use Impression. Requests without an end user behave as they do today.
- No Rabbit integration. Uploading Rabbit's conversations, reading memories into its prompt, and calling forget when a Silk account is deleted (including by the underage sweep) are work in silk-remix. Whether member data may live outside Silk's own database is Silk's decision; this spec assumes the dedicated instance.
- No memories that follow an end user across agents. Each agent keeps its own memories of a person.
- No dashboard for end users or for browsing their memories. The operator reads them through the API with the end-user header.
- No staleness check. Conversation memories have no code anchors to check.
- No dreaming for agent projects. Concepts per end user would cost a model call per person per run.
- No spend cap across all end users together. The instance's usage records show the total.

## Acceptance criteria

```mermaid
flowchart TD
  A[Conversation with an end user goes idle] --> B[Agent uploads it, naming the end user]
  B --> C{Stored before for this end user?}
  C -- yes --> D[Returns the stored copy and whether it was extracted]
  C -- no --> E[Stored as that end user's conversation]
  E --> F[Agent asks for extraction]
  D -- not extracted --> F
  F --> G{End user over their cap?}
  G -- yes --> H[402, conversation kept for later]
  G -- no --> I[Conversation rules extract memories once]
  I --> J[Memories private to that end user in that agent's project]
  J --> K[Next conversation: session start and search return them]
  K --> L[Forget: every row for that end user deleted]
```

End users:

- AC1: A request with the header `X-Impression-End-User: <id>` acts as that end user. What it stores is owned by `<token name>/<id>`, and it sees only that end user's own memories plus team memories. Two end users of one token never see each other's memories through session start, search, the memory list, or a fetch by id.
- AC2: An end-user id is 1 to 128 characters of letters, digits, `.`, `_`, `:` and `-`. Any other value, or an empty header, gets a 400 naming the header, and the request reads and writes nothing.
- AC3: A request without the header acts as the token, as today. Only tokens made with `token:create` may send the header; a token from GitHub sign-in that sends it gets a 403. `token:create` refuses a name containing `/`, so no token's own name can equal an end user's owner. A new token with the same name as a revoked one reaches the same end users' memories.
- AC4: A request with an end user can't create a team memory, move a memory to team scope, or edit, flag, clear, retire, undo or delete a team memory. It gets a 403 and nothing changes.

Agent projects:

- AC5: A project key that starts with `agent:`, such as `agent:rabbit`, names an agent. The project's name is the part after the prefix. Only tokens made with `token:create` can read or write an agent project. A token from GitHub sign-in gets a 404 when it uploads to or names one in a memory write, and session start and search return no memories from one, as for a repo it can't reach.
- AC6: A team memory in an agent project, written by a request without an end user, reaches every end user's session start and search in that project.

Extraction:

- AC7: A conversation uploaded to an agent project is extracted with the conversation instructions, not the coding ones. They keep what the end user said about themselves that will still hold next month: preferences, plans, circumstances, and corrections to the agent. With a stub model, the extraction call carries the conversation instructions, and a practice or anchor in the model's reply is dropped.
- AC8: Every memory extracted from an end user's conversation is owned by that end user, filed in the agent project the conversation was uploaded to, and private to them, whatever other projects the upload names. Extraction never writes a team memory or a user-scoped memory from one.
- AC9: A conversation for an agent project is always stored as a conversation, never as a coding session: an upload to an agent project that says otherwise gets a 400. A conversation sent again with the same text, for the same end user and agent, is stored once. Every upload response, new or repeated, carries the stored copy's extraction time, empty until it has been extracted. A stored conversation is extracted at most once, however often extraction is requested.
- AC10: A conversation whose extraction failed, or stopped midway for more than 15 minutes, is extracted when extraction is requested again. Nothing it extracted before the failure is written twice.
- AC11: An end user's extraction spend stops at $1 in total. A forget doesn't reset it, since usage records stay. Past it, extraction returns a 402 with the amount spent, and the conversation stays stored, unextracted.
- AC12: No dream runs for an agent project. The schedule never queues one, and a manual dream request for one gets a 400.
- AC19: The extraction response lists each memory the conversation saved or updated, with its id, text and confidence, and for an update, the id of the memory it replaced. Asking again for a conversation already extracted returns the same list, so the agent's own logs can show what each conversation taught it.

Forget:

- AC13: `DELETE /api/end-user` with the header deletes everything stored for that end user: their memories in every status with their anchors, events and serve records; their sessions and the proposals extracted from them; their ratings, settings, concepts, dream runs, eval turns and webhooks. It returns a count for each. Team memories and other end users' rows don't change.
- AC14: After a forget, no text from the end user's conversations or memories remains in the database. Usage records stay, holding the owner name, model and token counts, and no text. The in-memory request log keeps no request bodies.
- AC15: Forget without the header gets a 400. A second forget for the same end user returns 200 with every count at zero.
- AC16: An extraction for the end user that overlaps a forget either finishes before the forget deletes, so the forget removes what it wrote, or finds its conversation gone and writes nothing. After the forget commits, no row from that extraction remains.

Running an instance:

- AC17: The README has a section on running an instance for an agent's end users. It covers the token, the header, the `agent:` key, uploading a conversation and asking for its extraction, session start and search, forget, and keeping point-in-time restore on the database.
- AC18 (after deploy): The Silk instance's database keeps point-in-time restore for at least 7 days, and a restore to a branch at a time one day earlier holds the memories the instance had then.

## Setup note

AC1 to AC16 and AC19 run in API tests against the test database, with a `token:create` token, a GitHub-user token, two end-user ids and the stub model provider. AC10 uses a stub model that fails once, and a claim backdated past 15 minutes. AC16 runs a forget while an extraction is paused inside its write transaction, and again while one is paused before it. AC18 runs once on the Silk instance after it is deployed: restore its Neon database to a branch at a time one day back, and count memories there against the instance's own count for that time.

## Surfaces touched

- API
- README

## Cost and scale

Each conversation costs one extraction call plus the reconcile step's embedding and model calls for each memory it keeps, the same as a coding session. On Haiku a short conversation is a fraction of a cent. The per-end-user cap in AC11 bounds what any one person can cost. Session start makes no model call; search makes one embedding call per query.

Storage is a few dozen memories per end user. Session start filters by owner and project through an index, so it stays fast at any number of end users. Search ranks vectors before it filters by owner, so with many thousands of end users a search can return fewer matches than exist; the agent should use session start as its main read. Each memory served adds a serve record, so serve records grow with conversation turns.
