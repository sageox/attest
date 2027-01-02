import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { copyFile, link, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { z } from "zod";

import { corpusInstanceId } from "../compiler/devices.js";
import type { CorpusSnapshotScenario } from "../contracts/corpus-snapshot.js";
import type { Diagnostic } from "../contracts/diagnostic.js";
import type { parseRunReport } from "../contracts/report.js";
import { renderStaticReport, writeStaticReport } from "../dashboard/report-build.js";
import { evidenceDirOf, stepDeviceOf } from "../devices/inventory.js";
import { CORPUS_SNAPSHOT_FILENAME } from "../events/corpus-snapshot-file.js";
import { ATTEST_VERSION, ENGINE_NAME } from "../version.js";
import {
  RUN_ADMISSION_FILENAME,
  type RunAdmission,
  appRelativeFeaturesPath,
  parseRunAdmission,
  publicationCorpusKey,
} from "./admission.js";
import { type FrozenRunRecord, readFrozenRunRecord } from "./frozen-record.js";
import {
  PUBLICATION_DEVICE_EXTENSION,
  PUBLICATION_DEVICE_NAME_EXTENSION,
  PUBLICATION_TAGS_EXTENSION,
  PUBLICATION_TITLE_EXTENSION,
  type RunLabels,
  labelExtensions,
  mergeRunLabels,
} from "./labels.js";
import {
  SCREENS_FILENAME,
  type ScreensInstance,
  type ScreensOptions,
  buildScreensDocument,
  serializeScreensDocument,
  validateScreensOptions,
} from "./screens/screens-file.js";

export const PUBLICATION_RUN_FILENAME = "run.json";
export const PUBLICATION_REPORT_DIR = "report";
/** The compiled manifest hash, kept out of `corpus.key` so corpus edits never
 *  re-key scenario history; it still records which exact corpus bytes ran. */
export const PUBLICATION_CORPUS_HASH_EXTENSION = "attest.corpus_hash";
/** HEAD's first-parent history as admitted, newest first: `<sha40>[ <reference>...]`
 *  per commit. Lets a consumer name whose work landed between two runs. */
export const PUBLICATION_FIRST_PARENT_EXTENSION = "attest.git.first_parent";
// The receiving server's caps on the extensions object: its serialized size and key count.
const EXTENSIONS_MAX_BYTES = 16 * 1024;
const EXTENSIONS_MAX_KEYS = 32;

export type PublicationOutcomeStatus = "passed" | "failed" | "pending" | "not_run";
export interface PublicationRun {
  schema_version: "1.0";
  source_run_id: string;
  producer: { name: string; version: string };
  source: { git: { branch: string | null; commit_sha: string | null; dirty: boolean | null } };
  timing: { started_at: string; finished_at: string; duration_ms: number };
  corpus: { key: string; capabilities: unknown[] };
  outcomes: Array<Record<string, unknown>>;
  extensions: {
    [key: string]: string | string[] | null;
    [PUBLICATION_CORPUS_HASH_EXTENSION]: string | null;
  };
}

/** Counts bytes as the receiving server re-serializes them, including HTML and
 *  line separators its encoder escapes though JSON.stringify leaves them literal. */
function serializedExtensionBytes(extensions: PublicationRun["extensions"]): number {
  return Buffer.byteLength(
    JSON.stringify(extensions).replace(
      /[<>&\u2028\u2029]/gu,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    ),
  );
}

// Drops the oldest commits until the object fits the budget: the newest ones
// attribute the latest move. A history with no commit that fits is left out,
// never sent empty, so it cannot fail an export the other extensions fit.
function withFirstParent(
  extensions: PublicationRun["extensions"],
  history: readonly string[] | undefined,
): PublicationRun["extensions"] {
  if (history === undefined) return extensions;
  for (let kept = history.length; kept > 0; kept--) {
    const candidate = {
      ...extensions,
      [PUBLICATION_FIRST_PARENT_EXTENSION]: history.slice(0, kept),
    };
    if (serializedExtensionBytes(candidate) <= EXTENSIONS_MAX_BYTES) return candidate;
  }
  return extensions;
}

function identityTuple(...values: unknown[]): string {
  // The receiving server's encoder escapes these separators here; Node does not.
  return JSON.stringify(values)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function scenarioKey(
  corpusKey: string,
  featurePath: string,
  featureTitle: string,
  ruleTitle: string | null,
  scenarioTitle: string,
): string {
  return createHash("sha256")
    .update(identityTuple(corpusKey, featurePath, featureTitle, ruleTitle, scenarioTitle))
    .digest("hex");
}

function fallbackCapabilityKey(path: string, declaredKeys: ReadonlySet<string>): string {
  if (!declaredKeys.has(path)) return path;
  // Declared keys are authored API and stay unchanged; only the synthesized
  // fallback moves when its path would merge two groups.
  const digest = createHash("sha256").update(path).digest("hex");
  let key = `fallback:${digest}`;
  let suffix = 1;
  while (declaredKeys.has(key)) key = `fallback:${digest}:${suffix++}`;
  return key;
}

/**
 * Export cannot re-probe a checkout that may have moved on, so it checks the
 * admitted key structurally: it must end, on a path-segment boundary, with the
 * features directory this corpus was compiled from. This catches a key for a
 * different corpus layout, not forgery. Attest 0.0.5 and earlier admitted
 * under the manifest hash, which must match exactly.
 */
function admissionNamesCorpus(
  corpusKey: string,
  appRelative: string,
  corpusHash: string | null,
): boolean {
  if (corpusHash !== null && corpusKey === corpusHash) return true;
  if (!corpusKey.startsWith("attest:")) return false;
  const scope = corpusKey.slice("attest:".length);
  return (
    appRelative === "." ||
    scope === appRelative ||
    scope.endsWith(`/${appRelative}`) ||
    scope.endsWith(`:${appRelative}`)
  );
}

function readAdmission(
  runDir: string,
  runId: string,
  appRelative: string,
  corpusHash: string | null,
  startedAt: string,
  producer?: RunAdmission["producer"],
): RunAdmission {
  const path = join(runDir, RUN_ADMISSION_FILENAME);
  if (existsSync(path)) {
    const value = parseRunAdmission(JSON.parse(readFileSync(path, "utf8")));
    if (value.runId !== runId) throw new Error("run admission names a different run");
    if (!admissionNamesCorpus(value.corpusKey, appRelative, corpusHash))
      throw new Error("run admission names a different corpus");
    return value;
  }
  // Runs created before admission capture stay publishable, with explicit unknowns.
  return {
    version: 1,
    runId,
    producer: producer ?? { name: ENGINE_NAME, version: ATTEST_VERSION },
    git: { branch: null, commitSha: null, dirty: null },
    startedAt,
    corpusKey: publicationCorpusKey({ repository: null, path: appRelative }),
  };
}

function reasonFor(scenario: CorpusSnapshotScenario): string | undefined {
  switch (scenario.status.kind) {
    case "compiled":
      return undefined;
    case "excluded-tag":
      return `excluded by tag${scenario.status.excludedTags.length === 1 ? "" : "s"}: ${scenario.status.excludedTags.join(", ")}`;
    case "unmatched-step":
      return `unmatched step: ${scenario.status.stepText}`;
    case "no-compiled-plan":
      return `no compiled plan: ${scenario.status.reason}`;
  }
}

/** The contract's `label` length, and its byte bound on a serialized failure summary. */
const LABEL_MAX_CHARACTERS = 4096;
const FAILURE_SUMMARY_MAX_BYTES = 4 * 1024;
const FAILURE_ENVELOPE_BYTES = JSON.stringify({ message: "" }).length;

/**
 * The server's encoder escapes HTML-significant characters to six-byte
 * `\uXXXX` forms, so JSON.stringify bytes would undercount messages that quote
 * markup. It escapes U+2028/U+2029 too, but `label` has already replaced them.
 */
function serializedBytes(character: string): number {
  if (character === '"' || character === "\\") return 2;
  if ("<>&".includes(character)) return 6;
  return Buffer.byteLength(character);
}

/**
 * Fits free text to the contract's `label`: one line, non-empty, no control
 * characters (the server rejects C1 as well as C0), cut on a code-point
 * boundary within `budget` as measured by `cost`.
 */
function label(
  text: string,
  budget = LABEL_MAX_CHARACTERS,
  cost: (character: string) => number = () => 1,
): string | undefined {
  let spent = 0;
  let result = "";
  for (const character of text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim()) {
    spent += cost(character);
    if (spent > budget) break;
    result += character;
  }
  result = result.trimEnd();
  return result === "" ? undefined : result;
}

function firstError(report: {
  diagnostics: readonly { severity: string; message: string }[];
}): string | undefined {
  return report.diagnostics.find((item) => item.severity === "error")?.message;
}

function outcomeFor(
  instanceId: string,
  scenario: CorpusSnapshotScenario,
  examplesBlockOrdinal?: number,
  rowOrdinal?: number,
  reportByInstance?: ReadonlyMap<string, ReturnType<typeof parseRunReport>["scenarios"][number]>,
  pageByInstance?: ReadonlyMap<string, string>,
  unfinished?: ReadonlySet<string>,
  device?: string,
  // Set for one outcome of a journey (D9): the device whose step failed.
  failedOn?: string,
): Record<string, unknown> {
  const instance: Record<string, unknown> = { scenario_key: "" };
  if (examplesBlockOrdinal !== undefined && rowOrdinal !== undefined) {
    instance.examples_block_ordinal = examplesBlockOrdinal;
    instance.row_ordinal = rowOrdinal;
  }
  if (device !== undefined) instance.device = device;
  const terminal = reportByInstance?.get(instanceId);
  const error = terminal === undefined ? undefined : firstError(terminal.report);
  const pendingReason = reasonFor(scenario);
  let status: PublicationOutcomeStatus;
  let reason: string | undefined = pendingReason;
  if (pendingReason !== undefined) status = "pending";
  else if (unfinished?.has(instanceId)) {
    status = "pending";
    reason = "runner outcome: unknown: interrupted before scenario-finished";
  } else if (terminal === undefined) {
    status = "not_run";
    reason = "not selected or not completed by the terminal runner report";
  } else if (terminal.report.outcome === "passed") status = "passed";
  else if (terminal.report.outcome === "failed") status = "failed";
  else {
    status = "pending";
    // A scenario with no verdict usually lacks one because of its error, so the
    // error is the reason, not a failure summary the contract forbids here.
    reason = `runner outcome: ${terminal.report.outcome}`;
    if (error !== undefined) reason = label(`${reason}: ${error}`) ?? reason;
  }
  const result: Record<string, unknown> = { instance, status };
  if (reason !== undefined) result.reason = reason;
  if (terminal !== undefined) result.duration_ms = terminal.report.durationMs;
  // The contract admits a failure summary on failed outcomes only, and the
  // server rejects the whole package otherwise. An error on a passed scenario
  // is infrastructure (ADR-003) and stays on the scenario's evidence page.
  if (status === "failed") {
    const message =
      error === undefined
        ? undefined
        : label(error, FAILURE_SUMMARY_MAX_BYTES - FAILURE_ENVELOPE_BYTES, serializedBytes);
    // Every outcome of a journey carries the scenario's one verdict, and the
    // contract requires a `failure` on any failed outcome. The device whose
    // step failed gets the error; the other points at it.
    result.failure = {
      message:
        failedOn !== undefined && device !== undefined && device !== failedOn
          ? `scenario failed on ${failedOn}`
          : (message ?? "runner reported a failed scenario without an error diagnostic"),
    };
  }
  const entrypoint = pageByInstance?.get(instanceId);
  if (entrypoint !== undefined) result.evidence_entrypoint = entrypoint;
  return result;
}

/**
 * The devices a journey instance's steps ran on, in order of first use, and the
 * device whose step failed. Fewer than two devices is not a journey (D9, S10):
 * the instance keeps its single device-less outcome.
 */
function journeyOf(
  report: ReturnType<typeof parseRunReport>["scenarios"][number] | undefined,
): { devices: string[]; failedOn: string | undefined } | undefined {
  if (report === undefined || report.report.device !== undefined) return undefined;
  const devices = [...new Set(report.report.steps.flatMap((step) => stepDeviceOf(step) ?? []))];
  if (devices.length < 2) return undefined;
  const failed = report.report.steps.find((step) => step.status === "failed");
  return { devices, failedOn: failed === undefined ? undefined : stepDeviceOf(failed) };
}

/** Reads admitted files only, never the checkout. */
export function adaptFrozenRun(
  runDirInput: string,
  pageByInstance?: ReadonlyMap<string, string>,
): PublicationRun {
  return adaptFrozenRunWithInstances(runDirInput, pageByInstance).run;
}

// `instances` maps runner instance id to the run.json instance reference, which
// `screens.json` must repeat exactly: the server joins captures to outcomes by it.
function adaptFrozenRunWithInstances(
  runDirInput: string,
  pageByInstance?: ReadonlyMap<string, string>,
  frozen?: FrozenRunRecord,
): { run: PublicationRun; instances: Map<string, ScreensInstance>; admission: RunAdmission } {
  const runDir = resolve(runDirInput);
  const report = frozen ?? readFrozenRunRecord(runDir);
  const { snapshot } = report;
  const admission = readAdmission(
    runDir,
    report.runId,
    appRelativeFeaturesPath(report.engine.corpusRoot, snapshot.compiler.featuresDir),
    snapshot.corpusHash,
    report.createdAt,
    // Credit the engine that wrote the journal, not the exporting build.
    report.incomplete ? { name: report.engine.name, version: report.engine.version } : undefined,
  );
  const terminal = new Map<string, (typeof report.scenarios)[number]>();
  for (const item of report.scenarios) {
    // Reject a duplicate rather than let the Map overwrite a contradictory outcome.
    if (terminal.has(item.scenarioInstanceId))
      throw new Error(`duplicate terminal scenario instance: ${item.scenarioInstanceId}`);
    terminal.set(item.scenarioInstanceId, item);
  }
  const finishedAt = new Date(
    new Date(report.createdAt).getTime() + report.durationMs,
  ).toISOString();
  const capabilities = new Map<string, Record<string, unknown>>();
  const outcomes: Array<Record<string, unknown>> = [];
  const instances = new Map<string, ScreensInstance>();
  const scenarioKeys = new Set<string>();
  const declaredCapabilityKeys = new Set(
    snapshot.features.map((feature) => feature.capability).filter((key) => key.length > 0),
  );

  // Runner ids of per-device instances, by the corpus snapshot's device-less id,
  // in the order the run recorded them (deterministic).
  const devicesByCorpusId = new Map<string, { id: string; device: string }[]>();
  for (const [id, device] of report.deviceById) {
    const base = corpusInstanceId(id, device);
    const list = devicesByCorpusId.get(base) ?? [];
    list.push({ id, device });
    devicesByCorpusId.set(base, list);
  }

  for (const feature of snapshot.features) {
    const fallback = feature.capability.length === 0;
    const capabilityKey = fallback
      ? fallbackCapabilityKey(feature.path, declaredCapabilityKeys)
      : feature.capability;
    let capability = capabilities.get(capabilityKey);
    if (capability === undefined) {
      capability = {
        key: capabilityKey,
        title: fallback ? feature.title : feature.capability,
        tags: [],
        source: fallback ? "fallback" : "declared",
        features: [],
      };
      capabilities.set(capabilityKey, capability);
    }
    const featureOut: Record<string, unknown> = {
      path: feature.path,
      title: feature.title,
      ...(feature.description !== undefined ? { description: feature.description } : {}),
      tags: feature.tags,
      scenarios: [],
      rules: [],
    };
    (capability.features as unknown[]).push(featureOut);
    // One outcome per device the instance ran on, or one device-less outcome.
    const emit = (
      scenario: CorpusSnapshotScenario,
      corpusId: string,
      key: string,
      ordinals: { examples_block_ordinal?: number; row_ordinal?: number },
    ) => {
      const journey = devicesByCorpusId.has(corpusId)
        ? undefined
        : journeyOf(terminal.get(corpusId));
      const variants: { id: string; device: string | undefined; failedOn?: string | undefined }[] =
        devicesByCorpusId.get(corpusId) ??
          journey?.devices.map((device) => ({
            id: corpusId,
            device,
            failedOn: journey.failedOn,
          })) ?? [{ id: corpusId, device: undefined }];
      for (const variant of variants) {
        const value = outcomeFor(
          variant.id,
          scenario,
          ordinals.examples_block_ordinal,
          ordinals.row_ordinal,
          terminal,
          pageByInstance,
          report.unfinished,
          variant.device,
          variant.failedOn,
        );
        (value.instance as Record<string, unknown>).scenario_key = key;
        outcomes.push(value);
        // A journey shares one runner id across its devices; the first device
        // stands for it here, and per-step devices come from the report's steps.
        if (instances.has(variant.id)) continue;
        instances.set(variant.id, {
          scenario_key: key,
          ...ordinals,
          ...(variant.device !== undefined ? { device: variant.device } : {}),
        });
      }
    };
    const append = (scenario: CorpusSnapshotScenario, destination: unknown[]) => {
      const key = scenarioKey(
        admission.corpusKey,
        feature.path,
        feature.title,
        scenario.rule,
        scenario.name,
      );
      if (scenarioKeys.has(key)) {
        // Publication identifies scenarios by authored names, unlike the
        // runner's ordinal-based instance ids. Never merge their facts.
        throw new Error(
          `ambiguous scenario identity in ${feature.path}: ${scenario.name}; publication requires distinct names within a feature/rule`,
        );
      }
      scenarioKeys.add(key);
      const examples = scenario.examples.map((block) => ({
        ...(block.name.length > 0 ? { name: block.name } : {}),
        tags: block.tags,
        columns: block.header,
        rows: scenario.rows
          .filter((row) => row.examplesIndex === block.index)
          .map((row) => ({
            values: block.header.map((column) => row.values[column] ?? ""),
          })),
      }));
      destination.push({
        key,
        title: scenario.name,
        ...(scenario.description !== undefined ? { description: scenario.description } : {}),
        ...(scenario.line !== undefined ? { line: scenario.line } : {}),
        tags: scenario.tags.merged,
        kind: scenario.kind,
        examples,
      });
      if (scenario.kind === "scenario" && scenario.scenarioInstanceId !== null) {
        emit(scenario, scenario.scenarioInstanceId, key, {});
      }
      if (scenario.kind === "outline") {
        for (const row of scenario.rows) {
          const ordinal = scenario.rows
            .filter((item) => item.examplesIndex === row.examplesIndex)
            .indexOf(row);
          emit(scenario, row.scenarioInstanceId, key, {
            examples_block_ordinal: row.examplesIndex,
            row_ordinal: ordinal,
          });
        }
      }
    };
    const direct = featureOut.scenarios as unknown[];
    const rules = new Map<number, Record<string, unknown>>();
    // An empty Rule is still a frozen corpus definition, so seed from the
    // roster before walking scenario children.
    for (const sourceRule of feature.rules) {
      const rule = {
        title: sourceRule.name,
        ...(sourceRule.description !== undefined ? { description: sourceRule.description } : {}),
        tags: sourceRule.tags,
        scenarios: [] as unknown[],
      };
      rules.set(sourceRule.index, rule);
      (featureOut.rules as unknown[]).push(rule);
    }
    for (const scenario of feature.scenarios) {
      if (scenario.ruleIndex === null) append(scenario, direct);
      else {
        const rule = rules.get(scenario.ruleIndex);
        if (rule === undefined)
          throw new Error(`snapshot rule index ${scenario.ruleIndex} is missing`);
        append(scenario, rule.scenarios as unknown[]);
      }
    }
  }
  const run: PublicationRun = {
    schema_version: "1.0",
    source_run_id: report.runId,
    producer: admission.producer,
    source: {
      git: {
        branch: admission.git.branch,
        commit_sha: admission.git.commitSha,
        dirty: admission.git.dirty,
      },
    },
    timing: {
      started_at: admission.startedAt,
      finished_at: finishedAt,
      duration_ms: report.durationMs,
    },
    corpus: { key: admission.corpusKey, capabilities: [...capabilities.values()] },
    outcomes,
    extensions: withFirstParent(
      { [PUBLICATION_CORPUS_HASH_EXTENSION]: snapshot.corpusHash },
      admission.git.firstParent,
    ),
  };
  // v1 has no run-completeness field, so an interrupted run must never ship
  // as wholly passed.
  if (report.incomplete && outcomes.every((outcome) => outcome.status === "passed"))
    throw new Error(
      "interrupted export cannot represent an all-passed run without a terminal report",
    );
  return { run, instances, admission };
}

/**
 * Copies evidence into an export, writing each stored file once: refs that
 * share an inode in the run share one in the export. Never linked to the run
 * itself, so nothing that edits an export can change the run it came from.
 */
class EvidenceCopier {
  private readonly copied = new Map<string, Promise<string>>();

  async copy(source: string, destination: string): Promise<void> {
    await mkdir(dirname(destination), { recursive: true });
    const { dev, ino, nlink } = await stat(source, { bigint: true });
    if (nlink < 2n) return copyFile(source, destination);
    const key = `${dev}:${ino}`;
    const earlier = this.copied.get(key);
    if (earlier === undefined) {
      const first = copyFile(source, destination).then(() => destination);
      this.copied.set(key, first);
      await first;
      return;
    }
    try {
      await link(await earlier, destination);
    } catch {
      // The first copy failed or the output filesystem has no hard links.
      await copyFile(source, destination);
    }
  }
}

/**
 * Equal screenshots of this export, as the path to drop and the one to keep.
 * An upload has no hard links: every path in it is sent and stored in full.
 * Only whole files of this one run are compared, never anything across runs.
 */
async function repeatedScreenshots(directory: string): Promise<Map<string, string>> {
  const root = join(directory, "scenarios");
  const repeats = new Map<string, string>();
  if (!existsSync(root)) return repeats;
  // Sorted, so exporting a run twice keeps the same paths.
  const paths = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".png"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  const kept = new Map<string, string>();
  for (const path of paths) {
    const digest = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
    const first = kept.get(digest);
    if (first === undefined) kept.set(digest, path);
    else repeats.set(path, first);
  }
  return repeats;
}

function safeCopySource(
  copier: EvidenceCopier,
  source: string,
  root: string,
  destination: string,
): Promise<void> | undefined {
  try {
    if (!existsSync(source)) return undefined;
    const sourceReal = realpathSync(source);
    const rootReal = realpathSync(root);
    if (sourceReal !== rootReal && !sourceReal.startsWith(rootReal + sep)) return undefined;
    return copier.copy(sourceReal, destination).catch(() => undefined);
  } catch {
    // Evidence is optional at publication time.
    return undefined;
  }
}

export interface FrozenRunExport {
  run: PublicationRun;
  directory: string;
  runPath: string;
  /** Local recovery receipt; never a run.json wire field or a terminal verdict. */
  incomplete: boolean;
  /** The run map's input. `path` is null when no eligible screenshot was found.
   *  `diagnostics` count screenshots left out of the file, by reason. */
  screens: { path: string | null; diagnostics: Diagnostic[] };
}

/**
 * Writes a package-ready directory without mutating the source run. Missing
 * optional evidence is left absent. `allowIncomplete` requires the caller to
 * stop and await every journal producer first; export cannot enforce that. An
 * interrupted run whose finished scenarios all passed is refused.
 */
export async function exportFrozenRun(opts: {
  runDir: string;
  outDir: string;
  allowIncomplete?: boolean;
  /** Bounded string metadata under existing v1 extension keys, frozen before publication. */
  extensions?: Readonly<Record<string, string>>;
  /** Title, tags and device, over the labels the run was started with (see {@link RunLabels}). */
  labels?: RunLabels;
  /** Site names and page sources for the run map (see {@link ScreensOptions}). */
  screens?: ScreensOptions;
}): Promise<FrozenRunExport> {
  const runDir = resolve(opts.runDir);
  const directory = resolve(opts.outDir);
  validateScreensOptions(opts.screens);
  const rawExtensions = opts.extensions ?? {};
  // Check caller-owned keys before Zod, which drops an own __proto__ entry.
  const extensionKeys = Object.keys(rawExtensions);
  // v1 permits 32 extension keys in total; the engine reserves two.
  if (extensionKeys.length > 30)
    throw new Error("publication permits at most 30 caller extension keys");
  for (const key of extensionKeys) {
    if (
      key === PUBLICATION_CORPUS_HASH_EXTENSION ||
      key === PUBLICATION_FIRST_PARENT_EXTENSION ||
      // Written from `labels`, whose bounds a bare extension string would skip.
      key === PUBLICATION_TAGS_EXTENSION ||
      key === PUBLICATION_TITLE_EXTENSION ||
      ["__proto__", "prototype", "constructor"].includes(key)
    )
      throw new Error(`reserved publication extension key: ${key}`);
  }
  const extensions = z
    .record(
      z
        .string()
        .min(1)
        .refine((key) => Buffer.byteLength(key) <= 128 && !/\p{Cc}/u.test(key)),
      z.string().refine((value) => Buffer.byteLength(value) <= 1024),
    )
    .parse(rawExtensions);
  // Refuse reuse rather than deleting caller-owned files or carrying evidence
  // from a previous export into the new package.
  if (existsSync(directory) && readdirSync(directory).length > 0)
    throw new Error("publication output directory must be empty; choose a new output path");
  // Fails on inconsistent persisted facts before anything is staged.
  const report = readFrozenRunRecord(runDir, opts.allowIncomplete);
  const { admission, run: draft } = adaptFrozenRunWithInstances(runDir, undefined, report);
  // Merged under `extensions`: a caller that names its device there (as callers
  // did before labels existed) must not have it replaced by one typed at exec.
  const labels = labelExtensions(mergeRunLabels(admission.labels, opts.labels));
  if (PUBLICATION_DEVICE_EXTENSION in extensions) {
    delete labels[PUBLICATION_DEVICE_EXTENSION];
    delete labels[PUBLICATION_DEVICE_NAME_EXTENSION];
  }
  const named = { ...labels, ...extensions };
  // One device per run contradicts per-outcome devices, so neither a label nor
  // a caller may put this key beside them.
  if (
    PUBLICATION_DEVICE_EXTENSION in named &&
    draft.outcomes.some((outcome) => (outcome.instance as { device?: string }).device !== undefined)
  )
    throw new Error(
      `extension ${PUBLICATION_DEVICE_EXTENSION} conflicts with per-device outcomes: this run recorded devices per outcome, so drop the run device`,
    );
  const combinedExtensions = withFirstParent(
    { ...named, [PUBLICATION_CORPUS_HASH_EXTENSION]: report.snapshot.corpusHash },
    admission.git.firstParent,
  );
  if (Object.keys(combinedExtensions).length > EXTENSIONS_MAX_KEYS)
    throw new Error(
      `publication permits at most ${EXTENSIONS_MAX_KEYS} extension keys, run labels included`,
    );
  if (serializedExtensionBytes(combinedExtensions) > EXTENSIONS_MAX_BYTES)
    throw new Error("publication extensions exceed the v1 16 KiB serialized limit");
  mkdirSync(directory, { recursive: true });
  // The renderer computes evidence hrefs from its run root. Stage persisted
  // readers beside evidence first, then remove them after HTML is rendered.
  await Promise.all(
    [report.filename, CORPUS_SNAPSHOT_FILENAME, RUN_ADMISSION_FILENAME]
      .filter((name) => existsSync(join(runDir, name)))
      .map((name) => copyFile(join(runDir, name), join(directory, name))),
  );
  const copier = new EvidenceCopier();
  await Promise.all(
    report.evidence.flatMap((scenario) =>
      scenario.refs
        .map((evidence) =>
          safeCopySource(
            copier,
            join(
              runDir,
              "scenarios",
              scenario.scenarioInstanceId,
              evidenceDirOf(evidence),
              evidence.path,
            ),
            runDir,
            join(
              directory,
              "scenarios",
              scenario.scenarioInstanceId,
              evidenceDirOf(evidence),
              evidence.path,
            ),
          ),
        )
        .filter((copy): copy is Promise<void> => copy !== undefined),
    ),
  );
  const repeats = await repeatedScreenshots(directory);
  const page = renderStaticReport({
    runDir: directory,
    outDir: join(directory, PUBLICATION_REPORT_DIR),
    linkTarget: (path) => repeats.get(path) ?? path,
  });
  const built = writeStaticReport(page);
  const pages = new Map<string, string>();
  for (const scenario of built.scenarioPages)
    pages.set(scenario.scenarioInstanceId, relative(directory, scenario.path).split(sep).join("/"));
  const { run, instances } = adaptFrozenRunWithInstances(directory, pages, report);
  run.extensions = combinedExtensions;
  const runPath = join(directory, PUBLICATION_RUN_FILENAME);
  await writeFile(runPath, `${JSON.stringify(run, null, 2)}\n`, "utf8");
  const screens = await buildScreensDocument({
    report,
    instances,
    exportDir: directory,
    ...(opts.screens === undefined ? {} : { screens: opts.screens }),
  });
  let screensPath: string | null = null;
  if (screens.document !== null) {
    for (const image of [...screens.document.captures, ...(screens.document.views ?? [])]) {
      const first = repeats.get(join(directory, image.evidence_path));
      if (first !== undefined)
        image.evidence_path = relative(directory, first).split(sep).join("/");
    }
    screensPath = join(directory, SCREENS_FILENAME);
    await writeFile(screensPath, serializeScreensDocument(screens.document), "utf8");
  }
  // Dropped last: the pages and the screens index were built from every copy.
  await Promise.all(
    [
      ...[report.filename, CORPUS_SNAPSHOT_FILENAME, RUN_ADMISSION_FILENAME].map((name) =>
        join(directory, name),
      ),
      ...repeats.keys(),
    ].map((path) => rm(path, { force: true })),
  );
  return {
    run,
    directory,
    runPath,
    incomplete: report.incomplete,
    screens: { path: screensPath, diagnostics: screens.diagnostics },
  };
}
