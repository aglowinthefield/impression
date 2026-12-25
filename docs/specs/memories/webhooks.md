---
domain: memories
status: built
issues:
  - https://github.com/aglowinthefield/impression/issues/114
surfaces:
  - web
  - api
  - worker
---

## Goal

Other tools can react when a person's memories change. A person registers an HTTPS URL in Settings, picks which changes it hears about, and Impression POSTs each change there, signed with that webhook's secret and retried until the receiver accepts it or the retries run out. A team chat can announce a new rule, and a notes vault can mirror memories, without polling.

## Non-goals

- Replaying changes made before a webhook existed, or while it was disabled.
- A delivery order. Receivers get the memory's current state and its `updatedAt`, so they converge without one.
- Exactly-once delivery. A receiver can get a delivery twice and drops the repeat by its `webhook-id`.
- Changes that record no activity today: tag or path-only edits, scope changes, owner renames, merges that add no text. A mirror's tags can lag until the memory's next change.
- Staleness flags and clears, and the check's "kept" verdict. They change neither a memory's text nor whether it is live.
- Fixed outbound IP addresses for receivers to allowlist.
- Any model call. Webhooks cost no tokens.

## Acceptance criteria

How one change reaches a receiver. The criteria below are authoritative; the diagram only illustrates them.

```mermaid
flowchart LR
  change["A memory changes<br/>(or is hard-deleted)"] --> map{"Maps to an event?<br/>AC4"}
  map -- "no: kept, flagged,<br/>tags, scope" --> none["Nothing sent"]
  map -- yes --> match{"For each webhook:<br/>owner owns it, enabled,<br/>picked the event,<br/>project matches? AC3"}
  match -- no --> none
  match -- yes --> queued["Delivery queued,<br/>same transaction AC11"]
  queued --> post["Signed POST AC5<br/>address checked AC7"]
  post -- "2xx in 10 s" --> done["Delivered"]
  post -- "anything else" --> retry{"8 attempts<br/>used? AC6"}
  retry -- no --> post
  retry -- yes --> failed["Failed; webhook may<br/>disable itself AC8"]
```

- AC1: A signed-in person can add a webhook in Settings with an `https` URL, one or more of the events `saved`, `updated`, `retired`, `superseded`, `deleted`, and optionally one of their projects. The response to creating it, and to rotating its secret, shows the signing secret; no other response ever contains it.
- AC2: Adding a webhook is refused, with a message that says why, when its URL is not `https`, holds a username or password, names a `.internal` or `.flycast` host, or resolves to a loopback, private, link-local, carrier-grade NAT, benchmarking, multicast, unspecified or broadcast address (IPv4, IPv6, and IPv4 embedded in IPv6). A person's sixth webhook is refused; the limit is 5.
- AC3: When a memory changes, a delivery goes to each enabled webhook that picked the change's event, whose owner owns the memory, and whose project is the memory's project or unset. A webhook with a project never gets practices. No other webhook gets the change: a team memory a teammate owns never reaches your webhooks, even in a repo you can access.
- AC4: Changes map to events like this, and no other change sends anything:

  | Change | Event | `memory` | `related` |
  |---|---|---|---|
  | Extraction or a person saves a new memory | `saved` | the new memory | none |
  | Extraction merges new text in, or a person edits the text | `updated` | the memory | none |
  | A new memory supersedes old ones | `superseded` | the new memory | the replaced memories |
  | The staleness check rewrites a memory | `superseded` | the replacement | the old memory |
  | The check, a person, or a backfill undo retires a memory | `retired` | the memory | none |
  | Undo of a save or a supersede | `retired` | the memory retired | the memories restored |
  | Undo of a retire, rewrite, merge or edit | `updated` | the memory restored | any memory retired by the undo |
  | Its owner hard-deletes a memory | `deleted` | the id only | none |

  Changes a backfill makes are sent like any other, with `source` set to `backfill` in the payload.
- AC5: Each delivery is a POST with a JSON body `{ type, timestamp, data }`. `type` is `memory.<event>`, `timestamp` is when the change happened, and `data` holds `event` (`id`, `kind`, `actor`, `reason`, and `sessionId`, `source` and `undoes` when present), `memory` and `related` as the memory API returns them, read when the attempt is sent, and `previous`, the text before the change, for `updated`, left out when the memory was then outside what the webhook may get, or the change doesn't record where it was. A `deleted` delivery's `event` holds only `kind: "deleted"` and `actor: "person"`, and its `memory` only `id`: no text of a deleted memory leaves after the delete. It carries the Standard Webhooks headers `webhook-id`, `webhook-timestamp` and `webhook-signature`, and the signature verifies against the webhook's secret with a Standard Webhooks library. `webhook-id` is the same on every attempt of one delivery.
- AC6: An attempt succeeds when the receiver answers 2xx within 10 seconds. Any other status, a timeout, a refused connection, or a redirect (which is not followed) fails the attempt. A failed delivery is tried again at about 30 s, 2 min, 10 min, 30 min, 2 h, 8 h and 24 h after the first attempt, give or take jitter; after its 8th failed attempt it is marked failed and never tried again.
- AC7: At send time, an attempt whose host resolves to an address AC2 refuses does not connect, and fails with an error naming the blocked address. A host that passed registration and later points at a private address reaches nothing.
- AC8: When a delivery is marked failed and no delivery to that webhook has succeeded since the failed one was created, the webhook is disabled and its waiting deliveries are cancelled. Re-enabling it sends only changes made after it was re-enabled.
- AC9: Settings lists each webhook with its URL's host (never the full URL), its events, its project, whether it is enabled (and why not, when disabled), when it last succeeded, and its last response status and error. Each has Send test, which POSTs a signed `webhook.test` event and shows the result; Disable or Enable; Rotate secret; and Delete.
- AC10: A webhook's URL and secret are not stored in plain text, and the full URL appears in no log line and in no response after the one that created it.
- AC11: A memory change and its deliveries commit together. A change that rolls back sends nothing, and a committed change has a delivery for every webhook AC3 picks, even one that commits after changes that started later than it.
- AC12: With two API processes running at once, one delivery is never being sent by both; each attempt is one POST.
- AC13: A process that dies mid-attempt leaves the delivery to be tried again after its lease runs out, with the same `webhook-id`, and that attempt counts toward the 8.
- AC14: Deleting or disabling a webhook cancels its waiting deliveries. An attempt already under way finishes and is not retried. On a disabled webhook its result is recorded; a deleted webhook's deliveries, and that result, go with it.
- AC15: Hard-deleting a memory drops its other unsent deliveries, so none of them is sent afterwards, and queues one `deleted` delivery for each webhook AC3 picks, in the same transaction as the delete.
- AC16: Renaming an owner keeps their webhooks with them.
- AC17: Finished deliveries (delivered, failed or cancelled) older than 30 days are removed.
- AC18: Delivery attempts are counted in the API's metrics by outcome. An alert fires when a waiting delivery is more than 15 minutes past the time it was due.
- AC19 (after deploy): Within a day of the deploy, a webhook Tom registers in prod receives a `webhook.test` event and one real memory change, and both signatures verify.

## Setup note

AC1 to AC18 run against the compose Postgres with a local HTTPS receiver; the tests allow private addresses for that receiver, and production can't. AC12 and AC13 need two workers on one database. AC19 needs a public receiver (webhook.site or a small endpoint) registered under Tom's prod account, checked within a day of the deploy.

## Surfaces touched

- Web: a Webhooks section in Settings.
- API: webhook routes under Settings.
- Worker: the in-process delivery sweep.

## Cost and scale

No model calls. Each delivery is one claim, one read of the event and its memories, one POST of at most 10 seconds and one update. At 10 active people with 2 webhooks and 300 changes a week each, that is about 6,000 deliveries a week, roughly one a minute. A 500-memory backfill drains within minutes at the sweep's caps. Rows are kept 30 days, so the table holds about 25,000 rows at that scale. A person with no webhooks adds one indexed lookup that returns nothing to each memory change.
