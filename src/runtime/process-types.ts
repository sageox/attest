import type { Diagnostic, EvidenceRef } from "../contracts/diagnostic.js";
import type {
  ProgramBlockedKind,
  ProgramEvent,
  ProgramResumeEvent,
  ProgramState,
  ProgramStatusEvent,
} from "./program-status.js";

export type ProcessStream = "stdout" | "stderr";
export type ProcessRange = { start: number; end: number; truncated: boolean };
export type ProcessOutput = {
  stdout: string;
  stderr: string;
  ranges: { stdout: ProcessRange; stderr: ProcessRange };
};
/** An accepted report, numbered in arrival order so a wait can ask for one "after" another. */
export type ProgramEventRecord = ProgramEvent & { seq: number };
/**
 * What the program said about itself over OSC 7501 (status) and OSC 7577
 * (resume), read from its output. Self-reported: evidence of what the program
 * claimed, never proof that it happened.
 */
export type ProgramObservation = {
  /** The latest status that is not `clear`; null when the program reported none. */
  status: (ProgramEventRecord & ProgramStatusEvent) | null;
  /** Live status records by id, after replace and `clear`. */
  records: ProgramStatusEvent[];
  /** The latest resume declaration whose mac matched this process's token. Attest never runs it. */
  resume: ProgramResumeEvent | null;
  /** Accepted reports in arrival order (the oldest are dropped past the reader's cap). */
  events: ProgramEventRecord[];
  counts: { accepted: number; rejected: number; dropped: number; queries: number };
};
export type ProcessResult = ProcessOutput & {
  exitCode: number | null;
  signal: string | null;
  terminationReason: string | null;
  durationMs: number;
};
export type ProcessMatch = {
  text: string;
  groups: (string | null)[];
  namedGroups: Record<string, string | null>;
  stream: ProcessStream;
  cursor: string;
};
export type ProcessObservation = ProcessOutput & {
  handle: string | null;
  completion: ProcessResult | null;
  program: ProgramObservation;
};
export type ProcessWait = {
  pattern: { source: string; flags?: string };
  stream?: ProcessStream;
  mode?: "line" | "text";
  after?: string;
};
/** Wait for an OSC 7501 status instead of output text. */
export type ProcessStatusWait = {
  status: {
    state: ProgramState | ProgramState[];
    /** For `blocked`: which question the program is waiting on. */
    kind?: ProgramBlockedKind;
    /** A record id; without one, the latest status of any record. */
    id?: string;
    /**
     * Only a report numbered after this `seq` counts. Without it the wait is
     * satisfied by the status already current, which is right for "is it idle"
     * and wrong for "idle again after my input".
     */
    after?: number;
  };
};
export type ProcessStartOptions = {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  keepStdinOpen?: boolean;
  tag?: string;
  timeoutMs?: number;
  maxLifetimeMs?: number;
  until?: ProcessWait;
  signal?: AbortSignal;
};
export type ProcessActionOptions = { handle: string; timeoutMs?: number; signal?: AbortSignal };
export type ProcessActionResult<T extends ProcessObservation = ProcessObservation> = {
  status: "completed" | "failed" | "timeout";
  raw: T;
  diagnostics: Diagnostic[];
  evidence: EvidenceRef[];
};
export type ProcessStartRaw = ProcessObservation & { match: ProcessMatch | null };
export type ProcessWaitRaw = ProcessObservation & {
  match: ProcessMatch | null;
  /** The status report a status wait matched; null for a text wait. */
  statusMatch: (ProgramEventRecord & ProgramStatusEvent) | null;
};
export type ProcessWriteRaw = ProcessObservation & { bytesWritten: number; stdinEnded: boolean };

export interface ProcessSupervisor {
  start(options: ProcessStartOptions): Promise<ProcessActionResult<ProcessStartRaw>>;
  waitFor(
    options: ProcessActionOptions & (ProcessWait | ProcessStatusWait),
  ): Promise<ProcessActionResult<ProcessWaitRaw>>;
  write(
    options: ProcessActionOptions & { text: string; end?: boolean },
  ): Promise<ProcessActionResult<ProcessWriteRaw>>;
  waitForExit(options: ProcessActionOptions): Promise<ProcessActionResult>;
  stop(options: ProcessActionOptions): Promise<ProcessActionResult>;
  close(): Promise<void>;
  cleanupDiagnostics(): Diagnostic[];
}
