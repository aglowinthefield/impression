import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { waitlistCommand } from "./waitlist.js";

const { db, close } = createDb(loadConfig().databaseUrl);
try {
  console.log(await waitlistCommand(db, process.argv.slice(2)));
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await close();
}
