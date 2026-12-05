import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "**/fixtures/**", "**/.context/**", "examples/**"],
    // Every test drives a real PTY. Idle, a whole file takes a second or two;
    // on a machine at load 50-250 a single spawn can take several, so the
    // budget is generous. Nothing waits on a timer: every wait is a condition,
    // so a slow machine only stretches a test, never flips it.
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
