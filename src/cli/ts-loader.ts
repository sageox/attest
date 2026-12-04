/**
 * Transpiles local `file:` TS sources on import so the host CLI can load a
 * consumer's `attest.server.ts` graph on stock Node. Host CLI only: the session
 * daemon boots from bundle specifiers and imports no `.ts`.
 */

import { readFileSync } from "node:fs";
import { type LoadHookSync, type ResolveHookSync, createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

const TS_URL_RE = /\.(ts|tsx|mts|cts)(\?[^#]*)?$/;
// TS's NodeNext convention writes JS-form specifiers for TS sources; when the
// JS file is missing, the TS twins are tried in order.
const JS_SPECIFIER_RE = /\.(js|jsx|mjs|cjs)$/;
const JS_TO_TS_EXTS: Record<string, readonly string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

interface ResolveContext {
  parentURL?: string;
  conditions: string[];
  importAttributes?: Record<string, string>;
}
interface ResolveResult {
  url: string;
  format?: string | null;
  shortCircuit?: boolean;
}
interface LoadContext {
  format?: string | null;
  conditions: string[];
  importAttributes?: Record<string, string>;
}
interface LoadResult {
  format: string;
  source?: string | ArrayBuffer | Uint8Array;
  shortCircuit?: boolean;
}

/**
 * The TS twins to retry when the default resolver misses `specifier`. Only local
 * specifiers are rewritten; a bare package `.js` is a genuine miss.
 */
function tsTwins(specifier: string, err: unknown): readonly string[] {
  const isLocal =
    specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("file:");
  const jsExt = specifier.match(JS_SPECIFIER_RE)?.[0];
  if (!isLocal || !isModuleNotFound(err) || jsExt === undefined) return [];
  const base = specifier.slice(0, -jsExt.length);
  return (JS_TO_TS_EXTS[jsExt] ?? []).map((tsExt) => base + tsExt);
}

function isModuleNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND";
}

function transpile(url: string): LoadResult | undefined {
  if (!url.startsWith("file:") || !TS_URL_RE.test(url)) return undefined;
  // Strip any cache-busting query before reading the file off disk.
  const path = fileURLToPath(url.replace(/\?[^#]*$/, ""));
  const source = readFileSync(path, "utf8");
  const ts = require("typescript") as typeof import("typescript");
  const out = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      // isolatedModules matches transpileModule's single-file model; leaving
      // verbatimModuleSyntax OFF elides `import type` fully, so type-only
      // framework imports vanish (the authoring shape driver files rely on).
      isolatedModules: true,
    },
    fileName: path,
    reportDiagnostics: false,
  });
  return { format: "module", source: out.outputText, shortCircuit: true };
}

// Node >= 22.15 has the synchronous in-thread `module.registerHooks()`; older
// Node 22 only has the off-thread `module.register()`, so both pairs are exported.

export const resolveSync: ResolveHookSync = (specifier, context, nextResolve) => {
  try {
    return nextResolve(specifier, context);
  } catch (err) {
    for (const twin of tsTwins(specifier, err)) {
      try {
        return nextResolve(twin, context);
      } catch (retryErr) {
        // If no twin resolves, rethrow the original miss so the consumer sees the
        // real specifier, not the last twin.
        if (!isModuleNotFound(retryErr)) throw retryErr;
      }
    }
    throw err;
  }
};

export const loadSync: LoadHookSync = (url, context, nextLoad) =>
  transpile(url) ?? nextLoad(url, context);

export async function resolve(
  specifier: string,
  context: ResolveContext,
  nextResolve: (specifier: string, context: ResolveContext) => Promise<ResolveResult>,
): Promise<ResolveResult> {
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    for (const twin of tsTwins(specifier, err)) {
      try {
        return await nextResolve(twin, context);
      } catch (retryErr) {
        if (!isModuleNotFound(retryErr)) throw retryErr;
      }
    }
    throw err;
  }
}

export async function load(
  url: string,
  context: LoadContext,
  nextLoad: (url: string, context: LoadContext) => Promise<LoadResult>,
): Promise<LoadResult> {
  return transpile(url) ?? nextLoad(url, context);
}
