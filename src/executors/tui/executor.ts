/**
 * The `tui` executor's session factory: what the Attest daemon calls once per
 * session. It owns every pseudo-terminal it starts and kills them on dispose;
 * it borrows only the session's browser, and only to draw a screen.
 */
import { constants, accessSync, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { Diagnostic } from "../../contracts/diagnostic.js";
import type { InteractionExecutorFactory } from "../../executor/define-executor.js";
import { MissingSessionResourceError, type SessionResources } from "../../executor/resources.js";
import type {
  ExecutorContext,
  ExecutorOutcome,
  InteractionExecutor,
  RawOf,
} from "../../executor/types.js";
import { PROGRAM_RESUME_TOKEN_ENV, programObservation } from "../../runtime/program-observation.js";
import { newProgramResumeToken } from "../../runtime/program-status.js";
import { sessionSecrets } from "../../runtime/session-secrets.js";
import { type ScreenPayload, createScreenCapturer, maskWhitespaceSplitSecrets } from "../screen.js";
import { type LoadedBackend, loadBackend } from "./pty/load.js";
import {
  type TuiAction,
  type TuiConfig,
  type TuiExit,
  type TuiMatch,
  type TuiObservation,
  type TuiPressPayload,
  type TuiResizePayload,
  type TuiScreenPayload,
  type TuiStartPayload,
  type TuiStopPayload,
  type TuiTypePayload,
  type TuiWait,
  type TuiWaitForPayload,
  payloadSchemas,
  tuiConfigSchema,
} from "./schema.js";
import { screenName } from "./screen-evidence.js";
import { type ScreenMatch, TuiSession, type WaitCondition, type WaitResult } from "./session.js";

// Finished sessions stay readable (a final `screen` after `stop`) until this
// many have piled up; then the oldest is freed. Bounds a long scenario that
// starts many short commands.
const MAX_RETAINED_FINISHED = 16;

// xterm emulates xterm-256color, so that is what the program is told. An
// inherited TERM (`dumb` in many CI runners) would make it draw for a
// terminal it is not talking to.
const TERM = "xterm-256color";

type Kind = TuiAction["kind"];
type Outcome = ExecutorOutcome<unknown>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function diagnostic(severity: Diagnostic["severity"], code: string, text: string): Diagnostic {
  return { severity, code, message: text };
}

function emptyObservation(): TuiObservation {
  return {
    handle: null,
    columns: 0,
    rows: 0,
    lines: [],
    text: "",
    cursor: { row: 0, col: 0 },
    title: null,
    exit: null,
    program: programObservation(undefined),
  };
}

/** The raw result each kind promises, filled with "nothing happened". */
function rawFor(kind: Kind, observation: TuiObservation): unknown {
  if (kind === "start" || kind === "waitFor")
    return { ...observation, match: null, statusMatch: null };
  if (kind === "screen") return { ...observation, captured: false };
  return observation;
}

function describeWait(wait: TuiWait): string {
  if ("text" in wait) {
    const { source, flags } = wait.text.pattern;
    return `the screen to match /${source}/${flags ?? ""}`;
  }
  if ("stable" in wait) return `the screen to stay unchanged for ${wait.stable.ms}ms`;
  const { state, kind, id, after } = wait.status;
  return [
    `status ${Array.isArray(state) ? state.join(" or ") : state}`,
    kind ? `kind ${kind}` : "",
    id !== undefined ? `id ${JSON.stringify(id)}` : "",
    after !== undefined ? `after report ${after}` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

function describeExit(exit: TuiExit | null): string {
  if (exit?.signal) return `killed by ${exit.signal}`;
  if (exit?.code !== null && exit?.code !== undefined) return `exit code ${exit.code}`;
  return "an unreported status";
}

/** The condition a session evaluates, or why the wait cannot be used. */
function compileWait(wait: TuiWait): WaitCondition | string {
  if ("status" in wait) return { kind: "status", wait: wait.status };
  if ("stable" in wait) return { kind: "stable", ms: wait.stable.ms };
  try {
    // `d` reports where each group matched, so the match can be cut from the
    // masked screen; it changes nothing about what matches.
    const regex = new RegExp(wait.text.pattern.source, `${wait.text.pattern.flags ?? ""}d`);
    // A pattern that matches nothing at all would be satisfied by a blank screen.
    if (regex.test("")) return "the pattern matches empty text, so any screen would satisfy it";
    return { kind: "text", regex };
  } catch (error) {
    return `invalid pattern: ${message(error)}`;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Whether `command` would start, looked up as execvp does. Checked up front
 * because node-pty's helper reports a missing command only as exit 1 on a
 * blank screen, which reads like the program failing.
 */
function commandExists(command: string, cwd: string, path: string | undefined): boolean {
  if (command.includes("/"))
    return isExecutableFile(isAbsolute(command) ? command : resolve(cwd, command));
  // An empty entry (`:/usr/bin`, a trailing `:`) is the working directory, as
  // execvp and POSIX shells read it. An unset PATH is no entries, not one empty one.
  return (path === undefined ? [] : path.split(delimiter)).some((dir) =>
    isExecutableFile(join(dir === "" ? cwd : resolve(cwd, dir), command)),
  );
}

/**
 * The program's environment: the host's, then the session's approved
 * bindings, then the action's own `env`, as `cli` builds it. The OSC 7577
 * token is never inherited: the host terminal's token would let the program
 * register a resume command with the terminal Attest itself runs in. A token
 * the action passes is kept, and "" gives the program none.
 */
function programEnv(
  resources: SessionResources,
  requested: Record<string, string> | undefined,
): { env: Record<string, string>; token: string | null } {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined) env[name] = value;
  Object.assign(env, resources.env, requested);
  delete env[PROGRAM_RESUME_TOKEN_ENV];
  const token = requested?.[PROGRAM_RESUME_TOKEN_ENV] ?? newProgramResumeToken();
  if (token) env[PROGRAM_RESUME_TOKEN_ENV] = token;
  env.TERM = requested?.TERM ?? TERM;
  return { env, token: token || null };
}

export const createTuiExecutor: InteractionExecutorFactory<TuiConfig, TuiAction> = (
  config,
  resources,
) => {
  const parsedConfig = tuiConfigSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new Error(`tui executor config is invalid: ${z.prettifyError(parsedConfig.error)}`);
  const settings = parsedConfig.data;
  const sessions = new Map<string, TuiSession>();
  // Starts past the maxSessions check whose program is not registered yet.
  // They hold a slot, or concurrent starts would all pass a check made before
  // any of them spawned.
  let starting = 0;
  let ordinal = 0;
  let disposing: Promise<void> | null = null;
  let fallbackReported = false;

  // Loaded on the first start, so a session that never starts a program
  // never imports a native module.
  let backend: Promise<LoadedBackend> | null = null;
  const loadOnce = () => {
    backend ??= loadBackend(settings.backend);
    return backend;
  };

  // A session without a browser drives terminals fine; it just cannot draw
  // them. Resolved on first use so a run that never asks pays nothing.
  let capture: ReturnType<typeof createScreenCapturer> | null | undefined;
  const capturer = () => {
    if (capture !== undefined) return capture;
    try {
      capture = createScreenCapturer(resources, "tui");
    } catch (error) {
      if (!(error instanceof MissingSessionResourceError)) throw error;
      capture = null;
    }
    return capture;
  };

  // The secrets envelope data is masked with: approved values (all of the env
  // when the session does not say which are secret), what the session has
  // learned so far, and the program's own token. Plain config stays out, as
  // it does there: bulleting `pro` wherever a gap splits it (`help roles`)
  // would rewrite screen text drivers assert on.
  const secretsFor = (session: TuiSession): string[] => [
    ...(resources.secretValues ?? Object.values(resources.env)),
    ...sessionSecrets(resources).values,
    ...(session.token === null ? [] : [session.token]),
  ];

  /**
   * What a verb receives. A terminal wraps a long value at its width and
   * `text` joins the rows with "\n", so a secret printed whole would reach the
   * envelope in pieces its redactor does not join back. Every occurrence that
   * whitespace splits is bulleted here, over the joined text once, and `lines`
   * are cut from that so the two agree. An occurrence the screen holds whole
   * stays for the envelope's redactor, which also sees the credential shape
   * around it. Waits still match the unmasked screen.
   */
  const reported = (session: TuiSession, observation: TuiObservation): TuiObservation => {
    const text = maskWhitespaceSplitSecrets(observation.text, secretsFor(session));
    if (text === observation.text) return observation;
    return { ...observation, text, lines: text.split("\n") };
  };

  const observe = async (session: TuiSession): Promise<TuiObservation> =>
    reported(session, await session.observe());

  /**
   * A text wait's match, cut from the screen it matched once that is masked
   * as {@link reported} masks: a group holding one row's piece of a secret is
   * bulleted though it does not hold the whole secret. Masking keeps every
   * offset, one bullet per character.
   */
  const reportedMatch = (session: TuiSession, found: ScreenMatch | null): TuiMatch | null => {
    if (found === null) return null;
    const screen = maskWhitespaceSplitSecrets(found.screen, secretsFor(session));
    const cut = ([start, end]: [number, number]) => screen.slice(start, end);
    return { text: cut(found.whole), groups: found.groups.map((span) => span && cut(span)) };
  };

  const fail = (
    kind: Kind,
    observation: TuiObservation | null,
    ...diagnostics: Diagnostic[]
  ): Outcome => ({
    status: "failed",
    raw: rawFor(kind, observation ?? emptyObservation()),
    diagnostics,
  });

  const done = (session: TuiSession, raw: unknown, diagnostics: Diagnostic[] = []): Outcome => {
    const fault = session.takeFault();
    if (fault) diagnostics.push(diagnostic("warning", "tui.output-fault", fault));
    return { status: "completed", raw, ...(diagnostics.length > 0 ? { diagnostics } : {}) };
  };

  const lookup = (kind: Kind, handle: string): TuiSession | Outcome => {
    const session = sessions.get(handle);
    if (session) return session;
    return fail(
      kind,
      null,
      diagnostic(
        "error",
        "tui.unknown-handle",
        `no terminal program has handle ${JSON.stringify(handle)} in this session: it was never started here, or it finished long enough ago to be freed`,
      ),
    );
  };

  const exitedFailure = (kind: Kind, session: TuiSession, observation: TuiObservation) =>
    fail(
      kind,
      observation,
      diagnostic(
        "error",
        "tui.exited",
        `${basename(session.command)} has already exited (${describeExit(session.exit)}); start it again to interact with it`,
      ),
    );

  /** Turns a finished wait into the action's outcome; `cleanup` stops the program first. */
  const settleWait = async (
    kind: Kind,
    session: TuiSession,
    wait: TuiWait,
    timeoutMs: number,
    result: WaitResult,
    cleanup: boolean,
  ): Promise<Outcome> => {
    // An invocation abort ends the target program, as `cli` does; a failed
    // `until` cleans up the program it just started.
    if (result.kind === "aborted" || (cleanup && result.kind !== "matched"))
      await session.stop("SIGKILL");
    const observation = await observe(session);
    const awaited = describeWait(wait);
    const name = basename(session.command);
    switch (result.kind) {
      case "matched":
        return done(session, {
          ...observation,
          match: reportedMatch(session, result.match),
          statusMatch: result.statusMatch,
        });
      case "exited": {
        const helper = session.helperOutput().trim();
        return fail(
          kind,
          observation,
          diagnostic(
            "error",
            "tui.exited-before-wait",
            `${name} ended (${describeExit(session.exit)}) before ${awaited}; the observation holds its last screen${helper ? `. The terminal backend said: ${helper}` : ""}`,
          ),
        );
      }
      case "timeout":
        return {
          status: "timeout",
          raw: rawFor(kind, observation),
          diagnostics: [
            diagnostic(
              "error",
              "tui.wait-timeout",
              `${name} did not get to ${awaited} within ${timeoutMs}ms. Either it is slower than that (${kind === "start" ? "raise defaultTimeoutMs on the tui executor" : "raise this wait's timeoutMs, or defaultTimeoutMs on the tui executor"}) or it never will: the observation's screen shows where it stopped${cleanup ? ", and it was stopped" : ""}`,
            ),
          ],
        };
      case "aborted":
        return {
          status: "timeout",
          raw: rawFor(kind, observation),
          diagnostics: [
            diagnostic(
              "error",
              "tui.invocation-aborted",
              `the verb's invocation budget ran out while waiting for ${awaited}, so ${name} was stopped. This wait's own ${timeoutMs}ms deadline did not fire, so raising timeoutMs will not help: raise perInvocationTimeoutMs on the backend, or split the verb`,
            ),
          ],
        };
    }
  };

  const evictFinished = (): void => {
    const finished = [...sessions.values()].filter((session) => session.exit !== null);
    while (finished.length > MAX_RETAINED_FINISHED) {
      const oldest = finished.shift();
      if (!oldest) break;
      sessions.delete(oldest.handle);
      void oldest.dispose();
    }
  };

  const start = async (payload: TuiStartPayload, ctx: ExecutorContext): Promise<Outcome> => {
    const name = basename(payload.command);
    if (disposing)
      return fail(
        "start",
        null,
        diagnostic("error", "tui.disposed", "the tui executor is shutting down"),
      );
    const until = payload.until ? compileWait(payload.until) : null;
    if (typeof until === "string")
      return fail("start", null, diagnostic("error", "tui.invalid-wait", until));
    const cwd = payload.cwd ?? process.cwd();
    // Checked here because both backends report a missing directory the same
    // way as a missing command.
    if (!isDirectory(cwd))
      return fail(
        "start",
        null,
        diagnostic(
          "error",
          "tui.missing-cwd",
          `cannot start ${name}: its working directory ${JSON.stringify(cwd)} does not exist in the session`,
        ),
      );
    const live =
      [...sessions.values()].filter((session) => session.exit === null).length + starting;
    if (live >= settings.maxSessions)
      return fail(
        "start",
        null,
        diagnostic(
          "error",
          "tui.session-limit",
          `this session already runs or is starting ${live} terminal programs, the tui executor's maxSessions; stop one first, or raise maxSessions`,
        ),
      );
    // The slot is taken in the same synchronous turn as the check above, and
    // freed in the same turn the program is registered (or the start fails).
    starting += 1;
    let loaded: LoadedBackend;
    let session: TuiSession;
    try {
      try {
        loaded = await loadOnce();
      } catch (error) {
        return fail("start", null, diagnostic("error", "tui.no-backend", message(error)));
      }
      // dispose() picks the programs to kill when it begins, so one spawned
      // after that would outlive it. Nothing from here to `sessions.set`
      // awaits, so no dispose can begin between this check and registration.
      if (disposing)
        return fail(
          "start",
          null,
          diagnostic(
            "error",
            "tui.disposed",
            `the tui executor began shutting down while ${name} was starting, so it was not started`,
          ),
        );
      const { env, token } = programEnv(resources, payload.env);
      if (!commandExists(payload.command, cwd, env.PATH))
        return fail(
          "start",
          null,
          diagnostic(
            "error",
            "tui.command-not-found",
            payload.command.includes("/")
              ? `cannot start ${JSON.stringify(payload.command)}: no executable file is at that path in the session`
              : `cannot start ${JSON.stringify(payload.command)}: it is not an executable on the session's PATH (install it in the session image, or pass its absolute path)`,
          ),
        );
      // The token becomes a session secret before the program can print it,
      // as `cli` does: a verb that returns what the screen shows has it masked
      // in the envelope, diagnostics and evidence. The raw observation the
      // driver reads keeps it where the screen holds it whole, and bullets it
      // where the terminal wrapped it (see `reported`). A registry too full to
      // take it refuses the start, so the program never holds a token nothing
      // would mask.
      if (token !== null) {
        try {
          sessionSecrets(resources).add([token]);
        } catch {
          return fail(
            "start",
            null,
            diagnostic(
              "error",
              "tui.secret-registry-full",
              `cannot start ${name}: the session's secret registry cannot hold its OSC 7577 token`,
            ),
          );
        }
      }
      const handle = `tui-${++ordinal}`;
      try {
        session = new TuiSession({
          handle,
          backend: loaded.backend,
          command: payload.command,
          args: payload.args ?? [],
          cwd,
          env,
          token,
          columns: payload.columns ?? settings.defaultColumns,
          rows: payload.rows ?? settings.defaultRows,
          tag: payload.tag ?? null,
        });
      } catch (error) {
        return fail(
          "start",
          null,
          diagnostic(
            "error",
            "tui.spawn-failed",
            `could not start ${name} with the ${loaded.backend.name} backend: ${message(error)}. The command exists, so the terminal backend failed here; set backend "${loaded.backend.name === "script" ? "node-pty" : "script"}" on the tui executor to tell a backend fault from a program one`,
          ),
        );
      }
      sessions.set(handle, session);
    } finally {
      starting -= 1;
    }
    evictFinished();
    const diagnostics: Diagnostic[] = [];
    if (loaded.fallback !== null && !fallbackReported) {
      fallbackReported = true;
      diagnostics.push(
        diagnostic(
          "info",
          "tui.backend-fallback",
          `terminals run on the script(1) backend, which cannot resize: ${loaded.fallback}`,
        ),
      );
    }
    if (until === null || payload.until === undefined)
      return done(session, rawFor("start", await observe(session)), diagnostics);
    const result = await session.waitFor(until, settings.defaultTimeoutMs, ctx.signal);
    const outcome = await settleWait(
      "start",
      session,
      payload.until,
      settings.defaultTimeoutMs,
      result,
      true,
    );
    return { ...outcome, diagnostics: [...diagnostics, ...(outcome.diagnostics ?? [])] };
  };

  const waitFor = async (payload: TuiWaitForPayload, ctx: ExecutorContext): Promise<Outcome> => {
    const session = lookup("waitFor", payload.handle);
    if (!(session instanceof TuiSession)) return session;
    const { handle: _handle, timeoutMs: requested, ...wait } = payload;
    const condition = compileWait(wait);
    if (typeof condition === "string")
      return fail("waitFor", null, diagnostic("error", "tui.invalid-wait", condition));
    const timeoutMs = requested ?? settings.defaultTimeoutMs;
    const result = await session.waitFor(condition, timeoutMs, ctx.signal);
    return settleWait("waitFor", session, wait, timeoutMs, result, false);
  };

  const type = async (payload: TuiTypePayload): Promise<Outcome> => {
    const session = lookup("type", payload.handle);
    if (!(session instanceof TuiSession)) return session;
    if (session.exit !== null) return exitedFailure("type", session, await observe(session));
    session.type(payload.text);
    return done(session, await observe(session));
  };

  const press = async (payload: TuiPressPayload): Promise<Outcome> => {
    const session = lookup("press", payload.handle);
    if (!(session instanceof TuiSession)) return session;
    if (session.exit !== null) return exitedFailure("press", session, await observe(session));
    await session.press(payload.keys);
    return done(session, await observe(session));
  };

  const screen = async (payload: TuiScreenPayload, ctx: ExecutorContext): Promise<Outcome> => {
    const session = lookup("screen", payload.handle);
    if (!(session instanceof TuiSession)) return session;
    // Drawn from the unmasked screen; the driver gets it as `reported` masks it.
    const observation = await session.observe();
    const draw = capturer();
    if (draw === null)
      return done(session, rawFor("screen", reported(session, observation)), [
        diagnostic(
          "warning",
          "tui.screen-skipped",
          "the terminal was not drawn: this session has no browser to draw with. An Attest release with executor packages starts a render-only browser for executors that declare it, as this one does; older releases start one only for web steps",
        ),
      ]);
    const status = session.status();
    const capturePayload: ScreenPayload = {
      surface: "tui",
      command: session.tag ?? screenName(session.command, session.args),
      // The capturer masks the original text in one pass, with the program's
      // own OSC 7577 token passed as `secrets` beside the session's secrets
      // (start learned it there too; passing it keeps the picture masked
      // without that registry), and finds both where a row break splits them.
      // Masking the token first would cut a session secret that contains it,
      // and draw the rest. The raw observation below is masked the same way
      // for split occurrences only (`reported`): a whole one stays for the
      // envelope's redactor, while a picture masks both.
      text: observation.text,
      columns: observation.columns,
      rows: observation.rows,
      rowLabel: payload.label ?? null,
      ...(status && status.state !== "clear"
        ? { status: { state: status.state, kind: status.kind, progress: status.progress } }
        : {}),
    };
    const drawn = await draw(capturePayload, ctx.signal, {
      secrets: session.token === null ? [] : [session.token],
    });
    const fault = session.takeFault();
    const diagnostics = [
      ...(drawn.diagnostic ? [drawn.diagnostic] : []),
      ...(fault ? [diagnostic("warning", "tui.output-fault", fault)] : []),
    ];
    return {
      // A picture that could not be drawn is a warning, never a failed step:
      // the step's verdict does not depend on it. Only the step's own budget
      // running out (an aborted invocation) is a timeout.
      status: ctx.signal.aborted ? "timeout" : "completed",
      raw: { ...reported(session, observation), captured: drawn.captured },
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
      ...(drawn.evidence ? { evidence: drawn.evidence } : {}),
      subAction: {
        label: drawn.label,
        ...(drawn.page ? { page: drawn.page } : {}),
      },
    };
  };

  const resize = async (payload: TuiResizePayload): Promise<Outcome> => {
    const session = lookup("resize", payload.handle);
    if (!(session instanceof TuiSession)) return session;
    if (!session.canResize)
      return fail(
        "resize",
        await observe(session),
        diagnostic(
          "error",
          "tui.resize-unsupported",
          `this terminal runs on the script(1) backend, which cannot resize a running program; set backend "node-pty" on the tui executor (it needs node-pty installed for this platform)`,
        ),
      );
    if (session.exit !== null) return exitedFailure("resize", session, await observe(session));
    await session.resize(payload.columns, payload.rows);
    return done(session, await observe(session));
  };

  const stop = async (payload: TuiStopPayload): Promise<Outcome> => {
    const session = lookup("stop", payload.handle);
    if (!(session instanceof TuiSession)) return session;
    const confirmed = await session.stop(payload.signal ?? "SIGTERM");
    const observation = await observe(session);
    if (!confirmed)
      return fail(
        "stop",
        observation,
        diagnostic(
          "error",
          "tui.stop-unconfirmed",
          `could not confirm that ${basename(session.command)} and every process in its group are gone; something in the group survived SIGKILL or the platform did not report its exit`,
        ),
      );
    return done(session, observation);
  };

  const run = async (action: TuiAction, ctx: ExecutorContext): Promise<Outcome> => {
    const kind = action.kind;
    const schema = payloadSchemas[kind] as z.ZodType | undefined;
    if (schema === undefined)
      return fail(
        kind,
        null,
        diagnostic(
          "error",
          "tui.unknown-action",
          `the tui executor has no ${JSON.stringify(kind)} action`,
        ),
      );
    const parsed = schema.safeParse(action.payload);
    if (!parsed.success)
      // Issues name paths and rules, never the values: a payload can carry typed secrets.
      return fail(
        kind,
        null,
        diagnostic(
          "error",
          "tui.invalid-payload",
          `invalid tui ${kind} payload: ${z.prettifyError(parsed.error)}`,
        ),
      );
    try {
      switch (kind) {
        case "start":
          return await start(parsed.data as TuiStartPayload, ctx);
        case "type":
          return await type(parsed.data as TuiTypePayload);
        case "press":
          return await press(parsed.data as TuiPressPayload);
        case "waitFor":
          return await waitFor(parsed.data as TuiWaitForPayload, ctx);
        case "screen":
          return await screen(parsed.data as TuiScreenPayload, ctx);
        case "resize":
          return await resize(parsed.data as TuiResizePayload);
        case "stop":
          return await stop(parsed.data as TuiStopPayload);
      }
    } catch (error) {
      return fail(
        kind,
        null,
        diagnostic("error", "tui.internal-error", `tui ${kind} failed: ${message(error)}`),
      );
    }
  };

  const instance: InteractionExecutor<TuiAction> = {
    id: "tui",
    async execute<A extends TuiAction>(
      action: A,
      ctx: ExecutorContext,
    ): Promise<ExecutorOutcome<RawOf<A>>> {
      return (await run(action, ctx)) as ExecutorOutcome<RawOf<A>>;
    },
    /** Kills every program this executor started. Idempotent; rejects if a kill could not be confirmed. */
    dispose(): Promise<void> {
      disposing ??= (async () => {
        const results = await Promise.all(
          [...sessions.values()].map(async (session) => ({
            handle: session.handle,
            confirmed: await session.dispose(),
          })),
        );
        sessions.clear();
        const unconfirmed = results.filter((result) => !result.confirmed).map((r) => r.handle);
        if (unconfirmed.length > 0)
          throw new Error(
            `tui executor could not confirm that these programs' process groups were killed: ${unconfirmed.join(", ")}`,
          );
      })();
      return disposing;
    },
  };
  return instance;
};
