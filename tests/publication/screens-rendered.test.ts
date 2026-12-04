import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";

import { parseRunReport } from "../../src/index.js";
import { dhashPng } from "../../src/publication/screens/dhash.js";
import {
  type ScreenCaptureInput,
  buildScreensDocument,
} from "../../src/publication/screens/screens-file.js";
import { grayPng } from "./png-encode.js";
import { PLAIN, ROW0, writeFrozenRun } from "./screens-fixture.js";

const EMAIL_PNG = grayPng(640, 900, (x) => (x * 3) % 256);
const TUI_PNG = grayPng(866, 564, (_x, y) => (y * 5) % 256);
const PLAIN_KEY = "a".repeat(64);
const ROW_KEY = "b".repeat(64);
const STARTED_AT = "2026-10-20T00:00:00.000Z";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

// Strict: an unknown key, or an `origin` on a non-web capture, fails the parse.
const renderedCaptureSchema = z.strictObject({
  id: z.string(),
  scenario_key: z.string(),
  examples_block_ordinal: z.number().optional(),
  row_ordinal: z.number().optional(),
  persona: z.string(),
  seq: z.number(),
  step_ordinal: z.number(),
  step_keyword: z.string(),
  step_text: z.string(),
  action_label: z.string(),
  status: z.enum(["ok", "error", "timeout"]),
  surface: z.enum(["email", "tui"]),
  route: z.string(),
  title: z.string(),
  viewport: z.strictObject({ width: z.number(), height: z.number() }),
  evidence_path: z.string(),
  sha256: z.string(),
  dhash: z.string(),
  struct_hash: z.string(),
  alert: z.boolean(),
});

function operation(surface: string, subAction: Record<string, unknown>) {
  return {
    call: { surface, module: "rendered", verb: "read" },
    status: "passed",
    durationMs: 0,
    diagnostics: [],
    evidence: [],
    envelope: {
      version: 1,
      status: "completed",
      data: null,
      diagnostics: [],
      evidence: [],
      llm: [],
      subActions: [subAction],
      timing: { startedAt: STARTED_AT, durationMs: 0 },
    },
    checks: [],
  };
}

function rendered(path: string, label: string, page: Record<string, unknown>) {
  return {
    seq: 1,
    executor: "screen",
    kind: "capture",
    label,
    status: "completed",
    durationMs: 0,
    failureMessage: null,
    cacheStatus: null,
    llm: null,
    evidence: [{ kind: "screenshot", path, label: `capture: ${label}` }],
    page,
  };
}

async function build(opts: { hosts?: boolean; emailRoute?: string; tuiRoute?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "attest-screens-rendered-"));
  directories.push(root);
  const runDir = writeFrozenRun(root, { facts: true, ...(opts.hosts ? { hosts: true } : {}) });
  const raw = JSON.parse(readFileSync(join(runDir, "run-report.json"), "utf8"));
  const plain = raw.scenarios.find(
    (s: { scenarioInstanceId: string }) => s.scenarioInstanceId === PLAIN,
  );
  plain.report.steps[3].operations.push(
    operation(
      "api",
      rendered("screen/001-email.png", "Email: Your sign-in code: ••• •••", {
        surface: "email",
        route: opts.emailRoute ?? "/mail/sign-in-code",
        title: "Your sign-in code: ••• •••",
        viewport: { width: 640, height: 900 },
        alert: false,
        structHash: "",
      }),
    ),
  );
  const row = raw.scenarios.find(
    (s: { scenarioInstanceId: string }) => s.scenarioInstanceId === ROW0,
  );
  row.report.steps.push({
    ...row.report.steps[0],
    stepText: "Violet checks her status in the CLI",
    phase: "then",
    operations: [
      operation(
        "cli",
        rendered("screen/001-tui.png", "Terminal: acme status", {
          surface: "tui",
          route: "acme status --team team_123",
          title: "Signed in as <email>",
          viewport: { width: 100, height: 30 },
          alert: false,
          structHash: "0123456789abcdef",
        }),
      ),
    ],
  });
  const report = parseRunReport(raw);
  // Set past the report's own parse, which already refuses an empty route:
  // the catalog must refuse it on its own, whatever reaches it.
  if (opts.tuiRoute !== undefined) {
    const scenario = report.scenarios.find((s) => s.scenarioInstanceId === ROW0);
    const page = scenario?.report.steps.at(-1)?.operations[0]?.envelope?.subActions[0]?.page;
    if (page === undefined) throw new Error("fixture lost its terminal capture");
    page.route = opts.tuiRoute;
  }
  for (const [instance, path, png] of [
    [PLAIN, "screen/001-email.png", EMAIL_PNG],
    [ROW0, "screen/001-tui.png", TUI_PNG],
  ] as const) {
    const file = join(runDir, "scenarios", instance, "violet", path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, png);
  }
  return buildScreensDocument({
    report,
    instances: new Map([
      [PLAIN, { scenario_key: PLAIN_KEY }],
      [ROW0, { scenario_key: ROW_KEY, examples_block_ordinal: 0, row_ordinal: 0 }],
    ]),
    exportDir: runDir,
    // Sources attach to web pages only; a rendered screen never gets one.
    screens: { sources: [{ file: "examples/shop/app/mail/page.tsx", segments: [] }] },
  });
}

describe("screens.json — rendered email and terminal captures", () => {
  it("writesAnEmailCaptureWithTheEmailContractFields", async () => {
    const { document, diagnostics } = await build();
    // The fixture's own unlanded and unknown-instance web shots are skipped;
    // neither rendered capture is.
    const skipped = diagnostics.flatMap(
      (d) =>
        z
          .strictObject({ reason: z.string(), count: z.number(), examples: z.array(z.string()) })
          .parse(d.detail).examples,
    );
    expect(skipped.filter((path) => path.includes("/screen/"))).toEqual([]);
    const email = document?.captures.find((capture) => capture.surface === "email");
    expect(renderedCaptureSchema.parse(email)).toEqual({
      id: expect.stringMatching(/^c\d{6}$/),
      scenario_key: PLAIN_KEY,
      persona: "violet",
      seq: 3,
      step_ordinal: 3,
      step_keyword: "Then",
      step_text: "the code is accepted by the API",
      action_label: "Email: Your sign-in code: ••• •••",
      status: "ok",
      surface: "email",
      route: "/mail/sign-in-code",
      title: "Your sign-in code: ••• •••",
      viewport: { width: 640, height: 900 },
      evidence_path: `scenarios/${PLAIN}/violet/screen/001-email.png`,
      sha256: createHash("sha256").update(EMAIL_PNG).digest("hex"),
      dhash: dhashPng(EMAIL_PNG),
      struct_hash: "",
      alert: false,
    });
  });

  it("writesATerminalCaptureByItsCommandLine", async () => {
    const { document } = await build();
    const tui = document?.captures.find((capture) => capture.surface === "tui");
    expect(renderedCaptureSchema.parse(tui)).toMatchObject({
      scenario_key: ROW_KEY,
      examples_block_ordinal: 0,
      row_ordinal: 0,
      step_ordinal: 1,
      surface: "tui",
      route: "acme status --team team_123",
      title: "Signed in as <email>",
      viewport: { width: 100, height: 30 },
      struct_hash: "0123456789abcdef",
      evidence_path: `scenarios/${ROW0}/violet/screen/001-tui.png`,
      dhash: dhashPng(TUI_PNG),
    });
    const group = document?.groups.find((g) => g.capture_ids.includes(tui?.id ?? ""));
    expect(group?.page).toBe("acme status --team team_123");
    expect(group?.capture_ids).toEqual([tui?.id]);
  });

  it("marksTheEmailStepAsAnEmailStepBesideItsCallSurface", async () => {
    const { document } = await build();
    const step = document?.steps?.find((s) => s.scenario_key === PLAIN_KEY && s.step_ordinal === 3);
    expect(step?.surfaces).toEqual(["api", "email"]);
    const cli = document?.steps?.find((s) => s.scenario_key === ROW_KEY && s.step_ordinal === 1);
    expect(cli?.surfaces).toEqual(["cli"]);
  });

  it("namesNoSiteForARenderedScreenEvenWhenTheRunSpansSites", async () => {
    const { document } = await build({ hosts: true });
    const web = document?.captures.filter((capture) => capture.surface === "web") ?? [];
    expect(web.every((capture) => capture.origin !== undefined)).toBe(true);
    for (const surface of ["email", "tui"]) {
      const capture = document?.captures.find((c) => c.surface === surface);
      expect(capture).toBeDefined();
      renderedCaptureSchema.parse(capture);
    }
  });

  it.each([
    { name: "an empty terminal route", tuiRoute: "", path: "screen/001-tui.png" },
    {
      name: "a terminal route with a control character",
      tuiRoute: `acme status${String.fromCharCode(9)}--team`,
      path: "screen/001-tui.png",
    },
    {
      name: "a terminal route over 512 bytes",
      tuiRoute: `ox ${"a".repeat(510)}`,
      path: "screen/001-tui.png",
    },
    {
      name: "an email route that is not a path",
      emailRoute: "mail/sign-in-code",
      path: "screen/001-email.png",
    },
  ])("leavesOutACaptureWith $name and says why", async ({ path, ...route }) => {
    const { document, diagnostics } = await build(route);
    const surface = path.endsWith("tui.png") ? "tui" : "email";
    expect(document?.captures.some((capture) => capture.surface === surface)).toBe(false);
    const skipped = diagnostics.map((d) =>
      z
        .strictObject({ reason: z.string(), count: z.number(), examples: z.array(z.string()) })
        .parse(d.detail),
    );
    const invalid = skipped.find((detail) => detail.reason === "invalid-page-facts");
    expect(invalid?.examples.some((example) => example.endsWith(`/violet/${path}`))).toBe(true);
  });

  it("keepsEmailOutOfWhatACustomExporterMayWrite", () => {
    // Custom exporters write web, native and terminal captures; their writer
    // skips an email one, so the input type does not offer it.
    expectTypeOf<ScreenCaptureInput["surface"]>().toEqualTypeOf<"web" | "native" | "tui">();
  });
});
