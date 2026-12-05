/**
 * Built-in `tui` executor: drives interactive terminal programs in a real
 * pseudo-terminal, reads their OSC 7501 status and OSC 7577 resume reports,
 * and draws their screens as evidence.
 *
 * Register `tuiExecutor` on the host; the session daemon is the runtime and
 * supplies `createTuiExecutor` itself.
 */
import { defineExecutor } from "../../executor/define-executor.js";
import {
  type TuiPressAction,
  type TuiPressPayload,
  type TuiResizeAction,
  type TuiResizePayload,
  type TuiScreenAction,
  type TuiScreenPayload,
  type TuiStartAction,
  type TuiStartPayload,
  type TuiStopAction,
  type TuiStopPayload,
  type TuiTypeAction,
  type TuiTypePayload,
  type TuiWaitForAction,
  type TuiWaitForPayload,
  payloadSchemas,
  tuiConfigSchema,
} from "./schema.js";

export { createTuiExecutor } from "./executor.js";
export type { TuiKey } from "./keys.js";
export {
  type TuiAction,
  type TuiConfig,
  type TuiExit,
  type TuiMatch,
  type TuiObservation,
  type TuiPressAction,
  type TuiPressPayload,
  type TuiResizeAction,
  type TuiResizePayload,
  type TuiScreenAction,
  type TuiScreenPayload,
  type TuiScreenRaw,
  type TuiStartAction,
  type TuiStartPayload,
  type TuiStatusWait,
  type TuiStopAction,
  type TuiStopPayload,
  type TuiTypeAction,
  type TuiTypePayload,
  type TuiWait,
  type TuiWaitForAction,
  type TuiWaitForPayload,
  type TuiWaitRaw,
  tuiConfigSchema,
} from "./schema.js";

/**
 * The `tui` executor type. Register it once, then dispatch its actions from a
 * driver (as typed literals; a driver cannot import this module):
 *
 * ```ts
 * app.registerExecutor(tuiExecutor, { defaultColumns: 120 });
 * ```
 *
 * These constructors validate their input and throw on anything the executor
 * would refuse, before anything is dispatched.
 */
export const tuiExecutor = defineExecutor({
  id: "tui",
  defaults: tuiConfigSchema.parse({}),
  configSchema: tuiConfigSchema,
  // Screens are captured when a driver asks (`screen`), never automatically:
  // a terminal mid-redraw is not a picture anyone wants after every keystroke.
  evidence: { after: [] },
  // `screen` draws with the session browser, so a TUI-only project still gets
  // one: render-only, it never navigates (sageox/attest#17).
  browser: "render",
  // The session daemon resolves the factory by this export name.
  runtime: { module: "@sageox/attest", exportName: "createTuiExecutor" },
  actions: {
    start: (input: TuiStartPayload): TuiStartAction => ({
      executor: "tui",
      kind: "start",
      payload: payloadSchemas.start.parse(input),
    }),
    type: (input: TuiTypePayload): TuiTypeAction => ({
      executor: "tui",
      kind: "type",
      payload: payloadSchemas.type.parse(input),
    }),
    press: (input: TuiPressPayload): TuiPressAction => ({
      executor: "tui",
      kind: "press",
      payload: payloadSchemas.press.parse(input),
    }),
    waitFor: (input: TuiWaitForPayload): TuiWaitForAction => ({
      executor: "tui",
      kind: "waitFor",
      payload: payloadSchemas.waitFor.parse(input),
    }),
    screen: (input: TuiScreenPayload): TuiScreenAction => ({
      executor: "tui",
      kind: "screen",
      payload: payloadSchemas.screen.parse(input),
    }),
    resize: (input: TuiResizePayload): TuiResizeAction => ({
      executor: "tui",
      kind: "resize",
      payload: payloadSchemas.resize.parse(input),
    }),
    stop: (input: TuiStopPayload): TuiStopAction => ({
      executor: "tui",
      kind: "stop",
      payload: payloadSchemas.stop.parse(input),
    }),
  },
});
