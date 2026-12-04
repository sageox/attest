import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { importSpecifiers } from "../../helpers/source-scan.js";

const srcDir = fileURLToPath(new URL("../../../src/", import.meta.url));

// Type-only imports count: a type import of an adapter module still names
// backend-specific code from core, which ADR-004 D1 forbids.
const COUNT_TYPE_IMPORTS = { includeTypeOnly: true } as const;

interface Graph {
  reachable: string[];
  /** `"<importer> -> <specifier>"` for every edge that did not resolve to a file. */
  unresolved: string[];
}

function collectGraph(entryAbs: string): Graph {
  const seen = new Set<string>();
  const unresolved: string[] = [];
  const stack: Array<{ file: string; via: string }> = [{ file: entryAbs, via: "<entry>" }];
  while (stack.length > 0) {
    const next = stack.pop();
    if (next === undefined || seen.has(next.file)) continue;
    let source: string;
    try {
      source = readFileSync(next.file, "utf8");
    } catch {
      // Reported rather than swallowed: a dropped subtree would hide an adapter
      // import behind the unresolved edge.
      unresolved.push(`${next.via} -> ${next.file.slice(srcDir.length)}`);
      continue;
    }
    seen.add(next.file);
    for (const spec of importSpecifiers(source, COUNT_TYPE_IMPORTS)) {
      if (!spec.startsWith(".")) continue;
      // Emitted specifiers are `.js`; the source on disk is `.ts`.
      stack.push({
        file: resolve(dirname(next.file), spec).replace(/\.js$/, ".ts"),
        via: next.file.slice(srcDir.length),
      });
    }
  }
  return { reachable: [...seen].map((f) => f.slice(srcDir.length)), unresolved };
}

describe("core never imports a backend adapter (ADR-004 D1)", () => {
  for (const entry of ["index.ts", "cli.ts"]) {
    it(`coreEntryExcludesAdapters: ${entry} reaches no src/backends module`, () => {
      const { reachable, unresolved } = collectGraph(resolve(srcDir, entry));
      expect(unresolved).toEqual([]);
      expect(reachable.length).toBeGreaterThan(1);
      expect(reachable.filter((f) => f.startsWith("backends/"))).toEqual([]);
    });
  }

  it("adapterEntryIsReachableOnlyOnItsOwn", () => {
    const { reachable, unresolved } = collectGraph(resolve(srcDir, "backends/shuru/index.ts"));
    expect(unresolved).toEqual([]);
    expect(reachable).toContain("backends/shuru/preflight.ts");
  });
});
