// Host-side only, like bundle.ts: the one place the TypeScript compiler is
// loaded. Loading it costs more than every transpile it then does, so the
// output is cached on disk and a warm run never loads the compiler at all.

import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join } from "node:path";
import { macAclGrantsWrite } from "./mac-acl.js";

const require = createRequire(import.meta.url);

// Bump when the compiler options below change: an entry is only valid for the
// options that produced it.
const CACHE_FORMAT = "1";

let compilerVersion: string | undefined;
/** Read from package.json: requiring the compiler is the cost being avoided. */
function typescriptVersion(): string {
  compilerVersion ??= (
    JSON.parse(readFileSync(require.resolve("typescript/package.json"), "utf8")) as {
      version: string;
    }
  ).version;
  return compilerVersion;
}

function compile(source: string, fileName: string): string {
  const ts = require("typescript") as typeof import("typescript");
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      // isolatedModules matches transpileModule's single-file model; leaving
      // verbatimModuleSyntax OFF elides `import type` fully, so type-only
      // framework imports vanish (the authoring shape driver files rely on).
      isolatedModules: true,
    },
    fileName,
    reportDiagnostics: false,
  }).outputText;
}

// Keyed by path because the environment decides it and a test changes that.
const trusted = new Map<string, boolean>();
/**
 * A per-user directory, or null when one cannot be trusted. What is read back
 * is executed, so a directory another user owns or can write to is refused.
 */
function trustedCacheDir(): string | null {
  // The escape hatch for a cache suspected of serving a wrong entry.
  if (process.env.ATTEST_NO_TRANSPILE_CACHE === "1") return null;
  // The XDG spec: an empty or relative value is ignored. Honoring one would
  // put files this process executes into whatever project it runs in.
  const xdg = process.env.XDG_CACHE_HOME ?? "";
  const root = isAbsolute(xdg) ? xdg : join(homedir(), ".cache");
  const dir = join(root, "attest", `ts-transpile-v${CACHE_FORMAT}`);
  let ok = trusted.get(dir);
  if (ok === undefined) {
    ok = false;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // The parents too: whoever can rename entries there can swap this one.
      // Resolved, because `ls` reports a symlink's own ACL, not its target's.
      const chain = [dir, dirname(dir), root].map((path) => realpathSync(path));
      ok =
        chain.every(ownedAndClosed) &&
        (process.platform !== "darwin" || !macAclGrantsWrite(...chain));
    } catch {
      // No cache is a slower run, never a failed one.
    }
    trusted.set(dir, ok);
  }
  return ok ? dir : null;
}

/** False without uids (Windows): ownership cannot be shown, so nothing is cached. */
function ownedAndClosed(path: string): boolean {
  const info = statSync(path);
  return info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o022) === 0;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Transpiles one TypeScript source to ESM. The result depends only on the
 * source text, the file's extension (`.tsx` enables JSX) and the compiler
 * version, so those are the cache key.
 */
export function transpileTypeScript(source: string, fileName: string): string {
  const dir = trustedCacheDir();
  if (dir === null) return compile(source, fileName);
  const path = join(dir, `${digest(`${typescriptVersion()}\0${extname(fileName)}\0${source}`)}.js`);
  try {
    // First line is the digest of the rest: a torn or edited entry recompiles.
    const entry = readFileSync(path, "utf8");
    const cut = entry.indexOf("\n");
    const output = entry.slice(cut + 1);
    if (cut === 64 && entry.slice(0, cut) === digest(output)) return output;
  } catch {
    // Absent or unreadable: compile below.
  }
  const output = compile(source, fileName);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    // Temp-then-rename: a concurrent attest never reads a partial entry.
    writeFileSync(temp, `${digest(output)}\n${output}`, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } catch {
    rmSync(temp, { force: true });
  }
  return output;
}
