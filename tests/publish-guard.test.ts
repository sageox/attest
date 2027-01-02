import { readFileSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ATTEST_VERSION, ENGINE_NAME } from "../src/index.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

// Strict: any new root key, including a stray `private: true` that would block
// publishing, fails until it is added here deliberately. scripts and deps stay
// records because their keys are routine churn.
const PackageJsonSchema = z.strictObject({
  name: z.string(),
  version: z.string(),
  description: z.string(),
  type: z.string(),
  license: z.string(),
  homepage: z.string(),
  bugs: z.strictObject({ url: z.string() }),
  author: z.string(),
  keywords: z.array(z.string()),
  repository: z.strictObject({ type: z.string(), url: z.string() }),
  engines: z.strictObject({ node: z.string() }),
  packageManager: z.string(),
  bin: z.record(z.string(), z.string()),
  types: z.string(),
  exports: z.strictObject({
    ".": z.strictObject({ types: z.string(), import: z.string() }),
    // A new backend subpath is published API surface (ADR-004 D1), so each one
    // is enumerated.
    "./backends/host": z.strictObject({ types: z.string(), import: z.string() }),
    "./backends/shuru": z.strictObject({ types: z.string(), import: z.string() }),
    // So is an executor subpath: the one first-party platform
    // executor core carries (ADR-008, revision of 2026-12-09).
    "./executors/hyprland": z.strictObject({ types: z.string(), import: z.string() }),
  }),
  files: z.array(z.string()),
  publishConfig: z.strictObject({ access: z.string() }),
  scripts: z.record(z.string(), z.string()),
  devDependencies: z.record(z.string(), z.string()),
  dependencies: z.record(z.string(), z.string()),
  peerDependencies: z.record(z.string(), z.string()),
  // Optional only: a required peer installs into every project, and the only
  // peer is node-pty, a native addon most projects never load.
  peerDependenciesMeta: z.record(z.string(), z.strictObject({ optional: z.literal(true) })),
});

// Strict: a new key changes what the plugin advertises.
const PluginJsonSchema = z.strictObject({
  name: z.string(),
  displayName: z.string(),
  version: z.string(),
  description: z.string(),
  author: z.strictObject({ name: z.string(), url: z.string() }),
  homepage: z.string(),
  repository: z.string(),
  license: z.string(),
  keywords: z.array(z.string()),
});

const MarketplaceJsonSchema = z.object({
  plugins: z.array(z.object({ name: z.string(), source: z.string() })),
});

describe("publish guard: package.json invariants", () => {
  const raw: unknown = JSON.parse(readFileSync(`${repoRoot}package.json`, "utf8"));
  const pkg = PackageJsonSchema.parse(raw);

  it("is scoped @sageox/attest at a 0.x version", () => {
    expect(pkg.name).toBe("@sageox/attest");
    expect(pkg.version).toMatch(/^0\./);
  });

  it("keeps the CLI version constant in step with the package version", () => {
    expect(ATTEST_VERSION).toBe(pkg.version);
  });

  it("keeps the engine name constant in step with the package name", () => {
    expect(ENGINE_NAME).toBe(pkg.name);
  });

  it("is an ESM package requiring Node >= 22.15", () => {
    expect(pkg.type).toBe("module");
    expect(pkg.engines.node).toBe(">=22.15");
  });

  it("publishes public to npmjs", () => {
    expect(pkg.publishConfig.access).toBe("public");
    expect(Object.hasOwn(pkg.publishConfig, "registry")).toBe(false);
  });

  it("names no internal registry in the published manifest", () => {
    // The public copy ships this file unchanged, so a script or config here
    // pointing at GitHub Packages would publish into users' hands.
    const strings = (value: unknown): string[] =>
      typeof value === "string"
        ? [value]
        : value !== null && typeof value === "object"
          ? Object.entries(value).flatMap(([key, inner]) => [key, ...strings(inner)])
          : [];
    expect(strings(pkg).filter((value) => value.includes("npm.pkg.github.com"))).toEqual([]);
    expect(Object.keys(pkg.scripts).filter((name) => name.includes("publish"))).toEqual([]);
  });

  it("links the package to its repository for GitHub Packages", () => {
    // GitHub Packages ties package permissions to the repo named here; a wrong
    // URL publishes an unlinked package whose CI then 401s on install.
    expect(pkg.repository.type).toBe("git");
    expect(pkg.repository.url).toBe("git+https://github.com/sageox/attest.git");
  });

  it("is publishable — NOT marked private", () => {
    // The strict schema already rejects a `private` key; this keeps a schema
    // edit from quietly allowing it.
    expect(Object.hasOwn(raw as object, "private")).toBe(false);
  });

  it("marks every peer dependency optional, so no install pulls in a native addon", () => {
    expect(Object.keys(pkg.peerDependenciesMeta).sort()).toEqual(
      Object.keys(pkg.peerDependencies).sort(),
    );
  });

  it("exposes the attest bin and an exports map with types", () => {
    expect(pkg.bin.attest).toBe("./dist/cli.js");
    expect(pkg.exports["."].import).toBe("./dist/index.js");
    expect(pkg.exports["."].types).toBe("./dist/index.d.ts");
  });

  it("exposes the Shuru backend only through its own subpath export", () => {
    // ADR-004 D1: importing the package root must not pull in a backend.
    expect(pkg.exports["./backends/shuru"].import).toBe("./dist/backends/shuru/index.js");
    expect(pkg.exports["./backends/shuru"].types).toBe("./dist/backends/shuru/index.d.ts");
  });

  it("exposes the host backend only through its own subpath export", () => {
    expect(pkg.exports["./backends/host"].import).toBe("./dist/backends/host/index.js");
    expect(pkg.exports["./backends/host"].types).toBe("./dist/backends/host/index.d.ts");
  });

  it("exposes the hyprland executor only through its own subpath export", () => {
    expect(pkg.exports["./executors/hyprland"].import).toBe("./dist/executors/hyprland/index.js");
    expect(pkg.exports["./executors/hyprland"].types).toBe("./dist/executors/hyprland/index.d.ts");
  });

  it("keeps the Claude Code plugin manifest in step with the package version", () => {
    const plugin = PluginJsonSchema.parse(
      JSON.parse(readFileSync(`${repoRoot}.claude-plugin/plugin.json`, "utf8")),
    );
    expect(plugin.version).toBe(pkg.version);
    const marketplace = MarketplaceJsonSchema.parse(
      JSON.parse(readFileSync(`${repoRoot}.claude-plugin/marketplace.json`, "utf8")),
    );
    const entry = marketplace.plugins.find((candidate) => candidate.name === plugin.name);
    expect(entry, `no marketplace entry named '${plugin.name}'`).toBeDefined();
    // `source: "./"` makes the documented install command serve the skills tree
    // beside this manifest.
    expect(entry?.source).toBe("./");
  });
});

function packageOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

// Scoped to what `tsconfig.build.json` emits, so a dependency used only by
// tests or the build does not count as a runtime need.
function shippedSourceImports(): Map<string, string> {
  const srcRoot = join(repoRoot, "src");
  const notShipped = [join(srcRoot, "dashboard/spa"), join(srcRoot, "runtime/fake-provider.ts")];
  const builtins = new Set(builtinModules);
  const found = new Map<string, string>();
  for (const entry of readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    if (!entry.isFile() || !file.endsWith(".ts")) continue;
    if (notShipped.some((excluded) => file.startsWith(excluded))) continue;
    for (const specifier of moduleSpecifiers(file, readFileSync(file, "utf8"))) {
      if (specifier.startsWith(".") || specifier.startsWith("node:") || builtins.has(specifier)) {
        continue;
      }
      const pkgName = packageOf(specifier);
      if (!found.has(pkgName)) found.set(pkgName, relative(repoRoot, file));
    }
  }
  return found;
}

// An AST walk rather than `ts.preProcessFile`, which counts any
// `.require("x")` call; executors call `resources.require("browser")`, which
// names a session resource, not a package.
function moduleSpecifiers(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      specifiers.push(node.argument.literal.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
      node.arguments[0] &&
      (ts.isStringLiteral(node.arguments[0]) ||
        ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers;
}

describe("publish guard: runtime dependencies match what the shipped source imports", () => {
  const pkg = PackageJsonSchema.parse(JSON.parse(readFileSync(`${repoRoot}package.json`, "utf8")));
  const imported = shippedSourceImports();

  it("declares no runtime dependency the shipped source never imports", () => {
    const unused = Object.keys(pkg.dependencies).filter((name) => !imported.has(name));
    expect(unused).toEqual([]);
  });

  it("imports no package the consumer's install would not provide", () => {
    // The package's own name resolves to itself, so it is not a dependency. An
    // optional peer counts as declared: it is loaded only by dynamic import,
    // which `guest-runtime-deps.test.ts` holds for both entry points.
    const undeclared = [...imported]
      .filter(
        ([name]) =>
          name !== pkg.name && !(name in pkg.dependencies) && !(name in pkg.peerDependencies),
      )
      .map(([name, file]) => `${name} (first imported by ${file})`);
    expect(undeclared).toEqual([]);
  });
});

describe("publish guard: the import walk sees every way source loads a package", () => {
  it("countsEveryImportFormAndOnlyThose: static, type, type-position import(), re-export, import(), import(`…`), require()", () => {
    // `resources.require("browser")` names a session resource, not a package,
    // and must not count.
    const source = [
      'import { a } from "static-pkg";',
      'import type { B } from "type-pkg";',
      'type T = import("import-type-pkg").T;',
      'export { c } from "reexport-pkg";',
      'const d = await import("dynamic-pkg");',
      "const e = await import(`backtick-pkg`);",
      'const f = require("require-pkg");',
      'const g = resources.require("browser");',
      "const h = await import(`computed-${name}`);",
    ].join("\n");
    expect(moduleSpecifiers("probe.ts", source)).toEqual([
      "static-pkg",
      "type-pkg",
      "import-type-pkg",
      "reexport-pkg",
      "dynamic-pkg",
      "backtick-pkg",
      "require-pkg",
    ]);
  });
});
