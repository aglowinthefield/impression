---
domain: accounts
owner: aglowinthefield
status: confirmed
---

## Scope

Who may use a server and how they prove it: GitHub sign-in in the browser and through the CLI's device flow, the allowlist, the waitlist, API tokens and their revocation, the end-user header, and the per-person repo list that decides which projects someone reaches. What a person can see inside a project they reach belongs to memories (`memories/I2`); this domain decides whether they reach it at all.

## Invariants

What this domain refuses. Each id is written in full as `accounts/I1` elsewhere. Ids are permanent; a retired invariant keeps its id out of use.

| Id | Rule | Sources |
|---|---|---|
| I1 | The server stores an API token only as its SHA-256 hash, and shows the plaintext once, to whoever created it. A database read must not hand out working tokens. | [auth.ts](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/auth.ts#L25)<br>[schema.ts](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/db/schema.ts#L285) |
| I2 | GitHub user and refresh tokens are stored only sealed with a key derived from the client secret, and a refresh GitHub answers with an `error` clears both. | [github-auth.ts](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/github-auth.ts#L158)<br>[repo-access.ts](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/repo-access.ts#L75) |
| I3 | A GitHub sign-in mints a token only when the person can use an installation on an account in `GITHUB_ALLOWED_ACCOUNTS`, or their own waitlist entry is approved. The server checks it again at least every 10 minutes per person while GitHub answers, and a person who no longer passes gets 401 on every request. | [github-auth.ts](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/github-auth.ts#L119)<br>[repo-access.ts](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/repo-access.ts#L97)<br>[waitlist.ts](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/waitlist.ts#L40) |
| I4 | Sign-in refuses a GitHub login that, ignoring case, another GitHub account has signed in with, that names a `token:create` token, revoked or not, or that has data under it. An account that signed in under the login before keeps it, once no such token is active. A name is the owner of what was written under it, so the login would see that data. `api_tokens` rows are the record of used names and are never deleted. | [github-auth.ts](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/github-auth.ts#L57) |
| I5 | Only `token:create` tokens may send `X-Impression-End-User`. A GitHub sign-in token that sends it gets 403, since a login matching a token's name would otherwise reach that token's end users. | [auth.ts](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/auth.ts#L129) |
| I6 | A browser sign-in revokes that person's earlier browser tokens and keeps their CLI tokens, so setting up a second machine through the CLI never signs another machine out. | [github-auth.ts](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/github-auth.ts#L185) |
| I7 | The browser sign-in callback accepts a code only with a `state` that matches the cookie set when sign-in started, and clears that cookie either way. | [github-auth.ts](https://github.com/aglowinthefield/impression/blob/main/packages/api/src/github-auth.ts#L289) |

## Proposed invariants

- `token:create` doesn't check a new name against GitHub logins that have signed in (`packages/api/src/token-cli.ts:12`). I4 guards only the sign-in side, so a token created later with a person's login writes as that person. Today only the operator can run `token:create`, and its tokens are admin anyway.
- When GitHub is down, a person keeps the repo list from their last successful check rather than being locked out (`packages/api/src/repo-access.ts:54`). A revocation made during the outage takes effect only once GitHub answers again, with no maximum age on the cached answer.
- A refresh that GitHub answers with a non-2xx status throws a plain error, not `GithubAuthError` (`packages/api/src/github.ts:75`), so it keeps the stored tokens and the next check tries again. Only an `error` field in a 2xx answer clears them.
- Sign-in and the re-check read only a person's first 100 installations (`packages/api/src/github.ts:159`).

## Standing questions

- Who can reach this, and does anything let one person act as, or see the data of, another?
- How long after access is taken away does it stop working, and does anything make that longer?
- What does someone who is refused see, and can they act on it without asking the operator?

## Cost model

No model calls. Each person costs one GitHub installations call plus one repos call per installation at most every 10 minutes, and a token refresh about every 8 hours. A re-check that the allowlist doesn't pass adds one primary-key lookup in `waitlist`, and a refused sign-in adds one upsert there.

## Key files

- `packages/api/src/github-auth.ts`: browser and device-flow sign-in, and the refusal messages.
- `packages/api/src/repo-access.ts`: the per-person repo list, its 10-minute cache, and the allowlist re-check.
- `packages/api/src/auth.ts`: `requireAuth`, token creation, and the end-user header.
- `packages/api/src/tokens.ts`: listing and revoking tokens.
- `packages/api/src/waitlist.ts`: waitlist entries and their transitions (`join`, `approve`, `remove`), and the operator's `waitlist` command.
- `packages/api/src/config.ts`: `GITHUB_ALLOWED_ACCOUNTS` and the rest of the GitHub settings.
- `packages/cli/src/github-login.ts`, `packages/cli/src/setup-cli.ts`: the CLI side of sign-in.
- `packages/web/src/App.tsx` (login), `packages/web/src/Start.tsx` (Get started page).

## Recent decisions

The decision log lives in the vault: `Impression/Decisions.md`. The original design is `Impression/Old specs/GitHub sign-in and per-repo access.md`.

- A GitHub App, not an OAuth App, so Impression reads repo names and visibility and never needs write access to code.

## How to run things here

`pnpm lint && pnpm typecheck && pnpm test` from the root; API tests start the compose Postgres, so Docker must be running. Sign-in tests use a fake GitHub client (`packages/api/src/github-auth.test.ts`, `packages/api/src/repo-access.test.ts`). `pnpm --filter @impression/api token:create <name>` makes an admin token; on Fly run it through `fly ssh console`.
