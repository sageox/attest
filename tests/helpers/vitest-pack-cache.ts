import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Creates a run-scoped cache directory so `packTarball` builds and packs at
// most once per Vitest invocation across `tests/pack.test.ts` and
// `tests/fixture-e2e.test.ts`, while always rebuilding fresh on the next run.
export function setup(): () => void {
  const cacheDir = mkdtempSync(join(tmpdir(), "attest-pack-cache-"));
  process.env.ATTEST_PACK_CACHE_DIR = cacheDir;
  return () => {
    rmSync(cacheDir, { recursive: true, force: true });
  };
}
