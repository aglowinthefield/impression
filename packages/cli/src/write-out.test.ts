import { spawn } from "node:child_process";
import { expect, test } from "vitest";

const WRITE_OUT = new URL("./write-out.ts", import.meta.url).href;

/**
 * A hook in a child process writes `size` bytes of JSON to a pipe whose reader
 * holds off until the hook has called write, then exits as bin.ts does.
 */
function hookThroughSlowPipe(size: number): Promise<string> {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { writeOut } from ${JSON.stringify(WRITE_OUT)};
const out = JSON.stringify({ systemMessage: "x".repeat(${size}) }) + "\\n";
const flushed = writeOut(out);
process.stderr.write("written\\n");
await flushed;
process.exit(0);`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout.pause();
  let out = "";
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    // The reader starts only once the hook has handed its output to write.
    child.stderr.on("data", (d: Buffer) => {
      if (!d.toString().includes("written")) return;
      child.stdout.on("data", (c: Buffer) => {
        out += c.toString();
      });
      child.stdout.resume();
    });
    child.on("close", () => resolve(out));
  });
}

test("a hook's output larger than the pipe holds reaches a slow reader whole before the process exits", async () => {
  // Bigger than any pipe or socket buffer, so the write is still pending when
  // the hook finishes; a 40 KB context does the same on a 4 KB pipe.
  const out = await hookThroughSlowPipe(2_000_000);
  expect(out.length).toBe(2_000_000 + '{"systemMessage":""}\n'.length);
  expect(JSON.parse(out).systemMessage).toHaveLength(2_000_000);
}, 20_000);
