---
issue: https://github.com/aglowinthefield/impression/issues/114
budget_usd: 30
---

## Approach

Deliveries come from an outbox written inside `logEvent`'s transaction. `logEvent` already runs on the transaction of every memory change it records, so one more `INSERT … SELECT` there adds a `webhook_deliveries` row for each webhook AC3 picks, and a delivery exists exactly when its change commits (AC11). "Delivery reads from `memory_events`" means each delivery row points at the event that caused it and builds its payload from that event.

It beat two options:
- **A cursor over `memory_events` `(created_at, id)`.** `created_at` is the transaction's start time, so a long extraction or backfill that commits late lands behind the cursor and is skipped. Each webhook would also need its own cursor and a lock across machines.
- **A bigserial on `memory_events`.** Sequence values are handed out at insert, not commit, so it skips late commits the same way, and it changes the busiest table.

A sweep in the API process sends the deliveries, as `dream-schedule` does, every 15 seconds, unref'd, with a busy guard. Each of its 4 workers claims one due row with `FOR UPDATE SKIP LOCKED` just before sending it, sets a lease and counts the attempt in that claim, then commits before the POST. So no transaction stays open across HTTP, two machines never send one row at once (AC12), and a crash still uses up an attempt (AC13). Caps per sweep: 50 attempts, 10 per webhook.

The payload is built when the attempt is sent, from the event row and the memories' current state through `toDto`. A retry then sends what is true now, which is what lets receivers converge without an ordering promise.

Signing follows Standard Webhooks (HMAC-SHA256 over `id.timestamp.body`, `v1,` base64), which receivers already have libraries for and which needs only `node:crypto`. It beat a GitHub-style `sha256=` over the body alone, which has no replay protection, and asymmetric signing, which this doesn't need.

Sends go through `node:https.request` with a custom `lookup` that checks every resolved address before connecting (AC7), so DNS rebinding reaches nothing and no new dependency comes in. Redirects are never followed. The address check is a pure function with many cases, so it gets unit tests. Everything else is tested through the HTTP API against a local receiver. Only tests allow private addresses, through a constructor option, never an environment variable.

Two tasks, because t1 is tested end to end through the API and can ship dark (no route is reachable from the UI until t2), while t2 is tested in the web suite against t1's routes. Splitting the address guard or the worker out of t1 would make tasks that can't be tested from the outside alone.

## Data model and contracts

Migration (additive):
- Enums `webhook_state` (`active`, `disabled`) and `webhook_delivery_state` (`pending`, `sending`, `delivered`, `failed`, `cancelled`).
- `webhooks`: `id uuid`, `owner text`, `url_sealed text`, `url_host text`, `secret_sealed text`, `events text[]`, `project_id uuid null` (FK projects, cascade), `state`, `disabled_reason text null` (`failing`, `by_you`, `secret_unreadable`), `last_success_at`, `last_failure_at`, `last_status int null`, `last_error text null`, `created_at`. Index on `(owner, state)`.
- `webhook_deliveries`: `id uuid` (the `webhook-id`), `webhook_id` (FK, cascade), `event_id` (FK `memory_events`, cascade, so a hard delete drops unsent deliveries, AC15; null for `deleted`), `memory_id uuid null` (no FK; set only for `deleted`, since the memory row and its events are gone), `type text`, `state`, `attempts int`, `next_attempt_at`, `lease_until null`, `last_status`, `last_error`, `created_at`, `finished_at null`. Partial index on `(next_attempt_at)` where state is `pending` or `sending`.

Delivery state machine. `nextDelivery` is its model, with a test that every state is reachable, and decides a finished attempt's next state. Claim, expiry and stop are guarded SQL updates that follow it, each with its guard below. The list under the diagram is authoritative.

```mermaid
stateDiagram-v2
  [*] --> pending: change commits
  pending --> sending: a free worker claims it (attempts + 1, lease)
  sending --> sending: owner check passes, lease renewed, POST
  sending --> sending: lease ran out, another sweep reclaims it (attempts + 1)
  sending --> delivered: 2xx, stopped or not
  sending --> pending: failed or erred before the POST, attempts < 8, not stopped
  sending --> failed: failed, erred, or lease ran out, at attempts = 8
  sending --> cancelled: failed or lease ran out while stopped, or webhook not active
  pending --> cancelled: webhook disabled or deleted
  delivered --> [*]: pruned after 30 days
  failed --> [*]: pruned after 30 days
  cancelled --> [*]: pruned after 30 days
  note right of sending
    stopped is set when the webhook is disabled mid-send
  end note
```

- Guarded SQL updates, outside `nextDelivery`:
  - Claim: due row to `sending`, attempts + 1, if attempts < 8, not stopped, webhook active. 50 a sweep.
  - Expiry, lease run out: `sending` to `failed` if attempts = 8, not stopped, webhook active; to `cancelled` if stopped or webhook not active; also `pending` of an inactive webhook to `cancelled`. 100 of each a sweep.
  - Stop (disabling): that webhook's `pending` to `cancelled`, its `sending` marked stopped.
  - Stand-down: `sending` with the claim's attempts count to `cancelled`, if stopped or webhook not active.
- Time bound: one 10 s timer covers a whole attempt, DNS lookup, connect, TLS, request write and response headers (the body is never read), and the owner check renews the lease to 40 s first. So a POST can't outlive its lease unless the process stalls 30 s or more; such a stall can overlap a reclaimed attempt, and receivers drop repeats by `webhook-id`.
- Claim: each of a sweep's 4 workers claims one due row only when it is free to send it, so a lease starts just before its own POST. The claim counts the attempt and sets a 40 s lease (the 10 s timeout and 30 s to record). Caps per sweep: 50 attempts, 10 per webhook. A due row is `pending` past `next_attempt_at`, or `sending` with its lease run out, attempts < 8 and not stopped.
- Owner check, just before the POST: the row is still `sending` with the claim's attempts count (the claim's token), not stopped, and its webhook is active. It then renews the lease past the timeout. If the check fails, nothing is sent: a stopped row or inactive webhook is cancelled, a row another sweep took is left to it. Only the owner records a result.
- `sending → delivered` on 2xx; `sending → pending` on failure with attempts < 8 (next time from AC6's schedule, ±20 % jitter); `sending → failed` at 8, which may disable the webhook (below), in the transaction that marks it failed, after a normal finish or an expired lease alike.
- Every claim uses up an attempt. An error before the POST (the payload can't be read, say) is recorded as a failed attempt with its error and follows the same schedule, so an error that keeps recurring still fails the row at 8. Only a claim that stands down records nothing: another sweep took the row, which counted its own attempt, or the row is gone. A crash leaves the lease to run out: the next sweep reclaims the row with the attempt counted (AC13) and counts the outcome `expired`, fails it if that was the 8th, or cancels it if stopped.
- Disabling the webhook cancels `pending` rows and marks `sending` rows stopped (AC14). Deleting it cascades its rows away; an attempt under way finishes and its result is only counted in the metrics. A stopped row is never retried, even if the webhook is enabled again first: a 2xx answer makes it `delivered`, since the receiver got it, and any other result, or its lease running out, makes it `cancelled`.
- Hard delete: the sender holds a shared session advisory lock on each memory it reads (`webhook-memory:<id>`), from before it reads them until its POST ends, on one connection per send. The hard delete takes the same lock exclusive in its transaction before deleting, so it waits for POSTs under way, and a POST that starts after it commits reads the memory gone. It then queues the `deleted` deliveries before it deletes the row, so it locks webhooks before delivery rows, the order deleting a webhook takes them in.
- Never: a delivery for a memory its webhook's owner doesn't own; attempts above 8; two leases on one row. Eventually: every row is `delivered`, `failed` or `cancelled`, within 8 claims, since every claim counts one attempt; a stopped row never goes back to `pending`.

Webhook state: `active ↔ disabled`. Auto-disable (`failing`, AC8) happens in the same transaction that marks a delivery `failed`, when `last_success_at` is older than that delivery's `created_at`. An unreadable secret or URL (the GitHub client secret was rotated) disables it with `secret_unreadable`. Enabling sets `active` and nothing is replayed.

Event mapping lives in `events.ts`, beside `logEvent`, from AC4's table: `extracted`, `added` → saved; `merged`, `edited` → updated; `superseded`, `rewritten` → superseded; `retired` → retired; `undone` by `detail.kind` (`extracted`, `added`, `superseded` → retired; `retired`, `rewritten`, `merged`, `edited` → updated); `kept`, `flagged`, `cleared` → none. A rewrite logs on the old memory; its `memory` is `detail.replacement`. `related` is every other memory whose status changed in the same change, read from the event's detail (`replaced`, `replacement`). For `undone`, the undo route sets `undoes` after `logEvent` returns, so the fan-out maps by `detail.kind` alone and the sender reads `related` from the undone event when it builds the payload. Hard delete records no event (its events cascade away with the row), so the hard-delete route runs the same fan-out itself, in its transaction, with the memory's owner, project and the `deleted` type, writing `memory_id` instead of `event_id`. Its payload is built from that row alone. The fan-out insert reads only the `webhooks` table, matching owner, state, event and project, so bad webhook data can't fail it and roll back the memory change.

Payload: `{ type: "memory.saved" | "memory.updated" | "memory.retired" | "memory.superseded" | "memory.deleted" | "webhook.test", timestamp, data: { event: { id, kind, actor, reason, sessionId?, source?, undoes? }, memory, related, previous? } }`. `source` is the session's `hook` or `backfill`; backfill changes are delivered like any other. For `memory.deleted`, `data` is `{ event: { kind: "deleted", actor: "person" }, memory: { id }, related: [] }`. Anchors are left out.

Secrets: `whsec_` and 32 random bytes, base64. URL and secret are sealed with `tokenCipher`, which gains a context parameter so webhooks use their own HKDF context (`webhooks`) rather than `github-user-tokens`. Without GitHub sign-in configured there is no key, so the webhook routes answer 404 and Settings hides the section. Only `url_host` is stored in plain text; logs carry delivery and webhook ids, never the URL.

Routes under `/settings/webhooks`, owner-only:
- `GET /` lists the caller's webhooks (no secret, no URL, just `host`).
- `POST /` `{ url, events, project? }` creates one, returns it with `secret`. 400 for AC2 refusals with a reason; 409 at the limit of 5.
- `PATCH /:id` `{ events?, project?, enabled? }`.
- `POST /:id/rotate` returns the new `secret`.
- `POST /:id/test` sends a `webhook.test` delivery now and returns `{ status, error }`.
- `DELETE /:id`.

`renameOwner` also moves `webhooks.owner` (AC16).

Pruning runs in the sweep: delete finished rows older than 30 days, 1,000 per sweep.

Observability: counters `impression_webhook_deliveries_total{outcome}` (`delivered`, `retry`, `failed`, `cancelled`, `blocked`, `expired` for a crashed attempt whose lease ran out) and `impression_webhook_sweeps_total{result}` on the existing metrics class. One alert in `ops/grafana/alerts.json`, querying Postgres: a `pending` delivery whose `next_attempt_at` is more than 15 minutes old, which means the sweep has stalled. A person's failing URL is theirs to fix and has no alert.

## Invariants

- memories/I1: holds. Payloads carry only stored memory text, which was scrubbed before it was stored. A `deleted` payload carries no text.
- memories/I2: holds. A webhook gets only its owner's own memories, and only ones in a project the owner picked or any of theirs; ownership is checked when the delivery row is written, and every event on an owner's memory comes from a request that already had access.
- memories/I3: holds. Nothing deletes a memory; pruning deletes delivery rows only.
- memories/I4: holds. Webhooks read memories and never write them.
- memories/I5: holds. No memory automation waits on a webhook. A disabled webhook needs a person to re-enable it, but memories stay right without that.
- memories/I6: holds. Concepts and dreaming are untouched.
- memories/I7: holds. Extraction is unchanged.
- memories/I8: holds. No model calls.
- memories/I9: holds. Webhooks log no serves.

## Tasks

- [ ] t1: Webhooks API and delivery. Migration; fan-out in `logEvent` with the event mapping; the sweep with claim, lease, retries, auto-disable and pruning; Standard Webhooks signing; the address guard at registration and connect; `/settings/webhooks` routes; `tokenCipher` context; `renameOwner`; metrics and the stalled-sweep alert. API tests against a local receiver for each AC4 row and the excluded kinds, a rolled-back change, a late commit, two sweeps on one database, a crash mid-attempt, the retry cap and auto-disable, delete and disable mid-flight, hard delete (older unsent deliveries dropped, one `deleted` delivery sent with the id only, project filter applied), a backfill change delivered with `source: backfill`, and a teammate's team memory reaching no other webhook; unit tests for the address check and the state transitions. Criteria: AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8, AC10, AC11, AC12, AC13, AC14, AC15, AC16, AC17, AC18
- [ ] t2: Webhooks section in Settings: add with URL, events and project, the secret shown once, the list with host, state, last success, last status and error, and Send test, Disable/Enable, Rotate secret and Delete. Web tests against t1's routes. A changeset (minor). after: t1. Criteria: AC1, AC9
