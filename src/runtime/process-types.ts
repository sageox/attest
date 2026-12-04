import type { Diagnostic, EvidenceRef } from "../contracts/diagnostic.js";

export type ProcessStream = "stdout" | "stderr";
export type ProcessRange = { start: number; end: number; truncated: boolean };
export type ProcessOutput = {
  stdout: string;
  stderr: string;
  ranges: { stdout: ProcessRange; stderr: ProcessRange };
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
};
export type ProcessWait = {
  pattern: { source: string; flags?: string };
  stream?: ProcessStream;
  mode?: "line" | "text";
  after?: string;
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
export type ProcessWaitRaw = ProcessObservation & { match: ProcessMatch | null };
export type ProcessWriteRaw = ProcessObservation & { bytesWritten: number; stdinEnded: boolean };

export interface ProcessSupervisor {
  start(options: ProcessStartOptions): Promise<ProcessActionResult<ProcessStartRaw>>;
  waitFor(
    options: ProcessActionOptions & ProcessWait,
  ): Promise<ProcessActionResult<ProcessWaitRaw>>;
  write(
    options: ProcessActionOptions & { text: string; end?: boolean },
  ): Promise<ProcessActionResult<ProcessWriteRaw>>;
  waitForExit(options: ProcessActionOptions): Promise<ProcessActionResult>;
  stop(options: ProcessActionOptions): Promise<ProcessActionResult>;
  close(): Promise<void>;
  cleanupDiagnostics(): Diagnostic[];
}
