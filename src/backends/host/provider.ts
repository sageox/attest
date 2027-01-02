import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttestError, offense } from "../../app/errors.js";
import type { Diagnostic } from "../../contracts/diagnostic.js";
import { loadBundle, readBundleManifest } from "../../runtime/bundle.js";
import { createDaemonSession } from "../../runtime/daemon.js";
import {
  type ProvisionedSession,
  type SessionProvider,
  type SessionSpec,
  redactAdapterError,
  withRedactedInvokeErrors,
} from "../../runtime/orchestrator/index.js";
import { createSecretValueRedactor, redactJsonLeaves } from "../../runtime/redaction.js";
import {
  hostPathFor,
  materializeSessionFiles,
  sessionBundleDirOf,
} from "../../runtime/session-files.js";
import { stageExecutorPackages } from "./staging.js";

/** What `prepare` is told about the session it gets the device ready for. */
export interface HostSession {
  readonly sessionId: string;
  readonly persona: string;
  readonly scenarioName?: string;
  /** This session's own folder, deleted when it ends. */
  readonly dir: string;
}

export interface PreparedHostSession {
  /** Added to the session's environment, for example which device to drive. Plain values, not secrets. */
  env?: Record<string, string>;
  /** Facts for the report, for example the device's name and system version. */
  diagnostics?: readonly Diagnostic[];
  /** Undoes `prepare`. Runs once, after the session's executors are disposed. */
  release?(): Promise<void> | void;
}

export interface HostSessionProviderOptions {
  /** Names the backend in the report and in refusals, for example `ios-simulator (macOS host)`. */
  name: string;
  /**
   * Gets the device ready before each session: boots it, checks the app is
   * there, resets state. A throw fails the scenario with that message.
   */
  prepare?(session: HostSession): Promise<PreparedHostSession | undefined>;
  /**
   * How many sessions may run at once, whatever `--sessions` says. Defaults to
   * 1: a desktop or a phone has one screen and one pointer.
   */
  maxSessions?: number;
  /** Ceiling for one driver verb. */
  perInvocationTimeoutMs?: number;
}

function adapterOffense(code: string, message: string, subject: string): AttestError {
  return AttestError.of(offense(`attest.host-backend.${code}`, message, subject));
}

/** Hands out `size` places in the order they were asked for. */
class Places {
  readonly #waiting: (() => void)[] = [];
  /** Sessions per scenario instance, holding a place or waiting for one. */
  readonly #gangs = new Map<string, number>();
  #free: number;

  constructor(
    private readonly size: number,
    private readonly name: string,
  ) {
    this.#free = size;
  }

  async take(spec: SessionSpec): Promise<() => void> {
    const gang = spec.scenarioInstanceId ?? spec.sessionId;
    const members = (this.#gangs.get(gang) ?? 0) + 1;
    // A scenario's sessions start together and end together, so one that waits
    // for a place its own scenario holds would wait forever.
    if (members > this.size) {
      throw adapterOffense(
        "too-many-personas",
        `the scenario needs at least ${members} sessions at once, and "${this.name}" runs ${this.size}. Use fewer personas in the scenario, or raise the backend's maxSessions if it really has room`,
        spec.scenarioName ?? spec.sessionId,
      );
    }
    this.#gangs.set(gang, members);
    if (this.#free > 0) this.#free--;
    else await new Promise<void>((ready) => this.#waiting.push(ready));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.#gangs.get(gang) ?? 1) - 1;
      if (left > 0) this.#gangs.set(gang, left);
      else this.#gangs.delete(gang);
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free++;
    };
  }
}

/** Runs every step even when one throws, and then reports the first throw. */
async function all(steps: readonly (() => Promise<unknown> | unknown)[]): Promise<void> {
  const thrown: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      thrown.push(error);
    }
  }
  if (thrown.length > 0) throw thrown[0];
}

/**
 * Sessions that run in this process, on this machine: the base for an executor
 * that drives something a Linux microVM cannot hold, such as a Windows desktop,
 * an iOS simulator or a phone on a cable.
 *
 * It is no sandbox. Scenario code runs as the person who started the run, and
 * the backend enforces no network allowlist and has no browser. Its
 * `capabilities` say so, so the core refuses a project that needs either.
 */
export function hostSessionProvider(options: HostSessionProviderOptions): SessionProvider {
  const { name, maxSessions = 1 } = options;
  if (!Number.isInteger(maxSessions) || maxSessions < 1) {
    throw adapterOffense("config", `maxSessions must be 1 or more, not ${maxSessions}`, name);
  }
  const places = new Places(maxSessions, name);

  async function start(spec: SessionSpec, undo: (() => Promise<unknown> | unknown)[]) {
    const root = mkdtempSync(join(tmpdir(), "attest-host-"));
    // Windows refuses to delete a file that a closing process still holds.
    undo.unshift(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
    const prepared = await options.prepare?.({
      sessionId: spec.sessionId,
      persona: spec.persona,
      ...(spec.scenarioName !== undefined ? { scenarioName: spec.scenarioName } : {}),
      dir: root,
    });
    if (prepared?.release) undo.unshift(() => prepared.release?.());

    const files = join(root, "session");
    materializeSessionFiles(spec.files, files);
    const bundleDir = hostPathFor(files, sessionBundleDirOf(spec.files));
    const manifest = readBundleManifest(bundleDir);
    const daemon = await createDaemonSession({
      sessionId: spec.sessionId,
      manifest,
      modules: await loadBundle(bundleDir, manifest),
      artifactsDir: join(root, "artifacts"),
      baseUrl: spec.baseUrl,
      env: { ...spec.env, ...prepared?.env },
      secretNames: spec.secretNames ?? [],
      // The session is this process, so its environment is this one.
      resolveSecret: (secret) => process.env[secret],
      ...(spec.device !== undefined ? { device: spec.device } : {}),
      ...(spec.scenarioName !== undefined ? { scenarioName: spec.scenarioName } : {}),
      ...(spec.executorPackages?.length
        ? {
            executorPackages: await stageExecutorPackages(
              spec.executorPackages,
              join(root, "packages"),
            ),
          }
        : {}),
      ...(options.perInvocationTimeoutMs !== undefined
        ? { perInvocationTimeoutMs: options.perInvocationTimeoutMs }
        : {}),
    });
    undo.unshift(() => daemon.dispose());
    return { daemon, diagnostics: prepared?.diagnostics };
  }

  return {
    name,
    capabilities: {
      enforcesNetworkAllowlist: false,
      supportsRealBrowser: false,
      supportsExecutorPackages: true,
    },
    async provision(spec): Promise<ProvisionedSession> {
      const secrets = (spec.secretNames ?? []).flatMap((secret) => process.env[secret] ?? []);
      const undo = [await places.take(spec)] as (() => Promise<unknown> | unknown)[];
      try {
        const { daemon, diagnostics } = await start(spec, undo);
        let ended: Promise<void> | undefined;
        return {
          client: withRedactedInvokeErrors(daemon, secrets),
          teardown: () => {
            ended ??= all(undo).catch((error) => {
              throw redactAdapterError(error, secrets);
            });
            return ended;
          },
          // `prepare` is the project's own code, and its words go straight into the report.
          ...(diagnostics !== undefined
            ? {
                diagnostics: redactJsonLeaves(
                  diagnostics,
                  createSecretValueRedactor(secrets),
                ) as Diagnostic[],
              }
            : {}),
        };
      } catch (error) {
        // What stopped the session is the finding; a cleanup that also failed is not.
        await all(undo).catch(() => undefined);
        throw redactAdapterError(error, secrets);
      }
    },
  };
}
