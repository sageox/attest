import { z } from "zod";
import { AttestError, offense } from "../app/errors.js";
import { defineSurface } from "../app/surface.js";
import type { SurfaceDefinition } from "../app/surface.js";
import type { Diagnostic } from "../contracts/diagnostic.js";
import type { JsonObject } from "../contracts/json.js";
import { defineExecutor } from "../executor/define-executor.js";
import type { InteractionExecutorFactory } from "../executor/define-executor.js";
import { MissingSessionResourceError } from "../executor/resources.js";
import type {
  ExecutorContext,
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutor,
  RawOf,
} from "../executor/types.js";
import type { ProgramObservation } from "../runtime/process-types.js";
import {
  emptyProgramObservation,
  programStatusDiagnostic,
} from "../runtime/program-observation.js";
import { isCredentialKey } from "../runtime/redaction.js";
import type { SubprocessSessionResource } from "../runtime/resources.js";
import { withoutCutLine } from "../runtime/subproc.js";
import { type CliLiveAction, cliLiveActions, cliLiveSchemas } from "./cli-actions.js";
import { type ScreenPayload, createScreenCapturer } from "./screen.js";

/**
 * Built-in `cli` executor. It owns no process client: it leases the session's
 * supervised subprocess runner (ADR-002), which does secret redaction and
 * artifact routing.
 *
 * A command that exits non-zero or is not found (exit 127) is `completed` with
 * the exit code in the data; assertions on `.data.exitCode` decide pass or fail.
 */

export const cliConfigSchema = z.strictObject({
  maxLiveProcesses: z.number().int().positive().default(8),
  maxRetainedProcesses: z.number().int().positive().default(50),
  // Per-call fallback timeout. 5 min matches the subprocess runner's default:
  // long enough for a slow build or test command, bounded so one stuck command
  // cannot hang the runner.
  defaultTimeoutMs: z
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),
});

export type CliConfig = z.infer<typeof cliConfigSchema>;

type ResolvedCliConfig = CliConfig;

/** Throws an AttestError when the config fails the schema. */
export function resolveCliConfig(raw: unknown): ResolvedCliConfig {
  const parsed = cliConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw AttestError.of(
      offense(
        "attest.cli.invalid-config",
        `cli executor config is invalid: ${z.prettifyError(parsed.error)}`,
        "cli",
      ),
    );
  }
  return parsed.data;
}

export interface CliRunInput {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Working directory for the child. Omitted: the runner's own cwd. */
  cwd?: string;
  /** Written to the child's stdin in one shot, then EOF. */
  stdin?: string;
  /** Overrides the executor's configured `defaultTimeoutMs` for this call. */
  timeoutMs?: number;
  /** Short label for the diagnostic log and the artifact filename. */
  tag?: string;
  /**
   * Draw the run as a terminal screenshot: the command line, then what it
   * printed, with the program's OSC 7501 status as a chip. Needs the
   * session's browser, which `cli` does not start by itself (most runs never
   * draw): register `screenExecutor` to get a render-only one. Without a
   * browser the run still runs and the screen is skipped.
   */
  screen?: boolean;
}

// `null`, never `undefined`, for unset fields so the payload stays plain JSON.
// A type literal, not an interface, to satisfy JsonObject's index signature.
type CliRunPayload = {
  env?: Record<string, string>;
  command: string;
  args: string[];
  cwd: string | null;
  stdin: string | null;
  timeoutMs: number | null;
  tag: string | null;
  screen?: boolean;
};

/** The result of one subprocess invocation. A non-zero `exitCode` is still a
 *  `completed` outcome. */
export type CliRunRaw = {
  command: string;
  args: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** True iff the runner killed the child on the per-call timeout (exit 124). */
  timedOut: boolean;
  /** True iff the child never started (missing binary, missing cwd, EACCES);
   *  exit 127 in that case. A command that started may also exit 127, so this
   *  flag, not the code, says "not found". */
  spawnFailed: boolean;
  /** The startup errno (`"ENOENT"`, `"EACCES"`, …) when `spawnFailed`, else null. */
  spawnErrorCode: string | null;
  /** Monotonic 1-based invocation index across the runner's session lifetime. */
  ordinal: number;
  /**
   * What the program reported about itself over OSC 7501 (status) and OSC
   * 7577 (resume). Self-reported: assert on real outcomes, not on this alone.
   */
  program: ProgramObservation;
};

export type CliAction = CliRunAction | CliLiveAction;

const cliRunPayloadSchema = z.strictObject({
  command: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().nullable().default(null),
  stdin: z.string().nullable().default(null),
  timeoutMs: z.number().int().positive().nullable().default(null),
  tag: z.string().nullable().default(null),
  env: z.record(z.string(), z.string()).optional(),
  screen: z.boolean().optional(),
});

export type CliRunAction = InteractionAction<"cli", "run", CliRunPayload, CliRunRaw>;

function normalizeRun(input: CliRunInput): CliRunPayload {
  return {
    ...(input.env ? { env: input.env } : {}),
    command: input.command,
    args: input.args ?? [],
    cwd: input.cwd ?? null,
    stdin: input.stdin ?? null,
    timeoutMs: input.timeoutMs ?? null,
    tag: input.tag ?? null,
    ...(input.screen ? { screen: true } : {}),
  };
}

/**
 * Node reports a missing working directory with the same `spawn <cmd> ENOENT`
 * as a binary missing from PATH, so the message names both causes when the
 * action set a `cwd`.
 */
function commandNotFoundCauses(p: CliRunPayload): string {
  const notOnPath = `"${p.command}" is not installed on the session's PATH`;
  if (p.cwd === null) return `exit 127 is command-not-found: ${notOnPath}.`;
  return [
    "exit 127 is command-not-found, which here has two causes with the identical ENOENT:",
    `the working directory "${p.cwd}" does not exist in the session (check this first — it is this action's own config),`,
    `or ${notOnPath}.`,
  ].join(" ");
}

/**
 * EACCES is not narrowed to "add the execute bit": execve(2) also reports it
 * for a directory without search permission and for a `noexec` mount.
 */
function spawnFailureCauses(p: CliRunPayload, code: string | null): string {
  if (code === "ENOENT") return commandNotFoundCauses(p);
  if (code === "EACCES") {
    return `exit 127 is a failed spawn (EACCES): the session was denied execution of "${p.command}" — a missing execute bit, a directory on its (or its interpreter's) path without search permission, or a noexec mount; the runner's stderr carries the OS message.`;
  }
  return `exit 127 is a failed spawn (${code ?? "unknown"}): "${p.command}" never started; the runner's stderr carries the OS message.`;
}

/** Throws MissingSessionResourceError when the session has no subprocess runner. */
// A laptop terminal. Attest masks the whole text, then draws its first rows.
const TERMINAL_COLUMNS = 100;
const TERMINAL_ROWS = 30;
// The screen executor's bound on the text as printed: past it a capture is
// refused, so the run is reported undrawn rather than cut (a cut can split a
// secret past the masker).
const TERMINAL_MAX_BYTES = 1024 * 1024;
const SUBCOMMAND_WORD = /^[a-z][a-z-]*$/;

/**
 * A terminal screen's name: the program and up to three subcommand words
 * ("git remote add"). Ids, paths and flags stop it, because they change every
 * run and a screen keyed on them would be a new page each time.
 */
export function terminalScreenName(command: string, args: readonly string[]): string {
  const words = [command.split(/[\\/]/).at(-1) || command];
  for (const arg of args) {
    if (words.length === 4 || !SUBCOMMAND_WORD.test(arg)) break;
    words.push(arg);
  }
  return words.join(" ");
}

/**
 * An argument as the prompt line shows it. Quoted only around whitespace, and
 * never escaped inside: shell escaping would rewrite a secret's characters
 * (`rose'Quartz` into `'rose'\''Quartz'`) where no masker recognizes it.
 */
function displayArg(arg: string): string {
  return arg === "" || /\s/.test(arg) ? `"${arg}"` : arg;
}

/**
 * The run as its terminal showed it: the prompt line, then stdout and stderr.
 * A stream the runner `cut` at its cap loses its first line, which can open
 * with the tail of a secret whose start was cut away. The caller masks each
 * stream whole BEFORE that: a multi-line secret that opens on the dropped line
 * would leave its later lines with nothing to match. The capturer masks the
 * result again, prompt line included, with the run's own secrets.
 */
export function terminalScreenOf(
  raw: CliRunRaw,
  cut: { stdout: boolean; stderr: boolean } = { stdout: false, stderr: false },
): ScreenPayload | null {
  const program = raw.command.split(/[\\/]/).at(-1) || raw.command;
  const printed = [withoutCutLine(raw.stdout, cut.stdout), withoutCutLine(raw.stderr, cut.stderr)]
    .filter((stream) => stream.trim() !== "")
    .map((stream) => stream.replace(/\n+$/, ""))
    .join("\n");
  const text = `$ ${[program, ...raw.args.map(displayArg)].join(" ")}\n${printed}`;
  if (Buffer.byteLength(text) > TERMINAL_MAX_BYTES) return null;
  const status = raw.program.status;
  return {
    surface: "tui",
    command: terminalScreenName(raw.command, raw.args),
    text,
    columns: TERMINAL_COLUMNS,
    rows: TERMINAL_ROWS,
    rowLabel: null,
    ...(status && status.state !== "clear"
      ? { status: { state: status.state, kind: status.kind, progress: status.progress } }
      : {}),
  };
}

export const createCliExecutor: InteractionExecutorFactory<CliConfig, CliAction> = (
  config,
  resources,
) => {
  const resolved = resolveCliConfig(config);
  const subprocess = resources.require("subprocess") as SubprocessSessionResource;
  // Optional: a session without a browser runs CLI steps fine; it just cannot
  // draw them. Resolved on first use so a run that never asks pays nothing.
  let capture: ReturnType<typeof createScreenCapturer> | null | undefined;
  const capturer = () => {
    if (capture !== undefined) return capture;
    try {
      capture = createScreenCapturer(resources, "cli");
    } catch (error) {
      if (!(error instanceof MissingSessionResourceError)) throw error;
      capture = null;
    }
    return capture;
  };
  subprocess.configureLimits(resolved);
  const instance: InteractionExecutor<CliAction> = {
    id: "cli",
    async execute<A extends CliAction>(
      action: A,
      ctx: ExecutorContext,
    ): Promise<ExecutorOutcome<RawOf<A>>> {
      if (action.kind !== "run") {
        const schema = cliLiveSchemas[action.kind];
        const parsed = schema?.safeParse(action.payload);
        if (!parsed?.success)
          return {
            status: "failed",
            raw: {
              handle: null,
              completion: null,
              stdout: "",
              stderr: "",
              ranges: {
                stdout: { start: 0, end: 0, truncated: false },
                stderr: { start: 0, end: 0, truncated: false },
              },
              program: emptyProgramObservation(),
              ...(action.kind === "start" || action.kind === "waitFor" ? { match: null } : {}),
              ...(action.kind === "waitFor" ? { statusMatch: null } : {}),
              ...(action.kind === "write" ? { bytesWritten: 0, stdinEnded: false } : {}),
            } as RawOf<A>,
            diagnostics: [
              offense("attest.cli.invalid-payload", "Invalid CLI action payload", "cli"),
            ],
          };
        // Guest-authored JSON bypasses the host constructors, so it is checked here.
        const options = {
          ...parsed.data,
          timeoutMs:
            "timeoutMs" in parsed.data
              ? (parsed.data.timeoutMs ?? resolved.defaultTimeoutMs)
              : resolved.defaultTimeoutMs,
          signal: ctx.signal,
        };
        const result = await (
          subprocess[action.kind] as (options: unknown) => Promise<ExecutorOutcome<unknown>>
        )(options);
        return result as ExecutorOutcome<RawOf<A>>;
      }
      const validation = cliRunPayloadSchema.safeParse(action.payload);
      if (!validation.success)
        return {
          status: "failed",
          raw: {
            command: "",
            args: [],
            exitCode: -1,
            stdout: "",
            stderr: "",
            durationMs: 0,
            timedOut: false,
            spawnFailed: false,
            spawnErrorCode: null,
            ordinal: 0,
            program: emptyProgramObservation(),
          } as RawOf<A>,
          diagnostics: [offense("attest.cli.invalid-payload", "Invalid CLI run payload", "cli")],
        };
      const p = validation.data;
      // The runner reports a spawn failure as exit 127 instead of rejecting;
      // an unexpected reject still becomes a `failed` outcome.
      let result: Awaited<ReturnType<SubprocessSessionResource["run"]>>;
      try {
        result = await subprocess.run({
          command: p.command,
          args: p.args,
          ...(p.env ? { env: p.env } : {}),
          ...(p.cwd !== null ? { cwd: p.cwd } : {}),
          ...(p.stdin !== null ? { stdin: p.stdin } : {}),
          timeoutMs: p.timeoutMs ?? resolved.defaultTimeoutMs,
          ...(p.tag !== null ? { tag: p.tag } : {}),
          // Without the invocation signal the runner's per-call cap is the only
          // kill path, and an outer timeout would leave the child orphaned.
          signal: ctx.signal,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          status: "failed",
          raw: {
            command: p.command,
            args: p.args,
            exitCode: -1,
            stdout: "",
            stderr: "",
            durationMs: 0,
            timedOut: false,
            spawnFailed: false,
            spawnErrorCode: null,
            ordinal: 0,
            program: emptyProgramObservation(),
          } as RawOf<A>,
          diagnostics: [offense("attest.cli.execute-error", `cli run failed: ${message}`, "cli")],
        };
      }

      const raw: CliRunRaw = {
        command: result.command,
        args: result.args,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
        timedOut: result.timedOut,
        spawnFailed: result.spawnFailed,
        spawnErrorCode: result.spawnErrorCode,
        ordinal: result.ordinal,
        program: result.program,
      };
      // The diagnostic carries byte counts, not the streams: those ride in
      // `raw` and in the runner's redacted transcript artifact.
      const summary = `${p.command}${p.args.length > 0 ? ` ${p.args.join(" ")}` : ""} → exit ${result.exitCode}${result.timedOut ? " (timed out)" : ""} in ${result.durationMs}ms`;
      const diagnostics: Diagnostic[] = [
        {
          severity: "info",
          code: "attest.cli.command-result",
          message: result.spawnFailed
            ? `${summary}. ${spawnFailureCauses(p, result.spawnErrorCode)}`
            : summary,
          detail: {
            command: result.command,
            args: result.args,
            exitCode: result.exitCode,
            durationMs: result.durationMs,
            timedOut: result.timedOut,
            spawnFailed: result.spawnFailed,
            spawnErrorCode: result.spawnErrorCode,
            ordinal: result.ordinal,
            stdoutBytes: Buffer.byteLength(result.stdout, "utf8"),
            stderrBytes: Buffer.byteLength(result.stderr, "utf8"),
          } as JsonObject,
        },
      ];
      const reported = programStatusDiagnostic(result.command, result.program);
      if (reported) diagnostics.push(reported);
      // An invocation abort while the call was in flight is also a timeout.
      const timedOut = result.timedOut || ctx.signal.aborted;
      if (timedOut) {
        const capMs = p.timeoutMs ?? resolved.defaultTimeoutMs;
        diagnostics.push(
          offense(
            "attest.cli.timeout",
            // Which budget fired decides the fix: raising the per-call cap
            // does nothing when the invocation budget ran out.
            ctx.signal.aborted
              ? `cli command "${p.command}" was killed because the verb's invocation budget ran out — not this call's ${capMs}ms per-call cap, so raising \`timeoutMs\` on the action will not help; raise \`perInvocationTimeoutMs\` on the backend adapter config or split the verb`
              : `cli command "${p.command}" did not finish within its ${capMs}ms per-call cap and was killed: either the cap is too small for a legitimately slow command (raise \`timeoutMs\` on the action or \`defaultTimeoutMs\` on the cli executor) or the command hung — its captured stdout/stderr show where it stopped`,
            "cli",
          ),
        );
      }
      let drawn: Awaited<ReturnType<NonNullable<typeof capture>>> | undefined;
      if (p.screen) {
        // A per-call credential (`env: { API_TOKEN }`) is not a session
        // secret, so nothing else would mask it if the child printed it.
        const credentials = Object.entries(p.env ?? {})
          .filter(([name, value]) => value !== "" && isCredentialKey(name))
          .map(([, value]) => value);
        const secrets = [...(result.drawSecrets ?? []), ...credentials];
        const draw = capturer();
        // Each stream masked whole before terminalScreenOf drops a cut line.
        const shown = draw
          ? {
              ...raw,
              stdout: draw.mask(raw.stdout, { secrets }),
              stderr: draw.mask(raw.stderr, { secrets }),
            }
          : raw;
        const screen = terminalScreenOf(shown, result.truncated);
        if (screen && draw) {
          drawn = await draw(screen, ctx.signal, { secrets });
          if (drawn.diagnostic) diagnostics.push(drawn.diagnostic);
        } else {
          diagnostics.push({
            severity: "warning",
            code: "attest.cli.screen-skipped",
            message: screen
              ? "the run's terminal was not drawn: this session has no browser to draw with"
              : "the run's terminal was not drawn: its output is over the 1 MiB a screen can hold",
          });
        }
      }
      return {
        // Read again after the capture: an abort that lands while the screen
        // is drawn means the invocation's budget ran out all the same.
        status: timedOut || ctx.signal.aborted ? "timeout" : "completed",
        raw: raw as RawOf<A>,
        diagnostics,
        ...(drawn?.evidence ? { evidence: drawn.evidence } : {}),
        ...(drawn?.page ? { subAction: { label: drawn.label, page: drawn.page } } : {}),
      };
    },
  };
  return instance;
};

export const cliExecutor = defineExecutor({
  id: "cli",
  // Derived from the schema so the manifest default and resolveCliConfig
  // cannot diverge.
  defaults: cliConfigSchema.parse({}),
  configSchema: cliConfigSchema,
  // Empty: the runner writes the stdout/stderr transcript to the run-dir
  // artifact, so this executor emits no phase-scoped evidence.
  evidence: {},
  // The session daemon resolves the factory by this export name.
  runtime: { module: "@sageox/attest", exportName: "createCliExecutor" },
  actions: {
    ...cliLiveActions,
    run: (input: CliRunInput): CliRunAction => ({
      executor: "cli",
      kind: "run",
      payload: normalizeRun(input),
    }),
  },
});

/** Surface preset for the CLI address space. Separate from the executor type:
 *  a driver on any surface may dispatch a cli action. */
export const cliSurface: SurfaceDefinition<"cli"> = defineSurface({ id: "cli" });
