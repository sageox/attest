/**
 * Session factory for the `hyprland` executor: drives a Hyprland desktop from
 * inside its own session, through the tools that stand in for a person's
 * keyboard, mouse and eyes: ydotool, wtype, grim and hyprctl.
 *
 * The session daemon binds this factory from its built-in table, and that
 * table is reachable from the package root. So every runtime import here is a
 * `node:` builtin and everything else is `import type`: a root import must not
 * start pulling in a dependency only a Hyprland session uses.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Diagnostic, EvidenceRef } from "../../contracts/diagnostic.js";
import type { InteractionExecutorFactory } from "../../executor/define-executor.js";
import type { ExecutorEvidenceFormat, ExecutorEvidenceWriter } from "../../executor/evidence.js";
import type { SessionResources } from "../../executor/resources.js";
import type {
  ExecutorContext,
  ExecutorOutcome,
  InteractionExecutor,
  RawOf,
} from "../../executor/types.js";
import type {
  HyprlandAction,
  HyprlandClickPayload,
  HyprlandConfig,
  HyprlandExecPayload,
  HyprlandLayer,
  HyprlandMonitor,
  HyprlandPressPayload,
  HyprlandScreenshotPayload,
  HyprlandState,
  HyprlandTypePayload,
  HyprlandWaitForPayload,
  HyprlandWaitMatch,
  HyprlandWindow,
  HyprlandWindowSelector,
  HyprlandWorkspace,
} from "./types.js";

// --- Evidence adapter --------------------------------------------------------
// The only code that reads `resources.evidence`: core's masked writer under
// this executor's own `x/hyprland/` channel (ADR-008 D2).

export type EvidenceFormat = Extract<ExecutorEvidenceFormat, "png" | "json">;
export type EvidenceWriter = ExecutorEvidenceWriter;

// Still checked although the daemon always supplies a writer: resources a
// project's own backend or a test builds by hand may have none, and should get
// the `evidence-unavailable` warning rather than a TypeError mid-step.
function evidenceWriter(resources: SessionResources): EvidenceWriter | null {
  const writer = (resources as Partial<Pick<SessionResources, "evidence">>).evidence;
  return typeof writer?.write === "function" ? writer : null;
}

// --- Command runner ----------------------------------------------------------

export type CommandResult = { code: number | null; stdout: Buffer; stderr: string };
/** Every child process goes through one of these, so tests can swap in a fake desktop. */
export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: { signal: AbortSignal; env: Record<string, string> },
) => Promise<CommandResult>;

// stderr only feeds diagnostics; the cap keeps a looping tool from growing it.
const MAX_STDERR_CHARS = 4096;

/**
 * Runs a tool to completion. An abort SIGKILLs it and rejects only once the
 * child has exited, so nothing outlives the action that started it. A missing
 * binary resolves as exit 127, the way a shell reports it.
 */
export const spawnCommand: CommandRunner = (command, args, { signal, env }) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const child = spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      signal,
      killSignal: "SIGKILL",
    });
    const stdout: Buffer[] = [];
    let stderr = "";
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      finish();
    };
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.toString("utf8");
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      // An abort lands here before the child is reaped; `close` settles it.
      if (signal.aborted) return;
      if (error.code === "ENOENT")
        settle(() =>
          resolve({ code: 127, stdout: Buffer.alloc(0), stderr: `${command}: command not found` }),
        );
      else settle(() => reject(error));
    });
    child.on("close", (code) =>
      settle(() =>
        signal.aborted
          ? reject(signal.reason)
          : resolve({
              code,
              stdout: Buffer.concat(stdout),
              stderr: stderr.slice(0, MAX_STDERR_CHARS),
            }),
      ),
    );
  });

// --- Keys ----------------------------------------------------------------------
// Linux input event codes, from linux/input-event-codes.h. Keys and chords go
// through ydotool, which writes these to a uinput device: to Hyprland that is a
// physical keyboard, so compositor binds fire exactly as for a person. wtype's
// virtual-keyboard protocol would be simpler, but it uploads its own keymap and
// is a client-side keyboard Hyprland may treat differently; it is used for text
// only, where layout-independent Unicode matters and binds do not.

type Key = { code: number; name: string };
const KEYS = new Map<string, Key>();
const defineKey = (name: string, code: number, ...aliases: string[]) => {
  for (const alias of [name, ...aliases]) KEYS.set(alias.toLowerCase(), { code, name });
};
for (const [row, first] of [
  ["1234567890", 2],
  ["QWERTYUIOP", 16],
  ["ASDFGHJKL", 30],
  ["ZXCVBNM", 44],
] as const) {
  for (let i = 0; i < row.length; i++) defineKey(row.charAt(i), first + i);
}
for (let n = 1; n <= 10; n++) defineKey(`F${n}`, 58 + n);
// Aliases are the X keysym names Hyprland prints in `hyprctl binds`, so a
// bind's own key resolves here (`RETURN`, `SPACE`, `comma`, `Prior`).
for (const [name, code, ...aliases] of [
  ["Escape", 1, "Esc"],
  ["Minus", 12],
  ["Equal", 13],
  ["BackSpace", 14],
  ["Tab", 15],
  ["BracketLeft", 26],
  ["BracketRight", 27],
  ["Enter", 28, "Return"],
  ["Ctrl", 29, "Control", "Control_L"],
  ["Semicolon", 39],
  ["Apostrophe", 40],
  ["Grave", 41],
  ["Shift", 42, "Shift_L"],
  ["Backslash", 43],
  ["Comma", 51],
  ["Period", 52],
  ["Slash", 53],
  ["Alt", 56, "Alt_L"],
  ["Space", 57],
  ["F11", 87],
  ["F12", 88],
  // The PrtSc key sends KEY_SYSRQ; XKB maps it to the Print keysym.
  ["Print", 99, "SysRq"],
  ["AltGr", 100, "ISO_Level3_Shift"],
  ["Home", 102],
  ["Up", 103],
  ["PageUp", 104, "Prior", "Page_Up"],
  ["Left", 105],
  ["Right", 106],
  ["End", 107],
  ["Down", 108],
  ["PageDown", 109, "Next", "Page_Down"],
  ["Insert", 110],
  ["Delete", 111, "Del"],
  ["XF86AudioMute", 113],
  ["XF86AudioLowerVolume", 114],
  ["XF86AudioRaiseVolume", 115],
  ["Super", 125, "Meta", "Win", "Mod", "Super_L"],
  ["XF86AudioNext", 163],
  ["XF86AudioPlay", 164],
  ["XF86AudioPrev", 165],
  ["XF86MonBrightnessDown", 224],
  ["XF86MonBrightnessUp", 225],
] as [string, number, ...string[]][]) {
  defineKey(name, code, ...aliases);
}

function lookupKey(name: string): Key | undefined {
  // Hyprland's `code:N` is an XKB keycode: the evdev code plus 8.
  const xkb = /^code:(\d+)$/i.exec(name);
  if (xkb) {
    const code = Number(xkb[1]) - 8;
    return code > 0 ? { code, name: `code:${xkb[1]}` } : undefined;
  }
  return KEYS.get(name.toLowerCase());
}

type Chord = { codes: number[]; chord: string };

function parseChord(keys: string): Chord | string {
  const parts = keys.split("+").map((part) => part.trim());
  if (parts.some((part) => part === ""))
    return `${JSON.stringify(keys)} has an empty key; join keys with "+", as in "Super+Alt+Space"`;
  const found: Key[] = [];
  for (const part of parts) {
    const key = lookupKey(part);
    if (key === undefined)
      return `${JSON.stringify(part)} is not a key this executor knows (in ${JSON.stringify(keys)}); use names such as Super, Alt, Ctrl, Shift, Space, Enter, Escape, Tab, A-Z, 0-9, F1-F12, or code:<xkb keycode>`;
    if (found.some((other) => other.code === key.code))
      return `${key.name} appears twice in ${JSON.stringify(keys)}`;
    found.push(key);
  }
  return { codes: found.map((key) => key.code), chord: found.map((key) => key.name).join("+") };
}

// --- Lua ------------------------------------------------------------------------

/**
 * `text` as a Lua string literal that evaluates back to exactly `text`.
 * Every byte that is a quote, a backslash or a control character becomes a
 * three-digit decimal escape (`\034`); padded to three digits so a following
 * digit cannot extend it. Long brackets (`[[…]]`) were rejected: Lua drops a
 * leading newline in them and rewrites `\r` and `\r\n` to `\n`, and raw newlines
 * would travel inside hyprctl's one-line socket request.
 */
export function luaString(text: string): string {
  // Lua strings are bytes, so other UTF-8 passes through untouched.
  const escaped = [...text]
    .map((char) => {
      const code = char.charCodeAt(0);
      const special = code < 0x20 || code === 0x7f || char === '"' || char === "\\";
      return special ? `\\${String(code).padStart(3, "0")}` : char;
    })
    .join("");
  return `"${escaped}"`;
}

/**
 * The exact inverse of `luaString`'s escapes, for a command shown in a
 * diagnostic. Evidence is masked by a secret's own spelling, and no mask knows
 * Lua's decimal escapes: a secret holding a quote or backslash would be
 * published in a message that echoed the escaped command.
 */
function shown(command: string, args: readonly string[]): string {
  const line = `${command} ${args.join(" ")}`;
  return command === "hyprctl" && args[0] === "dispatch"
    ? line.replace(/\\(\d{3})/g, (_, code: string) => String.fromCharCode(Number(code)))
    : line;
}

/** Press in the order written, release in reverse, as fingers do. */
function keyEvents(codes: readonly number[]): string[] {
  return [...codes.map((code) => `${code}:1`), ...[...codes].reverse().map((code) => `${code}:0`)];
}

// --- Binds ---------------------------------------------------------------------
// A step can name a bind by its description instead of by its chord: Omarchy
// moves chords between releases (3 to 4 swapped Super+Space and
// Super+Alt+Space). The executor still presses the chord for real, so the step
// proves the bind fires, which running its action directly would not.
// The description is the only stable handle: Hyprland 0.57 binds Lua
// functions, so `hyprctl binds` reports an opaque dispatcher
// (`HL.Dispatcher(global)`, `function: 0x…`) instead of the command run.

type Bind = {
  modmask: number;
  submap: string;
  key: string;
  keycode: number;
  mouse: boolean;
  description: string;
};

// Hyprland's modmask bits, in the order a chord is written and pressed. Caps
// Lock, Mod2 (Num Lock) and Mod3 are locks or unused, not keys to hold.
const MODIFIER_BITS: [bit: number, name: string, code: number | null][] = [
  [64, "Super", 125],
  [4, "Ctrl", 29],
  [8, "Alt", 56],
  [1, "Shift", 42],
  [128, "AltGr", 100],
  [2, "Caps", null],
  [16, "Mod2", null],
  [32, "Mod3", null],
];

function chordForBind(bind: Bind): Chord | string {
  if (bind.mouse) return "it is a mouse bind";
  const codes: number[] = [];
  const names: string[] = [];
  for (const [bit, name, code] of MODIFIER_BITS) {
    if ((bind.modmask & bit) === 0) continue;
    if (code === null) return `its modifiers include ${name}, which is not a key to hold`;
    codes.push(code);
    names.push(name);
  }
  const key =
    bind.key !== ""
      ? lookupKey(bind.key)
      : bind.keycode > 0
        ? lookupKey(`code:${bind.keycode}`)
        : undefined;
  if (key === undefined)
    return `its key ${JSON.stringify(bind.key || bind.keycode)} is not in this executor's key table`;
  return { codes: [...codes, key.code], chord: [...names, key.name].join("+") };
}

/** The descriptions to suggest for `wanted`: up to five near ones, else the first twenty. */
function suggestDescriptions(descriptions: readonly string[], wanted: string): string {
  const words = (text: string) =>
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  const want = wanted.toLowerCase();
  const wantWords = new Set(words(wanted));
  const score = (description: string) => {
    const lower = description.toLowerCase();
    if (lower === want) return 1000;
    if (lower.includes(want) || want.includes(lower)) return 100;
    return words(description).filter((word) => wantWords.has(word)).length;
  };
  const near = descriptions
    .map((description) => ({ description, score: score(description) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.description);
  const [label, shown] =
    near.length > 0 ? ["Nearest", near.slice(0, 5)] : ["Available", descriptions.slice(0, 20)];
  if (shown.length === 0) return "None of them has a description";
  const more = descriptions.length > shown.length ? ` (of ${descriptions.length})` : "";
  return `${label}${more}: ${shown.map((d) => JSON.stringify(d)).join(", ")}`;
}

function findBind(binds: readonly Bind[], description: string): Bind {
  // A bind inside a submap fires only once that submap is entered.
  const global = binds.filter((bind) => bind.submap === "" && !bind.mouse);
  const named = global.filter((bind) => bind.description === description);
  // Several binds may share a description (Omarchy gives its menu more than one
  // chord); hyprctl lists them in config order. The first with a named key is
  // the chord a person reads in the keybindings list; a keycode-only bind
  // (empty key) is pressed only when it is all there is.
  const chosen = named.find((bind) => bind.key !== "") ?? named[0];
  if (chosen !== undefined) return chosen;
  const descriptions = [...new Set(global.map((bind) => bind.description).filter(Boolean))];
  throw new Refusal(
    "hyprland.bind-not-found",
    `no keybinding is described ${JSON.stringify(description)} (an exact, case-sensitive match) among the ${global.length} global binds Hyprland reports. ${suggestDescriptions(descriptions, description)}`,
  );
}

// --- hyprctl projections ---------------------------------------------------------
// Defensive by design: field sets drift between Hyprland releases, so a missing
// field becomes a neutral value instead of a crash mid-scenario.

type JsonRecord = Record<string, unknown>;
const record = (value: unknown): JsonRecord | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const num = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;
const pair = (value: unknown): [number, number] =>
  Array.isArray(value) ? [num(value[0]), num(value[1])] : [0, 0];

function asWindow(value: unknown): HyprlandWindow | null {
  const client = record(value);
  // `hyprctl -j activewindow` prints `{}` when nothing has focus.
  if (client === null || typeof client.address !== "string") return null;
  return {
    address: client.address,
    class: str(client.class),
    title: str(client.title),
    workspace: str(record(client.workspace)?.name),
    at: pair(client.at),
    size: pair(client.size),
    floating: client.floating === true,
    pid: num(client.pid),
  };
}

function asWindows(value: unknown): HyprlandWindow[] {
  if (!Array.isArray(value)) return [];
  // An unmapped client is one Hyprland tracks but does not show.
  return value
    .filter((client) => record(client)?.mapped !== false)
    .map(asWindow)
    .filter((window): window is HyprlandWindow => window !== null);
}

function asLayers(value: unknown): HyprlandLayer[] {
  const layers: HyprlandLayer[] = [];
  for (const [monitor, entry] of Object.entries(record(value) ?? {})) {
    for (const [level, list] of Object.entries(record(record(entry)?.levels) ?? {})) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const layer = record(item);
        if (layer === null) continue;
        layers.push({
          namespace: str(layer.namespace),
          monitor,
          level: Number(level),
          at: [num(layer.x), num(layer.y)],
          size: [num(layer.w), num(layer.h)],
          pid: num(layer.pid),
        });
      }
    }
  }
  return layers;
}

function asMonitors(value: unknown): HyprlandMonitor[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const monitor = record(item);
    if (monitor === null || typeof monitor.name !== "string") return [];
    return [
      {
        name: monitor.name,
        width: num(monitor.width),
        height: num(monitor.height),
        x: num(monitor.x),
        y: num(monitor.y),
        scale: num(monitor.scale) || 1,
        focused: monitor.focused === true,
      },
    ];
  });
}

function asWorkspace(value: unknown): HyprlandWorkspace | null {
  const workspace = record(value);
  if (workspace === null || typeof workspace.id !== "number") return null;
  return {
    id: workspace.id,
    name: str(workspace.name),
    monitor: str(workspace.monitor),
    windows: num(workspace.windows),
  };
}

function asBinds(value: unknown): Bind[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const bind = record(item);
    if (bind === null) return [];
    return [
      {
        modmask: num(bind.modmask),
        submap: str(bind.submap),
        key: str(bind.key),
        keycode: num(bind.keycode),
        mouse: bind.mouse === true,
        description: str(bind.description),
      },
    ];
  });
}

// Failure evidence is best effort and comes after the step has already failed:
// a healthy hyprctl answers in milliseconds and grim in well under a second,
// while a hung one must not add another full defaultTimeoutMs per tool.
const FAILURE_CAPTURE_CAP_MS = 2_000;

const EMPTY_STATE: HyprlandState = {
  clients: [],
  activeWindow: null,
  layers: [],
  monitors: [],
  workspace: null,
};

// --- Payload checks ------------------------------------------------------------
// Drivers write actions as literals that never pass through the host's
// constructors, so every payload is checked here before anything runs. Plain
// code, not zod: zod is not available inside the session bundle.

const SCREEN_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Typed text travels as one argv entry, which Linux caps at 128 KiB, and it is
// keystrokes, not a file transfer.
const MAX_TYPED_BYTES = 16 * 1024;
const KINDS = ["press", "type", "click", "waitFor", "state", "screenshot", "exec"] as const;

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isPositiveInt = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) > 0;

function unknownFields(
  value: JsonRecord,
  allowed: readonly string[],
  where: string,
): string | null {
  const extra = Object.keys(value).filter((field) => !allowed.includes(field));
  return extra.length > 0 ? `${where} has unknown field(s) ${extra.join(", ")}` : null;
}

function compileTitle(source: string): RegExp | string {
  try {
    const regex = new RegExp(source);
    // Such a pattern would match every window, which is never what a step means.
    if (regex.test("")) return "matches an empty title, so any window would satisfy it";
    return regex;
  } catch (error) {
    return `is not a valid regular expression: ${message(error)}`;
  }
}

function checkSelector(value: unknown, where: string, allowGone: boolean): string | null {
  const selector = record(value);
  if (selector === null) return `${where} must be an object`;
  const extra = unknownFields(
    selector,
    allowGone ? ["class", "title", "gone"] : ["class", "title"],
    where,
  );
  if (extra) return extra;
  if (selector.class === undefined && selector.title === undefined)
    return `${where} needs a class, a title, or both`;
  if (selector.class !== undefined && !isText(selector.class))
    return `${where}.class must be a non-empty string`;
  if (selector.title !== undefined) {
    if (!isText(selector.title)) return `${where}.title must be a non-empty string`;
    const title = compileTitle(selector.title);
    if (typeof title === "string") return `${where}.title ${title}`;
  }
  if (selector.gone !== undefined && selector.gone !== true)
    return `${where}.gone must be true when set`;
  return null;
}

/** Why a payload cannot run, or null when it can. Host constructors throw with the same text. */
export function checkPayload(kind: string, payload: unknown): string | null {
  if (!(KINDS as readonly string[]).includes(kind))
    return `the hyprland executor has no ${JSON.stringify(kind)} action`;
  const p = record(payload);
  if (p === null) return "the payload must be an object";
  switch (kind as (typeof KINDS)[number]) {
    case "press": {
      if ("keys" in p === "bind" in p) return 'set exactly one of "keys" or "bind"';
      if ("keys" in p) {
        const extra = unknownFields(p, ["keys"], "press");
        if (extra) return extra;
        if (!isText(p.keys)) return '"keys" must be a non-empty string';
        const chord = parseChord(p.keys);
        return typeof chord === "string" ? chord : null;
      }
      const bind = record(p.bind);
      return (
        unknownFields(p, ["bind"], "press") ??
        (bind !== null &&
        isText(bind.description) &&
        unknownFields(bind, ["description"], "bind") === null
          ? null
          : '"bind" must be { description: "<the bind\'s description, as `hyprctl binds` lists it>" }')
      );
    }
    case "type": {
      const extra = unknownFields(p, ["text"], "type");
      if (extra) return extra;
      if (!isText(p.text)) return '"text" must be a non-empty string';
      return Buffer.byteLength(p.text) <= MAX_TYPED_BYTES
        ? null
        : `"text" must be at most ${MAX_TYPED_BYTES} bytes`;
    }
    case "click": {
      if ("window" in p) {
        const extra = unknownFields(p, ["window", "at"], "click");
        if (extra) return extra;
        if (p.at !== undefined && p.at !== "center") return '"at" must be "center" when set';
        return checkSelector(p.window, "window", false);
      }
      const extra = unknownFields(p, ["x", "y"], "click");
      if (extra) return extra;
      return Number.isInteger(p.x) && Number.isInteger(p.y)
        ? null
        : 'set integer "x" and "y", or a "window" to click';
    }
    case "waitFor": {
      const conditions = ["window", "layer", "stable"].filter((field) => field in p);
      if (conditions.length !== 1) return 'set exactly one of "window", "layer" or "stable"';
      const condition = conditions[0] as string;
      const extra = unknownFields(p, [condition, "timeoutMs"], "waitFor");
      if (extra) return extra;
      if (p.timeoutMs !== undefined && !isPositiveInt(p.timeoutMs))
        return '"timeoutMs" must be a positive integer';
      if (condition === "window") return checkSelector(p.window, "window", true);
      if (condition === "layer") {
        const layer = record(p.layer);
        if (layer === null) return '"layer" must be an object';
        const layerExtra = unknownFields(layer, ["namespace", "gone"], "layer");
        if (layerExtra) return layerExtra;
        if (!isText(layer.namespace)) return "layer.namespace must be a non-empty string";
        return layer.gone === undefined || layer.gone === true
          ? null
          : "layer.gone must be true when set";
      }
      const stable = record(p.stable);
      if (stable === null) return '"stable" must be an object';
      return (
        unknownFields(stable, ["ms"], "stable") ??
        (isPositiveInt(stable.ms) ? null : "stable.ms must be a positive integer")
      );
    }
    case "state":
      return unknownFields(p, [], "state");
    case "screenshot": {
      const extra = unknownFields(p, ["label", "screen"], "screenshot");
      if (extra) return extra;
      if (p.label !== undefined && !isText(p.label)) return '"label" must be a non-empty string';
      if (p.screen !== undefined && !(typeof p.screen === "string" && SCREEN_NAME.test(p.screen)))
        return '"screen" must be a kebab-case name such as "app-menu"';
      return null;
    }
    case "exec": {
      const extra = unknownFields(p, ["command"], "exec");
      if (extra) return extra;
      return isText(p.command) ? null : '"command" must be a non-empty string';
    }
  }
}

// --- Executor ------------------------------------------------------------------

/** A failure this executor can explain; anything else is an internal error. */
class Refusal extends Error {
  constructor(
    readonly code: string,
    text: string,
    readonly status: "failed" | "timeout" = "failed",
  ) {
    super(text);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function diagnostic(severity: Diagnostic["severity"], code: string, text: string): Diagnostic {
  return { severity, code, message: text };
}

function clip(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+/, "")
      .slice(0, 60)
      .replace(/-+$/, "") || "screen"
  );
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function windowMatcher(selector: HyprlandWindowSelector): (window: HyprlandWindow) => boolean {
  const title = selector.title === undefined ? null : compileTitle(selector.title);
  return (window) =>
    (selector.class === undefined || window.class === selector.class) &&
    (!(title instanceof RegExp) || title.test(window.title));
}

function describeSelector(selector: HyprlandWindowSelector): string {
  const parts = [
    selector.class === undefined ? "" : `class ${JSON.stringify(selector.class)}`,
    selector.title === undefined ? "" : `title /${selector.title}/`,
  ].filter(Boolean);
  return `a window with ${parts.join(" and ")}`;
}

function describeWindow(window: HyprlandWindow): string {
  return `${window.class} ${JSON.stringify(clip(window.title, 40))}`;
}

function describeWindows(windows: readonly HyprlandWindow[]): string {
  if (windows.length === 0) return "no windows";
  const shown = windows.slice(0, 8).map(describeWindow);
  const more = windows.length > shown.length ? ` and ${windows.length - shown.length} more` : "";
  return `windows ${shown.join(", ")}${more}`;
}

function describeLayers(layers: readonly HyprlandLayer[]): string {
  if (layers.length === 0) return "no layers";
  return `layers ${layers.map((l) => `${l.namespace || "(unnamed)"} (level ${l.level})`).join(", ")}`;
}

// The tools reach the compositor only through these; anything else in the
// session's environment (approved secrets included) stays out of the children.
// The locale is passed too: wtype decodes its argument by it.
const BASE_ENV = ["PATH", "LANG", "LC_ALL", "LC_CTYPE"];
// Passed through when set, never required: none of the tools this executor
// runs reads it, but a program started with `exec` usually needs the session
// bus, and a headless compositor may have none.
const OPTIONAL_ENV = new Set(["DBUS_SESSION_BUS_ADDRESS"]);

/**
 * A session env binding naming one executable. When the session sets it, every
 * tool runs as `<wrapper> <tool> <args...>` instead of directly, so a session
 * can drive a desktop it does not run inside (another user, a container,
 * another machine). The wrapper runs the argv it is given inside the desktop
 * session and relays stdout (bytes: a screenshot comes back through it),
 * stderr and the exit code, with 127 for a tool it cannot find. Read from the
 * session's own bindings, not the process environment, so sessions sharing a
 * process can each reach a different desktop.
 */
export const TOOL_WRAPPER_ENV = "ATTEST_HYPRLAND_TOOL_WRAPPER";

const TOOL_HINTS: Record<string, { install: string; failure: string }> = {
  ydotool: {
    install: "the distribution's ydotool package, with ydotoold running as the session user",
    failure:
      "ydotool talks to the ydotoold daemon: check that it is running and that YDOTOOL_SOCKET names its socket",
  },
  wtype: {
    install: "the distribution's wtype package",
    failure:
      "wtype connects to the compositor named by WAYLAND_DISPLAY under XDG_RUNTIME_DIR, and needs its virtual-keyboard protocol",
  },
  grim: {
    install: "the distribution's grim package",
    failure:
      "grim connects to the compositor named by WAYLAND_DISPLAY, and its -o output must be one `hyprctl monitors` lists",
  },
  hyprctl: {
    install: "it ships with Hyprland",
    failure:
      "hyprctl reaches Hyprland through HYPRLAND_INSTANCE_SIGNATURE under XDG_RUNTIME_DIR; a value from an earlier Hyprland instance points at a dead socket",
  },
};

type Call = {
  signal: AbortSignal;
  env: Record<string, string>;
  diagnostics: Diagnostic[];
  evidence: EvidenceRef[];
};
type Performed = {
  raw: unknown;
  label: string;
  screen?: string;
  monitors?: HyprlandMonitor[];
};

export type HyprlandDeps = {
  run: CommandRunner;
  env: Readonly<Record<string, string | undefined>>;
};

export const createHyprlandExecutor: InteractionExecutorFactory<HyprlandConfig, HyprlandAction> = (
  config,
  resources,
) => createHyprlandExecutorWith(config, resources, { run: spawnCommand, env: process.env });

/** The factory with its process runner and environment injected; tests pass a fake desktop. */
export function createHyprlandExecutorWith(
  config: HyprlandConfig,
  resources: SessionResources,
  deps: HyprlandDeps,
): InteractionExecutor<HyprlandAction> {
  const disposal = new AbortController();
  const running = new Set<Promise<CommandResult>>();
  let disposing: Promise<void> | null = null;
  let written = 0;
  let evidenceWarned = false;
  // `?.`: a partial test double may carry no env at all.
  const wrapper = resources.env?.[TOOL_WRAPPER_ENV] || null;

  // A session binding wins over the process environment, as in `cli` and
  // `tui`: the backend names the desktop this session drives, and sessions
  // sharing a process may each drive a different one.
  const lookup = (name: string): string | undefined => resources.env?.[name] || deps.env[name];

  const childEnv = (): Record<string, string> => {
    // Behind a wrapper the tools get their compositor variables wherever the
    // wrapper runs them, so none is required of this process.
    const missing =
      wrapper === null
        ? config.envPassthrough.filter((name) => !OPTIONAL_ENV.has(name) && !lookup(name))
        : [];
    if (missing.length > 0)
      throw new Refusal(
        "hyprland.missing-env",
        `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set in the session, and the desktop tools (hyprctl, ydotool, wtype, grim) find the compositor through ${missing.length === 1 ? "it" : "them"}. Most likely Attest is not running inside the Hyprland session: it was started from SSH or a system service rather than from the logged-in desktop, so start it from inside the session or export these into its environment. If a tool here genuinely does not need one, drop it from the executor's envPassthrough`,
      );
    const env: Record<string, string> = {};
    for (const name of [...BASE_ENV, ...config.envPassthrough]) {
      const value = lookup(name);
      if (value) env[name] = value;
    }
    // Under the POSIX default locale, wtype cannot decode non-ASCII text.
    if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LC_CTYPE = "C.UTF-8";
    return env;
  };

  /**
   * Runs one tool. Its own cap kills a hung tool (a dead compositor socket
   * blocks forever) so the step can say which tool hung; the invocation's
   * signal and dispose() kill it too.
   */
  const tool = async (
    call: Call,
    command: string,
    args: string[],
    capMs = config.defaultTimeoutMs,
  ): Promise<CommandResult> => {
    const cap = new AbortController();
    const timer = setTimeout(() => cap.abort(new Error("tool cap")), Math.max(1, capMs));
    const pending = deps.run(wrapper ?? command, wrapper === null ? args : [command, ...args], {
      signal: AbortSignal.any([call.signal, cap.signal]),
      env: call.env,
    });
    running.add(pending);
    try {
      const result = await pending;
      if (result.code === 127 && wrapper !== null)
        throw new Refusal(
          "hyprland.tool-missing",
          // The wrapper's path is a session env value, which evidence masks: name the binding instead.
          `${command} could not be run through the session's tool wrapper (${TOOL_WRAPPER_ENV}): ${clip(result.stderr) || "exit 127"}. Either the wrapper itself is not an executable this process can start, or ${command} is not installed where the wrapper runs it (${TOOL_HINTS[command]?.install ?? "see its docs"})`,
        );
      if (result.code === 127)
        throw new Refusal(
          "hyprland.tool-missing",
          `${command} is not on the session's PATH (${call.env.PATH ?? "unset"}). Install it in the image the session runs in (${TOOL_HINTS[command]?.install ?? "see its docs"}); if it is installed, the session's PATH does not reach it`,
        );
      return result;
    } catch (error) {
      if (cap.signal.aborted && !call.signal.aborted)
        throw new Refusal(
          "hyprland.tool-hung",
          `\`${shown(command, args)}\` had not returned after ${capMs}ms, so it was killed. ${TOOL_HINTS[command]?.failure ?? ""}`,
          "timeout",
        );
      throw error;
    } finally {
      clearTimeout(timer);
      running.delete(pending);
    }
  };

  const ok = async (call: Call, command: string, args: string[], capMs?: number) => {
    const result = await tool(call, command, args, capMs);
    if (result.code !== 0)
      throw new Refusal(
        "hyprland.tool-failed",
        `\`${shown(command, args)}\` exited ${result.code ?? "on a signal"}: ${clip(result.stderr) || "(no output)"}. ${TOOL_HINTS[command]?.failure ?? ""}`,
      );
    return result;
  };

  const hyprJson = async (call: Call, what: string, capMs?: number): Promise<unknown> => {
    const text = (await ok(call, "hyprctl", ["-j", what], capMs)).stdout.toString("utf8");
    try {
      return JSON.parse(text);
    } catch {
      // hyprctl reports a missing or dead instance on stdout, with exit 0.
      throw new Refusal(
        "hyprland.unexpected-output",
        `\`hyprctl -j ${what}\` printed no JSON, so it most likely could not reach Hyprland: ${JSON.stringify(clip(text))}. If HYPRLAND_INSTANCE_SIGNATURE comes from an earlier Hyprland instance the harness passes a stale value; otherwise this Hyprland prints something this executor does not read`,
      );
    }
  };

  /**
   * Runs one Lua dispatcher expression. Hyprland 0.57 evaluates the argument
   * as `return hl.dispatch(<lua>)` and still exits 0 on a Lua error, printing
   * `error: …`; only a bare `ok` means it ran.
   */
  const dispatch = async (call: Call, lua: string) => {
    const said = (await ok(call, "hyprctl", ["dispatch", lua])).stdout.toString("utf8").trim();
    if (said !== "ok")
      throw new Refusal(
        "hyprland.dispatch-refused",
        `\`${clip(shown("hyprctl", ["dispatch", lua]))}\` answered ${JSON.stringify(clip(said))} instead of "ok"`,
      );
  };

  const snapshot = async (call: Call, capMs?: number): Promise<HyprlandState> => {
    const [clients, active, layers, monitors, workspace] = await Promise.all(
      ["clients", "activewindow", "layers", "monitors", "activeworkspace"].map((what) =>
        hyprJson(call, what, capMs),
      ),
    );
    return {
      clients: asWindows(clients),
      activeWindow: asWindow(active),
      layers: asLayers(layers),
      monitors: asMonitors(monitors),
      workspace: asWorkspace(workspace),
    };
  };

  const outputName = async (
    call: Call,
    known?: HyprlandMonitor[],
    capMs?: number,
  ): Promise<string> => {
    if (config.output) return config.output;
    const monitors = known ?? asMonitors(await hyprJson(call, "monitors", capMs));
    const monitor = monitors.find((m) => m.focused) ?? monitors[0];
    if (monitor === undefined)
      throw new Refusal(
        "hyprland.no-monitor",
        "Hyprland reports no monitors, so there is no screen to capture; a headless Hyprland needs an output (`hyprctl output create headless`)",
      );
    return monitor.name;
  };

  // `-l 1` is the fastest PNG compression. At grim's default of 6, compressing one
  // 1920x1080 frame took a 4-CPU VM about 880 ms and capturing it about 60; at 1
  // the whole call takes about 195 ms, for the same pixels in a file 20% larger.
  // A wait for a still screen needs several frames, so this decides if it can end.
  const grab = async (call: Call, output: string, capMs?: number): Promise<Buffer> =>
    (await ok(call, "grim", ["-l", "1", "-o", output, "-"], capMs)).stdout;

  /** Writes one piece of evidence; false when it was not kept. Never fails the step. */
  const keep = async (
    call: Call,
    slug: string,
    bytes: Uint8Array,
    format: EvidenceFormat,
    label: string,
    screen?: string,
  ): Promise<boolean> => {
    const writer = evidenceWriter(resources);
    if (writer === null) return false;
    written += 1;
    const name = `${String(written).padStart(3, "0")}-${slug}`;
    try {
      const ref = await writer.write(name, bytes, format, {
        label,
        ...(screen ? { screen: { kind: "native" as const, name: screen } } : {}),
      });
      if (ref === undefined) return false;
      call.evidence.push(ref);
      return true;
    } catch (error) {
      call.diagnostics.push(
        diagnostic(
          "warning",
          "hyprland.evidence-write-failed",
          `${label} was not stored: ${message(error)}`,
        ),
      );
      return false;
    }
  };

  const warnNoEvidence = (call: Call) => {
    if (evidenceWarned) return;
    evidenceWarned = true;
    call.diagnostics.push(
      diagnostic(
        "warning",
        "hyprland.evidence-unavailable",
        "this session gives executors no evidence writer, so no screenshot or snapshot is kept for the run. Screenshots need an Attest release with the executor evidence writer (ADR-008 D2); a --dry-run has none either",
      ),
    );
  };

  /** A screenshot as evidence; false when none was kept. Only an abort escapes. */
  const shoot = async (
    call: Call,
    label: string,
    screen?: string,
    monitors?: HyprlandMonitor[],
    capMs?: number,
  ): Promise<boolean> => {
    if (evidenceWriter(resources) === null) {
      warnNoEvidence(call);
      return false;
    }
    try {
      const png = await grab(call, await outputName(call, monitors, capMs), capMs);
      return await keep(call, screen ?? slugify(label), png, "png", label, screen);
    } catch (error) {
      if (call.signal.aborted) throw error;
      call.diagnostics.push(
        diagnostic(
          "warning",
          "hyprland.screenshot-failed",
          `${label} was not captured: ${message(error)}`,
        ),
      );
      return false;
    }
  };

  // --- Actions ---

  const press = async (call: Call, payload: HyprlandPressPayload): Promise<Performed> => {
    let resolved: Chord | string;
    if ("keys" in payload) resolved = parseChord(payload.keys);
    else {
      const { description } = payload.bind;
      resolved = chordForBind(findBind(asBinds(await hyprJson(call, "binds")), description));
      if (typeof resolved === "string")
        throw new Refusal(
          "hyprland.bind-unpressable",
          `the keybinding described ${JSON.stringify(description)} cannot be pressed: ${resolved}`,
        );
    }
    if (typeof resolved === "string") throw new Refusal("hyprland.invalid-payload", resolved);
    await ok(call, "ydotool", ["key", ...keyEvents(resolved.codes)]);
    const state = await snapshot(call);
    return {
      raw: { chord: resolved.chord, state },
      label: `press ${resolved.chord}`,
      monitors: state.monitors,
    };
  };

  const type = async (call: Call, payload: HyprlandTypePayload): Promise<Performed> => {
    // `--` so text starting with "-" is typed, not parsed as an option.
    await ok(call, "wtype", ["--", payload.text]);
    const state = await snapshot(call);
    // The label never carries the text: it may be a password typed into a prompt.
    return {
      raw: { state },
      label: `type ${[...payload.text].length} characters`,
      monitors: state.monitors,
    };
  };

  const click = async (call: Call, payload: HyprlandClickPayload): Promise<Performed> => {
    let x: number;
    let y: number;
    if ("window" in payload) {
      const windows = asWindows(await hyprJson(call, "clients"));
      const found = windows.filter(windowMatcher(payload.window));
      if (found.length !== 1)
        throw new Refusal(
          found.length === 0 ? "hyprland.window-not-found" : "hyprland.window-ambiguous",
          found.length === 0
            ? `no window to click: there is no ${describeSelector(payload.window).slice(2)}; Hyprland shows ${describeWindows(windows)}`
            : `${found.length} windows match ${describeSelector(payload.window).slice(2)}: ${describeWindows(found)}. Narrow the selector with a title`,
        );
      const [window] = found as [HyprlandWindow];
      x = window.at[0] + Math.floor(window.size[0] / 2);
      y = window.at[1] + Math.floor(window.size[1] / 2);
      // Hyprland draws every floating window above the tiled ones, so raising
      // a tiled window cannot uncover it: refuse before anything is changed.
      const cover = window.floating
        ? undefined
        : windows.find(
            (w) =>
              w.floating &&
              w.workspace === window.workspace &&
              x >= w.at[0] &&
              x < w.at[0] + w.size[0] &&
              y >= w.at[1] &&
              y < w.at[1] + w.size[1],
          );
      if (cover !== undefined)
        throw new Refusal(
          "hyprland.window-covered",
          `the click would not reach ${describeWindow(window)}: the floating window ${describeWindow(cover)} covers its center (${x},${y}). Close or move the floating window first, or click a point of the window that is exposed with x and y`,
        );
      // The click goes to whatever is under the pointer, so the window is
      // brought forward first. Focusing shows its workspace but does not
      // change the stacking order, which only matters among floating windows.
      const selector = luaString(`address:${window.address}`);
      await dispatch(call, `hl.dsp.focus({ window = ${selector} })`);
      if (window.floating)
        await dispatch(call, `hl.dsp.window.alter_zorder({ mode = "top", window = ${selector} })`);
    } else {
      x = payload.x;
      y = payload.y;
    }
    // Hyprland moves its own cursor to layout coordinates exactly: the space
    // `hyprctl clients` reports windows in. `ydotool mousemove --absolute` homes
    // the pointer with a huge relative move and then moves relatively, so
    // pointer acceleration and output scale bend where it lands.
    await dispatch(call, `hl.dsp.cursor.move({ x = ${x}, y = ${y} })`);
    // The button goes through uinput, a real input event. 0xC0 is the left
    // button (0x00) pressed (0x40) then released (0x80). ydotool prints the
    // event on stdout (`c0 110`), which means nothing here.
    await ok(call, "ydotool", ["click", "0xC0"]);
    const state = await snapshot(call);
    return { raw: { x, y, state }, label: `click ${x},${y}`, monitors: state.monitors };
  };

  const waitFor = async (call: Call, payload: HyprlandWaitForPayload): Promise<Performed> => {
    const timeoutMs = payload.timeoutMs ?? config.defaultTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    const remaining = () => deadline - Date.now();
    // A poll may run no longer than the wait has left, so a hung hyprctl or
    // grim cannot hold the step past its deadline.
    const capFor = () => Math.max(1, Math.min(config.defaultTimeoutMs, remaining()));
    const hungAtDeadline = (error: unknown) =>
      error instanceof Refusal && error.code === "hyprland.tool-hung" && remaining() <= 0;

    if ("stable" in payload) {
      const { ms } = payload.stable;
      if (ms >= timeoutMs)
        throw new Refusal(
          "hyprland.invalid-wait",
          `the screen cannot be shown to hold still for ${ms}ms within this wait's ${timeoutMs}ms; set timeoutMs above ${ms}`,
        );
      const label = `waitFor the screen to hold still for ${ms}ms`;
      let output: string;
      try {
        output = await outputName(call, undefined, capFor());
      } catch (error) {
        if (!hungAtDeadline(error)) throw error;
        throw new Refusal(
          "hyprland.wait-timeout",
          `the screen did not hold still for ${ms}ms within ${timeoutMs}ms: \`hyprctl -j monitors\` had not named the screen to watch when the deadline passed`,
          "timeout",
        );
      }
      let last = "";
      let since = 0;
      let frames = 0;
      let distinct = 0;
      for (;;) {
        // Stamped before the capture: the frame shows the screen as of now.
        const at = Date.now();
        let frame: Buffer;
        try {
          frame = await grab(call, output, capFor());
        } catch (error) {
          if (!hungAtDeadline(error)) throw error;
          throw new Refusal(
            "hyprland.wait-timeout",
            `the screen did not hold still for ${ms}ms within ${timeoutMs}ms: grim had not returned a frame when the deadline passed`,
            "timeout",
          );
        }
        frames += 1;
        const hash = createHash("sha256").update(frame).digest("hex");
        if (hash !== last) {
          last = hash;
          since = at;
          distinct += 1;
        } else if (at - since >= ms) {
          return {
            raw: { matched: { stable: { ms, frames } }, state: await snapshot(call) },
            label,
          };
        }
        if (remaining() <= 0)
          throw new Refusal(
            "hyprland.wait-timeout",
            `the screen did not hold still for ${ms}ms within ${timeoutMs}ms: ${frames} frames showed ${distinct} different screens, the last change ${Date.now() - since}ms before the deadline. Something on screen keeps changing (an animation, a clock, a blinking caret), or the wait needs a longer timeoutMs`,
            "timeout",
          );
        await sleep(Math.min(config.pollIntervalMs, remaining()), call.signal);
      }
    }

    let source: "clients" | "layers";
    let awaited: string;
    let match: (observed: unknown) => { matched: HyprlandWaitMatch; screen?: string } | null;
    let summarize: (observed: unknown) => string;
    if ("window" in payload) {
      const selector = payload.window;
      const matches = windowMatcher(selector);
      source = "clients";
      awaited = `${describeSelector(selector)} to ${selector.gone ? "close" : "open"}`;
      match = (observed) => {
        const found = asWindows(observed).filter(matches);
        if (selector.gone) return found.length === 0 ? { matched: { gone: true } } : null;
        const [window] = found;
        return window ? { matched: { window }, screen: slugify(window.class) } : null;
      };
      summarize = (observed) => describeWindows(asWindows(observed));
    } else {
      const { namespace, gone } = payload.layer;
      source = "layers";
      awaited = `the ${JSON.stringify(namespace)} layer to ${gone ? "close" : "open"}`;
      match = (observed) => {
        const layer = asLayers(observed).find((l) => l.namespace === namespace);
        if (gone) return layer === undefined ? { matched: { gone: true } } : null;
        return layer ? { matched: { layer }, screen: slugify(namespace) } : null;
      };
      summarize = (observed) => describeLayers(asLayers(observed));
    }

    let last = "nothing yet";
    for (;;) {
      let observed: unknown;
      try {
        observed = await hyprJson(call, source, capFor());
      } catch (error) {
        if (!hungAtDeadline(error)) throw error;
        throw new Refusal(
          "hyprland.wait-timeout",
          `${awaited} did not happen within ${timeoutMs}ms; \`hyprctl -j ${source}\` had not returned when the deadline passed (last seen: ${last})`,
          "timeout",
        );
      }
      const hit = match(observed);
      if (hit) {
        const state = await snapshot(call);
        return {
          raw: { matched: hit.matched, state },
          label: `waitFor ${awaited}`,
          ...(hit.screen ? { screen: hit.screen } : {}),
          monitors: state.monitors,
        };
      }
      last = summarize(observed);
      if (remaining() <= 0)
        throw new Refusal(
          "hyprland.wait-timeout",
          `${awaited} did not happen within ${timeoutMs}ms. Last seen: ${last}. If what you expected is listed under another ${source === "clients" ? "class or title" : "namespace"}, the step's selector is wrong; otherwise it is slower than that (raise timeoutMs, or defaultTimeoutMs on the hyprland executor) or it never happens`,
          "timeout",
        );
      await sleep(Math.min(config.pollIntervalMs, remaining()), call.signal);
    }
  };

  const screenshot = async (call: Call, payload: HyprlandScreenshotPayload): Promise<Performed> => {
    const label = payload.label ?? payload.screen ?? "screenshot";
    return { raw: { captured: await shoot(call, label, payload.screen) }, label };
  };

  const exec = async (call: Call, payload: HyprlandExecPayload): Promise<Performed> => {
    // Hyprland starts the program itself, with the desktop session's
    // environment, exactly as one of its binds would.
    await dispatch(call, `hl.dsp.exec_cmd(${luaString(payload.command)})`);
    const state = await snapshot(call);
    const program = payload.command.trim().split(/\s+/)[0] ?? "";
    return { raw: { state }, label: `exec ${program}`, monitors: state.monitors };
  };

  const perform = (call: Call, action: HyprlandAction): Promise<Performed> => {
    switch (action.kind) {
      case "press":
        return press(call, action.payload);
      case "type":
        return type(call, action.payload);
      case "click":
        return click(call, action.payload);
      case "waitFor":
        return waitFor(call, action.payload);
      case "state":
        return snapshot(call).then((state) => ({
          raw: state,
          label: "state",
          monitors: state.monitors,
        }));
      case "screenshot":
        return screenshot(call, action.payload);
      case "exec":
        return exec(call, action.payload);
    }
  };

  /** The raw result each kind promises, filled with "nothing happened". */
  const rawFor = (kind: string, state: HyprlandState): unknown => {
    if (kind === "press") return { chord: null, state };
    if (kind === "click") return { x: null, y: null, state };
    if (kind === "waitFor") return { matched: null, state };
    if (kind === "screenshot") return { captured: false };
    if (kind === "state") return state;
    return { state };
  };

  const finish = (
    status: ExecutorOutcome<unknown>["status"],
    raw: unknown,
    call: Pick<Call, "diagnostics" | "evidence">,
  ): ExecutorOutcome<unknown> => ({
    status,
    raw,
    ...(call.diagnostics.length > 0 ? { diagnostics: call.diagnostics } : {}),
    ...(call.evidence.length > 0 ? { evidence: call.evidence } : {}),
  });

  const failure = async (
    action: HyprlandAction,
    error: unknown,
    call: Call | null,
    ctx: ExecutorContext,
    sink: Pick<Call, "diagnostics" | "evidence">,
  ): Promise<ExecutorOutcome<unknown>> => {
    const kind = action.kind;
    if (ctx.signal.aborted) {
      // No failure evidence: the invocation is over and nothing would wait for it.
      sink.diagnostics.unshift(
        diagnostic(
          "error",
          "hyprland.invocation-aborted",
          `the verb's invocation budget ran out during hyprland ${kind}, so the tool it was running was killed. ${kind === "waitFor" ? "This wait's own timeoutMs had not passed, so raising it will not help: " : ""}raise perInvocationTimeoutMs on the backend, or split the verb`,
        ),
      );
      return finish("timeout", rawFor(kind, EMPTY_STATE), sink);
    }
    if (disposal.signal.aborted) {
      sink.diagnostics.unshift(
        diagnostic("error", "hyprland.disposed", `the hyprland executor shut down during ${kind}`),
      );
      return finish("failed", rawFor(kind, EMPTY_STATE), sink);
    }
    const refusal =
      error instanceof Refusal
        ? error
        : new Refusal("hyprland.internal-error", `hyprland ${kind} failed: ${message(error)}`);
    sink.diagnostics.unshift(diagnostic("error", refusal.code, refusal.message));
    let state = EMPTY_STATE;
    // Without a call the tools cannot run at all (the environment is missing).
    if (call !== null) {
      // Best effort: a second failure here must not replace the first.
      const cap = FAILURE_CAPTURE_CAP_MS;
      state = await snapshot(call, cap).catch(() => EMPTY_STATE);
      const label = `failure: ${kind}`;
      if (evidenceWriter(resources) === null) warnNoEvidence(call);
      else {
        const [, clients] = await Promise.all([
          shoot(
            call,
            label,
            undefined,
            state.monitors.length > 0 ? state.monitors : undefined,
            cap,
          ).catch(() => false),
          tool(call, "hyprctl", ["-j", "clients"], cap).catch(() => null),
        ]);
        if (clients?.code === 0)
          await keep(
            call,
            slugify(`${label} clients`),
            clients.stdout,
            "json",
            `${label}: hyprctl -j clients`,
          );
      }
    }
    return finish(refusal.status, rawFor(kind, state), sink);
  };

  const run = async (action: HyprlandAction, ctx: ExecutorContext) => {
    const sink = { diagnostics: [] as Diagnostic[], evidence: [] as EvidenceRef[] };
    const problem = checkPayload(action.kind, action.payload);
    if (problem !== null) {
      const known = (KINDS as readonly string[]).includes(action.kind);
      sink.diagnostics.push(
        diagnostic(
          "error",
          known ? "hyprland.invalid-payload" : "hyprland.unknown-action",
          known ? `invalid hyprland ${action.kind} payload: ${problem}` : problem,
        ),
      );
      return finish("failed", rawFor(action.kind, EMPTY_STATE), sink);
    }
    if (disposing !== null) {
      sink.diagnostics.push(
        diagnostic("error", "hyprland.disposed", "the hyprland executor is shutting down"),
      );
      return finish("failed", rawFor(action.kind, EMPTY_STATE), sink);
    }
    let call: Call | null = null;
    try {
      call = { signal: AbortSignal.any([ctx.signal, disposal.signal]), env: childEnv(), ...sink };
      const done = await perform(call, action);
      // Taken right after the action, not once the desktop settles: a picture
      // of the settled screen comes from the waitFor that follows.
      if (config.screenshots === "every-action" && action.kind !== "screenshot")
        await shoot(call, `after ${done.label}`, done.screen, done.monitors);
      return finish("completed", done.raw, sink);
    } catch (error) {
      return failure(action, error, call, ctx, sink);
    }
  };

  return {
    id: "hyprland",
    async execute<A extends HyprlandAction>(
      action: A,
      ctx: ExecutorContext,
    ): Promise<ExecutorOutcome<RawOf<A>>> {
      return (await run(action, ctx)) as ExecutorOutcome<RawOf<A>>;
    },
    /** Kills every tool still running. Idempotent. */
    dispose(): Promise<void> {
      disposing ??= (async () => {
        disposal.abort(new Error("the hyprland executor was disposed"));
        await Promise.allSettled([...running]);
      })();
      return disposing;
    },
  };
}
