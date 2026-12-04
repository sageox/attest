import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Each fixture carries its own copy of the host-process backend adapter: fixtures
// are copied out of the repo into a temp directory, where a relative import
// outside the project root does not resolve. This test keeps the copies identical.

const COPIES = ["cli-gang-app", "cli-web-app", "e2e-app"] as const;

function copyText(project: string): string {
  return readFileSync(
    fileURLToPath(new URL(`./fixtures/${project}/test-backend.ts`, import.meta.url)),
    "utf8",
  );
}

describe("the fixture host-process backend is one adapter, copied", () => {
  it("everyFixtureCarriesTheIdenticalAdapterSoNoCopyCanDriftUnnoticed", () => {
    const [first, ...rest] = COPIES;
    const canonical = copyText(first);
    // A truncated or emptied copy must not make "all copies match" trivially true.
    expect(canonical).toContain("export function createTestBackend");
    for (const project of rest) {
      expect(copyText(project), `tests/fixtures/${project}/test-backend.ts`).toBe(canonical);
    }
  });
});
