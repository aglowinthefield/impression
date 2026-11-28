/**
 * Writes a hook's output and resolves once the stream has flushed it. bin.ts
 * calls process.exit after a hook, and exiting with a pipe write pending cuts the
 * output off at whatever the pipe held (4096 bytes on a small pipe whose reader
 * is slow), leaving the agent invalid JSON. Resolves on an error too: a hook
 * never fails. No imports, so a test can run it in a child process as it is.
 */
export function writeOut(
  text: string,
  stream: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  return new Promise((resolve) => {
    try {
      stream.once("error", () => resolve());
      stream.write(text, () => resolve());
    } catch {
      resolve();
    }
  });
}
