import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { DeviceProfileName } from "../../src/contracts/device-profile.js";
import { type DaemonClient, type VerbContext, createDaemonSession } from "../../src/index.js";
import { makeManifest, makeModules } from "./harness.js";

const dirs: string[] = [];
const daemons: DaemonClient[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// One daemon per device: a session is one persona on one device.
async function daemonOn(device: DeviceProfileName | undefined): Promise<DaemonClient> {
  const dir = mkdtempSync(join(tmpdir(), "attest-device-verbs-"));
  dirs.push(dir);
  const daemon = await createDaemonSession({
    sessionId: `s-${device ?? "none"}`,
    manifest: makeManifest([]),
    modules: makeModules(
      {},
      {
        surface: "web",
        module: "list",
        verbs: {
          // one path for every device
          async whereAmI(ctx: VerbContext) {
            return { device: ctx.device ?? null };
          },
          // a menu on a desktop, a sheet on a phone
          remove: {
            async desktop() {
              return { path: "menu" };
            },
            async phone() {
              return { path: "sheet" };
            },
          },
          // only the desktop has a path
          export: {
            async desktop() {
              return { path: "toolbar" };
            },
          },
        },
      },
    ),
    artifactsDir: dir,
    scenarioName: "Delete the list",
    ...(device !== undefined ? { device } : {}),
  });
  daemons.push(daemon);
  return daemon;
}

const at = (verb: string) => ({ surface: "web", module: "list", verb });

describe("ctx.device and per-device verbs", () => {
  it("handsAFunctionVerbTheSessionsDevice", async () => {
    for (const device of ["desktop", "phone"] as const) {
      const envelope = await (await daemonOn(device)).invoke(at("whereAmI"));
      expect(envelope.status).toBe("completed");
      expect(envelope.data).toEqual({ device });
    }
  });

  it("leavesCtxDeviceUndefinedWhenTheSessionHasNoDevice", async () => {
    const envelope = await (await daemonOn(undefined)).invoke(at("whereAmI"));
    expect(envelope.data).toEqual({ device: null });
  });

  it("routesAnObjectVerbToTheKeyOfTheSessionsDevice", async () => {
    expect((await (await daemonOn("desktop")).invoke(at("remove"))).data).toEqual({ path: "menu" });
    expect((await (await daemonOn("phone")).invoke(at("remove"))).data).toEqual({ path: "sheet" });
  });

  it("failsWithNoPathNamingVerbDeviceAndScenarioWhenTheKeyIsMissingAndNeverFallsBack", async () => {
    const envelope = await (await daemonOn("phone")).invoke(at("export"));
    expect(envelope.status).toBe("failed");
    expect(envelope.data).toBeNull();
    const [diagnostic] = envelope.diagnostics;
    expect(diagnostic?.code).toBe("attest.device.no-path");
    expect(diagnostic?.message).toContain("web/list/export");
    expect(diagnostic?.message).toContain("phone");
    expect(diagnostic?.message).toContain("Delete the list");
    expect(diagnostic?.message).toContain("desktop");
  });

  it("runsTheDesktopPathOnEveryDesktopSizeWithoutAKeyOfItsOwn", async () => {
    for (const device of ["laptop", "desktop-large"] as const) {
      expect((await (await daemonOn(device)).invoke(at("export"))).data).toEqual({
        path: "toolbar",
      });
    }
  });

  it("prefersADesktopSizesOwnKeyOverTheDesktopPath", async () => {
    const dir = mkdtempSync(join(tmpdir(), "attest-device-verbs-"));
    dirs.push(dir);
    const daemon = await createDaemonSession({
      sessionId: "s-laptop-own",
      manifest: makeManifest([]),
      modules: makeModules(
        {},
        {
          surface: "web",
          module: "list",
          verbs: {
            // the laptop's narrower layout folds the toolbar into a menu
            export: {
              async desktop() {
                return { path: "toolbar" };
              },
              async laptop() {
                return { path: "overflow menu" };
              },
            },
          },
        },
      ),
      artifactsDir: dir,
      scenarioName: "Export the list",
      device: "laptop",
    });
    daemons.push(daemon);
    expect((await daemon.invoke(at("export"))).data).toEqual({ path: "overflow menu" });
  });

  it("failsAnObjectVerbWhenTheSessionHasNoDeviceAtAll", async () => {
    const envelope = await (await daemonOn(undefined)).invoke(at("remove"));
    expect(envelope.status).toBe("failed");
    expect(envelope.diagnostics[0]?.code).toBe("attest.device.no-path");
    expect(envelope.diagnostics[0]?.message).toMatch(/no device/);
  });
});
