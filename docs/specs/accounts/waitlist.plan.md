---
issue: https://github.com/aglowinthefield/impression/issues/177
budget_usd: 15
---

## Approach

A waitlist entry is a row keyed on the GitHub account id, with a state of `waiting`, `approved` or `removed`. Approval is a second way in beside `GITHUB_ALLOWED_ACCOUNTS`, and it admits the person, not an account the app is installed on.

`signInWithGithub` keeps its allowlist check first. When that check fails, it reads the person's entry by `user.id`:

`join` is one statement: `insert ... on conflict (github_id) do update set login = excluded.login, email = excluded.email returning state, joined_at, (xmax = 0) as inserted`. It never writes `state`, so it can't move an approved or removed entry back to waiting, and the refusal is chosen from what that statement returns, not from an earlier read (AC6):

- inserted: refuse with reason `waitlisted`.
- `waiting`: refuse with reason `waiting` and the join date.
- `removed`: refuse with reason `removed`.
- `approved`: with no installations, refuse with `needs_install` as an allowlisted login does today. Otherwise fall through to the existing name-clash check and mint the token.

`RepoAccess.load` already reads the `users` row, which holds `githubId`. Its allowlist re-check passes when an installation is on an allowed account, as now, or when the person's entry is `approved`. An approved person with no installations passes with an empty repo set rather than a forced sign-in. Removal then reaches existing tokens through the existing 10-minute cache and `ReauthRequired` (AC16).

The transitions live in one module with one function per event (`join`, `approve`, `remove`). Each is a single conditional `UPDATE ... WHERE state IN (...)` or `INSERT ... ON CONFLICT`, so no two callers can interleave a read and a write. The operator's commands call `approve` and `remove`; sign-in calls `join`.

The operator hears about joins through a Grafana alert on the `impression-pg` data source, like the webhook sweep alert, so no metric or notifier code is added. It fires while any entry is waiting, which is the condition the operator acts on, and resolves when the queue is empty.

Options it beat:

- Writing approvals into the allowlist (an `allowed_accounts` table that `allowed.has` reads): it would admit anyone who can use the approved person's installation, as the environment allowlist does, and it would follow the login, which a stranger can take after a rename.
- An explicit **Join** button on the refusal page: carrying the GitHub identity to a second request needs a signed cookie or a one-time ticket. The person already asked by signing in.
- A public form with an email field: needs spam protection, and the person still needs GitHub to use Impression.
- A Prometheus counter and alert on joins: adds code, and it alerts once per join instead of while someone is still waiting.

One task. The change is one table, one module, two call sites, an operator surface and copy, and none of it ships usefully alone.

## Data model and contracts

Migration `0025` adds, and changes nothing that exists:

```sql
create table waitlist (
  github_id   bigint primary key,
  login       text not null,
  state       text not null default 'waiting' check (state in ('waiting', 'approved', 'removed')),
  email       text,
  joined_at   timestamptz not null default now(),
  decided_at  timestamptz
);
create index waitlist_waiting on waitlist (joined_at) where state = 'waiting';
```

`email` is the public email from `GET /user`, null when hidden. `GithubUser` gains `email: string | null`, and `join` writes it on every sign-in alongside `login` (AC14).

`SignInResult`'s refusal reasons gain `waitlisted`, `waiting` (with `since: Date`) and `removed`. `refusal()` turns each into the browser page text and the device-flow `error` string; both callers already pass those through unchanged.

Transitions, each returning the entry's state before and after so callers can say "already approved":

- `join(db, { githubId, login, email })`: the upsert above, returning the entry.
- `approve(db, login)`: select the entries whose `lower(login)` matches. None: fail naming the login. More than one: fail listing their GitHub ids. One: `update ... set state = 'approved', decided_at = now() where github_id = $id and state in ('waiting', 'removed')`; zero rows updated means it was already approved.
- `remove(db, login)`: the same, from `waiting` or `approved` to `removed`.
- `isApproved(db, githubId)`: used by `RepoAccess.load`.

Login lookups compare lowercased, and `login` is updated on each sign-in, so the operator names the person by their current login while the key stays the account id (AC15). After a rename, an entry keeps the old login until that person signs in again, so two entries can match one login. Then `approve` and `remove` refuse and list both GitHub ids, and never update either.

Operator surface: `pnpm --filter @impression/api waitlist` with `list`, `approve <login>` and `remove <login>`, beside `token:create` and `owner:rename`, run on Fly through `fly ssh console`. `approve` prints the entry's email, or says there is none. No new route and no dashboard view.

Grafana: a rule `waitlist-waiting` in `ops/grafana/alerts.json`, group `accounts`, on `impression-pg`: `select count(*)::float as value from waitlist where state = 'waiting'`, threshold `> 0`, `noDataState: OK`, summary naming the command that lists the waitlist. Pushed with `ops/grafana/push.sh`.

## Invariants

- accounts/I1: holds. The waitlist stores no API token.
- accounts/I2: holds. The waitlist stores no GitHub token, and a refused sign-in discards the one it received (AC4).
- accounts/I3: exception: an `approved` waitlist entry is a second way in, for that person only, and the 10-minute re-check covers it the same way. The Self accepted it on 2026-12-04. t1 rewords I3 in the Persona to "only when the person can use an installation on an account in `GITHUB_ALLOWED_ACCOUNTS`, or their own waitlist entry is approved".
- accounts/I4: holds. An approved person goes through the same name-clash check before a token is minted.
- accounts/I5: holds. Approved people get GitHub sign-in tokens, which can't send the end-user header.
- accounts/I6: holds. Approved people go through the existing token path.
- accounts/I7: holds. The state check happens before any waitlist lookup, so a forged callback reaches no waitlist code.

## Tasks

- [ ] t1: Waitlist table and transitions, the sign-in and re-check changes, refusal messages, the `waitlist` command, the Grafana rule, the Get started copy, the README section, and the reworded accounts/I3. Criteria: AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8, AC9, AC10, AC11, AC12, AC13, AC14, AC15, AC16, AC17. Tests:
  - `packages/api/src/github-auth.test.ts`: refused sign-in joins and says so in the page and the device-flow error (AC1); repeat sign-in keeps one entry and updates the login (AC2); removed stays removed (AC3); no `users` row or token for waiting and removed people (AC4); allowlisted and existing refusals create no entry (AC5); approved with installation gets a token, someone who can use only the approved person's installation is waitlisted (AC12); approved without installation gets the install link (AC13); renamed account still signs in and a new account on the old login is waitlisted (AC15).
  - `packages/api/src/waitlist.test.ts`: parallel joins leave one row and one `waitlisted` reply; a join and an approval in both orders leave it approved, and a join after the approval answers as approved (AC6); listing order and fields (AC7); approve and remove from each state, repeats, unknown logins, and two entries on one login changing neither (AC8, AC9); an approval read by the next sign-in without a restart (AC10); the alert rule's SQL returns 1 with a waiting entry and 0 without (AC11).
  - `packages/api/src/repo-access.test.ts`: an approved person passes the re-check; after removal plus 10 minutes on the fake clock their token gets 401, and a removed person who also passes `GITHUB_ALLOWED_ACCOUNTS` keeps access (AC16).
  - `packages/web/src/App.test.tsx`, which renders the Get started page: the sign-in step's waitlist copy (AC17).
  - `packages/api/src/waitlist.test.ts`: the entry keeps the email from the fake `GET /user`, clears it when a later sign-in hides it, and `list` and `approve` print it (AC14). The AC1 test checks both message variants.
