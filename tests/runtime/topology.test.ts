import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { importSpecifiers } from "../helpers/source-scan.js";

// Type-only imports are excluded from the runtime graph (they erase at build
// time), except in the CLI check, where even a type reaching a deep internal
// module couples the porcelain to non-public shapes.

const srcDir = fileURLToPath(new URL("../../src/", import.meta.url));

function resolveRelative(fromFile: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  // Emitted specifiers are `.js`; the source on disk is `.ts`.
  return resolve(dirname(fromFile), spec).replace(/\.js$/, ".ts");
}

function runtimeGraph(entryRel: string): string[] {
  const seen = new Set<string>();
  const stack = [resolve(srcDir, entryRel)];
  while (stack.length > 0) {
    const file = stack.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      // An unreadable in-repo edge would otherwise be dropped silently, and a
      // forbidden module reached only through it would pass the guard vacuously.
      throw new Error(
        `topology walker could not read in-repo edge ${file.slice(srcDir.length)} — resolveRelative may not handle its specifier extension`,
      );
    }
    for (const spec of importSpecifiers(source, { includeTypeOnly: false })) {
      const resolved = resolveRelative(file, spec);
      if (resolved) stack.push(resolved);
    }
  }
  return [...seen].map((f) => f.slice(srcDir.length)).sort();
}

function expectNone(graph: string[], patterns: RegExp[], who: string): void {
  for (const file of graph) {
    for (const pattern of patterns) {
      expect(file, `${who} must not reach ${file}`).not.toMatch(pattern);
    }
  }
}

describe("process-topology ownership boundaries", () => {
  it("runnerReachesNoDaemonInternalsOrCli: the runner drives the control plane through the Orchestrator seam only", () => {
    const graph = runtimeGraph("runtime/runner/runner.ts");
    // Walker sanity: an empty or broken walk would false-green the exclusions.
    expect(graph).toContain("runtime/runner/assertion-eval.ts");
    expect(graph).toContain("contracts/report.ts");
    expectNone(
      graph,
      [
        /^runtime\/daemon\.ts$/,
        /^runtime\/resources\.ts$/,
        /^runtime\/subproc\.ts$/,
        /^runtime\/bundle\.ts$/,
        /^runtime\/fake-provider\.ts$/,
        /^runtime\/orchestrator\//,
        /^cli/,
        /^app\/(app|config|dispatch|drivers)\.ts$/,
        /^executor\//,
        /^compiler\//,
      ],
      "runner",
    );
  });

  it("orchestratorTalksToDaemonThroughTheClientInterfaceOnly: no runtime daemon/driver/executor/compiler import", () => {
    const graph = runtimeGraph("runtime/orchestrator/orchestrator.ts");
    expect(graph).toContain("runtime/orchestrator/session-pool.ts"); // walker sanity
    expectNone(
      graph,
      [
        // DaemonClient/DaemonArtifact arrive as types; a runtime daemon import
        // would collapse the backend-adapter seam.
        /^runtime\/daemon\.ts$/,
        /^runtime\/(resources|subproc|bundle|fake-provider)\.ts$/,
        /^runtime\/runner\//,
        /^cli/,
        /^app\/(app|config|dispatch|drivers)\.ts$/,
        /^executor\//,
        /^compiler\//,
      ],
      "orchestrator",
    );
  });

  it("daemonReachesNoHostControlPlane: no CLI, orchestrator, runner, or compiler in the daemon graph", () => {
    const graph = runtimeGraph("runtime/daemon.ts");
    expect(graph).toContain("runtime/subproc.ts"); // walker sanity
    expect(graph).toContain("app/dispatch.ts");
    expectNone(
      graph,
      [
        /^cli/,
        /^runtime\/orchestrator\//,
        /^runtime\/runner\//,
        /^runtime\/(bundle|fake-provider)\.ts$/,
        /^compiler\//,
        /^app\/(app|config)\.ts$/,
      ],
      "daemon",
    );
  });

  it("fakeProviderIsSubstrateNotControlPlane: bundle+daemon allowed, CLI and app loading forbidden", () => {
    const graph = runtimeGraph("runtime/fake-provider.ts");
    expect(graph).toContain("runtime/bundle.ts");
    expect(graph).toContain("runtime/daemon.ts");
    expectNone(
      graph,
      [/^cli/, /^runtime\/runner\//, /^compiler\//, /^app\/(app|config)\.ts$/],
      "fake provider",
    );
  });

  it("cliOrchestratesOnlyThroughSubtreeBarrels: every import leaving src/cli resolves to a barrel", () => {
    // Not limited to the public barrel: the CLI drives the orchestrator, runner
    // and dashboard, which are deliberately not package API. Type imports count.
    const cliFiles = [
      resolve(srcDir, "cli.ts"),
      ...readdirSync(resolve(srcDir, "cli"))
        .filter((n) => n.endsWith(".ts"))
        .map((n) => resolve(srcDir, "cli", n)),
    ];
    expect(cliFiles.length).toBeGreaterThan(2); // walker sanity — cli.ts + the cli/ modules
    for (const file of cliFiles) {
      const relFile = file.slice(srcDir.length);
      for (const spec of importSpecifiers(readFileSync(file, "utf8"), {
        includeTypeOnly: true,
      })) {
        if (!spec.startsWith(".")) continue;
        const target = resolveRelative(file, spec)?.slice(srcDir.length);
        const allowed =
          target === "index.ts" ||
          /^[a-z-]+\/index\.ts$/.test(target ?? "") ||
          target?.startsWith("cli/") ||
          target === "cli.ts";
        expect(allowed, `${relFile} imports non-public seam "${spec}" (${target})`).toBe(true);
      }
    }
  });
});
