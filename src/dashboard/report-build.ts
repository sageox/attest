/**
 * The static report build: a run directory in, `<runDir>/report/index.html`
 * (the run index) and `<runDir>/report/scenarios/<id>.html` (one per scenario
 * instance) out.
 *
 * Renders `run-report.json` when present; otherwise folds `events.jsonl` into
 * a partial page. Both go through the shared adapter, never a second
 * view-model builder (ADR-007).
 *
 * The pages carry no absolute path and no `<base>`: text evidence is embedded
 * up to its caps and everything else, screenshots included, is linked
 * relatively, so the run directory can be copied, zipped or uploaded and every
 * link still resolves.
 *
 * No string the build holds grows with the run's total evidence: the run page
 * is an index, and scenario pages render lazily, one at a time, each embedding
 * at most {@link MAX_INLINE_PAGE_BYTES}.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { parseCorpusSnapshot } from "../contracts/corpus-snapshot.js";
import type { DeviceProfileName } from "../contracts/device-profile.js";
import type { RunDevices } from "../contracts/inventory.js";
import {
  type RunFinalizeStatus,
  type RunReport,
  type RunScenarioResult,
  ZERO_LLM_ROLLUP,
  parseRunReport,
} from "../contracts/report.js";
import type { ContentHash } from "../contracts/selection-manifest.js";
import { CORPUS_SNAPSHOT_FILENAME } from "../events/corpus-snapshot-file.js";
import { RUN_EVENTS_FILENAME, readRunJournalTolerant } from "../events/journal.js";
import {
  FoldError,
  type RunFold,
  type ScenarioFold,
  foldRunEvents,
  scenarioLlmRollup,
  sumLlmRollups,
} from "../events/reducer.js";
import { RUN_REPORT_FILENAME } from "../events/report-file.js";
import {
  type RunPageModel,
  type RunPageScenario,
  renderRunPageHtml,
  renderScenarioPageHtml,
  scenarioPageModel,
  scenarioPassed,
} from "./run-page.js";
import { formatBytes } from "./scenario-view.js";
import type { EvidenceContent, EvidenceContentResolver, EvidencePanel } from "./view-model.js";
import {
  NETWORK_ELIDED_KIND,
  attachDeviceDifferences,
  evidencePanelFor,
  scenarioDeviceView,
  scenarioViewModelFromFold,
  scenarioViewModelFromReport,
} from "./view-model.js";

/** Relative to the run directory. */
export const REPORT_DIR_NAME = "report";
export const REPORT_FILENAME = "index.html";
/** Relative to the report directory. */
export const SCENARIO_PAGES_DIR_NAME = "scenarios";

/**
 * `<outDir>/scenarios/<id>.html`. The id is a path segment by contract
 * (`pathSegmentSchema`), but its length is unbounded: a long id that is a legal
 * directory name can exceed the file-name limit once `.html` is appended, so
 * it gets the {@link withinNameMax} form.
 */
export function scenarioPagePath(outDir: string, scenarioInstanceId: string): string {
  const ext = ".html";
  return join(
    outDir,
    SCENARIO_PAGES_DIR_NAME,
    `${withinNameMax(scenarioInstanceId, NAME_MAX_BYTES - ext.length)}${ext}`,
  );
}

/** `NAME_MAX` on Linux and macOS, in bytes, for one path component. */
const NAME_MAX_BYTES = 255;

/**
 * `name` when it fits in `maxBytes`, else its head plus `~` and a fingerprint
 * of the whole name, so ids that share a long prefix land on distinct files.
 * Deterministic: {@link tempPathFor} runs through it too.
 */
function withinNameMax(name: string, maxBytes: number): string {
  if (Buffer.byteLength(name, "utf8") <= maxBytes) return name;
  const fingerprint = `~${createHash("sha256").update(name).digest("hex").slice(0, 12)}`;
  // Trim by code point, not byte, so a multi-byte character is never cut in half.
  let head = [...name];
  while (
    head.length > 0 &&
    Buffer.byteLength(head.join(""), "utf8") + fingerprint.length > maxBytes
  ) {
    head = head.slice(0, -1);
  }
  return `${head.join("")}${fingerprint}`;
}

/** Inline cap for a textual capture (console log, `network.jsonl`, TUI screen).
 *  Above it only the trailing window below is embedded and the row says so. */
export const MAX_INLINE_TEXT_BYTES = 256_000;

/** How much of an over-cap text capture is embedded — its END, which is where a
 *  failure's last words are. */
export const TEXT_TAIL_BYTES = 64 * 1024;

/**
 * The most text evidence one scenario page embeds, counted in rendered
 * characters at the worst case ({@link renderedTextCharge}); past it, further
 * captures are linked. V8 refuses any string past 2^29 - 24 UTF-16 units, and
 * a panel can expand a log of short lines ~30×, so the charge is the rendered
 * size, per embedding. 32 Mi is a sixteenth of the limit, leaving room for the
 * record's own markup.
 */
export const MAX_INLINE_PAGE_BYTES = 32 * 1024 * 1024;

/**
 * How much of an over-cap `network.jsonl`'s head is re-read for its coverage
 * markers (see {@link networkPreamble}): at most three short records, so
 * 16 KiB is generous.
 */
const NETWORK_MARKER_HEAD_BYTES = 16 * 1024;

/** Checked before a capture is drawn: a `.png` that is not one renders as a
 *  broken image with no explanation. */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface BuildStaticReportOptions {
  /** The run directory: `<runsRoot>/<runId>/`. */
  runDir: string;
  /** Where `index.html` goes. Default `<runDir>/report`. */
  outDir?: string;
  /**
   * The file a page links to in place of `path` (absolute), when an export keeps
   * one copy of equal screenshots. The page is still built from `path`.
   */
  linkTarget?: (path: string) => string;
}

/**
 * The rendered report before anything is written. Rendering and writing are
 * separate so a caller can still print the run summary when the output
 * directory cannot be written.
 */
export interface StaticReportPage {
  html: string;
  /** Where {@link writeStaticReport} would put it. */
  path: string;
  /** One per scenario instance, in the run page's row order. Each renders on
   *  demand ({@link ScenarioPageOutput.render}). */
  scenarioPages: readonly ScenarioPageOutput[];
  runId: string;
  /**
   * True when the page was folded from the journal because no
   * `run-report.json` exists; there is then no verdict.
   */
  partial: boolean;
  finalizeStatus?: RunFinalizeStatus;
  scenarioCount: number;
  passedCount: number;
}

/** One scenario instance's own page, not yet rendered or written. */
export interface ScenarioPageOutput {
  scenarioInstanceId: string;
  path: string;
  /**
   * Reads this scenario's landed evidence and returns the finished document.
   * Deferred because the pages together hold the run's whole embedded
   * evidence. Every call re-reads the evidence; `counters` accumulates the
   * files this render embedded and linked.
   */
  render(counters?: EvidenceCounters): string;
}

/** Evidence files a render embedded and files it left as relative links,
 *  counted once per file per page. A screenshot is always `linked`. */
export interface EvidenceCounters {
  inlined: number;
  linked: number;
}

/** A {@link StaticReportPage} that has landed on disk, with the evidence
 *  counts of the written scenario pages. */
export type StaticReportBuild = Omit<StaticReportPage, "html" | "scenarioPages"> &
  EvidenceCounters & {
    scenarioPages: readonly Omit<ScenarioPageOutput, "render">[];
  };

/** A run directory that holds neither a report nor a journal. */
export class NotARunDirectoryError extends Error {
  constructor(runDir: string) {
    super(
      `${runDir} holds neither ${RUN_REPORT_FILENAME} nor ${RUN_EVENTS_FILENAME} — a run directory has at least one (a run that crashed before finalizing still leaves its journal), so this is not one`,
    );
    this.name = "NotARunDirectoryError";
  }
}

/**
 * The run's record (`run-report.json`, or the journal of a run that never
 * finished) could not be read or parsed. The only build failure that says
 * something is wrong with the run itself.
 */
export class RunRecordError extends Error {
  constructor(
    readonly record: "report" | "journal",
    readonly file: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "RunRecordError";
  }
}

/** One scenario page failed to render while {@link writeStaticReport} was
 *  staging; the record parsed, and no page of the previous report was replaced. */
export class ScenarioPageRenderError extends Error {
  constructor(
    readonly scenarioInstanceId: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ScenarioPageRenderError";
  }
}

/**
 * Renders the report without writing anything and without reading evidence;
 * scenario pages come back unrendered. Throws {@link NotARunDirectoryError}
 * for a directory that is not a run and {@link RunRecordError} for a corrupt
 * record.
 */
export function renderStaticReport(opts: BuildStaticReportOptions): StaticReportPage {
  const runDir = resolve(opts.runDir);
  const outDir = opts.outDir !== undefined ? resolve(opts.outDir) : join(runDir, REPORT_DIR_NAME);
  const reportPath = join(runDir, RUN_REPORT_FILENAME);
  const journalPath = join(runDir, RUN_EVENTS_FILENAME);

  const pagesDir = join(outDir, SCENARIO_PAGES_DIR_NAME);
  const runPageHref = relativeHref(pagesDir, join(outDir, REPORT_FILENAME));
  // Titles are read only once the run's identity is known, so a snapshot from
  // another run never lends its feature titles to this one (see
  // readFeatureTitles).
  const indexExtras = (
    featureTitles: ReadonlyMap<string, string>,
    devices: RunDevices | undefined,
  ): ScenarioExtras => ({
    featureTitles,
    ...(devices !== undefined ? { devices } : {}),
    pageHrefFor: (id) => relativeHref(outDir, scenarioPagePath(outDir, id)),
  });

  let model: RunPageModel;
  let partial: boolean;
  // The same source rows the index shows, in row order; each is mapped again,
  // with evidence, only when its page renders.
  let pageSlots: { id: string; slot: (resolver: EvidenceContentResolver) => RunPageScenario }[];
  if (existsSync(reportPath)) {
    let report: RunReport;
    try {
      report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
    } catch (err) {
      throw new RunRecordError("report", reportPath, err);
    }
    const featureTitles = readFeatureTitles(runDir, {
      runId: report.runId,
      corpusHash: report.engine.corpusHash,
    });
    model = modelFromReport(report, indexExtras(featureTitles, report.devices));
    pageSlots = report.scenarios.map((result) => ({
      id: result.scenarioInstanceId,
      slot: (resolver) =>
        scenarioFromReport(result, resolver, {
          featureTitles,
          ...(report.devices !== undefined ? { devices: report.devices } : {}),
        }),
    }));
    partial = false;
  } else if (existsSync(journalPath)) {
    let journal: ReturnType<typeof readRunJournalTolerant>;
    try {
      journal = readRunJournalTolerant(journalPath);
    } catch (err) {
      throw new RunRecordError("journal", journalPath, err);
    }
    // Only a FoldError is the record's: every event parsed, but the sequence
    // contradicts itself (a gap, a duplicate, an event after run-finished).
    // Anything else the fold throws is this build's own fault.
    let fold: RunFold;
    try {
      fold = foldRunEvents(journal.events);
    } catch (err) {
      if (err instanceof FoldError) throw new RunRecordError("journal", journalPath, err);
      throw err;
    }
    // A journal with no run-started event names no run, so no snapshot can be
    // proven to be its own — path-only titles.
    const featureTitles =
      fold.started === undefined
        ? new Map<string, string>()
        : readFeatureTitles(runDir, {
            runId: fold.started.runId,
            corpusHash: fold.started.engine?.corpusHash,
          });
    model = modelFromFold(
      fold,
      runDir,
      indexExtras(featureTitles, fold.finished?.devices),
      journal.truncatedTail,
    );
    const byId = new Map(fold.scenarios.map((scenario) => [scenario.scenarioInstanceId, scenario]));
    pageSlots = model.scenarios.map(({ scenarioInstanceId: id }) => ({
      id,
      slot: (resolver) => {
        const scenario = byId.get(id);
        const slot =
          scenario === undefined
            ? undefined
            : scenarioFromFold(fold, scenario, resolver, {
                featureTitles,
                ...(fold.finished?.devices !== undefined ? { devices: fold.finished.devices } : {}),
              });
        // The index built this id's row from the same fold, so this cannot
        // fire; it fails loudly rather than writing a page with no body.
        if (slot === undefined) throw new Error(`the run's fold no longer holds scenario ${id}`);
        return slot;
      },
    }));
    partial = true;
  } else {
    throw new NotARunDirectoryError(runDir);
  }

  const scenarioPages: ScenarioPageOutput[] = pageSlots.map(({ id, slot }) => ({
    scenarioInstanceId: id,
    path: scenarioPagePath(outDir, id),
    render: (counters = { inlined: 0, linked: 0 }) => {
      // A fresh reader per render: its memo and inline budget belong to this
      // one page.
      const resolver = evidenceResolver(
        evidenceReader(runDir, id, counters, opts.linkTarget),
        pagesDir,
      );
      return renderScenarioPageHtml(scenarioPageModel(model, slot(resolver), runPageHref));
    },
  }));

  const page: StaticReportPage = {
    html: renderRunPageHtml(model),
    path: join(outDir, REPORT_FILENAME),
    scenarioPages,
    runId: model.runId,
    partial,
    scenarioCount: model.scenarios.length,
    // The page's own predicate, so the printed summary and the HTML metric
    // are one count.
    passedCount: model.scenarios.filter(scenarioPassed).length,
  };
  if (model.finalizeStatus !== undefined) page.finalizeStatus = model.finalizeStatus;
  return page;
}

/**
 * Scenario pages are written first and `index.html` last: the index links to
 * every scenario page, so a build that dies half-way must not leave a fresh
 * index over a partial set. Each page is rendered here and staged to a temp,
 * one in memory at a time; only once all have staged do they replace the live
 * ones. A page that fails to render throws {@link ScenarioPageRenderError} and
 * replaces nothing.
 */
export function writeStaticReport(page: StaticReportPage): StaticReportBuild {
  const outDir = dirname(page.path);
  mkdirSync(outDir, { recursive: true });
  // Checked BEFORE anything is created beneath it: a `report/` symlink would
  // otherwise get a real `scenarios/` directory made on its far side before the
  // check fires.
  assertNotSymlink(outDir);
  const pagesDir = join(outDir, SCENARIO_PAGES_DIR_NAME);
  const counters: EvidenceCounters = { inlined: 0, linked: 0 };
  const owned = readOwnedScenarioPages(outDir);
  const current = new Set(page.scenarioPages.map((scenarioPage) => basename(scenarioPage.path)));
  if (page.scenarioPages.length > 0) {
    mkdirSync(pagesDir, { recursive: true });
    assertNotSymlink(pagesDir);
    sweepStrandedTemps(pagesDir);
    // Claim the names before writing them, as the union with what the previous
    // build owned: a page written but never indexed must still be the
    // builder's to remove next time, and the old pages stay tracked until the
    // new index lands.
    writeOwnedScenarioPages(outDir, new Set([...owned, ...current]));
    // Stage everything before replacing anything: a failure at page 40 must
    // leave pages 0–39 as the previous build wrote them, because the old index
    // is still live.
    const staged: { temp: string; target: string }[] = [];
    try {
      for (const scenarioPage of page.scenarioPages) {
        const html = renderForWrite(scenarioPage, counters);
        staged.push({
          temp: writeTemp(pagesDir, scenarioPage.path, html),
          target: scenarioPage.path,
        });
      }
    } catch (err) {
      for (const { temp } of staged) discardTemp(temp);
      throw err;
    }
    // Same-directory renames, each atomic. POSIX has no multi-file commit, so
    // a failed rename can leave earlier pages replaced; the index is then not
    // replaced and no staged temp is left behind.
    for (const [i, { temp, target }] of staged.entries()) {
      try {
        renameSync(temp, target);
      } catch (err) {
        for (const rest of staged.slice(i)) discardTemp(rest.temp);
        throw err;
      }
    }
  }
  writeAtomicText(outDir, page.path, page.html);
  // Only once the new index is on disk: until then the previous index is live
  // and every page it links to must still exist.
  pruneStaleScenarioPages(pagesDir, owned, current);
  writeOwnedScenarioPages(outDir, current);
  const { html: _html, scenarioPages, ...build } = page;
  return {
    ...build,
    inlined: counters.inlined,
    linked: counters.linked,
    scenarioPages: scenarioPages.map(({ scenarioInstanceId, path }) => ({
      scenarioInstanceId,
      path,
    })),
  };
}

function renderForWrite(page: ScenarioPageOutput, counters: EvidenceCounters): string {
  try {
    return page.render(counters);
  } catch (err) {
    throw new ScenarioPageRenderError(page.scenarioInstanceId, err);
  }
}

/**
 * The scenario-page file names this builder wrote last time. A rebuild removes
 * exactly the pages it owned and no longer names, never a file a user dropped
 * in `report/scenarios/`.
 */
export const SCENARIO_PAGES_MANIFEST_FILENAME = ".scenario-pages.json";

/** No names means no manifest at all. */
function writeOwnedScenarioPages(outDir: string, names: ReadonlySet<string>): void {
  const manifest = join(outDir, SCENARIO_PAGES_MANIFEST_FILENAME);
  if (names.size > 0) {
    writeAtomicText(outDir, manifest, `${JSON.stringify({ version: 1, pages: [...names] })}\n`);
    return;
  }
  try {
    unlinkSync(manifest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/** Empty when there is no manifest or it does not parse: prune nothing rather
 *  than guess at ownership. Only plain `.html` basenames are honoured, so a
 *  hand-edited manifest cannot point the prune outside `report/scenarios/`. */
function readOwnedScenarioPages(outDir: string): ReadonlySet<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(outDir, SCENARIO_PAGES_MANIFEST_FILENAME), "utf8"));
  } catch {
    return new Set();
  }
  const pages = (parsed as { pages?: unknown } | null)?.pages;
  if (!Array.isArray(pages)) return new Set();
  return new Set(
    pages.filter(
      (name): name is string =>
        typeof name === "string" &&
        name.endsWith(".html") &&
        !name.includes("/") &&
        !name.includes("\\"),
    ),
  );
}

/**
 * Removes the pages the previous build recorded as its own (`owned`) that this
 * build does not name (`keep`), and the directory once emptied.
 */
function pruneStaleScenarioPages(
  pagesDir: string,
  owned: ReadonlySet<string>,
  keep: ReadonlySet<string>,
): void {
  const stale = [...owned].filter((name) => !keep.has(name));
  if (stale.length === 0 && keep.size > 0) return;
  try {
    assertNotSymlink(pagesDir);
  } catch (err) {
    // No directory at all is the common first-build case, not a fault.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const name of stale) {
    try {
      unlinkSync(join(pagesDir, name));
    } catch (err) {
      // Already gone is fine.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  if (keep.size === 0 && readdirSync(pagesDir).length === 0) rmdirSync(pagesDir);
}

/**
 * `mkdir -p` succeeds on a pre-planted symlink to an existing directory, and
 * `wx` defends only the temp's own path, not its parent. A `report/` link
 * planted by anything with write access to the runs tree would carry every
 * write below it elsewhere, so the parent is checked against the filesystem.
 * A swap between this lstat and the open remains possible (Node has no openat).
 */
function assertNotSymlink(dir: string): void {
  if (lstatSync(dir).isSymbolicLink()) {
    throw new Error(
      `${dir} is a symlink, so the report is not written: following it would land the report's pages outside the directory they claim to be in — remove the link, or pass a real output directory`,
    );
  }
}

export function buildStaticReport(opts: BuildStaticReportOptions): StaticReportBuild {
  return writeStaticReport(renderStaticReport(opts));
}

/**
 * Build-side facts of a scenario slot (where its page landed, its feature's
 * authored title), one value for every row of a page.
 */
interface ScenarioExtras {
  /** Feature path to authored title; empty when the run has no readable
   *  snapshot ({@link readFeatureTitles}). */
  featureTitles: ReadonlyMap<string, string>;
  /** Absent on the scenario's own page. */
  pageHrefFor?: (scenarioInstanceId: string) => string;
  /** The run's device comparisons, which each scenario row and page reads (ADR-009 D6). */
  devices?: RunDevices;
}

function withExtras(slot: RunPageScenario, extras: ScenarioExtras): RunPageScenario {
  const title = extras.featureTitles.get(slot.feature);
  if (title !== undefined) slot.featureTitle = title;
  if (extras.pageHrefFor !== undefined) slot.pageHref = extras.pageHrefFor(slot.scenarioInstanceId);
  return slot;
}

/** Called once for the index row (no resolver: the index reads no evidence)
 *  and once per render of the scenario's page. */
function scenarioFromReport(
  result: RunScenarioResult,
  resolver: EvidenceContentResolver | undefined,
  extras: ScenarioExtras,
): RunPageScenario {
  const model = scenarioViewModelFromReport(
    result,
    resolver !== undefined ? { evidence: resolver } : {},
  );
  const slot = withExtras(
    {
      scenarioInstanceId: result.scenarioInstanceId,
      feature: result.feature,
      rule: result.report.rule,
      model,
      diagnostics: result.report.diagnostics,
      sessionStatus: result.report.sessionStatus,
    },
    extras,
  );
  return withDevices(slot, result.report.device, extras);
}

/** Absent without `browser.runOn`, so such a page renders as it always did. */
function withDevices(
  slot: RunPageScenario,
  device: DeviceProfileName | undefined,
  extras: ScenarioExtras,
): RunPageScenario {
  const view = scenarioDeviceView(extras.devices, {
    scenarioInstanceId: slot.scenarioInstanceId,
    device,
  });
  if (view === undefined) return slot;
  slot.devices = view;
  attachDeviceDifferences(slot.model, view);
  return slot;
}

/** Undefined only for an id the fold does not hold. */
function scenarioFromFold(
  fold: RunFold,
  scenario: ScenarioFold,
  resolver: EvidenceContentResolver | undefined,
  extras: ScenarioExtras,
): RunPageScenario | undefined {
  const viewModel = scenarioViewModelFromFold(
    fold,
    scenario.scenarioInstanceId,
    resolver !== undefined ? { evidence: resolver } : {},
  );
  if (viewModel === undefined) return undefined;
  const slot: RunPageScenario = {
    scenarioInstanceId: scenario.scenarioInstanceId,
    feature: scenario.feature,
    rule: scenario.rule,
    model: viewModel,
    diagnostics: scenario.finished?.diagnostics ?? [],
  };
  // Absent while the scenario has no terminal event.
  if (scenario.finished !== undefined) slot.sessionStatus = scenario.finished.sessionStatus;
  return withDevices(withExtras(slot, extras), scenario.device, extras);
}

function modelFromReport(report: RunReport, extras: ScenarioExtras): RunPageModel {
  const scenarios: RunPageScenario[] = report.scenarios.map((result) =>
    scenarioFromReport(result, undefined, extras),
  );
  const model: RunPageModel = {
    runId: report.runId,
    createdAt: report.createdAt,
    finalizeStatus: report.finalizeStatus,
    durationMs: report.durationMs,
    // RunReport carries no separate feature list; first-appearance order over
    // the scenarios.
    features: [...new Set(report.scenarios.map((s) => s.feature))],
    network: report.network,
    engine: report.engine,
    diagnostics: report.diagnostics,
    // Derived from the envelopes through the reducer helpers the scenario rows
    // use, not the stored rollup, so the rail and the rows cannot disagree.
    llmTotals: sumLlmRollups(report.scenarios.map((s) => scenarioLlmRollup(s.report))),
    scenarios,
    version: packageVersion(),
  };
  if (report.browser !== undefined) model.browser = report.browser;
  if (report.devices !== undefined) model.devices = report.devices;
  return model;
}

function modelFromFold(
  fold: RunFold,
  runDir: string,
  extras: ScenarioExtras,
  /** The torn trailing line the journal read discarded, when there was one
   *  (readRunJournalTolerant). */
  truncatedTail?: { line: number; bytes: number },
): RunPageModel {
  const scenarios: RunPageScenario[] = [];
  for (const scenario of fold.scenarios) {
    const slot = scenarioFromFold(fold, scenario, undefined, extras);
    // These ids came out of the fold, so `undefined` is unreachable here.
    if (slot === undefined) continue;
    scenarios.push(slot);
  }

  const closedSteps = fold.scenarios.flatMap((s) =>
    s.steps.filter((st) => st.closed !== undefined),
  );
  const partial = {
    lastSeq: fold.lastSeq,
    stepsFinished: closedSteps.length,
    journalComplete: fold.finished !== undefined,
    ...(closedSteps.length > 0
      ? { lastStepText: closedSteps[closedSteps.length - 1]?.stepText }
      : {}),
    ...(truncatedTail !== undefined ? { truncatedTail } : {}),
  };

  const model: RunPageModel = {
    runId: fold.started?.runId ?? basename(runDir),
    createdAt: fold.started?.ts ?? "",
    features: fold.started?.features ?? [],
    diagnostics: fold.finished?.diagnostics ?? [],
    // A fold has no materialized rollup: sum the scenarios the way the reducer
    // does when it builds the report.
    llmTotals:
      fold.scenarios.length > 0
        ? sumLlmRollups(fold.scenarios.map((s) => scenarioLlmRollup(s)))
        : { ...ZERO_LLM_ROLLUP },
    scenarios,
    partial,
    version: packageVersion(),
  };
  if (fold.started?.network !== undefined) model.network = fold.started.network;
  // Absent on a journal without an engine block.
  if (fold.started?.engine !== undefined) model.engine = fold.started.engine;
  if (fold.finished !== undefined) {
    model.finalizeStatus = fold.finished.finalizeStatus;
    model.durationMs = fold.finished.durationMs;
    if (fold.finished.browser !== undefined) model.browser = fold.finished.browser;
    if (fold.finished.devices !== undefined) model.devices = fold.finished.devices;
  }
  return model;
}

/**
 * Resolves one scenario's landed evidence from
 * `<runDir>/scenarios/<scenarioInstanceId>/<persona>/<path>`.
 *
 * Containment is re-checked here against the filesystem, not the string: a
 * symlink planted under the scenario directory after the run would pass a
 * `startsWith` check, and its target's bytes would be inlined into a page built
 * to travel. The scenario root and every candidate are resolved through their
 * symlinks, compared as resolved paths, and the read targets the resolved path.
 *
 * {@link evidencePanelFor}, not the file extension, decides what is read: a
 * kind with no panel is linked, never embedded.
 *
 * One reader per page render: its memo and its {@link MAX_INLINE_PAGE_BYTES}
 * budget are that page's.
 */
function evidenceReader(
  runDir: string,
  scenarioInstanceId: string,
  counters: EvidenceCounters,
  linkTarget: (path: string) => string = (path) => path,
): EvidenceReader {
  const scenarioRoot = join(runDir, "scenarios", scenarioInstanceId);
  // Resolve both roots so a scenario symlink cannot redefine the run's evidence
  // boundary, while a run legitimately reached through a symlink still works.
  // Missing or escaping scenario roots resolve no evidence.
  let scenarioRootReal: string | undefined;
  try {
    const runRootReal = realpathSync(runDir);
    const resolvedScenarioRoot = realpathSync(scenarioRoot);
    const fromRunRoot = relative(runRootReal, resolvedScenarioRoot);
    const insideRunRoot =
      fromRunRoot !== "" &&
      fromRunRoot !== ".." &&
      !fromRunRoot.startsWith(`..${sep}`) &&
      !isAbsolute(fromRunRoot);
    if (insideRunRoot) scenarioRootReal = resolvedScenarioRoot;
  } catch {
    scenarioRootReal = undefined;
  }
  // The counters increment inside `read`, so a memo hit is a file counted
  // once. A miss is memoized too.
  const memo = new Map<string, ReadEvidence | undefined>();
  // Charged per embedding: the first read charges, and so does every memo hit
  // that embeds the same bytes again.
  let budget = MAX_INLINE_PAGE_BYTES;
  const overBudget = (size: number): ReadEvidence["content"] => ({
    note: `${formatBytes(size)} · linked (this page already embeds its ${formatBytes(MAX_INLINE_PAGE_BYTES)} of evidence)`,
  });
  const read = (persona: string, path: string, kind: string): ReadEvidence | undefined => {
    if (scenarioRootReal === undefined) return undefined;
    const source = resolve(scenarioRoot, persona, path);
    // The path as the run directory names it: what the page links to.
    const named = linkTarget(source);
    let file: string;
    try {
      file = realpathSync(source);
    } catch {
      // The ref landed but nothing readable is there now (the run directory
      // moved, or the file was removed).
      return undefined;
    }
    if (file !== scenarioRootReal && !file.startsWith(scenarioRootReal + sep)) return undefined;
    let size: number;
    try {
      // `lstat` on the RESOLVED path: realpath already followed every link on
      // the way here, so a link AT this path appeared after the containment
      // check, and reading through it would read a file the check never saw.
      const stat = lstatSync(file);
      if (!stat.isFile()) return undefined;
      size = stat.size;
    } catch {
      return undefined;
    }
    const panel = evidencePanelFor(kind, path);

    if (panel === undefined) {
      // No panel would draw it, so the row links the bytes and states only
      // their size. An artifact that landed with no ref (view-model.ts
      // `ambientBundles`) declares no kind, so none is named.
      counters.linked += 1;
      const what = kind.length > 0 ? `no ${kind} panel` : "no panel for this capture";
      return {
        named,
        content: { note: `${formatBytes(size)} · linked (the report renders ${what})` },
      };
    }

    if (panel === "screenshot") {
      // Never embedded, so no size cap and no page budget.
      counters.linked += 1;
      return isPng(file)
        ? { named, content: {}, image: true }
        : {
            named,
            content: { note: `${formatBytes(size)} · not a readable PNG` },
          };
    }

    // Skipped unread when even its raw bytes cannot fit; otherwise charged at
    // its worst-case rendered size, which needs the text.
    if (Math.min(size, MAX_INLINE_TEXT_BYTES) > budget) {
      counters.linked += 1;
      return { named, content: overBudget(size) };
    }
    const text = readTextEvidence(file, size, panel);
    if (text === undefined) {
      counters.linked += 1;
      return { named, content: { note: `${formatBytes(size)} · not embedded` } };
    }
    const charge = renderedTextCharge(text.text);
    if (charge > budget) {
      counters.linked += 1;
      return { named, content: overBudget(size) };
    }
    budget -= charge;
    counters.inlined += 1;
    // `charge` rides the memoized result so every later panel that embeds this
    // file is charged again.
    const content: Omit<EvidenceContent, "href"> = { text: text.text };
    if (text.truncated) {
      content.note = `${formatBytes(size)} · last ${formatBytes(TEXT_TAIL_BYTES)} shown`;
    }
    return { named, content, charge, size };
  };
  return (persona, path, kind) => {
    const key = JSON.stringify([persona, path, kind]);
    if (!memo.has(key)) {
      const result = read(persona, path, kind);
      memo.set(key, result);
      return result;
    }
    const result = memo.get(key);
    // A memo hit is another panel embedding the same bytes, so it is charged
    // again without re-reading; past the budget this panel links instead. The
    // counters stay per file.
    if (result?.charge === undefined || result.size === undefined) return result;
    if (result.charge > budget) return { named: result.named, content: overBudget(result.size) };
    budget -= result.charge;
    return result;
  };
}

interface ReadEvidence {
  /** The file as the run directory names it (`<runDir>/scenarios/<id>/<persona>/<path>`). */
  named: string;
  content: Omit<EvidenceContent, "href" | "imageSrc">;
  /** A PNG the page can draw from the file's own link. */
  image?: true;
  /** For embedded content only: what each embedding costs the page's budget,
   *  and the file's size for the note when a later embedding cannot afford it. */
  charge?: number;
  size?: number;
}

type EvidenceReader = (persona: string, path: string, kind: string) => ReadEvidence | undefined;

/** Addresses what the reader found from the directory the page lives in.
 *  Returns fresh content objects per page: the view model treats them as its own. */
function evidenceResolver(reader: EvidenceReader, outDir: string): EvidenceContentResolver {
  return (persona, path, kind) => {
    const found = reader(persona, path, kind);
    if (found === undefined) return undefined;
    const href = relativeHref(outDir, found.named);
    return { ...found.content, href, ...(found.image === true ? { imageSrc: href } : {}) };
  };
}

/**
 * Feature path to authored `Feature:` title from `corpus-snapshot.json`. The
 * snapshot is an optional sidecar, so absent, unreadable or malformed all mean
 * no titles.
 */
function readFeatureTitles(
  runDir: string,
  /** The snapshot must name the same run and, when the record states one, the
   *  same corpus. `corpusHash` undefined means the record states none, so only
   *  the run id is checked. */
  identity: { runId: string; corpusHash: ContentHash | null | undefined },
): ReadonlyMap<string, string> {
  const titles = new Map<string, string>();
  let snapshot: ReturnType<typeof parseCorpusSnapshot>;
  try {
    snapshot = parseCorpusSnapshot(
      JSON.parse(readFileSync(join(runDir, CORPUS_SNAPSHOT_FILENAME), "utf8")),
    );
  } catch {
    return titles;
  }
  // A snapshot copied in from another run would otherwise label this run's
  // features with titles authored elsewhere.
  if (snapshot.runId !== identity.runId) return titles;
  if (identity.corpusHash !== undefined && snapshot.corpusHash !== identity.corpusHash) {
    return titles;
  }
  for (const feature of snapshot.features) titles.set(feature.path, feature.title);
  return titles;
}

/**
 * Over-estimate of the markup a panel wraps around one line: a console row is
 * ~60 characters of tags, a network-ladder row ~110. Rounded up so the charge
 * stays an upper bound.
 */
const LINE_MARKUP_CHARS = 160;

/** The most characters `text` can cost a rendered page: every character
 *  escaped at the worst ratio (`"` → `&quot;`, 6×) plus each line's row. */
function renderedTextCharge(text: string): number {
  let lines = 1;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lines += 1;
  return text.length * 6 + lines * LINE_MARKUP_CHARS;
}

/** Reads eight bytes, not the capture. */
function isPng(file: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return false;
  }
  try {
    const head = Buffer.alloc(PNG_MAGIC.length);
    return readSync(fd, head, 0, head.length, 0) === head.length && head.equals(PNG_MAGIC);
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/**
 * A text capture, whole when small and its trailing window when not. The first
 * line of the window is dropped because a byte offset lands mid-line. A
 * network capture gets its {@link networkPreamble} in front, because the head
 * of that format states what the capture covers.
 */
function readTextEvidence(
  file: string,
  size: number,
  panel: EvidencePanel,
): { text: string; truncated: boolean } | undefined {
  try {
    if (size <= MAX_INLINE_TEXT_BYTES) {
      return { text: readFileSync(file, "utf8"), truncated: false };
    }
    const window = readWindow(file, size - TEXT_TAIL_BYTES, TEXT_TAIL_BYTES);
    const firstBreak = window.indexOf("\n");
    const tail = firstBreak >= 0 ? window.slice(firstBreak + 1) : window;
    if (panel !== "web-network") return { text: tail, truncated: true };
    return { text: `${networkPreamble(file, size).join("\n")}\n${tail}`, truncated: true };
  } catch {
    return undefined;
  }
}

/** `length` bytes of `file` from `start`, as UTF-8. */
function readWindow(file: string, start: number, length: number): string {
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, "r");
  let read: number;
  try {
    read = readSync(fd, buffer, 0, length, start);
  } finally {
    closeSync(fd);
  }
  return buffer.subarray(0, read).toString("utf8");
}

/**
 * The records that must precede an over-cap network capture's tail: the
 * capture's own leading coverage markers, then a record naming the gap this
 * build introduced. The guest writes `unavailable`, `coverage`, `truncated`
 * and only then the spans (backends/shuru/guest/network-capture.ts
 * `snapshot`), and a plain tail drops them all, most often on the capture that
 * hit its session cap. Without them the panel would render a complete-looking
 * ladder over a capture that lost traffic.
 */
function networkPreamble(file: string, size: number): string[] {
  const records: string[] = [];
  // Never overlapping the tail window: the head read stops where the tail
  // begins, so no record can be emitted twice.
  const headBytes = Math.min(NETWORK_MARKER_HEAD_BYTES, size - TEXT_TAIL_BYTES);
  if (headBytes > 0) {
    const lines = readWindow(file, 0, headBytes).split("\n");
    // The window's last line may be a fragment.
    lines.pop();
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      let record: { kind?: unknown };
      try {
        record = JSON.parse(line) as { kind?: unknown };
      } catch {
        break;
      }
      const kind = record.kind;
      if (kind !== "coverage" && kind !== "truncated" && kind !== "unavailable") break;
      records.push(line);
    }
  }
  records.push(
    JSON.stringify({
      kind: NETWORK_ELIDED_KIND,
      note: `this report embedded only the last ${formatBytes(TEXT_TAIL_BYTES)} of a ${formatBytes(size)} capture — the requests between the bounds above and the ladder below are in the linked file, not on this page`,
    }),
  );
  return records;
}

/**
 * POSIX-separated and percent-encoded. `encodeURIComponent` per segment, not
 * `encodeURI`: a `#` or `?` in a filename would otherwise truncate the link.
 */
function relativeHref(fromDir: string, file: string): string {
  return relative(fromDir, file)
    .split(sep)
    .map((segment) => (segment === ".." ? ".." : encodeURIComponent(segment)))
    .join("/");
}

/**
 * Entropy for the temp name of the sibling-temp-and-rename write. The temp is
 * created exclusively (`wx`) at an unpredictable path: a temp at a predictable
 * path can be pre-planted as a symlink by anything with write access to the
 * runs tree, and a plain `w` open follows it. Pid alone is not unique across
 * containers sharing a runs volume. Six bytes (48 bits) makes both a collision
 * and a guessed name unrealistic while keeping the name short.
 */
let tempNameEntropy = (): string => randomBytes(6).toString("hex");

/**
 * Test seam, not re-exported from `dashboard/index.ts`. Pinning the suffix
 * lets the `wx` guard test plant a symlink at the exact path the writer opens.
 * Returns a restore function.
 */
export function setTempNameEntropyForTest(next: () => string): () => void {
  const previous = tempNameEntropy;
  tempNameEntropy = next;
  return () => {
    tempNameEntropy = previous;
  };
}

/** The temp path {@link writeAtomicText} opens for `target`. Exported, but not
 *  from the package, so the guard test computes the path with the writer's
 *  own code. */
export function tempPathFor(dir: string, target: string): string {
  const suffix = `.${process.pid}.${tempNameEntropy()}.tmp`;
  // The stem is bounded so the wrapped name still fits the filesystem:
  // ENAMETOOLONG on the temp would mean a report that never gets written.
  const stem = withinNameMax(basename(target), NAME_MAX_BYTES - 1 - suffix.length);
  return join(dir, `.${stem}${suffix}`);
}

function writeAtomicText(dir: string, target: string, text: string): void {
  const temp = writeTemp(dir, target, text);
  try {
    renameSync(temp, target);
  } catch (err) {
    discardTemp(temp);
    throw err;
  }
}

/**
 * Writes `text` whole to a fresh exclusive-create temp beside `target` and
 * returns its path for the caller to rename or {@link discardTemp}. Separate
 * from the rename so all scenario pages can be staged before any replaces a
 * live page.
 */
function writeTemp(dir: string, target: string, text: string): string {
  const temp = tempPathFor(dir, target);
  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(temp, "wx");
    created = true;
    // `writeFileSync` on an fd loops until every byte is accepted, so a short
    // write cannot truncate the document.
    writeFileSync(fd, text, "utf8");
    closeSync(fd);
    fd = undefined;
    return temp;
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Already closed or never valid — the throw below is the real news.
      }
    }
    // Only a path this call created is unlinked: after a `wx` refusal the path
    // is someone else's file.
    if (created) discardTemp(temp);
    throw err;
  }
}

/**
 * How old a page temp must be before a later build treats it as stranded. A
 * build killed mid-staging can strand a whole report's bytes. An hour is far
 * past the longest staging (minutes for hundreds of pages), so a concurrent
 * builder's live temps are never swept.
 */
const STRANDED_TEMP_MS = 60 * 60 * 1000;

/** Exactly the names {@link tempPathFor} produces: `.<stem>.<pid>.<entropy>.tmp`. */
const TEMP_NAME = /^\..+\.\d+\.[^.]+\.tmp$/;

/**
 * Removes regular files (never links) matching the temp-name shape and older
 * than {@link STRANDED_TEMP_MS}. Best-effort.
 */
function sweepStrandedTemps(pagesDir: string): void {
  let names: string[];
  try {
    names = readdirSync(pagesDir);
  } catch {
    return;
  }
  const cutoff = Date.now() - STRANDED_TEMP_MS;
  for (const name of names) {
    if (!TEMP_NAME.test(name)) continue;
    const path = join(pagesDir, name);
    try {
      const stat = lstatSync(path);
      if (stat.isFile() && stat.mtimeMs < cutoff) unlinkSync(path);
    } catch {
      // Gone already, or not ours to remove — either way nothing to do.
    }
  }
}

function discardTemp(temp: string): void {
  try {
    unlinkSync(temp);
  } catch {
    // Already renamed away, or gone — nothing to clean.
  }
}

/** Resolved off the installed manifest so a report names the build that
 *  produced it. */
function packageVersion(): string {
  try {
    const pkg = createRequire(import.meta.url)("../../package.json") as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}
