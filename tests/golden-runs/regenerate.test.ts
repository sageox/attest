// Reruns the generator and compares it byte for byte with the committed tree.
// To regenerate the fixtures:
//   ATTEST_GOLDEN_RUNS=write pnpm exec vitest run tests/golden-runs/regenerate.test.ts

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

import {
  GOLDEN_RUNS_DIR,
  GOLDEN_RUN_CLASSES,
  generateGoldenRuns,
} from "../fixtures/golden-runs/generate.js";

const WRITE = process.env.ATTEST_GOLDEN_RUNS === "write";

function digestTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const key = relative(root, full).split(sep).join("/");
      out[key] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  };
  walk(root);
  return out;
}

// Six real runs plus the timeout class's deliberate sleep; generous so a loaded
// CI machine does not turn a slow generation into a failure.
const GENERATION_BUDGET_MS = 180_000;

describe("golden run fixtures", () => {
  it(
    "regeneratingTheFixturesProducesByteIdenticalRunDirectories",
    async (ctx) => {
      const scratch = mkdtempSync(join(tmpdir(), "attest-golden-check-"));
      try {
        const generated = await generateGoldenRuns(scratch);
        expect(generated.map((g) => g.class.id)).toEqual(GOLDEN_RUN_CLASSES.map((c) => c.id));

        if (WRITE) {
          rmSync(GOLDEN_RUNS_DIR, { recursive: true, force: true });
          cpSync(scratch, GOLDEN_RUNS_DIR, { recursive: true });
          // A skip, not a pass: write mode overwrites the tree this test
          // compares against, so nothing was verified.
          console.warn(
            "SKIP (golden-runs/regenerate): ATTEST_GOLDEN_RUNS=write rewrote tests/fixtures/golden-runs/runs/; no byte comparison was made — rerun without the env var to check stability",
          );
          ctx.skip();
          return;
        }

        expect(
          existsSync(GOLDEN_RUNS_DIR),
          `${GOLDEN_RUNS_DIR} is missing — regenerate with ATTEST_GOLDEN_RUNS=write`,
        ).toBe(true);
        expect(digestTree(scratch)).toEqual(digestTree(GOLDEN_RUNS_DIR));
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    GENERATION_BUDGET_MS,
  );
});
