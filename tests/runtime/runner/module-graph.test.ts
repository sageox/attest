import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { importSpecifiers } from "../../helpers/source-scan.js";

const srcDir = fileURLToPath(new URL("../../../src/", import.meta.url));
const runnerDir = resolve(srcDir, "runtime/runner");

// Type-only specifiers count: importing a verb result type is exactly the
// coupling this guard forbids, and it erases at build time.
const COUNT_TYPE_IMPORTS = { includeTypeOnly: true } as const;

function resolveRelative(fromFile: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const abs = resolve(dirname(fromFile), spec);
  return abs.replace(/\.js$/, ".ts");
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

describe("runner evaluates over generic envelope JSON only", () => {
  it("assertionEvalGraphIsGenericJsonOnly: reaches exactly {assertion-eval, contracts/json}", () => {
    const graph = collectGraph(resolve(runnerDir, "assertion-eval.ts"));
    const relative = [...graph].map((f) => f.slice(srcDir.length)).sort();
    expect(relative).toEqual(["contracts/json.ts", "runtime/runner/assertion-eval.ts"]);
  });

  it("noRunnerFileImportsFixturesOrExecutorResultTypes", () => {
    const files = readdirSync(runnerDir).filter((n) => n.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0); // walker sanity — the dir has sources
    for (const name of files) {
      const specifiers = importSpecifiers(
        readFileSync(resolve(runnerDir, name), "utf8"),
        COUNT_TYPE_IMPORTS,
      );
      for (const spec of specifiers) {
        expect(spec, `${name} → ${spec}`).not.toMatch(/tests\/|\/fixtures\//);
        expect(spec, `${name} → ${spec}`).not.toMatch(/executor\/types/);
      }
    }
  });
});
