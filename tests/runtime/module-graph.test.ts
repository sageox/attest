import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { importSpecifiers } from "../helpers/source-scan.js";

const srcDir = fileURLToPath(new URL("../../src/", import.meta.url));

// Type-only specifiers count: naming a forbidden module even as a type is the
// coupling this guards.
const COUNT_TYPE_IMPORTS = { includeTypeOnly: true } as const;

function resolveRelative(fromFile: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  // Emitted specifiers are `.js`; the source on disk is `.ts`.
  const abs = resolve(dirname(fromFile), spec);
  const asTs = abs.replace(/\.js$/, ".ts");
  return asTs;
}

function collectGraph(entryAbs: string): Set<string> {
  const seen = new Set<string>();
  const stack = [entryAbs];
  while (stack.length > 0) {
    const file = stack.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const spec of importSpecifiers(source, COUNT_TYPE_IMPORTS)) {
      const resolved = resolveRelative(file, spec);
      if (resolved) stack.push(resolved);
    }
  }
  return seen;
}

describe("daemon module graph never imports the host app", () => {
  const graph = collectGraph(resolve(srcDir, "runtime/daemon.ts"));
  const relative = [...graph].map((f) => f.slice(srcDir.length));

  it("daemonGraphExcludesAppConfigLoading: no app config-loading module is reachable", () => {
    expect(relative).not.toContain("app/config.ts");
    expect(relative).not.toContain("app/app.ts");
  });

  it("daemonGraphExcludesAttestServer: no attest.server module is reachable", () => {
    for (const f of relative) expect(f).not.toMatch(/attest\.server\./);
  });

  it("daemonGraphExcludesBundleTranspiler: the TypeScript-transpiling bundle module stays host-side", () => {
    // bundle.ts pulls in the TypeScript compiler.
    expect(relative).not.toContain("runtime/bundle.ts");
  });

  it("daemonGraphIsNonTrivial: the walker actually traversed the daemon's real deps", () => {
    // Guards against a false green from a broken walker.
    expect(relative).toContain("app/dispatch.ts");
    expect(relative).toContain("runtime/subproc.ts");
    expect(relative).toContain("runtime/resources.ts");
  });
});
