/**
 * The backend-specific half of configuration (ADR-004 D7). It is closed over by
 * {@link import("./provider.js").shuruProvider} and never appears in a
 * `SessionSpec`. Named options only: there is deliberately no raw-flag escape
 * hatch (D8).
 */

/**
 * How this adapter sources one approved secret name (ADR-004 D5), as Shuru's
 * `--secret NAME=HOST_ENV_VAR@host1,host2`.
 *
 * Shuru does not copy the value into the guest. It puts a per-run placeholder
 * token in the guest environment and substitutes the real value in its proxy
 * for requests to the named hosts. What the daemon redacts in-session is
 * therefore the placeholder.
 */
export interface ShuruSecretBinding {
  /** Name of the host environment variable holding the value, never the value. */
  env: string;
  /** Hosts the secret may be substituted into requests for. Shuru requires at least one. */
  hosts: readonly string[];
}

export interface ShuruProviderConfig {
  /**
   * Checkpoint sessions boot from. Defaults to `attest-base` (D10). For more
   * than Node, point it at a layer built with
   * `shuru checkpoint create <name> --from attest-base -- <your provisioning>`.
   */
  checkpoint?: string;
  /**
   * Guest RAM. Defaults to {@link DEFAULT_MEMORY_MB}; the base image ships a
   * browser (ADR-006).
   */
  memoryMb?: number;
  cpus?: number;
  /**
   * Inert. On shuru 0.6.3 `--disk-size` applies to a fresh boot only, and
   * sessions always boot `--from` a checkpoint, which keeps the disk it was
   * built with. The adapter never emits the flag: shuru echoes the ignored value
   * in its boot banner as if honoured.
   */
  diskSizeMb?: number;
  /** Approved secret name -> how this adapter sources it (D5). */
  secrets?: Readonly<Record<string, ShuruSecretBinding>>;
  /**
   * Absolute host path of a WAV file that feeds Chromium's fake microphone in
   * real-browser sessions (`--use-file-for-fake-audio-capture`); ignored for
   * other sessions. Chromium loops the file. Without it the fake mic plays a
   * 440 Hz tone, which a speech pipeline transcribes to nothing.
   *
   * PCM WAV only. The header is checked on the host before boot, and an
   * unreadable file is refused, because either would otherwise show up as a
   * silent microphone inside the VM.
   *
   * Mounted read-only at {@link GUEST_FAKE_AUDIO_CAPTURE_PATH}, outside the
   * bundle directory. Nothing in the guest imports or executes it, so it is not
   * project material in the sense of ADR-004 D3.
   */
  fakeAudioCaptureFile?: string;
  // There is deliberately no `files` option: an adapter must not accept project
  // material through its own configuration (ADR-004 D3), and nothing would
  // distinguish a fixture tree from transpiled driver or executor modules.
  // Project inputs belong in portable session.fixtures.
  /**
   * Where staging directories are created. Shuru refuses to mount any path
   * outside the CWD it was invoked from, so the adapter stages into one root
   * and runs `shuru` there. Defaults to a per-user `attest-shuru-<uid>`
   * directory in the OS temp directory.
   *
   * The adapter stages under an `attest-shuru/` segment inside this directory,
   * and `attest prune` reclaims only that segment.
   *
   * That segment must be yours, writable only by you (mode bits and, on macOS,
   * ACLs) and not a symlink; the directory given here must be yours or root's
   * and not writable by others unless it has the sticky bit. A run refuses
   * otherwise, because whoever can rename entries in either can swap the
   * runtime and Shuru config the run executes.
   */
  stagingRoot?: string;
  // There is deliberately no `runtimeDir` option either: the daemon entry in it
  // is executed. The runtime is resolved from this module's own location
  // (`resolveRuntimeDir`, staging.ts), which no configuration can redirect.
  /**
   * How long a session may take to boot and answer its first handshake. A boot
   * that times out is retried once, so a session can wait up to twice this, or
   * three times when it first tried to reuse VMs that did not answer.
   */
  bootTimeoutMs?: number;
  /** Forwarded to the in-session daemon. */
  perInvocationTimeoutMs?: number;
  /** Diagnostics kill switch (ADR-002), forwarded to the in-session daemon. */
  diagnosticsEnabled?: boolean;
  /**
   * Refuse to run when the booted image's `attest-base` provenance does not
   * match the base this build of Attest ships. Defaults to on: a layer built on
   * a superseded base would otherwise run an outdated runtime silently.
   */
  requireCurrentBaseImage?: boolean;
  /**
   * Default `"vm"`: keep the microVM of a scenario that passed and open a
   * later session with the same boot inputs inside it, instead of
   * booting one VM per session. Each session still gets its own guest daemon
   * process and its own Chromium. `"off"` boots a fresh VM for every session:
   * choose it when the code under test is not trusted, or when scenarios
   * change anything on the "not isolated" list below.
   *
   * Between sessions the guest kills every process the boot did not start,
   * and removes what was added to `/tmp`, the home directory and the
   * artifacts directory. The home directory is the guest's `HOME`, the
   * account's own, and what the session's `env` names as `HOME`, `TMPDIR` or an
   * XDG directory. The base image sets `HOME=/`, where that means new top-level
   * entries, everything in dot directories such as `/.config`, and `/root`.
   * If that reset cannot be proven, the VM is discarded and a fresh one boots.
   * A VM is never reused after a session that had `secretNames`, handled a
   * private value, belonged to a scenario that did not pass, reported a cleanup
   * failure, or stopped a process the image starts at boot, nor across
   * different files, network posture, base URL, persona or device.
   *
   * NOT isolated between the sessions of one reused VM:
   *  - files written anywhere else, such as `/var/tmp` or `/etc`;
   *  - a file under those directories that is rewritten with its old size
   *    and modification time;
   *  - kernel and system state: the clock, sysctl, mounts, network
   *    configuration, the page cache, and the memory of daemons the image
   *    itself starts;
   *  - anything done by code that sets out to defeat the reset. It runs as
   *    root in the guest, so only a fresh VM is a boundary against it.
   */
  sessionReuse?: "vm" | "off";
}

export interface ResolvedShuruConfig extends ShuruProviderConfig {
  checkpoint: string;
  memoryMb: number;
  requireCurrentBaseImage: boolean;
  bootTimeoutMs: number;
  sessionReuse: "vm" | "off";
}

/**
 * A warm boot answers in 1-2 s. The ceiling only turns a wedged VM into a
 * clear failure instead of a hung suite, so it is generous rather than tuned.
 */
const DEFAULT_BOOT_TIMEOUT_MS = 120_000;

/**
 * Above shuru 0.6.3's 2048 MB default because `attest-base` ships Chromium
 * (ADR-006). It is a workload budget, not a measured floor: an empty page runs
 * at 512 MB, which says nothing about an application page plus Stagehand.
 * Erring high is nearly free, since guest RAM is a ceiling the host backs on
 * demand, while a guest that runs out mid-run reports a killed browser.
 *
 * Must equal SESSION_MEMORY_MB in `scripts/attest-base/build.sh`, which
 * verifies the browser under this budget (asserted in invocation.test.ts).
 */
export const DEFAULT_MEMORY_MB = 4096;

/** The base image this adapter owns and ships (ADR-004 D10). */
export const ATTEST_BASE_CHECKPOINT = "attest-base";

/**
 * Guest directory for this adapter's own fixture content (the fake-microphone
 * WAV). It is on the reserved list `staging.ts` refuses resolved files
 * against, so project material can never be mounted over it.
 */
export const GUEST_FIXTURES_DIR = "/attest/fixtures";

/**
 * Guest path of the mounted fake-microphone WAV, shared by the host stager and
 * the guest launcher. It lives in this module because the module has no
 * imports, so the guest's runtime graph does not grow.
 */
export const GUEST_FAKE_AUDIO_CAPTURE_PATH = `${GUEST_FIXTURES_DIR}/fake-audio-capture.wav`;

export function resolveShuruConfig(config: ShuruProviderConfig): ResolvedShuruConfig {
  return {
    ...config,
    checkpoint: config.checkpoint ?? ATTEST_BASE_CHECKPOINT,
    memoryMb: config.memoryMb ?? DEFAULT_MEMORY_MB,
    requireCurrentBaseImage: config.requireCurrentBaseImage ?? true,
    bootTimeoutMs: config.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS,
    sessionReuse: config.sessionReuse ?? "vm",
  };
}
