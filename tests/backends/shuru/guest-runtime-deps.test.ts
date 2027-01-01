import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  GUEST_BROWSER_RUNTIME_DEPENDENCIES,
  GUEST_FRAMEWORK_API_DEPENDENCIES,
  GUEST_RUNTIME_DEPENDENCIES,
  GUEST_STAGEHAND_SUBPATH_EXPORTS,
  GUEST_UNSTAGED_OPTIONAL_IMPORTS,
} from "../../../src/backends/shuru/staging.js";
import { importSpecifiers } from "../../helpers/source-scan.js";

// `node_modules` is not mounted into the VM, so an unstaged runtime import
// passes every host-side test and fails as module-not-found inside a microVM.

const srcDir = fileURLToPath(new URL("../../../src/", import.meta.url));
const ENTRY = resolve(srcDir, "backends/shuru/guest/daemon-entry.ts");
// What an executor package imports at runtime: `@sageox/attest` in a session
// is an alias of the runtime's own root entry.
const PUBLIC_ENTRY = resolve(srcDir, "index.ts");

// Type-only specifiers are elided by the compiler, so they put nothing in the
// guest's runtime graph.

function runtimeBareSpecifiers(
  entryAbs: string,
  options: { includeDynamic: boolean },
): {
  specifiers: Set<string>;
  visited: number;
  unresolved: string[];
  subpaths: Set<string>;
} {
  const seen = new Set<string>();
  const bare = new Set<string>();
  // Bare specifiers that name a file inside a package, kept whole.
  const subpaths = new Set<string>();
  const unresolved: string[] = [];
  const stack: Array<{ file: string; via: string }> = [{ file: entryAbs, via: "<entry>" }];
  while (stack.length > 0) {
    const next = stack.pop();
    if (next === undefined || seen.has(next.file)) continue;
    let source: string;
    try {
      source = readFileSync(next.file, "utf8");
    } catch {
      // Reported rather than swallowed: a dropped subtree would hide an unstaged
      // bare import.
      unresolved.push(`${next.via} -> ${next.file.slice(srcDir.length)}`);
      continue;
    }
    seen.add(next.file);
    const opts = { includeTypeOnly: false, includeDynamic: options.includeDynamic } as const;
    for (const spec of importSpecifiers(source, opts)) {
      if (spec.startsWith(".")) {
        // Emitted specifiers are `.js`; the source on disk is `.ts`.
        stack.push({
          file: resolve(dirname(next.file), spec).replace(/\.js$/, ".ts"),
          via: next.file.slice(srcDir.length),
        });
      } else if (!spec.startsWith("node:")) {
        // Exported subpaths share their package's closure.
        const name = spec.startsWith("@")
          ? spec.split("/").slice(0, 2).join("/")
          : spec.split("/")[0];
        bare.add(name);
        if (spec !== name) subpaths.add(spec);
      }
    }
  }
  return { specifiers: bare, visited: seen.size, unresolved, subpaths };
}

describe("the guest daemon's runtime dependencies are all staged", () => {
  it("everyReachableBareSpecifierIsStagedBesideTheRuntime", () => {
    const { specifiers, visited, unresolved } = runtimeBareSpecifiers(ENTRY, {
      includeDynamic: true,
    });
    expect(unresolved).toEqual([]);
    expect(visited).toBeGreaterThan(5);
    expect([...specifiers].sort()).toEqual(
      [
        ...GUEST_RUNTIME_DEPENDENCIES,
        ...GUEST_BROWSER_RUNTIME_DEPENDENCIES,
        ...GUEST_UNSTAGED_OPTIONAL_IMPORTS,
      ].sort(),
    );
  });

  it("everyStagehandSubpathTheGuestImportsIsMappedInTheBundledPackage", () => {
    // The bundled Stagehand is one file: a subpath the staged package.json does
    // not map fails as module-not-found inside the VM only.
    const { subpaths } = runtimeBareSpecifiers(ENTRY, { includeDynamic: true });
    const stagehand = "@browserbasehq/stagehand/";
    expect(
      [...subpaths]
        .filter((spec) => spec.startsWith(stagehand))
        .map((spec) => spec.slice(stagehand.length))
        .sort(),
    ).toEqual(Object.keys(GUEST_STAGEHAND_SUBPATH_EXPORTS).sort());
  });

  it("everySpecifierAlwaysLoadedAtDaemonBootIsInTheAlwaysStagedList", () => {
    // The browser-gated packages must be reachable only through a dynamic import.
    // Static imports load in every session, so a browser-list package that became
    // statically reachable would break every subprocess-only and --dry-run boot.
    // A literal dynamic import that runs unconditionally would be classified as
    // gated here; whoever adds one must extend this guard.
    const { specifiers, unresolved } = runtimeBareSpecifiers(ENTRY, { includeDynamic: false });
    expect(unresolved).toEqual([]);
    expect([...specifiers].sort()).toEqual([...GUEST_RUNTIME_DEPENDENCIES].sort());
  });
});

describe("an executor package's import of the framework loads in its session", () => {
  it("everyStaticImportOfThePublicEntryIsStagedForARuntimeWithPackages", () => {
    // A runtime carrying an executor package stages the daemon's own
    // dependencies plus GUEST_FRAMEWORK_API_DEPENDENCIES. A package's static
    // `import "@sageox/attest"` loads all of the entry's static graph, so a
    // new bare import there would break every such session at boot.
    const { specifiers, unresolved } = runtimeBareSpecifiers(PUBLIC_ENTRY, {
      includeDynamic: false,
    });
    expect(unresolved).toEqual([]);
    expect([...specifiers].sort()).toEqual(
      [...GUEST_RUNTIME_DEPENDENCIES, ...GUEST_FRAMEWORK_API_DEPENDENCIES].sort(),
    );
  });
});
