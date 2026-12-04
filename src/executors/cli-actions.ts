import { z } from "zod";
import type { InteractionAction } from "../executor/types.js";
import type {
  ProcessObservation,
  ProcessStartRaw,
  ProcessWaitRaw,
  ProcessWriteRaw,
} from "../runtime/process-types.js";
export type {
  ProcessMatch,
  ProcessOutput,
  ProcessRange,
  ProcessResult,
  ProcessStream,
  ProgramEventRecord,
  ProgramObservation,
} from "../runtime/process-types.js";
export type {
  ProgramBlockedKind,
  ProgramEvent,
  ProgramResumeEvent,
  ProgramState,
  ProgramStatusEvent,
} from "../runtime/program-status.js";

const timeout = z.number().int().positive();
const pattern = z.strictObject({
  source: z.string().min(1),
  flags: z
    .string()
    .regex(/^[imsu]*$/)
    .optional(),
});
const waitFields = {
  pattern,
  stream: z.enum(["stdout", "stderr"]).optional(),
  mode: z.enum(["line", "text"]).optional(),
  after: z.string().optional(),
};
export const cliStartPayloadSchema = z.strictObject({
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  stdin: z.string().optional(),
  keepStdinOpen: z.boolean().optional(),
  tag: z.string().optional(),
  timeoutMs: timeout.optional(),
  maxLifetimeMs: timeout.optional(),
  until: z.strictObject(waitFields).optional(),
});
const programState = z.enum(["idle", "working", "done", "blocked", "error"]);
// OSC 7501's vocabulary (Superlogical Program Status rev 0.4); `clear` is not
// a state anything can wait for.
const statusWait = z.strictObject({
  state: z.union([programState, z.array(programState).min(1)]),
  kind: z.enum(["permission", "question", "auth"]).optional(),
  id: z.string().max(128).optional(),
  after: z.number().int().nonnegative().optional(),
});
export const cliWaitForPayloadSchema = z.union([
  z.strictObject({
    handle: z.string().min(1),
    ...waitFields,
    timeoutMs: timeout.optional(),
  }),
  z.strictObject({
    handle: z.string().min(1),
    status: statusWait,
    timeoutMs: timeout.optional(),
  }),
]);
export const cliWritePayloadSchema = z.strictObject({
  handle: z.string().min(1),
  text: z.string(),
  end: z.boolean().optional(),
  timeoutMs: timeout.optional(),
});
export const cliWaitForExitPayloadSchema = z.strictObject({
  handle: z.string().min(1),
  timeoutMs: timeout.optional(),
});
export const cliStopPayloadSchema = z.strictObject({ handle: z.string().min(1) });
export type CliStartInput = z.infer<typeof cliStartPayloadSchema>;
export type CliWaitForInput = z.infer<typeof cliWaitForPayloadSchema>;
export type CliWriteInput = z.infer<typeof cliWritePayloadSchema>;
export type CliWaitForExitInput = z.infer<typeof cliWaitForExitPayloadSchema>;
export type CliStopInput = z.infer<typeof cliStopPayloadSchema>;
export type CliStartRaw = ProcessStartRaw;
export type CliWaitForRaw = ProcessWaitRaw;
export type CliWriteRaw = ProcessWriteRaw;
export type CliWaitForExitRaw = ProcessObservation;
export type CliStopRaw = ProcessObservation;
export type CliStartAction = InteractionAction<"cli", "start", CliStartInput, CliStartRaw>;
export type CliWaitForAction = InteractionAction<"cli", "waitFor", CliWaitForInput, CliWaitForRaw>;
export type CliWriteAction = InteractionAction<"cli", "write", CliWriteInput, CliWriteRaw>;
export type CliWaitForExitAction = InteractionAction<
  "cli",
  "waitForExit",
  CliWaitForExitInput,
  CliWaitForExitRaw
>;
export type CliStopAction = InteractionAction<"cli", "stop", CliStopInput, CliStopRaw>;
export type CliLiveAction =
  | CliStartAction
  | CliWaitForAction
  | CliWriteAction
  | CliWaitForExitAction
  | CliStopAction;
export const cliLiveSchemas = {
  start: cliStartPayloadSchema,
  waitFor: cliWaitForPayloadSchema,
  write: cliWritePayloadSchema,
  waitForExit: cliWaitForExitPayloadSchema,
  stop: cliStopPayloadSchema,
};
function jsonPayload<T>(value: T): T {
  // Zod permits explicit undefined on optional fields; JSON payloads omit it.
  return JSON.parse(JSON.stringify(value)) as T;
}
// Schemas normalize to JSON and reject malformed host calls before dispatch.
export const cliLiveActions = {
  start: (input: CliStartInput): CliStartAction => ({
    executor: "cli",
    kind: "start",
    payload: jsonPayload(cliStartPayloadSchema.parse(input)),
  }),
  waitFor: (input: CliWaitForInput): CliWaitForAction => ({
    executor: "cli",
    kind: "waitFor",
    payload: jsonPayload(cliWaitForPayloadSchema.parse(input)),
  }),
  write: (input: CliWriteInput): CliWriteAction => ({
    executor: "cli",
    kind: "write",
    payload: jsonPayload(cliWritePayloadSchema.parse(input)),
  }),
  waitForExit: (input: CliWaitForExitInput): CliWaitForExitAction => ({
    executor: "cli",
    kind: "waitForExit",
    payload: jsonPayload(cliWaitForExitPayloadSchema.parse(input)),
  }),
  stop: (input: CliStopInput): CliStopAction => ({
    executor: "cli",
    kind: "stop",
    payload: jsonPayload(cliStopPayloadSchema.parse(input)),
  }),
};
