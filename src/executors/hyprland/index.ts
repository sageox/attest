/**
 * Built-in `hyprland` executor (experimental): drives a Hyprland desktop from
 * inside its own session with real key chords, typed text, clicks and
 * screenshots, and reads the compositor's state.
 *
 * Published at `@sageox/attest/executors/hyprland`, not from the package root:
 * a first-party platform executor ships behind its own entry point while it is
 * experimental (ADR-008, revision of 2026-12-09). Register `hyprlandExecutor`
 * on the host; the session daemon is the runtime and supplies
 * `createHyprlandExecutor` itself.
 */
import { z } from "zod";
import { defineExecutor } from "../../executor/define-executor.js";
import { checkPayload } from "./factory.js";
import type {
  HyprlandAction,
  HyprlandClickAction,
  HyprlandClickPayload,
  HyprlandConfig,
  HyprlandExecAction,
  HyprlandExecPayload,
  HyprlandPressAction,
  HyprlandPressPayload,
  HyprlandScreenshotAction,
  HyprlandScreenshotPayload,
  HyprlandStateAction,
  HyprlandTypeAction,
  HyprlandTypePayload,
  HyprlandWaitForAction,
  HyprlandWaitForPayload,
} from "./types.js";

export { TOOL_WRAPPER_ENV, createHyprlandExecutor } from "./factory.js";
export type * from "./types.js";

export const hyprlandConfigSchema = z.strictObject({
  // 100 ms: a menu layer or a window shows up within a frame or two of the poll that
  // follows it, while each poll forks one hyprctl against the compositor being
  // measured; much faster would load it, much slower would pad every step.
  pollIntervalMs: z.number().int().min(10).max(5_000).default(100),
  // 15 s: a cold app launch on a software-rendered VM takes several seconds;
  // this leaves headroom and still fails well inside the invocation budget,
  // while the step can say what was on screen. A wait may set its own.
  defaultTimeoutMs: z.number().int().positive().max(600_000).default(15_000),
  screenshots: z.enum(["every-action", "explicit"]).default("every-action"),
  // The variables hyprctl, ydotool, wtype and grim find the compositor by
  // (required), plus the session bus (passed when set; see OPTIONAL_ENV in
  // factory.ts). A desktop whose own commands need more adds them here.
  envPassthrough: z
    .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be an environment variable name"))
    .default([
      "WAYLAND_DISPLAY",
      "XDG_RUNTIME_DIR",
      "HYPRLAND_INSTANCE_SIGNATURE",
      "YDOTOOL_SOCKET",
      "DBUS_SESSION_BUS_ADDRESS",
    ]),
  output: z.string().min(1).optional(),
});

// Annotated so the schema and the factory's HyprlandConfig cannot drift apart.
const defaults: HyprlandConfig = hyprlandConfigSchema.parse({});

/** Builds an action, throwing on anything the executor would refuse. */
function action<A extends HyprlandAction>(kind: A["kind"], payload: A["payload"]): A {
  const problem = checkPayload(kind, payload);
  if (problem !== null) throw new Error(`hyprland ${kind}: ${problem}`);
  return { executor: "hyprland", kind, payload } as A;
}

/**
 * The `hyprland` executor type. Register it once in `attest.server.ts`;
 * drivers dispatch its actions as typed literals (they cannot import this
 * module at runtime), with `import type` from the same entry point.
 */
export const hyprlandExecutor = defineExecutor({
  id: "hyprland",
  defaults,
  configSchema: hyprlandConfigSchema,
  // Declares what the factory writes itself; `screenshots: "explicit"` drops
  // the after-action ones.
  evidence: { after: ["screenshot"], onFailure: ["screenshot", "clients"] },
  // The session daemon resolves the factory by this export name. The module is
  // the package root, as for every built-in, although the root does not export
  // the factory: the name says who supplies it, and nothing imports it.
  runtime: { module: "@sageox/attest", exportName: "createHyprlandExecutor" },
  actions: {
    press: (payload: HyprlandPressPayload) => action<HyprlandPressAction>("press", payload),
    type: (payload: HyprlandTypePayload) => action<HyprlandTypeAction>("type", payload),
    click: (payload: HyprlandClickPayload) => action<HyprlandClickAction>("click", payload),
    waitFor: (payload: HyprlandWaitForPayload) => action<HyprlandWaitForAction>("waitFor", payload),
    state: () => action<HyprlandStateAction>("state", {}),
    screenshot: (payload: HyprlandScreenshotPayload = {}) =>
      action<HyprlandScreenshotAction>("screenshot", payload),
    exec: (payload: HyprlandExecPayload) => action<HyprlandExecAction>("exec", payload),
  },
});
