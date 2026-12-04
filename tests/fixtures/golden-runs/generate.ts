/**
 * Generates the committed golden run directories by running one scenario per
 * exit class through the real exec pipeline. A rerun with no source change must
 * produce a zero diff (tests/golden-runs/regenerate.test.ts), so three things
 * are not real: the backend is the in-process fake provider, every clock is
 * pinned to one instant per class, and ids, the loopback port and the engine
 * version are normalized afterwards.
 */

import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { bundleProject } from "../../../src/cli/bundle-project.js";
import {
  committedSelectionManifestHash,
  emitCorpus,
  expandCorpus,
  sha256ContentHash,
  verifySelection,
} from "../../../src/compiler/index.js";
import { serializeRunReport } from "../../../src/events/index.js";
import {
  ATTEST_VERSION,
  type ExpandedRunPlan,
  type RunReport,
  type SessionProvider,
  type SessionSpec,
  createAttestApp,
  defineSurface,
  parseRunReport,
  restApiExecutor,
  webExecutor,
} from "../../../src/index.js";
import { createFakeSessionProvider } from "../../../src/runtime/fake-provider.js";
import {
  Orchestrator,
  type RunnerOptions,
  resolveBundleSessionFiles,
  runPlans,
} from "../../../src/runtime/index.js";
import { fulfilmentExecutor } from "./app/executors/fulfilment.js";
import {
  SYNTHETIC_SUBPROC_LOG_PATH,
  syntheticConsoleLog,
  syntheticDomHtml,
  syntheticNetworkJsonl,
  syntheticPng,
  syntheticSubprocLog,
} from "./synthetic-evidence.js";

export const GOLDEN_RUNS_DIR = fileURLToPath(new URL("./runs/", import.meta.url));

const APP_DIR = new URL("./app/", import.meta.url);

// Never reached: the web path is the dry-run stub.
const SUT_BASE_URL = "https://storefront.example";

// The stub binds an ephemeral port; committed bytes are rewritten to this one.
const CANONICAL_STUB_PORT = 8420;

const ORDERS_JSON = `{"orders":[{"id":"ord-1001","sku":"sku-1001","total":"12.00"}]}`;

/** A legal semver pre-release that no real build stamps, so a real version
 *  surviving normalization is unmistakable. */
export const GOLDEN_ENGINE_VERSION = "0.0.0-golden";

export interface GoldenRunClass {
  id: string;
  runId: string;
  feature: string;
  what: string;
  /**
   * Session-relative artifact ids written into the session's storage before
   * the pull. Each must end up in the report's `pulledEvidence`, or the
   * generator fails the class.
   */
  decorations: readonly string[];
  perInvocationTimeoutMs?: number;
}

// Each class is pinned one hour after the previous one.
const EPOCH_MS = Date.UTC(2026, 7, 26, 9, 0, 0);

export const GOLDEN_RUN_CLASSES: readonly GoldenRunClass[] = [
  {
    id: "success",
    runId: "run_success",
    feature: "features/success.feature",
    what: "every step passes — the PASSED headline, no failure callout anywhere",
    decorations: ["web/001-goto.png", "web/002-extract.png"],
  },
  {
    id: "assertion-failure",
    runId: "run_assertion_failure",
    feature: "features/assertion-failure.feature",
    what: "an authored assertion fails over a COMPLETED envelope — the ✗ check carries the actual",
    decorations: ["web/001-goto.png", "web/002-extract.png"],
  },
  {
    id: "timeout",
    runId: "run_timeout",
    feature: "features/timeout.feature",
    what: "the verb outlives its budget — a `timeout` envelope failing the implicit completion gate",
    decorations: [],
    // Far below the driver's sleep and armed before the verb starts, so the
    // timeout is structural rather than a race.
    perInvocationTimeoutMs: 20,
  },
  {
    id: "executor-error",
    runId: "run_executor_error",
    feature: "features/executor-error.feature",
    what: "the dispatched executor throws — machinery failure, not a business verdict, with the failing subprocess transcript beside it",
    // No EvidenceRef names a subprocess transcript; it reaches the report only
    // through the pull.
    decorations: [SYNTHETIC_SUBPROC_LOG_PATH],
  },
  {
    id: "rest-ladder",
    runId: "run_rest_ladder",
    feature: "features/rest-ladder.feature",
    what: "a real two-hop HTTP round trip — the request/response ladder as recorded evidence",
    decorations: [],
  },
  {
    id: "browser-diagnostics",
    runId: "run_browser_diagnostics",
    feature: "features/browser-diagnostics.feature",
    what: "a failed web action — screenshot, DOM and console captures, plus the session's ambient network log",
    decorations: [
      "web/001-goto.png",
      "web/002-act.png",
      "web/002-act.html",
      "web/002-act.log",
      // No EvidenceRef names the ambient capture; it reaches the report only
      // through the pull.
      "web/network.jsonl",
    ],
  },
];

export interface GeneratedGoldenRun {
  class: GoldenRunClass;
  runDir: string;
  report: RunReport;
}

export async function generateGoldenRuns(outDir: string): Promise<GeneratedGoldenRun[]> {
  const stage = mkdtempSync(join(tmpdir(), "attest-golden-runs-"));
  const stub = await startOrdersStub();
  try {
    const appDir = join(stage, "app");
    cpSync(fileURLToPath(APP_DIR), appDir, { recursive: true });
    const appDirUrl = pathToFileURL(`${appDir}${sep}`);

    const { plans, files, corpus } = await compileAndBundle(
      appDirUrl,
      join(stage, "bundle"),
      stub.port,
    );

    mkdirSync(outDir, { recursive: true });
    const generated: GeneratedGoldenRun[] = [];
    for (const [index, cls] of GOLDEN_RUN_CLASSES.entries()) {
      generated.push(
        await generateOne({
          cls,
          plans,
          files,
          corpus,
          stage,
          outDir,
          stubPort: stub.port,
          epochMs: EPOCH_MS + index * 3_600_000,
        }),
      );
    }
    return generated;
  } finally {
    await stub.close();
    rmSync(stage, { recursive: true, force: true });
  }
}

async function compileAndBundle(
  appDirUrl: URL,
  bundleDir: string,
  stubPort: number,
): Promise<{
  plans: ExpandedRunPlan[];
  files: ReturnType<typeof resolveBundleSessionFiles>;
  corpus: NonNullable<RunnerOptions["corpus"]>;
}> {
  const app = createAttestApp({
    project: {
      name: "attest-golden-runs",
      acceptanceRoot: new URL("acceptance/", appDirUrl),
      features: "features/**/*.feature",
      businessActions: "business-actions/**/*.md",
      verifications: "verifications/**/*.md",
      compiledRoot: "compiled",
    },
    compiler: {
      excludedTags: ["@wip"],
      phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
      ambiguity: "fail",
      requireFreshBeforeExpand: true,
      runSpecVersion: 2,
    },
    personas: "personas.md",
    evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
    // The fake backend enforces no network posture, so a non-empty list is
    // refused before the run starts (ADR-004 D6).
    session: { allowHosts: [] },
  });

  const web = app.registerSurface(defineSurface({ id: "web", title: "Storefront" }));
  const ops = app.registerSurface(defineSurface({ id: "ops", title: "Back office" }));
  const restApi = app.registerSurface(defineSurface({ id: "rest-api", title: "Orders API" }));
  app.registerDrivers({ surface: web, root: new URL("acceptance/drivers/web/", appDirUrl) });
  app.registerDrivers({ surface: ops, root: new URL("acceptance/drivers/ops/", appDirUrl) });
  app.registerDrivers({
    surface: restApi,
    root: new URL("acceptance/drivers/rest-api/", appDirUrl),
  });

  app.registerExecutor(webExecutor, {
    // DOM capture is off by default (ADR-005 decision 7); the
    // browser-diagnostics class needs the DOM row.
    evidence: { dom: true },
  });
  app.registerExecutor(restApiExecutor, {
    // A literal base, not `{ fromEnv }`: a session's env values are redacted
    // from captured evidence, so an env-sourced base would reach the committed
    // ladder as `<redacted-secret>`.
    baseUrl: `http://127.0.0.1:${stubPort}`,
  });
  app.registerExecutor(fulfilmentExecutor);

  const registry = await app.finalize();

  const emitted = emitCorpus(registry.config, registry.drivers);
  if (emitted.artifacts.length === 0) {
    throw new Error("golden-run generator: the fixture corpus compiled to no plans");
  }
  const fresh = verifySelection(registry.config, registry.drivers);
  if (!fresh.fresh) {
    throw new Error(
      `golden-run generator: compiled artifacts are stale right after emit — ${fresh.stale
        .map((s) => `[${s.class}] ${s.detail}`)
        .join("; ")}`,
    );
  }

  bundleProject({
    registry,
    appDir: appDirUrl,
    bundleDir,
    envAllowlist: registry.config.session.secretNames,
    networkAllowlist: registry.config.session.allowHosts,
  });

  // Checked against the emitted bytes so a stale manifest in the staged tree
  // is never what the goldens name.
  const manifestHash = committedSelectionManifestHash(registry.config);
  if (manifestHash !== sha256ContentHash(emitted.manifestBytes)) {
    throw new Error(
      `golden-run generator: the committed selection manifest (${manifestHash}) is not the one emitCorpus just wrote (${sha256ContentHash(emitted.manifestBytes)})`,
    );
  }

  return {
    plans: expandCorpus(registry.config, registry.drivers),
    files: resolveBundleSessionFiles(bundleDir),
    corpus: { root: "acceptance", manifestHash },
  };
}

interface GenerateOneOptions {
  cls: GoldenRunClass;
  plans: readonly ExpandedRunPlan[];
  files: ReturnType<typeof resolveBundleSessionFiles>;
  corpus: NonNullable<RunnerOptions["corpus"]>;
  stage: string;
  outDir: string;
  stubPort: number;
  epochMs: number;
}

async function generateOne(opts: GenerateOneOptions): Promise<GeneratedGoldenRun> {
  const { cls } = opts;
  const plans = opts.plans.filter((p) => p.feature === cls.feature);
  if (plans.length === 0) {
    throw new Error(`golden-run generator: no compiled plans for ${cls.feature}`);
  }

  // One fixed instant for the whole run, so every timestamp is constant and
  // every measured duration is 0. Not a stepping counter: the orchestrator's
  // watchdog reads the clock from a recurring timer, so a counter's value would
  // depend on how long the run took.
  const clock = { now: () => opts.epochMs };
  const capturedAt = new Date(opts.epochMs).toISOString();
  const artifactsRoot = join(opts.stage, "sessions", cls.id);
  const runsRoot = join(opts.stage, "runs", cls.id);

  const provider = decorateSessionStorage(
    createFakeSessionProvider({
      artifactsRoot,
      clock,
      ...(cls.perInvocationTimeoutMs !== undefined
        ? { perInvocationTimeoutMs: cls.perInvocationTimeoutMs }
        : {}),
    }),
    artifactsRoot,
    cls.decorations,
    capturedAt,
  );

  const orchestrator = new Orchestrator({ provider, clock });
  let report: RunReport;
  try {
    ({ report } = await runPlans(plans, {
      orchestrator,
      baseUrl: SUT_BASE_URL,
      runsRoot,
      files: opts.files,
      allowHosts: [],
      corpus: opts.corpus,
      clock,
    }));
  } finally {
    // The orchestrator arms a recurring watchdog timer at construction.
    orchestrator.dispose();
  }

  const runDir = join(opts.outDir, cls.runId);
  normalizeRunDirectory({
    from: join(runsRoot, report.runId),
    to: runDir,
    cls,
    stubPort: opts.stubPort,
    stage: opts.stage,
    epochMs: opts.epochMs,
  });

  const normalized = parseRunReport(
    JSON.parse(readFileSync(join(runDir, "run-report.json"), "utf8")),
  );
  assertDecorationsLanded(cls, normalized);
  return { class: cls, runDir, report: normalized };
}

// `capturedAt` is the class's own pinned instant: a shared constant would stamp
// later classes with a time before their run started.
function syntheticBytesFor(artifactId: string, capturedAt: string): Buffer {
  // Checked before the extension table: subprocess transcripts and browser
  // console captures are both `.log` and differ only by directory.
  if (artifactId.startsWith("subproc/")) {
    // The transcript's filename carries its mint instant; it has to match this
    // class's clock.
    const stamp = capturedAt.replace(/[:.]/g, "-");
    if (!artifactId.includes(stamp)) {
      throw new Error(
        `golden-run generator: subprocess transcript "${artifactId}" is named for an instant this class is not pinned to (${capturedAt}) — update SYNTHETIC_SUBPROC_LOG_PATH to carry ${stamp}`,
      );
    }
    return Buffer.from(syntheticSubprocLog(), "utf8");
  }
  if (artifactId.endsWith(".png")) return syntheticPng();
  if (artifactId.endsWith(".html")) return Buffer.from(syntheticDomHtml(), "utf8");
  if (artifactId.endsWith(".jsonl")) return Buffer.from(syntheticNetworkJsonl(capturedAt), "utf8");
  if (artifactId.endsWith(".log")) return Buffer.from(syntheticConsoleLog(capturedAt), "utf8");
  throw new Error(`golden-run generator: no synthetic capture defined for "${artifactId}"`);
}

// Decorates at provision, not after the run: the runner pulls evidence from
// what the session lists, before teardown.
function decorateSessionStorage(
  base: SessionProvider,
  artifactsRoot: string,
  decorations: readonly string[],
  capturedAt: string,
): SessionProvider {
  if (decorations.length === 0) return base;
  return {
    ...base,
    async provision(spec: SessionSpec) {
      const session = await base.provision(spec);
      // The fake provider's storage layout: <artifactsRoot>/<runId>/<sessionId>/.
      const sessionDir = join(artifactsRoot, spec.runId ?? "adhoc", spec.sessionId);
      for (const artifactId of decorations) {
        const target = join(sessionDir, ...artifactId.split("/"));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, syntheticBytesFor(artifactId, capturedAt));
      }
      return session;
    },
  };
}

// The web executor numbers its captures per session, so an edited scenario can
// shift a ref and leave a decoration at a path nothing pulls. The run would
// still succeed, with empty browser panels.
function assertDecorationsLanded(cls: GoldenRunClass, report: RunReport): void {
  const landed = new Set(
    report.scenarios.flatMap((s) => s.report.pulledEvidence.map((p) => p.path)),
  );
  const missing = cls.decorations.filter((d) => !landed.has(d));
  if (missing.length > 0) {
    const remedy =
      "The web executor numbers captures per session, so a changed scenario shifts every ref after it — update the class's `decorations` to the paths the run actually records.";
    throw new Error(
      `golden-run generator: class "${cls.id}" declared decorations that never landed: ${missing.join(", ")}. ${remedy}`,
    );
  }
}

interface NormalizeOptions {
  from: string;
  to: string;
  cls: GoldenRunClass;
  stubPort: number;
  stage: string;
  epochMs: number;
}

/**
 * Copies a run directory to its committed location with volatile values
 * replaced by fixed tokens, then fails if any survived.
 *
 * `durationMs` is zeroed because the rest-api executor measures round trips with
 * `Date.now()` rather than the injected clock. `engine.version` is rewritten as
 * a field, never as text, so the numeric contract `version` stamps stay as
 * written.
 */
function normalizeRunDirectory(opts: NormalizeOptions): void {
  const { from, to } = opts;
  const rawReport = JSON.parse(readFileSync(join(from, "run-report.json"), "utf8")) as RunReport;
  const slug = opts.cls.id.replace(/-/g, "_");

  const replacements: Array<[string, string]> = [[rawReport.runId, opts.cls.runId]];
  const sessionIds = [
    ...new Set(rawReport.scenarios.flatMap((s) => s.report.sessions.map((x) => x.sessionId))),
  ];
  sessionIds.forEach((sessionId, i) => {
    replacements.push([sessionId, `sid_${slug}_${i + 1}`]);
  });
  if (opts.stubPort !== CANONICAL_STUB_PORT) {
    replacements.push([`127.0.0.1:${opts.stubPort}`, `127.0.0.1:${CANONICAL_STUB_PORT}`]);
  }

  rmSync(to, { recursive: true, force: true });
  for (const file of walkFiles(from)) {
    const rel = relative(from, file);
    const target = join(to, rel);
    mkdirSync(dirname(target), { recursive: true });
    if (rel === "run-report.json") {
      const report = pinEngineVersion(zeroDurations(JSON.parse(readFileSync(file, "utf8"))));
      writeFileSync(target, applyAll(serializeRunReport(report as RunReport), replacements));
      continue;
    }
    if (rel === "events.jsonl") {
      const lines = readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.length > 0);
      writeFileSync(
        target,
        applyAll(
          `${lines
            .map((line) => JSON.stringify(pinEngineVersion(zeroDurations(JSON.parse(line)))))
            .join("\n")}\n`,
          replacements,
        ),
      );
      continue;
    }
    if (rel.endsWith(".json")) {
      writeFileSync(target, applyAll(readFileSync(file, "utf8"), replacements));
      continue;
    }
    // Evidence bytes are copied verbatim: rewriting a PNG as text corrupts it.
    cpSync(file, target);
  }

  assertNoVolatileBytes(to, opts);
}

function applyAll(text: string, replacements: ReadonlyArray<[string, string]>): string {
  let out = text;
  for (const [from, to] of replacements) out = out.split(from).join(to);
  return out;
}

// Only a string `version` directly under an `engine` key is rewritten.
function pinEngineVersion(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(pinEngineVersion);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === "engine" && child !== null && typeof child === "object") {
        const engine = child as Record<string, unknown>;
        out[key] =
          typeof engine.version === "string"
            ? { ...engine, version: GOLDEN_ENGINE_VERSION }
            : engine;
        continue;
      }
      out[key] = pinEngineVersion(child);
    }
    return out;
  }
  return value;
}

function zeroDurations(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(zeroDurations);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = key === "durationMs" && typeof child === "number" ? 0 : zeroDurations(child);
    }
    return out;
  }
  return value;
}

function assertNoVolatileBytes(dir: string, opts: NormalizeOptions): void {
  const patterns: Array<[string, RegExp]> = [
    ["a minted run id", /run_[0-9a-z]+-[0-9a-f]{16}/],
    ["a minted session id", /sid_[0-9a-z]+-[0-9a-f]{16}/],
    ["the generator's temp tree", new RegExp(escapeRegExp(opts.stage))],
    ["an ephemeral loopback port", /127\.0\.0\.1:(?!8420\b)\d+/],
    // Quoted semver only, so the numeric contract `version` stamps cannot match.
    ["the engine's real version", new RegExp(`"version":\\s*"${escapeRegExp(ATTEST_VERSION)}"`)],
    // Reaches the tree through the REST ladder's recorded response headers.
    ["an HTTP date header", /\d{2}:\d{2}:\d{2} GMT/],
  ];
  // Every ISO instant must be the one this class is pinned to: a clock that
  // escaped injection writes a real timestamp no replacement above catches.
  const allowedInstants = new Set([new Date(opts.epochMs).toISOString()]);
  for (const file of walkFiles(dir)) {
    if (file.endsWith(".png")) continue;
    const text = readFileSync(file, "utf8");
    for (const [label, pattern] of patterns) {
      const hit = pattern.exec(text);
      if (hit !== null) {
        throw new Error(
          `golden-run generator: ${label} survived normalization in ${relative(dir, file)}: ${hit[0]}`,
        );
      }
    }
    for (const instant of text.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g) ?? []) {
      if (!allowedInstants.has(instant)) {
        throw new Error(
          `golden-run generator: unpinned timestamp ${instant} in ${relative(dir, file)} — a clock escaped injection (this run is pinned to ${[...allowedInstants].join(", ")})`,
        );
      }
    }
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  )) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

async function startOrdersStub(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    // Node stamps a `Date` header by default, and the recorded ladder carries
    // response headers verbatim.
    res.sendDate = false;
    if (req.url === "/orders") {
      res.writeHead(302, { location: "/orders/", "content-length": "0" });
      res.end();
      return;
    }
    if (req.url === "/orders/") {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(ORDERS_JSON)),
      });
      res.end(ORDERS_JSON);
      return;
    }
    res.writeHead(404, { "content-length": "0" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
