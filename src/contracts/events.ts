import { z } from "zod";
import { deviceProfileNameSchema } from "./device-profile.js";
import { diagnosticSchema } from "./diagnostic.js";
import { controlInventorySchema, runDevicesSchema, seatSchema } from "./inventory.js";
import { restoreJournalEvent } from "./journal-line.js";
import {
  ForbiddenKeyError,
  JsonSerializationError,
  findForbiddenKey,
  findJsonCycle,
  pathSegmentSchema,
} from "./json.js";
import {
  operationSchema,
  pulledEvidenceRefSchema,
  runBrowserModeSchema,
  runEngineSchema,
  runFinalizeStatusSchema,
  runNetworkRestrictionSchema,
  scenarioOutcomeSchema,
  stepPhaseSchema,
  stepSourceSchema,
  stepStatusSchema,
} from "./report.js";
import { runtimeEnvelopeStatusSchema } from "./runtime-envelope.js";

/**
 * The run event stream (ADR-007), the runner's only output. The live view is a
 * fold of the events so far and `run-report.json` is the fold of all of them.
 * Every event carries a monotonic per-run `seq` and an ISO `ts`; the reducer
 * derives all report times from these and never consults a clock, which keeps
 * the fold deterministic.
 */

const eventEnvelopeFields = {
  /** Monotonic per-run sequence number, starting at 1. */
  seq: z.number().int().positive(),
  /** ISO timestamp stamped by the emitter from the runner's clock. */
  ts: z.iso.datetime(),
} as const;

export const runStartedEventSchema = z.strictObject({
  ...eventEnvelopeFields,
  kind: z.literal("run-started"),
  /** Segment, not a free string: readers join it as `<runsRoot>/<runId>/…`. */
  runId: pathSegmentSchema,
  /** Distinct feature paths of the run's plans, in first-appearance order. */
  features: z.array(z.string().min(1)),
  /** The network posture this run ACTUALLY has (the report's `network` block). */
  network: runNetworkRestrictionSchema,
  /**
   * Optional on the event only: events have no version gate, so a journal
   * without it must still parse and fold. The runner always emits it and the
   * reducer refuses to materialize a report without it.
   */
  engine: runEngineSchema.optional(),
});

export const scenarioStartedEventSchema = z.strictObject({
  ...eventEnvelopeFields,
  kind: z.literal("scenario-started"),
  scenarioInstanceId: pathSegmentSchema,
  feature: z.string().min(1),
  scenario: z.string().min(1),
  /** Enclosing Gherkin Rule name; null when the scenario sits under none. */
  rule: z.string().min(1).nullable(),
  /** Distinct personas of the gang, in first-appearance (fan-out) order. */
  personas: z.array(pathSegmentSchema).min(1),
  /**
   * The device this instance ran on. Present only when the suite expanded its
   * scenarios per device, so a journal without `browser.runOn` is unchanged.
   */
  device: deviceProfileNameSchema.optional(),
});

export const sessionReadyEventSchema = z.strictObject({
  ...eventEnvelopeFields,
  kind: z.literal("session-ready"),
  scenarioInstanceId: pathSegmentSchema,
  persona: pathSegmentSchema,
  sessionId: z.string().min(1),
  /** Substrate release the session runs on; null when the backend reports none. */
  baseRelease: z.string().min(1).nullable(),
  /** The device this session's browser launched with (ADR-009 D9). Only for a
   *  persona that uses two devices in one instance, or under `browser.runOn`. */
  device: deviceProfileNameSchema.optional(),
  /** Present only when it differs from `persona`: `persona@device`. */
  seat: seatSchema.optional(),
});

export const stepStartedEventSchema = z.strictObject({
  ...eventEnvelopeFields,
  kind: z.literal("step-started"),
  scenarioInstanceId: pathSegmentSchema,
  stepText: z.string().min(1),
  phase: stepPhaseSchema,
  persona: pathSegmentSchema,
  source: stepSourceSchema,
  /** The seat's device and name (ADR-009 D9); see {@link sessionReadyEventSchema}. */
  device: deviceProfileNameSchema.optional(),
  seat: seatSchema.optional(),
});

export const operationFinishedEventSchema = z.strictObject({
  ...eventEnvelopeFields,
  kind: z.literal("operation-finished"),
  scenarioInstanceId: pathSegmentSchema,
  /** The full operation outcome, envelope inline. */
  operation: operationSchema,
});

/**
 * The controls a step's page offered, used and sent (ADR-009 D5), merged over
 * the step's actions. Emitted after the step's last `operation-finished` and
 * before its `step-finished`, and only when the suite sets `browser.runOn`, so
 * a journal without devices is unchanged.
 */
export const stepInventoryEventSchema = z.strictObject({
  ...eventEnvelopeFields,
  kind: z.literal("step-inventory"),
  scenarioInstanceId: pathSegmentSchema,
  inventory: controlInventorySchema,
});

export const stepFinishedEventSchema = z.strictObject({
  ...eventEnvelopeFields,
  kind: z.literal("step-finished"),
  scenarioInstanceId: pathSegmentSchema,
  status: stepStatusSchema,
  durationMs: z.number().int().nonnegative(),
});

export const evidencePulledEventSchema = z.strictObject({
  ...eventEnvelopeFields,
  kind: z.literal("evidence-pulled"),
  scenarioInstanceId: pathSegmentSchema,
  /** Refs whose bytes the runner pulled into the run directory. The reducer
   *  copies these straight into `ScenarioReport.pulledEvidence`, hence the
   *  shared schema. */
  refs: z.array(pulledEvidenceRefSchema),
});

export const scenarioFinishedEventSchema = z.strictObject({
  ...eventEnvelopeFields,
  kind: z.literal("scenario-finished"),
  scenarioInstanceId: pathSegmentSchema,
  outcome: scenarioOutcomeSchema,
  sessionStatus: runtimeEnvelopeStatusSchema,
  diagnostics: z.array(diagnosticSchema),
});

export const runFinishedEventSchema = z.strictObject({
  ...eventEnvelopeFields,
  kind: z.literal("run-finished"),
  finalizeStatus: runFinalizeStatusSchema,
  durationMs: z.number().int().nonnegative(),
  /** Present iff the run had web-surface steps. Derived at run end from what
   *  the sessions reported, so it rides the terminal event. */
  browser: runBrowserModeSchema.optional(),
  /** Run-level diagnostics: faults of the run's own recording machinery (e.g.
   *  `attest.runner.journal-write-failed`). Present only when non-empty; the
   *  fold reads absence as `[]`. */
  diagnostics: z.array(diagnosticSchema).optional(),
  /** What the run says about its devices: step comparisons and the gate
   *  (ADR-009 D6, D7). Present only when a judge produced one. */
  devices: runDevicesSchema.optional(),
});

export const runEventSchema = z.discriminatedUnion("kind", [
  runStartedEventSchema,
  scenarioStartedEventSchema,
  sessionReadyEventSchema,
  stepStartedEventSchema,
  operationFinishedEventSchema,
  stepInventoryEventSchema,
  stepFinishedEventSchema,
  evidencePulledEventSchema,
  scenarioFinishedEventSchema,
  runFinishedEventSchema,
]);

export type RunEvent = z.infer<typeof runEventSchema>;
export type RunEventKind = RunEvent["kind"];

export type RunStartedEvent = z.infer<typeof runStartedEventSchema>;
export type ScenarioStartedEvent = z.infer<typeof scenarioStartedEventSchema>;
export type SessionReadyEvent = z.infer<typeof sessionReadyEventSchema>;
export type StepStartedEvent = z.infer<typeof stepStartedEventSchema>;
export type OperationFinishedEvent = z.infer<typeof operationFinishedEventSchema>;
export type StepInventoryEvent = z.infer<typeof stepInventoryEventSchema>;
export type StepFinishedEvent = z.infer<typeof stepFinishedEventSchema>;
export type EvidencePulledEvent = z.infer<typeof evidencePulledEventSchema>;
export type ScenarioFinishedEvent = z.infer<typeof scenarioFinishedEventSchema>;
export type RunFinishedEvent = z.infer<typeof runFinishedEventSchema>;

/** An event body before the emitter stamps `seq` and `ts`. Distributive over
 *  the union so each kind keeps its shape. */
export type RunEventBody = {
  [K in RunEventKind]: Omit<Extract<RunEvent, { kind: K }>, "seq" | "ts">;
}[RunEventKind];

/**
 * Trust-boundary parse for one journaled or streamed event. Applies
 * `parseVersioned`'s forbidden-key and cycle checks without a version gate:
 * events are consumed by the build that wrote them, and the versioned durable
 * artifact is the report. Accepts an event in the compact form a journal line
 * uses (`journal-line.ts`).
 */
export function parseRunEvent(input: unknown): RunEvent {
  const component = "RunEvent";
  const forbidden = findForbiddenKey(input, component);
  if (forbidden) throw new ForbiddenKeyError(component, forbidden);
  const cycle = findJsonCycle(input, component);
  if (cycle) throw new JsonSerializationError(component, cycle);
  return runEventSchema.parse(restoreJournalEvent(input));
}
