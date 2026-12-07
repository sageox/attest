import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { shuruProviderWithLauncher } from "../../../src/backends/shuru/provider.js";
// Imported from the module, not the entry point: `stageSession` is not published.
import {
  GUEST_FRAMEWORK_API_DEPENDENCIES,
  stageSession,
} from "../../../src/backends/shuru/staging.js";
import { parseRuntimeEnvelope } from "../../../src/contracts/index.js";
import { ATTEST_VERSION, type SessionFile, generateBundle } from "../../../src/index.js";
import {
  type ExecutorPackage,
  collectExecutorPackages,
  resolveBundleSessionFiles,
} from "../../../src/runtime/index.js";
import {
  ECHO_DRIVER_SOURCE,
  ECHO_EXPORT,
  ECHO_PACKAGE,
  fixtureProject,
} from "../../helpers/executor-package-fixture.js";
import { DAEMON_ENTRY_REL, hostProcessLauncher } from "./host-process-launcher.js";
import { repoRoot } from "./tier1.js";

const tmpDirs: string[] = [];
const children: ChildProcess[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});
afterAll(() => {
  for (const fn of cleanups.splice(0)) fn();
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const track = (dir: string): void => {
  tmpDirs.push(dir);
};
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  track(dir);
  return dir;
}

/** A project's bundle with the echo driver and the echo executor package, plus that package as content. */
function projectSession(version?: string): {
  files: SessionFile[];
  executorPackages: ExecutorPackage[];
} {
  const project = fixtureProject(track, version === undefined ? {} : { version });
  const bundleDir = freshDir("attest-package-bundle-");
  const installed = JSON.parse(
    readFileSync(
      join(project.dir, "node_modules", ...ECHO_PACKAGE.split("/"), "package.json"),
      "utf8",
    ),
  ) as { version: string };
  const { manifest } = generateBundle({
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
    drivers: [{ surface: "svc", module: "echo", sourceUrl: ECHO_DRIVER_SOURCE }],
    executors: [
      {
        id: "echo",
        exportName: ECHO_EXPORT,
        config: { greeting: "hello" },
        evidence: {},
        package: { name: ECHO_PACKAGE, version: installed.version },
      },
    ],
  });
  return {
    files: resolveBundleSessionFiles(bundleDir),
    executorPackages: collectExecutorPackages(manifest, project.appDir),
  };
}

function stage(
  stagingRoot: string,
  sessionId: string,
  executorPackages: readonly ExecutorPackage[],
  files: readonly SessionFile[] = projectSession().files,
) {
  const staged = stageSession({
    sessionId,
    files,
    stagingRoot,
    sessionDir: "/attest/session",
    descriptorFilename: "session.json",
    ...(executorPackages.length > 0 ? { executorPackages } : {}),
  });
  cleanups.push(() => staged.cleanup());
  return staged;
}

function filesUnder(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(dir, child));
    else out.push(child);
  }
  return out;
}

const distBuilt = existsSync(join(repoRoot, "dist", DAEMON_ENTRY_REL));
const skipReason = distBuilt ? null : "dist/ is not built (run `pnpm build`)";

describe.runIf(skipReason !== null)("executor package staging is not testable here", () => {
  it(`skipped: ${skipReason}`, () => {
    expect(skipReason).toBeTruthy();
  });
});

describe.skipIf(skipReason !== null)(
  "staging declared executor packages into the session runtime",
  () => {
    it("stagesThePackageWithItsDependencyButNotItsOptionalNativeOrItsTypes", () => {
      const { executorPackages, files } = projectSession();
      const staged = stage(freshDir("shuru-pkg-"), "pkg-layout", executorPackages, files);
      const pkgDir = join(staged.runtimeDir, "node_modules", ...ECHO_PACKAGE.split("/"));

      expect(filesUnder(pkgDir).sort()).toEqual([
        "index.js",
        "node_modules/echo-dep/index.js",
        "node_modules/echo-dep/package.json",
        "package.json",
      ]);
      expect(
        filesUnder(join(staged.runtimeDir, "node_modules")).some((f) => f.includes("echo-native")),
      ).toBe(false);
    });

    it("satisfiesThePackagesFrameworkPeerWithTheRuntimeItselfNeverASecondCopy", () => {
      const { executorPackages, files } = projectSession();
      const staged = stage(freshDir("shuru-pkg-"), "pkg-alias", executorPackages, files);
      const alias = join(staged.runtimeDir, "node_modules", "@sageox", "attest");

      const manifest = z
        .strictObject({
          name: z.literal("@sageox/attest"),
          version: z.string(),
          type: z.literal("module"),
          exports: z.strictObject({ ".": z.literal("./index.js") }),
        })
        .parse(JSON.parse(readFileSync(join(alias, "package.json"), "utf8")));
      expect(manifest.version).toBe(ATTEST_VERSION);
      expect(filesUnder(alias).sort()).toEqual(["index.js", "package.json"]);
      // The re-export lands on the runtime's own root entry.
      expect(existsSync(join(alias, "..", "..", "..", "index.js"))).toBe(true);
      for (const dep of GUEST_FRAMEWORK_API_DEPENDENCIES) {
        expect(
          existsSync(join(staged.runtimeDir, "node_modules", ...dep.split("/"), "package.json")),
        ).toBe(true);
      }
    });

    it("leavesARuntimeWithoutPackagesAsLeanAsBefore: no alias, no framework-API closure", () => {
      const staged = stage(freshDir("shuru-pkg-"), "pkg-none", []);
      const modules = join(staged.runtimeDir, "node_modules");
      expect(existsSync(join(modules, "@sageox", "attest"))).toBe(false);
      for (const dep of GUEST_FRAMEWORK_API_DEPENDENCIES) {
        expect(existsSync(join(modules, ...dep.split("/")))).toBe(false);
      }
    });

    it("keysTheSharedRuntimeByPackageContent: one runtime per install, reused within it", () => {
      const root = freshDir("shuru-pkg-key-");
      const at123 = projectSession();
      const first = stage(root, "pkg-a", at123.executorPackages, at123.files);
      const again = stage(root, "pkg-b", at123.executorPackages, at123.files);
      const at124 = projectSession("1.2.4");
      const bumped = stage(root, "pkg-c", at124.executorPackages, at124.files);
      const none = stage(root, "pkg-d", []);

      expect(again.runtimeDir).toBe(first.runtimeDir);
      expect(bumped.runtimeDir).not.toBe(first.runtimeDir);
      expect(none.runtimeDir).not.toBe(first.runtimeDir);
      const stagedVersion = (dir: string) =>
        (
          JSON.parse(
            readFileSync(
              join(dir, "node_modules", ...ECHO_PACKAGE.split("/"), "package.json"),
              "utf8",
            ),
          ) as { version: string }
        ).version;
      expect(stagedVersion(first.runtimeDir)).toBe("1.2.3");
      expect(stagedVersion(bumped.runtimeDir)).toBe("1.2.4");
    });

    it("refusesAPackageFilePathThatLeavesThePackage: content crossed the seam, so it is checked", () => {
      const root = freshDir("shuru-pkg-escape-");
      const hostile: ExecutorPackage[] = [
        {
          name: "@acme/attest-hostile",
          version: "1.0.0",
          files: [
            { path: "package.json", content: { kind: "text", text: "{}" } },
            { path: "../../escape.js", content: { kind: "text", text: "pwned" } },
          ],
        },
      ];
      expect(() => stage(root, "pkg-escape", hostile)).toThrow(/not a normalized relative path/);
      expect(
        readdirSync(root, { recursive: true }).some((name) => String(name).endsWith("escape.js")),
      ).toBe(false);
    });

    it("refusesAPackageThatWouldLandOnOneTheRuntimeStagesForItself", () => {
      const shadow: ExecutorPackage[] = [
        {
          name: "zod",
          version: "0.0.1",
          files: [{ path: "package.json", content: { kind: "text", text: "{}" } }],
        },
      ];
      expect(() => stage(freshDir("shuru-pkg-shadow-"), "pkg-shadow", shadow)).toThrow(
        /collides with a package the session runtime stages for itself/,
      );
    });
  },
);

// What the package's factory returns, through the driver verb, as JSON.
const echoResultSchema = z.strictObject({
  echoed: z.strictObject({ text: z.string() }),
  greeting: z.string(),
  dependency: z.string(),
  framework: z.string(),
  optional: z.enum(["loaded", "absent"]),
});

describe.skipIf(skipReason !== null)("a staged executor package in the real daemon", () => {
  function provider(beforeLaunch?: (guestPath: (path: string) => string) => void) {
    return shuruProviderWithLauncher(
      {
        stagingRoot: freshDir("shuru-pkg-boot-"),
        // Generous: the daemon imports the framework's whole public entry for
        // the package, on a machine that may be heavily loaded.
        bootTimeoutMs: 90_000,
        // A host process has no /etc/attest/base-release.
        requireCurrentBaseImage: false,
      },
      hostProcessLauncher({ children, ...(beforeLaunch ? { beforeLaunch } : {}) }),
    );
  }

  it("importsTheDeclaredPackageByNameWithItsDependencyAndTheRuntimeAsItsFramework", async () => {
    const { files, executorPackages } = projectSession();
    const session = await provider().provision({
      sessionId: "pkg-boot",
      persona: "shopper",
      baseUrl: "http://sut.invalid:3000",
      allowHosts: [],
      files,
      executorPackages,
    });
    try {
      const envelope = parseRuntimeEnvelope(
        await session.client.invoke(
          { surface: "svc", module: "echo", verb: "echo" },
          { text: "hi" },
        ),
      );
      expect(envelope.status).toBe("completed");
      expect(echoResultSchema.parse(envelope.data)).toEqual({
        echoed: { text: "hi" },
        greeting: "hello",
        dependency: "echo-dep@1.0.0",
        framework: ATTEST_VERSION,
        // Installed on the host, never staged: the package falls back.
        optional: "absent",
      });
    } finally {
      await session.teardown();
    }
  }, 120_000);

  it("refusesToBootWhenTheStagedVersionIsNotTheManifests", async () => {
    const { files, executorPackages } = projectSession();
    const failure = await provider((guestPath) => {
      const manifestPath = guestPath(`/attest/runtime/node_modules/${ECHO_PACKAGE}/package.json`);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: "6.6.6" }));
    })
      .provision({
        sessionId: "pkg-boot-mismatch",
        persona: "shopper",
        baseUrl: "http://sut.invalid:3000",
        allowHosts: [],
        files,
        executorPackages,
      })
      .catch((err: Error) => err);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain(`${ECHO_PACKAGE}@1.2.3`);
    expect(message).toContain(`${ECHO_PACKAGE}@6.6.6`);
  }, 120_000);
});
