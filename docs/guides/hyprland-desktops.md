# Hyprland desktops

Test a [Hyprland](https://hypr.land) desktop the way a person uses it: real key chords, typed text and clicks in, the compositor's state and screenshots out.

`hyprland` is a built-in [executor](glossary.md#executor), shipped inside `@sageox/attest` behind its own entry point.

```ts
import { hyprlandExecutor } from "@sageox/attest/executors/hyprland";

app.registerExecutor(hyprlandExecutor);
```

A driver dispatches typed action literals and imports types only, from the same entry point:

```ts
import type { VerbContext } from "@sageox/attest";
import type { HyprlandPressAction } from "@sageox/attest/executors/hyprland";

export const verbs = {
  async openLauncher(ctx: VerbContext) {
    const press: HyprlandPressAction = {
      executor: "hyprland",
      kind: "press",
      payload: { bind: { description: "App launcher" } },
    };
    await ctx.dispatch(press);
  },
};
```

## Where the tools run

The tools below reach the compositor through the desktop session's own sockets, so they must run inside the desktop being driven. There are two ways to arrange that:

| Setup | How the tools reach the desktop |
|---|---|
| The session runs inside the desktop | Directly: the executor starts each tool itself, with the variables below |
| The session runs elsewhere (the host of a VM, another user, a container) | Through a tool wrapper the session names in `ATTEST_HYPRLAND_TOOL_WRAPPER` |

Core ships no backend that does either yet (the Shuru backend runs sessions in a headless VM), so a project supplies its own session backend. A working setup of the second kind runs Attest on the host, boots a throwaway VM for each session, and uses an `ssh` script into that VM's desktop session as the wrapper.

### The tool wrapper

When a session's environment has `ATTEST_HYPRLAND_TOOL_WRAPPER` naming the path of one executable, the executor runs every tool as `<wrapper> <tool> <args...>` instead of starting it directly.

| The wrapper must | Detail |
|---|---|
| Run the argv it is given inside the desktop session | With the variables under [What the session needs](#what-the-session-needs) set there; the executor no longer requires them of its own process |
| Deliver each argument intact | Typed text arrives as one argument with its spaces and quotes; a wrapper that goes through a remote shell must quote for it |
| Relay stdout unchanged, stderr, and the exit code | A screenshot is `grim`'s PNG on stdout; exit `127` means the tool was not found |
| Stop when it is killed | A timed-out tool is killed with `SIGKILL` |

It is read from the session's own environment (what the session backend passes as the session's `env`), never from the environment of the process running Attest. Sessions that share one process can therefore each name a different wrapper, and each drive a different desktop. Unset or empty, nothing changes.

## What the session needs

| Need | Detail |
|---|---|
| Hyprland | 0.57 or newer, with the Lua dispatcher (`hl.dsp.*`); older releases are not supported |
| `hyprctl` | Ships with Hyprland; reads state and binds, runs dispatchers |
| `ydotool`, with `ydotoold` running | Key chords and clicks, as a physical keyboard and mouse |
| `wtype` | Typed text, independent of the keyboard layout |
| `grim` | Screenshots |
| Required variables | `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR`, `HYPRLAND_INSTANCE_SIGNATURE`, `YDOTOOL_SOCKET` (behind a [tool wrapper](#the-tool-wrapper), the wrapper sets them) |
| Passed when set | `DBUS_SESSION_BUS_ADDRESS`, plus `PATH` and the locale |

Turn off key repeat on a desktop used only for testing (`repeat_rate = 0` under `input`). Omarchy repeats a key held for 250 ms, and a busy host can deliver the release later than that, so typed text arrives as `SSSaaa`.

Each variable is taken from the session's own environment (what the session backend passes as the session's `env`) when it is set there, and otherwise from the environment of the process running Attest. A backend can therefore point each session at its own desktop. The tools receive those variables and nothing else from either environment. A desktop whose own commands need more adds them in the registration, and each one added is then required:

```ts
app.registerExecutor(hyprlandExecutor, {
  envPassthrough: [...hyprlandExecutor.defaults.envPassthrough, "OMARCHY_PATH"],
});
```

## Publish it beside your other platforms

Start the run with `--run-device linux --run-device-name "Omarchy 4.6.0"`. The same suite's macOS and Windows runs then show [side by side with it](publishing.md#one-suite-on-several-platforms).

## Actions

| Action | Payload | Returns |
|---|---|---|
| `press` | `keys: "Super+Alt+Space"`, or `bind: { description }` | `{ chord, state }` |
| `type` | `text` | `{ state }` |
| `click` | `x, y`, or `window: { class?, title? }` (its center) | `{ x, y, state }` |
| `waitFor` | one of `window`, `layer: { namespace }` (each may set `gone: true`), `stable: { ms }`; `timeoutMs?` | `{ matched, state }` |
| `state` | `{}` | `{ clients, activeWindow, layers, monitors, workspace }` |
| `screenshot` | `label?`, `screen?` | `{ captured }` |
| `exec` | `command` (setup only) | `{ state }` |

`click` with a `window` focuses that window first, which shows its workspace, and raises it above other floating windows, so the click lands on it. A tiled window whose center lies under a floating window cannot be uncovered that way: the step fails with `hyprland.window-covered` and nothing is clicked. A layer over the window (an open menu) is not detected, and takes the click. `click` with `x, y` clicks whatever is at that point.

`bind: { description }` presses the chord of the global keybinding with exactly that description, so a step survives the desktop moving the chord. When none matches, the step fails listing the nearest descriptions.

## Evidence

- Every action but `screenshot` leaves a screenshot labelled for what it did (`after press Super+Alt+Space`). Set `screenshots: "explicit"` to keep only the ones a driver asks for.
- A failed or timed-out action leaves a screenshot and the `hyprctl -j clients` JSON.
- A screenshot given a `screen` name is placed in the published run map under that name.

<details><summary>Config, and working on the executor</summary>

| Config | Default | Meaning |
|---|---|---|
| `pollIntervalMs` | `100` | How often a wait asks `hyprctl` or `grim` |
| `defaultTimeoutMs` | `15000` | A wait's deadline, and the cap on any one tool |
| `screenshots` | `"every-action"` | Or `"explicit"`: only `screenshot` captures |
| `envPassthrough` | the five variables above | The environment the tools receive, with `PATH` and the locale |
| `output` | the focused monitor | The output `grim` captures |

- **Code:** `src/executors/hyprland/`. `index.ts` registers it, `factory.ts` is the session factory, `types.ts` is the wire contract.
- **Tests:** `tests/executors/hyprland/` runs against an in-memory desktop (`fake-compositor.ts`) on a fake clock, so no Hyprland is needed.
- **Why it is in core for now:** see [the executor catalog](runner-catalog.md#built-in-executors).

</details>
