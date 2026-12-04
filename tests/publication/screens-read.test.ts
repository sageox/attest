import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { parseRunReport } from "../../src/index.js";
import { buildScreensDocument } from "../../src/publication/screens/screens-file.js";
import { FLAT, PLAIN, writeFrozenRun } from "./screens-fixture.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, open: vi.fn(original.open) };
});

const MAX_IMAGE_BYTES = 32 << 20;
const directories: string[] = [];
afterEach(() => {
  vi.mocked(open).mockReset();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

async function buildWithFile(size: number, content: Buffer | "growing") {
  const directory = mkdtempSync(join(tmpdir(), "attest-screens-read-"));
  directories.push(directory);
  const runDir = writeFrozenRun(directory, { facts: true });
  const report = parseRunReport(JSON.parse(readFileSync(join(runDir, "run-report.json"), "utf8")));
  report.scenarios.splice(1);
  report.scenarios[0].report.steps.splice(1);
  let consumed = 0;
  const read = vi.fn(async (buffer: Buffer, offset: number, length: number) => {
    const bytesRead =
      content === "growing" ? length : Math.min(7, length, content.length - consumed);
    if (content !== "growing") content.copy(buffer, offset, consumed, consumed + bytesRead);
    consumed += bytesRead;
    return { bytesRead, buffer };
  });
  const close = vi.fn(async () => {});
  // The reader uses only stat/read/close; a fake makes post-stat growth and
  // short reads deterministic without racing a second writer.
  vi.mocked(open).mockResolvedValue({
    stat: vi.fn(async () => ({ size })),
    read,
    close,
  } as unknown as Awaited<ReturnType<typeof open>>);
  const result = await buildScreensDocument({
    report,
    instances: new Map([[PLAIN, { scenario_key: "a".repeat(64) }]]),
    exportDir: runDir,
  });
  return { result, read, close, consumed };
}

const skipDetail = z.strictObject({
  reason: z.string(),
  count: z.number(),
  examples: z.array(z.string()),
});

describe("bounded screenshot reads", () => {
  it("rejects oversized files before reading any bytes", async () => {
    const { result, read, close } = await buildWithFile(MAX_IMAGE_BYTES + 1, "growing");
    expect(result.document).toBeNull();
    expect(
      result.diagnostics.map((diagnostic) => skipDetail.parse(diagnostic.detail).reason),
    ).toEqual(["image-too-large"]);
    expect(read).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("stops a file growing after stat at one byte beyond the cap", async () => {
    const { result, consumed, close } = await buildWithFile(1, "growing");
    expect(result.document).toBeNull();
    expect(
      result.diagnostics.map((diagnostic) => skipDetail.parse(diagnostic.detail).reason),
    ).toEqual(["image-too-large"]);
    expect(consumed).toBe(MAX_IMAGE_BYTES + 1);
    expect(close).toHaveBeenCalledOnce();
  });

  it("hashes all bytes across short reads and closes the file", async () => {
    const { result, consumed, close } = await buildWithFile(FLAT.length, FLAT);
    expect(result.diagnostics).toEqual([]);
    expect(result.document?.captures).toHaveLength(1);
    expect(consumed).toBe(FLAT.length);
    expect(close).toHaveBeenCalledOnce();
  });
});
