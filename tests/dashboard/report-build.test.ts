// The report is written inside the run directory and travels with it, so every
// asset reference must be embedded text or a relative path to a file that exists.

import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Operation, RunEvent } from "../../src/contracts/index.js";
import {
  MAX_INLINE_TEXT_BYTES,
  NotARunDirectoryError,
  REPORT_FILENAME,
  RunRecordError,
  SCENARIO_PAGES_DIR_NAME,
  SCENARIO_PAGES_MANIFEST_FILENAME,
  ScenarioPageRenderError,
  buildStaticReport,
  renderStaticReport,
  scenarioPagePath,
  setTempNameEntropyForTest,
  tempPathFor,
  writeStaticReport,
} from "../../src/dashboard/report-build.js";
import { renderScenarioBodyHtml } from "../../src/dashboard/scenario-view.js";
import { scenarioViewModelFromFold } from "../../src/dashboard/view-model.js";
import {
  RunEventEmitter,
  buildRunReport,
  foldRunEvents,
  serializeRunReport,
} from "../../src/events/index.js";
import { FoldError } from "../../src/events/reducer.js";
import { RUN_REPORT_VERSION } from "../../src/index.js";
import { must } from "../helpers/must.js";
import { stageSyntheticRun, syntheticInstanceId } from "../helpers/synthetic-run.js";

const T0 = Date.UTC(2026, 7, 26, 9, 0, 0);
const RUN_ID = "run_boh2fixture";
const INSTANCE = "checkout-cart--add-a-widget";
const SMALL_SHOT = "web/001-openCart.png";
const HUGE_SHOT = "web/002-addItem.png";
const DRAWN = '<img class="screenshot" loading="lazy"';
const NETWORK_LOG = "web/network.jsonl";
// A capture whose kind the shared renderer has no panel for; evidence kinds are
// an open kebab-case slug.
const SCREENCAST = "web/session.webm";
const SCREENCAST_KIND = "screencast";
// The last bytes of that file: they would appear on the page if the build
// tailed it into a panel.
const SCREENCAST_TAIL = "SCREENCAST-TAIL-MARKER";

// The run makes two LLM-capable calls, one that reached the model and one served
// from cache, so the derived cache-hit rate is 50% and an all-zero rollup
// cannot produce it.
const REACHED_THE_MODEL = {
  promptTokens: 1_200,
  completionTokens: 340,
  reasoningTokens: 0,
  // Anthropic reports cache reads as a SIBLING of promptTokens, not a subset.
  cachedInputTokens: 4_000,
  inferenceTimeMs: 2_500,
  model: "anthropic/claude-sonnet-5",
};
const SERVED_FROM_CACHE = {
  promptTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  cachedInputTokens: 0,
  inferenceTimeMs: 3,
  model: "anthropic/claude-sonnet-5",
};

const OPEN_CART: Operation = {
  call: { surface: "web", module: "cart", verb: "openCart" },
  status: "passed",
  durationMs: 40,
  diagnostics: [],
  // Only what a web verb records: screenshot, dom, console. The executor emits
  // no ref for `web/network.jsonl`, so it reaches the report only through
  // `evidence-pulled`.
  evidence: [{ kind: "screenshot", path: SMALL_SHOT, label: "openCart after-screenshot" }],
  envelope: {
    version: 1,
    status: "completed",
    data: { ok: true },
    diagnostics: [],
    evidence: [],
    llm: [REACHED_THE_MODEL],
    subActions: [],
    timing: { startedAt: new Date(T0).toISOString(), durationMs: 40 },
  },
  checks: [{ check: "the cart is empty", expr: ".count == 0", outcome: "passed", actual: null }],
};

const addItem = (screencast: boolean): Operation => ({
  call: { surface: "web", module: "cart", verb: "addItem" },
  status: "failed",
  durationMs: 55,
  diagnostics: [],
  evidence: [
    { kind: "screenshot", path: HUGE_SHOT },
    ...(screencast ? [{ kind: SCREENCAST_KIND, path: SCREENCAST }] : []),
  ],
  envelope: {
    version: 1,
    status: "completed",
    data: { badge: 0 },
    diagnostics: [],
    evidence: [],
    llm: [SERVED_FROM_CACHE],
    subActions: [],
    timing: { startedAt: new Date(T0 + 500).toISOString(), durationMs: 55 },
  },
  checks: [{ check: "the cart badge shows 1", expr: ".badge == 1", outcome: "failed", actual: 0 }],
});

// - `mid-step`: died during the walk, before the teardown pull, so no evidence
//   landed.
// - `after-scenario`: evidence pulled and `scenario-finished` written, then the
//   run died before finalizing. This crash has evidence on disk.
// - `run`: the run finished and published its report.
type JournalEnd = "mid-step" | "after-scenario" | "run";

function fixtureEvents(end: JournalEnd, screencast = false): RunEvent[] {
  let now = T0 - 100;
  const emitter = new RunEventEmitter({
    clock: {
      now: () => {
        now += 100;
        return now;
      },
    },
  });
  emitter.emit({
    kind: "run-started",
    runId: RUN_ID,
    features: ["checkout/cart.feature"],
    network: { allowHosts: [], enforced: true, unrestricted: false },
    engine: { name: "@sageox/attest", version: "0.1.0", corpusHash: null, corpusRoot: null },
  });
  emitter.emit({
    kind: "scenario-started",
    scenarioInstanceId: INSTANCE,
    feature: "checkout/cart.feature",
    scenario: "Add a widget",
    rule: "Carts hold what was added",
    personas: ["tina"],
  });
  emitter.emit({
    kind: "session-ready",
    scenarioInstanceId: INSTANCE,
    persona: "tina",
    sessionId: "sid_tina",
    baseRelease: "attest-base-2026.08",
  });
  emitter.emit({
    kind: "step-started",
    scenarioInstanceId: INSTANCE,
    stepText: "Given tina has an empty cart",
    phase: "given",
    persona: "tina",
    source: { l2File: "business-actions/cart.md", kind: "action" },
  });
  emitter.emit({ kind: "operation-finished", scenarioInstanceId: INSTANCE, operation: OPEN_CART });
  emitter.emit({
    kind: "step-finished",
    scenarioInstanceId: INSTANCE,
    status: "passed",
    durationMs: 120,
  });
  emitter.emit({
    kind: "step-started",
    scenarioInstanceId: INSTANCE,
    stepText: "When tina adds a widget",
    phase: "when",
    persona: "tina",
    source: { l2File: "business-actions/cart.md", kind: "action" },
  });
  emitter.emit({
    kind: "operation-finished",
    scenarioInstanceId: INSTANCE,
    operation: addItem(screencast),
  });
  emitter.emit({
    kind: "step-finished",
    scenarioInstanceId: INSTANCE,
    status: "failed",
    durationMs: 90,
  });
  if (end === "mid-step") return [...emitter.events];
  emitter.emit({
    kind: "evidence-pulled",
    scenarioInstanceId: INSTANCE,
    refs: [
      { persona: "tina", path: SMALL_SHOT },
      { persona: "tina", path: NETWORK_LOG },
      { persona: "tina", path: HUGE_SHOT },
      ...(screencast ? [{ persona: "tina", path: SCREENCAST }] : []),
    ],
  });
  emitter.emit({
    kind: "scenario-finished",
    scenarioInstanceId: INSTANCE,
    outcome: "failed",
    sessionStatus: "completed",
    diagnostics: [
      {
        severity: "error",
        code: "attest.runner.scenario-failed",
        message: "the cart badge shows 1: .badge == 1 but got 0",
      },
    ],
  });
  if (end === "after-scenario") return [...emitter.events];
  emitter.emit({
    kind: "run-finished",
    finalizeStatus: "failed",
    durationMs: 1200,
    browser: { mode: "real" },
    diagnostics: [],
  });
  return [...emitter.events];
}

// Only the 8-byte PNG signature the builder checks, padded out to `size`.
function pngOfSize(size: number): Buffer {
  const png = Buffer.alloc(size, 0x00);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  return png;
}

interface StagedRun {
  runDir: string;
  events: RunEvent[];
}

function stageRun(
  root: string,
  opts: { end: JournalEnd; evidence?: boolean; screencast?: boolean },
): StagedRun {
  const runDir = join(root, RUN_ID);
  mkdirSync(runDir, { recursive: true });
  const events = fixtureEvents(opts.end, opts.screencast === true);
  writeFileSync(
    join(runDir, "events.jsonl"),
    `${events.map((e) => JSON.stringify(e)).join("\n")}\n`,
  );
  if (opts.end === "run") {
    writeFileSync(
      join(runDir, "run-report.json"),
      serializeRunReport(buildRunReport(foldRunEvents(events))),
    );
  }
  if (opts.evidence === true) {
    const personaDir = join(runDir, "scenarios", INSTANCE, "tina", "web");
    mkdirSync(personaDir, { recursive: true });
    writeFileSync(join(runDir, "scenarios", INSTANCE, "tina", SMALL_SHOT), pngOfSize(2_048));
    writeFileSync(join(runDir, "scenarios", INSTANCE, "tina", HUGE_SHOT), pngOfSize(1_500_001));
    writeFileSync(
      join(runDir, "scenarios", INSTANCE, "tina", NETWORK_LOG),
      networkJsonl(MAX_INLINE_TEXT_BYTES + 8_192),
    );
    if (opts.screencast === true) {
      // Over the text cap on purpose.
      writeFileSync(
        join(runDir, "scenarios", INSTANCE, "tina", SCREENCAST),
        `${" ".repeat(MAX_INLINE_TEXT_BYTES + 8_192)}${SCREENCAST_TAIL}`,
      );
    }
  }
  return { runDir, events };
}

// Shaped the way the guest writes one: coverage markers first, then the ladder,
// ending on the request that proves the tail was what got embedded. A log
// carries `truncated` only when the session buffer cap evicted earlier traffic.
function networkJsonl(atLeastBytes: number): string {
  const lines: string[] = [
    JSON.stringify({ kind: "coverage", note: "listener attached before the first navigation" }),
    JSON.stringify({
      kind: "truncated",
      dropped: 37,
      cap: 2_000,
      note: "37 earlier request(s) evicted; the session network buffer cap (2000) was reached",
    }),
  ];
  let bytes = lines.reduce((n, line) => n + line.length + 1, 0);
  let i = 0;
  while (bytes < atLeastBytes) {
    const line = JSON.stringify({
      method: "GET",
      url: `https://shop.example.test/api/items/${i}`,
      status: 200,
      durationMs: 12,
    });
    lines.push(line);
    bytes += line.length + 1;
    i += 1;
  }
  lines.push(
    JSON.stringify({
      method: "POST",
      url: "https://shop.example.test/api/cart/LAST-REQUEST",
      status: 500,
      durationMs: 41,
    }),
  );
  return `${lines.join("\n")}\n`;
}

function scenarioPageHtml(build: { path: string }): string {
  return readFileSync(scenarioPagePath(dirname(build.path), INSTANCE), "utf8");
}

function assetRefs(html: string): string[] {
  return [...html.matchAll(/(?:src|href)="([^"]*)"/g)].map((m) => m[1] as string);
}

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "attest-report-build-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the report is one self-contained file that travels with its run", () => {
  const staged = (): StagedRun =>
    stageRun(mkdtempSync(join(root, "run-")), {
      end: "run",
      evidence: true,
    });

  it("theReportLandsInsideTheRunDirectoryItDescribes", () => {
    const { runDir } = staged();
    const build = buildStaticReport({ runDir });
    expect(build.path).toBe(join(runDir, "report", "index.html"));
    expect(build.runId).toBe(RUN_ID);
    expect(build.partial).toBe(false);
    expect(build.finalizeStatus).toBe("failed");
    expect(build.scenarioCount).toBe(1);
    expect(build.passedCount).toBe(0);
  });

  it("everyAssetIsInlinedBytesOrARelativePathThatResolves", () => {
    const { runDir } = staged();
    const build = buildStaticReport({ runDir });
    const html = readFileSync(build.path, "utf8");

    const refs = assetRefs(html);
    // A page that referenced nothing would pass the loop below vacuously.
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref, `${ref} is not a relative reference`).not.toMatch(/^[a-z][a-z0-9+.-]*:/i);
      expect(ref, `${ref} is an absolute path`).not.toMatch(/^\/\/?/);
      const target = resolve(dirname(build.path), decodeURIComponent(ref));
      expect(existsOnDisk(target), `${ref} resolves to nothing`).toBe(true);
      expect(isAbsolute(ref)).toBe(false);
    }

    expect(html).not.toContain("<script");
    // The run directory's absolute path cannot survive the report being moved.
    expect(html).not.toContain(runDir);
    expect(html).not.toContain("file://");
  });

  it("everyScreenshotIsDrawnFromItsFileAtAnySizeAndNeverEmbedded", () => {
    const { runDir } = staged();
    const build = buildStaticReport({ runDir });
    const html = scenarioPageHtml(build);

    for (const shot of [SMALL_SHOT, HUGE_SHOT]) {
      expect(html).toContain(`${DRAWN} src="../../scenarios/${INSTANCE}/tina/${shot}"`);
    }
    expect(html).not.toContain("data:");
    expect(html).not.toContain("base64");
    expect(statSync(scenarioPagePath(dirname(build.path), INSTANCE)).size).toBeLessThan(400_000);
    // Only the network tail is IN the page; the screenshots are links.
    expect(build.inlined).toBe(1);
    expect(build.linked).toBe(2);
  });

  it("anEvidenceKindTheReportHasNoPanelForIsLinkedNeverCountedAsInlined", () => {
    const { runDir } = stageRun(mkdtempSync(join(root, "screencast-")), {
      end: "run",
      evidence: true,
      screencast: true,
    });
    const build = buildStaticReport({ runDir });
    const html = scenarioPageHtml(build);

    // Same one inlined as without it: the screencast is linked.
    expect(build.inlined).toBe(1);
    expect(build.linked).toBe(3);
    expect(html).toContain(
      `→ <a href="../../scenarios/${INSTANCE}/tina/${SCREENCAST}"><code>tina/${SCREENCAST}</code></a> <span class="subtle">258.0 KB · linked (the report renders no ${SCREENCAST_KIND} panel)</span>`,
    );
    // Exactly one row claims a tail is shown: the network log, which has a panel.
    expect(html.split("· last 64.0 KB shown").length - 1).toBe(1);
    expect(html).not.toContain(SCREENCAST_TAIL);
  });

  it("anOversizedLogIsEmbeddedAsItsTailAndTheRowSaysSo", () => {
    const { runDir } = staged();
    const build = buildStaticReport({ runDir });
    const html = scenarioPageHtml(build);
    expect(html).toContain("LAST-REQUEST");
    expect(html).toContain("shown");
    expect(html).toContain(`href="../../scenarios/${INSTANCE}/tina/web/network.jsonl"`);
  });

  it("aTailedNetworkCaptureKeepsItsOwnBoundsAndStatesTheReportsOwnCut", () => {
    // The capture writes its bounds at the head of the file, so embedding only
    // the trailing 64 KB would drop them and show a complete-looking ladder over
    // a capture that lost earlier traffic.
    const { runDir } = staged();
    const html = scenarioPageHtml(buildStaticReport({ runDir }));

    // Marker rows put the message in the third (1fr) cell, after an empty
    // status cell.
    expect(html).toContain(
      '<div class="req coverage"><span class="m">ℹ</span><span class="s"></span><span class="u">coverage: listener attached before the first navigation</span>',
    );
    expect(html).toContain(
      '<div class="req truncated"><span class="m">⚠</span><span class="s"></span><span class="u">truncated: 37 request(s) evicted beyond the 2000-request cap',
    );
    expect(html).toContain(
      '<div class="req elided"><span class="m">⋯</span><span class="s"></span><span class="u">elided: this report embedded only the last 64.0 KB of ',
    );
    expect(html).toContain("LAST-REQUEST");
    // The middle of the ladder is gone, so the rows above describe an actual gap.
    expect(html).not.toContain("/api/items/0");
  });

  it("theRailDerivesItsTotalsFromTheEnvelopesSoAStaleStoredRollupCannotContradictTheRows", () => {
    // The header rail and the scenario rows both derive cost from the
    // envelopes, so the rail must state what the operations state even when
    // the stored `llmTotals` is stale.
    const { runDir } = stageRun(mkdtempSync(join(root, "stale-rollup-")), {
      end: "run",
      evidence: true,
    });
    const reportPath = join(runDir, "run-report.json");
    const doc = JSON.parse(readFileSync(reportPath, "utf8")) as {
      llmTotals: Record<string, number>;
    };
    for (const key of Object.keys(doc.llmTotals)) doc.llmTotals[key] = 0;
    writeFileSync(reportPath, JSON.stringify(doc));

    const html = readFileSync(buildStaticReport({ runDir }).path, "utf8");
    // One call reached the model (sonnet-5: 1200·$2/M + 4000·$0.20/M cache
    // read + 340·$10/M = $0.0066), one was served from cache; 2500 + 3 ms of
    // provider time.
    expect(html).toContain('<span class="v">$0.0066</span><span class="l">Total cost</span>');
    expect(html).toContain(
      '<span class="v">1 LLM calls · 50% cache hits</span><span class="l">LLM</span>',
    );
    expect(html).toContain('<span class="v">2.50 s</span><span class="l">Inference time</span>');
    expect(html).not.toContain("no LLM activity");
  });
});

describe("evidence is read from inside the run directory, and only from there", () => {
  // Invented, never a real credential.
  const CANARY = "SYNTHETIC-CANARY-NOT-A-REAL-SECRET";

  function outsideFile(name: string, contents: string | Buffer): string {
    const dir = mkdtempSync(join(root, "outside-"));
    const file = join(dir, name);
    writeFileSync(file, contents);
    return file;
  }

  it("aSymlinkPlantedOverALandedEvidenceFileIsNotFollowedOutOfTheRun", () => {
    // Anything with write access to the runs tree after the run could swap a
    // landed capture for a link to a private file, and a purely lexical
    // containment check would inline it.
    const { runDir } = stageRun(mkdtempSync(join(root, "symlink-file-")), {
      end: "run",
      evidence: true,
    });
    const landed = join(runDir, "scenarios", INSTANCE, "tina", NETWORK_LOG);
    rmSync(landed);
    symlinkSync(outsideFile("id_rsa", CANARY), landed);

    const build = buildStaticReport({ runDir });
    const html = scenarioPageHtml(build);
    expect(html).not.toContain(CANARY);
    expect(build.inlined).toBe(0);
    expect(html).toContain(`<code>tina/${NETWORK_LOG}</code>`);
  });

  it("aSymlinkedDirectoryOnTheWayToAnEvidenceRefIsNotFollowedEither", () => {
    // One symlinked component anywhere on the way carries every ref under it
    // out of the run.
    const { runDir } = stageRun(mkdtempSync(join(root, "symlink-dir-")), {
      end: "run",
      evidence: true,
    });
    const elsewhere = dirname(outsideFile("network.jsonl", CANARY));
    writeFileSync(join(elsewhere, "001-openCart.png"), pngOfSize(2_048));
    const personaWeb = join(runDir, "scenarios", INSTANCE, "tina", "web");
    rmSync(personaWeb, { recursive: true });
    symlinkSync(elsewhere, personaWeb);

    const build = buildStaticReport({ runDir });
    const html = scenarioPageHtml(build);
    expect(html).not.toContain(CANARY);
    // An `<img>` on the link would load the far side's bytes.
    expect(html).not.toContain("<img");
    expect(build.inlined).toBe(0);
    expect(build.linked).toBe(0);
  });

  it("aRunDirectoryReachedThroughASymlinkStillResolvesItsOwnEvidence", () => {
    // Containment compares resolved paths on both sides, so a runs tree under a
    // symlinked parent (every macOS `/tmp` path) is not mistaken for an escape.
    const real = mkdtempSync(join(root, "real-runs-"));
    const { runDir } = stageRun(real, { end: "run", evidence: true });
    const link = join(mkdtempSync(join(root, "link-runs-")), "runs");
    symlinkSync(real, link);

    const build = buildStaticReport({ runDir: join(link, RUN_ID) });
    expect(build.inlined).toBe(1);
    expect(build.linked).toBe(2);
  });
});

describe("the page is written into the run directory, never through a link out of it", () => {
  // Invented, never a real credential.
  const CANARY = "SYNTHETIC-CANARY-NOT-A-REAL-SECRET";

  it("aSymlinkPlantedAtThePagesOwnTempPathIsNotWrittenThrough", () => {
    // A temp whose path an attacker can predict can be pre-planted as a symlink,
    // and a plain `w` open follows it: the page lands in the victim and the
    // rename moves the symlink into place.
    const { runDir } = stageRun(mkdtempSync(join(root, "symlink-temp-")), {
      end: "run",
      evidence: true,
    });
    const victimDir = mkdtempSync(join(root, "victim-"));
    const victim = join(victimDir, "victim.env");
    writeFileSync(victim, CANARY);
    const reportDir = join(runDir, "report");
    mkdirSync(reportDir, { recursive: true });

    // The temp name carries `randomBytes(6)`, so a symlink at a guessed path is
    // never the open target and the case would pass with `wx` regressed to `w`.
    // Pinning the entropy puts the exclusive create under test.
    const restoreEntropy = setTempNameEntropyForTest(() => "0123456789ab");
    const planted = tempPathFor(reportDir, join(reportDir, REPORT_FILENAME));
    symlinkSync(victim, planted);
    try {
      expect(() => buildStaticReport({ runDir })).toThrowError(/EEXIST/);
    } finally {
      restoreEntropy();
    }

    expect(readFileSync(victim, "utf8")).toBe(CANARY);
    // A `wx` refusal means the path is someone else's file, so the builder
    // must not unlink it.
    expect(lstatSync(planted).isSymbolicLink()).toBe(true);

    const build = buildStaticReport({ runDir });
    expect(lstatSync(build.path).isSymbolicLink()).toBe(false);
    expect(readFileSync(build.path, "utf8")).toContain("Add a widget");
  });

  it("aSymlinkPlantedAtTheReportDirectoryItselfIsRefusedNotWrittenThrough", () => {
    // The exclusive create defends the file's path, not its parent: `mkdir -p`
    // succeeds through a planted `report/` symlink to an existing directory.
    const { runDir } = stageRun(mkdtempSync(join(root, "symlink-report-dir-")), {
      end: "run",
      evidence: true,
    });
    const elsewhere = mkdtempSync(join(root, "report-victim-"));
    symlinkSync(elsewhere, join(runDir, "report"));

    expect(() => buildStaticReport({ runDir })).toThrow(/symlink/);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});

describe("a screenshot that is not on the page says why — and says it once", () => {
  it("aCaptureThatIsNotAReadablePngSaysSoAndIsNotDrawn", () => {
    // A session that died mid-capture leaves a short file that is not a PNG.
    const { runDir } = stageRun(mkdtempSync(join(root, "corrupt-png-")), {
      end: "run",
      evidence: true,
    });
    writeFileSync(join(runDir, "scenarios", INSTANCE, "tina", SMALL_SHOT), "not a png at all");

    const html = scenarioPageHtml(buildStaticReport({ runDir }));
    expect(html).toContain('<span class="subtle">16 B · not a readable PNG</span>');
    expect(html).toContain(
      `Screenshot not shown here — 16 B · not a readable PNG. Recorded at <code>tina/${SMALL_SHOT}</code>.`,
    );
    expect(html).not.toContain(`src="../../scenarios/${INSTANCE}/tina/${SMALL_SHOT}"`);
    expect(html).toContain(`${DRAWN} src="../../scenarios/${INSTANCE}/tina/${HUGE_SHOT}"`);
  });

  it("aScreenshotWhoseBytesAreGoneIsNotDescribedBySizeOrLinked", () => {
    const { runDir } = stageRun(mkdtempSync(join(root, "missing-png-")), {
      end: "run",
      evidence: true,
    });
    rmSync(join(runDir, "scenarios", INSTANCE, "tina", SMALL_SHOT));

    const build = buildStaticReport({ runDir });
    const html = scenarioPageHtml(build);
    expect(html).toContain(
      `Screenshot not shown here — its bytes could not be read from the run directory. Recorded at <code>tina/${SMALL_SHOT}</code>.`,
    );
    expect(html).not.toContain(`<a href="../../scenarios/${INSTANCE}/tina/${SMALL_SHOT}"`);
    // The removed capture counts as neither inlined nor linked; these are the
    // fixture's other two captures.
    expect(build.inlined).toBe(1);
    expect(build.linked).toBe(1);
  });
});

describe("a run that never finished still renders (R6)", () => {
  it("aJournalOnlyRunRendersThePartialViewInsteadOfRefusing", () => {
    const { runDir } = stageRun(mkdtempSync(join(root, "crashed-")), { end: "mid-step" });
    const build = buildStaticReport({ runDir });
    expect(build.partial).toBe(true);
    expect(build.finalizeStatus).toBeUndefined();
    const html = readFileSync(build.path, "utf8");

    expect(html).toContain("Partial report");
    expect(html).toContain("stopped after 2 completed steps");
    expect(html).toContain("When tina adds a widget");
    expect(html).toContain(">UNFINISHED</span>");
    expect(html).not.toContain(">PASSED</span>");
    expect(html).toContain("Add a widget");
    expect(html).toContain("Rule: Carts hold what was added");
  });

  it("aCrashedRunsPageStatesTheEngineItsJournalCarriesAndNoneWhenItCarriesNone", () => {
    // A crashed run has no report, so the engine block must come from the
    // journal's `run-started`.
    const { runDir } = stageRun(mkdtempSync(join(root, "crashed-engine-")), { end: "mid-step" });
    const stamped = readFileSync(buildStaticReport({ runDir }).path, "utf8");
    expect(stamped).toContain("Partial report");
    expect(stamped).toContain("<dt>Engine</dt>");
    expect(stamped).toContain("<code>@sageox/attest 0.1.0</code>");
    expect(stamped).toContain("no committed corpus");

    const journalPath = join(runDir, "events.jsonl");
    const [started, ...rest] = readFileSync(journalPath, "utf8").split("\n");
    const { engine: _dropped, ...preV4 } = JSON.parse(started as string);
    writeFileSync(journalPath, [JSON.stringify(preV4), ...rest].join("\n"));
    const legacy = readFileSync(buildStaticReport({ runDir }).path, "utf8");
    expect(legacy).toContain("Partial report");
    expect(legacy).not.toContain("<dt>Engine</dt>");
  });

  it("aTornTrailingJournalLineIsNamedInTheBannerRatherThanDroppedSilently", () => {
    const { runDir } = stageRun(mkdtempSync(join(root, "torn-tail-")), { end: "mid-step" });
    const torn = '{"seq":9,"ts":"2026-08-26T09:00:01.000Z","kind":"step-star';
    appendFileSync(join(runDir, "events.jsonl"), torn);

    const html = readFileSync(buildStaticReport({ runDir }).path, "utf8");
    expect(html).toContain("Partial report");
    expect(html).toContain(
      // Line 10: the nine whole events the fold read, then the fragment.
      `Line 10 of the journal is a torn record — ${torn.length} bytes of a half-written event, discarded here`,
    );
    expect(html).toContain("the write itself was interrupted");
    expect(html).toContain("stopped after 2 completed steps");
  });

  it("aJournalThatEndedBetweenRecordsSaysSoInsteadOfLeavingTheReaderGuessing", () => {
    const { runDir } = stageRun(mkdtempSync(join(root, "clean-tail-")), { end: "mid-step" });
    const html = readFileSync(buildStaticReport({ runDir }).path, "utf8");
    expect(html).toContain("The journal ends on a whole record");
    expect(html).not.toContain("torn record");
  });

  it("aCrashedRunsPageStillShowsTheEvidenceThatDidLand", () => {
    // The scenario finished its teardown (evidence pulled, `scenario-finished`
    // written) and the run died before finalizing, so there is no
    // `run-report.json` and the page folds the journal.
    const { runDir } = stageRun(mkdtempSync(join(root, "crashed-with-evidence-")), {
      end: "after-scenario",
      evidence: true,
    });
    const build = buildStaticReport({ runDir });
    expect(build.partial).toBe(true);
    expect(build.finalizeStatus).toBeUndefined();
    expect(build.inlined).toBe(1);
    expect(build.linked).toBe(2);

    const html = scenarioPageHtml(build);
    expect(html).toContain("Partial report");
    expect(html).toContain(`${DRAWN} src="../../scenarios/${INSTANCE}/tina/${SMALL_SHOT}"`);
    expect(html).toContain("LAST-REQUEST");
    expect(html).toContain(`${DRAWN} src="../../scenarios/${INSTANCE}/tina/${HUGE_SHOT}"`);
    expect(html).not.toContain(runDir);
  });

  it("aCrashedRunReportsTheInferenceItActuallyBurnedNotAStatedZero", () => {
    // A fold carries no materialized rollup, so the partial page sums the
    // scenarios itself. A zero rollup would read as "this run cost nothing".
    const { runDir } = stageRun(mkdtempSync(join(root, "crashed-llm-")), { end: "mid-step" });
    const html = readFileSync(buildStaticReport({ runDir }).path, "utf8");

    expect(html).toContain('<span class="v">2</span><span class="l">Verb calls</span>');
    expect(html).toContain(
      '<span class="v">1 LLM calls · 50% cache hits</span><span class="l">LLM</span>',
    );
    // 2500 ms + 3 ms of provider time, summed across the prefix that ran.
    expect(html).toContain('<span class="v">2.50 s</span><span class="l">Inference time</span>');
    expect(html).toContain('<span class="v">$0.0066</span><span class="l">Total cost</span>');
  });

  it("thePartialPageIsTheSameFoldTheLiveDashboardWouldShow", () => {
    // Renders both the report's body and the body the SPA shows for the same
    // fold (`renderScenarioBodyHtml(model)` with no options). The report
    // suppresses the Scenario/Feature and checkpoint rows, so the invariant is
    // that those `<dl class="kv">` rows are the whole difference.
    const { runDir, events } = stageRun(mkdtempSync(join(root, "same-fold-")), {
      end: "mid-step",
    });
    const html = scenarioPageHtml(buildStaticReport({ runDir }));
    const model = must(scenarioViewModelFromFold(foldRunEvents(events), INSTANCE));

    const live = renderScenarioBodyHtml(model);
    const report = renderScenarioBodyHtml(model, {
      suppressCheckpoint: true,
      suppressIdentity: true,
    });

    expect(html).toContain(report);
    // The rows must be in the live body, or the strip below is a no-op that
    // passes on two identical strings.
    expect(live).toContain("<dt>Scenario</dt>");
    expect(live).toContain("<dt>Feature</dt>");
    expect(withoutRunLevelRows(live)).toBe(report);
  });

  it("aDirectoryWithNeitherRecordIsRefusedRatherThanRenderedEmpty", () => {
    const empty = mkdtempSync(join(root, "not-a-run-"));
    expect(() => buildStaticReport({ runDir: empty })).toThrow(NotARunDirectoryError);
    expect(existsOnDisk(join(empty, "report", "index.html"))).toBe(false);
  });

  it("aRunReportThatFailsTheStrictParseThrowsRatherThanRenderingWhatSurvived", () => {
    const { runDir } = stageRun(mkdtempSync(join(root, "garbled-")), { end: "run" });
    // The current version, so the refusal under test is the strict shape parse
    // (runId), not the version gate.
    writeFileSync(
      join(runDir, "run-report.json"),
      `{"version": ${RUN_REPORT_VERSION}, "runId": 42}`,
    );
    // A bare `toThrow()` passes for any thrown value, including a TypeError
    // from the fixture staging.
    expect(() => buildStaticReport({ runDir })).toThrow(/runId/);
    expect(() => buildStaticReport({ runDir })).toThrow(RunRecordError);
    try {
      buildStaticReport({ runDir });
    } catch (err) {
      expect((err as RunRecordError).record).toBe("report");
      expect((err as RunRecordError).file).toBe(join(runDir, "run-report.json"));
    }
    expect(existsOnDisk(join(runDir, "report", "index.html"))).toBe(false);
  });

  it("aJournalCorruptMidFileIsTheRecordsFaultAndNamesTheJournal", () => {
    // A torn tail is tolerated; a malformed line with records after it is
    // corruption.
    const { runDir } = stageRun(mkdtempSync(join(root, "corrupt-journal-")), { end: "mid-step" });
    const journalPath = join(runDir, "events.jsonl");
    const [first, ...rest] = readFileSync(journalPath, "utf8").split("\n");
    writeFileSync(journalPath, [first, "{not json", ...rest].join("\n"));

    let thrown: unknown;
    try {
      buildStaticReport({ runDir });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(RunRecordError);
    expect((thrown as RunRecordError).record).toBe("journal");
    expect((thrown as RunRecordError).file).toBe(journalPath);
    expect(existsOnDisk(join(runDir, "report", "index.html"))).toBe(false);
  });

  it("aJournalWhoseEventsContradictEachOtherIsTheRecordsFaultToo", () => {
    // Every line parses, but a second run-started cannot be folded.
    const { runDir } = stageRun(mkdtempSync(join(root, "contradictory-journal-")), {
      end: "mid-step",
    });
    const journalPath = join(runDir, "events.jsonl");
    const lines = readFileSync(journalPath, "utf8").trimEnd().split("\n");
    const last = JSON.parse(lines[lines.length - 1] as string) as { seq: number; ts: string };
    const restart = { ...JSON.parse(lines[0] as string), seq: last.seq + 1, ts: last.ts };
    writeFileSync(journalPath, `${[...lines, JSON.stringify(restart)].join("\n")}\n`);

    let thrown: unknown;
    try {
      buildStaticReport({ runDir });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(RunRecordError);
    expect((thrown as RunRecordError).record).toBe("journal");
    expect((thrown as Error).cause).toBeInstanceOf(FoldError);
  });
});

describe("every scenario gets its own page beside the run page", () => {
  const staged = (prefix = "pages-"): StagedRun =>
    stageRun(mkdtempSync(join(root, prefix)), { end: "run", evidence: true });

  function soleScenarioPage(build: ReturnType<typeof buildStaticReport>): {
    path: string;
    html: string;
  } {
    expect(build.scenarioPages).toHaveLength(1);
    const page = build.scenarioPages[0] as { scenarioInstanceId: string; path: string };
    expect(page.scenarioInstanceId).toBe(INSTANCE);
    return { path: page.path, html: readFileSync(page.path, "utf8") };
  }

  it("eachScenarioInstanceLandsAtReportScenariosIdHtmlAndTheRunPageLinksToIt", () => {
    const { runDir } = staged();
    const build = buildStaticReport({ runDir });
    const page = soleScenarioPage(build);
    expect(page.path).toBe(join(runDir, "report", SCENARIO_PAGES_DIR_NAME, `${INSTANCE}.html`));
    expect(readdirSync(join(runDir, "report", SCENARIO_PAGES_DIR_NAME))).toEqual([
      `${INSTANCE}.html`,
    ]);
    const index = readFileSync(build.path, "utf8");
    expect(index).toContain(
      `<a class="scenario-page" href="${SCENARIO_PAGES_DIR_NAME}/${INSTANCE}.html">Scenario: Add a widget</a>`,
    );
    expect(page.html).toContain('<a href="../index.html">run page</a>');
    expect(page.html).toContain("<h1>Scenario: Add a widget ");
    expect(page.html).toContain("<dt>Session</dt><dd>completed</dd>");
  });

  it("everyAssetOnAScenarioPageResolvesFromItsOwnDirectory", () => {
    const { runDir } = staged();
    const page = soleScenarioPage(buildStaticReport({ runDir }));
    const refs = assetRefs(page.html);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref, `${ref} is not a relative reference`).not.toMatch(/^[a-z][a-z0-9+.-]*:/i);
      expect(ref, `${ref} is an absolute path`).not.toMatch(/^\/\/?/);
      const target = resolve(dirname(page.path), decodeURIComponent(ref));
      expect(existsOnDisk(target), `${ref} resolves to nothing`).toBe(true);
    }
    // From report/scenarios/ the evidence is two levels up, where the run page
    // needs one.
    expect(page.html).toContain(`href="../../scenarios/${INSTANCE}/tina/${HUGE_SHOT}"`);
    expect(page.html).not.toContain(`href="../scenarios/${INSTANCE}/`);
    expect(page.html).not.toContain(runDir);
    expect(page.html).not.toContain("file://");
    expect(page.html).not.toContain("<script");
  });

  it("theRunPageIsAnIndexThatEmbedsNoScenarioBodyOnlyItsRowAndFirstFailure", () => {
    // The run page is an index: embedding every scenario's body made one
    // string that grew with the run's evidence until it passed V8's maximum
    // string length.
    const { runDir } = staged();
    const build = buildStaticReport({ runDir });
    const index = readFileSync(build.path, "utf8");
    const page = soleScenarioPage(build);

    expect(index).toContain('<li class="scenario-index-row fail">');
    expect(index).toContain(
      '<div class="failure-summary">the cart badge shows 1: .badge == 1 but got 0</div>',
    );
    expect(index).not.toContain("Gherkin steps");
    expect(index).not.toContain("data:image/png");
    expect(index).not.toContain("LAST-REQUEST");
    expect(assetRefs(index)).toEqual([`${SCENARIO_PAGES_DIR_NAME}/${INSTANCE}.html`]);
    expect(page.html).toContain("Gherkin steps");
    expect(page.html).toContain(`${DRAWN} src="../../scenarios/${INSTANCE}/tina/${SMALL_SHOT}"`);
    expect(page.html).toContain("LAST-REQUEST");
  });
  it("anIdAsLongAsTheFilesystemAllowsStillGetsAPageTheRunPageLinksTo", () => {
    // The id is a legal directory name up to NAME_MAX (255 bytes) and the
    // compiler never truncates it. The page's file name (`<id>.html`) adds five
    // bytes and the writer's temp (`.<id>.html.<pid>.<entropy>.tmp`) about 26 more.
    const fill = (length: number): string => {
      const head = "features-billing-";
      const tail = "-i0-edf0a115";
      return `${head}${"x".repeat(length - head.length - tail.length)}${tail}`;
    };
    // Fits as `<id>.html` (249 bytes): only the temp needs the bound.
    const plainId = fill(244);
    // At 255 bytes `<id>.html` cannot be a file name, so the page gets the
    // bounded form.
    const maxId = fill(255);
    expect(Buffer.byteLength(maxId, "utf8")).toBe(255);

    for (const id of [plainId, maxId]) {
      const { runDir } = staged("pages-long-id-");
      withInstanceId(runDir, id);
      const build = buildStaticReport({ runDir });
      expect(build.scenarioPages).toHaveLength(1);
      const page = build.scenarioPages[0] as { scenarioInstanceId: string; path: string };
      expect(page.scenarioInstanceId).toBe(id);
      const fileName = page.path.slice(dirname(page.path).length + 1);
      expect(Buffer.byteLength(fileName, "utf8")).toBeLessThanOrEqual(255);
      expect(fileName.endsWith(".html")).toBe(true);
      expect(fileName.startsWith(id.slice(0, 100))).toBe(true);
      if (id === plainId) expect(fileName).toBe(`${id}.html`);
      else expect(fileName).not.toBe(`${id}.html`);
      expect(readdirSync(join(runDir, "report", SCENARIO_PAGES_DIR_NAME))).toEqual([fileName]);

      const index = readFileSync(build.path, "utf8");
      expect(index).toContain(
        `<a class="scenario-page" href="${SCENARIO_PAGES_DIR_NAME}/${fileName}">Scenario: Add a widget</a>`,
      );
      for (const ref of assetRefs(index)) {
        expect(existsOnDisk(resolve(dirname(build.path), decodeURIComponent(ref)))).toBe(true);
      }
      const html = readFileSync(page.path, "utf8");
      expect(html).toContain(`href="../../scenarios/${id}/tina/${HUGE_SHOT}"`);
      for (const ref of assetRefs(html)) {
        expect(existsOnDisk(resolve(dirname(page.path), decodeURIComponent(ref)))).toBe(true);
      }
    }

    // The bounded form fingerprints the whole id, not the head it kept.
    const twinA = `${fill(254)}a`;
    const twinB = `${fill(254)}b`;
    expect(scenarioPagePath("/r", twinA)).not.toBe(scenarioPagePath("/r", twinB));
  });

  it("evidenceIsCountedOnceBecauseOnlyTheScenarioPageReadsIt", () => {
    // The index embeds no evidence and reads none; a run page that resolved
    // evidence again would double the counts to 4/2.
    const { runDir } = staged();
    const build = buildStaticReport({ runDir });
    expect(build.scenarioPages).toHaveLength(1);
    expect(build.inlined).toBe(1);
    expect(build.linked).toBe(2);
    expect(soleScenarioPage(build).html).toContain(DRAWN);
    expect(soleScenarioPage(build).html).toContain("LAST-REQUEST");
  });

  it("aCrashedRunsScenarioPageCarriesThePartialBannerAndTheEvidenceThatLanded", () => {
    const { runDir } = stageRun(mkdtempSync(join(root, "pages-crashed-")), {
      end: "after-scenario",
      evidence: true,
    });
    const build = buildStaticReport({ runDir });
    expect(build.partial).toBe(true);
    const page = soleScenarioPage(build);
    expect(page.html).toContain("Partial report");
    expect(page.html).toContain(">UNFINISHED</span>");
    expect(page.html).toContain(`${DRAWN} src="../../scenarios/${INSTANCE}/tina/${SMALL_SHOT}"`);
    expect(page.html).toContain("LAST-REQUEST");
    expect(page.html).toContain(`href="../../scenarios/${INSTANCE}/tina/${HUGE_SHOT}"`);
    expect(page.html).toContain("<dt>Session</dt><dd>completed</dd>");
  });

  it("aScenarioPageThatCannotBeWrittenFailsLoudlyAndLeavesNoIndexBehind", () => {
    // Pages are written first and the index last: an index over a missing
    // scenarios/ directory is a page of dead links.
    const { runDir } = staged("pages-blocked-");
    mkdirSync(join(runDir, "report"));
    writeFileSync(join(runDir, "report", SCENARIO_PAGES_DIR_NAME), "not a directory\n");

    expect(() => buildStaticReport({ runDir })).toThrow();
    expect(existsOnDisk(join(runDir, "report", REPORT_FILENAME))).toBe(false);
  });

  it("aScenarioPageThatFailsToRenderReplacesNothingOfThePreviousReport", () => {
    // Scenario pages render as they are written, so a render fault surfaces
    // mid-write. It must replace nothing, not even an earlier page that
    // rendered fine: a report mixing two builds' pages is worse than a stale one.
    const runDir = stageSyntheticRun(mkdtempSync(join(root, "pages-render-fault-")), {
      runId: "run_render_fault",
      scenarios: 2,
      shotsPerScenario: 1,
    });
    const first = buildStaticReport({ runDir });
    writeFileSync(first.path, "PREVIOUS INDEX\n");
    const [pageA, pageB] = first.scenarioPages.map((scenarioPage) => scenarioPage.path);
    for (const path of [pageA, pageB]) writeFileSync(must(path), "PREVIOUS PAGE\n");

    const page = renderStaticReport({ runDir });
    const faulty = {
      ...page,
      scenarioPages: page.scenarioPages.map((scenarioPage, i) => ({
        ...scenarioPage,
        render: (counters?: { inlined: number; linked: number }): string => {
          if (i === 1) throw new RangeError("Invalid string length");
          return scenarioPage.render(counters);
        },
      })),
    };
    let thrown: unknown;
    try {
      writeStaticReport(faulty);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ScenarioPageRenderError);
    expect((thrown as ScenarioPageRenderError).scenarioInstanceId).toBe(syntheticInstanceId(1));
    expect((thrown as Error).message).toBe("Invalid string length");
    expect(((thrown as Error).cause as Error).name).toBe("RangeError");
    expect(readFileSync(first.path, "utf8")).toBe("PREVIOUS INDEX\n");
    expect(readFileSync(must(pageA), "utf8")).toBe("PREVIOUS PAGE\n");
    expect(readFileSync(must(pageB), "utf8")).toBe("PREVIOUS PAGE\n");
    expect(readdirSync(dirname(must(pageA))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("aPageThatCannotBeRenamedIntoPlaceLeavesNoTempAndNoNewIndex", () => {
    // A directory squats on the second page's name. POSIX has no multi-file
    // commit, so the first page may already be live, but the index must not be
    // replaced.
    const runDir = stageSyntheticRun(mkdtempSync(join(root, "pages-rename-fault-")), {
      runId: "run_rename_fault",
      scenarios: 2,
      shotsPerScenario: 1,
    });
    const page = renderStaticReport({ runDir });
    const [, second] = page.scenarioPages;
    mkdirSync(must(second).path, { recursive: true });
    writeFileSync(join(must(second).path, "occupied"), "x");

    expect(() => writeStaticReport(page)).toThrow();
    expect(existsOnDisk(page.path)).toBe(false);
    const pagesDir = dirname(must(second).path);
    expect(readdirSync(pagesDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("aBuildSweepsTheStagedTempsAKilledBuildStrandedButNotFreshOnes", () => {
    // The next build removes this module's temps only once they are old enough
    // that no live builder can own them.
    const { runDir } = staged("pages-stranded-");
    const pagesDir = join(runDir, "report", SCENARIO_PAGES_DIR_NAME);
    mkdirSync(pagesDir, { recursive: true });
    const stranded = join(pagesDir, `.${INSTANCE}.html.4242.0123456789ab.tmp`);
    const fresh = join(pagesDir, `.${INSTANCE}.html.4243.ba9876543210.tmp`);
    const unrelated = join(pagesDir, "notes.tmp");
    for (const path of [stranded, fresh, unrelated]) writeFileSync(path, "partial page");
    const longAgo = new Date(Date.UTC(2020, 0, 1));
    utimesSync(stranded, longAgo, longAgo);
    utimesSync(unrelated, longAgo, longAgo);

    buildStaticReport({ runDir });
    expect(existsOnDisk(stranded)).toBe(false);
    expect(existsOnDisk(fresh)).toBe(true);
    expect(existsOnDisk(unrelated)).toBe(true);
  });

  it("aSymlinkPlantedAtTheScenarioPagesDirectoryIsRefusedNotWrittenThrough", () => {
    // `mkdir -p` succeeds through a planted `scenarios/` link, and every page
    // would land on its far side.
    const { runDir } = staged("pages-symlink-");
    const elsewhere = mkdtempSync(join(root, "pages-victim-"));
    mkdirSync(join(runDir, "report"));
    symlinkSync(elsewhere, join(runDir, "report", SCENARIO_PAGES_DIR_NAME));

    expect(() => buildStaticReport({ runDir })).toThrow(/symlink/);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(existsOnDisk(join(runDir, "report", REPORT_FILENAME))).toBe(false);
  });

  it("theFeatureTitleComesFromTheCorpusSnapshotWhenPresentAndThePathOtherwise", () => {
    // A malformed snapshot is treated like an absent one: the page must not
    // fail for an optional sidecar.
    const { runDir } = staged("pages-titled-");
    writeFileSync(
      join(runDir, "corpus-snapshot.json"),
      JSON.stringify(corpusSnapshotNaming("checkout/cart.feature", "Shopping cart")),
    );
    const titled = soleScenarioPage(buildStaticReport({ runDir })).html;
    expect(titled).toContain(
      "<dt>Feature</dt><dd>Shopping cart <code>checkout/cart.feature</code></dd>",
    );

    writeFileSync(join(runDir, "corpus-snapshot.json"), '{"version": 1, "runId": ');
    const untitled = soleScenarioPage(buildStaticReport({ runDir })).html;
    expect(untitled).toContain("<dt>Feature</dt><dd><code>checkout/cart.feature</code></dd>");
    expect(untitled).not.toContain("Shopping cart");
  });

  it("aSnapshotFromAnotherRunOrAnotherCorpusLendsNoTitle", () => {
    // A hand-assembled run directory can hold a valid snapshot from another run
    // or corpus whose feature paths coincide; a path match alone must not
    // import its titles.
    const { runDir } = staged("pages-foreign-");
    const foreign = corpusSnapshotNaming("checkout/cart.feature", "Shopping cart") as Record<
      string,
      unknown
    >;
    writeFileSync(
      join(runDir, "corpus-snapshot.json"),
      JSON.stringify({ ...foreign, runId: "run_someotherrun" }),
    );
    const otherRun = soleScenarioPage(buildStaticReport({ runDir })).html;
    expect(otherRun).toContain("<dt>Feature</dt><dd><code>checkout/cart.feature</code></dd>");
    expect(otherRun).not.toContain("Shopping cart");

    // Same run id, different corpus identity: the record says `corpusHash:
    // null` and the snapshot claims a hash.
    writeFileSync(
      join(runDir, "corpus-snapshot.json"),
      JSON.stringify({ ...foreign, corpusHash: `sha256:${"a".repeat(64)}` }),
    );
    const otherCorpus = soleScenarioPage(buildStaticReport({ runDir })).html;
    expect(otherCorpus).not.toContain("Shopping cart");

    writeFileSync(join(runDir, "corpus-snapshot.json"), JSON.stringify(foreign));
    expect(soleScenarioPage(buildStaticReport({ runDir })).html).toContain("Shopping cart");
  });

  it("aRebuildRemovesThePagesItOwnedAndTheRecordNoLongerNames_andNothingElse", () => {
    const { runDir } = staged("pages-rebuild-");
    const ownedPage = soleScenarioPage(buildStaticReport({ runDir })).path;
    const pagesDir = dirname(ownedPage);
    // Not the builder's: a user's note and a temp another build could be
    // writing. Neither is recorded as owned.
    const notes = join(pagesDir, "notes.html");
    writeFileSync(notes, "<!doctype html><title>mine</title>");
    const foreignTemp = join(pagesDir, ".other.html.123.abc.tmp");
    writeFileSync(foreignTemp, "");
    const rekeyed = `${INSTANCE}-rekeyed`;
    withInstanceId(runDir, rekeyed);

    const second = buildStaticReport({ runDir });
    expect(existsOnDisk(ownedPage)).toBe(false);
    expect(existsOnDisk(notes)).toBe(true);
    expect(existsOnDisk(foreignTemp)).toBe(true);
    expect(second.scenarioPages.map((page) => basename(page.path))).toEqual([`${rekeyed}.html`]);
  });

  it("anIndexThatCannotBeWrittenLeavesThePreviousReportWhole_pagesIncluded", () => {
    // Pruning runs only after the new index is on disk: until then the old
    // index is live and every page it links to must exist.
    const { runDir } = staged("pages-index-fails-");
    const ownedPage = soleScenarioPage(buildStaticReport({ runDir })).path;
    const reportDir = join(runDir, "report");
    withInstanceId(runDir, `${INSTANCE}-rekeyed`);
    const restoreEntropy = setTempNameEntropyForTest(() => "0123456789ab");
    // A file squatting on the index's temp name makes the index write refuse
    // (`wx`) after the new scenario page is written.
    writeFileSync(tempPathFor(reportDir, join(reportDir, REPORT_FILENAME)), "");
    try {
      expect(() => buildStaticReport({ runDir })).toThrowError(/EEXIST/);
    } finally {
      restoreEntropy();
    }
    expect(existsOnDisk(ownedPage)).toBe(true);
    expect(readFileSync(join(reportDir, REPORT_FILENAME), "utf8")).toContain(`${INSTANCE}.html`);

    // The failed build claimed its page before writing it, so a later build
    // may keep or remove it.
    const failedPage = join(reportDir, SCENARIO_PAGES_DIR_NAME, `${INSTANCE}-rekeyed.html`);
    expect(existsOnDisk(failedPage)).toBe(true);
    buildStaticReport({ runDir });
    expect(existsOnDisk(failedPage)).toBe(true);
    expect(existsOnDisk(ownedPage)).toBe(false);
    withInstanceId(runDir, `${INSTANCE}-rekeyed`, `${INSTANCE}-third`);
    buildStaticReport({ runDir });
    expect(existsOnDisk(failedPage)).toBe(false);
    expect(readdirSync(join(reportDir, SCENARIO_PAGES_DIR_NAME))).toEqual([
      `${INSTANCE}-third.html`,
    ]);
  });

  it("aRunWithNoScenariosWritesNoScenariosDirectory", () => {
    const runDir = join(mkdtempSync(join(root, "pages-empty-")), RUN_ID);
    mkdirSync(runDir);
    mkdirSync(join(runDir, "report", "scenarios"), { recursive: true });
    writeFileSync(join(runDir, "report", "scenarios", "stale.html"), "<!doctype html>");
    writeFileSync(
      join(runDir, "report", SCENARIO_PAGES_MANIFEST_FILENAME),
      JSON.stringify({ version: 1, pages: ["stale.html"] }),
    );
    // Started, then finished, with no scenario in between: a gapless two-event
    // journal.
    const emitter = new RunEventEmitter({ clock: { now: () => T0 } });
    emitter.emit({
      kind: "run-started",
      runId: RUN_ID,
      features: [],
      network: { allowHosts: [], enforced: true, unrestricted: false },
      engine: { name: "@sageox/attest", version: "0.1.0", corpusHash: null, corpusRoot: null },
    });
    emitter.emit({
      kind: "run-finished",
      finalizeStatus: "passed",
      durationMs: 1,
      browser: { mode: "real" },
      diagnostics: [],
    });
    writeFileSync(
      join(runDir, "run-report.json"),
      serializeRunReport(buildRunReport(foldRunEvents([...emitter.events]))),
    );
    const build = buildStaticReport({ runDir });
    expect(build.scenarioPages).toEqual([]);
    expect(existsOnDisk(join(runDir, "report", SCENARIO_PAGES_DIR_NAME))).toBe(false);
    expect(existsOnDisk(join(runDir, "report", SCENARIO_PAGES_MANIFEST_FILENAME))).toBe(false);
    expect(readFileSync(build.path, "utf8")).toContain("This run has no scenarios.");
  });
});

function existsOnDisk(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false }) !== undefined;
}

// The two records name the scenario by value and the evidence tree names it
// as a directory; the build reads all three.
function withInstanceId(runDir: string, from: string, to?: string): void {
  // Two arguments re-key the fixture's INSTANCE; three re-key from the id a
  // previous re-key left.
  const [previous, id] = to === undefined ? [INSTANCE, from] : [from, to];
  for (const file of ["events.jsonl", "run-report.json"]) {
    const path = join(runDir, file);
    writeFileSync(
      path,
      readFileSync(path, "utf8").replaceAll(JSON.stringify(previous), JSON.stringify(id)),
    );
  }
  renameSync(join(runDir, "scenarios", previous), join(runDir, "scenarios", id));
}

// The page builder reads only `features[].path` and `features[].title`; the
// rest is what the strict parse requires.
function corpusSnapshotNaming(path: string, title: string): unknown {
  return {
    version: 1,
    runId: RUN_ID,
    corpusHash: null,
    compiler: {
      compilerVersion: "0.0.0-test",
      artifactSchemaVersion: 1,
      excludedTags: [],
      // The fixture's feature path has no `features/` prefix, and the strict
      // parse requires every feature to sit under this directory.
      featuresDir: "checkout",
      compiledRoot: ".attest/compiled",
    },
    selection: { features: [], tags: [], scenarios: [] },
    features: [
      {
        path,
        capability: "",
        title,
        titleSource: "authored",
        tags: [],
        rules: [],
        plan: { status: "present", path: ".attest/compiled/checkout/cart.plan.json" },
        scenarios: [],
      },
    ],
    diagnostics: [],
  };
}

// `renderMetadataKv` emits each row as one whole line, so removing the line
// removes exactly the row.
function withoutRunLevelRows(html: string): string {
  return html
    .split("\n")
    .filter(
      (line) =>
        !line.startsWith("<dt>Scenario</dt>") &&
        !line.startsWith("<dt>Feature</dt>") &&
        !line.startsWith("<dt>Checkpoint</dt>"),
    )
    .join("\n");
}
