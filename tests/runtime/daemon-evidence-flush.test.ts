import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type BundleModules,
  type CallAddress,
  type ProjectBundleManifest,
  createDaemonSession,
} from "../../src/index.js";
import type { AnyExecutorFactory } from "../../src/runtime/bundle-modules.js";
import type { SubprocessSessionResource } from "../../src/runtime/resources.js";
import { makeExecutor, makeManifest, makeModules } from "./harness.js";

// Counts deferrals so the test can prove the race was armed: a runner writing
// via URL or FileHandle would bypass the string-path filter and pass while
// testing nothing.
const raceState = vi.hoisted(() => ({ deferredSubprocWrites: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // Defers only subprocess-log writes, by one macrotask: enough to lose the
    // race against an envelope that does not drain the write first.
    writeFile: (async (file, data, options) => {
      if (typeof file === "string" && file.includes(`${sep}subproc${sep}`)) {
        raceState.deferredSubprocWrites += 1;
        await new Promise((resolve) => setImmediate(resolve));
      }
      return actual.writeFile(file, data, options);
    }) as typeof actual.writeFile,
  };
});

const RUN: CallAddress = { surface: "cli", module: "shell", verb: "run" };

const SENTINEL = "flush-barrier-sentinel";

function shellModules(): BundleModules {
  const factory: AnyExecutorFactory = makeExecutor("shell", async (_action, resources) => {
    const sub = resources.require("subprocess") as SubprocessSessionResource;
    const result = await sub.run({
      command: process.execPath,
      args: ["-e", `process.stdout.write("${SENTINEL}")`],
      tag: "flush-race",
    });
    return { exitCode: result.exitCode };
  });
  return makeModules(
    { shell: factory },
    {
      surface: "cli",
      module: "shell",
      verbs: {
        async run(ctx) {
          const outcome = await ctx.dispatch({ executor: "shell", kind: "exec", payload: {} });
          return outcome.raw;
        },
      },
    },
  );
}

const manifest: ProjectBundleManifest = makeManifest([{ id: "shell" }]);

const tmpDirs: string[] = [];
function artifactsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-flush-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("subprocess log flush barrier (invoke envelope implies evidence listable)", () => {
  it("invokeResolvesOnlyAfterTheDelayedSubprocLogIsListableAndReadable", async () => {
    const daemon = await createDaemonSession({
      sessionId: "sess-flush",
      manifest,
      modules: shellModules(),
      artifactsDir: artifactsDir(),
    });
    try {
      const envelope = await daemon.invoke(RUN);
      expect(envelope.status).toBe("completed");
      expect(raceState.deferredSubprocWrites).toBeGreaterThanOrEqual(1);
      expect(envelope.diagnostics.map((d) => d.code)).not.toContain(
        "attest.runtime.evidence-flush-capped",
      );

      // No waitFor or poll: the listing taken synchronously after invoke must
      // already carry the invocation's log.
      const logs = daemon.artifacts().filter((a) => a.kind === "subproc-log");
      expect(logs).toHaveLength(1);
      const first = logs[0];
      if (first === undefined) throw new Error("unreachable: length asserted above");

      const bytes = new TextDecoder().decode(await daemon.readArtifact(first.id));
      expect(bytes).toContain(SENTINEL);
    } finally {
      await daemon.dispose();
    }
  });
});
