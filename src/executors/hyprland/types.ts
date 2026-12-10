/**
 * The `hyprland` executor's wire contract: config, action payloads and results.
 * Types only, so the factory, the host registration and drivers all import it
 * with `import type` and nothing from here reaches the session bundle.
 */
import type { InteractionAction } from "../../executor/types.js";

// `type`, not `interface`: config and payloads must be JSON objects, and an
// interface gets no implicit index signature.
export type HyprlandConfig = {
  pollIntervalMs: number;
  defaultTimeoutMs: number;
  screenshots: "every-action" | "explicit";
  envPassthrough: string[];
  /** The monitor `grim` captures; omitted means the focused one. */
  output?: string;
};

/** At least one of the two. `class` matches exactly; `title` is a regex source. */
export type HyprlandWindowSelector = { class?: string; title?: string };

export type HyprlandPressPayload =
  /** A chord or a single key, `+`-joined: `"Super+Alt+Space"`, `"Escape"`. */
  | { keys: string }
  /**
   * The global bind whose description is exactly this, pressed by its own
   * chord: `{ bind: { description: "App launcher" } }`.
   */
  | { bind: { description: string } };
export type HyprlandTypePayload = { text: string };
export type HyprlandClickPayload =
  | { x: number; y: number }
  | { window: HyprlandWindowSelector; at?: "center" };
export type HyprlandWaitForPayload = (
  | { window: HyprlandWindowSelector & { gone?: true } }
  | { layer: { namespace: string; gone?: true } }
  | { stable: { ms: number } }
) & { timeoutMs?: number };
export type HyprlandStatePayload = Record<string, never>;
export type HyprlandScreenshotPayload = {
  label?: string;
  /** A stable kebab-case name for this screen across runs, e.g. `app-menu`. */
  screen?: string;
};
/** Setup only (a Given): starts a program the way Hyprland's own binds do. */
export type HyprlandExecPayload = { command: string };

// Projections of `hyprctl -j` output: the fields a scenario asserts on, with
// a shape this executor owns rather than whatever a Hyprland release prints.
export type HyprlandWindow = {
  address: string;
  class: string;
  title: string;
  workspace: string;
  at: [number, number];
  size: [number, number];
  floating: boolean;
  pid: number;
};
export type HyprlandLayer = {
  namespace: string;
  monitor: string;
  /** 0 background, 1 bottom, 2 top, 3 overlay. */
  level: number;
  at: [number, number];
  size: [number, number];
  pid: number;
};
export type HyprlandMonitor = {
  name: string;
  width: number;
  height: number;
  x: number;
  y: number;
  scale: number;
  focused: boolean;
};
export type HyprlandWorkspace = { id: number; name: string; monitor: string; windows: number };
export type HyprlandState = {
  clients: HyprlandWindow[];
  activeWindow: HyprlandWindow | null;
  layers: HyprlandLayer[];
  monitors: HyprlandMonitor[];
  workspace: HyprlandWorkspace | null;
};

export type HyprlandWaitMatch =
  | { window: HyprlandWindow }
  | { layer: HyprlandLayer }
  | { gone: true }
  | { stable: { ms: number; frames: number } };

// On a failed or timed-out action the raw result is filled with "nothing
// happened": null where the value was never known, and the state Hyprland
// reported afterwards (empty when it could not be read). Assert on a completed
// outcome only.
export type HyprlandPressRaw = { chord: string | null; state: HyprlandState };
export type HyprlandTypeRaw = { state: HyprlandState };
export type HyprlandClickRaw = { x: number | null; y: number | null; state: HyprlandState };
export type HyprlandWaitForRaw = { matched: HyprlandWaitMatch | null; state: HyprlandState };
export type HyprlandScreenshotRaw = { captured: boolean };
export type HyprlandExecRaw = { state: HyprlandState };

export type HyprlandPressAction = InteractionAction<
  "hyprland",
  "press",
  HyprlandPressPayload,
  HyprlandPressRaw
>;
export type HyprlandTypeAction = InteractionAction<
  "hyprland",
  "type",
  HyprlandTypePayload,
  HyprlandTypeRaw
>;
export type HyprlandClickAction = InteractionAction<
  "hyprland",
  "click",
  HyprlandClickPayload,
  HyprlandClickRaw
>;
export type HyprlandWaitForAction = InteractionAction<
  "hyprland",
  "waitFor",
  HyprlandWaitForPayload,
  HyprlandWaitForRaw
>;
export type HyprlandStateAction = InteractionAction<
  "hyprland",
  "state",
  HyprlandStatePayload,
  HyprlandState
>;
export type HyprlandScreenshotAction = InteractionAction<
  "hyprland",
  "screenshot",
  HyprlandScreenshotPayload,
  HyprlandScreenshotRaw
>;
export type HyprlandExecAction = InteractionAction<
  "hyprland",
  "exec",
  HyprlandExecPayload,
  HyprlandExecRaw
>;

export type HyprlandAction =
  | HyprlandPressAction
  | HyprlandTypeAction
  | HyprlandClickAction
  | HyprlandWaitForAction
  | HyprlandStateAction
  | HyprlandScreenshotAction
  | HyprlandExecAction;
