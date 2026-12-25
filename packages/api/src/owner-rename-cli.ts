import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { freeOwner, renameOwner } from "./owner-rename.js";

const [from, to] = process.argv.slice(2);
if (!from || !to) {
  console.error(
    "usage: pnpm --filter @impression/api owner:rename <from> <to> | owner:rename --free <login>",
  );
  process.exit(1);
}
const { db, close } = createDb(loadConfig().databaseUrl);
try {
  console.log(
    from === "--free"
      ? await freeOwner(db, to)
      : await renameOwner(db, from, to),
  );
} finally {
  await close();
}
