import { connect, createServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";

/**
 * A TCP relay in front of Postgres that can fall asleep as a serverless database
 * does: `sleep` drops every connection, and the next one waits `wakeMs` before any
 * of its bytes get through. Connections made while it wakes share that wait.
 */
export async function sleepingDb(target: string, wakeMs: () => number) {
  const to = new URL(target);
  const open = new Set<Socket>();
  let awake: Promise<void> | null = Promise.resolve();
  const wake = () =>
    (awake ??= new Promise<void>((r) => setTimeout(r, wakeMs())));
  const server = createServer(async (from) => {
    from.pause();
    open.add(from);
    from.on("error", () => {});
    from.on("close", () => open.delete(from));
    await wake();
    const db = connect(Number(to.port || 5432), to.hostname);
    db.on("error", () => from.destroy());
    from.on("close", () => db.destroy());
    from.pipe(db).pipe(from);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);
  return {
    url: url.toString(),
    async sleep() {
      for (const s of open) s.destroy();
      awake = null;
      // Lets the pool notice, so the next query opens a new connection.
      await new Promise((r) => setTimeout(r, 20));
    },
    async close() {
      for (const s of open) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}
