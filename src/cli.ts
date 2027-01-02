#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  type CommandOptions,
  EXIT,
  baselineCommand,
  compileCommand,
  execCommand,
  exportCommand,
  packCommand,
  plansCommand,
  pruneCommand,
  reportCommand,
  unpackCommand,
  verifyCommand,
} from "./cli/commands.js";
import { initCommand } from "./cli/init.js";
import { parseRerunOutcomes } from "./cli/rerun.js";
import { parseSessionCap } from "./cli/sessions.js";
import { terminalSafe } from "./cli/terminal-text.js";
import { type RunLabels, parseRunLabels } from "./publication/index.js";

// Read at runtime so `--version` has one source. dist/cli.js sits one
// directory below package.json.
const nodeRequire = createRequire(import.meta.url);
const pkg = nodeRequire("../package.json") as { version: string };

// Every byte the CLI prints goes through here: see terminal-text.ts for what
// a control sequence inside data could do to the terminal printing it.
function writeOut(text: string): boolean {
  return process.stdout.write(terminalSafe(text));
}
function writeErr(text: string): boolean {
  return process.stderr.write(terminalSafe(text));
}

const USAGE = `attest — declarative BDD test framework

Usage:
  attest <command> [options]
  attest init [dir]
  attest exec [<feature>|<glob>|<dir>]... [--tag <tag>]... [--scenario <name>]...
              [--suite <name>] [--rerun <run>] [--export <dir>] [--json]
              [--run-title <text>] [--run-tag <tag>]... [--run-device <slug>]
  attest report [run]
  attest export <run> --out <dir> [--run-title <text>] [--run-tag <tag>]...
  attest pack <run> [--out <file>] [--remove]
  attest pack --old [--keep <n>]
  attest unpack <file> [--out <dir>]
  attest baseline [run]
  attest plans [run]

Commands:
  init      Scaffold a runnable project (app file, acceptance corpus, agent
            skills) in [dir], default the current directory. Refuses to
            overwrite an existing attest.server.ts.
  compile   Load the app, compile the corpus, emit artifacts + selection manifest.
  verify    Check whether compiled artifacts are fresh for the current corpus.
  exec      Compile-verify gate, then run scenarios and write a run report.
            Positionals narrow the run to features: a *.feature path, a glob
            over the feature tree (features/auth/*.feature), or a directory
            (features/auth). None ⇒ the whole corpus. The freshness gate
            always checks the whole corpus, scoped or not. Selectors only
            narrow (they AND; none resurrects a compile-time excluded
            scenario), and a green filtered run is not the set's verdict —
            finish with one unfiltered run. Prints \`run <id>: started\`
            before the first scenario, one progress line per scenario on
            stderr as it finishes, and a summary of every non-passing
            scenario at the end.
  report    Build the static HTML report for [run] — a run directory or a run
            id, default the newest run on disk — and open it. Naming a run
            DIRECTORY needs no project: an unpacked CI artifact renders from
            anywhere, with no attest.server.ts in sight. A run that crashed
            before writing run-report.json renders from its event journal as a
            partial report.
  export    Write <run> (a run directory or a run id) as a publication
            package under --out <dir>, which must be empty or absent.
  pack      Write finished <run> as one small <run>.attestpack file, for runs you
            keep but rarely open. Text comes back byte for byte, a PNG with the
            same pixels. Needs about 0.5 GB of memory.
  unpack    Restore a packed run directory beside <file>, or under --out <dir>.
  baseline  Record the uncovered controls of [run] (default: the newest) in
            <acceptanceRoot>/uncovered-controls.baseline.json, so a device
            gate that has known gaps can fail only on new ones. Refuses a run
            the gate did not judge (a narrowed, dry or simulated run). With no
            file it adopts every gap; with one it only DROPS entries the run
            no longer finds, never adds: gaps it does not list are printed
            and the command exits 1.
  plans     Record the act steps the compact resolver resolved in [run]
            (default: the newest) in <acceptanceRoot>/web-act-plans.json, so
            the next run replays them with no model call. Only steps that
            passed inside scenarios that passed are recorded.
  prune     Reclaim sessions left behind by interrupted runs.
            NEVER run automatically: it cannot tell a leftover from a
            CONCURRENT run's live session, so invoke it only when you know
            nothing else is running.

Options:
  --app <path>        Path to attest.server.ts (or its dir); default: cwd only (no parent search).
  --strict           compile: fail on unmatched scenario exclusions (exit 2),
                      before writing artifacts. Tag exclusions remain allowed.
  --base-url <url>    System-under-test origin for exec (default http://localhost).
  --runs-root <dir>   Where the run directory goes (relative to cwd, or an absolute path):
                      the run report, the event journal, and the captured session
                      evidence the runner pulls out of each session before teardown.
  --var KEY=VALUE     Seed a substitution var for exec (repeatable).
  --tag <tag>         exec: run only scenarios carrying this tag (repeatable,
                      OR; leading @ optional). No match in scope ⇒ exit 2 with
                      the tags in scope listed, nothing run.
  --scenario <name>   exec: run only the scenario with exactly this name
                      (repeatable, OR; ANDs with --tag); use it to re-run
                      one failing scenario. EVERY name must match a runnable scenario in
                      scope, else exit 2 with the names in scope listed and
                      nothing run.
  --suite <name>      exec: apply the named selection from the config's
                      \`suites\` (scope, tags, scenarios). ANDs with the CLI
                      selectors. An unknown name ⇒ exit 2 listing the suites;
                      a scenario it names that matches nothing in its own
                      scope and tags ⇒ exit 2, naming it.
  --rerun <run>       exec: run only the scenarios that did not pass in <run>
                      (a run id or a run directory). ANDs with the other
                      selectors. Nothing to rerun ⇒ exit 0 and no run. A
                      scenario gone from the corpus, or an Examples row that
                      changed since <run> ⇒ exit 2, naming it.
  --outcome <list>    exec --rerun: which outcomes to rerun, a comma list of
                      failed, unknown, skipped (default failed,unknown).
  --export <dir>      exec: export the run to <dir> when it ends, whatever its
                      verdict. A failed export warns; the exit code is the run's.
  --json              exec: print one JSON summary on stdout when the run ends;
                      every other line goes to stderr.
  --quiet             exec: no per-scenario progress lines.
  --out <dir>         export: where the package goes (empty or absent).
                      pack: the file to write. unpack: the directory to
                      restore the run under.
  --remove            pack: delete the run directory once the pack has been
                      read back and matches it.
  --old               pack: every finished run but the newest few, removing
                      each once its pack matches. exec does this by itself in
                      the background (evidence.plainRuns).
  --keep <n>          pack --old: how many of the newest runs to leave as they
                      are (default evidence.plainRuns, else 5).
  --run-title <text>  exec, export: name the run, for whoever reads the export.
  --run-tag <tag>     exec, export: tag the whole run, such as nightly or
                      official (repeatable; stored lowercase). Unrelated to
                      --tag, which selects scenarios. Tags given to export
                      add to the ones the run was started with.
  --run-device <slug> exec, export: what the whole run ran on, such as linux,
                      windows or macos. Runs of one suite on different devices
                      share their scenarios' history and compare side by side.
  --run-device-name <text>
                      exec, export: the device as a person reads it, such as
                      "Omarchy 4.6.0". Needs --run-device on exec.
  --allow-incomplete  export: export a run that never wrote run-report.json.
  --dry-run           exec: simulate web scenarios instead of driving the real
                      browser (deterministic outcomes, no model, no network).
  --sessions <n>      exec: run up to this many sessions at once (default 4).
                      A slot is one persona session, so a two-persona scenario
                      waits for two. Falls back to ATTEST_SESSIONS; the flag
                      wins when both are set.
  --serve             exec: host the live dashboard for the run and print its
                      URL. Default: on when stdout is a terminal, off when the
                      output is piped (CI).
  --no-serve          exec: never host the dashboard, terminal or not.
  --serve-port <n>    exec: bind the dashboard to this port instead of an
                      ephemeral one, for a URL that survives across runs
                      (implies --serve). A port already in use is a warning,
                      not a failed run.
  --open              exec: open the live dashboard in a browser (implies
                      --serve). report: open the built page even with no TTY.
  --report            exec: build the static HTML report when the run ends and
                      open it — the same page \`attest report\` produces. Without
                      a TTY the path is printed and nothing is opened.
  --no-html           report: print the run summary and write no page — for a
                      run directory that is read-only (an unpacked CI artifact,
                      a \`:ro\` mount) or a script that only wants the summary.
  -v, --version       Print the installed version and exit.
  -h, --help          Print this help and exit.

Exit codes:
  0  success (compile/verify OK, or every scenario passed)
  1  usage error (unknown command or option)
  2  infrastructure fault (app load, compile, provider, I/O failure, or init
     refusing to overwrite an existing project)
  3  stale artifacts (verify found drift, or exec refused the freshness gate)
  4  scenario failure (exec ran but the run verdict was not \`passed\`),
     or a judged browser.runOn run whose device gate failed
`;

const KNOWN_COMMANDS = new Set([
  "init",
  "compile",
  "verify",
  "exec",
  "report",
  "export",
  "pack",
  "unpack",
  "prune",
  "baseline",
  "plans",
]);

/** How many positional operands each command takes beyond the command word. */
const POSITIONAL_OPERANDS: Record<string, number> = {
  init: 1,
  report: 1,
  export: 1,
  pack: 1,
  unpack: 1,
  baseline: 1,
  plans: 1,
  exec: Number.POSITIVE_INFINITY,
};

const RUN_LABEL_OPTIONS = ["run-title", "run-tag", "run-device", "run-device-name"] as const;

/**
 * The options each command reads. One parseArgs table serves every command, so
 * without this a flag on the wrong command (`attest compile --tag smoke`)
 * parses clean and is silently dropped.
 */
const COMMAND_OPTIONS: Record<string, ReadonlySet<string>> = {
  init: new Set(),
  compile: new Set(["app", "strict"]),
  verify: new Set(["app"]),
  exec: new Set([
    "app",
    "base-url",
    "runs-root",
    "var",
    "tag",
    "scenario",
    "dry-run",
    "serve",
    "no-serve",
    "serve-port",
    "sessions",
    "open",
    "report",
    "suite",
    "rerun",
    "outcome",
    "export",
    "json",
    "quiet",
    ...RUN_LABEL_OPTIONS,
  ]),
  report: new Set(["app", "runs-root", "open", "no-html"]),
  export: new Set(["app", "runs-root", "out", "allow-incomplete", ...RUN_LABEL_OPTIONS]),
  pack: new Set(["app", "runs-root", "out", "remove", "old", "keep"]),
  unpack: new Set(["out"]),
  prune: new Set(["app"]),
  baseline: new Set(["app", "runs-root"]),
  plans: new Set(["app", "runs-root"]),
};

/** `--tag is an exec option`, `--open is an exec and report option`, … */
function inapplicableOption(option: string, command: string): string {
  const owners = Object.keys(COMMAND_OPTIONS).filter((name) => COMMAND_OPTIONS[name]?.has(option));
  const list =
    owners.length <= 2
      ? owners.join(" and ")
      : `${owners.slice(0, -1).join(", ")} and ${owners[owners.length - 1]}`;
  const article = /^[aeiou]/.test(list) ? "an" : "a";
  return `attest: --${option} is ${article} ${list} option; '${command}' does not read it\nRun 'attest --help' for usage.\n`;
}

/**
 * Handles version, help and unknown commands. {@link main} intercepts known
 * subcommands first, so a positional reaching here is an unknown command.
 */
export function run(argv: string[]): number {
  let values: { version?: boolean; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    }));
  } catch (err) {
    writeErr(`attest: ${(err as Error).message}\nRun 'attest --help' for usage.\n`);
    return EXIT.USAGE;
  }

  if (values.version) {
    writeOut(`${pkg.version}\n`);
    return EXIT.OK;
  }

  if (values.help || positionals.length === 0) {
    writeOut(USAGE);
    return EXIT.OK;
  }

  writeErr(`attest: unknown command '${positionals[0]}'\nRun 'attest --help' for usage.\n`);
  return EXIT.USAGE;
}

export async function main(argv: string[]): Promise<number> {
  let values: {
    app?: string;
    "base-url"?: string;
    "runs-root"?: string;
    var?: string[];
    tag?: string[];
    scenario?: string[];
    strict?: boolean;
    "dry-run"?: boolean;
    serve?: boolean;
    "no-serve"?: boolean;
    "serve-port"?: string;
    sessions?: string;
    open?: boolean;
    report?: boolean;
    "no-html"?: boolean;
    suite?: string;
    rerun?: string;
    outcome?: string;
    export?: string;
    json?: boolean;
    quiet?: boolean;
    out?: string;
    remove?: boolean;
    old?: boolean;
    keep?: string;
    "allow-incomplete"?: boolean;
    "run-title"?: string;
    "run-tag"?: string[];
    "run-device"?: string;
    "run-device-name"?: string;
    version?: boolean;
    help?: boolean;
  };
  let positionals: string[];
  try {
    // Parse against the full schema before deriving the command, so an option
    // value cannot be taken for it (`attest --app ./x exec`).
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        app: { type: "string" },
        "base-url": { type: "string" },
        "runs-root": { type: "string" },
        var: { type: "string", multiple: true },
        tag: { type: "string", multiple: true },
        scenario: { type: "string", multiple: true },
        strict: { type: "boolean" },
        "dry-run": { type: "boolean" },
        // parseArgs has no negation, so the opt-out is its own flag.
        serve: { type: "boolean" },
        "no-serve": { type: "boolean" },
        "serve-port": { type: "string" },
        sessions: { type: "string" },
        open: { type: "boolean" },
        report: { type: "boolean" },
        "no-html": { type: "boolean" },
        suite: { type: "string" },
        rerun: { type: "string" },
        outcome: { type: "string" },
        export: { type: "string" },
        json: { type: "boolean" },
        quiet: { type: "boolean" },
        out: { type: "string" },
        remove: { type: "boolean" },
        old: { type: "boolean" },
        keep: { type: "string" },
        "allow-incomplete": { type: "boolean" },
        "run-title": { type: "string" },
        "run-tag": { type: "string", multiple: true },
        "run-device": { type: "string" },
        "run-device-name": { type: "string" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    }));
  } catch (err) {
    writeErr(`attest: ${(err as Error).message}\nRun 'attest --help' for usage.\n`);
    return EXIT.USAGE;
  }

  const command = positionals[0];
  if (command === undefined || !KNOWN_COMMANDS.has(command)) {
    return run(argv);
  }

  // Global flags are honored after a known subcommand too; version wins over
  // help, as in run().
  if (values.version) {
    writeOut(`${pkg.version}\n`);
    return EXIT.OK;
  }

  if (values.help) {
    writeOut(USAGE);
    return EXIT.OK;
  }

  // A stray positional would run the command over the wrong scope and could
  // pass over what the user meant, so it is a usage error.
  const allowedPositionals = 1 + (POSITIONAL_OPERANDS[command] ?? 0);
  if (positionals.length > allowedPositionals) {
    writeErr(
      `attest: unexpected argument '${positionals[allowedPositionals]}'\nRun 'attest --help' for usage.\n`,
    );
    return EXIT.USAGE;
  }

  // A flag the command never reads is the same false pass as a stray
  // positional: `attest compile --tag smoke` would compile the whole corpus.
  const accepted = COMMAND_OPTIONS[command] ?? new Set<string>();
  for (const [option, value] of Object.entries(values)) {
    if (value === undefined || option === "version" || option === "help") continue;
    if (!accepted.has(option)) {
      writeErr(inapplicableOption(option, command));
      return EXIT.USAGE;
    }
  }

  let vars: Record<string, string>;
  try {
    vars = parseVars(values.var ?? []);
  } catch (err) {
    writeErr(`attest: ${(err as Error).message}\n`);
    return EXIT.USAGE;
  }

  const tags = values.tag ?? [];
  const scenarios = values.scenario ?? [];

  // A blank value (a quoting slip, an unset variable) would otherwise be
  // reported as "no such scenario in scope", or resolve to the cwd.
  for (const [flag, list] of [
    ["--tag", tags],
    ["--scenario", scenarios],
    ["--suite", values.suite === undefined ? [] : [values.suite]],
    ["--rerun", values.rerun === undefined ? [] : [values.rerun]],
    ["--export", values.export === undefined ? [] : [values.export]],
    ["--out", values.out === undefined ? [] : [values.out]],
  ] as const) {
    if (list.some((value) => value.trim().length === 0)) {
      writeErr(`attest: ${flag} expects a non-empty value\n`);
      return EXIT.USAGE;
    }
  }

  if (values.serve === true && values["no-serve"] === true) {
    writeErr("attest: --serve and --no-serve contradict each other\n");
    return EXIT.USAGE;
  }
  if (values.open === true && values["no-serve"] === true) {
    writeErr("attest: --open needs a dashboard to open, which --no-serve refuses to start\n");
    return EXIT.USAGE;
  }
  if (values["no-html"] === true && values.report === true) {
    writeErr("attest: --report asks for the page --no-html refuses to build\n");
    return EXIT.USAGE;
  }
  if (values["no-html"] === true && command === "report" && values.open === true) {
    writeErr("attest: --open has no page to open once --no-html refuses to build it\n");
    return EXIT.USAGE;
  }
  if (values["serve-port"] !== undefined && values["no-serve"] === true) {
    writeErr("attest: --serve-port names a port for a dashboard --no-serve refuses to start\n");
    return EXIT.USAGE;
  }
  if (values.outcome !== undefined && values.rerun === undefined) {
    writeErr("attest: --outcome says which outcomes --rerun selects, and --rerun is not set\n");
    return EXIT.USAGE;
  }
  const rerunOutcomes =
    values.outcome !== undefined ? parseRerunOutcomes(values.outcome) : undefined;
  if (typeof rerunOutcomes === "string") {
    writeErr(`attest: ${rerunOutcomes}\n`);
    return EXIT.USAGE;
  }
  if (command === "export" && (positionals[1] === undefined || values.out === undefined)) {
    writeErr(
      `attest: export needs ${positionals[1] === undefined ? "the run to export" : "--out <dir>"}: attest export <run> --out <dir>\nRun 'attest --help' for usage.\n`,
    );
    return EXIT.USAGE;
  }
  if (values.old === true) {
    // --out and --remove are about one named run; --old always removes what it packed.
    if (positionals[1] !== undefined || values.out !== undefined || values.remove === true) {
      writeErr("attest: pack --old takes only --keep, --app and --runs-root\n");
      return EXIT.USAGE;
    }
  } else if (values.keep !== undefined) {
    writeErr("attest: --keep describes pack --old, which is not set\n");
    return EXIT.USAGE;
  }
  if (values.keep !== undefined && !/^[1-9]\d{0,5}$/.test(values.keep)) {
    // Commands that default to the newest run look for it among plain directories.
    writeErr(`attest: --keep "${values.keep}" must be a whole number of runs, at least 1\n`);
    return EXIT.USAGE;
  }
  if (
    (command === "pack" || command === "unpack") &&
    positionals[1] === undefined &&
    values.old !== true
  ) {
    writeErr(
      `attest: ${command} needs ${command === "pack" ? "the run to pack, or --old" : "the file to unpack"}\nRun 'attest --help' for usage.\n`,
    );
    return EXIT.USAGE;
  }
  let runLabels: RunLabels | undefined;
  if (RUN_LABEL_OPTIONS.some((option) => values[option] !== undefined)) {
    // On export the run may already carry its device; on exec nothing else could.
    if (
      command === "exec" &&
      values["run-device-name"] !== undefined &&
      values["run-device"] === undefined
    ) {
      writeErr("attest: --run-device-name describes --run-device, which is not set\n");
      return EXIT.USAGE;
    }
    try {
      // Checked before anything runs: a bad tag must not surface at export,
      // after an hour of scenarios.
      runLabels = parseRunLabels({
        ...(values["run-title"] !== undefined ? { title: values["run-title"] } : {}),
        ...(values["run-tag"] !== undefined ? { tags: values["run-tag"] } : {}),
        ...(values["run-device"] !== undefined ? { device: values["run-device"] } : {}),
        ...(values["run-device-name"] !== undefined
          ? { deviceName: values["run-device-name"] }
          : {}),
      });
    } catch (err) {
      writeErr(`attest: ${(err as Error).message}\n`);
      return EXIT.USAGE;
    }
  }
  // Digits only: coercing `--serve-port 80x0` to 80 would bind a port nobody
  // asked for.
  let servePort: number | undefined;
  if (values["serve-port"] !== undefined) {
    const raw = values["serve-port"];
    servePort = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isInteger(servePort) || servePort < 1 || servePort > 65_535) {
      writeErr(`attest: --serve-port "${raw}" must be a port number in 1-65535\n`);
      return EXIT.USAGE;
    }
  }
  // Only exec reads ATTEST_SESSIONS: a bad value exported in the shell must not
  // break the other commands.
  const sessions =
    command === "exec" ? parseSessionCap(values.sessions, process.env.ATTEST_SESSIONS) : undefined;
  if (typeof sessions === "string") {
    writeErr(`attest: ${sessions}\n`);
    return EXIT.USAGE;
  }
  // undefined = decide from the TTY (see shouldServeDashboard).
  const serve = values.serve === true ? true : values["no-serve"] === true ? false : undefined;

  const opts: CommandOptions = {
    cwd: process.cwd(),
    ...(values.app !== undefined ? { app: values.app } : {}),
    ...(values["base-url"] !== undefined ? { baseUrl: values["base-url"] } : {}),
    ...(values["runs-root"] !== undefined ? { runsRoot: values["runs-root"] } : {}),
    vars,
    ...(values.strict === true ? { strict: true } : {}),
    dryRun: values["dry-run"] === true,
    ...(serve !== undefined ? { serve } : {}),
    ...(servePort !== undefined ? { servePort } : {}),
    ...(sessions !== undefined ? { sessions } : {}),
    ...(values.open === true ? { open: true } : {}),
    ...(values.report === true ? { report: true } : {}),
    ...(values["no-html"] === true ? { html: false } : {}),
    ...(command !== "exec" && command !== "init" && positionals[1] !== undefined
      ? { run: positionals[1] }
      : {}),
    ...(values.suite !== undefined ? { suite: values.suite } : {}),
    ...(values.rerun !== undefined ? { rerun: values.rerun } : {}),
    ...(rerunOutcomes !== undefined ? { rerunOutcomes } : {}),
    ...(values.export !== undefined ? { exportDir: values.export } : {}),
    ...(values.json === true ? { json: true } : {}),
    ...(values.quiet === true ? { quiet: true } : {}),
    ...(values.out !== undefined ? { out: values.out } : {}),
    ...(values.remove === true ? { remove: true } : {}),
    ...(values.old === true ? { old: true } : {}),
    ...(values.keep !== undefined ? { keep: Number(values.keep) } : {}),
    ...(runLabels !== undefined ? { runLabels } : {}),
    ...(values["allow-incomplete"] === true ? { allowIncomplete: true } : {}),
    // Passed through verbatim; exec resolves the scopes against cwd.
    ...(command === "exec" && positionals.length > 1 ? { scopes: positionals.slice(1) } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(scenarios.length > 0 ? { scenarios } : {}),
    interactive: process.stdout.isTTY === true,
    stdout: (text) => writeOut(text),
    stderr: (text) => writeErr(text),
  };

  switch (command) {
    case "init":
      return initCommand(opts, positionals[1] !== undefined ? { target: positionals[1] } : {});
    case "compile":
      return compileCommand(opts);
    case "verify":
      return verifyCommand(opts);
    case "exec":
      return execCommand(opts);
    case "report":
      return reportCommand(opts);
    case "export":
      return exportCommand(opts);
    case "pack":
      return packCommand(opts);
    case "unpack":
      return unpackCommand(opts);
    case "prune":
      return pruneCommand(opts);
    case "baseline":
      return baselineCommand(opts);
    case "plans":
      return plansCommand(opts);
    default:
      // Unreachable: KNOWN_COMMANDS gated the switch.
      return run(argv);
  }
}

function parseVars(entries: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq <= 0) {
      throw new Error(`--var "${entry}" must be KEY=VALUE`);
    }
    out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

// Run only as the executed entry point, not when a test imports { run }.
// realpathSync resolves the node_modules/.bin symlink npm installs.
const invokedPath = process.argv[1];
const isMain =
  invokedPath !== undefined && import.meta.url === pathToFileURL(realpathSync(invokedPath)).href;
if (isMain) {
  // Pending promises do not keep Node alive: an adapter awaiting an unref'd
  // retry after early guest exit otherwise lets the CLI silently exit 0. Hold
  // one handle until the command settles. Node's maximum timer delay avoids
  // periodic wakeups; the finally below clears it on success and failure.
  const commandLifetime = setInterval(() => undefined, 2_147_483_647);
  // process.exitCode (not process.exit()) lets Node flush pending stdout/stderr
  // before exiting — process.exit() can truncate piped output mid-write.
  void main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      // A command that throws is an infrastructure fault (exit 2), never Node's
      // default exit 1, which the contract reserves for usage errors.
      const message = err instanceof Error ? err.message : String(err);
      writeErr(`attest: ${message}\n`);
      process.exitCode = EXIT.INFRA;
    })
    .finally(() => clearInterval(commandLifetime));
}
