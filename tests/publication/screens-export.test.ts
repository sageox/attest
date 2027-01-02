import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { exportFrozenRun } from "../../src/index.js";
import { dhashPng } from "../../src/publication/screens/dhash.js";
import {
  SCREEN_SKIPPED_CODE,
  SOURCES_SKIPPED_CODE,
  type ScreensOptions,
} from "../../src/publication/screens/screens-file.js";
import {
  APP_HOST,
  BRIGHT,
  DARK,
  FILE_FIXTURES,
  FLAT,
  type FixtureOptions,
  PLAIN,
  ROW0,
  ROW1,
  RUN_ID,
  S1,
  S2,
  SECOND_THIRD_PARTY_HOST,
  STRIPES,
  THIRD_PARTY_HOST,
  UNSTAGED_FILE_ROUTE,
  writeFrozenRun as writeFrozenRunUnder,
} from "./screens-fixture.js";

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const hex16 = z.string().regex(/^[0-9a-f]{16}$/);
const printable = (max: number) =>
  z.string().refine(
    (value) =>
      Buffer.byteLength(value) <= max &&
      // The receiving server's bounded text: no C0 control and no DEL.
      ![...value].some((c) => (c.codePointAt(0) ?? 0) < 0x20 || c === "\u007f"),
  );
const captureSchema = z.strictObject({
  id: z.string().regex(/^c[0-9]{6,9}$/),
  scenario_key: hex64,
  examples_block_ordinal: z.number().int().nonnegative().optional(),
  row_ordinal: z.number().int().nonnegative().optional(),
  persona: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$|^$/),
  seq: z.number().int().nonnegative(),
  step_ordinal: z.number().int().nonnegative(),
  step_keyword: z.enum(["Given", "When", "Then", "And", "But", "*"]),
  step_text: printable(1024).refine((value) => value !== ""),
  action_label: printable(256),
  status: z.enum(["ok", "error", "timeout"]),
  surface: z.enum(["web", "native", "tui"]),
  route: printable(512).refine((value) => value.startsWith("/") && !/[?#]/.test(value)),
  title: printable(256),
  viewport: z.strictObject({
    width: z.number().int().min(1).max(16384),
    height: z.number().int().min(1).max(16384),
  }),
  evidence_path: z
    .string()
    .refine((path) =>
      path.split("/").every((s) => s !== "" && s !== "." && s !== ".." && !/[\\%?#:]/.test(s)),
    ),
  sha256: hex64,
  dhash: hex16,
  struct_hash: z.string().regex(/^(?:[0-9a-f]{16})?$/),
  alert: z.boolean(),
  origin: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
    .optional(),
  source: z.string().min(1).max(512).optional(),
});
const stepSchema = z.strictObject({
  scenario_key: hex64,
  examples_block_ordinal: z.number().int().nonnegative().optional(),
  row_ordinal: z.number().int().nonnegative().optional(),
  step_ordinal: z.number().int().nonnegative(),
  step_keyword: z.enum(["Given", "When", "Then", "And", "But", "*"]),
  step_text: z.string().min(1),
  persona: z.string(),
  kind: z.enum(["action", "verification"]),
  status: z.enum(["passed", "failed", "skipped"]),
  surfaces: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/)).max(8),
});

const screensSchema = z.strictObject({
  schema: z.literal("attest.screens/v1"),
  source_run_id: z.string(),
  captures: z.array(captureSchema).min(1),
  groups: z
    .array(
      z.strictObject({
        id: z.string().regex(/^g[0-9]{4,9}$/),
        capture_ids: z.array(z.string()).min(1),
        page: z.string(),
        state: z.string().optional(),
        judged_by: z.enum(["rule", "model"]),
      }),
    )
    .min(1),
  steps: z.array(stepSchema).optional(),
});
type Screens = z.infer<typeof screensSchema>;

const runInstancesSchema = z.object({
  outcomes: z.array(
    z.object({
      instance: z.strictObject({
        scenario_key: hex64,
        examples_block_ordinal: z.number().optional(),
        row_ordinal: z.number().optional(),
      }),
    }),
  ),
});

/** The cross-reference half of the receiving server's validation, which a shape cannot express. */
function expectCrossReferencesValid(doc: Screens, exportDir: string): void {
  const run = runInstancesSchema.parse(
    JSON.parse(readFileSync(join(exportDir, "run.json"), "utf8")),
  );
  const instanceKey = (i: {
    scenario_key: string;
    examples_block_ordinal?: number;
    row_ordinal?: number;
  }) => `${i.scenario_key}/${i.examples_block_ordinal ?? -1}/${i.row_ordinal ?? -1}`;
  const instances = new Set(run.outcomes.map((outcome) => instanceKey(outcome.instance)));
  const lastSeq = new Map<string, number>();
  doc.captures.forEach((capture, index) => {
    if (index > 0) expect(capture.id > doc.captures[index - 1].id).toBe(true);
    const key = instanceKey(capture);
    expect(instances.has(key)).toBe(true);
    const previous = lastSeq.get(key);
    if (previous !== undefined) expect(capture.seq).toBeGreaterThan(previous);
    lastSeq.set(key, capture.seq);
    expect(existsSync(join(exportDir, capture.evidence_path))).toBe(true);
  });
  const byId = new Map(doc.captures.map((capture) => [capture.id, capture]));
  const owned = new Set<string>();
  doc.groups.forEach((group, index) => {
    if (index > 0) expect(group.id > doc.groups[index - 1].id).toBe(true);
    expect([...group.capture_ids].sort()).toEqual(group.capture_ids);
    for (const id of group.capture_ids) {
      expect(owned.has(id)).toBe(false);
      owned.add(id);
      expect(byId.get(id)?.route).toBe(group.page);
    }
  });
  expect(owned.size).toBe(doc.captures.length);
}

const temporaryDirectories: string[] = [];
function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
  temporaryDirectories.length = 0;
});

function writeFrozenRun(opts: FixtureOptions): string {
  return writeFrozenRunUnder(temporaryDirectory("attest-screens-runs-"), opts);
}

async function exportRun(runDir: string, screens?: ScreensOptions) {
  return exportFrozenRun({
    runDir,
    outDir: temporaryDirectory("attest-screens-export-"),
    ...(screens === undefined ? {} : { screens }),
  });
}

function readScreens(exportDir: string): Screens {
  return screensSchema.parse(JSON.parse(readFileSync(join(exportDir, "screens.json"), "utf8")));
}

function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (value !== null && typeof value === "object")
    return Object.values(value).flatMap(stringValues);
  return [];
}

/** Hosts are private: no field of the published map may carry one. */
function expectNoHosts(doc: Screens): void {
  const hostNames = [APP_HOST.split(":")[0], THIRD_PARTY_HOST, SECOND_THIRD_PARTY_HOST];
  for (const text of stringValues(doc))
    for (const host of hostNames) expect(text).not.toContain(host);
}

function groupOf(doc: Screens, captureId: string): string | undefined {
  return doc.groups.find((group) => group.capture_ids.includes(captureId))?.id;
}

describe("screens.json export", () => {
  it("writes every landed, hashable screenshot with its page facts and rule groups", async () => {
    const exported = await exportRun(writeFrozenRun({ facts: true }));
    expect(exported.screens.path).toBe(join(exported.directory, "screens.json"));
    const doc = screensSchema.parse(
      JSON.parse(readFileSync(join(exported.directory, "screens.json"), "utf8")),
    );
    expectCrossReferencesValid(doc, exported.directory);

    const outcomes = runInstancesSchema.parse(exported.run).outcomes;
    const plainKey = outcomes[0].instance.scenario_key;
    const outlineKey = outcomes[1].instance.scenario_key;
    expect(doc.source_run_id).toBe(RUN_ID);
    expect(
      doc.captures.map((c) => [
        c.id,
        c.scenario_key,
        c.examples_block_ordinal,
        c.row_ordinal,
        c.persona,
        c.seq,
        c.step_ordinal,
        c.step_keyword,
      ]),
    ).toEqual([
      ["c000001", plainKey, undefined, undefined, "violet", 0, 0, "Given"],
      ["c000002", plainKey, undefined, undefined, "violet", 1, 1, "When"],
      // The gang's second persona: lowercased to the server's slug; the
      // evidence path keeps the directory's real spelling.
      ["c000003", plainKey, undefined, undefined, "tina", 2, 2, "Then"],
      ["c000004", outlineKey, 0, 0, "violet", 0, 0, "When"],
    ]);
    const [first, second, third, fourth] = doc.captures;
    expect(second).toMatchObject({
      step_text: "Violet enters the code from the email",
      action_label: "Type the code",
      status: "ok",
      surface: "web",
      route: "/signup/verify",
      title: "Verify email",
      viewport: { width: 1280, height: 800 },
      evidence_path: `scenarios/${PLAIN}/violet/web/002-act.png`,
      struct_hash: S1,
      alert: false,
    });
    expect(third).toMatchObject({
      status: "error",
      alert: true,
      struct_hash: S2,
      evidence_path: `scenarios/${PLAIN}/Tina/web/001-act.png`,
    });
    for (const [capture, png] of [
      [first, FLAT],
      [second, BRIGHT],
      [third, DARK],
      [fourth, STRIPES],
    ] as const) {
      const bytes = readFileSync(join(exported.directory, capture.evidence_path));
      expect(bytes.equals(png)).toBe(true);
      expect(capture.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
      expect(capture.dhash).toBe(dhashPng(png));
    }
    expect(doc.groups).toEqual([
      { id: "g0001", capture_ids: ["c000001"], page: "/signup", judged_by: "rule" },
      // One screen across scenarios: equal outline, though the pixels differ.
      {
        id: "g0002",
        capture_ids: ["c000002", "c000004"],
        page: "/signup/verify",
        judged_by: "rule",
      },
      { id: "g0003", capture_ids: ["c000003"], page: "/signup/verify", judged_by: "rule" },
    ]);
  });

  it("records every step with its kind, status and surfaces, captured or not", async () => {
    const exported = await exportRun(writeFrozenRun({ facts: true }));
    const doc = screensSchema.parse(
      JSON.parse(readFileSync(join(exported.directory, "screens.json"), "utf8")),
    );
    const outcomes = runInstancesSchema.parse(exported.run).outcomes;
    const plainKey = outcomes[0].instance.scenario_key;
    const plain = (doc.steps ?? []).filter((step) => step.scenario_key === plainKey);
    expect(plain).toEqual([
      {
        scenario_key: plainKey,
        step_ordinal: 0,
        step_keyword: "Given",
        step_text: "Violet opens the signup page",
        persona: "violet",
        kind: "action",
        status: "passed",
        surfaces: ["web"],
      },
      {
        scenario_key: plainKey,
        step_ordinal: 1,
        step_keyword: "When",
        step_text: "Violet enters the code from the email",
        persona: "violet",
        kind: "action",
        status: "passed",
        surfaces: ["web"],
      },
      {
        scenario_key: plainKey,
        step_ordinal: 2,
        step_keyword: "Then",
        step_text: "Tina sees the wrong-code banner",
        persona: "tina",
        kind: "action",
        status: "passed",
        surfaces: ["web"],
      },
      // No screenshot shows this step; the map still needs to know it ran, where, and how it ended.
      {
        scenario_key: plainKey,
        step_ordinal: 3,
        step_keyword: "Then",
        step_text: "the code is accepted by the API",
        persona: "violet",
        kind: "verification",
        status: "failed",
        surfaces: ["api"],
      },
    ]);
    // Every capture names one of its instance's recorded steps (the server rejects one that does not).
    for (const capture of doc.captures) {
      expect(
        (doc.steps ?? []).some(
          (step) =>
            step.scenario_key === capture.scenario_key &&
            step.row_ordinal === capture.row_ordinal &&
            step.step_ordinal === capture.step_ordinal,
        ),
      ).toBe(true);
    }
  });

  it("names each page's site and source file, keeping hosts out of the published map", async () => {
    const exported = await exportRun(writeFrozenRun({ facts: true, hosts: true }), {
      origins: { slack: [THIRD_PARTY_HOST] },
      sources: [
        {
          file: "examples/shop/app/(account)/signup/page.tsx",
          segments: [{ kind: "static", value: "signup" }],
        },
        {
          file: "examples/shop/app/(account)/signup/verify/page.tsx",
          segments: [
            { kind: "static", value: "signup" },
            { kind: "static", value: "verify" },
          ],
        },
      ],
    });
    const doc = readScreens(exported.directory);
    expectNoHosts(doc);
    expect(doc.captures.map((c) => [c.route, c.origin, c.source])).toEqual([
      ["/signup", "app", "examples/shop/app/(account)/signup/page.tsx"],
      ["/signup/verify", "app", "examples/shop/app/(account)/signup/verify/page.tsx"],
      // A third party's page keeps its route and gets no source from this repo.
      ["/signup/verify", "slack", undefined],
      ["/signup/verify", "app", "examples/shop/app/(account)/signup/verify/page.tsx"],
    ]);
    // One route on two sites is two pages, never one group: the app's and the
    // third party's verify pages share an outline and pixels, so only the site splits them.
    expect(groupOf(doc, "c000002")).not.toBe(groupOf(doc, "c000003"));
    for (const group of doc.groups) {
      const origins = new Set(
        group.capture_ids.map((id) => doc.captures.find((c) => c.id === id)?.origin),
      );
      expect(origins.size).toBe(1);
    }
  });

  it("gives no host source files when the run never says which one is the app", async () => {
    const sources = [
      {
        file: "examples/shop/app/(account)/signup/verify/page.tsx",
        segments: [
          { kind: "static" as const, value: "signup" },
          { kind: "static" as const, value: "verify" },
        ],
      },
    ];
    // Two unnamed hosts: the most common one is labelled app, but that is a guess.
    const guessed = await exportRun(writeFrozenRun({ facts: true, hosts: true }), { sources });
    const doc = readScreens(guessed.directory);
    expect(doc.captures.map((c) => c.source)).toEqual(doc.captures.map(() => undefined));
    expect(guessed.screens.diagnostics.map((d) => d.code)).toContain(SOURCES_SKIPPED_CODE);
    // Naming the app host is what earns its pages their files.
    const named = readScreens(
      (
        await exportRun(writeFrozenRun({ facts: true, hosts: true }), {
          origins: { app: [APP_HOST] },
          sources,
        })
      ).directory,
    );
    expect(named.captures.map((c) => [c.route, c.origin, c.source])).toEqual([
      ["/signup", "app", undefined],
      ["/signup/verify", "app", "examples/shop/app/(account)/signup/verify/page.tsx"],
      ["/signup/verify", "external", undefined],
      ["/signup/verify", "app", "examples/shop/app/(account)/signup/verify/page.tsx"],
    ]);
  });

  it("labels every unnamed host external once the caller names the app, however common it is", async () => {
    // The fixture's app.example host has the most captures; here the caller
    // names the other host as the app, so frequency must not relabel it.
    const doc = readScreens(
      (
        await exportRun(writeFrozenRun({ facts: true, hosts: true }), {
          origins: { app: [THIRD_PARTY_HOST] },
        })
      ).directory,
    );
    expect(doc.captures.map((c) => c.origin)).toEqual(["external", "external", "app", "external"]);
  });

  it("keeps two unnamed outside sites apart while publishing both as external", async () => {
    const exported = await exportRun(
      writeFrozenRun({ facts: true, hosts: true, secondThirdParty: true }),
    );
    const doc = readScreens(exported.directory);
    expectNoHosts(doc);
    // c000003 and c000004 are one route, outline and image on two different outside hosts.
    expect(doc.captures.map((c) => [c.id, c.route, c.origin, c.dhash])).toEqual([
      ["c000001", "/signup", "app", dhashPng(FLAT)],
      ["c000002", "/signup/verify", "app", dhashPng(BRIGHT)],
      ["c000003", "/signup/verify", "external", dhashPng(BRIGHT)],
      ["c000004", "/signup/verify", "external", dhashPng(BRIGHT)],
    ]);
    expect(groupOf(doc, "c000003")).not.toBe(groupOf(doc, "c000004"));
    expectCrossReferencesValid(doc, exported.directory);
  });

  it("refuses an invalid site label before writing anything", async () => {
    const outDir = join(temporaryDirectory("attest-screens-export-"), "out");
    await expect(
      exportFrozenRun({
        runDir: writeFrozenRun({ facts: true, hosts: true }),
        outDir,
        screens: { origins: { Slack: [THIRD_PARTY_HOST] } },
      }),
    ).rejects.toThrow('invalid screens origin label "Slack"');
    expect(existsSync(outDir)).toBe(false);
  });

  it("writes no site labels for a run that stayed on one host", async () => {
    const doc = readScreens(
      (await exportRun(writeFrozenRun({ facts: true, hosts: "app-only" }))).directory,
    );
    expect(doc.captures.length).toBeGreaterThan(0);
    expect(doc.captures.every((c) => c.origin === undefined)).toBe(true);
  });

  it("names every left-out screenshot by reason and never emits it", async () => {
    const exported = await exportRun(writeFrozenRun({ facts: true }));
    const doc = screensSchema.parse(
      JSON.parse(readFileSync(join(exported.directory, "screens.json"), "utf8")),
    );
    const paths = doc.captures.map((capture) => capture.evidence_path);
    expect(paths).not.toContain(`scenarios/${PLAIN}/violet/web/003-act.png`);
    expect(paths).not.toContain(`scenarios/${ROW1}/violet/web/001-act.png`);
    const detail = z.strictObject({
      reason: z.string(),
      count: z.number(),
      examples: z.array(z.string()),
    });
    expect(
      exported.screens.diagnostics.map((d) => ({
        severity: d.severity,
        code: d.code,
        ...detail.parse(d.detail),
      })),
    ).toEqual([
      {
        severity: "warning",
        code: SCREEN_SKIPPED_CODE,
        reason: "not-landed",
        count: 1,
        examples: [`scenarios/${PLAIN}/violet/web/003-act.png`],
      },
      {
        severity: "warning",
        code: SCREEN_SKIPPED_CODE,
        reason: "undecodable-image",
        count: 1,
        examples: [`scenarios/${ROW1}/violet/web/001-act.png`],
      },
    ]);
  });

  it("is byte-deterministic across exports of one frozen run", async () => {
    const runDir = writeFrozenRun({ facts: true });
    const first = await exportRun(runDir);
    const second = await exportRun(runDir);
    const bytes = (dir: string) => readFileSync(join(dir, "screens.json"));
    expect(bytes(first.directory).equals(bytes(second.directory))).toBe(true);
    expect(bytes(first.directory).toString("utf8").endsWith("}\n")).toBe(true);
  });

  it("places screenshots of staged file:// fixtures by fixture location, never an undeclared path", async () => {
    const exported = await exportRun(writeFrozenRun({ facts: true, files: true }), {
      // A catch-all matches any path; a fixture file is still not one of the app's routes.
      sources: [
        { file: "app/[...slug]/page.tsx", segments: [{ kind: "catch-all", optional: false }] },
      ],
    });
    const doc = readScreens(exported.directory);
    expectCrossReferencesValid(doc, exported.directory);
    const byPath = new Map(doc.captures.map((c) => [c.evidence_path, c]));
    expect(byPath.get(`scenarios/${PLAIN}/violet/web/001-goto.png`)?.route).toBe(
      encodeURI(FILE_FIXTURES["/signup"]),
    );
    expect(byPath.get(`scenarios/${PLAIN}/violet/web/002-act.png`)?.route).toBe(
      encodeURI(FILE_FIXTURES["/signup/verify"]),
    );
    expect(doc.captures.every((c) => c.surface === "web" && c.origin === undefined)).toBe(true);
    expect(doc.captures.every((c) => c.source === undefined)).toBe(true);
    expect(byPath.has(`scenarios/${ROW0}/violet/web/001-act.png`)).toBe(false);
    const privateDir = UNSTAGED_FILE_ROUTE.split("/").slice(0, 3).join("/");
    for (const text of stringValues(doc)) expect(text).not.toContain(privateDir);
    const reasons = exported.screens.diagnostics.map((d) =>
      z.object({ reason: z.string(), examples: z.array(z.string()) }).parse(d.detail),
    );
    expect(reasons).toContainEqual({
      reason: "unstaged-file-page",
      examples: [`scenarios/${ROW0}/violet/web/001-act.png`],
    });
  });

  it("keeps a fixture page and an http page at the same path apart", async () => {
    const exported = await exportRun(writeFrozenRun({ facts: true, files: "mixed" }), {
      // A catch-all matches any path, a fixture file's included.
      sources: [
        { file: "app/[...slug]/page.tsx", segments: [{ kind: "catch-all", optional: false }] },
      ],
    });
    const doc = readScreens(exported.directory);
    expectCrossReferencesValid(doc, exported.directory);
    expectNoHosts(doc);
    // Their pixels are equal, so the export holds one file and both name it.
    const shared = `scenarios/${PLAIN}/violet/web/001-goto.png`;
    const sharing = doc.captures.filter((capture) => capture.evidence_path === shared);
    const file = sharing.find((capture) => capture.source === undefined);
    const http = sharing.find((capture) => capture.source !== undefined);
    if (file === undefined || http === undefined) throw new Error("both captures must publish");
    // Same route, outline and pixels: only the scheme says they are two sites.
    expect([file.route, file.struct_hash, file.dhash]).toEqual([
      http.route,
      http.struct_hash,
      http.dhash,
    ]);
    expect(groupOf(doc, file.id)).not.toBe(groupOf(doc, http.id));
    expect(http.source).toBe("app/[...slug]/page.tsx");
  });

  it("keeps unnamed screenshots in the catalog with their original step and PNG dimensions", async () => {
    const exported = await exportRun(writeFrozenRun({ facts: false }));
    expect(exported.screens.path).toBe(join(exported.directory, "screens.json"));
    const doc = readScreens(exported.directory);
    expectCrossReferencesValid(doc, exported.directory);

    expect(doc.captures.map(({ surface, route, title }) => ({ surface, route, title }))).toEqual(
      Array.from({ length: 4 }, () => ({
        surface: "native",
        route: "/unidentified-screen",
        title: "Unidentified screen",
      })),
    );
    expect(doc.captures[2]).toMatchObject({
      persona: "tina",
      step_ordinal: 2,
      step_text: "Tina sees the wrong-code banner",
      action_label: "Read the banner",
      status: "error",
      viewport: { width: 90, height: 80 },
      evidence_path: `scenarios/${PLAIN}/Tina/web/001-act.png`,
      sha256: createHash("sha256").update(DARK).digest("hex"),
      dhash: dhashPng(DARK),
    });
    expect(exported.screens.diagnostics.map((diagnostic) => diagnostic.detail?.reason)).toEqual([
      "not-landed",
      "undecodable-image",
    ]);
  });
});

function exportPaths(root: string, directory = root): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory()
        ? exportPaths(root, path)
        : [relative(root, path).split(sep).join("/")];
    })
    .sort();
}

// The receiving server's suite validates and maps this run's REAL export (its
// cross-language proof), so the files it reads are written by the producer,
// never by hand. Opt-in because it writes outside the test sandbox:
//   ATTEST_SCREENS_PRODUCER_FIXTURE=/tmp/attest-producer-fixture \
//     npx vitest run tests/publication/screens-export.test.ts -t "producer fixture"
const producerFixture = process.env.ATTEST_SCREENS_PRODUCER_FIXTURE;
describe.skipIf(producerFixture === undefined)("screens.json producer fixture", () => {
  it("writes run.json, screens.json, paths.txt and the captured PNGs", async () => {
    const out = producerFixture ?? "";
    expect(isAbsolute(out)).toBe(true);
    const exported = await exportRun(writeFrozenRun({ facts: true }));
    const screens = screensSchema.parse(
      JSON.parse(readFileSync(join(exported.directory, "screens.json"), "utf8")),
    );
    expectCrossReferencesValid(screens, exported.directory);

    rmSync(out, { recursive: true, force: true });
    mkdirSync(join(out, "export"), { recursive: true });
    for (const name of ["run.json", "screens.json"])
      copyFileSync(join(exported.directory, name), join(out, name));
    writeFileSync(join(out, "paths.txt"), `${exportPaths(exported.directory).join("\n")}\n`);
    for (const capture of screens.captures) {
      const target = join(out, "export", ...capture.evidence_path.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(exported.directory, ...capture.evidence_path.split("/")), target);
    }
    expect(
      readFileSync(join(out, "screens.json")).equals(readFileSync(exported.screens.path ?? "")),
    ).toBe(true);
  });
});
