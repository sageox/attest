import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Diagnostic } from "../../contracts/diagnostic.js";
import { PREPARE_TRANSPORT_TIMEOUT_MS } from "../../runtime/cleanup-limits.js";

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { closeSync, copyFileSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { basename, join } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";

import { AttestError, offense } from "../../app/errors.js";
import type { JsonObject } from "../../contracts/json.js";
import type { ScenarioOutcome } from "../../contracts/report.js";
import type { CallAddress } from "../../contracts/run-spec.js";
import type { RuntimeEnvelope } from "../../contracts/runtime-envelope.js";
import type {
  DaemonArtifact,
  DaemonClient,
  DaemonHealth,
  InvokeOptions,
  ScreencastFrame,
  VerbInventoryEntry,
} from "../../runtime/daemon.js";
import type {
  BackendCapabilities,
  BackendCleanupResult,
  ProvisionedSession,
  SessionProvider,
  SessionSpec,
} from "../../runtime/orchestrator/provider.js";
import {
  redactAdapterError,
  retryableBootFailure,
  withRedactedInvokeErrors,
} from "../../runtime/orchestrator/provider.js";
import { locationContains, sessionBundleDirOf } from "../../runtime/session-files.js";

import {
  BASE_REVISION_KEY,
  checkBaseImage,
  missingCheckpointError,
  parseBaseRelease,
  staleBaseImageError,
} from "./base-image.js";
import {
  GUEST_FAKE_AUDIO_CAPTURE_PATH,
  GUEST_FIXTURES_DIR,
  type ShuruProviderConfig,
  resolveShuruConfig,
} from "./config.js";
import {
  type StagedMount,
  buildRunArgs,
  refuseLoopbackBaseUrlUnderRealMode,
  refuseSecretBoundBaseUrlUnderRealMode,
  refuseUnsetSecretUnderRealMode,
} from "./invocation.js";
import { requireKvmAccess, requireShuruBinary, requireSupportedShuruVersion } from "./preflight.js";
import {
  GUEST_ARTIFACTS_DIR,
  GUEST_DAEMON_PORT,
  GUEST_SESSION_DIR,
  ROUTE,
  SESSION_DESCRIPTOR_FILENAME,
  SESSION_PROTOCOL_VERSION,
  type SessionDescriptor,
  type SessionHello,
  transportTimeoutFor,
} from "./protocol.js";
import { pruneShuruInstances } from "./prune.js";
import {
  type StagedSession,
  discardSharedStaging,
  discardStagedSessions,
  holdsSharedStaging,
  stageSession,
  stagingBaseFor,
} from "./staging.js";
import { DaemonResponseLimitError, DaemonTransport, MAX_ARTIFACT_BYTES } from "./transport.js";
import { type SessionReuseVerdict, type WarmVm, WarmVmPool, reuseKeyFor } from "./vm-reuse.js";
import {
  isWireContractError,
  parseArtifactsResponse,
  parseInvokeResponse,
  parseSessionHello,
  prepareForCollectionResponseSchema,
  readProtocolVersion,
  readScreencastFrames,
} from "./wire.js";

/**
 * `DaemonClient.artifacts()` is synchronous, so the host serves it from a
 * cache refreshed after every invoke and on this timer. Short, because
 * evidence must be retrieved as it is produced to survive a hard session
 * death (ADR-004).
 */
const ARTIFACT_POLL_INTERVAL_MS = 250;

/** How long a graceful shutdown request gets before the VM is killed outright. */
const SHUTDOWN_GRACE_MS = 5_000;

/** Tail of guest output kept for diagnostics; enough for a stack, bounded so a chatty session cannot grow unboundedly. */
const OUTPUT_TAIL_LIMIT = 8_000;

function backendOffense(code: string, message: string, subject: string): AttestError {
  return AttestError.of(offense(code, message, subject));
}

/**
 * 404 is the one status that means the artifact is not coming: the guest
 * answers it only when its listing does not name the id (`artifactReadStatus`).
 * Any other status stays retryable; `unknown-artifact` is in the evidence
 * sink's never-retry table (`runtime/runner/evidence-sink.ts`).
 */
export function artifactReadFault(
  id: string,
  status: number,
  detail: string | undefined,
  sessionId: string,
): AttestError {
  return status === 404
    ? backendOffense(
        "attest.backend.shuru.unknown-artifact",
        `the session has no artifact "${id}"`,
        sessionId,
      )
    : backendOffense(
        "attest.backend.shuru.artifact-read-failed",
        `the session could not serve artifact "${id}" (HTTP ${status})${detail !== undefined ? `: ${detail}` : ""}`,
        sessionId,
      );
}

/** Its own directory, so it cannot collide with the core-resolved list's tree. */
const FIXTURES_STAGE = "fixtures";

/** Bytes 0–3 `RIFF`, 4–7 the form size, 8–11 `WAVE`. */
const WAV_MAGIC_LENGTH = 12;

/** EXTENSIBLE wraps the real format code in a GUID; encoders emit it for more than 2 channels or 16 bits. */
const WAV_FORMAT_PCM = 1;
const WAV_FORMAT_EXTENSIBLE = 0xfffe;
/** The 16-byte PCM body plus the EXTENSIBLE fields up to the first two bytes of the sub-format GUID. */
const WAV_FMT_READ_LENGTH = 26;
/** Real files put a few chunks ahead of `fmt ` and `data`, never dozens. */
const WAV_MAX_CHUNKS = 64;

type WavStructureVerdict = { ok: true } | { ok: false; reason: string };

function isRiffWaveHeader(header: Buffer, read: number): boolean {
  return (
    read >= WAV_MAGIC_LENGTH &&
    header.toString("latin1", 0, 4) === "RIFF" &&
    header.toString("latin1", 8, 12) === "WAVE"
  );
}

/**
 * Judges whether Chromium's fake-capture flag can play the file: a PCM `fmt `
 * chunk with sane geometry and a `data` chunk. Anything else plays as
 * silence. Reads chunk headers only; each chunk is skipped by its declared
 * size.
 */
function inspectWavStructure(fd: number, fileSize: number): WavStructureVerdict {
  const chunkHeader = Buffer.alloc(8);
  let offset = WAV_MAGIC_LENGTH;
  let sawFmt = false;
  let sawData = false;
  for (let visited = 0; visited < WAV_MAX_CHUNKS && offset + 8 <= fileSize; visited += 1) {
    if (readSync(fd, chunkHeader, 0, 8, offset) < 8) break;
    const id = chunkHeader.toString("latin1", 0, 4);
    const size = chunkHeader.readUInt32LE(4);
    if (id === "fmt ") {
      const body = Buffer.alloc(Math.min(size, WAV_FMT_READ_LENGTH));
      const got = readSync(fd, body, 0, body.length, offset + 8);
      if (got < 16) return { ok: false, reason: "its `fmt ` chunk is truncated" };
      let format = body.readUInt16LE(0);
      const channels = body.readUInt16LE(2);
      const sampleRate = body.readUInt32LE(4);
      const bitsPerSample = body.readUInt16LE(14);
      // EXTENSIBLE: the real code is the first two bytes of the SubFormat GUID
      // at body offset 24 (after cbSize, validBits and channelMask).
      if (format === WAV_FORMAT_EXTENSIBLE && got >= WAV_FMT_READ_LENGTH) {
        format = body.readUInt16LE(24);
      }
      if (format !== WAV_FORMAT_PCM) {
        return {
          ok: false,
          reason: `its \`fmt \` chunk declares format code ${format} (0x${format.toString(16)}), not PCM (1)`,
        };
      }
      if (channels === 0 || sampleRate === 0 || bitsPerSample === 0) {
        return {
          ok: false,
          reason: `its \`fmt \` chunk declares ${channels} channel(s) at ${sampleRate} Hz with ${bitsPerSample} bits per sample`,
        };
      }
      sawFmt = true;
    } else if (id === "data") {
      sawData = true;
    }
    if (sawFmt && sawData) return { ok: true };
    // Chunks are word-aligned: an odd-sized body carries one pad byte.
    offset += 8 + size + (size % 2);
  }
  if (!sawFmt) return { ok: false, reason: "it has no `fmt ` chunk" };
  return { ok: false, reason: "it has no `data` chunk" };
}

/**
 * Stages the fake-microphone WAV for a real-browser session and returns its
 * mount. A session without a real browser stages nothing.
 *
 * An unreadable or non-PCM file is refused here on the host, never skipped:
 * a skip would boot a session whose microphone plays Chromium's 440 Hz tone
 * or silence, and the test would fail inside the product.
 *
 * Copied into the staging tree because Shuru refuses a mount source outside
 * its CWD. The guest adds the capture flag iff the file is at
 * {@link GUEST_FAKE_AUDIO_CAPTURE_PATH} (`guest/stagehand-launch.ts`).
 *
 * @internal
 */
export function stageFakeAudioCapture(
  /** The session's own staging directory: the run root is shared across concurrent sessions. */
  staged: { sessionRoot: string; sessionSource: string },
  spec: Pick<SessionSpec, "browser">,
  config: Pick<ShuruProviderConfig, "fakeAudioCaptureFile">,
): StagedMount[] {
  const hostPath = config.fakeAudioCaptureFile;
  // A render-only browser opens no page that could ask for a microphone.
  if (hostPath === undefined || spec.browser?.mode !== "real") return [];
  const unreadable = (err: unknown): AttestError =>
    backendOffense(
      "attest.backend.shuru.config",
      `fakeAudioCaptureFile "${hostPath}" could not be read (${err instanceof Error ? err.message : String(err)}). This session drives a real browser, so its fake microphone would play Chromium's 440 Hz tone instead of the speech this file was meant to supply — and a speech scenario would then dead-end with an empty transcript. Point the field at a readable WAV file, or remove it.`,
      hostPath,
    );
  // Stat before open: `open(2)` on a FIFO with no writer blocks, and this
  // open is synchronous on the host, so a config value naming a pipe would
  // hang the run.
  let isRegularFile: boolean;
  let fileSize: number;
  try {
    const stat = statSync(hostPath);
    isRegularFile = stat.isFile();
    fileSize = stat.size;
  } catch (err) {
    throw unreadable(err);
  }
  if (!isRegularFile) {
    throw backendOffense(
      "attest.backend.shuru.config",
      `fakeAudioCaptureFile "${hostPath}" is not a regular file. Chromium's --use-file-for-fake-audio-capture reads a PCM WAV file from disk, so a directory, a device, or a named pipe cannot supply the speech this session's fake microphone was meant to play. Point the field at a WAV file, or remove it.`,
      hostPath,
    );
  }
  const header = Buffer.alloc(WAV_MAGIC_LENGTH);
  let read: number;
  let structure: WavStructureVerdict = { ok: false, reason: "" };
  try {
    const fd = openSync(hostPath, "r");
    try {
      read = readSync(fd, header, 0, WAV_MAGIC_LENGTH, 0);
      if (isRiffWaveHeader(header, read)) structure = inspectWavStructure(fd, fileSize);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    throw unreadable(err);
  }
  if (!isRiffWaveHeader(header, read)) {
    throw backendOffense(
      "attest.backend.shuru.config",
      `fakeAudioCaptureFile "${hostPath}" is not a WAV file (no RIFF/WAVE header). Chromium's --use-file-for-fake-audio-capture decodes PCM WAV only, so any other format would surface as a silent microphone inside the session. Convert the clip to WAV (e.g. \`ffmpeg -i <clip> -ac 1 -ar 16000 <clip>.wav\`) and point the field at that.`,
      hostPath,
    );
  }
  if (!structure.ok) {
    throw backendOffense(
      "attest.backend.shuru.config",
      `fakeAudioCaptureFile "${hostPath}" carries a RIFF/WAVE header but is not a PCM WAV Chromium can play: ${structure.reason}. Chromium's --use-file-for-fake-audio-capture decodes PCM WAV only, so this file would surface as a silent microphone inside the session. Re-encode the clip as 16-bit PCM (e.g. \`ffmpeg -i <clip> -ac 1 -ar 16000 -c:a pcm_s16le <clip>.wav\`) and point the field at that.`,
      hostPath,
    );
  }
  const stageDir = join(staged.sessionRoot, FIXTURES_STAGE);
  mkdirSync(stageDir, { recursive: true });
  // Named after the guest path's basename so host and guest agree on the file.
  copyFileSync(hostPath, join(stageDir, basename(GUEST_FAKE_AUDIO_CAPTURE_PATH)));
  return [{ source: `${staged.sessionSource}/${FIXTURES_STAGE}`, location: GUEST_FIXTURES_DIR }];
}

/** An OS-assigned free loopback port, released immediately so `shuru` can claim it. */
async function reserveHostPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

interface TrackedVm {
  /** A no-op until the VM exists: the entry is registered at staging, before the spawn. */
  kill(): void;
  /** Call only after the kill: the guest mounts its bundle and runtime from this tree. */
  discardStaging(): void;
}

/**
 * Live sessions, so an interrupt can tear down what a run left standing. The
 * handlers are installed on first use, so importing this adapter changes
 * nothing for a process that never provisions.
 *
 * An entry is registered at staging, not at the spawn or the handshake, and
 * the same entry serves the session's whole life: any gap leaves a staged
 * tree or a booting VM that an interrupt cannot reap.
 */
const liveSessions = new Set<TrackedVm>();
let signalHandlersInstalled = false;

// SIGHUP is deliberately NOT handled. Many embedding apps use SIGHUP to reload
// rather than exit; a listener here would kill their live VMs on a reload, and
// re-raising would hand them the signal twice. (nohup is not the reason: Node
// resets SIGHUP to default at startup, so a nohup'd Node dies on it anyway.)
const INTERRUPT_SIGNALS = ["SIGINT", "SIGTERM"] as const;

/**
 * Kills every VM this process has spawned and not yet reaped, and removes its
 * staging tree. Exported for tests: the real handler re-raises the signal,
 * which a test cannot survive.
 *
 * @internal
 */
export function sweepLiveVms(): void {
  for (const session of [...liveSessions]) {
    try {
      session.kill();
    } catch {
      // One VM the substrate refuses to kill must not abort the sweep, and a
      // throw from a signal handler or `exit` listener takes the process down.
    }
    try {
      // Synchronous and here: on the interrupt path the runner exits before
      // `provisionSession`'s async catch can run `staged.cleanup()`.
      session.discardStaging();
    } catch {
      // A wedged directory must not abort the sweep either.
    }
  }
  liveSessions.clear();
  disarmIfNothingHeld();
}

/**
 * Signals every live VM first, then removes the shared run root its guests
 * mount. SIGKILL is sent, not awaited, so the removal can overlap a dying
 * guest by milliseconds; a guest has no write path to the host.
 *
 * @internal
 */
export function releaseHostResources(): void {
  sweepLiveVms();
  try {
    discardSharedStaging();
  } catch {
    // Left for `attest prune`; an exit or signal path must not throw.
  }
  // Everything is released, so the handlers go too: the interrupt handler
  // re-raises its signal next, and that must now take the default action.
  removeSignalHandlers();
}

function onInterrupt(signal: NodeJS.Signals): void {
  releaseHostResources();
  // Re-raise so the process dies the way the operator asked it to (correct exit
  // status, and any other handler still runs). Swallowing the signal to exit(0)
  // would tell CI a cancelled run succeeded.
  process.kill(process.pid, signal);
}

function onProcessExit(): void {
  // Last-resort synchronous sweep for exits that never raise a signal.
  sweepLiveVms();
}

function installSignalHandlers(): void {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  for (const signal of INTERRUPT_SIGNALS) process.on(signal, onInterrupt);
  process.on("exit", onProcessExit);
}

function removeSignalHandlers(): void {
  if (!signalHandlersInstalled) return;
  signalHandlersInstalled = false;
  for (const signal of INTERRUPT_SIGNALS) process.removeListener(signal, onInterrupt);
  process.removeListener("exit", onProcessExit);
}

function trackSession(entry: TrackedVm): void {
  installSignalHandlers();
  liveSessions.add(entry);
}

let exitReleaseInstalled = false;

/**
 * Unlike the signal handlers this stays installed: the shared run root
 * outlives every session. Installed before the first stage, because a
 * refused stage still creates the run root.
 */
function installExitRelease(): void {
  if (exitReleaseInstalled) return;
  exitReleaseInstalled = true;
  process.on("exit", releaseHostResources);
}

/**
 * How many sessions the interrupt sweep would act on. For tests.
 *
 * @internal
 */
export function trackedSessionCount(): number {
  return liveSessions.size;
}

function untrackSession(entry: TrackedVm): void {
  liveSessions.delete(entry);
  disarmIfNothingHeld();
}

/**
 * The handlers stay armed while this process holds a live VM or a run root.
 * Node emits no `exit` for a death by signal, so disarming between sessions
 * would leak the run root of a process signalled while idle.
 */
function disarmIfNothingHeld(): void {
  if (liveSessions.size === 0 && !holdsSharedStaging()) removeSignalHandlers();
}

/**
 * Substrate claims (ADR-004 D6): a Shuru guest has no network without
 * `--allow-net`, and `--allow-host` scopes what it gets. Chromium ships in
 * `attest-base` (ADR-006).
 */
const SHURU_CAPABILITIES: BackendCapabilities = Object.freeze({
  enforcesNetworkAllowlist: true,
  supportsRealBrowser: true,
  supportsSessionFixtures: true,
  supportsExecutorPackages: true,
});

/**
 * The seam between the provisioning pipeline and the Shuru CLI, so the gates
 * that run after boot are testable without a microVM.
 *
 * Reachable only through {@link shuruProviderWithLauncher}, in a module the
 * package's `exports` map does not publish: a launcher parameter on the
 * public function would let a consumer build the invocation (ADR-004 D8).
 *
 * @internal
 */
export interface ShuruLauncher {
  requireBinary(): string;
  /**
   * Refuses a host that cannot boot a microVM. Optional so a test launcher,
   * which boots nothing, need not model the host.
   */
  requireHost?(): void;
  launch(binary: string, args: readonly string[], options: { cwd: string }): ChildProcess;
  /**
   * `shuru --version`, or `undefined` when the binary will not answer. Async
   * so the child process never blocks concurrent provisioning.
   */
  version(binary: string, options?: { cwd: string }): Promise<string | undefined>;
  /**
   * Whether the substrate holds checkpoint `name`; `undefined` when it cannot
   * tell, which skips the check. Optional so a test launcher need not model
   * the checkpoint store.
   */
  checkpointExists?(binary: string, name: string): Promise<CheckpointAnswer | undefined>;
  /** Overrides {@link MISSING_CHECKPOINT_GRACE_MS}, so a test need not wait it out. */
  missingCheckpointGraceMs?: number;
}

const execFileAsync = promisify(execFile);

/**
 * Runs a command whose answer matters only while the process has other work.
 * `execFile` keeps the event loop alive until its child exits, so a run that
 * had finished sat waiting for a checkpoint listing nobody would read: the
 * listing takes seconds on a store holding many checkpoints, a short run less.
 * Nothing here holds the loop. The child is killed when the process exits, so
 * it does not outlive the run either.
 *
 * @internal exported for its test only.
 */
export function execWithoutHoldingExit(
  binary: string,
  args: readonly string[],
  options: { encoding: "utf8"; timeout: number },
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], { stdio: ["ignore", "pipe", "ignore"] });
    const reap = (): void => {
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      reap();
      reject(new Error(`${binary} ${args.join(" ")} did not answer in ${options.timeout} ms`));
    }, options.timeout);
    const settled = (): void => {
      clearTimeout(timer);
      process.removeListener("exit", reap);
    };
    let stdout = "";
    child.stdout.setEncoding(options.encoding);
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.once("error", (err) => {
      settled();
      reject(err);
    });
    child.once("close", (code, signal) => {
      settled();
      if (code === 0) resolve({ stdout });
      else reject(new Error(`${binary} ${args.join(" ")} ended with ${signal ?? `code ${code}`}`));
    });
    process.once("exit", reap);
    // All three would otherwise each keep the process from exiting.
    timer.unref();
    child.unref();
    (child.stdout as Readable & { unref?: () => void }).unref?.();
  });
}

/**
 * Asked before every launch and never cached: the answer vets the binary
 * about to run, which can be upgraded in place mid-run. A failed or empty
 * probe answers `undefined`, which the version gate refuses.
 *
 * @internal
 */
export function versionProbe(
  exec: (
    binary: string,
    args: readonly string[],
    options: { encoding: "utf8"; timeout: number; cwd?: string },
  ) => Promise<{ stdout: string }> = execFileAsync,
): (binary: string, options?: { cwd: string }) => Promise<string | undefined> {
  return (binary, options) =>
    // 10s is ~100x the observed `shuru --version` wall time: generous, so a
    // loaded machine does not refuse a session over a slow answer.
    exec(binary, ["--version"], {
      encoding: "utf8",
      timeout: 10_000,
      ...(options !== undefined ? { cwd: options.cwd } : {}),
    })
      .then(({ stdout }) => {
        const answer = stdout.trim();
        return answer === "" ? undefined : answer;
      })
      .catch(() => undefined);
}

/**
 * What the substrate said about one checkpoint. A miss carries the names it
 * did list, so the refusal shows what `shuru` printed, not only our verdict.
 *
 * @internal
 */
export type CheckpointAnswer = { exists: true } | { exists: false; listed: readonly string[] };

/**
 * 250 ms sits far above the ~10 ms a listing takes and far below what anyone
 * notices before a refusal. It is not tuned against a known cause: what makes
 * a listing omit a checkpoint that exists has not been reproduced.
 */
const RELIST_DELAY_MS = 250;

/**
 * Cached once a name is found: a checkpoint does not vanish under a running
 * suite, while a missing one may be built between two runs of one process.
 * The listing is a table whose first column is the name, under a NAME header.
 *
 * A miss is listed a second time before it is believed: one listing without
 * the name has refused a scenario whose checkpoint was there, and a refusal
 * ends the whole run as an infrastructure failure.
 *
 * @internal exported for the parse test only.
 */
export function checkpointProbe(
  exec: (
    binary: string,
    args: readonly string[],
    options: { encoding: "utf8"; timeout: number },
  ) => Promise<{ stdout: string }> = execWithoutHoldingExit,
  // Unref'd for the same reason as the listing itself.
  pause: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms).unref()),
): (binary: string, name: string) => Promise<CheckpointAnswer | undefined> {
  const found = new Set<string>();
  // One answer per name for every provision that asks while it is being
  // fetched: a wave of sessions starting together would otherwise each run
  // its own listing, and a listing takes seconds on a store holding many
  // content-addressed checkpoints.
  const asking = new Map<string, Promise<CheckpointAnswer | undefined>>();
  const list = async (binary: string): Promise<string[]> => {
    // Same generous ceiling as the version probe: a slow answer only delays
    // a boot, while a tight one would silently skip the check.
    const { stdout } = await exec(binary, ["checkpoint", "list"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    return stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/)[0] ?? "")
      .filter((first) => first !== "" && first !== "NAME");
  };
  const ask = async (binary: string, name: string, key: string) => {
    let listed: string[];
    try {
      listed = await list(binary);
      if (!listed.includes(name)) {
        await pause(RELIST_DELAY_MS);
        listed = await list(binary);
      }
    } catch {
      return undefined;
    }
    if (!listed.includes(name)) return { exists: false, listed } as const;
    found.add(key);
    return { exists: true } as const;
  };
  return (binary, name) => {
    const key = `${binary}\0${name}`;
    if (found.has(key)) return Promise.resolve({ exists: true });
    let pending = asking.get(key);
    if (pending === undefined) {
      pending = ask(binary, name, key).finally(() => asking.delete(key));
      asking.set(key, pending);
    }
    return pending;
  };
}

/**
 * How long a boot may keep going after the listing said its checkpoint is
 * missing. A daemon that answers inside it wins: a listing has omitted a
 * checkpoint that was there, and a refusal ends the whole run. Ten seconds
 * covers a boot on a loaded machine (2 to 3 s idle) and is far below the
 * minutes an OS image download takes.
 */
const MISSING_CHECKPOINT_GRACE_MS = 10_000;

const SHURU_CLI_LAUNCHER: ShuruLauncher = {
  requireBinary: () => requireShuruBinary(),
  requireHost: () => requireKvmAccess(),
  launch: (binary, args, options) =>
    spawn(binary, [...args], {
      // Shuru refuses to mount anything outside its CWD, so the staging root
      // is the CWD.
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  version: versionProbe(),
  checkpointExists: checkpointProbe(),
};

/**
 * Creates the Shuru backend adapter. The checkpoint, sizing and secret
 * bindings stay in `config` and never appear in a `SessionSpec` (ADR-004 D7).
 */
export function shuruProvider(config: ShuruProviderConfig): SessionProvider {
  return shuruProviderWithLauncher(config, SHURU_CLI_LAUNCHER);
}

/**
 * The same adapter over an injected {@link ShuruLauncher}, the internal seam
 * the provisioning-gate suite drives. A separate function, not a second
 * parameter of {@link shuruProvider}: this module is not in the package's
 * `exports` map, while a parameter on a published function is reachable by
 * any consumer.
 *
 * @internal
 */
export function shuruProviderWithLauncher(
  config: ShuruProviderConfig,
  launcher: ShuruLauncher,
): SessionProvider {
  const resolved = resolveShuruConfig(config);
  // Stays empty with `sessionReuse: "off"`.
  const warm = new WarmVmPool<ReusableVm>();

  return {
    name: "shuru",
    capabilities: SHURU_CAPABILITIES,
    /**
     * Only when a human asks (`attest prune`): `shuru prune` cannot tell whose VM
     * is whose, so running it automatically would reclaim a concurrent run's
     * session. See {@link pruneShuruInstances}.
     */
    async cleanup(): Promise<BackendCleanupResult> {
      // Staging first: it is a local `rm` that works even when `shuru` is gone.
      const staging = discardStagedSessions(stagingBaseFor(resolved.stagingRoot));
      const inUse = staging.inUse ?? 0;
      // A live run on this base means `shuru prune` could reclaim its VM
      // instance data, so it is skipped. A live run on another base is not
      // visible from here.
      const instances = inUse > 0 ? { output: "" } : pruneShuruInstances();
      const trees =
        staging.removed === 1
          ? "1 orphaned session staging directory"
          : `${staging.removed} orphaned session staging directories`;
      const lines = [
        instances.output.trimEnd(),
        `attest: reclaimed ${trees} under ${staging.base}`,
        inUse > 0
          ? `attest: left ${inUse === 1 ? "1 staging directory" : `${inUse} staging directories`} in use by a running attest process; skipped \`shuru prune\`, which cannot tell a live run's VMs from leftovers. Re-run when nothing is running.`
          : "",
      ].filter((line) => line !== "");
      return { report: lines.join("\n") };
    },
    async provision(spec: SessionSpec): Promise<ProvisionedSession> {
      // ADR-004 D5: only the party that resolved a value can scrub it. This
      // adapter names host environment variables on a command line whose stderr
      // it tails, so it masks their values out of everything it surfaces.
      const resolvedSecrets = hostSecretValues(spec, resolved.secrets);
      let session: ProvisionedSession | undefined;
      // Counted from here so the reuse pool can bound idle plus live VMs.
      const left = warm.admit();
      try {
        session = await rearmedSession(spec, resolved, warm);
        if (session === undefined) {
          await warm.makeRoomForBoot();
          session = await provisionSession(spec, resolved, launcher, warm);
        }
      } catch (thrown) {
        left();
        throw redactAdapterError(thrown, resolvedSecrets);
      }
      return {
        client: withRedactedInvokeErrors(session.client, resolvedSecrets),
        teardown: async (outcome) => {
          try {
            await session.teardown(outcome);
            // Only once the VM is gone or parked: a failed kill is retried.
            left();
          } catch (thrown) {
            throw redactAdapterError(thrown, resolvedSecrets);
          }
        },
        // Must be forwarded: this wrapper is what the orchestrator receives, so a
        // fact dropped here never reaches the report.
        ...(session.baseRelease !== undefined ? { baseRelease: session.baseRelease } : {}),
        ...(session.diagnostics !== undefined ? { diagnostics: session.diagnostics } : {}),
      };
    },
  };
}

/** The values this adapter's flags could have caused to be echoed anywhere. */
function hostSecretValues(spec: SessionSpec, secrets: ShuruProviderConfig["secrets"]): string[] {
  const values: string[] = [];
  for (const name of spec.secretNames ?? []) {
    const binding = secrets?.[name];
    if (binding === undefined) continue;
    const value = process.env[binding.env];
    if (value !== undefined && value !== "") values.push(value);
  }
  return values;
}

async function provisionSession(
  spec: SessionSpec,
  config: ReturnType<typeof resolveShuruConfig>,
  launcher: ShuruLauncher,
  warm?: WarmVmPool<ReusableVm>,
): Promise<ProvisionedSession> {
  const binary = launcher.requireBinary();
  launcher.requireHost?.();

  refuseLoopbackBaseUrlUnderRealMode(spec);
  refuseUnsetSecretUnderRealMode(spec, config.secrets);
  refuseSecretBoundBaseUrlUnderRealMode(spec, config.secrets);
  // A missing checkpoint otherwise surfaces only after Shuru has fetched its
  // OS image, as one line at the end of the guest output. Asked here but not
  // awaited: the listing takes seconds on a store holding many checkpoints,
  // so it runs beside staging and the boot. Never rejects.
  const checkpoint: Promise<CheckpointAnswer | undefined> =
    launcher.checkpointExists?.(binary, config.checkpoint) ?? Promise.resolve(undefined);
  const refuseMissingCheckpoint = (answer: CheckpointAnswer | undefined): void => {
    if (answer?.exists === false) throw missingCheckpointError(config.checkpoint, answer.listed);
  };

  const files = spec.files;
  installExitRelease();
  // Armed BEFORE the stage: a refused stage still leaves this process's run
  // root, and an idle process holding one must still release it on a signal.
  installSignalHandlers();
  let staged: StagedSession;
  try {
    staged = stageSession({
      sessionId: spec.sessionId,
      files,
      ...(config.stagingRoot !== undefined ? { stagingRoot: config.stagingRoot } : {}),
      sessionDir: GUEST_SESSION_DIR,
      descriptorFilename: SESSION_DESCRIPTOR_FILENAME,
      // Browser demand (real or render-only: both launch Chromium through
      // Stagehand) comes from the descriptor; stageSession also checks the
      // manifest for text judges that need the SDK closure without Chromium.
      realBrowser: spec.browser !== undefined,
      ...(spec.executorPackages !== undefined && spec.executorPackages.length > 0
        ? { executorPackages: spec.executorPackages }
        : {}),
    });
  } catch (err) {
    // A stage refused before any run root existed holds nothing to release.
    disarmIfNothingHeld();
    throw err;
  }

  // Registered before the awaits below, so an interrupt during them finds the
  // staged tree. `kill` no-ops until the launch assigns `child`.
  let child: ChildProcess | undefined;
  const tracked: TrackedVm = {
    kill: () => {
      if (child !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    },
    discardStaging: () => staged.cleanup(),
  };
  trackSession(tracked);
  try {
    const hostPort = await reserveHostPort();
    const descriptor: SessionDescriptor = {
      protocolVersion: SESSION_PROTOCOL_VERSION,
      sessionId: spec.sessionId,
      port: GUEST_DAEMON_PORT,
      // Read back off the list rather than hardcoded: the adapter boots whatever
      // directory the core actually resolved the bundle to.
      bundleDir: sessionBundleDirOf(files),
      ...(files.some((file) => file.role === "fixture")
        ? {
            fixtureDirectories: staged.mounts
              .filter((mount) =>
                files.some(
                  (file) =>
                    file.role === "fixture" && locationContains(mount.location, file.location),
                ),
              )
              .map((mount) => mount.location),
          }
        : {}),
      artifactsDir: GUEST_ARTIFACTS_DIR,
      env: { ...spec.env },
      secretNames: [...(spec.secretNames ?? [])],
      baseUrl: spec.baseUrl,
      persona: spec.persona,
      ...(spec.device !== undefined ? { device: spec.device } : {}),
      ...(spec.scenarioName !== undefined ? { scenarioName: spec.scenarioName } : {}),
      ...(spec.browser !== undefined ? { browser: spec.browser } : {}),
      ...(config.perInvocationTimeoutMs !== undefined
        ? { perInvocationTimeoutMs: config.perInvocationTimeoutMs }
        : {}),
      ...(config.diagnosticsEnabled !== undefined
        ? { diagnosticsEnabled: config.diagnosticsEnabled }
        : {}),
      // The descriptor is staged under a 0700 run root and mounted read-only
      // into this one VM, so only this session's daemon learns them.
      requestToken: randomBytes(32).toString("hex"),
      helloProof: randomBytes(32).toString("hex"),
      ...(reuseKeyFor(spec, config) !== undefined ? { reuse: "vm" as const } : {}),
    };
    staged.writeDescriptor(descriptor);

    // Adapter-owned fixture content never goes through `spec.files` (ADR-004
    // D3). Inside the try, so a refused file leaves no tree behind.
    const fixtureMounts = stageFakeAudioCapture(staged, spec, config);

    const args = buildRunArgs({
      spec,
      config,
      mounts: [...staged.mounts, ...fixtureMounts],
      hostPort,
      descriptorPath: staged.descriptorPath,
      entryPath: staged.entryPath,
      configPath: staged.configPath,
    });

    const output = new OutputTail();
    // Probed beside the launch and from its directory, so a cwd-sensitive shim
    // (mise, asdf) answers for the shuru the VM then runs.
    const substrateVersion = await launcher.version(binary, { cwd: staged.root });
    requireSupportedShuruVersion(substrateVersion, binary);
    child = launcher.launch(binary, args, { cwd: staged.root });
    child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));

    const baseUrl = `http://127.0.0.1:${hostPort}`;
    const transport = new DaemonTransport(baseUrl, descriptor.requestToken);
    const payload = await Promise.race([
      // A boot that failed is explained by the listing when the listing says
      // the checkpoint is gone; the VM's own last line says it less clearly.
      awaitHandshake(transport, child, config.bootTimeoutMs, output, spec.sessionId).catch(
        async (err: unknown) => {
          refuseMissingCheckpoint(await checkpoint);
          throw err;
        },
      ),
      // A listing that names the checkpoint leaves the boot alone. One that
      // does not ends it after a grace period (the catch below kills the VM):
      // a host new to Shuru would otherwise sit through the OS image download
      // before learning its checkpoint was never built.
      checkpoint.then(async (answer) => {
        if (answer?.exists !== false) return new Promise<never>(() => {});
        await delay(launcher.missingCheckpointGraceMs ?? MISSING_CHECKPOINT_GRACE_MS);
        throw missingCheckpointError(config.checkpoint, answer.listed);
      }),
    ]);

    // Version gate BEFORE the strict shape parse: a guest speaking a future
    // revision legitimately answers with fields this build never heard of, and
    // "your checkpoint carries a different runtime" is the actionable refusal.
    const claimedVersion = readProtocolVersion(payload);
    if (claimedVersion !== SESSION_PROTOCOL_VERSION) {
      throw backendOffense(
        "attest.backend.shuru.protocol-mismatch",
        `the session daemon speaks protocol ${claimedVersion ?? "an unstated revision"}, this Attest speaks ${SESSION_PROTOCOL_VERSION}; the checkpoint "${config.checkpoint}" carries a different Attest runtime than the one running here`,
        config.checkpoint,
      );
    }
    // The handshake is guest-controlled and kept for the session's whole life,
    // so it is parsed strictly.
    const hello = parseSessionHello(payload, spec.sessionId);
    // Whoever answered on the forwarded port must have read THIS session's
    // descriptor. The port was free for a moment between reservation and the
    // VM's bind, and another local process could have taken it; every later
    // request would then hand that process the session's private inputs.
    if (!sameSecret(hello.proof, descriptor.helloProof) || hello.sessionId !== spec.sessionId) {
      throw backendOffense(
        "attest.backend.shuru.handshake-unproven",
        `the process answering on the session's forwarded port did not prove it is session ${spec.sessionId}'s daemon (wrong hello proof or session id); refusing to send it any work`,
        spec.sessionId,
      );
    }

    if (config.requireCurrentBaseImage) {
      // After the handshake, before the caller gets a client: a stale layer
      // costs one boot and a clear refusal.
      const verdict = checkBaseImage(parseBaseRelease(hello.baseRelease));
      if (!verdict.fresh) throw staleBaseImageError(verdict.stale, config.checkpoint);
    }

    // The guest falls back to the dry-run stub when the manifest has no web
    // executor (or an invalid `model`). The hello says what launched, so a
    // session that would run against the simulator under a report saying "real"
    // is refused here (ADR-002). Unconditional, unlike the base-image gate.
    if (spec.browser !== undefined && hello.browser?.mode !== "real") {
      throw backendOffense(
        "attest.backend.shuru.browser-not-launched",
        spec.browser.mode === "render"
          ? "this run requested a render-only browser for an executor that draws screens, but the session booted without one. The session runtime is older than this Attest; re-run so the adapter stages the current one, or pass --dry-run to run without screenshots."
          : "this run requested a real browser, but the session booted without one: the bundle manifest declares no usable `web` executor, so the guest fell back to the deterministic simulator. Register `webExecutor` (with a valid `model` if set), or opt out explicitly with --dry-run.",
        spec.sessionId,
      );
    }

    const client = new ShuruDaemonClient(
      baseUrl,
      transport,
      hello,
      child,
      staged,
      tracked,
      transportTimeoutFor(config.perInvocationTimeoutMs),
      warm?.verdictFor(
        reuseKeyFor(spec, config),
        reusableVm(child, staged, tracked, baseUrl, descriptor.requestToken, substrateVersion),
      ),
    );
    return {
      client,
      teardown: (outcome) => client.dispose(outcome),
      // The revision is the one value of the base-release file that names the
      // image. Null when the guest found no stamp.
      baseRelease: parseBaseRelease(hello.baseRelease)?.[BASE_REVISION_KEY] ?? null,
      diagnostics: [
        {
          severity: "info",
          code: "attest.backend.shuru.substrate-version",
          message: `session substrate: ${substrateVersion} (\`shuru --version\`, captured at spawn)`,
        },
      ],
    };
  } catch (err) {
    // All-or-nothing: a failed provision leaves no VM and no staging directory.
    child?.kill("SIGKILL");
    // Untracked only after the kill, so a signal arriving in between still has
    // an entry to reap. `staged.cleanup` is idempotent.
    untrackSession(tracked);
    staged.cleanup();
    throw err;
  }
}

class OutputTail {
  private text = "";
  push(chunk: string): void {
    this.text = (this.text + chunk).slice(-OUTPUT_TAIL_LIMIT);
  }
  /**
   * As a terminal would show it: a carriage return rewrites its line, so only
   * the last segment of each line is kept. Shuru draws download progress that
   * way.
   */
  toString(): string {
    return this.text
      .split("\n")
      .map(
        (line) =>
          line
            .split("\r")
            .filter((segment) => segment !== "")
            .pop() ?? "",
      )
      .join("\n");
  }
}

/**
 * Watches the child while polling, so a VM that dies during boot fails at
 * once with its own output. Returns the raw decoded body: the version gate
 * must run before the strict parse.
 *
 * Its two boot failures are the only throws this adapter marks retryable: a VM
 * that died or stalled while booting can come up on a fresh boot, and
 * `provisionSession`'s catch kills it and discards its staging before the throw
 * leaves the adapter.
 */
async function awaitHandshake(
  transport: DaemonTransport,
  child: ChildProcess,
  timeoutMs: number,
  output: OutputTail,
  sessionId: string,
): Promise<unknown> {
  let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.once("exit", (code, signal) => {
    exited = { code, signal };
  });

  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (exited !== undefined) {
      throw retryableBootFailure(
        backendOffense(
          "attest.backend.shuru.session-exited",
          `the session VM exited (code ${exited.code}, signal ${exited.signal}) before its daemon answered. Guest output:\n${output}`,
          sessionId,
        ),
      );
    }
    try {
      const res = await transport.request(ROUTE.hello, {
        timeoutMs: Math.max(1, deadline - Date.now()),
      });
      if (res.status >= 200 && res.status < 300) return JSON.parse(res.body.toString("utf8"));
      lastError = new Error(`handshake returned HTTP ${res.status}`);
    } catch (err) {
      if (err instanceof DaemonResponseLimitError) throw err;
      lastError = err;
    }
    await delay(100);
  }
  throw retryableBootFailure(
    backendOffense(
      "attest.backend.shuru.boot-timeout",
      `the session daemon did not answer within ${timeoutMs}ms (last error: ${String(lastError)}). Guest output:\n${output}`,
      sessionId,
    ),
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const handle = setTimeout(resolve, ms);
    handle.unref?.();
  });
}

/**
 * Not shortened here: secret masking runs later on the whole message and
 * matches only complete values, so a cut could leave part of a secret
 * unmatched.
 */
function guestDetail(body: unknown): string | undefined {
  const error =
    body !== null && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  return typeof error === "string" ? error : undefined;
}

function parseJsonOrEmpty(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return {};
  }
}

/**
 * `health()`, `inventory()` and `artifacts()` are synchronous in the contract,
 * so each is served from host-side state: inventory and counts are fixed at
 * boot, and artifacts are refreshed continuously.
 */
class ShuruDaemonClient implements DaemonClient {
  readonly sessionId: string;
  private readonly inventoryEntries: VerbInventoryEntry[];
  private readonly executorCount: number;
  private readonly verbCount: number;
  private readonly browserMode: "real" | "simulated";
  private artifactCache: DaemonArtifact[] = [];
  /** Contract state: the session is invalid from the first teardown attempt. */
  private disposed = false;
  private artifactRefreshOrdinal = 0;
  private artifactRefreshApplied = 0;
  private preparationPromise?: Promise<{ diagnostics: Diagnostic[] }>;
  /** Substrate state: the VM is dead and the staging tree is gone. See {@link dispose}. */
  private reaped = false;
  private readonly poll: NodeJS.Timeout;
  private polling = false;

  constructor(
    private readonly baseUrl: string,
    private readonly transport: DaemonTransport,
    hello: SessionHello,
    private readonly child: ChildProcess,
    private readonly staged: StagedSession,
    /** The sweep entry created at staging, taken over so there is no untracked gap. */
    private readonly tracked: TrackedVm,
    /** Longer than the guest's invocation budget (protocol.ts `transportTimeoutFor`). */
    private readonly transportTimeoutMs: number = transportTimeoutFor(),
    /** Present when this session's VM may be reused; see `vm-reuse.ts`. */
    private readonly reuse?: SessionReuseVerdict<ReusableVm>,
  ) {
    this.sessionId = hello.sessionId;
    this.inventoryEntries = hello.inventory;
    this.executorCount = hello.executorCount;
    this.verbCount = hello.verbCount;
    this.browserMode = hello.browser?.mode ?? "simulated";
    this.poll = setInterval(() => {
      if (this.polling) return;
      this.polling = true;
      void this.refreshArtifacts()
        .catch(() => {
          // A transient refresh failure is not a session failure; the next tick
          // (or the awaited refresh after an invoke) corrects the view.
        })
        .finally(() => {
          this.polling = false;
        });
    }, ARTIFACT_POLL_INTERVAL_MS);
    this.poll.unref?.();
  }

  health(): DaemonHealth {
    return {
      sessionId: this.sessionId,
      status: this.disposed || this.preparationPromise ? "invalid" : "ok",
      executorCount: this.executorCount,
      verbCount: this.verbCount,
      browser: { mode: this.browserMode },
    };
  }

  inventory(): VerbInventoryEntry[] {
    return this.inventoryEntries.map((entry) => ({ ...entry }));
  }

  async invoke(
    address: CallAddress,
    body?: JsonObject,
    options?: InvokeOptions,
  ): Promise<RuntimeEnvelope> {
    this.assertLive();
    if (this.preparationPromise)
      throw new Error("Session is prepared for collection and cannot accept invocations");
    const invokeSettled = this.reuse?.invokeStarted(options?.privateInputs);
    // The transport uses node:http, not fetch: fetch inherits undici's 300s
    // headersTimeout, shorter than the daemon's invocation budget.
    const res = await this.transport.request(ROUTE.invoke, {
      payload: {
        address,
        ...(body !== undefined ? { body } : {}),
        ...(options?.privateInputs !== undefined && options.privateInputs.length > 0
          ? { privateInputs: [...options.privateInputs] }
          : {}),
      },
      timeoutMs: this.transportTimeoutMs,
    });
    if (res.status < 200 || res.status >= 300) {
      // The daemon rejects (rather than enveloping) for an invalid/disposed
      // session; preserve that as a rejection so callers see the same shape
      // they would in-process.
      const detail = guestDetail(parseJsonOrEmpty(res.body.toString("utf8")));
      throw backendOffense(
        "attest.backend.shuru.invoke-rejected",
        detail ?? `the session rejected the invocation (HTTP ${res.status})`,
        this.sessionId,
      );
    }
    const { envelope, privateExports } = parseInvokeResponse(
      parseJsonOrEmpty(res.body.toString("utf8")),
      this.sessionId,
    );
    // Drain evidence as it is produced. A refresh that could not reach the
    // daemon is transient; a listing that violates the wire contract is not
    // and must not be swallowed.
    await this.refreshArtifacts().catch((thrown: unknown) => {
      if (isWireContractError(thrown) || thrown instanceof DaemonResponseLimitError) throw thrown;
    });
    if (privateExports !== undefined) options?.onPrivateExports?.(privateExports);
    invokeSettled?.(envelope.status, privateExports !== undefined);
    return envelope;
  }

  prepareForCollection(): Promise<{ diagnostics: Diagnostic[] }> {
    if (!this.preparationPromise) {
      this.preparationPromise = (async () => {
        this.assertLive();
        // One deadline covers cleanup, response bodies, and the final listing.
        const signal = AbortSignal.timeout(PREPARE_TRANSPORT_TIMEOUT_MS);
        const response = await this.transport.request(ROUTE.prepareForCollection, {
          method: "POST",
          signal,
          timeoutMs: PREPARE_TRANSPORT_TIMEOUT_MS,
        });
        if (response.status < 200 || response.status >= 300)
          throw new Error(`Session preparation failed (HTTP ${response.status})`);
        const result = prepareForCollectionResponseSchema.parse(
          JSON.parse(response.body.toString("utf8")),
        );
        await this.refreshArtifacts(true, signal);
        return result;
      })();
      this.reuse?.collectionPrepared(this.preparationPromise);
    }
    return this.preparationPromise;
  }

  artifacts(): DaemonArtifact[] {
    return this.artifactCache.map((artifact) => ({ ...artifact }));
  }

  async readArtifact(id: string): Promise<Uint8Array> {
    this.assertLive();
    const res = await this.transport.request(`${ROUTE.artifact}?id=${encodeURIComponent(id)}`, {
      maxBytes: MAX_ARTIFACT_BYTES,
      // Listings can race mutable logs. A mismatch is a retryable read failure,
      // never proof of absence; the next poll refreshes the size hint.
      expectedBytes: this.artifactCache.find((artifact) => artifact.id === id)?.bytes,
    });
    if (res.status < 200 || res.status >= 300) {
      const detail = guestDetail(parseJsonOrEmpty(res.body.toString("utf8")));
      throw artifactReadFault(id, res.status, detail, this.sessionId);
    }
    return res.body;
  }

  /**
   * Returns `null`, never throws, when there is nothing to watch: a torn-down
   * session, a non-2xx answer (a session with no browser answers `410`), or a
   * response with no body.
   *
   * Aborting `signal` closes the connection, which is what stops the guest's
   * screencast: no stop command is sent.
   */
  async openScreencast(signal: AbortSignal): Promise<AsyncIterable<ScreencastFrame> | null> {
    if (this.disposed || this.vmExited()) return null;
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${ROUTE.screencast}`, {
        headers: { accept: "text/event-stream", ...this.transport.authHeaders() },
        // A followed redirect would have the HOST request a URL the guest
        // chose, from the host's network position — egress around the VM's
        // allowlist. The daemon never redirects, so a 3xx is a guest fault.
        redirect: "manual",
        signal,
      });
    } catch {
      return null;
    }
    if (!res.ok || res.body === null) {
      // Drain, so a refused stream does not leave a socket half-read.
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    return readScreencastFrames(res.body);
  }

  /**
   * `disposed` is the contract state: the session is invalid once teardown
   * begins. `reaped` is the substrate state, and only it short-circuits a later
   * call, so a failed kill is retried instead of reported as success.
   *
   * Nothing is untracked or deleted on the failing path: the interrupt sweep
   * still has to reap a live VM, and its staging tree must stay under it.
   */
  async dispose(outcome?: ScenarioOutcome): Promise<void> {
    if (this.reaped) return; // Idempotent by contract, once it has actually run.
    this.disposed = true;
    clearInterval(this.poll);
    const exited = this.child.exitCode !== null || this.child.signalCode !== null;
    // A clean, secret-free session of a scenario that passed leaves its VM to
    // the pool, which now owns the kill, the sweep entry and the staging tree.
    if (!exited && outcome === "passed" && this.reuse?.park() === true) {
      this.reaped = true;
      return;
    }
    if (!exited) {
      // Ask the daemon to shut down first so the session's OWN teardown runs
      // (executors disposed in reverse order, then shared resources).
      // Killing the VM outright would skip all of it.
      await this.transport
        .request(ROUTE.shutdown, {
          method: "POST",
          timeoutMs: SHUTDOWN_GRACE_MS,
        })
        .catch(() => undefined);
      await this.awaitExit(SHUTDOWN_GRACE_MS);
    }
    // Throws on a substrate that refuses the kill; `reaped` therefore stays
    // false and the next teardown starts over rather than reporting success.
    this.killNow();
    untrackSession(this.tracked);
    this.staged.cleanup();
    this.reaped = true;
  }

  /** Synchronous, signal-handler-safe kill of the VM. */
  private killNow(): void {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill("SIGKILL");
    }
  }

  private vmExited(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  private async awaitExit(timeoutMs: number): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await Promise.race([
      new Promise<void>((resolve) => this.child.once("exit", () => resolve())),
      delay(timeoutMs),
    ]);
  }

  private async refreshArtifacts(required = false, signal?: AbortSignal): Promise<void> {
    if (this.disposed) return;
    // An exited VM's port may belong to someone else; its listing is not this session's.
    if (this.vmExited()) {
      if (required) throw new Error("Final artifact listing failed (the session VM has exited)");
      return;
    }
    const ordinal = ++this.artifactRefreshOrdinal;
    const res = await this.transport.request(ROUTE.artifacts, { signal });
    if (res.status < 200 || res.status >= 300) {
      if (required) throw new Error(`Final artifact listing failed (HTTP ${res.status})`);
      return;
    }
    // A listing of unknown shape must not reach `artifactCache`.
    const artifacts = parseArtifactsResponse(JSON.parse(res.body.toString("utf8")), this.sessionId);
    // An older poll must not overwrite the listing fetched after preparation.
    if (ordinal < this.artifactRefreshApplied) return;
    this.artifactRefreshApplied = ordinal;
    this.artifactCache = artifacts;
  }

  private assertLive(): void {
    if (this.disposed) {
      throw backendOffense(
        "attest.backend.shuru.session-disposed",
        `session ${this.sessionId} has been torn down and is invalid; sessions are never reused`,
        this.sessionId,
      );
    }
    // The handshake proved who answered on the forwarded port only while this
    // VM held it. Once the VM is gone the port is free for any local process,
    // and the next request would hand it this session's private inputs.
    if (this.vmExited()) {
      // `session-invalid`: a permanent fault to the evidence sink, so an
      // artifact read on a dead VM is not retried.
      throw backendOffense(
        "attest.backend.shuru.session-invalid",
        `session ${this.sessionId}'s VM has exited (code ${this.child.exitCode}, signal ${this.child.signalCode}); the session is invalid and nothing more is sent to its port`,
        this.sessionId,
      );
    }
  }
}

/** Constant-time comparison of two hex secrets of any length. */
function sameSecret(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A {@link WarmVm} plus what a later session's client needs to tear it down. */
interface ReusableVm extends WarmVm {
  staged: StagedSession;
  tracked: TrackedVm;
}

function reusableVm(
  child: ChildProcess,
  staged: StagedSession,
  tracked: TrackedVm,
  baseUrl: string,
  requestToken: string,
  substrateVersion: string | undefined,
): ReusableVm {
  return {
    child,
    staged,
    tracked,
    baseUrl,
    requestToken,
    substrateVersion,
    release: () => {
      untrackSession(tracked);
      staged.cleanup();
    },
  };
}

/**
 * Opens `spec`'s session inside an idle VM, or answers
 * `undefined` when there is none to reuse. The spec's refusals are not re-run:
 * the reuse key covers every input they read, so a VM with this key already
 * passed them.
 *
 * The hello gates mirror `provisionSession`'s on purpose rather than sharing
 * a function with it, so this stays additive while that function is being
 * changed elsewhere. The base-image gate is per VM and already passed.
 */
async function rearmedSession(
  spec: SessionSpec,
  config: ReturnType<typeof resolveShuruConfig>,
  warm: WarmVmPool<ReusableVm>,
): Promise<ProvisionedSession | undefined> {
  const key = reuseKeyFor(spec, config);
  const rearmed = await warm.rearm(key, spec, config.bootTimeoutMs);
  if (rearmed === undefined) return undefined;
  const { vm } = rearmed;
  try {
    if (readProtocolVersion(rearmed.hello) !== SESSION_PROTOCOL_VERSION) {
      throw new Error("the rearmed session daemon speaks another protocol revision");
    }
    const hello = parseSessionHello(rearmed.hello, spec.sessionId);
    if (!sameSecret(hello.proof, rearmed.helloProof) || hello.sessionId !== spec.sessionId) {
      throw new Error("the rearmed session daemon did not prove it is this session's");
    }
    if (spec.browser !== undefined && hello.browser?.mode !== "real") {
      throw new Error("the rearmed session booted without the browser this run requested");
    }
    const client = new ShuruDaemonClient(
      vm.baseUrl,
      new DaemonTransport(vm.baseUrl, rearmed.requestToken),
      hello,
      vm.child,
      vm.staged,
      vm.tracked,
      transportTimeoutFor(config.perInvocationTimeoutMs),
      warm.verdictFor(key, vm),
    );
    return {
      client,
      teardown: (outcome) => client.dispose(outcome),
      baseRelease: parseBaseRelease(hello.baseRelease)?.[BASE_REVISION_KEY] ?? null,
      diagnostics: [
        {
          severity: "info",
          code: "attest.backend.shuru.substrate-version",
          message: `session substrate: ${vm.substrateVersion} (\`shuru --version\`, captured at spawn)`,
        },
        // A report must say when a scenario did not get a VM of its own.
        {
          severity: "info",
          code: "attest.backend.shuru.vm-reused",
          message: `session opened in a reused microVM (sessionReuse, rearm took ${rearmed.rearmMs}ms); see the option's documentation for what is not isolated between sessions`,
        },
      ],
    };
  } catch {
    // An unfit VM is killed here, and gone before the caller boots a fresh one.
    await warm.discard(vm);
    return undefined;
  }
}
