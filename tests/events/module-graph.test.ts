import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { importSpecifiers } from "../helpers/source-scan.js";

// The reducer, emitter and event contract are bundled into the dashboard SPA
// (ADR-007), so no `node:*` module may be reachable from their import graph.
// Type-only imports count.

const srcDir = fileURLToPath(new URL("../../src/", import.meta.url));

const COUNT_TYPE_IMPORTS = { includeTypeOnly: true } as const;

function resolveRelative(fromFile: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const abs = resolve(dirname(fromFile), spec);
  return abs.replace(/\.js$/, ".ts");
}

// `unreadable` is asserted on: the bare-specifier check only sees files the
// walk read, so a wrongly resolved path would silently prune that file's
// whole subtree.
function collectGraph(entryAbs: string): {
  files: Set<string>;
  bare: Set<string>;
  unreadable: Set<string>;
} {
  const files = new Set<string>();
  const bare = new Set<string>();
  const unreadable = new Set<string>();
  const stack = [entryAbs];
  while (stack.length > 0) {
    const file = stack.pop();
    if (file === undefined || files.has(file)) continue;
    files.add(file);
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      unreadable.add(file);
      continue;
    }
    for (const spec of importSpecifiers(source, COUNT_TYPE_IMPORTS)) {
      const resolved = resolveRelative(file, spec);
      if (resolved) stack.push(resolved);
      else bare.add(spec);
    }
  }
  return { files, bare, unreadable };
}

describe("the shared reducer is isomorphic (ADR-007: bundled into the SPA)", () => {
  for (const entry of [
    "events/reducer.ts",
    "events/emitter.ts",
    "contracts/events.ts",
    "dashboard/scenario-view.ts",
    "dashboard/view-model.ts",
    "dashboard/run-page.ts",
  ]) {
    it(`${entry}: no node:* import anywhere in the transitive graph`, () => {
      const { files, bare, unreadable } = collectGraph(resolve(srcDir, entry));
      expect(files.size).toBeGreaterThan(0);
      expect(
        [...unreadable],
        `${entry}: the walker resolved import paths it could not read, so their subtrees were never scanned`,
      ).toEqual([]);
      for (const spec of bare) {
        expect(spec, `${entry} transitively imports ${spec}`).not.toMatch(/^node:/);
      }
      expect([...bare].filter((spec) => spec !== "zod")).toEqual([]);
      for (const file of files) {
        expect(file, "the journal is node-side by design").not.toMatch(/events\/journal\.ts$/);
        expect(file).not.toMatch(/contracts\/project-bundle-manifest\.ts$/); // node:fs inside
      }
    });
  }
});
