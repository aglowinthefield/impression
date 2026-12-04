import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { waitlist } from "./db/schema.js";

export type WaitlistState = "waiting" | "approved" | "removed";
export type WaitlistEntry = typeof waitlist.$inferSelect & {
  state: WaitlistState;
};

/** The operator named a login that matches no entry, or more than one. */
export class WaitlistError extends Error {}

/**
 * A refused sign-in. Adds a waiting entry, or updates the login and email of the
 * existing one and nothing else: it never writes `state`, so it can't undo an
 * approval or removal that runs at the same moment. The caller answers from what
 * this one statement returns, never from an earlier read.
 */
export async function join(
  db: Db,
  person: { githubId: number; login: string; email: string | null },
) {
  const [row] = await db
    .insert(waitlist)
    .values(person)
    .onConflictDoUpdate({
      target: waitlist.githubId,
      set: { login: person.login, email: person.email },
    })
    .returning({
      state: waitlist.state,
      joinedAt: waitlist.joinedAt,
      inserted: sql<boolean>`(xmax = 0)`,
    });
  const r = row as { state: string; joinedAt: Date; inserted: boolean };
  return { ...r, state: r.state as WaitlistState };
}

/** Whether this GitHub account's entry is approved. Read by sign-in's re-check. */
export async function isApproved(db: Db, githubId: number) {
  const [row] = await db
    .select({ githubId: waitlist.githubId })
    .from(waitlist)
    .where(and(eq(waitlist.githubId, githubId), eq(waitlist.state, "approved")))
    .limit(1);
  return !!row;
}

/** Waiting entries first, oldest first, then the rest by when they joined. */
export async function list(db: Db): Promise<WaitlistEntry[]> {
  return (await db
    .select()
    .from(waitlist)
    .orderBy(
      sql`${waitlist.state} <> 'waiting'`,
      asc(waitlist.joinedAt),
    )) as WaitlistEntry[];
}

/**
 * Moves the one entry whose current login is `login` (ignoring case) to `to`, from
 * any of `from`. `changed` is false when it was already in `to`, the only other
 * state. Two entries can share a login after a rename, until the renamed person
 * signs in again; then neither is touched.
 */
async function decide(
  db: Db,
  login: string,
  from: WaitlistState[],
  to: WaitlistState,
): Promise<{ entry: WaitlistEntry; changed: boolean }> {
  const found = await db
    .select()
    .from(waitlist)
    .where(sql`lower(${waitlist.login}) = ${login.toLowerCase()}`)
    .orderBy(asc(waitlist.githubId));
  if (found.length === 0) {
    throw new WaitlistError(`No waitlist entry has the login ${login}.`);
  }
  if (found.length > 1) {
    throw new WaitlistError(
      `${found.length} waitlist entries have the login ${login} (GitHub ids ${found.map((e) => e.githubId).join(", ")}). None was changed; the renamed one updates when that person signs in again.`,
    );
  }
  const id = (found[0] as WaitlistEntry).githubId;
  const [moved] = await db
    .update(waitlist)
    .set({ state: to, decidedAt: new Date() })
    .where(and(eq(waitlist.githubId, id), inArray(waitlist.state, from)))
    .returning();
  if (moved) return { entry: moved as WaitlistEntry, changed: true };
  const [now] = await db
    .select()
    .from(waitlist)
    .where(eq(waitlist.githubId, id));
  return { entry: now as WaitlistEntry, changed: false };
}

export const approve = (db: Db, login: string) =>
  decide(db, login, ["waiting", "removed"], "approved");

export const remove = (db: Db, login: string) =>
  decide(db, login, ["waiting", "approved"], "removed");

const at = (d: Date | null) =>
  d ? `${d.toISOString().slice(0, 16).replace("T", " ")} UTC` : "never";

const describe = (e: WaitlistEntry) =>
  [
    `${e.login}  https://github.com/${e.login}`,
    `  ${e.state}, joined ${at(e.joinedAt)}, last approved or removed ${at(e.decidedAt)}`,
    `  email: ${e.email ?? "none public"}`,
  ].join("\n");

export const WAITLIST_USAGE =
  "usage: pnpm --filter @impression/api waitlist list | approve <login> | remove <login>";

/** The operator's `waitlist` command. Returns what to print; throws WaitlistError on a bad login. */
export async function waitlistCommand(db: Db, args: string[]): Promise<string> {
  const [cmd, login] = args;
  if (cmd === "list" && !login) {
    const entries = await list(db);
    return entries.length
      ? entries.map(describe).join("\n\n")
      : "The waitlist is empty.";
  }
  if (cmd === "approve" && login) {
    const { entry, changed } = await approve(db, login);
    const head = changed
      ? `Approved ${entry.login}. They can sign in now.`
      : `${entry.login} is already approved.`;
    const mail = entry.email
      ? `Write to them at ${entry.email} to say they're in.`
      : "They have no public GitHub email, so they'll find out when they sign in again.";
    return `${head}\n${mail}`;
  }
  if (cmd === "remove" && login) {
    const { entry, changed } = await remove(db, login);
    return changed
      ? `Removed ${entry.login}. Their tokens stop working within 10 minutes, unless GITHUB_ALLOWED_ACCOUNTS also lets them in. Their memories and sessions stay.`
      : `${entry.login} is already removed.`;
  }
  throw new WaitlistError(WAITLIST_USAGE);
}
