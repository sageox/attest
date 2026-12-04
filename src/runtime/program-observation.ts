/**
 * The OSC 7501 / 7577 reader's state as a process observation, the status
 * waits that read it, and the masked copy written to evidence. The reader
 * itself (program-status.ts) only parses; this is where its events meet the
 * process supervisor's contracts.
 */
import type { Diagnostic } from "../contracts/diagnostic.js";
import type { ProcessStatusWait, ProgramEventRecord, ProgramObservation } from "./process-types.js";
import type { ProgramStatusEvent, ProgramStatusReader } from "./program-status.js";

/** The environment variable a program reads its OSC 7577 token from (the spec's name). */
export const PROGRAM_RESUME_TOKEN_ENV = "OSC7577_TOKEN";

export function emptyProgramObservation(): ProgramObservation {
  return {
    status: null,
    records: [],
    resume: null,
    events: [],
    counts: { accepted: 0, rejected: 0, dropped: 0, queries: 0 },
  };
}

function numbered(reader: ProgramStatusReader): ProgramEventRecord[] {
  // `dropped` events were evicted from the front, so numbering continues from
  // there: a seq handed out once never moves to a different report.
  const { dropped } = reader.stats();
  return reader.events().map((event, index) => ({ ...event, seq: dropped + index + 1 }));
}

/**
 * The numbered report a record came from (offset and stream identify one), so
 * a status carries its seq for a later `after`. A report already evicted past
 * the reader's cap gets seq 0: still a match, just not a usable cursor.
 */
function numberedReport(
  events: ProgramEventRecord[],
  report: ProgramStatusEvent,
): ProgramEventRecord & ProgramStatusEvent {
  // Newest first: a later report can never share an earlier one's offset, but
  // the newest is also the likeliest match. (The repo's lib predates findLast.)
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index] as ProgramEventRecord;
    if (isStatus(event) && event.offset === report.offset && event.stream === report.stream)
      return event;
  }
  return { ...report, seq: 0 };
}

function isStatus(event: ProgramEventRecord): event is ProgramEventRecord & ProgramStatusEvent {
  return event.protocol === "program-status";
}

export function programObservation(reader: ProgramStatusReader | undefined): ProgramObservation {
  if (!reader) return emptyProgramObservation();
  const events = numbered(reader);
  const current = reader.current();
  const status = current === null ? null : numberedReport(events, current);
  return structuredClone({
    status,
    records: [...reader.records().values()],
    resume: reader.resume(),
    events,
    counts: reader.stats(),
  });
}

function matches(event: ProgramStatusEvent, wait: ProcessStatusWait["status"]): boolean {
  const states = Array.isArray(wait.state) ? wait.state : [wait.state];
  if (event.state === "clear" || !states.includes(event.state)) return false;
  if (wait.kind !== undefined && event.kind !== wait.kind) return false;
  if (wait.id !== undefined && event.id !== wait.id) return false;
  return true;
}

/**
 * The status report a wait is satisfied by, or null. Without `after` it is
 * level-triggered: the record (or latest status) as it stands now. With
 * `after` it is edge-triggered: the first matching report numbered later.
 */
export function findProgramStatus(
  observation: ProgramObservation,
  wait: ProcessStatusWait["status"],
): (ProgramEventRecord & ProgramStatusEvent) | null {
  if (wait.after !== undefined) {
    const after = wait.after;
    return (
      observation.events.find(
        (event): event is ProgramEventRecord & ProgramStatusEvent =>
          event.seq > after && isStatus(event) && matches(event, wait),
      ) ?? null
    );
  }
  const candidate =
    wait.id === undefined
      ? observation.status
      : observation.records.find((record) => record.id === wait.id);
  if (!candidate || !matches(candidate, wait)) return null;
  return numberedReport(observation.events, candidate);
}

export function describeStatusWait(wait: ProcessStatusWait["status"]): string {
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
 * The observation as evidence stores it: free text (titles, messages, a
 * resume command and its directory) masked like the rest of the process
 * output. States, kinds, ids and counts come from the specs' closed alphabets.
 */
export function maskProgramObservation(
  observation: ProgramObservation,
  redact: (text: string) => string,
): ProgramObservation {
  const text = (value: string | null): string | null => (value === null ? null : redact(value));
  const status = <T extends ProgramStatusEvent>(event: T): T => ({
    ...event,
    title: text(event.title),
    message: text(event.message),
  });
  return {
    status: observation.status && status(observation.status),
    records: observation.records.map(status),
    resume: observation.resume && {
      ...observation.resume,
      argv: observation.resume.argv?.map(redact) ?? null,
      cwd: text(observation.resume.cwd),
    },
    events: observation.events.map((event) =>
      isStatus(event)
        ? status(event)
        : { ...event, argv: event.argv?.map(redact) ?? null, cwd: text(event.cwd) },
    ),
    counts: { ...observation.counts },
  };
}

/**
 * One report row saying what the program claimed, or null when it reported
 * nothing. Only closed-alphabet fields (state, kind, progress, app, counts):
 * titles and messages are free text and stay in masked evidence, not here.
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
      app: status?.app ?? null,
      resumeDeclared: resume !== null,
      ...counts,
    },
  };
}
