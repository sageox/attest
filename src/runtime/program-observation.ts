/**
 * The OSC 7501 / 7577 reader's state as a process observation, the status
 * waits that read it, and the masked copy written to evidence. The reader
 * itself (program-status.ts) only parses; this is where its events meet the
 * process supervisor's contracts.
 */
import type { Diagnostic } from "../contracts/diagnostic.js";
import type { ProcessStatusWait, ProgramObservation } from "./process-types.js";
import type { ProgramEvent, ProgramStatusEvent, ProgramStatusReader } from "./program-status.js";

/** The environment variable a program reads its OSC 7577 token from (the spec's name). */
export const PROGRAM_RESUME_TOKEN_ENV = "OSC7577_TOKEN";

type StatusWait = ProcessStatusWait["status"];

export function emptyProgramObservation(): ProgramObservation {
  return {
    status: null,
    records: [],
    resume: null,
    events: [],
    counts: { accepted: 0, rejected: 0, dropped: 0, queries: 0 },
  };
}

export function programObservation(reader: ProgramStatusReader | undefined): ProgramObservation {
  if (!reader) return emptyProgramObservation();
  return structuredClone({
    status: reader.current(),
    records: [...reader.records().values()],
    resume: reader.resume(),
    events: [...reader.events()],
    counts: reader.stats(),
  });
}

/** Whether a report satisfies a status wait's state, kind and id (not its `after`). */
export function matchesStatusWait(
  event: ProgramEvent,
  wait: StatusWait,
): event is ProgramStatusEvent {
  if (event.protocol !== "program-status" || event.state === "clear") return false;
  const states = Array.isArray(wait.state) ? wait.state : [wait.state];
  if (!states.includes(event.state)) return false;
  if (wait.kind !== undefined && event.kind !== wait.kind) return false;
  if (wait.id !== undefined && event.id !== wait.id) return false;
  return true;
}

/**
 * The report a wait is satisfied by right now, or null. Without `after` it is
 * level-triggered: the record (or latest status) as it stands. With `after` it
 * is edge-triggered: the first matching report numbered later that the reader
 * still holds. A report evicted before this check is caught by the
 * supervisor's per-wait hook instead (the reader's `onAccept`).
 */
export function findProgramStatus(
  reader: ProgramStatusReader,
  wait: StatusWait,
): ProgramStatusEvent | null {
  if (wait.after !== undefined) {
    const after = wait.after;
    for (const event of reader.events())
      if (event.seq > after && matchesStatusWait(event, wait)) return event;
    return null;
  }
  const candidate = wait.id === undefined ? reader.current() : reader.records().get(wait.id);
  return candidate && matchesStatusWait(candidate, wait) ? candidate : null;
}

export function describeStatusWait(wait: StatusWait): string {
  const states = Array.isArray(wait.state) ? wait.state.join(" or ") : wait.state;
  return [
    `status ${states}`,
    wait.kind ? `kind ${wait.kind}` : "",
    wait.id !== undefined ? `id ${JSON.stringify(wait.id)}` : "",
    wait.after !== undefined ? `after report ${wait.after}` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * The observation as evidence stores it. Everything a program chose is masked
 * like the rest of its output: titles, messages, record ids and app names
 * (ids and apps are only character-restricted, so a secret fits in them), a
 * resume command and its directory. States, kinds and counts are closed
 * vocabularies and stay as reported.
 */
export function maskProgramObservation(
  observation: ProgramObservation,
  redact: (text: string) => string,
): ProgramObservation {
  const text = (value: string | null): string | null => (value === null ? null : redact(value));
  const status = (event: ProgramStatusEvent): ProgramStatusEvent => ({
    ...event,
    id: redact(event.id),
    app: text(event.app),
    title: text(event.title),
    message: text(event.message),
  });
  const masked = (event: ProgramEvent): ProgramEvent =>
    event.protocol === "program-status"
      ? status(event)
      : { ...event, argv: event.argv?.map(redact) ?? null, cwd: text(event.cwd) };
  return {
    status: observation.status && status(observation.status),
    records: observation.records.map(status),
    resume: observation.resume && {
      ...observation.resume,
      argv: observation.resume.argv?.map(redact) ?? null,
      cwd: text(observation.resume.cwd),
    },
    events: observation.events.map(masked),
    counts: { ...observation.counts },
  };
}

/**
 * One report row saying what the program claimed, or null when it reported
 * nothing. Closed-vocabulary fields only (state, kind, progress, counts): an
 * app name, id, title or message is the program's own text, kept to masked
 * evidence.
 */
export function programStatusDiagnostic(
  command: string,
  observation: ProgramObservation,
): Diagnostic | null {
  const { counts, status, resume } = observation;
  if (counts.accepted === 0 && counts.rejected === 0) return null;
  // The bare program name: a path or argument could carry a secret.
  const name = command.split(/[\\/]/).at(-1) ?? command;
  const said = status
    ? `status ${status.state}${status.kind ? ` (${status.kind})` : ""}${status.progress !== null ? ` ${status.progress}%` : ""}`
    : "no current status";
  const parts = [`${name} reported ${said}`, `${counts.accepted} report(s)`];
  if (counts.rejected > 0) parts.push(`${counts.rejected} rejected`);
  if (resume) parts.push("declared a resume command");
  return {
    severity: "info",
    code: "attest.cli.program-status",
    message: parts.join("; "),
    detail: {
      state: status?.state ?? null,
      kind: status?.kind ?? null,
      progress: status?.progress ?? null,
      resumeDeclared: resume !== null,
      ...counts,
    },
  };
}
