/**
 * The executor's wire contract: config, action payloads and results. Payloads
 * are validated here at runtime because a driver writes them as literals
 * that never pass through the host-side constructors.
 */
import { z } from "zod";
import type { InteractionAction } from "../../executor/types.js";
import type { ProgramObservation } from "../../runtime/process-types.js";
import type {
  ProgramBlockedKind,
  ProgramState,
  ProgramStatusEvent,
} from "../../runtime/program-status.js";
import { CTRL_KEY, NAMED_KEYS, type TuiKey } from "./keys.js";

// The screen contract's own bounds (Attest's `tui` capture): a terminal of
// any size this executor accepts can always be drawn.
export const MAX_COLUMNS = 400;
export const MAX_ROWS = 200;
// Typed text is keystrokes, not a file transfer; a bound keeps one action
// from queueing unbounded bytes behind a program that is not reading.
const MAX_TYPED_BYTES = 64 * 1024;
const MAX_KEYS = 256;

const columns = z.number().int().min(1).max(MAX_COLUMNS);
const rows = z.number().int().min(1).max(MAX_ROWS);

export const tuiConfigSchema = z.strictObject({
  defaultColumns: columns.default(100),
  defaultRows: rows.default(30),
  // 30 s: long enough for a TUI's first paint on a loaded machine, short
  // enough that a wait for text that never comes fails while the step can
  // still say what the screen showed.
  defaultTimeoutMs: z.number().int().positive().default(30_000),
  // Each session is a live process plus one screen; four covers a program and
  // a helper or two without letting a leaky scenario fork without bound.
  maxSessions: z.number().int().positive().default(4),
  backend: z.enum(["auto", "node-pty", "script"]).default("auto"),
});

export type TuiConfig = z.infer<typeof tuiConfigSchema>;

const handle = z.string().min(1);

const pattern = z.strictObject({
  source: z.string().min(1),
  // The same flags `cli` waits accept; `g` and `y` would make a RegExp stateful.
  flags: z
    .string()
    .regex(/^[imsu]*$/, "only the i, m, s and u flags are supported")
    .optional(),
});

// Attest's own vocabulary, so `matchesStatusWait` means the same thing here as
// in `cli.waitFor`; `satisfies` fails the build if either drifts from it.
const PROGRAM_STATES = [
  "idle",
  "working",
  "done",
  "blocked",
  "error",
] as const satisfies readonly ProgramState[];
const BLOCKED_KINDS = [
  "permission",
  "question",
  "auth",
] as const satisfies readonly ProgramBlockedKind[];
const programState = z.enum(PROGRAM_STATES);

const statusWait = z.strictObject({
  state: z.union([programState, z.array(programState).min(1)]),
  kind: z.enum(BLOCKED_KINDS).optional(),
  id: z.string().optional(),
  after: z.number().int().nonnegative().optional(),
});

const textWaitShape = { text: z.strictObject({ pattern }) };
const statusWaitShape = { status: statusWait };
const stableWaitShape = { stable: z.strictObject({ ms: z.number().int().positive() }) };

/** Exactly one of: screen text matching a pattern, an OSC 7501 status, or a screen unchanged for `ms`. */
export const waitSchema = z.union([
  z.strictObject(textWaitShape),
  z.strictObject(statusWaitShape),
  z.strictObject(stableWaitShape),
]);

const key = z.custom<TuiKey>(
  (value) =>
    typeof value === "string" &&
    ((NAMED_KEYS as readonly string[]).includes(value) || CTRL_KEY.test(value)),
  { message: `a key is one of ${NAMED_KEYS.join(", ")}, or Ctrl+<a-z>` },
);

export const startPayloadSchema = z.strictObject({
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  cwd: z.string().min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
  columns: columns.optional(),
  rows: rows.optional(),
  /** Names the screen in the report; defaults to the command line. */
  tag: z.string().min(1).optional(),
  until: waitSchema.optional(),
});

export const typePayloadSchema = z.strictObject({
  handle,
  text: z
    .string()
    .min(1)
    .refine((text) => Buffer.byteLength(text) <= MAX_TYPED_BYTES, {
      message: `must be at most ${MAX_TYPED_BYTES} bytes`,
    }),
});

export const pressPayloadSchema = z.strictObject({
  handle,
  keys: z.array(key).min(1).max(MAX_KEYS),
});

const waitForBase = { handle, timeoutMs: z.number().int().positive().optional() };

export const waitForPayloadSchema = z.union([
  z.strictObject({ ...waitForBase, ...textWaitShape }),
  z.strictObject({ ...waitForBase, ...statusWaitShape }),
  z.strictObject({ ...waitForBase, ...stableWaitShape }),
]);

export const screenPayloadSchema = z.strictObject({
  handle,
  /** The report row's label; defaults to the start `tag`, then the command line. */
  label: z.string().min(1).optional(),
});

export const resizePayloadSchema = z.strictObject({ handle, columns, rows });

export const stopPayloadSchema = z.strictObject({
  handle,
  signal: z.enum(["SIGTERM", "SIGINT", "SIGKILL"]).optional(),
});

export type TuiWait = z.infer<typeof waitSchema>;
export type TuiStartPayload = z.infer<typeof startPayloadSchema>;
export type TuiTypePayload = z.infer<typeof typePayloadSchema>;
export type TuiPressPayload = z.infer<typeof pressPayloadSchema>;
export type TuiWaitForPayload = z.infer<typeof waitForPayloadSchema>;
export type TuiScreenPayload = z.infer<typeof screenPayloadSchema>;
export type TuiResizePayload = z.infer<typeof resizePayloadSchema>;
export type TuiStopPayload = z.infer<typeof stopPayloadSchema>;
export type TuiStatusWait = z.infer<typeof statusWait>;

/** How the program ended; null fields are facts the platform did not report. */
export type TuiExit = { code: number | null; signal: string | null };

/** One look at a session: its screen, what the program said about itself, and whether it ended. */
export type TuiObservation = {
  /** Null only when no session exists (a start that never spawned, an unknown handle). */
  handle: string | null;
  columns: number;
  rows: number;
  /**
   * The visible screen, one entry per row, right-trimmed. A session secret
   * or OSC 7577 token the rows split is bulleted, one `•` per character; one
   * a row holds whole is left for envelope masking.
   */
  lines: string[];
  /** `lines.join("\n")`. */
  text: string;
  /** Zero-based, relative to the top visible row. */
  cursor: { row: number; col: number };
  /** The window title the program set with OSC 0 or 2; null until it sets one. */
  title: string | null;
  exit: TuiExit | null;
  /** OSC 7501 status and OSC 7577 resume reports, unmasked (like `cli` raw). */
  program: ProgramObservation;
};

/** The pattern's match on the screen text: the whole match and its capture groups. */
export type TuiMatch = { text: string; groups: (string | null)[] };

export type TuiWaitRaw = TuiObservation & {
  match: TuiMatch | null;
  statusMatch: ProgramStatusEvent | null;
};
export type TuiScreenRaw = TuiObservation & { captured: boolean };

export type TuiStartAction = InteractionAction<"tui", "start", TuiStartPayload, TuiWaitRaw>;
export type TuiTypeAction = InteractionAction<"tui", "type", TuiTypePayload, TuiObservation>;
export type TuiPressAction = InteractionAction<"tui", "press", TuiPressPayload, TuiObservation>;
export type TuiWaitForAction = InteractionAction<"tui", "waitFor", TuiWaitForPayload, TuiWaitRaw>;
export type TuiScreenAction = InteractionAction<"tui", "screen", TuiScreenPayload, TuiScreenRaw>;
export type TuiResizeAction = InteractionAction<"tui", "resize", TuiResizePayload, TuiObservation>;
export type TuiStopAction = InteractionAction<"tui", "stop", TuiStopPayload, TuiObservation>;

export type TuiAction =
  | TuiStartAction
  | TuiTypeAction
  | TuiPressAction
  | TuiWaitForAction
  | TuiScreenAction
  | TuiResizeAction
  | TuiStopAction;

export const payloadSchemas = {
  start: startPayloadSchema,
  type: typePayloadSchema,
  press: pressPayloadSchema,
  waitFor: waitForPayloadSchema,
  screen: screenPayloadSchema,
  resize: resizePayloadSchema,
  stop: stopPayloadSchema,
} as const satisfies Record<TuiAction["kind"], z.ZodType>;
