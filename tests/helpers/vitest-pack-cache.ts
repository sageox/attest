import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

// Creates a run-scoped cache directory so `packTarball` builds and packs at
// most once per single-shot Vitest run across `tests/pack.test.ts` and
// `tests/fixture-e2e.test.ts`, while always rebuilding fresh on the next run.
// Disabled in watch mode because globalSetup outlives individual reruns after
// source edits.
export function setup(project: TestProject): (() => void) | undefined {
  if (project.config.watch) return undefined;
  const cacheDir = mkdtempSync(join(tmpdir(), "attest-pack-cache-"));
  process.env.ATTEST_PACK_CACHE_DIR = cacheDir;
  return () => {
    rmSync(cacheDir, { recursive: true, force: true });
  };
}
