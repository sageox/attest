import { configDefaults, defineConfig } from "vitest/config";

// Fixtures are excluded from discovery: the driver-registration fixtures
// deliberately contain `*.test.ts` / `*.spec.ts` files, which Vitest would
// otherwise collect as empty suites and fail.
export default defineConfig({
  test: {
    // .context scratch may hold retained source snapshots and proof suites;
    // only an explicit proof config runs those copies.
    exclude: [...configDefaults.exclude, "**/fixtures/**", "**/.context/**"],
    // Since Vitest 3.2 an over-budget test or hook fails even when it blocks the
    // event loop. The synchronous CLI, npm-pack, git and staging tests take 1-2s
    // idle and 10-20s under CI load, so they get the 60s the CLI test helper
    // allows each spawnSync. Async hangs are caught at 60s instead of 5s.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
