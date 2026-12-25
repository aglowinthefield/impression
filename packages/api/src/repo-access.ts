import { eq } from "drizzle-orm";
import type { GithubConfig } from "./config.js";
import type { Db } from "./db/client.js";
import { users } from "./db/schema.js";
import { GithubAuthError, type GithubClient } from "./github.js";
import { availableRepos, type Repos, settleRepos } from "./repo-bindings.js";
import { tokenCipher } from "./token-cipher.js";
import { isApproved } from "./waitlist.js";

/** The person's GitHub session is gone, or neither the allowlist nor the waitlist lets them in. They have to sign in again. */
export class ReauthRequired extends Error {}

/** Project keys for a GitHub repo, lowercased because GitHub names are case-insensitive. */
export const repoKey = (fullName: string) =>
  `github.com/${fullName}`.toLowerCase();

/** How long after one forced refresh a person has to wait for the next. */
const FRESH_EVERY_MS = 10_000;

export class RefreshTooSoon extends Error {}
class SettlementFailed extends Error {}

/** A transfer mid-pagination can return two names for an id, or two ids
 * for a name. Never let installation order choose one. */
function unambiguous(entries: { id: number; name: string }[]) {
  const names = new Map<number, string>();
  const ids = new Map<string, number>();
  const badNames = new Set<string>();
  const badIds = new Set<number>();
  for (const { id, name } of entries) {
    const key = repoKey(name);
    if (
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      !/^[^/]+\/[^/]+$/.test(name) ||
      (ids.has(key) && ids.get(key) !== id)
    )
      badNames.add(key);
    if (names.has(id) && names.get(id) !== key) badIds.add(id);
    names.set(id, key);
    ids.set(key, id);
  }
  for (const [key, id] of ids)
    if (badNames.has(key) || badIds.has(id)) ids.delete(key);
  return ids;
}

/**
 * Which repos a signed-in person can reach, from GitHub, cached per user. The
 * cache keeps the prompt hook fast, at the cost of revocation lagging by up to `ttlMs`.
 */
export class RepoAccess {
  private cache = new Map<string, { at: number; repos: Repos }>();
  private inflight = new Map<string, Promise<Repos>>();
  /** When each person last forced a refresh, whether or not it worked. */
  private forcedAt = new Map<string, number>();
  private cipher;
  private ttlMs: number;
  private now: () => number;

  constructor(
    private db: Db,
    private github: GithubClient,
    private cfg: Pick<GithubConfig, "clientSecret" | "allowedAccounts">,
    opts: { ttlMs?: number; now?: () => number } = {},
  ) {
    this.cipher = tokenCipher(cfg.clientSecret);
    this.ttlMs = opts.ttlMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  /** Throws ReauthRequired when the person must sign in again, or another error if GitHub is unreachable and nothing is cached. */
  async reposFor(userId: string): Promise<Repos> {
    const hit = this.cache.get(userId);
    if (hit && this.now() - hit.at < this.ttlMs)
      return availableRepos(this.db, hit.repos);
    try {
      return await this.loadOnce(userId);
    } catch (err) {
      // GitHub is down or slow: the last known set beats locking everyone out.
      if (
        hit &&
        !(err instanceof ReauthRequired) &&
        !(err instanceof SettlementFailed)
      )
        return availableRepos(this.db, hit.repos);
      throw err;
    }
  }

  /**
   * As `reposFor`, but always asks GitHub, and throws when it can't answer. Refuses
   * within 10 s of the last call, and while a lookup runs, whose answer may be older
   * than this call. The cache stays for the person's other requests, unless they have
   * to sign in again.
   */
  async freshReposFor(userId: string): Promise<Repos> {
    const last = this.forcedAt.get(userId) ?? -Infinity;
    if (this.inflight.has(userId) || this.now() - last < FRESH_EVERY_MS)
      throw new RefreshTooSoon("asked GitHub a moment ago, try again in 10 s");
    this.forcedAt.set(userId, this.now());
    return this.loadOnce(userId);
  }

  /** Joins a load that is already running: GitHub's refresh tokens work only once. */
  private loadOnce(userId: string): Promise<Repos> {
    let p = this.inflight.get(userId);
    if (!p) {
      p = this.load(userId)
        .catch((err) => {
          if (err instanceof ReauthRequired || err instanceof SettlementFailed)
            this.cache.delete(userId);
          throw err;
        })
        .finally(() => this.inflight.delete(userId));
      this.inflight.set(userId, p);
    }
    return p;
  }

  private async load(userId: string): Promise<Repos> {
    const [u] = await this.db.select().from(users).where(eq(users.id, userId));
    let access = this.cipher.open(u?.accessTokenEnc ?? null);
    if (!u || !access) throw new ReauthRequired("no GitHub session");

    if (
      u.accessExpiresAt &&
      u.accessExpiresAt.getTime() - this.now() < 60_000
    ) {
      const refresh = this.cipher.open(u.refreshTokenEnc);
      if (!refresh) throw new ReauthRequired("GitHub session expired");
      try {
        const tokens = await this.github.refresh(refresh);
        access = tokens.accessToken;
        await this.db
          .update(users)
          .set({
            accessTokenEnc: this.cipher.seal(tokens.accessToken),
            refreshTokenEnc: tokens.refreshToken
              ? this.cipher.seal(tokens.refreshToken)
              : null,
            accessExpiresAt: tokens.expiresAt,
          })
          .where(eq(users.id, userId));
      } catch (err) {
        if (!(err instanceof GithubAuthError)) throw err;
        await this.db
          .update(users)
          .set({ accessTokenEnc: null, refreshTokenEnc: null })
          .where(eq(users.id, userId));
        throw new ReauthRequired("GitHub session expired");
      }
    }

    try {
      const installs = await this.github.listInstallations(access);
      const accounts = new Set(this.cfg.allowedAccounts);
      if (
        !installs.some((i) => accounts.has(i.account.toLowerCase())) &&
        !(await isApproved(this.db, u.githubId))
      ) {
        throw new ReauthRequired("no longer allowed");
      }
      const entries = [];
      for (const i of installs) {
        for (const repo of await this.github.listInstallationRepos(
          access,
          i.id,
        ))
          entries.push(repo);
      }
      const repos = unambiguous(entries);
      const allowed = await settleRepos(this.db, userId, repos).catch(
        (cause) => {
          throw new SettlementFailed("couldn't settle projects", { cause });
        },
      );
      this.cache.set(userId, { at: this.now(), repos });
      return allowed;
    } catch (err) {
      if (err instanceof GithubAuthError) {
        throw new ReauthRequired("GitHub rejected the session");
      }
      throw err;
    }
  }
}
