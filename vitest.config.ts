import { defineConfig } from "vitest/config";
import path from "node:path";

const here = import.meta.dirname;

export default defineConfig({
  resolve: {
    // the example application imports the package by name, as a consumer would; in tests that means the sources (most specific first)
    alias: [
      { find: /^doltlite-workspace\/mapper$/, replacement: path.join(here, "src", "mapper", "index.ts") },
      { find: /^doltlite-workspace$/, replacement: path.join(here, "src", "index.ts") }
    ]
  },
  test: {
    include: ["test/**/*.test.ts"],
    pool: "forks",
    testTimeout: 20_000,
    hookTimeout: 20_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/index.ts"],
      thresholds: { lines: 90, functions: 90, branches: 85, statements: 90 }
    }
  }
});
