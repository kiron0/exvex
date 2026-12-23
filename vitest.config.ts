import { tmpdir } from "os";
import { join } from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    env: { EXVEX_HOME: join(tmpdir(), "exvex-test-home") },
    include: [
      "tests/cli.test.ts",
      "tests/lib.test.ts",
      "tests/live-e2e.test.ts",
      "tests/live.test.ts",
      "tests/parallel.test.ts",
      "tests/recipe.test.ts",
      "tests/robustness.test.ts",
      "tests/toolchains.test.ts",
      "tests/split-command-portability.test.ts",
      "tests/utils.test.ts",
    ],
  },
});
