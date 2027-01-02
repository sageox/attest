/**
 * An in-memory Omarchy 4.6 desktop (Hyprland 0.57) for tests. It answers
 * hyprctl, ydotool, wtype and grim the way the real tools do and reacts to
 * what it receives: the chord of a bind fires that bind, Omarchy's menus open
 * as layers, typed text lands in them, and grim's PNG changes whenever the
 * screen would.
 *
 * Its key table, bind matching and Lua reading are its own, deliberately not
 * shared with the executor: a wrong code, modmask or escape in the executor
 * shows up here as a bind that never fires or a command that never runs.
 */
import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import type { CommandResult, CommandRunner } from "../../../src/executors/hyprland/factory.js";

/** One entry of `hyprctl -j binds`, as Hyprland 0.57 prints it. */
export type FakeBind = {
  allow_input_capture: boolean;
  arg: string;
  auto_consuming: boolean;
  catch_all: boolean;
  description: string;
  dispatcher: string;
  has_description: boolean;
  key: string;
  keycode: number;
  locked: boolean;
  longPress: boolean;
  modmask: number;
  mouse: boolean;
  non_consuming: boolean;
  release: boolean;
  repeat: boolean;
  submap: string;
  submap_universal: boolean;
};

/**
 * A bind plus what it does on this fake desktop. Hyprland 0.57 does not say:
 * its Lua-bound dispatchers print as `HL.Dispatcher(global)` or
 * `function: 0x…`, so `does` (a program of the fake) never reaches hyprctl.
 */
export type FakeKeybind = { bind: FakeBind; does: string | null };

const SUPER = 64;
const CTRL = 4;
const ALT = 8;
const SHIFT = 1;

function bind(
  modmask: number,
  key: string | { keycode: number },
  description: string,
  dispatcher: string,
  arg: string,
  does: string | null,
): FakeKeybind {
  const named = typeof key === "string" ? key : "";
  return {
    bind: {
      allow_input_capture: false,
      arg,
      auto_consuming: false,
      catch_all: false,
      description,
      dispatcher,
      has_description: description !== "",
      key: named,
      keycode: typeof key === "string" ? 0 : key.keycode,
      locked: false,
      longPress: false,
      modmask,
      mouse: named.startsWith("mouse:"),
      non_consuming: false,
      release: false,
      repeat: false,
      submap: "",
      submap_universal: false,
    },
    does,
  };
}

const TERMINAL = 'uwsm-app -- xdg-terminal-exec --dir="$(omarchy-cmd-terminal-cwd)"';
const GLOBAL = "HL.Dispatcher(global)";
const EXEC = "HL.Dispatcher(exec_cmd)";

/**
 * A representative slice of Omarchy 4.6's binds, in hyprctl order. Two
 * descriptions repeat on purpose (the menu also has a keycode-only bind,
 * listed first; the theme menu has two chords), and the screenshot is bound
 * by keycode only.
 */
export const OMARCHY_4_6_BINDS: FakeKeybind[] = [
  bind(SUPER | SHIFT, { keycode: 65 }, "Omarchy menu", GLOBAL, "346", "omarchy-menu"),
  bind(SUPER, "SPACE", "Omarchy menu", GLOBAL, "347", "omarchy-menu"),
  bind(SUPER | ALT, "SPACE", "Apps", GLOBAL, "348", "omarchy-apps"),
  bind(SUPER | CTRL | SHIFT, "SPACE", "Theme menu", GLOBAL, "349", "omarchy-theme"),
  bind(SUPER | CTRL, "T", "Theme menu", GLOBAL, "349", "omarchy-theme"),
  bind(SUPER, "RETURN", "Terminal", EXEC, "350", TERMINAL),
  bind(SUPER | SHIFT, "B", "Browser", EXEC, "351", "omarchy-launch-browser"),
  bind(SUPER, "W", "Close window", "function: 0x5583a1c0", "", null),
  // XKB keycode 107 is evdev 99, the PrtSc key.
  bind(0, { keycode: 107 }, "Screenshot", EXEC, "352", "omarchy-cmd-screenshot"),
  bind(SUPER, "mouse:272", "Move window", "function: 0x5583a2f0", "", null),
];

/** The same desktop with the menu and the app launcher's chords swapped, as releases do. */
export const OMARCHY_SWAPPED_BINDS: FakeKeybind[] = OMARCHY_4_6_BINDS.map((k) =>
  k.bind.key !== "SPACE"
    ? k
    : k.does === "omarchy-menu"
      ? { ...k, bind: { ...k.bind, modmask: SUPER | ALT } }
      : k.does === "omarchy-apps"
        ? { ...k, bind: { ...k.bind, modmask: SUPER } }
        : k,
);

/** The layers Omarchy 4.6 always shows, with their level. */
const DESKTOP_LAYERS: [string, number][] = [
  ["omarchy-background", 0],
  ["omarchy-bar", 2],
  ["omarchy-bar-mist", 2],
  ["omarchy-dock", 2],
  ["omarchy-notifications", 3],
];
/** Popups: each opens as an overlay layer and takes typed text. */
const POPUPS: Record<string, string> = {
  "omarchy-menu": "omarchy-menu",
  "omarchy-theme": "omarchy-image-selector",
  "omarchy-apps": "omarchy-dock-apps",
};

/**
 * Reads a Lua short string literal the way Lua 5.4 does, for the escapes Lua
 * defines; null when it is not exactly one literal.
 */
export function decodeLuaString(literal: string): string | null {
  const quote = literal[0];
  if ((quote !== '"' && quote !== "'") || literal.length < 2 || literal.at(-1) !== quote)
    return null;
  const simple: Record<string, number> = {
    a: 7,
    b: 8,
    f: 12,
    n: 10,
    r: 13,
    t: 9,
    v: 11,
    "\\": 92,
    '"': 34,
    "'": 39,
    "\n": 10,
  };
  const bytes: number[] = [];
  const body = Buffer.from(literal.slice(1, -1), "utf8");
  for (let i = 0; i < body.length; i++) {
    const byte = body[i] as number;
    if (byte === quote.charCodeAt(0) || byte === 10 || byte === 13) return null;
    if (byte !== 92) {
      bytes.push(byte);
      continue;
    }
    const next = String.fromCharCode(body[++i] ?? 0);
    if (next in simple) bytes.push(simple[next] as number);
    else if (/[0-9]/.test(next)) {
      let digits = next;
      while (digits.length < 3 && /[0-9]/.test(String.fromCharCode(body[i + 1] ?? 0)))
        digits += String.fromCharCode(body[++i] as number);
      const value = Number(digits);
      if (value > 255) return null;
      bytes.push(value);
    } else return null;
  }
  return Buffer.from(bytes).toString("utf8");
}

// The fake's own reading of evdev codes (linux/input-event-codes.h).
const MODIFIER_BIT: Record<number, number> = { 125: SUPER, 29: CTRL, 56: ALT, 42: SHIFT };
const BIND_KEY_CODE: Record<string, number> = {
  RETURN: 28,
  SPACE: 57,
  ESCAPE: 1,
  K: 37,
  E: 18,
  B: 48,
  W: 17,
  T: 20,
};
const KEY_ESCAPE = 1;
const KEY_ENTER = 28;

type FakeClient = {
  address: string;
  mapped: boolean;
  hidden: boolean;
  at: [number, number];
  size: [number, number];
  workspace: { id: number; name: string };
  floating: boolean;
  class: string;
  title: string;
  initialClass: string;
  initialTitle: string;
  pid: number;
  xwayland: boolean;
  fullscreen: number;
  focusHistoryID: number;
};

type FakeLayer = {
  address: string;
  x: number;
  y: number;
  w: number;
  h: number;
  namespace: string;
  pid: number;
  level: number;
};

export type FakeCall = {
  command: string;
  args: string[];
  env: Record<string, string>;
  aborted: boolean;
  /** Virtual time the call was killed at, for a hung one. */
  abortedAt?: number;
};

const MONITOR = "Virtual-1";

function png(seed: Buffer): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0); // width
  header.writeUInt32BE(1, 4); // height
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour RGB
  // One scanline: filter byte 0, then the pixel. The colour is the state.
  const pixel = Buffer.from([0, seed[0] ?? 0, seed[1] ?? 0, seed[2] ?? 0]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixel)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export class FakeCompositor {
  readonly calls: FakeCall[] = [];
  readonly programs = new Map<string, () => void>();
  /** Every command `hl.dsp.exec_cmd` ran, decoded from its Lua literal. */
  readonly executed: string[] = [];
  binds: FakeKeybind[];
  /** In stacking order among their kind, bottom first; floating ones draw above tiled. */
  clients: FakeClient[] = [];
  layers: FakeLayer[] = [];
  cursor: [number, number] = [0, 0];
  /** The address of the window each click landed on; null for the bare desktop. */
  readonly clicked: (string | null)[] = [];
  /** What was typed into the open popup. */
  popupQuery = "";
  /** Virtual ms until which every frame differs (an opening animation). */
  animateUntil = 0;
  private active: string | null = null;
  private typed = "";
  private held = new Set<number>();
  private nextId = 1;
  private hangs = new Set<string>();
  private failures = new Map<string, { code: number; stderr: string }>();
  private dispatchAnswer: string | null = null;

  constructor(options: { binds?: FakeKeybind[]; openDelayMs?: number; animationMs?: number } = {}) {
    this.binds = options.binds ?? OMARCHY_4_6_BINDS;
    const openDelayMs = options.openDelayMs ?? 150;
    const animationMs = options.animationMs ?? 200;
    const later = (fn: () => void) => setTimeout(fn, openDelayMs);
    for (const [program, namespace] of Object.entries(POPUPS))
      this.programs.set(program, () =>
        later(() => {
          if (this.popup() !== null) this.removeLayer(this.popup() as string);
          this.popupQuery = "";
          this.addLayer(namespace, 3);
          this.animateUntil = Date.now() + animationMs;
        }),
      );
    this.programs.set(TERMINAL, () => later(() => this.addClient("Alacritty", "Alacritty")));
    this.programs.set("omarchy-launch-browser", () =>
      later(() => this.addClient("chromium", "New Tab - Chromium")),
    );
    for (const [namespace, level] of DESKTOP_LAYERS) this.addLayer(namespace, level);
    this.addClient("Alacritty", "~");
  }

  addClient(
    cls: string,
    title: string,
    at: [number, number] = [10, 50],
    size: [number, number] = [940, 1020],
    floating = false,
  ) {
    const address = `0x${(this.nextId++).toString(16).padStart(12, "0")}`;
    this.clients.push({
      address,
      mapped: true,
      hidden: false,
      at,
      size,
      workspace: { id: 1, name: "1" },
      floating,
      class: cls,
      title,
      initialClass: cls,
      initialTitle: title,
      pid: 1000 + this.nextId,
      xwayland: false,
      fullscreen: 0,
      focusHistoryID: 0,
    });
    this.active = address;
    return address;
  }

  addLayer(namespace: string, level: number) {
    this.layers.push({
      address: `0x${(this.nextId++).toString(16).padStart(12, "0")}`,
      x: 0,
      y: 0,
      w: 1920,
      h: namespace === "omarchy-bar" ? 26 : 1080,
      namespace,
      pid: 2000 + this.nextId,
      level,
    });
  }

  removeLayer(namespace: string) {
    this.layers = this.layers.filter((layer) => layer.namespace !== namespace);
  }

  hasLayer(namespace: string): boolean {
    return this.layers.some((layer) => layer.namespace === namespace);
  }

  /** The namespace of the open popup, if one is. */
  popup(): string | null {
    return Object.values(POPUPS).find((namespace) => this.hasLayer(namespace)) ?? null;
  }

  activeClass(): string | null {
    return this.clients.find((c) => c.address === this.active)?.class ?? null;
  }

  /** `command args…` never returns until its signal aborts. */
  hang(commandLine: string) {
    this.hangs.add(commandLine);
  }

  /** Every run of `command` exits with this code and stderr. */
  fail(command: string, result: { code: number; stderr: string }) {
    this.failures.set(command, result);
  }

  /** Every dispatch answers `text` (exit 0, as hyprctl does) and does nothing. */
  refuseDispatch(text: string) {
    this.dispatchAnswer = text;
  }

  readonly run: CommandRunner = (command, args, { signal, env }) => {
    const call: FakeCall = { command, args: [...args], env: { ...env }, aborted: false };
    this.calls.push(call);
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.hangs.has([command, ...args].join(" ")))
      return new Promise((_, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            call.aborted = true;
            call.abortedAt = Date.now();
            reject(signal.reason);
          },
          { once: true },
        ),
      );
    const failure = this.failures.get(command);
    if (failure) return Promise.resolve({ ...failure, stdout: Buffer.alloc(0) });
    return Promise.resolve(this.answer(command, [...args]));
  };

  private answer(command: string, args: string[]): CommandResult {
    const out = (text: string): CommandResult => ({
      code: 0,
      stdout: Buffer.from(text),
      stderr: "",
    });
    if (command === "hyprctl" && args[0] === "-j") return out(JSON.stringify(this.query(args[1])));
    // hyprctl joins its arguments with spaces into one request.
    if (command === "hyprctl" && args[0] === "dispatch")
      return out(this.dispatch(args.slice(1).join(" ")));
    if (command === "ydotool" && args[0] === "key") {
      for (const event of args.slice(1)) {
        const [code, state] = event.split(":").map(Number);
        if (code === undefined || state === undefined) continue;
        if (state === 1) this.keyDown(code);
        else this.held.delete(code);
      }
      return out("");
    }
    if (command === "ydotool" && args[0] === "click" && args[1] === "0xC0") {
      const [x, y] = this.cursor;
      // The click lands on the topmost window under the pointer.
      const hit = [
        ...this.clients.filter((c) => !c.floating),
        ...this.clients.filter((c) => c.floating),
      ]
        .reverse()
        .find(
          (c) => x >= c.at[0] && x < c.at[0] + c.size[0] && y >= c.at[1] && y < c.at[1] + c.size[1],
        );
      this.clicked.push(hit?.address ?? null);
      if (hit) this.active = hit.address;
      // ydotool 1.0 echoes the event it sent.
      return out("c0 110\n");
    }
    if (command === "wtype" && args[0] === "--") {
      if (this.popup() !== null) this.popupQuery += args[1] ?? "";
      else this.typed += args[1] ?? "";
      return out("");
    }
    if (command === "grim" && args.slice(0, 3).join(" ") === "-l 1 -o" && args[4] === "-") {
      if (args[3] !== MONITOR)
        return { code: 1, stdout: Buffer.alloc(0), stderr: `cannot find output ${args[3]}` };
      return { code: 0, stdout: png(this.frameSeed()), stderr: "" };
    }
    return {
      code: 2,
      stdout: Buffer.alloc(0),
      stderr: `fake: unsupported ${command} ${args.join(" ")}`,
    };
  }

  private query(what: string | undefined): unknown {
    const active = this.clients.find((c) => c.address === this.active);
    switch (what) {
      case "clients":
        return this.clients;
      case "activewindow":
        return active ?? {};
      case "layers": {
        const levels: Record<string, Omit<FakeLayer, "level">[]> = {
          "0": [],
          "1": [],
          "2": [],
          "3": [],
        };
        for (const { level, ...layer } of this.layers) levels[String(level)]?.push(layer);
        return { [MONITOR]: { levels } };
      }
      case "monitors":
        return [
          {
            id: 0,
            name: MONITOR,
            description: "QEMU virtual monitor",
            width: 1920,
            height: 1080,
            refreshRate: 60,
            x: 0,
            y: 0,
            activeWorkspace: { id: 1, name: "1" },
            scale: 1,
            transform: 0,
            focused: true,
          },
        ];
      case "activeworkspace":
        return {
          id: 1,
          name: "1",
          monitor: MONITOR,
          monitorID: 0,
          windows: this.clients.length,
          hasfullscreen: false,
          lastwindow: active?.address ?? "0x0",
          lastwindowtitle: active?.title ?? "",
        };
      case "binds":
        return this.binds.map((keybind) => keybind.bind);
      default:
        return { error: `unknown request ${what}` };
    }
  }

  /** Hyprland 0.57's dispatch: `lua` is evaluated as `return hl.dispatch(<lua>)`. */
  private dispatch(lua: string): string {
    if (this.dispatchAnswer !== null) return this.dispatchAnswer;
    const exec = /^hl\.dsp\.exec_cmd\((.*)\)$/s.exec(lua);
    const command = exec ? decodeLuaString(exec[1] as string) : null;
    if (command !== null) {
      this.executed.push(command);
      this.programs.get(command)?.();
      return "ok";
    }
    const move = /^hl\.dsp\.cursor\.move\(\{ x = (-?\d+), y = (-?\d+) \}\)$/.exec(lua);
    if (move) {
      this.cursor = [Number(move[1]), Number(move[2])];
      return "ok";
    }
    const focus = /^hl\.dsp\.focus\(\{ window = (.*) \}\)$/s.exec(lua);
    const raise = /^hl\.dsp\.window\.alter_zorder\(\{ mode = "top", window = (.*) \}\)$/s.exec(lua);
    const selector = decodeLuaString((focus ?? raise)?.[1] ?? "");
    if (selector !== null) {
      const client = this.clients.find((c) => `address:${c.address}` === selector);
      // Exit 0 with the error on stdout, as for any dispatcher that fails.
      if (client === undefined) return "error: window not found";
      if (focus) this.active = client.address;
      else this.clients = [...this.clients.filter((c) => c !== client), client];
      return "ok";
    }
    // The shape of the real error for a legacy `exec true`; the detail varies.
    return `error: 3 [string "return hl.dispatch(${lua})"]:1: ')' expected near '${lua.split(" ")[1] ?? ""}'`;
  }

  private keyDown(code: number) {
    this.held.add(code);
    if (code in MODIFIER_BIT) return;
    const popup = this.popup();
    if (popup !== null && code === KEY_ESCAPE) {
      this.removeLayer(popup);
      return;
    }
    if (popup === "omarchy-dock-apps" && code === KEY_ENTER) {
      const query = this.popupQuery.toLowerCase();
      this.removeLayer(popup);
      if (query.includes("terminal")) this.programs.get(TERMINAL)?.();
      return;
    }
    let modmask = 0;
    for (const held of this.held) modmask |= MODIFIER_BIT[held] ?? 0;
    // A keycode-only bind matches the XKB keycode: the evdev code plus 8.
    const fired = this.binds.find(
      ({ bind: b }) =>
        !b.mouse &&
        b.submap === "" &&
        b.modmask === modmask &&
        (b.key === "" ? b.keycode === code + 8 : BIND_KEY_CODE[b.key] === code),
    );
    if (fired?.does) this.programs.get(fired.does)?.();
  }

  /** What the screen shows, digested: equal states draw equal pixels. */
  private frameSeed(): Buffer {
    const now = Date.now();
    const screen = {
      clients: this.clients.map((c) => [c.class, c.title, c.at, c.size]),
      active: this.active,
      layers: this.layers.map((l) => l.namespace),
      popupQuery: this.popupQuery,
      typed: this.typed,
      // While animating, every 16 ms frame differs.
      frame: now < this.animateUntil ? Math.floor(now / 16) : -1,
    };
    return createHash("sha256").update(JSON.stringify(screen)).digest();
  }
}
