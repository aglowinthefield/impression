import { defineConfig } from "vitest/config";
import { testTemp } from "../../vitest.config.js";

export default defineConfig({
  test: { globalSetup: [testTemp, "src/test-global-setup.ts"] },
});
