// The hyprland executor against an in-memory Omarchy desktop (the fake models
// Omarchy 4.6, the first desktop the executor was proven on). Time is Vitest's
// fake clock: polls, deadlines and the desktop's own delays all run on it, so
// no test waits on a real timer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { SessionResources } from "../../../src/executor/resources.js";
import {
  type CommandRunner,
  type EvidenceWriter,
  TOOL_WRAPPER_ENV,
  createHyprlandExecutorWith,
  luaString,
} from "../../../src/executors/hyprland/factory.js";
import type {
  HyprlandAction,
  HyprlandClickAction,
  HyprlandClickPayload,
  HyprlandConfig,
  HyprlandExecAction,
  HyprlandPressAction,
  HyprlandPressPayload,
  HyprlandScreenshotAction,
  HyprlandStateAction,
  HyprlandTypeAction,
  HyprlandWaitForAction,
  HyprlandWaitForPayload,
} from "../../../src/executors/hyprland/types.js";
import {
  FakeCompositor,
  OMARCHY_4_6_BINDS,
  OMARCHY_SWAPPED_BINDS,
  decodeLuaString,
} from "./fake-compositor.js";

const ENV = {
  PATH: "/usr/bin",
  WAYLAND_DISPLAY: "wayland-1",
  XDG_RUNTIME_DIR: "/run/user/1000",
  HYPRLAND_INSTANCE_SIGNATURE: "abc123_1700000000_1",
  YDOTOOL_SOCKET: "/run/ydotoold/socket",
  OMARCHY_PATH: "/usr/share/omarchy",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
};

const CONFIG: HyprlandConfig = {
  pollIntervalMs: 100,
  defaultTimeoutMs: 15_000,
  screenshots: "explicit",
  envPassthrough: [
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "HYPRLAND_INSTANCE_SIGNATURE",
    "YDOTOOL_SOCKET",
    "DBUS_SESSION_BUS_ADDRESS",
  ],
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// --- Strict shapes: what an outcome may contain, and nothing more ---

const diagnosticSchema = z.strictObject({
  severity: z.enum(["info", "warning", "error"]),
  code: z.string().regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/),
  message: z.string().min(1),
});
const evidenceRefSchema = z.strictObject({
  kind: z.string(),
  path: z.string(),
  label: z.string().optional(),
});
const point = z.tuple([z.number(), z.number()]);
const windowSchema = z.strictObject({
  address: z.string(),
  class: z.string(),
  title: z.string(),
  workspace: z.string(),
  at: point,
  size: point,
  floating: z.boolean(),
  pid: z.number(),
});
const layerSchema = z.strictObject({
  namespace: z.string(),
  monitor: z.string(),
  level: z.number(),
  at: point,
  size: point,
  pid: z.number(),
});
const stateSchema = z.strictObject({
  clients: z.array(windowSchema),
  activeWindow: windowSchema.nullable(),
  layers: z.array(layerSchema),
  monitors: z.array(
    z.strictObject({
      name: z.string(),
      width: z.number(),
      height: z.number(),
      x: z.number(),
      y: z.number(),
      scale: z.number(),
      focused: z.boolean(),
    }),
  ),
  workspace: z
    .strictObject({ id: z.number(), name: z.string(), monitor: z.string(), windows: z.number() })
    .nullable(),
});
const metaSchema = z.strictObject({
  label: z.string(),
  screen: z.strictObject({ kind: z.literal("native"), name: z.string() }).optional(),
});
function outcomeSchema<Raw extends z.ZodType>(raw: Raw) {
  return z.strictObject({
    status: z.enum(["completed", "failed", "timeout"]),
    raw,
    diagnostics: z.array(diagnosticSchema).optional(),
    evidence: z.array(evidenceRefSchema).optional(),
  });
}
const anyOutcome = outcomeSchema(z.unknown());

// --- Harness ---

const act = {
  press: (payload: HyprlandPressPayload): HyprlandPressAction => ({
    executor: "hyprland",
    kind: "press",
    payload,
  }),
  type: (text: string): HyprlandTypeAction => ({
    executor: "hyprland",
    kind: "type",
    payload: { text },
  }),
  click: (payload: HyprlandClickPayload): HyprlandClickAction => ({
    executor: "hyprland",
    kind: "click",
    payload,
  }),
  waitFor: (payload: HyprlandWaitForPayload): HyprlandWaitForAction => ({
    executor: "hyprland",
    kind: "waitFor",
    payload,
  }),
  state: (): HyprlandStateAction => ({ executor: "hyprland", kind: "state", payload: {} }),
  screenshot: (payload: HyprlandScreenshotAction["payload"]): HyprlandScreenshotAction => ({
    executor: "hyprland",
    kind: "screenshot",
    payload,
  }),
  exec: (command: string): HyprlandExecAction => ({
    executor: "hyprland",
    kind: "exec",
    payload: { command },
  }),
};

/** Lets virtual time pass until the action settles; a real hang fails, never blocks. */
async function drive<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (let step = 0; !settled; step++) {
    if (step > 100_000) throw new Error("the action did not settle within 1000s of virtual time");
    await vi.advanceTimersByTimeAsync(10);
  }
  return promise;
}

type Write = { name: string; bytes: Buffer; format: string; meta: unknown };

function setup(
  options: {
    config?: Partial<HyprlandConfig>;
    env?: Record<string, string>;
    /** The session's own bindings (`resources.env`), as opposed to the process environment. */
    sessionEnv?: Record<string, string>;
    /** Stands between the executor and the fake desktop; the default is the fake itself. */
    run?: (fake: FakeCompositor) => CommandRunner;
    evidence?: boolean;
    fake?: FakeCompositor;
  } = {},
) {
  const fake = options.fake ?? new FakeCompositor();
  const writes: Write[] = [];
  const writer: EvidenceWriter = {
    async write(name, payload, format, meta) {
      writes.push({ name, bytes: Buffer.from(payload), format, meta });
      // The ref core's daemon writer returns: a PNG is a `screenshot`, any
      // other format is kinded by its own name.
      return {
        kind: format === "png" ? "screenshot" : format,
        path: `x/hyprland/${name}.${format}`,
        ...(meta?.label === undefined ? {} : { label: meta.label }),
      };
    },
  };
  const resources = {
    require() {
      throw new Error("the hyprland executor borrows no session resource");
    },
    env: options.sessionEnv ?? {},
    ...(options.evidence === false ? {} : { evidence: writer }),
  } as unknown as SessionResources;
  const executor = createHyprlandExecutorWith({ ...CONFIG, ...options.config }, resources, {
    run: options.run?.(fake) ?? fake.run,
    env: options.env ?? ENV,
  });
  const exec = <A extends HyprlandAction>(action: A, signal = new AbortController().signal) =>
    drive(executor.execute(action, { signal }));
  return { fake, writes, executor, exec };
}

const toolCalls = (fake: FakeCompositor, command: string) =>
  fake.calls.filter((call) => call.command === command).map((call) => call.args);

function onlyDiagnostic(outcome: unknown) {
  const parsed = anyOutcome.parse(outcome);
  const [first] = parsed.diagnostics ?? [];
  if (first === undefined) throw new Error("expected a diagnostic");
  return first;
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("press", () => {
  it("pressesAChordInTheOrderWrittenAndReleasesItInReverse", async () => {
    const { fake, exec } = setup();
    const outcome = await exec(act.press({ keys: "Super+Alt+Space" }));
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.chord).toBe("Super+Alt+Space");
    expect(toolCalls(fake, "ydotool")).toEqual([
      ["key", "125:1", "56:1", "57:1", "57:0", "56:0", "125:0"],
    ]);
  });

  it.each([
    ["Omarchy 4.6", OMARCHY_4_6_BINDS, "Super+Space"],
    ["a release that swapped the chords", OMARCHY_SWAPPED_BINDS, "Super+Alt+Space"],
  ])("bindLookupPressesWhicheverChordHasTheDescription on %s", async (_release, binds, chord) => {
    const { exec } = setup({ fake: new FakeCompositor({ binds }) });
    // Hyprland lists a keycode-only "Omarchy menu" bind first; the named chord wins.
    const pressed = await exec(act.press({ bind: { description: "Omarchy menu" } }));
    expect(pressed.status).toBe("completed");
    expect(pressed.raw.chord).toBe(chord);
    // The desktop's own bind matching fired: the menu really opened.
    const opened = await exec(
      act.waitFor({ layer: { namespace: "omarchy-menu" }, timeoutMs: 2_000 }),
    );
    expect(opened.status).toBe("completed");
  });

  it("bindLookupTakesTheFirstOfSeveralChordsInHyprctlOrder", async () => {
    const { fake, exec } = setup();
    const pressed = await exec(act.press({ bind: { description: "Theme menu" } }));
    expect(pressed.raw.chord).toBe("Super+Ctrl+Shift+Space");
    expect(toolCalls(fake, "ydotool")).toEqual([
      ["key", "125:1", "29:1", "42:1", "57:1", "57:0", "42:0", "29:0", "125:0"],
    ]);
    const opened = await exec(
      act.waitFor({ layer: { namespace: "omarchy-image-selector" }, timeoutMs: 2_000 }),
    );
    expect(opened.status).toBe("completed");
  });

  it("aBindWithOnlyAKeycodeIsPressedByThatKeycode", async () => {
    const { fake, exec } = setup();
    const pressed = await exec(act.press({ bind: { description: "Screenshot" } }));
    expect(pressed.status).toBe("completed");
    expect(pressed.raw.chord).toBe("code:107");
    expect(toolCalls(fake, "ydotool")).toEqual([["key", "99:1", "99:0"]]);
  });

  it("bindLookupFailsSuggestingTheNearestDescriptions", async () => {
    const { fake, exec } = setup();
    const outcome = await exec(act.press({ bind: { description: "omarchy menu" } }));
    expect(outcome.status).toBe("failed");
    const problem = onlyDiagnostic(outcome);
    expect(problem.code).toBe("hyprland.bind-not-found");
    expect(problem.message).toContain('no keybinding is described "omarchy menu"');
    expect(problem.message).toMatch(/Nearest \(of \d+\): "Omarchy menu", "Theme menu"$/);
    expect(toolCalls(fake, "ydotool")).toEqual([]);
  });

  it("bindLookupListsEveryDescriptionWhenNoneIsNear", async () => {
    const { exec } = setup();
    const problem = onlyDiagnostic(await exec(act.press({ bind: { description: "Nautilus" } })));
    expect(problem.code).toBe("hyprland.bind-not-found");
    // Mouse binds are not keys to press, so "Move window" is not offered.
    expect(problem.message).toMatch(
      /Available: "Omarchy menu", "Apps", "Theme menu", "Terminal", "Browser", "Close window", "Screenshot"$/,
    );
  });

  it("anUnknownKeyIsRefusedBeforeAnyToolRuns", async () => {
    const { fake, exec } = setup();
    const outcome = await exec(act.press({ keys: "Super+Hyper" }));
    expect(outcome.status).toBe("failed");
    expect(onlyDiagnostic(outcome).code).toBe("hyprland.invalid-payload");
    expect(fake.calls).toEqual([]);
  });
});

describe("type and click", () => {
  it("typedTextIsOneWtypeArgumentAfterTheOptionTerminator", async () => {
    const { fake, exec } = setup();
    const text = "-n ünïcødé ✓";
    const outcome = await exec(act.type(text));
    expect(outcome.status).toBe("completed");
    expect(toolCalls(fake, "wtype")).toEqual([["--", text]]);
  });

  it("clickingAWindowMovesHyprlandsCursorToItsCenterAndClicksThroughUinput", async () => {
    const fake = new FakeCompositor();
    fake.addClient("chromium", "New Tab", [960, 50], [950, 1020]);
    const { exec } = setup({ fake });
    const outcome = await exec(act.click({ window: { class: "Alacritty" } }));
    expect(outcome.status).toBe("completed");
    expect([outcome.raw.x, outcome.raw.y]).toEqual([480, 560]);
    expect(toolCalls(fake, "hyprctl")).toContainEqual([
      "dispatch",
      "hl.dsp.cursor.move({ x = 480, y = 560 })",
    ]);
    expect(fake.cursor).toEqual([480, 560]);
    expect(toolCalls(fake, "ydotool")).toEqual([["click", "0xC0"]]);
    expect(outcome.raw.state.activeWindow?.class).toBe("Alacritty");
  });

  it("clickingAnAmbiguousWindowFailsListingTheCandidates", async () => {
    const fake = new FakeCompositor();
    fake.addClient("Alacritty", "htop");
    const { exec } = setup({ fake });
    const outcome = await exec(act.click({ window: { class: "Alacritty" } }));
    expect(outcome.status).toBe("failed");
    const problem = onlyDiagnostic(outcome);
    expect(problem.code).toBe("hyprland.window-ambiguous");
    expect(problem.message).toContain('"htop"');
    expect(toolCalls(fake, "ydotool")).toEqual([]);
  });

  it("clickingAFloatingWindowUnderAnotherRaisesItSoTheClickReachesIt", async () => {
    const fake = new FakeCompositor();
    const rear = fake.addClient("pavucontrol", "Volume", [400, 300], [600, 400], true);
    const front = fake.addClient("blueberry", "Bluetooth", [500, 350], [600, 400], true);
    const { exec } = setup({ fake });
    const outcome = await exec(act.click({ window: { class: "pavucontrol" } }));
    expect(outcome.status).toBe("completed");
    expect([outcome.raw.x, outcome.raw.y]).toEqual([700, 500]);
    expect(fake.clicked).toEqual([rear]);
    expect(outcome.raw.state.activeWindow?.class).toBe("pavucontrol");
    // The other window is still there, now behind.
    expect(fake.clients.map((c) => c.address).slice(-2)).toEqual([front, rear]);
  });

  it("clickingATiledWindowIsFocusedButNotRestacked", async () => {
    const fake = new FakeCompositor();
    fake.addClient("chromium", "New Tab", [960, 50], [950, 1020]);
    const { exec } = setup({ fake });
    expect(fake.activeClass()).toBe("chromium");
    expect((await exec(act.click({ window: { class: "Alacritty" } }))).status).toBe("completed");
    const dispatched = toolCalls(fake, "hyprctl")
      .filter(([verb]) => verb === "dispatch")
      .map(([, lua]) => lua);
    expect(dispatched).toEqual([
      `hl.dsp.focus({ window = "address:${fake.clients[0]?.address}" })`,
      "hl.dsp.cursor.move({ x = 480, y = 560 })",
    ]);
  });

  it("clickingATiledWindowWhoseCenterAFloatingWindowCoversIsRefusedUntouched", async () => {
    const fake = new FakeCompositor();
    fake.addClient("blueberry", "Bluetooth", [300, 400], [400, 300], true);
    const { exec } = setup({ fake });
    const outcome = await exec(act.click({ window: { class: "Alacritty" } }));
    expect(outcome.status).toBe("failed");
    const problem = onlyDiagnostic(outcome);
    expect(problem.code).toBe("hyprland.window-covered");
    expect(problem.message).toContain('blueberry "Bluetooth" covers its center (480,560)');
    expect(fake.clicked).toEqual([]);
    expect(toolCalls(fake, "hyprctl").filter(([verb]) => verb === "dispatch")).toEqual([]);
    expect(fake.activeClass()).toBe("blueberry");
  });

  it("aWindowThatClosedBeforeItCouldBeFocusedFailsTheClickWithoutClicking", async () => {
    const fake = new FakeCompositor();
    const { exec } = setup({
      fake,
      run: (desktop) => (command, args, options) => {
        const answer = desktop.run(command, args, options);
        // The window closes between being listed and being focused.
        if (args.join(" ") === "-j clients") desktop.clients = [];
        return answer;
      },
    });
    const outcome = await exec(act.click({ window: { class: "Alacritty" } }));
    expect(outcome.status).toBe("failed");
    const problem = onlyDiagnostic(outcome);
    expect(problem.code).toBe("hyprland.dispatch-refused");
    expect(problem.message).toContain("window not found");
    expect(fake.clicked).toEqual([]);
  });
});

describe("waitFor", () => {
  it("waitsForALayerToOpenAndThenToClose", async () => {
    const { fake, exec } = setup();
    await exec(act.press({ keys: "Super+Space" }));
    const opened = await exec(act.waitFor({ layer: { namespace: "omarchy-menu" } }));
    expect(opened.status).toBe("completed");
    expect(layerSchema.parse((opened.raw.matched as { layer: unknown }).layer)).toMatchObject({
      namespace: "omarchy-menu",
      level: 3,
    });
    await exec(act.press({ keys: "Escape" }));
    const closed = await exec(act.waitFor({ layer: { namespace: "omarchy-menu", gone: true } }));
    expect(closed.status).toBe("completed");
    expect(closed.raw.matched).toEqual({ gone: true });
    expect(fake.hasLayer("omarchy-menu")).toBe(false);
  });

  it("stableWaitsUntilFramesHoldStillForTheWholeSpan", async () => {
    const fake = new FakeCompositor({ animationMs: 400 });
    const { exec } = setup({ fake });
    await exec(act.press({ keys: "Super+Space" }));
    const outcome = await exec(act.waitFor({ stable: { ms: 300 } }));
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.matched).toMatchObject({ stable: { ms: 300 } });
    // The menu opened and animated after the wait began; only frames after the
    // animation can count toward the 300 ms.
    expect(fake.animateUntil).toBeGreaterThan(0);
    expect(Date.now() - fake.animateUntil).toBeGreaterThanOrEqual(300);
  });

  it("stableTimesOutWhileTheScreenKeepsChanging", async () => {
    const fake = new FakeCompositor();
    fake.animateUntil = Number.POSITIVE_INFINITY;
    const { exec } = setup({ fake });
    const outcome = await exec(act.waitFor({ stable: { ms: 300 }, timeoutMs: 2_000 }));
    expect(outcome.status).toBe("timeout");
    const problem = onlyDiagnostic(outcome);
    expect(problem.code).toBe("hyprland.wait-timeout");
    expect(problem.message).toContain("did not hold still for 300ms within 2000ms");
  });

  it("aWaitThatNeverMatchesTimesOutNamingWhatItAwaitedAndWhatItSaw", async () => {
    const { exec } = setup();
    const started = Date.now();
    const outcome = await exec(act.waitFor({ window: { class: "Nautilus" }, timeoutMs: 1_000 }));
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw.matched).toBeNull();
    const problem = onlyDiagnostic(outcome);
    expect(problem.code).toBe("hyprland.wait-timeout");
    expect(problem.message).toContain('a window with class "Nautilus" to open');
    expect(problem.message).toContain('Last seen: windows Alacritty "~"');
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(Date.now() - started).toBeLessThan(1_000 + 2 * CONFIG.pollIntervalMs);
  });

  it("aHungHyprctlCannotHoldAWaitPastItsDeadline", async () => {
    const { fake, exec } = setup();
    fake.hang("hyprctl -j layers");
    const started = Date.now();
    const outcome = await exec(
      act.waitFor({ layer: { namespace: "omarchy-menu" }, timeoutMs: 500 }),
    );
    expect(outcome.status).toBe("timeout");
    expect(onlyDiagnostic(outcome).code).toBe("hyprland.wait-timeout");
    const [firstPoll] = fake.calls.filter((call) => call.args.join(" ") === "-j layers");
    expect(firstPoll?.aborted).toBe(true);
    expect((firstPoll?.abortedAt ?? Number.POSITIVE_INFINITY) - started).toBeLessThanOrEqual(500);
    // Failure evidence then retries the hung tool, under its own short cap.
    expect(Date.now() - started).toBeLessThan(500 + 2_000 + 2 * CONFIG.pollIntervalMs);
  });

  it("aHungMonitorLookupCannotHoldAStableWaitPastItsDeadline", async () => {
    const { fake, exec } = setup();
    fake.hang("hyprctl -j monitors");
    const started = Date.now();
    const outcome = await exec(act.waitFor({ stable: { ms: 100 }, timeoutMs: 500 }));
    expect(outcome.status).toBe("timeout");
    const problem = onlyDiagnostic(outcome);
    expect(problem.code).toBe("hyprland.wait-timeout");
    expect(problem.message).toContain("hyprctl -j monitors");
    const [lookup] = fake.calls.filter((call) => call.args.join(" ") === "-j monitors");
    expect(lookup?.aborted).toBe(true);
    expect((lookup?.abortedAt ?? Number.POSITIVE_INFINITY) - started).toBe(500);
    expect(toolCalls(fake, "grim")).toEqual([]);
  });
});

describe("abort and dispose", () => {
  it("anInvocationAbortEndsTheActionPromptlyAndKillsItsTool", async () => {
    const { fake, executor, writes } = setup({ config: { screenshots: "every-action" } });
    fake.hang("hyprctl -j clients");
    const invocation = new AbortController();
    let settled = false;
    const pending = executor
      .execute(act.waitFor({ window: { class: "Nautilus" } }), { signal: invocation.signal })
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(0);
    invocation.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    const outcome = await pending;
    expect(outcome.status).toBe("timeout");
    expect(onlyDiagnostic(outcome).code).toBe("hyprland.invocation-aborted");
    expect(fake.calls.find((call) => call.args.join(" ") === "-j clients")?.aborted).toBe(true);
    expect(writes).toEqual([]);
  });

  it("disposeKillsRunningToolsIsIdempotentAndRefusesLaterActions", async () => {
    const { fake, executor, exec } = setup();
    fake.hang("hyprctl -j clients");
    const pending = executor.execute(act.waitFor({ window: { class: "Nautilus" } }), {
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    const first = executor.dispose?.();
    expect(executor.dispose?.()).toBe(first);
    await first;
    expect(fake.calls.find((call) => call.args.join(" ") === "-j clients")?.aborted).toBe(true);
    const outcome = await pending;
    expect(outcome.status).toBe("failed");
    expect(onlyDiagnostic(outcome).code).toBe("hyprland.disposed");
    const callsBefore = fake.calls.length;
    const later = await exec(act.state());
    expect(later.status).toBe("failed");
    expect(onlyDiagnostic(later).code).toBe("hyprland.disposed");
    expect(fake.calls.length).toBe(callsBefore);
  });
});

describe("evidence", () => {
  it("everyActionLeavesAnAfterScreenshotNamedForWhatItDid", async () => {
    const { writes, exec } = setup({ config: { screenshots: "every-action" } });
    const pressed = anyOutcome.parse(await exec(act.press({ keys: "Super+Space" })));
    const opened = await exec(act.waitFor({ layer: { namespace: "omarchy-menu" } }));
    const shot = await exec(act.screenshot({ screen: "omarchy-menu", label: "Omarchy menu" }));

    expect(writes.map((w) => [w.name, w.format])).toEqual([
      ["001-after-press-super-space", "png"],
      ["002-omarchy-menu", "png"],
      ["003-omarchy-menu", "png"],
    ]);
    expect(writes.map((w) => metaSchema.parse(w.meta))).toEqual([
      { label: "after press Super+Space" },
      {
        label: 'after waitFor the "omarchy-menu" layer to open',
        screen: { kind: "native", name: "omarchy-menu" },
      },
      { label: "Omarchy menu", screen: { kind: "native", name: "omarchy-menu" } },
    ]);
    for (const write of writes) expect(write.bytes.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(pressed.evidence).toEqual([
      {
        kind: "screenshot",
        path: "x/hyprland/001-after-press-super-space.png",
        label: "after press Super+Space",
      },
    ]);
    expect(anyOutcome.parse(opened).evidence).toHaveLength(1);
    expect(shot.raw.captured).toBe(true);
    // Different screens, different pixels: the menu is open in the later two.
    expect(writes[0]?.bytes.equals(writes[2]?.bytes ?? Buffer.alloc(0))).toBe(false);
  });

  it("explicitModeTakesNoAfterActionPicture", async () => {
    const { fake, writes, exec } = setup({ config: { screenshots: "explicit" } });
    await exec(act.press({ keys: "Super+Alt+Space" }));
    expect(writes).toEqual([]);
    expect(toolCalls(fake, "grim")).toEqual([]);
  });

  it("aFailedStepKeepsAScreenshotAndTheClientsSnapshot", async () => {
    const { writes, exec } = setup();
    const outcome = anyOutcome.parse(
      await exec(act.waitFor({ window: { class: "Nautilus" }, timeoutMs: 500 })),
    );
    expect(outcome.status).toBe("timeout");
    expect(writes.map((w) => [w.name, w.format])).toEqual([
      ["001-failure-waitfor", "png"],
      ["002-failure-waitfor-clients", "json"],
    ]);
    const clients = z
      .array(
        z.strictObject({
          address: z.string(),
          mapped: z.boolean(),
          hidden: z.boolean(),
          at: point,
          size: point,
          workspace: z.strictObject({ id: z.number(), name: z.string() }),
          floating: z.boolean(),
          class: z.string(),
          title: z.string(),
          initialClass: z.string(),
          initialTitle: z.string(),
          pid: z.number(),
          xwayland: z.boolean(),
          fullscreen: z.number(),
          focusHistoryID: z.number(),
        }),
      )
      .parse(JSON.parse(writes[1]?.bytes.toString("utf8") ?? "null"));
    expect(clients.map((client) => client.class)).toEqual(["Alacritty"]);
    expect(outcome.evidence).toHaveLength(2);
  });

  it("withoutAnEvidenceWriterNothingIsCapturedAndOneWarningIsGiven", async () => {
    const { fake, exec } = setup({ evidence: false, config: { screenshots: "every-action" } });
    const shot = anyOutcome.parse(await exec(act.screenshot({ screen: "desktop" })));
    expect(shot.status).toBe("completed");
    expect(shot.raw).toEqual({ captured: false });
    expect(shot.diagnostics?.map((d) => [d.severity, d.code])).toEqual([
      ["warning", "hyprland.evidence-unavailable"],
    ]);
    const pressed = anyOutcome.parse(await exec(act.press({ keys: "Escape" })));
    expect(pressed.status).toBe("completed");
    expect(pressed.diagnostics).toBeUndefined();
    expect(toolCalls(fake, "grim")).toEqual([]);
  });
});

describe("environment", () => {
  it("theSessionBusIsPassedWhenSetButNotRequired", async () => {
    const { DBUS_SESSION_BUS_ADDRESS: _bus, ...env } = ENV;
    const { fake, exec } = setup({ env });
    const outcome = await exec(act.state());
    expect(outcome.status).toBe("completed");
    expect(fake.calls.length).toBeGreaterThan(0);
    for (const call of fake.calls) expect(call.env).not.toHaveProperty("DBUS_SESSION_BUS_ADDRESS");
  });

  // A desktop's own variable (Omarchy's OMARCHY_PATH) is the project's to
  // declare: it reaches the tools only then, and is then required like the rest.
  const withOmarchyPath = { envPassthrough: [...CONFIG.envPassthrough, "OMARCHY_PATH"] };

  it("aVariableTheProjectAddsReachesTheTools", async () => {
    const { fake, exec } = setup({ config: withOmarchyPath });
    const outcome = await exec(act.state());
    expect(outcome.status).toBe("completed");
    expect(fake.calls.length).toBeGreaterThan(0);
    for (const call of fake.calls) expect(call.env.OMARCHY_PATH).toBe("/usr/share/omarchy");
  });

  it("aVariableTheProjectAddsFailsTheActionWhenTheSessionLacksIt", async () => {
    const { OMARCHY_PATH: _path, ...env } = ENV;
    const { fake, exec } = setup({ config: withOmarchyPath, env });
    const outcome = await exec(act.state());
    expect(outcome.status).toBe("failed");
    const problem = onlyDiagnostic(outcome);
    expect(problem.code).toBe("hyprland.missing-env");
    expect(problem.message).toMatch(/^OMARCHY_PATH is not set/);
    expect(fake.calls).toEqual([]);
  });

  it("aMissingCompositorVariableFailsNamingItBeforeAnyToolRuns", async () => {
    const { HYPRLAND_INSTANCE_SIGNATURE: _omitted, ...env } = ENV;
    const { fake, exec } = setup({ env });
    const outcome = await exec(act.state());
    expect(outcome.status).toBe("failed");
    const problem = onlyDiagnostic(outcome);
    expect(problem.code).toBe("hyprland.missing-env");
    expect(problem.message).toMatch(/^HYPRLAND_INSTANCE_SIGNATURE is not set/);
    expect(problem.message).toContain("not running inside the Hyprland session");
    expect(fake.calls).toEqual([]);
  });

  // A backend that owns the desktop names it in the session's bindings; the
  // process running Attest may sit in another desktop, or in none.
  const SESSION_DESKTOP = {
    WAYLAND_DISPLAY: "wayland-7",
    XDG_RUNTIME_DIR: "/run/user/2000",
    HYPRLAND_INSTANCE_SIGNATURE: "def456_1700000001_2",
    YDOTOOL_SOCKET: "/run/user/2000/ydotool",
  };

  it("theSessionsDesktopVariablesReachTheToolsWhenTheProcessHasNone", async () => {
    const { fake, exec } = setup({ env: { PATH: "/usr/bin" }, sessionEnv: SESSION_DESKTOP });
    const outcome = await exec(act.state());
    expect(outcome.status).toBe("completed");
    expect(fake.calls.length).toBeGreaterThan(0);
    for (const call of fake.calls)
      expect(call.env).toEqual({ ...SESSION_DESKTOP, PATH: "/usr/bin", LC_CTYPE: "C.UTF-8" });
  });

  it("aSessionsDesktopVariableWinsOverTheProcesssAndTheRestFallBack", async () => {
    const { fake, exec } = setup({
      sessionEnv: { WAYLAND_DISPLAY: "wayland-7", YDOTOOL_SOCKET: "" },
    });
    expect((await exec(act.state())).status).toBe("completed");
    expect(fake.calls.length).toBeGreaterThan(0);
    for (const call of fake.calls) {
      expect(call.env.WAYLAND_DISPLAY).toBe("wayland-7");
      expect(call.env.XDG_RUNTIME_DIR).toBe(ENV.XDG_RUNTIME_DIR);
      // An empty binding names nothing, so the process's value stands.
      expect(call.env.YDOTOOL_SOCKET).toBe(ENV.YDOTOOL_SOCKET);
    }
  });

  it("aSessionBindingOutsideThePassthroughStaysOutOfTheTools", async () => {
    const { fake, exec } = setup({ sessionEnv: { DEPLOY_TOKEN: "s3cr3t" } });
    await exec(act.state());
    expect(fake.calls.length).toBeGreaterThan(0);
    for (const call of fake.calls) expect(call.env).not.toHaveProperty("DEPLOY_TOKEN");
  });

  // ENV sets OMARCHY_PATH, which the default passthrough no longer names.
  it("toolsReceiveOnlyTheCompositorVariablesAndPath", async () => {
    const { fake, exec } = setup({ env: { ...ENV, DEPLOY_TOKEN: "s3cr3t" } });
    await exec(act.state());
    expect(fake.calls.length).toBeGreaterThan(0);
    for (const call of fake.calls)
      expect(Object.keys(call.env).sort()).toEqual([
        "DBUS_SESSION_BUS_ADDRESS",
        "HYPRLAND_INSTANCE_SIGNATURE",
        "LC_CTYPE",
        "PATH",
        "WAYLAND_DISPLAY",
        "XDG_RUNTIME_DIR",
        "YDOTOOL_SOCKET",
      ]);
  });
});

describe("tool wrapper", () => {
  const WRAPPER = "/run/attest/in-desktop";
  type Spawned = { command: string; args: string[]; env: Record<string, string> };

  // The desktop is reachable only through the wrapper: a tool started directly
  // is "not found", as it would be on a machine that is not the desktop.
  function behindWrapper(options: { sessionEnv?: Record<string, string> } = {}) {
    const spawned: Spawned[] = [];
    const made = setup({
      env: { PATH: "/usr/bin" },
      sessionEnv: options.sessionEnv ?? { [TOOL_WRAPPER_ENV]: WRAPPER },
      run: (fake) => (command, args, runOptions) => {
        spawned.push({ command, args: [...args], env: { ...runOptions.env } });
        const [tool, ...rest] = args;
        if (command !== WRAPPER || tool === undefined)
          return Promise.resolve({ code: 127, stdout: Buffer.alloc(0), stderr: "not found" });
        return fake.run(tool, rest, runOptions);
      },
    });
    return { ...made, spawned };
  }

  it("everyToolRunsThroughTheSessionsWrapperWithItsArgvIntact", async () => {
    const { fake, spawned, exec } = behindWrapper();
    const text = 'it\'s "two words" $HOME';
    expect((await exec(act.press({ bind: { description: "Omarchy menu" } }))).status).toBe(
      "completed",
    );
    expect((await exec(act.type(text))).status).toBe("completed");
    expect(spawned.length).toBeGreaterThan(0);
    for (const call of spawned) expect(call.command).toBe(WRAPPER);
    expect(new Set(spawned.map((call) => call.args[0]))).toEqual(
      new Set(["hyprctl", "ydotool", "wtype"]),
    );
    // One argument, unquoted: delivering it is the wrapper's job, not a shell's.
    expect(toolCalls(fake, "wtype")).toEqual([["--", text]]);
  });

  it("theCompositorVariablesAreNotRequiredOfTheProcessBehindAWrapper", async () => {
    const { spawned, exec } = behindWrapper();
    const outcome = outcomeSchema(stateSchema).parse(await exec(act.state()));
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.monitors.length).toBeGreaterThan(0);
    for (const call of spawned) expect(Object.keys(call.env).sort()).toEqual(["LC_CTYPE", "PATH"]);
  });

  it("aScreenshotsBytesComeBackThroughTheWrapper", async () => {
    const { writes, exec } = behindWrapper();
    const shot = anyOutcome.parse(await exec(act.screenshot({ screen: "desktop" })));
    expect(shot.status).toBe("completed");
    expect(shot.raw).toEqual({ captured: true });
    expect(writes).toHaveLength(1);
    expect(writes[0]?.bytes.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  });

  it("theWrapperIsReadFromTheSessionNotTheProcessEnvironment", async () => {
    const { fake, exec } = setup({ env: { ...ENV, [TOOL_WRAPPER_ENV]: WRAPPER } });
    expect((await exec(act.state())).status).toBe("completed");
    expect(fake.calls.length).toBeGreaterThan(0);
    for (const call of fake.calls) expect(call.command).toBe("hyprctl");
  });

  it("anEmptyWrapperBindingMeansNoWrapper", async () => {
    const { exec } = behindWrapper({ sessionEnv: { [TOOL_WRAPPER_ENV]: "" } });
    const outcome = await exec(act.state());
    expect(outcome.status).toBe("failed");
    expect(onlyDiagnostic(outcome).code).toBe("hyprland.missing-env");
  });

  it("aToolTheWrapperCannotRunFailsNamingTheBindingNotItsValue", async () => {
    const { fake, exec } = behindWrapper();
    fake.fail("wtype", { code: 127, stderr: "exec: wtype: not found" });
    const outcome = await exec(act.type("hello"));
    expect(outcome.status).toBe("failed");
    const problem = onlyDiagnostic(outcome);
    expect(problem.code).toBe("hyprland.tool-missing");
    expect(problem.message).toContain(TOOL_WRAPPER_ENV);
    expect(problem.message).toContain("exec: wtype: not found");
    // The value is a session env binding, which evidence masks.
    expect(problem.message).not.toContain(WRAPPER);
  });
});

describe("state and exec", () => {
  it("stateReportsTheDesktopInTheExecutorsOwnShape", async () => {
    const { exec } = setup();
    const outcome = outcomeSchema(stateSchema).parse(await exec(act.state()));
    expect(outcome.status).toBe("completed");
    expect(outcome.raw.clients.map((c) => c.class)).toEqual(["Alacritty"]);
    expect(outcome.raw.activeWindow?.title).toBe("~");
    expect(outcome.raw.layers.map((l) => [l.namespace, l.level])).toEqual([
      ["omarchy-background", 0],
      ["omarchy-bar", 2],
      ["omarchy-bar-mist", 2],
      ["omarchy-dock", 2],
      ["omarchy-notifications", 3],
    ]);
    expect(outcome.raw.monitors.map((m) => [m.name, m.focused])).toEqual([["Virtual-1", true]]);
    expect(outcome.raw.workspace).toEqual({ id: 1, name: "1", monitor: "Virtual-1", windows: 1 });
  });

  it("execStartsAProgramThroughHyprlandAndItsWindowCanBeAwaited", async () => {
    const { fake, exec } = setup();
    const started = await exec(act.exec("omarchy-launch-browser"));
    expect(started.status).toBe("completed");
    expect(toolCalls(fake, "hyprctl")).toContainEqual([
      "dispatch",
      'hl.dsp.exec_cmd("omarchy-launch-browser")',
    ]);
    const opened = await exec(act.waitFor({ window: { class: "chromium", title: "Chromium$" } }));
    expect(opened.status).toBe("completed");
    expect(windowSchema.parse((opened.raw.matched as { window: unknown }).window).title).toBe(
      "New Tab - Chromium",
    );
  });
});

describe("Lua dispatch", () => {
  const awkward = [
    'say "hi"',
    "C:\\path\\to\\",
    "a]]b",
    "a]=]b]==]",
    "ends with ]",
    "\nfirst\r\nsecond\rthird\n",
    "tab\there\u0000nul\u007fdel",
    "1\u00012 digits after an escape",
    "ünïcødé ✓ 🙂",
  ];

  it.each(awkward)("luaStringReadsBackExactly for %j", (text) => {
    const literal = luaString(text);
    expect(decodeLuaString(literal)).toBe(text);
    // Printable only: no newline can split hyprctl's one-line request.
    const controls = [...literal].filter((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
    expect(controls).toEqual([]);
  });

  it("luaStringEscapesQuotesBackslashesAndControlsAsThreeDigitDecimals", () => {
    expect(luaString('a"b\\c\n1')).toBe('"a\\034b\\092c\\0101"');
  });

  it("execHandsHyprlandTheExactCommandWhateverItContains", async () => {
    const { fake, exec } = setup();
    const command = `sh -c 'printf "%s\\n" "]]" ]=]'\necho done`;
    const outcome = await exec(act.exec(command));
    expect(outcome.status).toBe("completed");
    expect(fake.executed).toEqual([command]);
  });

  it("aDispatchThatDoesNotAnswerOkFailsWithHyprlandsText", async () => {
    const fake = new FakeCompositor();
    const error = `error: 3 [string "return hl.dispatch(hl.dsp.nope())"]:1: attempt to call a nil value`;
    fake.refuseDispatch(error);
    const { exec } = setup({ fake });
    for (const action of [act.exec("true"), act.click({ x: 10, y: 20 })]) {
      const outcome = await exec(action);
      expect(outcome.status).toBe("failed");
      const problem = onlyDiagnostic(outcome);
      expect(problem.code).toBe("hyprland.dispatch-refused");
      expect(problem.message).toContain(JSON.stringify(error));
    }
    expect(toolCalls(fake, "ydotool")).toEqual([]);
  });
});

describe("tool failures", () => {
  it("aFailedCommandIsShownAsWrittenSoAQuotedSecretStaysMaskable", async () => {
    // Evidence masks a secret by its own spelling; Lua's \034 for a quote is
    // not one, so a diagnostic that echoed the escaped command would publish it.
    const command = String.raw`login --password "Vio\let8Sky"`;
    const refused = new FakeCompositor();
    refused.refuseDispatch("error: no");
    const failed = new FakeCompositor();
    failed.fail("hyprctl", { code: 1, stderr: "boom" });
    for (const [fake, code] of [
      [refused, "hyprland.dispatch-refused"],
      [failed, "hyprland.tool-failed"],
    ] as const) {
      const { exec } = setup({ fake });
      const outcome = await exec(act.exec(command));
      expect(outcome.status).toBe("failed");
      const problem = onlyDiagnostic(outcome);
      expect(problem.code).toBe(code);
      expect(problem.message).toContain(command);
      expect(problem.message).not.toMatch(/\\0(34|92)/);
    }
  });

  it("ydotoolWithoutItsDaemonFailsNamingTheDaemon", async () => {
    const { fake, exec } = setup();
    fake.fail("ydotool", {
      code: 2,
      stderr: "failed to connect socket `/run/user/1000/.ydotool_socket'",
    });
    const outcome = await exec(act.press({ keys: "Escape" }));
    expect(outcome.status).toBe("failed");
    const problem = onlyDiagnostic(outcome);
    expect(problem.code).toBe("hyprland.tool-failed");
    expect(problem.message).toContain("ydotoold");
  });

  it("aMissingToolFailsNamingWhereItComesFrom", async () => {
    const { fake, exec } = setup();
    fake.fail("wtype", { code: 127, stderr: "wtype: command not found" });
    const outcome = await exec(act.type("hello"));
    expect(outcome.status).toBe("failed");
    const problem = onlyDiagnostic(outcome);
    expect(problem.code).toBe("hyprland.tool-missing");
    expect(problem.message).toContain("Install it in the image the session runs in");
    expect(problem.message).toContain("the distribution's wtype package");
    // Distro-neutral: the executor is not tied to Arch or to one VM image.
    expect(problem.message).not.toMatch(/pacman|Omarchy/);
  });
});
