// Fixture generator for `tests/fixtures/run-report-v1-golden.json`, not a suite
// test. It runs only when `ATTEST_GOLDEN_OUT` names an output path, inside a
// throwaway worktree at the last commit whose RunReport is v1:
//
//   git worktree add /tmp/golden-v1 <v1-commit>
//   cd /tmp/golden-v1 && pnpm install --frozen-lockfile
//   cp <branch>/tests/runtime/runner/{dry-run-golden.ts,generate-golden-run-report.test.ts} \
//      tests/runtime/runner/
//   ATTEST_GOLDEN_OUT=<branch>/tests/fixtures/run-report-v1-golden.json \
//     pnpm exec vitest run tests/runtime/runner/generate-golden-run-report.test.ts
//   git worktree remove --force /tmp/golden-v1

import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { captureGoldenDryRunReport } from "./dry-run-golden.js";

const OUT = process.env.ATTEST_GOLDEN_OUT;

describe("golden v1 dry-run report capture", () => {
  it.runIf(OUT !== undefined && OUT !== "")(
    "writesThePreEpicGoldenFixtureFromTheFixedInputDryRun",
    async () => {
      const { report, touched } = await captureGoldenDryRunReport();
      expect(touched).toEqual(["$.runId"]);
      // Refuse to mint a v1 golden from a tree that writes a later version.
      expect((report as { version?: unknown }).version).toBe(1);

      const fixture = {
        $comment:
          "GOLDEN dry-run RunReport (v1), captured by running the fixed-input dry-run in tests/runtime/runner/dry-run-golden.ts (captureGoldenDryRunReport) inside a worktree at the commit below — the last commit whose RunReport is v1. Regenerate with tests/runtime/runner/generate-golden-run-report.test.ts per its header. Consumed by tests/runtime/runner/dry-run-parity.test.ts.",
        sourceCommit: execSync("git rev-parse HEAD", { encoding: "utf8" }).trim(),
        generator: "tests/runtime/runner/generate-golden-run-report.test.ts",
        report,
      };
      writeFileSync(OUT as string, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
    },
  );

  it.runIf(OUT === undefined || OUT === "")(
    "skipped: set ATTEST_GOLDEN_OUT to generate (see file header)",
    () => {
      // Present so the file is never an empty suite; generation is opt-in.
      expect(OUT ?? "").toBe("");
    },
  );
});
