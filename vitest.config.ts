import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/** Temp folders made by tests go in one folder per run, removed when it ends. */
export const testTemp = fileURLToPath(
  new URL("ops/test-temp.ts", import.meta.url),
);

export default defineConfig({ test: { globalSetup: [testTemp] } });
