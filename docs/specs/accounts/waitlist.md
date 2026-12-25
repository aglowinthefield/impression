---
domain: accounts
status: built
issues:
  - https://github.com/aglowinthefield/impression/issues/177
surfaces:
  - api
  - cli
  - web
  - ops
  - readme
---

## Goal

Someone who wants to try Impression and isn't on the allowlist hits a dead end today: sign-in tells them to ask the owner, and letting them in means editing `GITHUB_ALLOWED_ACCOUNTS` and restarting the server. With a waitlist, a refused GitHub sign-in puts that person on the waitlist, the operator hears about it, and the operator lets them in, or takes them out again, without a restart. The GitHub sign-in they already did is the request, so there is no form.

## Non-goals

- No sign-up form, and no email or name typed in by hand. Impression needs a GitHub account anyway, and sign-in gives the account without a spam-prone public form.
- No automatic approval, place in line, or cap on how many people get in. The operator decides each one.
- No approvals for organizations. An org still goes in `GITHUB_ALLOWED_ACCOUNTS`, which stays required and keeps working as it does now.
- No invitations before someone signs in. A person signs in once to join, then the operator approves them.
- No data deletion on removal. A removed person's sessions and memories stay, and deleting them is still a request by email.
- No faster cut-off than today's. Removal takes effect within the same 10 minutes as leaving `GITHUB_ALLOWED_ACCOUNTS`.
- No way to leave the waitlist from the page. Someone who wants off asks by email, as for data deletion.
- No change to how many installations sign-in reads. It reads a person's first 100, as today.

## Acceptance criteria

What a person sees when they sign in, in the browser or through the CLI:

```mermaid
flowchart TD
  A[Sign in with GitHub] --> B{Can use an installation on an account in GITHUB_ALLOWED_ACCOUNTS?}
  B -- yes --> N{Login already a token:create token's name?}
  N -- no --> T[Signed in, as today]
  N -- yes --> R[Told the name is used by an API token]
  B -- no --> C{Waitlist entry for this GitHub account?}
  C -- none --> D[Added as waiting. Told they joined the waitlist]
  C -- waiting --> E[Told they have been waiting since the join date]
  C -- removed --> F[Told they don't have access. Not added again]
  C -- approved --> G{Can use any installation of the app?}
  G -- no --> H[Told to install the app, with the link]
  G -- yes --> N
```

An entry's states:

```mermaid
stateDiagram-v2
  [*] --> waiting: refused sign-in
  waiting --> waiting: signs in again
  waiting --> approved: operator approves
  waiting --> removed: operator removes
  approved --> removed: operator removes
  removed --> approved: operator approves
  removed --> removed: signs in again
```

Joining:

- AC1: A GitHub sign-in, in the browser or through the CLI's device flow, by someone who can't use an installation on an account in `GITHUB_ALLOWED_ACCOUNTS` and has no waitlist entry, adds one entry in the waiting state. The entry holds their GitHub account id, their login and the time they joined. The browser page and the CLI error both say they joined the waitlist and how they'll hear back (AC14): by email if their GitHub email is public, and otherwise by signing in again later.
- AC2: A sign-in by someone already waiting changes nothing about the entry except its login, which becomes their current one. The refusal says they're on the waitlist and gives the date they joined.
- AC3: A sign-in by someone whose entry is removed is refused with a message that they don't have access and the contact address. The entry stays removed, and its login becomes their current one.
- AC4: A waitlist entry never holds a GitHub token. A refused sign-in mints no Impression token and creates or updates no `users` row.
- AC5: Someone who can use an installation on an account in `GITHUB_ALLOWED_ACCOUNTS` signs in as today, whatever their waitlist entry says, and a sign-in that passes that check never creates an entry. The install link for a login that is itself in `GITHUB_ALLOWED_ACCOUNTS` comes before the waitlist and doesn't create an entry either. The refusal for a login that is already the name of an unrevoked `token:create` token applies only to people who would otherwise get a token: those who pass that check, and approved people who can use an installation. Anyone else whose login matches gets the waitlist like any other stranger, and their refusal doesn't mention API tokens, so sign-in doesn't tell a stranger which token names exist ([#180](https://github.com/aglowinthefield/impression/issues/180)).
- AC6: Two refused sign-ins for one GitHub account at the same moment leave exactly one entry. A refused sign-in that runs at the same moment as an approval or removal of that account never sets the entry back to waiting. Each refusal's message matches the entry's state as the sign-in's own write left it, so it never says "joined" about an entry an approval had already moved.

The operator:

- AC7: The operator lists the waitlist: each entry's login, GitHub profile link, public GitHub email (or none), state, join time and the time of the last approve or remove. Waiting entries come first, oldest first.
- AC8: The operator approves an entry by login, from waiting or removed. Approving an approved entry changes nothing and says it's already approved. Approving a login with no entry fails with a message naming the login and creates nothing.
- AC9: The operator removes an entry by login, from waiting or approved. Removing a removed entry changes nothing and says so. A removed entry can be approved again.
- AC10: Approving and removing take effect without a restart or a change to any environment variable.
- AC11: The repo's Grafana alert rules hold a rule whose query is above zero while at least one entry is waiting and zero once none is. AC18 checks that it reaches the operator.

Getting in, and being removed:

- AC12: An approved person who can use at least one installation of the app, on any account, signs in in the browser and through the CLI and gets a token, as an allowlisted person does today. They reach the repos of every installation they can use. Approval admits only that person: someone else who can use the approved person's installation is still refused and waitlisted.
- AC13: An approved person who can use no installation of the app gets the existing message telling them to install the app, with its link, and no token.
- AC14: When the operator approves someone, they learn of it by a hand-written message from the operator to their public GitHub email, when they have one. The entry keeps the public email GitHub returned at the person's latest sign-in, empty when they hide it, and approving prints that email so the operator can write. Impression sends no email itself.
- AC15: Approval follows the GitHub account, not the login. An approved person who renames their GitHub login still signs in, and a different account that later takes their old login is waitlisted, not admitted.
- AC16: The first access re-check that starts after a removal answers 401 to every request with any of the removed person's tokens, unless they also pass `GITHUB_ALLOWED_ACCOUNTS` (AC5). Re-checks run at most 10 minutes apart per person, as when an account leaves `GITHUB_ALLOWED_ACCOUNTS` today. While GitHub is unreachable, the last answer stands, as today. Their memories and sessions stay.

Where people read about it:

- AC17: The Get started page's sign-in step says that signing in while not yet allowed puts you on the waitlist, instead of telling you to ask the person who invited you. The README's GitHub sign-in section explains the waitlist and how the operator lists, approves and removes.
- AC18 (after deploy): A sign-in to the production server with a GitHub account that isn't allowed adds a waiting entry and raises the AC11 alert at the operator's contact point within about 6 hours, the alert interval that lets the database go idle. Approving it lets that account sign in and finish `impression setup`.

## Setup note

AC1 to AC10 and AC12 to AC16 run in API tests against the test database with the fake GitHub client, using four accounts: one in `GITHUB_ALLOWED_ACCOUNTS`, one refused, one approved with an installation on their own account, and one who can use only the approved account's installation. AC6 runs two refused sign-ins in parallel, and a refused sign-in in parallel with an approval. AC15 renames an approved account in the fake client and gives its old login to a new account id. AC16 moves the fake clock past 10 minutes, once for a person approved only through the waitlist and once for one who also passes `GITHUB_ALLOWED_ACCOUNTS`. AC11 runs the rule's SQL against the test database with one waiting entry and with none. AC17's README part is settled by reading the diff. AC18 runs once after deploy with a second GitHub account that isn't allowed, and can double as the demo checklist's dry run as a stranger.

## Surfaces touched

- API: sign-in, the allowlist re-check, and a new waitlist table.
- CLI: none beyond the server's message, which `impression setup` and `impression login --github` already print.
- Web: the Get started page's copy. The refusal page is served by the API.
- Operator: a command on the server, run through `fly ssh console` like `token:create`.
- Ops: one Grafana alert rule.
- README.

## Cost and scale

No model calls and no new paid service. One small row per GitHub account that has been refused, so it grows with the number of people who try to sign in, not with use. A refused sign-in adds one lookup and at most one insert. The 10-minute access re-check adds one indexed lookup per person. The alert runs one count query on each Grafana evaluation.
