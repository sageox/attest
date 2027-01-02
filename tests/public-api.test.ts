import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Pins every name the two entry points export, and whether it is a value or
// only a type, in tests/__snapshots__/public-api.txt.
// To change it on purpose: `pnpm exec vitest run tests/public-api.test.ts -u`.

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const ENTRY_POINTS = {
  "@sageox/attest": "src/index.ts",
  "@sageox/attest/backends/host": "src/backends/host/index.ts",
  "@sageox/attest/backends/shuru": "src/backends/shuru/index.ts",
} as const;

// Names come from the type checker; the kind comes from importing the entry
// module, which catches a value that became type-only along a re-export chain
// (`export { type X }`, `export type * from`).
async function publicApi(): Promise<string> {
  const files = Object.values(ENTRY_POINTS).map((file) => `${repoRoot}${file}`);
  const program = ts.createProgram(files, {
    noEmit: true,
    skipLibCheck: true,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    strict: true,
  });
  const checker = program.getTypeChecker();
  const sections: string[] = [];
  for (const [specifier, file] of Object.entries(ENTRY_POINTS)) {
    const source = program.getSourceFile(`${repoRoot}${file}`);
    const moduleSymbol = source && checker.getSymbolAtLocation(source);
    if (moduleSymbol === undefined) throw new Error(`cannot load ${file}`);
    const runtime: Record<string, unknown> = await import(`${repoRoot}${file}`);
    const names = checker.getExportsOfModule(moduleSymbol).map((exported) => exported.name);
    expect(
      Object.keys(runtime).filter((name) => !names.includes(name) && runtime[name] !== undefined),
    ).toEqual([]);
    // `!== undefined`, not `in`: the test runner turns a re-export of a name the
    // source module no longer provides into a property holding undefined.
    const lines = names.map((name) => `${runtime[name] !== undefined ? "value" : "type "} ${name}`);
    lines.sort((a, b) => a.slice(6).localeCompare(b.slice(6)));
    sections.push(`# ${specifier} (${lines.length})\n${lines.join("\n")}\n`);
  }
  return sections.join("\n");
}

describe("public API", () => {
  it("exportsExactlyThePinnedNames: both entry points match the reviewed list", async () => {
    await expect(await publicApi()).toMatchFileSnapshot("__snapshots__/public-api.txt");
  }, 60_000);
});
