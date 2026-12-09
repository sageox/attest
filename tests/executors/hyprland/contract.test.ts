// What the fake desktop cannot show: the real process runner, the session
// daemon binding the built-in, and the host-side registration. Real timers.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { spawnCommand } from "../../../src/executors/hyprland/factory.js";
import {
  createHyprlandExecutor,
  hyprlandConfigSchema,
  hyprlandExecutor,
} from "../../../src/executors/hyprland/index.js";
import * as packageRoot from "../../../src/index.js";
import { runtimeProvidedFactory } from "../../../src/runtime/runtime-executors.js";
import { makeManifest, makeModules } from "../../runtime/harness.js";

const dirs: string[] = [];
const freshDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const { createDaemonSession, generateBundle, loadBundle, readBundleManifest } = packageRoot;

describe("spawnCommand", () => {
  it("killsTheChildWhenTheSignalAbortsAndSettlesOnlyOnceItIsGone", async () => {
    const pidFile = join(freshDir("hyprland-runner-"), "pid");
    const controller = new AbortController();
    const running = spawnCommand(
      process.execPath,
      [
        "-e",
        "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1e9)",
        pidFile,
      ],
      { signal: controller.signal, env: { PATH: process.env.PATH ?? "" } },
    );
    // Waits on a condition (the child has started), not on a timer.
    while (!existsSync(pidFile) || readFileSync(pidFile, "utf8") === "")
      await new Promise((resolve) => setImmediate(resolve));
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(alive(pid)).toBe(true);
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
    expect(alive(pid)).toBe(false);
  });

  it("reportsAMissingBinaryAsExit127", async () => {
    const result = await spawnCommand("attest-no-such-tool", [], {
      signal: new AbortController().signal,
      env: { PATH: "/nonexistent" },
    });
    expect(result.code).toBe(127);
    expect(result.stderr).toContain("attest-no-such-tool");
  });

  it("returnsStdoutAsBytes", async () => {
    const result = await spawnCommand(
      process.execPath,
      ["-e", "process.stdout.write(Buffer.from([0x89, 0x50, 0x4e, 0x47]))"],
      { signal: new AbortController().signal, env: {} },
    );
    expect(result.code).toBe(0);
    expect([...result.stdout]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
});

// What a verb hands back after dispatching `state`, parsed strictly.
const dispatchedSchema = z.strictObject({
  status: z.enum(["completed", "failed", "timeout"]),
  codes: z.array(z.string()),
});

describe("session runtime", () => {
  it("isSuppliedByTheSessionRuntimeUnderItsExportName", () => {
    expect(hyprlandExecutor.id).toBe("hyprland");
    expect(hyprlandExecutor.runtime).toEqual({
      module: "@sageox/attest",
      exportName: "createHyprlandExecutor",
    });
    // The daemon binds a built-in from its own table, never by importing a package.
    expect(runtimeProvidedFactory(hyprlandExecutor.runtime)).toBe(createHyprlandExecutor);
    // The entry point's own specifier names the same runtime.
    expect(
      runtimeProvidedFactory({
        module: "@sageox/attest/executors/hyprland",
        exportName: "createHyprlandExecutor",
      }),
    ).toBe(createHyprlandExecutor);
  });

  it("aSessionDaemonBindsTheBuiltInFromABundleThatCarriesOnlyItsDeclaration", async () => {
    const bundleDir = freshDir("hyprland-bundle-");
    // A variable no machine sets, so the first action fails on this executor's
    // own environment check before any tool runs, wherever the suite runs
    // (a developer's Hyprland session included).
    const unset = "ATTEST_TEST_HYPRLAND_NEVER_SET";
    generateBundle({
      bundleDir,
      acceptanceRoot: "acceptance",
      envAllowlist: [],
      networkAllowlist: [],
      drivers: [],
      executors: [
        {
          id: "hyprland",
          exportName: hyprlandExecutor.runtime.exportName,
          runtimeModule: hyprlandExecutor.runtime.module,
          config: { ...hyprlandExecutor.defaults, envPassthrough: [unset] },
          evidence: hyprlandExecutor.evidence,
        },
      ],
    });
    const manifest = readBundleManifest(bundleDir);
    expect(manifest.executors.map((entry) => entry.runtime)).toEqual([hyprlandExecutor.runtime]);
    const loaded = await loadBundle(bundleDir, manifest);
    // The bundle has no factory of its own: only the daemon's table can bind it.
    expect(loaded.executorFactories.has("hyprland")).toBe(false);

    const daemon = await createDaemonSession({
      sessionId: "sid_hyprland",
      manifest,
      modules: {
        ...makeModules(
          {},
          {
            surface: "desktop",
            module: "desktop",
            verbs: {
              async state(ctx) {
                const outcome = await ctx.dispatch({
                  executor: "hyprland",
                  kind: "state",
                  payload: {},
                });
                return {
                  status: outcome.status,
                  codes: (outcome.diagnostics ?? []).map((d) => d.code),
                };
              },
            },
          },
        ),
        executorFactories: loaded.executorFactories,
      },
      artifactsDir: freshDir("hyprland-artifacts-"),
    });
    try {
      const envelope = await daemon.invoke({
        surface: "desktop",
        module: "desktop",
        verb: "state",
      });
      // Only the hyprland factory answers `state` with this refusal.
      expect(dispatchedSchema.parse(envelope.data)).toEqual({
        status: "failed",
        codes: ["hyprland.missing-env"],
      });
    } finally {
      await daemon.dispose();
    }
  });

  it("aDeclarationNamingAnExportTheRuntimeLacksFailsAtBoot", async () => {
    // A real export of the factory module, but not one the daemon's table holds:
    // the table is the allowlist, not the module's export list.
    const booting = createDaemonSession({
      sessionId: "sid_hyprland",
      manifest: makeManifest([
        {
          id: "hyprland",
          runtime: { module: "@sageox/attest", exportName: "createHyprlandExecutorWith" },
        },
      ]),
      modules: { executorFactories: new Map(), driverModules: [] },
      artifactsDir: freshDir("hyprland-artifacts-"),
    });
    await expect(booting).rejects.toMatchObject({
      name: "AttestError",
      diagnostics: [{ code: "attest.runtime.missing-executor-factory" }],
    });
  });
});

describe("registration", () => {
  it("thePackageRootExportsNeitherTheExecutorNorItsFactory", () => {
    // Experimental: reachable only through `@sageox/attest/executors/hyprland`.
    expect(Object.keys(packageRoot).filter((name) => /hyprland/i.test(name))).toEqual([]);
  });

  // A desktop's own variables (Omarchy's OMARCHY_PATH) are the project's to add.
  it("defaultsArePlainJsonWithTheCompositorVariablesAndNoDesktopSpecificOnes", () => {
    expect(hyprlandExecutor.defaults).toEqual({
      pollIntervalMs: 100,
      defaultTimeoutMs: 15_000,
      screenshots: "every-action",
      envPassthrough: [
        "WAYLAND_DISPLAY",
        "XDG_RUNTIME_DIR",
        "HYPRLAND_INSTANCE_SIGNATURE",
        "YDOTOOL_SOCKET",
        "DBUS_SESSION_BUS_ADDRESS",
      ],
    });
  });

  it("configSchemaRejectsUnknownFieldsAndOutOfRangeValues", () => {
    expect(hyprlandConfigSchema.safeParse({ pollIntervalMs: 1 }).success).toBe(false);
    expect(hyprlandConfigSchema.safeParse({ screenshots: "always" }).success).toBe(false);
    expect(hyprlandConfigSchema.safeParse({ envPassthrough: ["NOT A NAME"] }).success).toBe(false);
    expect(hyprlandConfigSchema.safeParse({ outptu: "DP-1" }).success).toBe(false);
    expect(hyprlandConfigSchema.parse({ output: "DP-1" }).output).toBe("DP-1");
  });

  it("actionConstructorsRefuseWhatTheExecutorWouldRefuse", () => {
    const { actions } = hyprlandExecutor;
    expect(actions.press({ bind: { description: "Omarchy menu" } })).toEqual({
      executor: "hyprland",
      kind: "press",
      payload: { bind: { description: "Omarchy menu" } },
    });
    // The pre-0.57 lookup by command is refused, not silently ignored.
    expect(() => actions.press({ bind: { runs: "omarchy-menu" } } as never)).toThrow(/description/);
    expect(() => actions.press({ keys: "Super++Space" })).toThrow(/empty key/);
    expect(() =>
      actions.waitFor({ window: { class: "x" }, layer: { namespace: "omarchy-menu" } } as never),
    ).toThrow(/exactly one of "window", "layer" or "stable"/);
    expect(() => actions.waitFor({ window: { title: ".*" } })).toThrow(/any window/);
    expect(() => actions.screenshot({ screen: "Omarchy Menu" })).toThrow(/kebab-case/);
  });
});
