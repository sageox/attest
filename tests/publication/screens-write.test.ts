import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { type ScreenCaptureInput, writeScreensDocument } from "../../src/index.js";
import { rgbPng } from "./png-encode.js";

const KEY = "a".repeat(64);
const RUN = "native-catalog-run";
const PNG = rgbPng(18, 16, (x) => [x * 12, x * 12, x * 12]);
const captureSchema = z.strictObject({
  id: z.string().regex(/^c[0-9]{6,9}$/),
  scenario_key: z.string().regex(/^[0-9a-f]{64}$/),
  examples_block_ordinal: z.number().int().nonnegative().optional(),
  row_ordinal: z.number().int().nonnegative().optional(),
  persona: z.string(),
  seq: z.number().int().nonnegative(),
  step_ordinal: z.number().int().nonnegative(),
  step_keyword: z.enum(["Given", "When", "Then", "And", "But", "*"]),
  step_text: z.string(),
  action_label: z.string(),
  status: z.enum(["ok", "error", "timeout"]),
  surface: z.enum(["web", "native", "tui"]),
  route: z.string(),
  title: z.string(),
  viewport: z.strictObject({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  evidence_path: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  dhash: z.string().regex(/^[0-9a-f]{16}$/),
  struct_hash: z.string().regex(/^(?:[0-9a-f]{16})?$/),
  alert: z.boolean(),
  origin: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
    .optional(),
  source: z.string().min(1).max(512).optional(),
});
const documentSchema = z.strictObject({
  schema: z.literal("attest.screens/v1"),
  source_run_id: z.string(),
  captures: z.array(captureSchema).min(1),
  groups: z
    .array(
      z.strictObject({
        id: z.string(),
        capture_ids: z.array(z.string()).min(1),
        page: z.string(),
        judged_by: z.literal("rule"),
      }),
    )
    .min(1),
});
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.length = 0;
});
function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "attest-custom-screens-"));
  directories.push(path);
  return path;
}
function exported(): string {
  const path = directory();
  writeFileSync(
    join(path, "run.json"),
    JSON.stringify({
      source_run_id: RUN,
      outcomes: [
        { instance: { scenario_key: KEY } },
        { instance: { scenario_key: KEY, examples_block_ordinal: 0, row_ordinal: 1 } },
      ],
    }),
  );
  writeFileSync(join(path, "screen.png"), PNG);
  return path;
}
function capture(overrides: Partial<ScreenCaptureInput> = {}): ScreenCaptureInput {
  return {
    scenario_key: KEY,
    persona: "viewer",
    seq: 0,
    step_ordinal: 0,
    step_keyword: "Given",
    step_text: "the application is visible",
    action_label: "capture",
    status: "ok",
    surface: "native",
    route: "/native",
    title: "Application",
    evidence_path: "screen.png",
    ...overrides,
  };
}
function readDocument(path: string) {
  return documentSchema.parse(JSON.parse(readFileSync(join(path, "screens.json"), "utf8")));
}

describe("custom screenshot publication", () => {
  it("hashes exact PNG bytes, derives dimensions, and deterministically groups native captures", async () => {
    const exportDir = exported();
    const captures = [
      capture(),
      capture({ seq: 1, step_keyword: "Then", status: "error" }),
      capture({
        examples_block_ordinal: 0,
        row_ordinal: 1,
        surface: "web",
        seq: 0,
      }),
    ];
    const result = await writeScreensDocument({ exportDir, sourceRunId: RUN, captures });
    expect(result.diagnostics).toEqual([]);
    const doc = readDocument(exportDir);
    expect(doc).toEqual(result.document);
    expect(doc.captures[0]).toMatchObject({
      id: "c000001",
      surface: "native",
      viewport: { width: 18, height: 16 },
      sha256: createHash("sha256").update(PNG).digest("hex"),
      dhash: "ffffffffffffffff",
      struct_hash: "",
      alert: false,
    });
    expect(doc.groups.map((group) => group.capture_ids)).toEqual([
      ["c000001", "c000002"],
      ["c000003"],
    ]);
    const firstBytes = readFileSync(join(exportDir, "screens.json"));
    await writeScreensDocument({ exportDir, sourceRunId: RUN, captures });
    expect(readFileSync(join(exportDir, "screens.json"))).toEqual(firstBytes);
  });

  it("skips traversal, URL delimiters, absolute paths and symlinks outside the export", async () => {
    const exportDir = exported();
    const outside = directory();
    writeFileSync(join(outside, "outside.png"), PNG);
    symlinkSync(join(outside, "outside.png"), join(exportDir, "link.png"));
    symlinkSync(outside, join(exportDir, "linked-directory"));
    const paths = [
      "../outside.png",
      "/outside.png",
      "screen%2epng",
      "screen.png?secret",
      "link.png",
      "linked-directory/outside.png",
    ];
    const result = await writeScreensDocument({
      exportDir,
      sourceRunId: RUN,
      captures: [
        ...paths.map((evidence_path, seq) => capture({ evidence_path, seq })),
        capture({ seq: 6 }),
      ],
    });
    expect(readDocument(exportDir).captures.map((item) => item.evidence_path)).toEqual([
      "screen.png",
    ]);
    expect(result.diagnostics.map((item) => item.detail)).toEqual([
      { reason: "unsafe-evidence-path", count: paths.length, examples: paths.slice(0, 3) },
    ]);
  });

  it("skips invalid metadata, unknown instances, missing and corrupt images, preserving valid evidence", async () => {
    const exportDir = exported();
    writeFileSync(join(exportDir, "corrupt.png"), "not a PNG");
    const result = await writeScreensDocument({
      exportDir,
      sourceRunId: RUN,
      captures: [
        capture({ seq: -1 }),
        capture({ scenario_key: "b".repeat(64) }),
        capture({ examples_block_ordinal: 0 }),
        capture({ evidence_path: "absent.png" }),
        capture({ evidence_path: "corrupt.png" }),
        capture({ surface: "web", route: "/native?token=secret" }),
        capture(),
        capture(),
      ],
    });
    expect(readDocument(exportDir).captures).toHaveLength(1);
    expect(result.diagnostics.map((item) => item.detail)).toEqual([
      { reason: "not-landed", count: 1, examples: ["absent.png"] },
      { reason: "unknown-instance", count: 2, examples: ["screen.png", "screen.png"] },
      { reason: "invalid-capture", count: 3, examples: ["screen.png", "screen.png", "screen.png"] },
      { reason: "undecodable-image", count: 1, examples: ["corrupt.png"] },
    ]);
  });

  it("keeps each capture's site label and source file, skipping values the server refuses", async () => {
    const exportDir = exported();
    const page = "site/app/(guides)/page.tsx";
    const result = await writeScreensDocument({
      exportDir,
      sourceRunId: RUN,
      captures: [
        capture({ surface: "web", origin: "docs", source: page }),
        capture({ seq: 1, surface: "web", origin: "app" }),
        capture({ seq: 2, source: "native/src/Main.tsx" }),
        capture({ seq: 3, surface: "web", origin: "Docs" }),
        capture({ seq: 4, surface: "web", source: "../outside/page.tsx" }),
        capture({ seq: 5, surface: "web", source: "/site/page.tsx" }),
        // Sites name web pages only.
        capture({ seq: 6, origin: "docs" }),
      ],
    });
    const doc = readDocument(exportDir);
    expect(doc.captures.map((item) => [item.surface, item.origin, item.source])).toEqual([
      ["web", "docs", page],
      ["web", "app", undefined],
      ["native", undefined, "native/src/Main.tsx"],
    ]);
    expect(doc.groups.map((group) => group.capture_ids)).toEqual([
      ["c000001"],
      ["c000002"],
      ["c000003"],
    ]);
    expect(result.diagnostics.map((item) => item.detail)).toEqual([
      { reason: "invalid-capture", count: 4, examples: ["screen.png", "screen.png", "screen.png"] },
    ]);
  });

  it("rejects native routes containing a query, fragment, or a non-path identifier", async () => {
    const exportDir = exported();
    const invalidRoutes = ["/native?token=secret", "/native#x", "Home"];
    const result = await writeScreensDocument({
      exportDir,
      sourceRunId: RUN,
      captures: invalidRoutes.map((route, seq) => capture({ route, seq })),
    });
    expect(result.document).toBeNull();
    expect(result.diagnostics.map((item) => item.detail)).toEqual([
      { reason: "invalid-capture", count: 3, examples: ["screen.png", "screen.png", "screen.png"] },
    ]);
    expect(existsSync(join(exportDir, "screens.json"))).toBe(false);
  });

  it("removes a stale catalog when no screenshot qualifies, including an empty capture list", async () => {
    const exportDir = exported();
    await writeScreensDocument({ exportDir, sourceRunId: RUN, captures: [capture()] });
    const invalid = await writeScreensDocument({
      exportDir,
      sourceRunId: RUN,
      captures: [capture({ evidence_path: "missing.png" })],
    });
    expect(invalid.document).toBeNull();
    expect(existsSync(join(exportDir, "screens.json"))).toBe(false);
    writeFileSync(join(exportDir, "screens.json"), "stale");
    expect(await writeScreensDocument({ exportDir, sourceRunId: RUN, captures: [] })).toEqual({
      document: null,
      diagnostics: [],
    });
    expect(existsSync(join(exportDir, "screens.json"))).toBe(false);
  });

  it("refuses a different run identity and malformed instance references", async () => {
    const exportDir = exported();
    await expect(
      writeScreensDocument({ exportDir, sourceRunId: "other", captures: [capture()] }),
    ).rejects.toThrow("does not match run.json");
    writeFileSync(
      join(exportDir, "run.json"),
      JSON.stringify({
        source_run_id: RUN,
        outcomes: [{ instance: { scenario_key: KEY, row_ordinal: 0 } }],
      }),
    );
    await expect(
      writeScreensDocument({ exportDir, sourceRunId: RUN, captures: [capture()] }),
    ).rejects.toThrow();
    expect(existsSync(join(exportDir, "screens.json"))).toBe(false);
  });

  it("replaces an existing catalog symlink without changing its external target", async () => {
    const exportDir = exported();
    const outside = join(directory(), "keep.json");
    writeFileSync(outside, "keep");
    symlinkSync(outside, join(exportDir, "screens.json"));
    await writeScreensDocument({ exportDir, sourceRunId: RUN, captures: [capture()] });
    expect(readDocument(exportDir).captures).toHaveLength(1);
    expect(readFileSync(outside, "utf8")).toBe("keep");
  });
});
