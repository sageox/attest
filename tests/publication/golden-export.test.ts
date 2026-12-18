import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { exportFrozenRun } from "../../src/index.js";
import { writePerDeviceRun } from "./screens-fixture.js";

// The export a consumer reads, as this release writes it. ox publishes a copy of
// it in its own tests (sageox/ox internal/attestpublication/testdata/attest-export),
// because ox's checks once refused every real export while passing on a
// hand-written one. A change to the shape below changes what ox receives: refresh
// ox's copy in the same release with
//   ATTEST_GOLDEN_EXPORT_OUT=<dir> pnpm vitest run tests/publication/golden-export.test.ts

const temporary: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "attest-golden-export-"));
  temporary.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
  temporary.length = 0;
});

/** Every field path in a JSON document, array positions folded to `*`, sorted. */
function shapeOf(value: unknown, path = "", into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) shapeOf(item, `${path}/*`, into);
  else if (value !== null && typeof value === "object")
    for (const [key, item] of Object.entries(value)) {
      into.add(`${path}/${key}`);
      shapeOf(item, `${path}/${key}`, into);
    }
  return into;
}

describe("the golden export", () => {
  it("keepsTheDocumentShapeConsumersRead", async () => {
    const outDir = scratch();
    await exportFrozenRun({ runDir: writePerDeviceRun(scratch(), ["desktop", "phone"]), outDir });
    const read = (name: string) => JSON.parse(readFileSync(join(outDir, name), "utf8")) as unknown;
    const shape = {
      "run.json": [...shapeOf(read("run.json"))].sort(),
      "screens.json": [...shapeOf(read("screens.json"))].sort(),
    };
    await expect(`${JSON.stringify(shape, null, 2)}\n`).toMatchFileSnapshot(
      "./__snapshots__/golden-export-shape.json",
    );
    const keep = process.env.ATTEST_GOLDEN_EXPORT_OUT;
    if (keep) cpSync(outDir, keep, { recursive: true });
  });
});
