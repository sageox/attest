/**
 * Host-side evidence pull (ADR-004 decision 9): evidence travels over the
 * daemon connection, never a shared filesystem. Each session's artifacts land
 * in `<runsRoot>/<runId>/scenarios/<scenarioInstanceId>/<seat>/<artifactId>`, where the seat is the
 * persona, or `persona@device` for a persona on two devices (ADR-009 D9); the
 * sink treats the key as an opaque path segment.
 * Refs resolve per session because identical relative paths
 * (`web/001-goto.png`) recur across sessions, scenarios and personas.
 *
 * Invariants:
 * - The sink pulls whatever the session lists and names no channel. Ambient
 *   channels (cli transcripts, `web/network.jsonl`) record no EvidenceRef, so
 *   a rejected listing always leaves a diagnostic, even when every recorded
 *   ref resolves.
 * - Within one session a re-pull only adds bytes: a read replaces the copy on
 *   disk only when it is longer, and a failure over a path that already has
 *   bytes is not a gap diagnostic.
 * - A different session's bytes are superseded regardless of length, because
 *   ref ids restart per session while the destination is stable across
 *   attempts. Ownership is recorded per ref path in {@link PULL_OWNERS_FILE};
 *   an unknown owner keeps the same-session rule. Earlier-session bytes this
 *   pull could not refresh are reported as landed, with a stale diagnostic.
 * - An empty file counts as absent: it is never announced as landed and never
 *   supersedes an earlier copy.
 * - Artifact ids come from the guest. A lexically safe id still escapes
 *   through a symlinked ancestor, so every destination is resolved through
 *   symlinks and refused unless it lands under the runs root.
 */

import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import type { Diagnostic } from "../../contracts/diagnostic.js";
import { pathSegmentSchema, relativePathSchema } from "../../contracts/json.js";
import type { DaemonArtifact } from "../daemon.js";
import { EvidenceDedupe } from "./evidence-dedupe.js";

/**
 * One diagnostic per artifact whose bytes could not be pulled, and per
 * step-recorded ref the session's listing never named.
 */
export const EVIDENCE_PULL_FAILED_CODE = "attest.runner.evidence-pull-failed";

/** The two orchestrator methods the pull drives. */
export interface EvidencePullSource {
  sessionArtifacts(sessionId: string): DaemonArtifact[];
  readSessionArtifact(sessionId: string, artifactId: string): Promise<Uint8Array>;
}

/**
 * Only the read is retried: it crosses the daemon connection, while a host-local
 * write failure (ENOSPC, EROFS) does not change on repeat.
 *
 * The budget is shared by the whole scenario pull, so a dead session with
 * fifty artifacts spends it on the first few files instead of multiplying the
 * backoff by fifty while teardown waits.
 */
export interface EvidencePullRetryPolicy {
  /** Total attempts for one file (1 disables retry). */
  attempts: number;
  /** Delay before attempt N+1, last value reused if attempts outrun it. */
  backoffMs: readonly number[];
  /** Extra attempts the whole scenario pull may spend, in total. */
  budget: number;
  /** Injected so tests drive the backoff without wall-clock sleeps. */
  sleep: (ms: number) => Promise<void>;
}

export const DEFAULT_EVIDENCE_PULL_RETRY: EvidencePullRetryPolicy = {
  attempts: 3,
  backoffMs: [50, 200],
  budget: 6,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface PullScenarioEvidenceOptions {
  source: EvidencePullSource;
  runsRoot: string;
  runId: string;
  scenarioInstanceId: string;
  /** seat → sessionId for every admitted session of this scenario instance. */
  sessions: ReadonlyMap<string, string>;
  /**
   * seat → the EvidenceRef paths this scenario's step outcomes recorded.
   * Cross-checked after the pull because a backend's artifact listing can be
   * stale, and a recorded ref it omits needs a diagnostic.
   */
  expectedRefs?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Shared by every pull of one run, so scenarios that captured the same image
   * store it once. Defaults to this pull alone.
   */
  dedupe?: EvidenceDedupe;
  /** Overrides {@link DEFAULT_EVIDENCE_PULL_RETRY} field by field. */
  retry?: Partial<EvidencePullRetryPolicy>;
}

export interface PullScenarioEvidenceResult {
  /** One per file that is not under the run directory. */
  diagnostics: Diagnostic[];
  /**
   * seat → the artifact ids whose bytes are on disk when the pull returns.
   * This can differ from the expected refs, so callers announce this set.
   */
  landed: Map<string, Set<string>>;
}

/**
 * Pulls every listed artifact of every session. Best-effort per file: each
 * failure becomes one {@link EVIDENCE_PULL_FAILED_CODE} diagnostic and the
 * remaining files are still pulled. Never throws.
 */
export async function pullScenarioEvidence(
  opts: PullScenarioEvidenceOptions,
): Promise<PullScenarioEvidenceResult> {
  // runId and scenarioInstanceId are joined into the write path, and a
  // hand-built plan can carry traversal shapes. An unsafe value poisons every
  // session's destination, so refuse the whole pull.
  for (const [field, value] of [
    ["runId", opts.runId],
    ["scenarioInstanceId", opts.scenarioInstanceId],
  ] as const) {
    if (!isSafeSegment(value)) {
      return {
        diagnostics: [
          pullFailure(
            `no evidence was pulled for this scenario: ${field} "${value}" is not a safe directory segment, so no run directory exists for its refs`,
          ),
        ],
        landed: new Map(),
      };
    }
  }

  // Resolved through its own symlinks: a runs root under `/tmp` on macOS is
  // itself a symlink, so comparing real destinations against the lexical root
  // would refuse every legitimate write.
  let runsRootReal: string;
  try {
    await mkdir(opts.runsRoot, { recursive: true });
    runsRootReal = await realpath(opts.runsRoot);
  } catch (e) {
    return {
      diagnostics: [
        pullFailure(
          `no evidence was pulled for this scenario: its runs root "${opts.runsRoot}" could not be resolved, so no write could be proven to land inside it: ${message(e)}`,
        ),
      ],
      landed: new Map(),
    };
  }

  const retry: EvidencePullRetryPolicy = { ...DEFAULT_EVIDENCE_PULL_RETRY, ...opts.retry };
  let retryBudget = Math.max(0, retry.budget);
  const dedupe = opts.dedupe ?? new EvidenceDedupe();

  const scenarioDir = join(opts.runsRoot, opts.runId, "scenarios", opts.scenarioInstanceId);
  const ownersPath = join(scenarioDir, PULL_OWNERS_FILE);
  const owners = await readPullOwners(ownersPath);
  const claimed = new Map<string, Map<string, string>>();

  const diagnostics: Diagnostic[] = [];
  const landed = new Map<string, Set<string>>();
  for (const [persona, sessionId] of opts.sessions) {
    // Programmatic plan builders can bypass the compiler schema's persona
    // constraint.
    if (!isSafeSegment(persona)) {
      diagnostics.push(
        pullFailure(
          `evidence for session ${sessionId} was not pulled: persona "${persona}" is not a safe directory segment, so no evidence root exists for its refs`,
        ),
      );
      continue;
    }
    const evidenceRoot = join(scenarioDir, persona);

    const landedHere = new Set<string>();
    // Null-prototype, including the empty fallback: a ref path is an artifact
    // id the guest chose, and on a plain object an id of "toString" would
    // resolve to a function and read as another session owning the bytes.
    const personaOwners = owners[persona] ?? (Object.create(null) as Record<string, string>);
    const claimedHere = new Map<string, string>();
    // `undefined` covers both this session's own bytes and no record; both
    // keep the monotone rule.
    const foreignOwnerOf = (refPath: string): string | undefined => {
      const owner = personaOwners[refPath];
      return owner !== undefined && owner !== sessionId ? owner : undefined;
    };

    // A rejected listing is remembered, not thrown: refs an earlier pull landed
    // are still on disk, and the reconciliation below finds them.
    let artifacts: DaemonArtifact[] = [];
    let listingError: unknown;
    try {
      artifacts = opts.source.sessionArtifacts(sessionId);
    } catch (e) {
      listingError = e;
    }

    for (const artifact of artifacts) {
      // The id comes from the guest and is untrusted.
      if (!relativePathSchema.safeParse(artifact.id).success) {
        diagnostics.push(
          pullFailure(
            `evidence ref "${artifact.id}" of session ${sessionId} (persona "${persona}") was not pulled: its id is not a safe relative path`,
          ),
        );
        continue;
      }
      // Resolved before any syscall touches it, the `already` probe included,
      // so bytes outside the run directory never decide the monotone rules.
      const target = await realDestinationWithin(runsRootReal, join(evidenceRoot, artifact.id));
      if (target === undefined) {
        diagnostics.push(
          pullFailure(
            `evidence ref "${artifact.id}" of session ${sessionId} (persona "${persona}") has no bytes under the run directory — its destination does not resolve inside the runs root ${runsRootReal}, so it was not pulled (a symlinked directory on the way to it would carry the write out of the run)`,
          ),
        );
        continue;
      }
      const already = await landedBytesOnDisk(target);
      const foreignOwner = foreignOwnerOf(artifact.id);
      // Bytes another session left are not a copy of what this session serves.
      const stale = foreignOwner !== undefined && already !== undefined;
      // Trusting the declared size is safe: it can only keep the copy already
      // on disk. Same-session only, because equal size across two sessions
      // proves nothing about content.
      if (!stale && already !== undefined && already === artifact.bytes) {
        landedHere.add(artifact.id);
        continue;
      }

      const read = await readWithRetry(opts.source, sessionId, artifact.id, retry, () => {
        if (retryBudget <= 0) return false;
        retryBudget--;
        return true;
      });
      if (!read.ok) {
        // An earlier copy still resolves, so this is not a gap.
        if (already !== undefined) {
          landedHere.add(artifact.id);
          if (foreignOwner !== undefined) {
            diagnostics.push(
              staleEvidence(artifact.id, sessionId, persona, foreignOwner, message(read.error)),
            );
          }
          continue;
        }
        diagnostics.push(
          pullFailure(
            `evidence ref "${artifact.id}" of session ${sessionId} (persona "${persona}") has no bytes under the run directory — the pull failed${attemptSuffix(read.attempts)}: ${message(read.error)}`,
          ),
        );
        continue;
      }
      // An empty read does not supersede an earlier session's bytes: a dying
      // fresh session serving an unflushed read would otherwise replace the
      // only complete copy with an empty file.
      if (read.bytes.length === 0 && already !== undefined && foreignOwner !== undefined) {
        landedHere.add(artifact.id);
        diagnostics.push(
          staleEvidence(
            artifact.id,
            sessionId,
            persona,
            foreignOwner,
            "this session served an empty read",
          ),
        );
        continue;
      }
      // Never replace this session's own copy with a shorter or equal one: a
      // session dying mid-flush can serve a truncated read.
      if (!stale && already !== undefined && read.bytes.length <= already) {
        landedHere.add(artifact.id);
        continue;
      }
      // Temp-write-then-rename so the ref's path never holds partial bytes.
      const tmp = `${target}.pull-${randomUUID()}`;
      try {
        await mkdir(dirname(target), { recursive: true });
        // Re-resolve after mkdir created the missing components: only this
        // equality proves nothing was planted at one in between. `rename` over
        // the final name replaces a link, never its target.
        if ((await realpath(dirname(target))) !== dirname(target)) {
          throw new Error(
            `destination ${dirname(target)} stopped resolving to itself — refusing to write through it`,
          );
        }
        // Exclusive create: the name carries a UUID, so a collision means
        // something else is at that path and must not be written through.
        const linked = await dedupe.link(read.bytes, tmp);
        if (!linked) await writeFile(tmp, read.bytes, { flag: "wx" });
        await rename(tmp, target);
        // POSIX rename does nothing when both names already share one inode, as
        // when a new session re-serves the bytes at this path, and leaves `tmp`.
        if (linked) await rm(tmp, { force: true });
        else await dedupe.remember(read.bytes, target);
        claimedHere.set(artifact.id, sessionId);
        // An empty artifact is mirrored (a re-pull may still grow it) but is
        // not announced as landed; it gets the gap diagnostic instead.
        if (read.bytes.length > 0) {
          landedHere.add(artifact.id);
        } else {
          diagnostics.push(
            pullFailure(
              `evidence ref "${artifact.id}" of session ${sessionId} (persona "${persona}") has no bytes under the run directory — the session served an empty read`,
            ),
          );
        }
      } catch (e) {
        await rm(tmp, { force: true }).catch(() => undefined);
        if (already !== undefined) {
          landedHere.add(artifact.id);
          if (foreignOwner !== undefined) {
            diagnostics.push(
              staleEvidence(artifact.id, sessionId, persona, foreignOwner, message(e)),
            );
          }
          continue;
        }
        diagnostics.push(
          pullFailure(
            `evidence ref "${artifact.id}" of session ${sessionId} (persona "${persona}") has no bytes under the run directory — the pull failed: ${message(e)}`,
          ),
        );
      }
    }

    // A recorded ref the listing omitted is a gap only when no bytes sit at
    // its path: an earlier pull may have landed it already.
    const expected = opts.expectedRefs?.get(persona);
    const listed = new Set(artifacts.map((artifact) => artifact.id));
    const gaps: string[] = [];
    for (const refPath of expected ?? []) {
      if (listed.has(refPath)) continue;
      // Same containment as the pull itself.
      const rescuePath = relativePathSchema.safeParse(refPath).success
        ? await realDestinationWithin(runsRootReal, join(evidenceRoot, refPath))
        : undefined;
      if (rescuePath !== undefined && (await landedBytesOnDisk(rescuePath)) !== undefined) {
        landedHere.add(refPath);
        const rescuedFrom = foreignOwnerOf(refPath);
        if (rescuedFrom !== undefined) {
          diagnostics.push(
            staleEvidence(
              refPath,
              sessionId,
              persona,
              rescuedFrom,
              "this session's artifact listing never named it",
            ),
          );
        }
        continue;
      }
      gaps.push(refPath);
    }

    if (listingError !== undefined) {
      // Always exactly one diagnostic for a rejected listing: ambient channels
      // are visible only through the listing, so "every recorded ref resolves"
      // does not mean nothing was lost. Refs that do not resolve are named, and
      // the message never claims absence over bytes that are on disk.
      const unenumerable = `evidence for session ${sessionId} (persona "${persona}") could not be enumerated`;
      const ambient =
        "any artifact this session captured without a step recording a ref for it (subprocess transcripts, web network captures) could not be pulled";
      if (expected === undefined) {
        diagnostics.push(
          pullFailure(
            `${unenumerable}, so no artifact of this session could be pulled: ${message(listingError)}`,
          ),
        );
      } else if (gaps.length > 0) {
        diagnostics.push(
          pullFailure(
            `${unenumerable}, so ${gaps.length === 1 ? "this recorded ref has" : `these ${gaps.length} recorded refs have`} no bytes under the run directory (${gaps.map((refPath) => `"${refPath}"`).join(", ")}), and ${ambient}: ${message(listingError)}`,
          ),
        );
      } else {
        diagnostics.push(
          pullFailure(
            `${unenumerable}: every ref this scenario's steps recorded for it resolves under the run directory, but a recorded ref is not the whole capture — ${ambient}: ${message(listingError)}`,
          ),
        );
      }
    } else {
      for (const refPath of gaps) {
        diagnostics.push(
          pullFailure(
            `evidence ref "${refPath}" of session ${sessionId} (persona "${persona}") has no bytes under the run directory — a step recorded the ref but the session's artifact listing never named it, so it was not pulled`,
          ),
        );
      }
    }
    if (landedHere.size > 0) landed.set(persona, landedHere);
    if (claimedHere.size > 0) claimed.set(persona, claimedHere);
  }
  await writePullOwners(runsRootReal, ownersPath, owners, claimed);
  return { diagnostics, landed };
}

// Sits beside the persona directories, never inside one, so it cannot collide
// with an EvidenceRef path.
const PULL_OWNERS_FILE = ".attest-evidence-pull.json";

/** persona → ref path → the session whose bytes are at that path. */
type PullOwners = Record<string, Record<string, string>>;

/** Anything unreadable, mis-shaped or absent reads as "unknown owner". */
async function readPullOwners(path: string): Promise<PullOwners> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    // Null-prototype at both levels: the file is untrusted input, and
    // `JSON.parse` yields "__proto__" as an own key, which on a plain object
    // would hit Object.prototype's setter instead of recording an owner.
    const owners: PullOwners = Object.create(null) as PullOwners;
    for (const [persona, refs] of Object.entries(parsed as Record<string, unknown>)) {
      if (refs === null || typeof refs !== "object" || Array.isArray(refs)) continue;
      const byRef: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [refPath, sessionId] of Object.entries(refs as Record<string, unknown>)) {
        if (typeof sessionId === "string") byRef[refPath] = sessionId;
      }
      owners[persona] = byRef;
    }
    return owners;
  } catch {
    return {};
  }
}

/**
 * Best effort: a failed write here must not add a diagnostic to a scenario
 * whose evidence pulled fine. Losing the file only costs the next re-entry its
 * new-session knowledge.
 */
async function writePullOwners(
  runsRootReal: string,
  path: string,
  previous: PullOwners,
  claimed: ReadonlyMap<string, ReadonlyMap<string, string>>,
): Promise<void> {
  if (claimed.size === 0) return;
  // Merged per persona: refs this pull did not touch keep their recorded owner.
  const merged: PullOwners = { ...previous };
  for (const [persona, refs] of claimed) {
    merged[persona] = { ...(previous[persona] ?? {}), ...Object.fromEntries(refs) };
  }
  let tmp: string | undefined;
  try {
    await mkdir(dirname(path), { recursive: true });
    // Containment applies here too: the write goes through the same ancestors.
    const resolved = await realDestinationWithin(runsRootReal, path);
    if (resolved === undefined) return;
    tmp = `${resolved}.pull-${randomUUID()}`;
    // Temp-then-rename: a torn write would read back as "unknown owner".
    await writeFile(tmp, `${JSON.stringify(merged, null, 2)}\n`, { flag: "wx" });
    await rename(tmp, resolved);
  } catch {
    if (tmp !== undefined) await rm(tmp, { force: true }).catch(() => undefined);
  }
}

/**
 * The real path `target` will have once it exists, or `undefined` when that is
 * not under `rootReal` (itself a resolved, existing directory).
 *
 * Resolves the deepest existing ancestor and re-appends the missing
 * components: a component that does not exist cannot be a symlink. The caller
 * re-checks after `mkdir` to close the window in between.
 */
async function realDestinationWithin(
  rootReal: string,
  target: string,
): Promise<string | undefined> {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    let real: string | undefined;
    try {
      real = await realpath(current);
    } catch {
      const parent = dirname(current);
      // `dirname` is a fixed point at the filesystem root.
      if (parent === current) return undefined;
      missing.unshift(basename(current));
      current = parent;
      continue;
    }
    const full = missing.length > 0 ? join(real, ...missing) : real;
    return full === rootReal || full.startsWith(`${rootReal}${sep}`) ? full : undefined;
  }
}

function isSafeSegment(s: string): boolean {
  return pathSegmentSchema.safeParse(s).success;
}

/**
 * Size of the landed copy at `path`, or undefined when nothing exists, a
 * directory sits there, or the file is empty. A zero-byte file is what an
 * unflushed read leaves behind and must not count as a completed pull.
 *
 * `lstat`, not `stat`: a symlink at a ref's own path reads as absent, so a
 * file outside the run directory never decides the monotone rules.
 */
async function landedBytesOnDisk(path: string): Promise<number | undefined> {
  try {
    const info = await lstat(path);
    return info.isFile() && info.size > 0 ? info.size : undefined;
  } catch {
    return undefined;
  }
}

type ReadAttempt =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; error: unknown; attempts: number };

/**
 * The error handed back is the last one seen, verbatim, so the diagnostic
 * carries the backend's own message.
 */
async function readWithRetry(
  source: EvidencePullSource,
  sessionId: string,
  artifactId: string,
  policy: EvidencePullRetryPolicy,
  spendBudget: () => boolean,
): Promise<ReadAttempt> {
  for (let attempt = 1; ; attempt++) {
    try {
      return { ok: true, bytes: await source.readSessionArtifact(sessionId, artifactId) };
    } catch (error) {
      // Retrying a permanent fault only delays the diagnostic and burns budget.
      if (attempt >= policy.attempts || isPermanentFault(error) || !spendBudget()) {
        return { ok: false, error, attempts: attempt };
      }
      const delay = policy.backoffMs[Math.min(attempt - 1, policy.backoffMs.length - 1)] ?? 0;
      if (delay > 0) await policy.sleep(delay);
    }
  }
}

/**
 * Fault names a retry cannot change, matched on the last dot-segment of a
 * diagnostic code because every backend adapter namespaces its own codes
 * (ADR-004). Matched structurally rather than with `instanceof AttestError`:
 * the error crosses an adapter boundary, where a duplicated module instance
 * breaks `instanceof`.
 *
 * This is a contract on adapters: raise one of these only for the condition it
 * names, never for a general failure to serve the artifact, or a transient
 * fault becomes a permanent gap.
 */
const PERMANENT_FAULT_SUFFIXES = new Set([
  "unknown-artifact",
  "session-disposed",
  "session-not-found",
  "session-not-provisioned",
  "session-invalid",
]);

function isPermanentFault(error: unknown): boolean {
  const diagnostics = (error as { diagnostics?: unknown })?.diagnostics;
  if (!Array.isArray(diagnostics)) return false;
  return diagnostics.some((d: unknown) => {
    const code = (d as { code?: unknown })?.code;
    return typeof code === "string" && PERMANENT_FAULT_SUFFIXES.has(code.split(".").pop() ?? "");
  });
}

function attemptSuffix(attempts: number): string {
  return attempts > 1 ? ` after ${attempts} attempts` : "";
}

/**
 * The ref resolves to bytes a different session of this scenario instance
 * pulled and this pull could not refresh. Not a gap, but it must be reported.
 */
function staleEvidence(
  refPath: string,
  sessionId: string,
  persona: string,
  priorSessionId: string,
  detail: string,
): Diagnostic {
  return pullFailure(
    `evidence ref "${refPath}" of session ${sessionId} (persona "${persona}") was not refreshed by this pull — the bytes under the run directory were pulled from an earlier session (${priorSessionId}) of this scenario instance and may be stale: ${detail}`,
  );
}

function pullFailure(msg: string): Diagnostic {
  // `warning`: an evidence gap never decides the business verdict.
  return { severity: "warning", code: EVIDENCE_PULL_FAILED_CODE, message: msg };
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
