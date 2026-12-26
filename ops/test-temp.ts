import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Vitest global setup: points `tmpdir()` in tests at a folder that goes away with the run. */
export default function setup() {
  const dir = mkdtempSync(join(tmpdir(), "imp-"));
  // TMPDIR is for Linux and macOS, TEMP for Windows.
  process.env.TMPDIR = process.env.TEMP = dir;
  return () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
