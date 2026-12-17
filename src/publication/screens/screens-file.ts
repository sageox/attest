import { createHash, randomUUID } from "node:crypto";
import { open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

import { z } from "zod";

import type { Diagnostic } from "../../contracts/diagnostic.js";
import type { ReportStepPhase, RunReport } from "../../contracts/report.js";
import type { RuntimeEnvelopeStatus } from "../../contracts/runtime-envelope.js";
import { evidenceDirOf, stepDeviceOf } from "../../devices/inventory.js";
import { dhashLuminance } from "./dhash.js";
import { groupCaptures } from "./group.js";
import { decodePngLuminance } from "./png.js";
import { type RouteSource, matchSource } from "./sources.js";

export const SCREENS_FILENAME = "screens.json";
export const SCREENS_SCHEMA = "attest.screens/v1";

const MAX_CAPTURES = 100_000;
const MAX_STEPS = 200_000;
const MAX_SURFACES = 8;
const MAX_IMAGE_BYTES = 32 << 20;
const MAX_STEP_TEXT_BYTES = 1024;
const MAX_ACTION_LABEL_BYTES = 256;
const MAX_ROUTE_BYTES = 512;
const MAX_TITLE_BYTES = 256;
const MAX_PATH_BYTES = 1024;
const MAX_VIEWPORT = 16384;

const PERSONA_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SURFACE_SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ORIGIN_SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DEVICE_SLUG = /^[a-z0-9-]{1,32}$/;
const STRUCT_HASH = /^(?:[0-9a-f]{16})?$/;

/** run.json's instance reference for one executable scenario instance. */
export interface ScreensInstance {
  scenario_key: string;
  examples_block_ordinal?: number;
  row_ordinal?: number;
  /** Present only when the run configured `browser.runOn`. */
  device?: string;
}

export interface ScreenCapture extends ScreensInstance {
  id: string;
  persona: string;
  seq: number;
  step_ordinal: number;
  step_keyword: "Given" | "When" | "Then" | "And" | "But" | "*";
  step_text: string;
  action_label: string;
  status: "ok" | "error" | "timeout";
  surface: "web" | "native" | "tui" | "email";
  route: string;
  title: string;
  viewport: { width: number; height: number };
  evidence_path: string;
  sha256: string;
  dhash: string;
  struct_hash: string;
  alert: boolean;
  /** Which site the page is on; written only when the run touched more than one. */
  origin?: string;
  /** The repo-relative file that renders the page, when the caller resolved sources. */
  source?: string;
}

export interface ScreensOptions {
  /**
   * Site names by host (`{ docs: ["docs.example.com"] }`). When no host is named
   * `app`, an unnamed host is `app` only if it is the run's most common host
   * overall, named hosts included; every other unnamed host is `external`.
   * Source files attach only to a host named `app`, or to the one host left
   * unnamed; frequency never decides which host gets this repo's files.
   */
  origins?: Readonly<Record<string, readonly string[]>>;
  /** Page files by route, from {@link import("./sources.js").nextAppSources}. */
  sources?: readonly RouteSource[];
}

/**
 * Throws on a site label the server would refuse. Callers run it before
 * staging an export: skipping the label instead would relabel its host
 * (possibly as `app`, which then picks up this repo's page sources).
 */
export function validateScreensOptions(screens?: ScreensOptions): void {
  for (const label of Object.keys(screens?.origins ?? {})) {
    if (!ORIGIN_SLUG.test(label))
      throw new Error(
        `invalid screens origin label ${JSON.stringify(label)}: use a lowercase slug (a-z, 0-9, -) of at most 40 characters`,
      );
  }
}

export interface ScreenGroup {
  id: string;
  capture_ids: string[];
  page: string;
  judged_by: "rule";
}

/**
 * One Gherkin step that ran, captured or not. `surfaces` are the step's
 * operation call surfaces (web, api, cli, twin, ...) in first-use order.
 */
export interface ScreenStep extends ScreensInstance {
  step_ordinal: number;
  step_keyword: ScreenCapture["step_keyword"];
  step_text: string;
  persona: string;
  kind: "action" | "verification";
  status: "passed" | "failed" | "skipped";
  surfaces: string[];
}

/**
 * A published capture's screen drawn in another view (ADR-009 D8). Top-level
 * and optional so a server that ignores it still groups captures exactly as
 * before: a view never takes part in grouping or change detection.
 */
export interface ScreenView {
  capture_id: string;
  view: "wide" | "dark";
  evidence_path: string;
  sha256: string;
  dhash: string;
  viewport: { width: number; height: number };
}

type PendingView = Omit<ScreenView, "capture_id"> & { captureIndex: number };

export interface ScreensDocument {
  schema: typeof SCREENS_SCHEMA;
  source_run_id: string;
  captures: ScreenCapture[];
  groups: ScreenGroup[];
  /** Absent when the run recorded no steps (custom exporters). */
  steps?: ScreenStep[];
  /** Absent unless the run configured `browser.views`. */
  views?: ScreenView[];
}

type SkipReason =
  | "not-landed"
  | "unsafe-evidence-path"
  | "unknown-instance"
  | "invalid-page-facts"
  | "invalid-capture"
  | "image-too-large"
  | "undecodable-image"
  | "capture-cap"
  | "unstaged-file-page";

const SKIP_REASONS: Record<SkipReason, string> = {
  "not-landed": "the screenshot is not in the export (it never landed or could not be copied)",
  "unsafe-evidence-path": "the evidence path is not a portable relative path",
  "unknown-instance": "the scenario instance is not in run.json",
  "invalid-page-facts": "the recorded page facts are outside the contract bounds",
  "invalid-capture": "the capture metadata or sequence is outside the contract bounds",
  "image-too-large": "the image exceeds the server's 32 MiB read cap",
  "undecodable-image": "the image is not an 8-bit, non-interlaced PNG this client can hash",
  "capture-cap": `the run exceeds ${MAX_CAPTURES} captures`,
  "unstaged-file-page": "the file:// page is not a declared session fixture",
};

export const SCREEN_SKIPPED_CODE = "attest.publication.screen-skipped";
export const STEPS_SKIPPED_CODE = "attest.publication.steps-skipped";
export const SOURCES_SKIPPED_CODE = "attest.publication.sources-skipped";

/** Normalize lone surrogates so producers and consumers agree on UTF-8 byte counts. */
function wellFormed(text: string): string {
  return Buffer.from(text, "utf8").toString("utf8");
}

/** Reject only C0 controls and DEL; C1 characters remain valid manifest values. */
function isControl(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x20 || code === 0x7f;
}

/** Printable, well-formed, trimmed, cut on a code point within `maxBytes`. */
export function boundedText(text: string, maxBytes: number): string {
  // Control runs become one space: a step's newline separates words.
  const clean = wellFormed(text)
    .replace(/\p{Cc}+/gu, " ")
    .trim();
  let result = "";
  let spent = 0;
  for (const character of clean) {
    spent += Buffer.byteLength(character);
    if (spent > maxBytes) break;
    result += character;
  }
  return result.trimEnd();
}

function printable(text: string, maxBytes: number): boolean {
  return (
    Buffer.byteLength(text) <= maxBytes && wellFormed(text) === text && ![...text].some(isControl)
  );
}

/** The server's source rule: a repo-relative file path with no dot segments or URL delimiters. */
function validSource(path: string): boolean {
  return (
    path !== "" &&
    printable(path, MAX_ROUTE_BYTES) &&
    path
      .split("/")
      .every(
        (segment) =>
          segment !== "" && segment !== "." && segment !== ".." && !/[\\%?#]/.test(segment),
      )
  );
}

function portablePath(path: string): boolean {
  if (!printable(path, MAX_PATH_BYTES) || path === "") return false;
  return path
    .split("/")
    .every(
      (segment) =>
        segment !== "" && segment !== "." && segment !== ".." && !/[\\%?#:]/.test(segment),
    );
}

function validRoute(route: string): boolean {
  return route.startsWith("/") && !/[?#]/.test(route) && printable(route, MAX_ROUTE_BYTES);
}

function decodedPath(route: string): string | undefined {
  try {
    return decodeURIComponent(route);
  } catch {
    return undefined;
  }
}

function validViewport(viewport: { width: number; height: number }): boolean {
  return [viewport.width, viewport.height].every(
    (side) => Number.isInteger(side) && side > 0 && side <= MAX_VIEWPORT,
  );
}

const STATUS: Record<RuntimeEnvelopeStatus, ScreenCapture["status"]> = {
  completed: "ok",
  failed: "error",
  timeout: "timeout",
};

function keywordFor(phase: ReportStepPhase): ScreenCapture["step_keyword"] {
  switch (phase) {
    case "given":
      return "Given";
    case "when":
      return "When";
    default:
      return "Then";
  }
}

/** Fixed-width ordinals preserve capture order when IDs are compared lexically. */
function ordinalIds(prefix: string, count: number, minimumDigits: number): (n: number) => string {
  const digits = Math.max(minimumDigits, String(count).length);
  return (n) => `${prefix}${String(n).padStart(digits, "0")}`;
}

export interface ScreensBuild {
  /** `null` when no screenshot qualified: the export then writes no screens.json. */
  document: ScreensDocument | null;
  /** One warning per skip reason, in a fixed order. */
  diagnostics: Diagnostic[];
}

/** Bounded even if an evidence file grows after the size check. */
async function readImage(path: string): Promise<Buffer | null> {
  const file = await open(path, "r");
  try {
    if ((await file.stat()).size > MAX_IMAGE_BYTES) return null;
    const chunks: Buffer[] = [];
    let length = 0;
    while (length <= MAX_IMAGE_BYTES) {
      // Small reads avoid reserving 32 MiB for ordinary screenshots. One extra
      // byte distinguishes a file exactly at the cap from a growing file.
      const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_IMAGE_BYTES + 1 - length));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) return Buffer.concat(chunks, length);
      length += bytesRead;
      if (length > MAX_IMAGE_BYTES) return null;
      chunks.push(bytesRead === chunk.length ? chunk : Buffer.from(chunk.subarray(0, bytesRead)));
    }
    return null;
  } finally {
    await file.close();
  }
}

/**
 * Reads each screenshot out of `exportDir`, so `sha256` names the exact
 * published bytes and file presence decides eligibility. Screenshots without
 * page facts stay linked to the action that captured them.
 */
export async function buildScreensDocument(opts: {
  report: Pick<RunReport, "runId" | "scenarios"> & {
    engine?: Pick<RunReport["engine"], "fixtures">;
  };
  instances: ReadonlyMap<string, ScreensInstance>;
  exportDir: string;
  screens?: ScreensOptions;
}): Promise<ScreensBuild> {
  const { report, instances, exportDir } = opts;
  validateScreensOptions(opts.screens);
  // A file:// page's route is a filesystem path. Only a declared fixture
  // location is publishable: it is authored, and stable across machines and
  // backends, while any other path may be a host's private directory layout.
  const fixtureLocations = new Set((report.engine?.fixtures ?? []).map((f) => f.location));
  const captures: Omit<ScreenCapture, "id">[] = [];
  // Parallel to captures: each one's host, read for site labels and dropped.
  const hosts: (string | undefined)[] = [];
  // Parallel to captures: whether each one is a file:// fixture page.
  const files: boolean[] = [];
  const steps: ScreenStep[] = [];
  // Views of a published capture (ADR-009 D8), by that capture's index.
  const views: PendingView[] = [];
  const skipped = new Map<SkipReason, string[]>();
  const skip = (reason: SkipReason, path: string) => {
    const paths = skipped.get(reason) ?? [];
    paths.push(path);
    skipped.set(reason, paths);
  };

  for (const scenario of report.scenarios) {
    const instanceId = scenario.scenarioInstanceId;
    const instance = instances.get(instanceId);
    let seq = 0;
    for (const [stepOrdinal, step] of scenario.report.steps.entries()) {
      if (instance !== undefined) steps.push(stepRecord(instance, stepOrdinal, step));
      for (const operation of step.operations) {
        for (const subAction of operation.envelope?.subActions ?? []) {
          const page = subAction.page;
          const firstOfAction = captures.length;
          for (const ref of subAction.evidence) {
            if (ref.kind !== "screenshot") continue;
            // A journey keeps each device's evidence under its own seat folder.
            const evidencePath = `scenarios/${instanceId}/${evidenceDirOf(step)}/${ref.path}`;
            if (!portablePath(evidencePath)) {
              skip("unsafe-evidence-path", evidencePath);
              continue;
            }
            if (instance === undefined) {
              skip("unknown-instance", evidencePath);
              continue;
            }
            const stepText = boundedText(step.stepText, MAX_STEP_TEXT_BYTES);
            // A rendered terminal's route is its command line, not a path; an
            // empty one would publish a screen with no page to group it by.
            const surface = page?.surface ?? (page === undefined ? "native" : "web");
            if (
              stepText === "" ||
              (page !== undefined &&
                (!(surface === "tui"
                  ? page.route !== "" && printable(page.route, MAX_ROUTE_BYTES)
                  : validRoute(page.route)) ||
                  !validViewport(page.viewport) ||
                  !STRUCT_HASH.test(page.structHash)))
            ) {
              skip("invalid-page-facts", evidencePath);
              continue;
            }
            if (page?.scheme === "file") {
              const path = decodedPath(page.route);
              if (path === undefined || !fixtureLocations.has(path)) {
                skip("unstaged-file-page", evidencePath);
                continue;
              }
            }
            if (captures.length >= MAX_CAPTURES) {
              skip("capture-cap", evidencePath);
              continue;
            }
            let bytes: Buffer | null;
            try {
              bytes = await readImage(join(exportDir, ...evidencePath.split("/")));
            } catch {
              skip("not-landed", evidencePath);
              continue;
            }
            if (bytes === null) {
              skip("image-too-large", evidencePath);
              continue;
            }
            const image = decodePngLuminance(bytes);
            if (image === null) {
              skip("undecodable-image", evidencePath);
              continue;
            }
            const viewport = page?.viewport ?? { width: image.width, height: image.height };
            if (!validViewport(viewport)) {
              skip("invalid-capture", evidencePath);
              continue;
            }
            const persona = step.persona.toLowerCase();
            const device = exportedDeviceOf(instance, step);
            captures.push({
              scenario_key: instance.scenario_key,
              ...(instance.examples_block_ordinal !== undefined &&
              instance.row_ordinal !== undefined
                ? {
                    examples_block_ordinal: instance.examples_block_ordinal,
                    row_ordinal: instance.row_ordinal,
                  }
                : {}),
              // The step's own device: a journey's instance spans two.
              ...(device !== undefined ? { device } : {}),
              // Manifest slugs are lowercase; a runner persona outside that
              // alphabet (such as a leading `_`) is represented as unnamed.
              persona: PERSONA_SLUG.test(persona) ? persona : "",
              seq: seq++,
              step_ordinal: stepOrdinal,
              step_keyword: keywordFor(step.phase),
              step_text: stepText,
              action_label: boundedText(subAction.label, MAX_ACTION_LABEL_BYTES),
              status: STATUS[subAction.status],
              surface,
              // A fixed fallback keeps authored evidence labels and file paths out of routes.
              route: page?.route ?? "/unidentified-screen",
              title: boundedText(page?.title ?? "Unidentified screen", MAX_TITLE_BYTES),
              viewport: { width: viewport.width, height: viewport.height },
              evidence_path: evidencePath,
              sha256: createHash("sha256").update(bytes).digest("hex"),
              dhash: dhashLuminance(image),
              struct_hash: page?.structHash ?? "",
              alert: page?.alert ?? false,
            });
            hosts.push(page?.host);
            files.push(page?.scheme === "file");
          }
          // Only beside a capture this action published: a view of a screen
          // the map does not hold would name nothing.
          if (captures.length > firstOfAction) {
            for (const ref of subAction.evidence) {
              if (ref.kind !== "view-screenshot" || ref.view === undefined) continue;
              const viewPath = `scenarios/${instanceId}/${evidenceDirOf(step)}/${ref.path}`;
              if (!portablePath(viewPath)) continue;
              try {
                const bytes = await readImage(join(exportDir, ...viewPath.split("/")));
                const image = bytes === null ? null : decodePngLuminance(bytes);
                if (bytes === null || image === null) continue;
                views.push({
                  captureIndex: firstOfAction,
                  view: ref.view,
                  evidence_path: viewPath,
                  sha256: createHash("sha256").update(bytes).digest("hex"),
                  dhash: dhashLuminance(image),
                  viewport: { width: image.width, height: image.height },
                });
              } catch {
                // a view that did not land is left out; the capture stands
              }
            }
          }
        }
      }
    }
  }

  const sites = labelSites(captures, hosts, opts.screens?.origins ?? {});
  const sources = opts.screens?.sources ?? [];
  for (const [index, capture] of captures.entries()) {
    // Sources describe this repo's app; only a host known to be it gets them.
    // A fixture file is not one of the app's routes, though a catch-all would match it.
    if (sources.length === 0 || capture.surface !== "web" || files[index] || !sites.owned[index])
      continue;
    const file = matchSource(capture.route, sources);
    if (file !== undefined && validSource(file)) capture.source = file;
  }
  // A fixture page and an http page at the same path are different sites even
  // when the run has one host, which labelSites leaves unkeyed. `file:` cannot
  // equal a label (a slug) or a host key (`host <name>`).
  const siteKeys = captures.map((_, index) => (files[index] ? "file:" : sites.keys[index]));
  const build = finalizeScreensDocument(report.runId, captures, skipped, steps, siteKeys, views);
  if (sources.length > 0 && captures.length > 0 && !sites.owned.some(Boolean)) {
    build.diagnostics.push({
      severity: "warning",
      code: SOURCES_SKIPPED_CODE,
      message: `No source files written to ${SCREENS_FILENAME}: the run visited ${sites.hostCount} hosts and none is named app`,
      detail: { hosts: sites.hostCount },
    });
  }
  return build;
}

interface SiteLabels {
  /** Private grouping key per capture, parallel to `captures`; only labels publish. */
  keys: (string | undefined)[];
  /** Whether each capture's host is known to be this repo's app. */
  owned: boolean[];
  hostCount: number;
}

/**
 * Writes no site for a run that stayed on one host and named none. The private
 * grouping key keeps two unnamed hosts apart: both publish `external` but
 * their pages must never share a group.
 */
function labelSites(
  captures: Omit<ScreenCapture, "id">[],
  hosts: readonly (string | undefined)[],
  named: Readonly<Record<string, readonly string[]>>,
): SiteLabels {
  const keys: (string | undefined)[] = [];
  const byHost = new Map<string, string>();
  for (const [label, list] of Object.entries(named))
    for (const host of list) byHost.set(host.toLowerCase(), label);
  const counts = new Map<string, number>();
  for (const host of hosts) if (host !== undefined) counts.set(host, (counts.get(host) ?? 0) + 1);
  // Ownership is the host named `app`, else the only host left unnamed.
  // Frequency never decides it: a third party can have the most screenshots.
  const appNamed = [...byHost.values()].includes("app");
  const unnamed = [...counts.keys()].filter((host) => !byHost.has(host));
  const owned = captures.map((_, index) => {
    const host = hosts[index];
    if (host === undefined) return counts.size === 0;
    const label = byHost.get(host);
    if (appNamed) return label === "app";
    return label === undefined && unnamed.length === 1;
  });
  if (counts.size <= 1 && byHost.size === 0) return { keys, owned, hostCount: counts.size };
  // With no host named `app`, the most common one is labelled app; ties go to
  // the first host seen, which keeps the export deterministic.
  let app: string | undefined;
  if (!appNamed)
    for (const [host, count] of counts)
      if (app === undefined || count > (counts.get(app) ?? 0)) app = host;
  for (const [index, capture] of captures.entries()) {
    const host = hosts[index];
    if (host === undefined) continue;
    const label = byHost.get(host);
    capture.origin = label ?? (host === app ? "app" : "external");
    // Hosts the caller named together are one site. A label is a slug, so the
    // space keeps an unnamed host's key from ever equaling a label.
    keys[index] = label ?? `host ${host}`;
  }
  return { keys, owned, hostCount: counts.size };
}

/**
 * The device a capture or step is keyed to. An ordinary `runOn` instance has
 * one exported outcome, so a persona pinned to another device must still
 * point at it; only a journey (the journal names the seat's `device`, D9)
 * exports one outcome per device used. Without a runner device, the browser's
 * real one is all there is.
 */
function exportedDeviceOf(
  instance: ScreensInstance,
  step: Parameters<typeof stepDeviceOf>[0],
): string | undefined {
  return step.device ?? instance.device ?? stepDeviceOf(step);
}

function instanceFields(instance: ScreensInstance, device: string | undefined): ScreensInstance {
  return {
    scenario_key: instance.scenario_key,
    ...(instance.examples_block_ordinal !== undefined && instance.row_ordinal !== undefined
      ? {
          examples_block_ordinal: instance.examples_block_ordinal,
          row_ordinal: instance.row_ordinal,
        }
      : {}),
    ...(device !== undefined ? { device } : {}),
  };
}

function stepRecord(
  instance: ScreensInstance,
  stepOrdinal: number,
  step: RunReport["scenarios"][number]["report"]["steps"][number],
): ScreenStep {
  const persona = step.persona.toLowerCase();
  const surfaces: string[] = [];
  const add = (surface: string) => {
    if (SURFACE_SLUG.test(surface) && !surfaces.includes(surface) && surfaces.length < MAX_SURFACES)
      surfaces.push(surface);
  };
  for (const operation of step.operations) {
    add(operation.call.surface);
    // An email is read through some API verb, so no call surface names it;
    // a step that rendered one is an email step as much as an api one.
    if (operation.envelope?.subActions.some((row) => row.page?.surface === "email")) add("email");
  }
  return {
    ...instanceFields(instance, exportedDeviceOf(instance, step)),
    step_ordinal: stepOrdinal,
    step_keyword: keywordFor(step.phase),
    // A step whose text is only control characters still needs a name.
    step_text: boundedText(step.stepText, MAX_STEP_TEXT_BYTES) || `Step ${stepOrdinal + 1}`,
    persona: PERSONA_SLUG.test(persona) ? persona : "",
    kind: step.source.kind,
    status: step.status,
    surfaces,
  };
}

function finalizeScreensDocument(
  sourceRunId: string,
  captures: Omit<ScreenCapture, "id">[],
  skipped: ReadonlyMap<SkipReason, string[]>,
  recordedSteps: ScreenStep[] = [],
  /** Private per-capture site keys from {@link labelSites}; custom captures group by label. */
  siteKeys: readonly (string | undefined)[] = [],
  pendingViews: readonly PendingView[] = [],
): ScreensBuild {
  // Partial steps would leave captures naming no recorded step, which the
  // server rejects; over the cap the map falls back to its last-capture rule.
  const steps = recordedSteps.length > MAX_STEPS ? [] : recordedSteps;
  const stepDiagnostics: Diagnostic[] =
    recordedSteps.length > MAX_STEPS
      ? [
          {
            severity: "warning",
            code: STEPS_SKIPPED_CODE,
            message: `No step records written to ${SCREENS_FILENAME}: the run has ${recordedSteps.length} steps, over the ${MAX_STEPS} cap`,
            detail: { count: recordedSteps.length },
          },
        ]
      : [];
  const diagnostics: Diagnostic[] = (Object.keys(SKIP_REASONS) as SkipReason[]).flatMap(
    (reason) => {
      const paths = skipped.get(reason);
      if (paths === undefined) return [];
      return [
        {
          severity: "warning" as const,
          code: SCREEN_SKIPPED_CODE,
          message: `${paths.length} screenshot${paths.length === 1 ? "" : "s"} left out of ${SCREENS_FILENAME}: ${SKIP_REASONS[reason]}`,
          detail: { reason, count: paths.length, examples: paths.slice(0, 3) },
        },
      ];
    },
  );
  diagnostics.push(...stepDiagnostics);
  if (captures.length === 0) return { document: null, diagnostics };

  const captureId = ordinalIds("c", captures.length, 6);
  const withIds: ScreenCapture[] = captures.map((capture, index) => {
    // Rebuilt so `id` leads: key order is the file's byte order.
    const { scenario_key, ...rest } = capture;
    return { id: captureId(index + 1), scenario_key, ...rest };
  });
  const members = groupCaptures(
    withIds.map((capture, index) => {
      // One route on two sites is two pages (the server rejects a mixed group).
      const site = siteKeys[index] ?? capture.origin;
      const located = site === undefined ? capture.route : `${site}\n${capture.route}`;
      return {
        surface: capture.surface,
        // Groups never mix devices; a device-less capture keeps its old key.
        route: capture.device === undefined ? located : `${capture.device}\n${located}`,
        dhash: capture.dhash,
        structHash: capture.struct_hash,
      };
    }),
  );
  const groupId = ordinalIds("g", members.length, 4);
  const groups: ScreenGroup[] = members.map((indexes, index) => ({
    id: groupId(index + 1),
    capture_ids: indexes.map((member) => withIds[member].id),
    page: withIds[indexes[0]].route,
    judged_by: "rule",
  }));
  return {
    document: {
      schema: SCREENS_SCHEMA,
      source_run_id: sourceRunId,
      captures: withIds,
      groups,
      ...(steps.length > 0 ? { steps } : {}),
      ...(pendingViews.length > 0
        ? {
            views: pendingViews.map(({ captureIndex, ...view }) => ({
              capture_id: captureId(captureIndex + 1),
              ...view,
            })),
          }
        : {}),
    },
    diagnostics,
  };
}

/** The exact bytes written: 2-space JSON plus a trailing LF, like run.json. */
export function serializeScreensDocument(document: ScreensDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** Metadata supplied by custom exporters; image facts come from published bytes. */
export interface ScreenCaptureInput
  extends Omit<
    ScreenCapture,
    "id" | "sha256" | "dhash" | "viewport" | "struct_hash" | "alert" | "surface"
  > {
  /** Custom exporters write web, native and terminal captures; email is the screen executor's. */
  surface: Exclude<ScreenCapture["surface"], "email">;
  viewport?: ScreenCapture["viewport"];
  struct_hash?: string;
  alert?: boolean;
}

const ordinal = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instanceSchema = z
  .strictObject({
    scenario_key: z.string().regex(/^[0-9a-f]{64}$/),
    examples_block_ordinal: ordinal.optional(),
    row_ordinal: ordinal.optional(),
    device: z.string().regex(DEVICE_SLUG).optional(),
  })
  .refine(
    (instance) =>
      (instance.examples_block_ordinal === undefined) === (instance.row_ordinal === undefined),
  );
const captureInputSchema: z.ZodType<ScreenCaptureInput> = z
  .strictObject({
    scenario_key: z.string().regex(/^[0-9a-f]{64}$/),
    examples_block_ordinal: ordinal.optional(),
    row_ordinal: ordinal.optional(),
    device: z.string().regex(DEVICE_SLUG).optional(),
    persona: z.string().refine((value) => value === "" || PERSONA_SLUG.test(value)),
    seq: ordinal,
    step_ordinal: ordinal,
    step_keyword: z.enum(["Given", "When", "Then", "And", "But", "*"]),
    step_text: z.string().refine((value) => value !== "" && printable(value, MAX_STEP_TEXT_BYTES)),
    action_label: z.string().refine((value) => printable(value, MAX_ACTION_LABEL_BYTES)),
    status: z.enum(["ok", "error", "timeout"]),
    surface: z.enum(["web", "native", "tui"]),
    route: z.string().refine((value) => value !== "" && printable(value, MAX_ROUTE_BYTES)),
    title: z.string().refine((value) => printable(value, MAX_TITLE_BYTES)),
    viewport: z.strictObject({ width: ordinal, height: ordinal }).refine(validViewport).optional(),
    evidence_path: z.string(),
    struct_hash: z.string().regex(STRUCT_HASH).optional(),
    alert: z.boolean().optional(),
    origin: z.string().regex(ORIGIN_SLUG).optional(),
    source: z.string().refine(validSource).optional(),
  })
  .refine((capture) => capture.surface === "tui" || validRoute(capture.route))
  // The server names sites for web pages only and rejects the whole map otherwise.
  .refine((capture) => capture.origin === undefined || capture.surface === "web");

function instanceKey(instance: ScreensInstance): string {
  return `${instance.scenario_key}/${instance.examples_block_ordinal ?? -1}/${instance.row_ordinal ?? -1}/${instance.device ?? ""}`;
}

/**
 * Writes the screen catalog for a custom web, native, or terminal exporter.
 * Write run.json and copy screenshots into exportDir first. Input order is
 * capture order; seq must increase within each executable scenario instance.
 * Invalid captures are omitted with warnings, while an invalid run.json rejects
 * the call. Native routes should be stable screen identifiers, never user data.
 */
export async function writeScreensDocument(opts: {
  exportDir: string;
  sourceRunId: string;
  captures: readonly ScreenCaptureInput[];
}): Promise<ScreensBuild> {
  const root = await realpath(opts.exportDir);
  // Only identity fields are read: custom exporters own their other run fields.
  const run = z
    .object({
      source_run_id: z.string().min(1),
      outcomes: z.array(z.object({ instance: instanceSchema })),
    })
    .parse(JSON.parse(await readFile(join(root, "run.json"), "utf8")));
  if (run.source_run_id !== opts.sourceRunId)
    throw new Error("sourceRunId does not match run.json");
  const instances = new Set(run.outcomes.map((outcome) => instanceKey(outcome.instance)));
  const captures: Omit<ScreenCapture, "id">[] = [];
  const skipped = new Map<SkipReason, string[]>();
  const lastSeq = new Map<string, number>();
  const skip = (reason: SkipReason, path: string) => {
    const paths = skipped.get(reason) ?? [];
    paths.push(path);
    skipped.set(reason, paths);
  };
  for (const input of opts.captures) {
    const parsed = captureInputSchema.safeParse(input);
    if (!parsed.success) {
      skip("invalid-capture", typeof input?.evidence_path === "string" ? input.evidence_path : "");
      continue;
    }
    const capture = parsed.data;
    const path = capture.evidence_path;
    if (!portablePath(path)) {
      skip("unsafe-evidence-path", path);
      continue;
    }
    const key = instanceKey(capture);
    if (!instances.has(key)) {
      skip("unknown-instance", path);
      continue;
    }
    if (capture.seq <= (lastSeq.get(key) ?? -1)) {
      skip("invalid-capture", path);
      continue;
    }
    if (captures.length >= MAX_CAPTURES) {
      skip("capture-cap", path);
      continue;
    }
    let bytes: Buffer | null;
    try {
      const imagePath = await realpath(join(root, ...path.split("/")));
      const contained = relative(root, imagePath);
      if (
        contained === "" ||
        contained === ".." ||
        contained.startsWith(`..${sep}`) ||
        isAbsolute(contained)
      ) {
        skip("unsafe-evidence-path", path);
        continue;
      }
      bytes = await readImage(imagePath);
    } catch {
      skip("not-landed", path);
      continue;
    }
    if (bytes === null) {
      skip("image-too-large", path);
      continue;
    }
    const image = decodePngLuminance(bytes);
    if (image === null) {
      skip("undecodable-image", path);
      continue;
    }
    const viewport = capture.viewport ?? { width: image.width, height: image.height };
    if (!validViewport(viewport)) {
      skip("invalid-capture", path);
      continue;
    }
    captures.push({
      ...capture,
      viewport,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      dhash: dhashLuminance(image),
      struct_hash: capture.struct_hash ?? "",
      alert: capture.alert ?? false,
    });
    lastSeq.set(key, capture.seq);
  }
  const built = finalizeScreensDocument(opts.sourceRunId, captures, skipped);
  const target = join(root, SCREENS_FILENAME);
  if (built.document === null) {
    await rm(target, { force: true });
  } else {
    // Rename replaces a stale file or symlink without following its target, and
    // readers never observe a partly written JSON document.
    const temporary = join(root, `.screens-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, serializeScreensDocument(built.document), {
        encoding: "utf8",
        flag: "wx",
      });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  return built;
}
