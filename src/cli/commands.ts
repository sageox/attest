// A command's return value is the process exit code (see EXIT).

import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { constants, setPriority } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SuiteConfig } from "../app/index.js";
import {
  hasRunsToPack,
  openRunDirectory,
  packOldRuns,
  packRun,
  unpackRun,
} from "../archive/index.js";
import {
  DEVICE_PROFILE_NAMES,
  type DevicePlan,
  corpusInstanceId,
  devicePlanFromWebConfig,
  journeyDevicePlanFromWebConfig,
} from "../compiler/index.js";
import {
  type CorpusArtifact,
  type CorpusRead,
  type CorpusTree,
  ExpandError,
  artifactsByFeature,
  assembleCorpusSnapshot,
  collectCorpusTree,
  emitCorpus,
  expandWarmup,
  filterScenariosByTags,
  findUnresolvedWarmupAddresses,
  normalizeTag,
  readCorpus,
  resolveFeatureScopes,
  verifySelection,
} from "../compiler/index.js";
import { type RunEvent, parseRunReport } from "../contracts/index.js";
import type { DashboardServer, StaticReportPage } from "../dashboard/index.js";
import {
  RunRecordError,
  SCENARIO_PAGES_DIR_NAME,
  ScenarioPageRenderError,
  createRunEventChannel,
  renderStaticReport,
  resolveSpaAssets,
  startDashboardServer,
  writeStaticReport,
} from "../dashboard/index.js";
import {
  BASELINE_FILENAME,
  BaselineError,
  type BaselineFile,
  baselinePathIn,
  judgeDevices,
  notJudgedReason,
  readBaseline,
  shrinkBaseline,
  writeBaseline,
} from "../devices/index.js";
import {
  RUN_EVENTS_FILENAME,
  RUN_REPORT_FILENAME,
  readRunJournal,
  runReportPath,
  writeCorpusSnapshotFile,
} from "../events/index.js";
import {
  actPlansPathIn,
  collectActPlans,
  mergeActPlans,
  readActPlans,
  webPlainHttpRefusal,
  webRealModeRefusal,
  writeActPlans,
} from "../executors/index.js";
import type { FixtureSnapshot } from "../index.js";
import type {
  ExpandedRunPlan,
  FinalizedRegistry,
  RunReport,
  SessionFile,
  SessionProvider,
  WarmupPlan,
} from "../index.js";
import {
  type RunLabels,
  capturePublicationCorpusKey,
  captureRunAdmission,
  exportFrozenRun,
  writeRunAdmissionFile,
} from "../publication/index.js";
import { snapshotProjectFixtures } from "../runtime/index.js";
import type { RunnerOptions } from "../runtime/index.js";
import {
  type ExecutorPackage,
  GANG_BOOTSTRAP_FAILED_CODE,
  Orchestrator,
  SessionPool,
  allowAllHostsEnforcementGapMessage,
  backendCapabilitiesOf,
  collectExecutorPackages,
  executorPackagesGapMessage,
  networkEnforcementGapMessage,
  realBrowserGapMessage,
  resolveBundleSessionFiles,
  runPlans,
} from "../runtime/index.js";
import { SHURU_PLATFORM_LIMIT } from "./backend-wording.js";
import { bundleProject, relativeAcceptanceRoot } from "./bundle-project.js";
import {
  buildExecSummary,
  createProgressObserver,
  deviceLines,
  summaryLines,
} from "./exec-summary.js";
import { type LoadedApp, loadApp, resolveAppPath } from "./load-app.js";
import {
  DEFAULT_RERUN_OUTCOMES,
  type RerunOutcome,
  type RerunSource,
  type RerunTarget,
  checkRerunTargets,
  outcomeWords,
  readRerunSource,
} from "./rerun.js";
import { instanceKey, projectInstances, scenarioInstances } from "./selection.js";
import { registryDrawsScreens, sessionBrowserRequest } from "./session-browser.js";
import { type SignalScope, createSignalScope } from "./signal-scope.js";
import { type RunningSystemUnderTest, startSystemUnderTest } from "./system-under-test.js";
import { terminalSafeJson } from "./terminal-text.js";

/** Beside the run directories, overwritten by each exec that starts a system. */
export const SYSTEM_UNDER_TEST_LOG_FILENAME = "system-under-test.log";

/**
 * Runs that stay plain files when `evidence.plainRuns` is not set. Recent runs are
 * the ones people browse and compare by hand, so this favors them over disk: on
 * four real projects, 5 held about twice the disk of 2.
 */
const DEFAULT_PLAIN_RUNS = 5;

/**
 * Stable, documented process exit codes, so a script can tell a scenario
 * failure from a stale-artifact refusal from an infrastructure fault.
 */
export const EXIT = {
  /** Success: compile/verify OK, or every scenario passed. */
  OK: 0,
  /** Usage error: unknown command or bad option (cli.ts owns this one). */
  USAGE: 1,
  /** Infrastructure fault: app load, compile, provider/daemon, or I/O failure. */
  INFRA: 2,
  /** Freshness refusal: compiled artifacts are stale (verify, or the exec gate). */
  STALE: 3,
  /** Scenario failure: exec ran but the run verdict was not `passed`. */
  RUN_FAILED: 4,
} as const;

export interface CommandOptions {
  cwd: string;
  /** Let CI reject partial coverage before a fresh manifest blesses an incomplete selection. */
  strict?: boolean;
  app?: string;
  baseUrl?: string;
  runsRoot?: string;
  /** `attest report <run>`: a run directory, or a run id under the runs root.
   *  Absent means the newest run on disk. */
  run?: string;
  /** `attest pack --old`: every finished run but the newest `keep`. */
  old?: boolean;
  keep?: number;
  /** `attest exec --report`: build the static HTML report when the run ends and open it. */
  report?: boolean;
  /**
   * `attest report --no-html`: `false` prints the run summary and writes no
   * page, for a run directory the caller cannot write into.
   */
  html?: boolean;
  vars: Record<string, string>;
  /**
   * exec: positional scopes (`*.feature` paths, globs, directories) that narrow
   * the run. Absent or empty means the whole compiled corpus. A scope that names
   * nothing is refused (exit 2).
   */
  scopes?: string[];
  /**
   * exec `--tag` (repeatable, OR; leading `@` optional). A run-wide zero match
   * is refused (exit 2): a mistyped tag must not report a green run over an
   * empty set.
   */
  tags?: string[];
  /**
   * exec `--scenario` (repeatable, OR; exact name). ANDs with `tags`. Every name
   * must match a runnable scenario in scope or the run is refused (exit 2).
   */
  scenarios?: string[];
  /** Force the deterministic simulator instead of the real browser, which is
   *  the default for web scenarios (ADR-002 amendment). */
  dryRun: boolean;
  /**
   * exec: host the live dashboard. Omitted means decide from
   * {@link interactive}; see {@link shouldServeDashboard}.
   */
  serve?: boolean;
  /** exec: open the dashboard in a browser. Implies serving. */
  open?: boolean;
  /**
   * exec: bind the dashboard to this port instead of an ephemeral one, so the
   * URL is stable across runs. Implies serving. A port already in use is a
   * warning, never a failed run.
   */
  servePort?: number;
  /** exec: how many persona sessions may run at once. Unset keeps the pool's default. */
  sessions?: number;
  /**
   * exec `--rerun <run>`: a run id under the runs root, or a run directory.
   * Narrows the run to that run's scenarios whose outcome is in
   * {@link rerunOutcomes}; ANDs with every other selector.
   */
  rerun?: string;
  /** exec `--outcome`: which of the rerun run's outcomes to select. Default failed and unknown. */
  rerunOutcomes?: RerunOutcome[];
  /** exec `--suite <name>`: a named selection from the config's `suites`, ANDed with the CLI selectors. */
  suite?: string;
  /** exec `--export <dir>`: export the run there once it ends, whatever its verdict. */
  exportDir?: string;
  /** export `--out <dir>`: where the export is written. Must be empty or absent. */
  out?: string;
  /** pack `--remove`: delete the run directory once the pack matches it. */
  remove?: boolean;
  /** exec, export `--run-title`, `--run-tag`, `--run-device`, `--run-device-name`. */
  runLabels?: RunLabels;
  /** export `--allow-incomplete`: export a run that never wrote its report. */
  allowIncomplete?: boolean;
  /**
   * exec `--json`: print exactly one JSON document (`execSummarySchema`)
   * on stdout when the run ends, with every human line on stderr.
   */
  json?: boolean;
  /** exec `--quiet`: no per-scenario progress lines. */
  quiet?: boolean;
  /** Whether stdout is a terminal. Injected so the serving decision is testable. */
  interactive?: boolean;
  /** How `--open` reaches a browser; the CLI supplies the platform opener. */
  openUrl?: (url: string) => void;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/**
 * `--open` and `--serve-port` imply serving, and an explicit `--serve` /
 * `--no-serve` decides outright. Otherwise serve only when a human is
 * watching: a piped run is CI or a script, where a listener nobody opens is a
 * port bound on a shared build machine for the length of the suite.
 */
export function shouldServeDashboard(opts: {
  serve?: boolean;
  open?: boolean;
  servePort?: number;
  interactive?: boolean;
}): boolean {
  if (opts.open === true || opts.servePort !== undefined) return true;
  if (opts.serve !== undefined) return opts.serve;
  return opts.interactive === true;
}

export async function compileCommand(opts: CommandOptions): Promise<number> {
  let loaded: LoadedApp;
  try {
    loaded = await loadApp(resolveAppPath(opts.cwd, opts.app));
  } catch (err) {
    opts.stderr(`attest compile: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
  try {
    const result = emitCorpus(loaded.registry.config, loaded.registry.drivers, {
      strict: opts.strict,
      onWarn: (message) => opts.stderr(`${message}\n`),
      ...deviceOptionsOf(loaded.registry),
    });
    for (const artifact of result.artifacts) opts.stdout(`compiled ${artifact.path}\n`);
    opts.stdout(`manifest ${result.manifestPath}\n`);
    const selected = result.artifacts.reduce(
      (sum, { artifact }) => sum + artifact.scenarios.length,
      0,
    );
    const excluded = result.artifacts.flatMap(({ artifact }) => artifact.excluded);
    const unmatched = excluded.filter((scenario) => scenario.reason === "unmatched-step").length;
    opts.stdout(
      `scenarios: ${selected} selected, ${excluded.length} excluded (${excluded.length - unmatched} by tag, ${unmatched} unmatched)\n`,
    );
    return EXIT.OK;
  } catch (err) {
    // A compile fault is an authoring error, not stale artifacts.
    opts.stderr(`attest compile: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
}

export async function verifyCommand(opts: CommandOptions): Promise<number> {
  let loaded: LoadedApp;
  try {
    loaded = await loadApp(resolveAppPath(opts.cwd, opts.app));
  } catch (err) {
    opts.stderr(`attest verify: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
  const outcome = verifySelection(loaded.registry.config, loaded.registry.drivers);
  if (outcome.fresh) {
    opts.stdout("fresh: compiled artifacts match the current corpus\n");
    return EXIT.OK;
  }
  opts.stderr("stale: compiled artifacts are out of date\n");
  for (const stale of outcome.stale) opts.stderr(`  [${stale.class}] ${stale.detail}\n`);
  return EXIT.STALE;
}

/**
 * Scenario instances among expanded plans. A plan is one step of an instance,
 * so `plans.length` would overcount.
 */
function selectedInstances(plans: readonly ExpandedRunPlan[]): number {
  return new Set(plans.map((p) => p.scenarioInstanceId)).size;
}

export async function execCommand(cliOpts: CommandOptions): Promise<number> {
  // Under --json, stdout carries exactly one JSON document, so every human
  // line moves to stderr, including those the helpers below print.
  const jsonOut = cliOpts.json === true ? cliOpts.stdout : undefined;
  const opts: CommandOptions =
    jsonOut !== undefined ? { ...cliOpts, stdout: cliOpts.stderr } : cliOpts;
  let loaded: LoadedApp;
  try {
    loaded = await loadApp(resolveAppPath(opts.cwd, opts.app));
  } catch (err) {
    opts.stderr(`attest exec: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
  const { registry, appDir } = loaded;
  const config = registry.config;
  const runsRoot = resolveRunsRoot(opts, config, appDir);

  // Attest ships no default backend (ADR-004). Checked ahead of the freshness
  // gate and the bundle because "configure a backend" is upstream of every
  // other remedy.
  const provider = resolveConfiguredProvider(registry.sessionProvider, "exec", opts.stderr);
  if (provider === undefined) return EXIT.INFRA;

  // Refuse a stale plan before standing up any session. The distinct STALE code
  // lets a wrapper retry `attest compile`.
  if (config.compiler.requireFreshBeforeExpand) {
    const outcome = verifySelection(config, registry.drivers);
    if (!outcome.fresh) {
      opts.stderr("attest exec: refusing to run — compiled artifacts are stale\n");
      for (const stale of outcome.stale) opts.stderr(`  [${stale.class}] ${stale.detail}\n`);
      opts.stderr("  remedy: run `attest compile` to refresh the artifacts, then re-run\n");
      return EXIT.STALE;
    }
  }

  // Resolved before the corpus is read: a suite, a scope or a rerun run that
  // names nothing is a bad argument whatever the corpus's state.
  let suite: SuiteConfig | undefined;
  if (opts.suite !== undefined) {
    const suites = config.suites ?? {};
    suite = Object.hasOwn(suites, opts.suite) ? suites[opts.suite] : undefined;
    if (suite === undefined) {
      const defined = Object.keys(suites).sort();
      opts.stderr(
        `attest exec: no suite "${opts.suite}" — nothing to run.\n` +
          `  suites defined: ${defined.length > 0 ? defined.join(", ") : "(none; declare them under `suites` in the createAttestApp config)"}\n`,
      );
      return EXIT.INFRA;
    }
  }

  let features: string[] | undefined;
  if (opts.scopes !== undefined && opts.scopes.length > 0) {
    try {
      features = resolveFeatureScopes(config, opts.scopes, opts.cwd);
    } catch (err) {
      opts.stderr(`attest exec: ${(err as Error).message}\n`);
      return EXIT.INFRA;
    }
  }
  // The suite's own scope, kept apart from the positional one: its scenario
  // names are checked against it alone.
  let suiteScope: string[] | undefined;
  if (suite?.scope !== undefined) {
    // Against the acceptance root, not the cwd: a suite must select the same
    // features wherever exec is run from.
    let suiteFeatures: string[];
    try {
      suiteFeatures = resolveFeatureScopes(
        config,
        suite.scope,
        fileURLToPath(config.project.acceptanceRoot),
      );
    } catch (err) {
      opts.stderr(`attest exec: suite "${opts.suite}": ${(err as Error).message}\n`);
      return EXIT.INFRA;
    }
    suiteScope = suiteFeatures;
    // ANDed with the positional scope. An empty list would read as "the whole
    // corpus" downstream, so an empty intersection is refused here.
    features =
      features === undefined ? suiteFeatures : features.filter((f) => suiteFeatures.includes(f));
    if (features.length === 0) {
      opts.stderr(
        `attest exec: the scope of suite "${opts.suite}" and the positional scope share no feature — nothing to run.\n`,
      );
      return EXIT.INFRA;
    }
  }

  let rerun: RerunSource | undefined;
  const rerunOutcomes = opts.rerunOutcomes ?? [...DEFAULT_RERUN_OUTCOMES];
  if (opts.rerun !== undefined) {
    const runDir = await runOperandDirectory(opts.rerun, opts.cwd, runsRoot);
    if (runDir === undefined) {
      opts.stderr(
        `attest exec: --rerun: no run "${opts.rerun}" — neither ${resolve(opts.cwd, opts.rerun)} nor ${join(runsRoot, opts.rerun)} is a run directory\n`,
      );
      return EXIT.INFRA;
    }
    try {
      rerun = readRerunSource(runDir, rerunOutcomes);
    } catch (err) {
      opts.stderr(`attest exec: --rerun: ${(err as Error).message}\n`);
      return EXIT.INFRA;
    }
    // Nothing failed last time is a success, not a refusal: no run is created.
    if (rerun.targets.length === 0) {
      opts.stdout(
        `nothing to rerun: ${rerun.runId} had no ${outcomeWords(rerunOutcomes)} scenarios\n`,
      );
      return EXIT.OK;
    }
  }

  // The corpus is read once, the zero-match guards judge the parsed artifacts,
  // and only then are plans projected. The whole corpus is read (out-of-scope
  // artifacts best-effort) because the corpus snapshot describes every feature;
  // the guards and the dispatch use the in-scope half only.
  let fixtures: FixtureSnapshot[];
  let read: CorpusRead;
  let corpus: CorpusArtifact[];
  try {
    // Snapshot before the gate; the bundle must consume these bytes, never reopen sources.
    fixtures = snapshotProjectFixtures(config.session.fixtures);
    read = readCorpus(config, registry.drivers, {
      fixtures,
      ...(features !== undefined ? { features } : {}),
      includeOutOfScope: true,
    });
    corpus = read.inScope;
  } catch (err) {
    if (err instanceof ExpandError && err.stale) {
      opts.stderr(`attest exec: ${err.message}\n`);
      opts.stderr("  remedy: run `attest compile` to refresh the artifacts, then re-run\n");
      return EXIT.STALE;
    }
    opts.stderr(`attest exec: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }

  const tags = (opts.tags ?? []).map(normalizeTag);
  const scenarios = opts.scenarios ?? [];
  const quote = (s: string): string => `"${s}"`;
  let plans: ExpandedRunPlan[];
  try {
    // Every selector narrows scenario instances (a plain scenario, or one
    // Examples row), and only the final selection is projected into plans.
    // Projection is where a value the RunPlan contract cannot carry fails, so
    // a scenario no selector kept can never block the run.
    //
    // Zero-match guards count instances, not matched scenarios: a matched
    // Scenario Outline with no Examples rows selects nothing. A selector that
    // did match prints what it admitted, so the transcript shows what each one
    // dispatched.
    if (tags.length > 0) {
      const matched = scenarioInstances(corpus, { tags }).length;
      if (matched === 0) {
        const available = [
          ...new Set(corpus.flatMap(({ artifact }) => artifact.scenarios.flatMap((s) => s.tags))),
        ].sort();
        // A tag the config excludes is not a typo, and "tags in scope" cannot name
        // it: say where the switch is.
        const parked = tags.filter((tag) =>
          config.compiler.excludedTags.map(normalizeTag).includes(tag),
        );
        const parkedLine =
          parked.length > 0
            ? `  ${parked.join(", ")} is excluded at compile time by compiler.excludedTags in the app file; remove it there, then run \`attest compile\` again\n`
            : "";
        opts.stderr(
          `attest exec: --tag ${tags.join(", ")} matched no runnable scenario in scope — nothing to run.\n` +
            `  tags in scope: ${available.length > 0 ? available.join(", ") : "(none)"}\n${parkedLine}`,
        );
        return EXIT.INFRA;
      }
      // One line for the whole list: tags OR together, so a per-tag count
      // would double-count a scenario carrying two of them.
      opts.stdout(`selected --tag ${tags.join(", ")}: ${matched} scenario(s)\n`);
    }
    if (scenarios.length > 0) {
      // Per name, not one run-wide total: four requested names that matched
      // three would otherwise read as a clean round. Counted under the tag
      // filter a name ANDs with, so the count printed is the count dispatched.
      const admitted = scenarios.map((name) => ({
        name,
        count: scenarioInstances(corpus, { tags, scenarios: [name] }).length,
      }));
      const missing = admitted.filter(({ count }) => count === 0).map(({ name }) => name);
      if (missing.length > 0) {
        // Listed under the tag filter when one is set. Listing every runnable
        // name would print a tag-excluded name back as "in scope".
        const available = [
          ...new Set(
            corpus.flatMap(({ artifact }) =>
              filterScenariosByTags(artifact.scenarios, tags).map((s) => s.name),
            ),
          ),
        ].sort();
        const under = tags.length > 0 ? ` under --tag ${tags.join(", ")}` : "";
        opts.stderr(
          `attest exec: --scenario matched no runnable scenario for ${missing.map(quote).join(", ")} — nothing to run.\n` +
            `  scenarios in scope${under}: ${available.length > 0 ? available.map(quote).join(", ") : "(none)"}\n`,
        );
        return EXIT.INFRA;
      }
      // One line per name, in the order asked.
      for (const { name, count } of admitted) {
        opts.stdout(`selected --scenario "${name}": ${count} scenario(s)\n`);
      }
    }
    let selected = scenarioInstances(corpus, { tags, scenarios });

    if (suite !== undefined) {
      if (suite.scenarios !== undefined) {
        // Judged in the suite's own scope and tags, never under the CLI
        // selectors: a renamed scenario would otherwise drop out of every run
        // of the suite without a word, while the rest of it stays green.
        const ownScope = suiteScope;
        const own =
          ownScope === undefined
            ? read.all
            : read.all.filter(({ artifact }) => ownScope.includes(artifact.feature));
        const ownTags = (suite.tags ?? []).map(normalizeTag);
        const missing = suite.scenarios.filter(
          (name) => scenarioInstances(own, { tags: ownTags, scenarios: [name] }).length === 0,
        );
        if (missing.length > 0) {
          const available = [
            ...new Set(scenarioInstances(own, { tags: ownTags }).map((i) => i.scenario.name)),
          ].sort();
          opts.stderr(
            `attest exec: suite "${opts.suite}" names no runnable scenario in its own scope and tags for ${missing.map(quote).join(", ")} — nothing to run.\n` +
              `  scenarios in the suite's scope: ${available.length > 0 ? available.map(quote).join(", ") : "(none)"}\n` +
              `  remedy: a scenario it names was renamed, moved, deleted or excluded; update suites.${opts.suite}.scenarios in the app file\n`,
          );
          return EXIT.INFRA;
        }
      }
      // The suite's own tags and names narrow as one more layer, so they AND
      // with the CLI's: OR-merging them into the lists above would widen the run.
      if (suite.tags !== undefined || suite.scenarios !== undefined) {
        const admitted = new Set(
          scenarioInstances(corpus, {
            tags: suite.tags?.map(normalizeTag),
            scenarios: suite.scenarios,
          }).map(instanceKey),
        );
        selected = selected.filter((instance) => admitted.has(instanceKey(instance)));
      }
      if (selected.length === 0) {
        opts.stderr(
          `attest exec: --suite ${opts.suite} matched no runnable scenario in scope — nothing to run.\n` +
            `  suite ${opts.suite}: ${describeSuite(suite)}\n`,
        );
        return EXIT.INFRA;
      }
      opts.stdout(`selected --suite ${opts.suite}: ${selected.length} scenario(s)\n`);
    }

    // Last, so the count printed is the count dispatched.
    if (rerun !== undefined) {
      // Matched by stable identity against the whole compiled corpus, not the
      // narrowed selection: a scenario another selector leaves out is narrowed,
      // while one that is gone from the corpus would silently never rerun.
      const targets = foldRerunDeviceTargets(read.all, rerun.targets);
      const { gone, changed } = checkRerunTargets(read.all, targets);
      const listed = (targets: readonly RerunTarget[]): string =>
        targets
          .map((target) => `  ${target.outcome} ${target.feature} › ${target.name}\n`)
          .join("");
      if (gone.length > 0) {
        opts.stderr(
          `attest exec: --rerun ${rerun.runId}: ${gone.length} selected scenario(s) no longer exist in the compiled corpus — nothing to run.\n${listed(
            gone,
          )}  remedy: each was renamed, moved, deleted or excluded since that run; select what to run with --scenario or --tag instead\n`,
        );
      }
      if (changed.length > 0) {
        // Never a different row under the old one's name: refused instead.
        opts.stderr(
          `attest exec: --rerun ${rerun.runId}: the Examples rows of ${changed.length} selected scenario(s) changed since that run — nothing to run.\n${listed(
            changed,
          )}  remedy: a rerun finds an Examples row by its position, and the row there no longer reads as the one that ran (or another row reads the same); rerun it with --scenario instead\n`,
        );
      }
      if (gone.length > 0 || changed.length > 0) return EXIT.INFRA;
      const wanted = new Set(targets.map(instanceKey));
      selected = selected.filter((instance) => wanted.has(instanceKey(instance)));
      if (selected.length === 0) {
        opts.stderr(
          `attest exec: --rerun ${rerun.runId}: none of its ${targets.length} ${outcomeWords(rerunOutcomes)} scenario(s) is in the selection the other selectors make — nothing to run.\n`,
        );
        return EXIT.INFRA;
      }
      opts.stdout(
        `selected --rerun ${rerun.runId} (${rerunOutcomes.join(",")}): ${selected.length} scenario(s)\n`,
      );
    }

    plans = projectInstances(
      selected,
      opts.vars,
      journeyDevicePlanFromWebConfig(webConfigOf(registry)),
    );
  } catch (err) {
    // Past the gate, the only throw left is a projection that fails the RunPlan
    // contract — an authoring/compiler defect, never staleness.
    opts.stderr(`attest exec: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }

  // No scenario was selected and no filter is to blame: the compiler excluded
  // every scenario in scope, or it holds none. Refused before the bundle, the
  // warm-up, the dashboard or a run directory exists, like a mistyped filter.
  if (plans.length === 0) {
    opts.stderr(
      "attest exec: no runnable scenario selected — nothing to run.\n" +
        "  remedy: the selected features hold no runnable scenario. A scenario is left out when it carries a tag in compiler.excludedTags, or when one of its steps matched no alias (see the warning `attest compile` printed, or run `attest compile --strict`). Either way it is listed under `excluded` in its compiled plan, never under `scenarios`.\n",
    );
    return EXIT.INFRA;
  }

  // The warm-up is never compiled, so it skips compile's address check. Checked
  // here instead: a mistyped verb would otherwise surface inside a booted
  // session and blame the route for a config typo. Checked even when the
  // warm-up is skipped below.
  const warmup = config.warmup;
  if (warmup !== undefined) {
    const unresolved = findUnresolvedWarmupAddresses(warmup, registry.drivers);
    if (unresolved.length > 0) {
      for (const d of unresolved) opts.stderr(`attest exec: ${d.message}\n`);
      return EXIT.INFRA;
    }
  }

  // A selection with no web step runs with no browser, so a web-shaped
  // warm-up would drive the simulator and warm a path this run does not take.
  // It is skipped.
  const warmupSkipped =
    warmup !== undefined &&
    warmupUsesWebExecutor(warmup, registry) &&
    !planUsesWebExecutor(plans, registry);
  // Projected here rather than inside runWarmup because the plain-HTTP
  // refusal below must read the warm-up's web step bodies too.
  let warmupPlans: ExpandedRunPlan[] = [];
  if (warmup !== undefined && !warmupSkipped) {
    try {
      warmupPlans = expandWarmup(warmup);
    } catch (err) {
      // A schema/projection drift, not a warm-up that ran and failed, so no
      // "blocked" wording.
      opts.stderr(`attest exec: ${(err as Error).message}\n`);
      return EXIT.INFRA;
    }
  }

  // Absence means simulated. Real when the selected plans use the web
  // executor; render-only when a registered executor draws screens; neither
  // under `--dry-run`. There is no host-side browser preflight: the browser
  // lives inside the session image (ADR-006).
  const browser = sessionBrowserRequest({
    dryRun: opts.dryRun,
    webPlans: planUsesWebExecutor(plans, registry),
    drawsScreens: registryDrawsScreens(registry),
    backendSupportsBrowser: backendCapabilitiesOf(provider).supportsRealBrowser,
  });

  // The orchestrator refuses every such session anyway; catching it here turns
  // N identical per-scenario bootstrap failures into one message up front.
  if (browser?.mode === "real" && !backendCapabilitiesOf(provider).supportsRealBrowser) {
    opts.stderr(`attest exec: ${realBrowserGapMessage(provider.name)}\n`);
    return EXIT.INFRA;
  }

  // The one source of portable session configuration (ADR-004 decision 7).
  const session = config.session;
  // `--base-url` wins, then the config declaration, then the local-dev default
  // the `--help` text documents.
  const baseUrl = opts.baseUrl ?? session.baseUrl ?? "http://localhost";

  // The host-visible half of what a real web run needs when a model is
  // declared: a valid model string, network reach to its provider API, and its
  // API-key name approved in `session.secretNames`. Runs after the capability
  // gate on purpose: when the backend cannot stand up a browser, model/network
  // config is not the remedy. A render-only browser visits no page and needs
  // no model, so none of this applies to it.
  if (browser?.mode === "real") {
    const refusal =
      webRealModeRefusal({
        webConfig: registry.executors.find((e) => e.id === "web")?.config,
        session,
      }) ??
      // Plain HTTP into an armed allowlist would hang, not fail (the
      // allowlist matches TLS SNI). The warm-up's plans are included because
      // it boots the same session under the same allowlist.
      webPlainHttpRefusal({ session, baseUrl, plans: [...plans, ...warmupPlans] });
    if (refusal !== undefined) {
      opts.stderr(`attest exec: ${refusal}\n`);
      return EXIT.INFRA;
    }
  }

  if (fixtures.length > 0 && !backendCapabilitiesOf(provider).supportsSessionFixtures) {
    opts.stderr(
      `attest exec: backend ${provider.name ?? "unnamed"} does not support read-only session fixtures\n`,
    );
    return EXIT.INFRA;
  }

  // Built after every cheap refusal gate so a refused run never pays for the
  // walk. Written the moment the runner mints the run id (onRunCreated below),
  // so a crashed run still has it.
  let tree: CorpusTree;
  try {
    tree = collectCorpusTree({
      config,
      artifacts: artifactsByFeature(read.all),
      unreadableArtifacts: read.unreadable,
    });
  } catch (err) {
    opts.stderr(`attest exec: could not build the corpus snapshot: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }

  // The bundle is generated per exec for this finalized registry (ADR-004
  // decision 3), so it cannot lag the registry. Not cached: it is a pure
  // function of the registry and cheap next to standing up a session.
  let files: readonly SessionFile[];
  let executorPackages: ExecutorPackage[];
  try {
    const bundleDir = join(resolve(fileURLToPath(appDir), config.evidence.cacheRoot), "bundle");
    const generated = bundleProject({
      fixtures,
      registry,
      appDir,
      bundleDir,
      // The declaration carried into the session; a non-enforcing backend is
      // refused elsewhere, never credited here.
      envAllowlist: session.secretNames,
      networkAllowlist: session.allowHosts,
      ...(session.allowAllHosts === true ? { allowAllHosts: true as const } : {}),
    });
    files = resolveBundleSessionFiles(bundleDir);
    // Read from the project's install, the same one the bundle's provenance
    // came from, and shipped as content: the backend never gets a host path.
    executorPackages = collectExecutorPackages(generated.manifest, appDir, (diagnostic) =>
      opts.stderr(`attest exec: warning: ${diagnostic.message}\n`),
    );
  } catch (err) {
    opts.stderr(`attest exec: could not build the session bundle: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }

  // One message up front instead of the same refusal for every scenario.
  if (executorPackages.length > 0 && !backendCapabilitiesOf(provider).supportsExecutorPackages) {
    opts.stderr(
      `attest exec: ${executorPackagesGapMessage(
        executorPackages.map((pkg) => pkg.name),
        provider.name,
      )}\n`,
    );
    return EXIT.INFRA;
  }

  // Computed after the bundle block on purpose: a root outside the app
  // directory has already exited INFRA through bundleProject. The hash names
  // the bytes that ran (under the gate, the bytes verifySelection verified),
  // or null when nothing is committed. Handed only to the visible run: the
  // warm-up is not part of the record.
  const corpusIdentity = {
    root: relativeAcceptanceRoot(registry, appDir),
    manifestHash: read.manifestHash,
  };

  // Devices are judged only when the suite runs scenarios per device. The
  // baseline is read here, once, so a malformed file stops the run before any
  // session starts rather than after it (ADR-009 D7).
  const judgeDeviceRun = (devicePlanFromWebConfig(webConfigOf(registry))?.runOn.length ?? 0) > 0;
  // Such a run names a device per outcome, so export refuses a run-wide one. Said
  // here, or every scenario runs first and the admitted label blocks each export.
  if (judgeDeviceRun && opts.runLabels?.device !== undefined) {
    opts.stderr(
      "attest exec: --run-device names one device for the whole run, but this suite sets browser.runOn and records a device per outcome; drop --run-device\n",
    );
    return EXIT.INFRA;
  }
  let deviceBaseline: BaselineFile | undefined;
  let deviceBaselinePath: string | null = null;
  if (judgeDeviceRun) {
    const absolute = baselinePathIn(resolve(fileURLToPath(appDir), corpusIdentity.root));
    try {
      deviceBaseline = readBaseline(absolute);
    } catch (err) {
      if (!(err instanceof BaselineError)) throw err;
      opts.stderr(`attest exec: ${err.message}\n`);
      return EXIT.INFRA;
    }
    if (deviceBaseline !== undefined) {
      deviceBaselinePath = `${corpusIdentity.root}/${BASELINE_FILENAME}`;
    }
  }

  // The declared network posture (a restrictive list or the allow-all grant)
  // must be enforceable by the backend (ADR-004 decision 6). Refused once
  // here rather than per scenario by the orchestrator.
  if (session.allowHosts.length > 0 && !backendCapabilitiesOf(provider).enforcesNetworkAllowlist) {
    opts.stderr(`attest exec: ${networkEnforcementGapMessage(session.allowHosts)}\n`);
    return EXIT.INFRA;
  }
  if (session.allowAllHosts === true && !backendCapabilitiesOf(provider).enforcesNetworkAllowlist) {
    opts.stderr(`attest exec: ${allowAllHostsEnforcementGapMessage()}\n`);
    return EXIT.INFRA;
  }

  // Built once and handed to the warm-up and the visible run alike, so the two
  // cannot drift.
  const sessionOptions: SessionRunOptions = {
    baseUrl,
    vars: opts.vars,
    // Approved secret names travel as names only (ADR-004 decision 5): the CLI
    // never reads a credential value.
    ...(Object.keys(session.env).length > 0 ? { env: session.env } : {}),
    ...(session.secretNames.length > 0 ? { secretNames: session.secretNames } : {}),
    // Empty ⇒ no network access; the adapter enforces it (decision 6).
    allowHosts: session.allowHosts,
    // Recorded in the report as `network.unrestricted`.
    ...(session.allowAllHosts === true ? { allowAllHosts: true as const } : {}),
    ...(browser !== undefined ? { browser } : {}),
    files,
    ...(executorPackages.length > 0 ? { executorPackages } : {}),
  };

  // One owner for SIGINT/SIGTERM from here on: the warm-up's or the run's
  // session teardown and the system under test all finish before exit. Once a
  // signal arrives nothing new starts: each step below that would start work
  // checks `signals.stopped` first and, if set, waits out the teardown, which
  // ends the process with 130.
  const signals = createSignalScope();
  const system = await startConfiguredSystemUnderTest(config, appDir, runsRoot, signals, opts);
  if (system === "interrupted") return signals.teardown;
  if (system === undefined) return EXIT.INFRA;
  try {
    if (signals.stopped) return await signals.teardown;
    // Pre-dispatch warm-up: on a cold system under test the first route can serve
    // complete markup while its client bundle is still compiling, and the first
    // scenario to click becomes a timing probe. A failure blocks the round rather
    // than charging a feature scenario with it. It runs after every refusal gate
    // and before the dashboard, and inherits the visible run's browser mode.
    if (warmup !== undefined) {
      if (warmupSkipped) {
        opts.stdout(
          `warm-up "${warmup.scenario}": skipped — it warms the web path, and no selected scenario takes it\n`,
        );
      } else {
        const reason = await runWarmup(warmupPlans, provider, sessionOptions, signals);
        // A Ctrl-C during the warm-up is not a failed warm-up.
        if (signals.stopped) return await signals.teardown;
        if (reason !== undefined) {
          opts.stderr(`attest exec: blocked: warm-up "${warmup.scenario}" failed — ${reason}\n`);
          return EXIT.INFRA;
        }
        opts.stdout(`warm-up "${warmup.scenario}": passed\n`);
      }
    }

    // Only the visible run takes the configured cap; the warm-up runs one
    // scenario on its own orchestrator and never needs more than the default.
    const pool = new SessionPool();
    if (opts.sessions !== undefined) pool.init({ cap: opts.sessions });
    const orchestrator = new Orchestrator({ provider, pool });
    // Report the cap the orchestrator will actually admit against, read back
    // from its pool, so the line can never claim a cap that was not applied.
    if (opts.sessions !== undefined) {
      opts.stdout(`sessions ${orchestrator.sessionPool().stats().cap}\n`);
    }

    // Wired up after every refusal gate, so a refused run never prints a URL
    // that dies a line later.
    //
    // `channel` is the read handle the server gets; `publish` is the write handle
    // the runner gets (see dashboard/channel.ts).
    const { channel, publish } = createRunEventChannel();
    let dashboard: DashboardServer | undefined;
    if (shouldServeDashboard(opts)) {
      // Resolved here so a missing SPA build can be reported on the terminal.
      const spa = resolveSpaAssets();
      try {
        dashboard = await startDashboardServer({
          channel,
          // A pure read (see Orchestrator.snapshot).
          snapshot: () => orchestrator.snapshot(),
          // Answers `null` for a session with no frames to give (no real browser,
          // no streaming transport, already over).
          screencast: (sessionId, signal) => orchestrator.openSessionScreencast(sessionId, signal),
          runsRoot,
          // Without this listener a server error after the listener is up would be
          // thrown by the EventEmitter and abort `attest exec` mid-run, before the
          // report is written.
          onError: (err) =>
            opts.stderr(`attest exec: live dashboard error (${err.message}) — running on\n`),
          // Omitted ⇒ an ephemeral port, so two concurrent runs never collide.
          ...(opts.servePort !== undefined ? { port: opts.servePort } : {}),
          ...(spa.dir !== undefined ? { assetsDir: spa.dir } : {}),
        });
        opts.stdout(`dashboard ${dashboard.url}\n`);
        if (dashboard.assetsDir === null) {
          // Not fatal: the run is still watchable through the fallback view.
          opts.stderr(
            `attest exec: the dashboard bundle was not found (looked in ${spa.searched.join(", ")}) — serving the fallback view\n`,
          );
        }
        if (opts.open === true) openInBrowser(dashboard.url, "exec", "dashboard", opts);
      } catch (err) {
        // The view is an observer and the run's evidence does not depend on it. The
        // everyday cause is a pinned `--serve-port` still held by a previous run.
        opts.stderr(
          `attest exec: live dashboard unavailable (${(err as Error).message}) — running without it\n`,
        );
      }
    }

    // Composed rather than chosen: the dashboard and the progress lines both
    // watch the run. Each is contained on its own, so one observer's throw
    // never starves the other.
    const observers = [
      ...(dashboard !== undefined ? [publish] : []),
      ...(opts.quiet === true
        ? []
        : [createProgressObserver({ total: selectedInstances(plans), write: opts.stderr })]),
    ];
    const onEvent = (event: RunEvent): void => {
      for (const observe of observers) {
        try {
          observe(event);
        } catch {
          // The runner contains an observer's throw too; this keeps the rest running.
        }
      }
    };

    let result: Awaited<ReturnType<typeof runPlans>>;
    let startedRunId: string | undefined;
    // A run that speaks for the whole suite may fail on a device gap; a narrowed
    // one only warns. Any --suite counts as narrowing, even one with no selectors.
    const filtered =
      (opts.scopes?.length ?? 0) > 0 ||
      tags.length > 0 ||
      scenarios.length > 0 ||
      opts.rerun !== undefined ||
      opts.suite !== undefined;
    // What the sessions actually stood up, as the runner stamps `browser.mode`:
    // the request alone would credit a backend that quietly simulated.
    const browserWasReal = (): boolean => {
      const stoodUp = (orchestrator.getRun(startedRunId ?? "")?.sessionIds ?? []).map(
        (id) => orchestrator.getSession(id)?.browser?.mode,
      );
      return stoodUp.length > 0
        ? stoodUp.every((mode) => mode === "real")
        : browser?.mode === "real";
    };
    // This timestamp and Git probe happen before dispatch, so exporting later
    // cannot silently substitute the publisher's then-current checkout state.
    const admissionStartedAt = new Date().toISOString();
    try {
      // The last check before dispatch, after the dashboard's await. runPlans
      // registers its session teardown before its first await, so a signal
      // from here on reaches that teardown.
      if (signals.stopped) return await signals.teardown;
      result = await runPlans(plans, {
        orchestrator,
        ...sessionOptions,
        runsRoot,
        corpus: corpusIdentity,
        // Stamped with the same manifest hash the report states. A write failure
        // propagates to the catch below as a harness fault.
        onRunCreated: ({ runId }) => {
          startedRunId = runId;
          // First, so a wrapper (or a person watching a long run) learns the id
          // before any scenario runs and can find the run directory early.
          opts.stdout(`run ${runId}: started\n`);
          // Probe before writing either sidecar: a runs root inside the checkout
          // could otherwise make the runner's own files appear as user dirt.
          const admission = captureRunAdmission({
            runId,
            cwd: opts.cwd,
            startedAt: admissionStartedAt,
            corpusKey: capturePublicationCorpusKey({
              appDir: fileURLToPath(appDir),
              corpusRoot: corpusIdentity.root,
              featuresDir: tree.compiler.featuresDir,
            }),
            firstParentReferences: config.publication?.firstParentReferences,
            ...(opts.runLabels === undefined ? {} : { labels: opts.runLabels }),
          });
          writeCorpusSnapshotFile(
            runsRoot,
            assembleCorpusSnapshot(tree, {
              runId,
              corpusHash: corpusIdentity.manifestHash,
              selection: { features: features ?? [], tags, scenarios },
            }),
          );
          writeRunAdmissionFile(runsRoot, admission);
        },
        installSignalHandlers: true,
        registerSignalHandler: signals.register,
        ...(observers.length > 0 ? { onEvent } : {}),
        ...(judgeDeviceRun
          ? {
              judgeDevices: (finished) =>
                judgeDevices({
                  scenarios: finished,
                  baseline: deviceBaseline,
                  baselinePath: deviceBaselinePath,
                  notJudged: notJudgedReason({
                    filtered,
                    dryRun: opts.dryRun,
                    browserReal: browserWasReal(),
                    scenarios: finished,
                  }),
                }),
            }
          : {}),
      });
    } catch (err) {
      // runPlans never throws for a walkable plan set; a throw here is a genuine
      // harness fault (provider/orchestrator wiring), not a scenario failure.
      opts.stderr(`attest exec: run failed to complete: ${(err as Error).message}\n`);
      return EXIT.INFRA;
    } finally {
      // Releases the orchestrator's watchdog timer and pool registry, so repeated
      // dispatch in one process does not leak a timer per run.
      orchestrator.dispose();
      // The dashboard lives exactly as long as the run. Clients have already
      // received the terminal event, so this only releases the listener.
      await dashboard?.close();
    }

    const reportPath = runReportPath(runsRoot, result.report.runId);
    opts.stdout(`run ${result.report.runId}: ${result.report.finalizeStatus}\n`);
    opts.stdout(`report ${reportPath}\n`);

    // Best-effort: the run's record is on disk and its verdict decided, so a
    // rendering fault warns and the exit code still reports the run. Runs after
    // the report path is printed.
    if (opts.report === true) buildAndOpenReport(join(runsRoot, result.report.runId), "exec", opts);

    const exitCode = runExitCode(result.report, plans.length, reportPath, opts.stderr);

    // After the verdict is decided, and never part of it: the run on disk is
    // whole whether or not a copy of it could be made.
    if (opts.exportDir !== undefined) {
      await exportFinishedRun(join(runsRoot, result.report.runId), opts.exportDir, opts);
    }

    const summary = buildExecSummary({ report: result.report, reportPath, exitCode });
    for (const line of [...summaryLines(summary), ...deviceLines(result.report)]) {
      opts.stdout(`${line}\n`);
    }
    packOldRunsInBackground(runsRoot, config.evidence.plainRuns, opts);
    jsonOut?.(`${terminalSafeJson(JSON.stringify(summary))}\n`);
    return exitCode;
  } finally {
    await system.stop();
  }
}

/**
 * The exit code for a run that wrote its report, with the infrastructure
 * shapes explained on stderr.
 */
function runExitCode(
  report: RunReport,
  planCount: number,
  reportPath: string,
  stderr: (text: string) => void,
): 0 | 2 | 4 {
  if (report.finalizeStatus === "passed") return EXIT.OK;

  // The device gate fails only a judged run whose scenarios all passed, so
  // nothing below (no failed scenario, no bootstrap fault) can explain it.
  if (report.devices?.gate?.status === "failed") {
    stderr(
      `attest exec: every scenario passed, but the device gate failed — see the device gate in ${reportPath}\n`,
    );
    return EXIT.RUN_FAILED;
  }

  // A non-passing run is a scenario failure (exit 4) unless the non-pass is
  // attributable to infrastructure (exit 2). The infra shapes follow.
  const failedScenarios = report.scenarios.filter((s) => s.report.outcome === "failed");

  // An empty report for a non-empty plan set. The runner records one scenario
  // per plan whatever happens to it, so this can only be a harness fault. Named
  // here because the zero-failure branch below would mislabel it a teardown fault.
  if (report.scenarios.length === 0) {
    stderr(
      `attest exec: the run recorded no scenario for ${planCount} selected plan(s) — a harness fault, not a selection problem; see ${reportPath}\n`,
    );
    return EXIT.INFRA;
  }

  // A scenario whose session gang could not be stood up has `outcome:
  // "unknown"`, not "failed" (ADR-002 amendment: a provisioning fault is never
  // a failed scenario). Classified by the diagnostic code, not the outcome,
  // and before the zero-failure branch.
  const bootstrapFailures = report.scenarios.filter((s) =>
    s.report.diagnostics.some((d) => d.code === GANG_BOOTSTRAP_FAILED_CODE),
  );
  if (bootstrapFailures.length > 0 && failedScenarios.length === 0) {
    stderr(
      "attest exec: run could not complete — session bootstrap failed (infrastructure); no scenario was charged\n",
    );
    for (const s of bootstrapFailures) {
      for (const d of s.report.diagnostics) {
        if (d.code === GANG_BOOTSTRAP_FAILED_CODE) {
          stderr(`  [${s.scenarioInstanceId}] ${d.message}\n`);
        }
      }
    }
    return EXIT.INFRA;
  }

  // The run did not pass, yet no scenario failed and none was a bootstrap
  // fault: a session's lifecycle went bad (a provider teardown threw, or a
  // finalize precondition tripped). The SUT was exercised and correct, so
  // this is INFRA, never RUN_FAILED.
  if (failedScenarios.length === 0) {
    stderr(
      `attest exec: run did not pass (${report.finalizeStatus}) but no scenario failed — session lifecycle/teardown fault (infrastructure)\n`,
    );
    return EXIT.INFRA;
  }

  // A run mixing business failures with bootstrap faults lands here too: the
  // business failure is the actionable half.
  return EXIT.RUN_FAILED;
}

/**
 * Starts the configured system under test, or returns a no-op handle when
 * none is configured. `undefined` means it could not be made ready, with the
 * reason already on stderr and nothing left running. `"interrupted"` means a
 * signal arrived first: the system is stopped and the scope's teardown ends
 * the process.
 */
async function startConfiguredSystemUnderTest(
  config: FinalizedRegistry["config"],
  appDir: URL,
  runsRoot: string,
  signals: SignalScope,
  opts: CommandOptions,
): Promise<Pick<RunningSystemUnderTest, "stop"> | "interrupted" | undefined> {
  const declared = config.systemUnderTest;
  if (declared === undefined) return { stop: async () => {} };
  const logPath = join(runsRoot, SYSTEM_UNDER_TEST_LOG_FILENAME);
  let disposeSignal: (() => void) | undefined;
  const started = await startSystemUnderTest({
    config: declared,
    appDir,
    logPath,
    // A Ctrl-C ends the ready wait at once, even if the system would have
    // answered a moment later.
    signal: signals.signal,
    // Registered synchronously the moment a process exists, before any await
    // a signal could land in, so a Ctrl-C during the ready wait stops it too.
    onSpawned: (system) => {
      disposeSignal = signals.register(() => system.stop());
    },
  });
  if (!started.ok) {
    disposeSignal?.();
    if (signals.stopped) return "interrupted";
    opts.stderr(`attest exec: ${started.message}\n`);
    return undefined;
  }
  opts.stdout(
    started.reused
      ? `system under test: reusing ${declared.ready.url}, already answering\n`
      : `system under test: ready at ${declared.ready.url} after ${(started.elapsedMs / 1000).toFixed(1)}s (log ${logPath})\n`,
  );
  return {
    stop: async () => {
      await started.system.stop();
      disposeSignal?.();
    },
  };
}

/** `--export <dir>`: a failed copy warns and leaves the exit code to the run. */
async function exportFinishedRun(
  runDir: string,
  exportDir: string,
  opts: CommandOptions,
): Promise<void> {
  const outDir = resolve(opts.cwd, exportDir);
  try {
    const exported = await exportFrozenRun({ runDir, outDir });
    opts.stdout(`export ${exported.directory}\n`);
  } catch (err) {
    opts.stderr(
      `attest exec: warning: could not export the run to ${outDir} (${(err as Error).message}); the run itself is intact — export it later with \`attest export ${runDir} --out <dir>\`\n`,
    );
  }
}

/** One line naming what a suite selects, for a zero-match refusal. */
function describeSuite(suite: SuiteConfig): string {
  const parts = [
    ...(suite.scope !== undefined ? [`scope ${suite.scope.join(", ")}`] : []),
    ...(suite.tags !== undefined ? [`tags ${suite.tags.map(normalizeTag).join(", ")}`] : []),
    ...(suite.scenarios !== undefined
      ? [`scenarios ${suite.scenarios.map((name) => `"${name}"`).join(", ")}`]
      : []),
  ];
  return parts.length > 0 ? parts.join("; ") : "(no selectors: the whole corpus)";
}

/**
 * `<run>` as a run directory (relative to cwd) first, then as a run id under
 * the runs root. A packed run is unpacked on the way. `undefined` when there is
 * no such run.
 */
async function runOperandDirectory(
  operand: string,
  cwd: string,
  runsRoot: string | undefined,
): Promise<string | undefined> {
  return (
    (await openRunDirectory(resolve(cwd, operand))) ??
    (runsRoot !== undefined ? await openRunDirectory(join(runsRoot, operand)) : undefined)
  );
}

/** The run a command names: a run directory needs no project, a run id loads
 *  the app only to find the runs root. `undefined` after writing the reason. */
async function resolveNamedRun(
  opts: CommandOptions,
  run: string,
  command: "export" | "pack",
): Promise<string | undefined> {
  let runDir = await runOperandDirectory(run, opts.cwd, explicitRunsRoot(opts));
  if (runDir === undefined && explicitRunsRoot(opts) === undefined) {
    let loaded: LoadedApp;
    try {
      loaded = await loadApp(resolveAppPath(opts.cwd, opts.app));
    } catch (err) {
      opts.stderr(`attest ${command}: ${(err as Error).message}\n`);
      opts.stderr(
        `  ${resolve(opts.cwd, run)} is not a run directory, so "${run}" could only be a run id — and only the project (or --runs-root <dir>) says which runs root to look under.\n`,
      );
      return undefined;
    }
    runDir = await runOperandDirectory(
      run,
      opts.cwd,
      resolveRunsRoot(opts, loaded.registry.config, loaded.appDir),
    );
  }
  if (runDir === undefined) {
    opts.stderr(
      `attest ${command}: no run "${run}" — it is neither a run directory nor a run id under the runs root\n`,
    );
    return undefined;
  }
  return runDir;
}

/**
 * `attest export <run> --out <dir>`: the same package `exportFrozenRun`
 * writes. Like `report`, a run directory needs no project; a run id loads the
 * app only to find the runs root.
 */
export async function exportCommand(opts: CommandOptions): Promise<number> {
  if (opts.run === undefined || opts.out === undefined) {
    // cli.ts refuses both before getting here; an embedder calling this directly might not.
    opts.stderr("attest export: usage: attest export <run> --out <dir> [--allow-incomplete]\n");
    return EXIT.USAGE;
  }
  const runDir = await resolveNamedRun(opts, opts.run, "export");
  if (runDir === undefined) return EXIT.INFRA;
  let exported: Awaited<ReturnType<typeof exportFrozenRun>>;
  try {
    exported = await exportFrozenRun({
      runDir,
      outDir: resolve(opts.cwd, opts.out),
      ...(opts.allowIncomplete === true ? { allowIncomplete: true } : {}),
      ...(opts.runLabels === undefined ? {} : { labels: opts.runLabels }),
    });
  } catch (err) {
    opts.stderr(`attest export: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
  opts.stdout(`export ${exported.directory}\n`);
  if (exported.incomplete) {
    opts.stderr(
      `attest export: ${exported.run.source_run_id} never finished; the export holds what it recorded before it stopped\n`,
    );
  }
  return EXIT.OK;
}

/**
 * `attest baseline [<run>]`: records the uncovered controls of a judged run
 * (ADR-009 D7). With no baseline file it adopts every gap. With one it only
 * ever shrinks it, dropping entries the run no longer finds; gaps the file does
 * not list are printed and never added, and the command exits 1. A baseline
 * that could grow would let a regression hide behind one command.
 */
export async function baselineCommand(opts: CommandOptions): Promise<number> {
  let loaded: LoadedApp;
  try {
    loaded = await loadApp(resolveAppPath(opts.cwd, opts.app));
  } catch (err) {
    opts.stderr(`attest baseline: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
  const { registry, appDir } = loaded;
  const runsRoot = resolveRunsRoot(opts, registry.config, appDir);
  const runDir =
    (await runDirectoryOperand(opts)) ?? (await resolveRunDirectoryUnderRoot(opts, runsRoot));
  if (runDir === undefined) {
    opts.stderr(
      opts.run === undefined
        ? `attest baseline: no runs found under ${runsRoot}\n`
        : `attest baseline: no run "${opts.run}" — neither ${resolve(opts.cwd, opts.run)} nor ${join(runsRoot, opts.run)} is a run directory\n`,
    );
    return EXIT.INFRA;
  }
  let report: RunReport;
  try {
    report = parseRunReport(JSON.parse(readFileSync(join(runDir, RUN_REPORT_FILENAME), "utf8")));
  } catch (err) {
    opts.stderr(
      `attest baseline: could not read the run report in ${runDir}: ${(err as Error).message}\n`,
    );
    return EXIT.INFRA;
  }
  const gate = report.devices?.gate;
  if (gate === undefined || gate.status === "not-judged") {
    opts.stderr(
      gate === undefined
        ? `attest baseline: run ${report.runId} judged no devices (the suite sets no browser.runOn, or the run predates the device gate)\n`
        : `attest baseline: run ${report.runId} was not judged (${gate.reason ?? "partial run"}); a baseline written from a partial run would drop gaps the rest of the suite still has — run the whole suite on a real browser first\n`,
    );
    return EXIT.INFRA;
  }

  const target = baselinePathIn(fileURLToPath(registry.config.project.acceptanceRoot));
  let existing: BaselineFile | undefined;
  try {
    existing = readBaseline(target);
  } catch (err) {
    if (!(err instanceof BaselineError)) throw err;
    opts.stderr(`attest baseline: ${err.message}\n`);
    return EXIT.INFRA;
  }
  const { file, newGaps } = shrinkBaseline(existing, gate.uncovered);
  writeBaseline(target, file);
  const dropped = (existing?.uncovered.length ?? 0) - file.uncovered.length;
  opts.stdout(
    `baseline ${target}: ${file.uncovered.length} recorded${existing === undefined ? " (new file)" : `, ${dropped} dropped`}\n`,
  );
  if (newGaps.length === 0) return EXIT.OK;
  opts.stderr(
    `attest baseline: ${newGaps.length} gap(s) are not in the baseline, and a baseline never grows. Cover each, or add the entry by hand in a reviewed change:\n`,
  );
  for (const gap of newGaps) {
    opts.stderr(
      `  ${gap.device} ${gap.role} "${gap.name}" (${gap.container || "no container"} on ${gap.page})\n`,
    );
  }
  return EXIT.USAGE;
}

/** `attest pack <run> [--out <file>] [--remove]`: one small file per finished run. */
export async function packCommand(opts: CommandOptions): Promise<number> {
  if (opts.old === true) return packOldCommand(opts);
  if (opts.run === undefined) {
    opts.stderr(
      "attest pack: usage: attest pack <run> [--out <file>] [--remove], or attest pack --old\n",
    );
    return EXIT.USAGE;
  }
  const runDir = await resolveNamedRun(opts, opts.run, "pack");
  if (runDir === undefined) return EXIT.INFRA;
  try {
    const packed = await packRun({
      runDir,
      ...(opts.out !== undefined ? { out: resolve(opts.cwd, opts.out) } : {}),
      ...(opts.remove === true ? { remove: true } : {}),
    });
    opts.stdout(
      `pack ${packed.path}: ${packed.files} files, ${megabytes(packed.sourceBytes)} -> ${megabytes(packed.packedBytes)}${opts.remove === true ? ", run directory removed" : ""}\n`,
    );
    return EXIT.OK;
  } catch (err) {
    opts.stderr(`attest pack: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
}

/** `attest pack --old [--keep <n>]`: what `exec` starts in the background, on demand. */
async function packOldCommand(opts: CommandOptions): Promise<number> {
  let runsRoot = explicitRunsRoot(opts);
  let keep = opts.keep;
  if (runsRoot === undefined) {
    let loaded: LoadedApp;
    try {
      loaded = await loadApp(resolveAppPath(opts.cwd, opts.app));
    } catch (err) {
      opts.stderr(`attest pack: ${(err as Error).message}\n`);
      return EXIT.INFRA;
    }
    const { config } = loaded.registry;
    runsRoot = resolveRunsRoot(opts, config, loaded.appDir);
    // "all" turns off the background sweep; asking by name is still an answer.
    if (config.evidence.plainRuns !== "all") keep ??= config.evidence.plainRuns;
  }
  try {
    const result = await packOldRuns({ runsRoot, keep: keep ?? DEFAULT_PLAIN_RUNS });
    for (const { runDir, reason } of result.kept)
      opts.stderr(`attest pack: kept ${runDir}: ${reason}\n`);
    opts.stdout(
      result.busy === true
        ? `pack: another attest is already packing ${runsRoot}\n`
        : `pack ${runsRoot}: ${result.packed} runs, ${megabytes(result.sourceBytes)} -> ${megabytes(result.packedBytes)}\n`,
    );
    return result.kept.length > 0 ? EXIT.INFRA : EXIT.OK;
  } catch (err) {
    opts.stderr(`attest pack: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
}

/**
 * Packs older runs in a process of its own, so neither this command nor the
 * shell waits for it. Never throws: the run that just ended is already whole.
 */
function packOldRunsInBackground(
  runsRoot: string,
  plainRuns: number | "all" | undefined,
  opts: CommandOptions,
): void {
  if (plainRuns === "all") return;
  const keep = plainRuns ?? DEFAULT_PLAIN_RUNS;
  try {
    if (!hasRunsToPack({ runsRoot, keep })) return;
    const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
    const child = spawn(
      process.execPath,
      [cli, "pack", "--old", "--runs-root", runsRoot, "--keep", String(keep)],
      { cwd: runsRoot, detached: true, stdio: "ignore" },
    );
    child.on("error", () => undefined);
    child.unref();
    if (child.pid !== undefined) setPriority(child.pid, constants.priority.PRIORITY_LOW);
    opts.stderr(
      `packing runs older than the newest ${keep}; attest commands reopen them by run id\n`,
    );
  } catch (err) {
    opts.stderr(`attest exec: older runs were not packed: ${(err as Error).message}\n`);
  }
}

/** `attest unpack <file> [--out <dir>]`: the run directory, ready for `report` and `export`. */
export async function unpackCommand(opts: CommandOptions): Promise<number> {
  if (opts.run === undefined) {
    opts.stderr("attest unpack: usage: attest unpack <file> [--out <dir>]\n");
    return EXIT.USAGE;
  }
  try {
    const runDir = await unpackRun({
      pack: resolve(opts.cwd, opts.run),
      ...(opts.out !== undefined ? { into: resolve(opts.cwd, opts.out) } : {}),
    });
    opts.stdout(`unpack ${runDir}\n`);
    return EXIT.OK;
  } catch (err) {
    opts.stderr(`attest unpack: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
}

function megabytes(bytes: number): string {
  return `${(bytes / 1e6).toFixed(2)} MB`;
}

/**
 * `attest plans [<run>]`: records the `act` steps the compact resolver
 * resolved in a finished run into `<acceptanceRoot>/web-act-plans.json`, which
 * the next run replays with no model call. Explicit, never a side effect of
 * `exec`: the file is a reviewed artifact, and only steps that passed inside
 * scenarios that passed are recorded.
 */
export async function plansCommand(opts: CommandOptions): Promise<number> {
  let loaded: LoadedApp;
  try {
    loaded = await loadApp(resolveAppPath(opts.cwd, opts.app));
  } catch (err) {
    opts.stderr(`attest plans: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
  const { registry, appDir } = loaded;
  const runsRoot = resolveRunsRoot(opts, registry.config, appDir);
  const runDir =
    (await runDirectoryOperand(opts)) ?? (await resolveRunDirectoryUnderRoot(opts, runsRoot));
  if (runDir === undefined) {
    opts.stderr(
      opts.run === undefined
        ? `attest plans: no runs found under ${runsRoot}\n`
        : `attest plans: no run "${opts.run}" — neither ${resolve(opts.cwd, opts.run)} nor ${join(runsRoot, opts.run)} is a run directory\n`,
    );
    return EXIT.INFRA;
  }
  // The finished report is the finality marker (ADR-007): a run still being
  // written could yet fail a scenario whose steps look passed so far.
  if (!existsSync(join(runDir, RUN_REPORT_FILENAME))) {
    opts.stderr(`attest plans: ${runDir} has no run report; record plans from a finished run\n`);
    return EXIT.INFRA;
  }
  const target = actPlansPathIn(fileURLToPath(registry.config.project.acceptanceRoot));
  let merged: ReturnType<typeof mergeActPlans>;
  let collected: ReturnType<typeof collectActPlans>;
  try {
    collected = collectActPlans(readRunJournal(join(runDir, RUN_EVENTS_FILENAME)));
    merged = mergeActPlans(readActPlans(target), collected.plans);
  } catch (err) {
    opts.stderr(`attest plans: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
  if (merged.added + merged.updated > 0) writeActPlans(target, merged.plans);
  opts.stdout(
    `plans ${target}: ${merged.plans.length} recorded (${merged.added} new, ${merged.updated} updated)\n`,
  );
  if (collected.fromFailures > 0) {
    opts.stdout(`  ${collected.fromFailures} left out: their step or scenario did not pass\n`);
  }
  if (collected.conflicting > 0) {
    opts.stdout(
      `  ${collected.conflicting} left out: the run resolved the same instruction on the same page two ways\n`,
    );
  }
  return EXIT.OK;
}

/**
 * The explicit backend cleanup command (ADR-004). It runs only when invoked:
 * a cleanup on a run's hot path cannot tell this run's leftovers from a
 * concurrent run's live sessions, so an automatic prune would kill a live
 * session in another run.
 */
export async function pruneCommand(opts: CommandOptions): Promise<number> {
  let loaded: LoadedApp;
  try {
    loaded = await loadApp(resolveAppPath(opts.cwd, opts.app));
  } catch (err) {
    opts.stderr(`attest prune: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
  // An unconfigured project is an error here too, as in exec: with no default
  // backend there is nothing to ask for cleanup.
  const configured = resolveConfiguredProvider(
    loaded.registry.sessionProvider,
    "prune",
    opts.stderr,
  );
  if (configured === undefined) return EXIT.INFRA;
  const cleanup = configured.cleanup;
  if (cleanup === undefined) {
    opts.stderr("attest prune: the configured backend has no cleanup to perform.\n");
    return EXIT.OK;
  }
  try {
    const result = await cleanup.call(configured);
    opts.stdout(result.report.endsWith("\n") ? result.report : `${result.report}\n`);
    return EXIT.OK;
  } catch (err) {
    opts.stderr(`attest prune: backend cleanup failed: ${(err as Error).message}\n`);
    return EXIT.INFRA;
  }
}

/**
 * The app is loaded lazily, only to find the default runs root. A run
 * directory is self-describing, so `attest report <runDir>` and `--runs-root`
 * work where the project is not checked out (an unpacked CI artifact, a
 * read-only mount).
 */
export async function reportCommand(opts: CommandOptions): Promise<number> {
  // An explicit path wins over a run id under the runs root, so tab-completing
  // `.attest/runs/run_x` works.
  let runDir = await runDirectoryOperand(opts);
  if (runDir === undefined) {
    let runsRoot = explicitRunsRoot(opts);
    if (runsRoot === undefined) {
      let loaded: LoadedApp;
      try {
        loaded = await loadApp(resolveAppPath(opts.cwd, opts.app));
      } catch (err) {
        opts.stderr(`attest report: ${(err as Error).message}\n`);
        opts.stderr(
          opts.run === undefined
            ? "  A run DIRECTORY needs no project: `attest report <runDir>` (or --runs-root <dir>) renders a run anywhere — an unpacked CI artifact, a read-only mount.\n"
            : `  ${resolve(opts.cwd, opts.run)} is not a run directory, so "${opts.run}" could only be a run id — and only the project (or --runs-root <dir>) says which runs root to look under.\n`,
        );
        return EXIT.INFRA;
      }
      runsRoot = resolveRunsRoot(opts, loaded.registry.config, loaded.appDir);
    }
    // Deliberately outside any try/catch: an unreadable runs directory is an I/O
    // fault that cli.ts's top-level guard maps to INFRA. Swallowing it here
    // would report "no runs found" for a directory that is full of them.
    runDir = await resolveRunDirectoryUnderRoot(opts, runsRoot);
    if (runDir === undefined) {
      opts.stderr(
        opts.run === undefined
          ? `attest report: no runs found under ${runsRoot}\n`
          : `attest report: no run "${opts.run}" — neither ${resolve(opts.cwd, opts.run)} nor ${join(runsRoot, opts.run)} is a run directory\n`,
      );
      return EXIT.INFRA;
    }
  }
  const hasReport = existsSync(join(runDir, RUN_REPORT_FILENAME));
  const page = buildAndOpenReport(runDir, "report", opts);
  // No page means the record did not parse or the index did not render, and
  // every line below is read from that render.
  if (page === undefined) return EXIT.INFRA;

  // Reached whether or not the page was written: a read-only run directory
  // costs the reader the HTML and nothing else.
  if (hasReport) opts.stdout(`report ${join(runDir, RUN_REPORT_FILENAME)}\n`);
  else opts.stdout(`journal ${join(runDir, RUN_EVENTS_FILENAME)}\n`);
  opts.stdout(
    `run ${page.runId}: ${page.finalizeStatus ?? "unfinished (no run-report.json — rendered from the event journal)"}\n`,
  );
  opts.stdout(`scenarios ${page.passedCount}/${page.scenarioCount} passed\n`);
  return EXIT.OK;
}

/**
 * Build the run's static HTML report, print where it landed, and open it when
 * a human is watching. One builder for `attest report` and `attest exec
 * --report`, so the two cannot render the same run differently.
 *
 * Returns `undefined` only when the run's record could not be read or its
 * index could not be rendered, with the diagnostic already written. A page
 * that rendered but could not be written warns on stderr and is still returned.
 */
function buildAndOpenReport(
  runDir: string,
  command: "report" | "exec",
  opts: CommandOptions,
): StaticReportPage | undefined {
  let page: StaticReportPage;
  try {
    page = renderStaticReport({ runDir });
  } catch (err) {
    // Only a RunRecordError blames the record, so only it names the file.
    // Anything else is the renderer's fault.
    opts.stderr(
      err instanceof RunRecordError
        ? `attest ${command}: ${err.file} is not a ${err.record === "report" ? "valid run report" : "readable event journal"}: ${err.message}\n`
        : `attest ${command}: could not render the report for ${runDir}: ${(err as Error).message}\n`,
    );
    return undefined;
  }
  if (opts.html === false) return page;

  try {
    writeStaticReport(page);
  } catch (err) {
    // A failure here is a scenario page render or the write itself. Write
    // failures name the directory, not `index.html`: the failed write may have
    // been a scenario page's, and the index is the last thing written.
    opts.stderr(
      err instanceof ScenarioPageRenderError
        ? `attest ${command}: could not render the page for scenario ${err.scenarioInstanceId}, so the report under ${dirname(page.path)} was not updated: ${err.message}\n`
        : `attest ${command}: the report rendered but could not be written under ${dirname(page.path)}: ${(err as Error).message}\n`,
    );
    return page;
  }
  opts.stdout(`html ${page.path}\n`);
  // One line for the whole set: a run of a few hundred scenarios would
  // otherwise bury the summary.
  if (page.scenarioPages.length > 0) {
    opts.stdout(`pages ${join(dirname(page.path), SCENARIO_PAGES_DIR_NAME)}\n`);
  }

  // No TTY means CI, a script or an agent: the path on stdout is the whole
  // answer there.
  if (opts.interactive === true || opts.open === true) {
    openInBrowser(pathToFileURL(page.path).href, command, "report", opts);
  }
  return page;
}

/**
 * Best-effort: a missing or failing opener never interrupts a run or fails a
 * written report, and the URL is already on stdout. The child is detached and
 * unref'd so a browser that outlives `attest` cannot keep this process waiting.
 */
function openInBrowser(
  url: string,
  command: "exec" | "report",
  what: "dashboard" | "report",
  opts: CommandOptions,
): void {
  const failed = (message: string): void => {
    opts.stderr(`attest ${command}: could not open the ${what} (${message})\n`);
  };
  if (opts.openUrl !== undefined) {
    try {
      opts.openUrl(url);
    } catch (err) {
      failed((err as Error).message);
    }
    return;
  }
  // Windows resolves a bare program name in the current directory before PATH,
  // so `attest report .` run inside an extracted artifact would launch the
  // artifact's own `powershell.exe`. The opener is therefore an absolute path
  // in the OS directory, and runs from there. POSIX `open`/`xdg-open` stay PATH
  // lookups: execvp never consults the cwd unless the user's PATH names it.
  const system32 = win32.join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32");
  const [opener, args] =
    process.platform === "darwin"
      ? (["open", [url]] as const)
      : process.platform === "win32"
        ? // Start-Process uses ShellExecute on Windows. Pass the URL as data,
          // never script text: cmd /c start reparses URL metacharacters such
          // as '&' as commands even when spawn receives an argument array.
          ([
            win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"),
            [
              "-NoProfile",
              "-NonInteractive",
              "-EncodedCommand",
              Buffer.from("Start-Process -FilePath $env:ATTEST_OPEN_URL", "utf16le").toString(
                "base64",
              ),
            ],
          ] as const)
        : (["xdg-open", [url]] as const);
  try {
    const child = spawn(opener, [...args], {
      ...(process.platform === "win32" ? { cwd: system32 } : {}),
      detached: true,
      stdio: "ignore",
      env: process.platform === "win32" ? { ...process.env, ATTEST_OPEN_URL: url } : process.env,
    });
    child.on("error", (err) => {
      failed(err.message);
    });
    child.unref();
  } catch (err) {
    failed((err as Error).message);
  }
}

/**
 * The operand read as a path: the half of run resolution that needs no runs
 * root, and therefore no project.
 */
async function runDirectoryOperand(opts: CommandOptions): Promise<string | undefined> {
  return opts.run === undefined ? undefined : openRunDirectory(resolve(opts.cwd, opts.run));
}

/**
 * The operand as a run id under the runs root or, with no operand, the newest
 * run on disk, preferring one that finished. `run-report.json`'s presence is
 * the finality marker (ADR-007), so a bare `attest report` after a
 * crash-and-rerun names the completed run. A journal-only directory wins only
 * when no run finished.
 */
async function resolveRunDirectoryUnderRoot(
  opts: CommandOptions,
  runsRoot: string,
): Promise<string | undefined> {
  if (opts.run !== undefined) return openRunDirectory(join(runsRoot, opts.run));
  if (!existsSync(runsRoot)) return undefined;
  let finished: { dir: string; mtimeMs: number } | undefined;
  let unfinished: { dir: string; mtimeMs: number } | undefined;
  for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(runsRoot, entry.name);
    const report = join(dir, RUN_REPORT_FILENAME);
    const journal = join(dir, RUN_EVENTS_FILENAME);
    if (existsSync(report)) {
      const mtimeMs = statSync(report).mtimeMs;
      if (finished === undefined || mtimeMs > finished.mtimeMs) finished = { dir, mtimeMs };
    } else if (existsSync(journal)) {
      const mtimeMs = statSync(journal).mtimeMs;
      if (unfinished === undefined || mtimeMs > unfinished.mtimeMs) unfinished = { dir, mtimeMs };
    }
  }
  return (finished ?? unfinished)?.dir;
}

/**
 * Everything in {@link RunnerOptions} that describes how a session runs,
 * shared by the warm-up and the visible run. It excludes what identifies a
 * run (orchestrator, runs root, observer), which the two must not share.
 */
type SessionRunOptions = Pick<
  RunnerOptions,
  | "baseUrl"
  | "vars"
  | "env"
  | "secretNames"
  | "allowHosts"
  | "allowAllHosts"
  | "browser"
  | "files"
  | "executorPackages"
>;

/**
 * Runs the warm-up and returns why it failed, or `undefined` when it passed.
 *
 * It gets its own Orchestrator: the visible run's is what the live dashboard
 * polls, and a warm-up registered there would show as a second run. No
 * `runsRoot`, so the warm-up leaves nothing on disk and stays out of
 * `run-report.json`. Signal handlers are installed: a real session is
 * standing, and Ctrl-C must tear it down.
 */
async function runWarmup(
  plans: readonly ExpandedRunPlan[],
  provider: SessionProvider,
  sessionOptions: SessionRunOptions,
  signals: SignalScope,
): Promise<string | undefined> {
  const orchestrator = new Orchestrator({ provider });
  try {
    const result = await runPlans([...plans], {
      orchestrator,
      ...sessionOptions,
      installSignalHandlers: true,
      registerSignalHandler: signals.register,
    });
    return result.report.finalizeStatus === "passed"
      ? undefined
      : warmupFailureReason(result.report);
  } catch (err) {
    // The runner's entry refusal or a harness fault: still a named reason for
    // a blocked round.
    return (err as Error).message;
  } finally {
    orchestrator.dispose();
  }
}

/**
 * The reason a blocked round prints. The runner's first error diagnostic on
 * the scenario leads. The session's own account of the failed operation (a
 * verb that threw, an invocation that timed out) rides beside it when there is
 * one: the check-level reason alone would read as "the route was not ready".
 * The warm-up has no report, so this line is the only record of it.
 */
function warmupFailureReason(report: RunReport): string {
  for (const scenario of report.scenarios) {
    const first = scenario.report.diagnostics.find((d) => d.severity === "error");
    if (first === undefined) continue;
    // The daemon's diagnostics precede the runner's own `attest.runner.*`
    // wrapper on a failed operation, so the first non-runner error is the
    // session's account.
    const fault = scenario.report.steps
      .flatMap((step) => step.operations)
      .find((op) => op.status === "failed")
      ?.diagnostics.find((d) => d.severity === "error" && !d.code.startsWith("attest.runner."));
    return fault === undefined ? first.message : `${first.message} (${fault.message})`;
  }
  return `run verdict ${report.finalizeStatus} with no failed step — session lifecycle/teardown fault (infrastructure)`;
}

function webConfigOf(registry: FinalizedRegistry): unknown {
  return registry.executors.find((e) => e.id === "web")?.config;
}

/**
 * A run with `browser.runOn` reports device-suffixed instance ids
 * (`<id>-d-phone`), but the corpus holds the device-less instance. Folds each
 * target onto its corpus id and deduplicates, so one scenario that failed on
 * two devices is one target, not two.
 *
 * It reruns the instance on every device its current plan expands to, not only
 * the failed pair: the run report keeps the device only on the full report,
 * which `readRerunSource` (selection by instance id) does not read, and a
 * rerun that is green on one device but never re-proved on the other is the
 * weaker answer to "did it get fixed". A target whose id is in the corpus as
 * recorded is left alone, so an id that merely ends in `-d-phone` is never
 * mangled.
 */
export function foldRerunDeviceTargets(
  corpus: readonly CorpusArtifact[],
  targets: readonly RerunTarget[],
): RerunTarget[] {
  const known = new Set(scenarioInstances(corpus).map(instanceKey));
  const folded = new Map<string, RerunTarget>();
  for (const target of targets) {
    let scenarioInstanceId = target.scenarioInstanceId;
    if (!known.has(instanceKey(target))) {
      for (const device of DEVICE_PROFILE_NAMES) {
        const candidate = corpusInstanceId(target.scenarioInstanceId, device);
        if (
          candidate !== target.scenarioInstanceId &&
          known.has(instanceKey({ ...target, scenarioInstanceId: candidate }))
        ) {
          scenarioInstanceId = candidate;
          break;
        }
      }
    }
    const next = { ...target, scenarioInstanceId };
    if (!folded.has(instanceKey(next))) folded.set(instanceKey(next), next);
  }
  return [...folded.values()];
}

function deviceOptionsOf(registry: FinalizedRegistry): { devices?: DevicePlan } {
  const devices = devicePlanFromWebConfig(webConfigOf(registry));
  return devices === undefined ? {} : { devices };
}

function webExecutorRegistered(registry: FinalizedRegistry): boolean {
  return registry.executors.some((e) => e.id === "web");
}

function planUsesWebExecutor(
  plans: readonly ExpandedRunPlan[],
  registry: FinalizedRegistry,
): boolean {
  if (!webExecutorRegistered(registry)) return false;
  return plans.some((p) => p.plan.steps.some((s) => s.call.surface === "web"));
}

/**
 * The same test as {@link planUsesWebExecutor}, so the two cannot disagree
 * about what web-shaped means.
 */
function warmupUsesWebExecutor(warmup: WarmupPlan, registry: FinalizedRegistry): boolean {
  if (!webExecutorRegistered(registry)) return false;
  return warmup.steps.some((s) => s.operations.some((op) => op.call.surface === "web"));
}

function isSessionProvider(value: unknown): value is SessionProvider {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { provision?: unknown }).provision === "function"
  );
}

/**
 * The backend a command will run against, or `undefined` after printing why
 * there is none (ADR-004 decision 11).
 *
 * Absent: Attest ships no default, because running sessions in the host
 * process would enforce no network boundary and isolate nothing. Present but
 * not an adapter: accepting it would run with an empty allowlist and no
 * approved secret names, so values meant to be masked would land unredacted
 * in captured evidence.
 */
function resolveConfiguredProvider(
  configured: unknown,
  command: string,
  stderr: (text: string) => void,
): SessionProvider | undefined {
  if (isSessionProvider(configured)) return configured;
  if (configured === undefined) {
    stderr(
      [
        `attest ${command}: no session backend is configured, and Attest ships no default one.`,
        "  remedy: construct a backend adapter in attest.server.ts and register it, e.g.",
        '    import { shuruProvider } from "@sageox/attest/backends/shuru";',
        "    app.useSessionProvider(shuruProvider({}));",
        "  The bundled Shuru backend runs each session in a microVM and requires",
        `  ${SHURU_PLATFORM_LIMIT}. On any other platform, supply an adapter of your own`,
        "  that implements the SessionProvider contract (ADR-004).",
        "",
      ].join("\n"),
    );
    return undefined;
  }
  stderr(
    [
      `attest ${command}: the configured session provider does not implement the backend contract (no \`provision\` method)`,
      "  remedy: pass a constructed adapter to `useSessionProvider`, and declare portable settings as config —",
      "  `session.baseUrl`, `session.env`, `session.secretNames`, `session.allowHosts` (ADR-004 decisions 4-7).",
      "  A `{ passEnv, allowHosts }` handle is no longer read by anything; leaving it in place would silently",
      "  disable redaction of the names it declares.",
      "",
    ].join("\n"),
  );
  return undefined;
}

/**
 * Absolute runs root: `--runs-root` wins, else `evidence.runsRoot` under the
 * app directory.
 *
 * Nothing tells the backend this value (`SessionSpec` states no host path,
 * ADR-004 decision 9). Evidence arrives here because the runner pulls it over
 * the daemon connection into
 * `<runsRoot>/<runId>/scenarios/<scenarioInstanceId>/<persona>/` before
 * teardown, for every backend.
 */
function resolveRunsRoot(
  opts: CommandOptions,
  config: FinalizedRegistry["config"],
  appDir: URL,
): string {
  // resolve, not join, here and in `explicitRunsRoot`: an absolute runs root
  // must be honored verbatim, and join would concatenate it under the base.
  return explicitRunsRoot(opts) ?? resolve(fileURLToPath(appDir), config.evidence.runsRoot);
}

/**
 * The runs root `--runs-root` states, or `undefined` when only the app's config
 * can answer. `attest report` consults it before loading the app.
 */
function explicitRunsRoot(opts: CommandOptions): string | undefined {
  return opts.runsRoot === undefined ? undefined : resolve(opts.cwd, opts.runsRoot);
}
