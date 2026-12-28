import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath } from "@impression/shared";
import { sessionMode } from "./hook-io.js";
import { claimRecheck } from "./recheck.js";

const HOUR = 60 * 60 * 1000;

const OUTAGE_NOTICE =
  "Impression hasn't loaded any memories for over an hour. In a trusted folder, run impression status. Not installed? npm i -g @aglowinthefield/impression";

/** Holds when session start first got no answer. Gone once the server answers. */
const sincePath = () => join(dirname(configPath()), "failing-since");

/** The server answered, so the next failure starts a new hour. */
export function endOutage(): void {
  try {
    rmSync(sincePath(), { force: true });
  } catch {}
}

/**
 * Call when session start got no answer from the server, in a session that can show the
 * person a line. Returns that line once this has gone on for an hour, at most once a day
 * per machine. Nobody watches a subagent, so there it does nothing. Never throws.
 */
export function outageNotice(): string | null {
  try {
    // pi-subagents sets PI_SUBAGENT_CHILD; its children can have a UI (RPC mode).
    if (sessionMode() === "read" || process.env.PI_SUBAGENT_CHILD) return null;
    const now = Date.now();
    const file = sincePath();
    let since = 0;
    try {
      since = Number(readFileSync(file, "utf8"));
    } catch {}
    // None yet, or not a time in the past: this is the first failure.
    if (!(since > 0 && since <= now)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, String(now));
      return null;
    }
    if (now - since < HOUR) return null;
    return claimRecheck("outage-notice", { now, everyMs: 24 * HOUR })
      ? OUTAGE_NOTICE
      : null;
  } catch {
    return null;
  }
}
