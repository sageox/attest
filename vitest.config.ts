import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

// Tests that call hoisted `vi.mock(...)` on Node built-ins or shared internal
// modules require per-file module isolation; running them in a shared worker
// either sees already-loaded real modules or poisons subsequent files.
const ISOLATED_TEST_FILES = [
  "tests/archive/run-pack.test.ts",
  "tests/backends/shuru/cleanup.test.ts",
  "tests/backends/shuru/exit-release.test.ts",
  "tests/backends/shuru/fake-audio-capture.test.ts",
  "tests/backends/shuru/fixture-access.test.ts",
  "tests/cli.test.ts",
  "tests/cli/report-open.test.ts",
  "tests/cli/report-render-errors.test.ts",
  "tests/compiler/determinism-discovery-order.test.ts",
  "tests/compiler/expand.test.ts",
  "tests/compiler/serialize.test.ts",
  "tests/dashboard/server-post-listen-errors.test.ts",
  "tests/events/corpus-snapshot-file.test.ts",
  "tests/events/journal.test.ts",
  "tests/events/report-file.test.ts",
  "tests/publication/screens-read.test.ts",
  "tests/runtime/daemon-evidence-flush.test.ts",
  "tests/runtime/live-process-evidence.test.ts",
  "tests/runtime/resources-atomic-write.test.ts",
  "tests/runtime/runner/evidence-sink.test.ts",
  "tests/runtime/subproc-review.test.ts",
  "tests/runtime/subproc.test.ts",
];

// Fixtures are excluded from discovery: the driver-registration fixtures
// deliberately contain `*.test.ts` / `*.spec.ts` files, which Vitest would
// otherwise collect as empty suites and fail.
const BASE_EXCLUDE = [...configDefaults.exclude, "**/fixtures/**", "**/.context/**"];

export default defineConfig({
  resolve: {
    // A project-side example imports the package by name. Without this it would
    // load `dist` beside a test that loads `src`: two copies of every class.
    alias: [
      {
        find: /^@sageox\/attest$/,
        replacement: fileURLToPath(new URL("./src/index.ts", import.meta.url)),
      },
    ],
  },
  test: {
    globalSetup: ["./tests/helpers/vitest-pack-cache.ts"],
    // Since Vitest 3.2 an over-budget test or hook fails even when it blocks the
    // event loop. The synchronous CLI, npm-pack, git and staging tests take 1-2s
    // idle and 10-20s under CI load, so they get the 60s the CLI test helper
    // allows each spawnSync. Async hangs are caught at 60s instead of 5s.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Spawned CLIs would otherwise write transpile entries into the developer's
    // own cache directory; the cache's test points it at a temp one.
    env: { ATTEST_NO_TRANSPILE_CACHE: "1" },
    projects: [
      {
        extends: true,
        test: {
          name: "shared",
          isolate: false,
          exclude: [...BASE_EXCLUDE, ...ISOLATED_TEST_FILES],
        },
      },
      {
        extends: true,
        test: {
          name: "isolated",
          isolate: true,
          include: ISOLATED_TEST_FILES,
          exclude: BASE_EXCLUDE,
        },
      },
    ],
  },
});
