import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function markdownUnder(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...markdownUnder(full));
    else if (entry.name.endsWith(".md")) out.push(relative(repoRoot, full));
  }
  return out;
}

// Every prose file a new user is pointed at. The skill tree ships in the npm
// tarball and is copied into every project `attest init` scaffolds.
const DOCS = [
  "README.md",
  ...readdirSync(join(repoRoot, "docs", "guides"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => join("docs", "guides", name)),
  ...markdownUnder(join(repoRoot, "skills")),
];

function read(rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

function bashFences(markdown: string): string[] {
  return [...markdown.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((m) => m[1] ?? "");
}

function typescriptFences(markdown: string): string[] {
  return [...markdown.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map((m) => m[1] ?? "");
}

// Entries apply in order and the last match decides: a `!` entry carves a file
// back out of a directory listed before it.
function shipsUnderFiles(path: string, files: string[]): boolean {
  let shipped = false;
  for (const entry of files) {
    const negated = entry.startsWith("!");
    const pattern = negated ? entry.slice(1) : entry;
    if (path === pattern || path.startsWith(`${pattern}/`)) shipped = !negated;
  }
  return shipped;
}

// A fence meant to be saved as a module `attest exec` bundles: a driver or an
// executor's session factory. The framework is not installed beside the
// bundle, so a runtime framework import is fatal there.
function isBundledModuleFence(code: string): boolean {
  return /^export const verbs\b/m.test(code) || /:\s*InteractionExecutorFactory</.test(code);
}

function frameworkImports(code: string): { statement: string; typeOnly: boolean }[] {
  const out: { statement: string; typeOnly: boolean }[] = [];
  // Line-anchored so a multi-line binding list matches as one statement and an
  // earlier import of another package is not swallowed into this one.
  for (const m of code.matchAll(/^import\b[\s\S]*?from\s+"([^"]+)";?$/gm)) {
    const spec = m[1] ?? "";
    if (spec !== "@sageox/attest" && !spec.startsWith("@sageox/attest/")) continue;
    out.push({ statement: m[0], typeOnly: /^import\s+type\b/.test(m[0]) });
  }
  return out;
}

describe("docs truth: the guides describe a package that exists", () => {
  it("everySampleRegistersAConstructedAdapter: no doc shows the removed handle-object provider", () => {
    // ADR-004 decision 11 removed `app.useSessionProvider({})`: the CLI refuses an
    // argument without a `provision` method. An argument opening with `{` is the
    // handle-object form; a constructed adapter is a call.
    for (const rel of DOCS) {
      const handleObjects = [...read(rel).matchAll(/useSessionProvider\(\s*\{/g)];
      expect(handleObjects.map(() => rel)).toEqual([]);
    }
  });

  it("everyNodeModulesPathTheDocsNameIsActuallyPacked: setup steps resolve for a consumer", () => {
    // Docs tell users to run files out of `node_modules/@sageox/attest/`. Those
    // exist for a consumer only if package.json `files` carries them.
    const files = z
      .object({ files: z.array(z.string()) })
      .parse(JSON.parse(read("package.json"))).files;
    const named = new Set(
      DOCS.flatMap((rel) => [
        ...read(rel).matchAll(/node_modules\/@sageox\/attest\/([\w./-]*[\w-])/g),
      ]).map((m) => m[1]),
    );
    // An empty set would pass every assertion below without checking anything.
    expect(named.size).toBeGreaterThan(0);
    for (const path of named) {
      expect(existsSync(join(repoRoot, path)), `${path} does not exist in the repo`).toBe(true);
      expect(
        shipsUnderFiles(path, files),
        `${path} is not shipped by package.json files (${files.join(", ")})`,
      ).toBe(true);
    }
  });

  it("filesCoverageHonorsNegationOrder: an excluded path does not count as shipped", () => {
    const files = z
      .object({ files: z.array(z.string()) })
      .parse(JSON.parse(read("package.json"))).files;
    expect(files).toContain("!scripts/attest-base/README.md");
    expect(shipsUnderFiles("scripts/attest-base/build.sh", files)).toBe(true);
    expect(shipsUnderFiles("scripts/attest-base/README.md", files)).toBe(false);
    // Order decides: reversed, the directory comes last and the file ships again.
    expect(shipsUnderFiles("scripts/attest-base/README.md", [...files].reverse())).toBe(true);
    expect(shipsUnderFiles("docs/RELEASING.md", files)).toBe(false);
  });

  it("everyBundledModuleSampleKeepsItsFrameworkImportTypeOnly: copy-paste drivers survive bundling", () => {
    // `assertBundleSafeImports` (src/runtime/bundle.ts) refuses a driver or
    // factory module with a runtime import of @sageox/attest. Doc fences are not
    // bundled by any suite, so they are checked here. Host-side fences import
    // framework values by design.
    const offenders: string[] = [];
    for (const rel of DOCS) {
      for (const fence of typescriptFences(read(rel))) {
        if (!isBundledModuleFence(fence)) continue;
        for (const imported of frameworkImports(fence)) {
          if (!imported.typeOnly)
            offenders.push(`${rel}: ${imported.statement.replace(/\n\s*/g, " ")}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("everyRecipeFenceRunsTheBinThroughAPackageRunner: a bare `attest` is command not found", () => {
    // The CLI is a package bin linked only into `node_modules/.bin`, and the
    // scaffolded package.json has no script for it, so a bare `attest compile` in
    // a bash fence exits 127.
    const offenders: string[] = [];
    let runnerLines = 0;
    for (const rel of DOCS) {
      for (const fence of bashFences(read(rel))) {
        for (const line of fence.split("\n")) {
          if (/^\s*attest\s/.test(line)) offenders.push(`${rel}: ${line.trim()}`);
          if (/^\s*(npx --no-install|pnpm exec|yarn) attest\s/.test(line)) runnerLines += 1;
        }
      }
    }
    // Zero matches either way would mean the fence scanner found nothing to check.
    expect(runnerLines).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  it("noRecipeFenceRunsTheUnscopedNpxAttest: the registry has a different package by that name", () => {
    // `attest` on the public npm registry is another package, so a bare
    // `npx attest` can download and run it. `npx --no-install attest` runs the
    // linked bin or fails. The scoped `npx @sageox/attest init` is exempt: it
    // names its package.
    const offenders: string[] = [];
    let guarded = 0;
    for (const rel of DOCS) {
      for (const fence of bashFences(read(rel))) {
        for (const line of fence.split("\n")) {
          if (/\bnpx\s+attest\b/.test(line)) offenders.push(`${rel}: ${line.trim()}`);
          if (/\bnpx\s+--no-install\s+attest\b/.test(line)) guarded += 1;
        }
      }
    }
    expect(guarded).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});

// Type-checks each source text as its own module against the built package
// (`dist/index.d.ts`), which is what a consumer's compiler sees. Returns one
// line per error.
function typeErrors(modules: { name: string; code: string }[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), "attest-doc-fences-"));
  try {
    const files = modules.map((module) => {
      const file = join(dir, module.name);
      writeFileSync(file, module.code);
      return file;
    });
    const program = ts.createProgram(files, {
      noEmit: true,
      strict: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      // The temp directory has no node_modules, so both the package and Node's
      // own types are pointed at this checkout explicitly.
      // Each entry mirrors a `types` target of the package's export map.
      paths: {
        "@sageox/attest": [join(repoRoot, "dist", "index.d.ts")],
        "@sageox/attest/executors/hyprland": [
          join(repoRoot, "dist", "executors", "hyprland", "index.d.ts"),
        ],
      },
      typeRoots: [join(repoRoot, "node_modules", "@types")],
      types: ["node"],
    });
    return ts.getPreEmitDiagnostics(program).map((diagnostic) => {
      const where = diagnostic.file
        ? `${relative(dir, diagnostic.file.fileName)}:${
            diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1
          }`
        : "(options)";
      return `${where}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Line comments are dropped first, because a driver example may name the
// constructor its literal is equivalent to.
function verbCodeCallsAConstructor(fence: string): boolean {
  const code = fence.replace(/\/\/.*$/gm, "");
  return /\bctx\.dispatch\(/.test(code) && /\b\w+Executor\.actions\.\w+\(/.test(code);
}

describe("docs truth: the guides' driver examples compile as written", () => {
  const GUIDES = DOCS.filter((rel) => rel.startsWith(join("docs", "guides")));

  it("noGuideFenceDispatchesAnActionConstructor: a verb cannot call xExecutor.actions", () => {
    // The action constructors are values of @sageox/attest, and a driver may
    // import only its types.
    const offenders: string[] = [];
    for (const rel of GUIDES) {
      for (const fence of typescriptFences(read(rel))) {
        if (verbCodeCallsAConstructor(fence)) offenders.push(`${rel}: ${fence.split("\n")[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("theConstructorCheckCatchesBothShapesAndSparesHostCode: the check above can fail", () => {
    expect(verbCodeCallsAConstructor("await ctx.dispatch(webExecutor.actions.click('#a'));")).toBe(
      true,
    );
    expect(
      verbCodeCallsAConstructor(
        "const action = restApiExecutor.actions.call({ method: 'GET', path: '/' });\nconst response = await ctx.dispatch(action);",
      ),
    ).toBe(true);
    expect(
      verbCodeCallsAConstructor(
        "app.registerExecutor(webExecutor);\nconst a = webExecutor.actions.click('#a');",
      ),
    ).toBe(false);
    expect(
      verbCodeCallsAConstructor(
        "// Exactly what benchExecutor.actions.setOutput(...) builds.\nawait ctx.dispatch(setOutput);",
      ),
    ).toBe(false);
  });

  it("everyGuideDriverFenceTypeChecksAgainstTheBuiltPackage: a pasted driver compiles", () => {
    const modules = GUIDES.flatMap((rel) =>
      typescriptFences(read(rel))
        .filter((fence) => /^export const verbs\b/m.test(fence))
        .map((code, index) => ({
          name: `${rel.replace(/[\\/.]/g, "-")}-${index}.ts`,
          code,
        })),
    );
    // Far fewer than this means the fence scanner stopped matching.
    expect(modules.length).toBeGreaterThanOrEqual(20);
    expect(typeErrors(modules)).toEqual([]);
  }, 120_000);

  it("theFenceTypeCheckRejectsAWrongPayload: the check above can fail", () => {
    // Proves the checker can fail: a value import, and a payload field the action
    // type does not have.
    const errors = typeErrors([
      {
        name: "unknown-field.ts",
        code: [
          'import type { VerbContext, WebClickAction } from "@sageox/attest";',
          "export const verbs = {",
          "  async open(ctx: VerbContext) {",
          "    const click: WebClickAction = {",
          '      executor: "web",',
          '      kind: "click",',
          '      payload: { selector: "#a", timeoutMs: null, label: null, force: true },',
          "    };",
          "    return ctx.dispatch(click);",
          "  },",
          "};",
        ].join("\n"),
      },
      {
        name: "missing-field.ts",
        code: [
          'import type { RestCallAction, VerbContext } from "@sageox/attest";',
          "export const verbs = {",
          "  async read(ctx: VerbContext) {",
          "    const call: RestCallAction = {",
          '      executor: "rest-api",',
          '      kind: "call",',
          '      payload: { method: "GET", path: "/" },',
          "    };",
          "    return ctx.dispatch(call);",
          "  },",
          "};",
        ].join("\n"),
      },
    ]);
    // Matched on the property name, so an unresolved import (which would also
    // be "an error in that file") cannot stand in for the real refusal.
    expect(errors.filter((line) => line.startsWith("unknown-field.ts:"))).toEqual([
      expect.stringContaining("'force'"),
    ]);
    expect(errors.filter((line) => line.startsWith("missing-field.ts:"))).toEqual([
      expect.stringContaining("headers"),
    ]);
    expect(errors).toHaveLength(2);
  }, 120_000);
});
