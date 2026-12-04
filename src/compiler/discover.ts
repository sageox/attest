// Shared by emit and verify on purpose: verify must recompute fingerprints over
// exactly the file set emit recorded, so there is one walk and one glob parser.

import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import type { AttestConfig } from "../app/config.js";

/**
 * Acceptance-relative path with forward slashes on every host. Paths stamped
 * into artifacts and manifests, or compared against them, go through here. On
 * POSIX it is a pass-through, so a literal backslash in a filename survives.
 */
export function relPosix(from: string, to: string): string {
  const rel = relative(from, to);
  return sep === "/" ? rel : rel.split(sep).join("/");
}

/**
 * The base directory of a corpus glob. Only `<dir>/**\/*.<ext>` and
 * `<dir>/*.<ext>` are supported; any other shape is rejected rather than
 * silently walking the convention tree.
 */
export function corpusGlobDir(pattern: string, ext: string, field: string): string {
  const m = /^(.+?)\/(?:\*\*\/)?\*(\.[a-z0-9]+)$/.exec(pattern);
  if (!m || m[2] !== ext) {
    throw new Error(
      `project.${field} = ${JSON.stringify(pattern)} is not a corpus glob the compiler can honor; the recursive walk implements only "<dir>/**/*${ext}" (or "<dir>/*${ext}") — a custom <dir> is honored, other shapes are not yet wired`,
    );
  }
  return m[1];
}

export interface CorpusDirs {
  featuresDir: string;
  actionsDir: string;
  verificationsDir: string;
}

export function corpusDirsFromConfig(config: AttestConfig): CorpusDirs {
  return {
    featuresDir: corpusGlobDir(config.project.features, ".feature", "features"),
    actionsDir: corpusGlobDir(config.project.businessActions, ".md", "businessActions"),
    verificationsDir: corpusGlobDir(config.project.verifications, ".md", "verifications"),
  };
}

export function walkByExt(root: string, ext: string): string[] {
  let out: string[] = [];
  let entries: string[];
  try {
    // readdirSync order is filesystem-dependent, and this walk orders the
    // compiled feature list and the manifest's fingerprint inputs.
    entries = readdirSync(root).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch (err) {
    // A missing root is an empty corpus class (a project with no verifications/
    // yet). Any other error must rethrow: swallowing it would compile or verify
    // against a partial corpus.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return out;
    throw err;
  }
  for (const name of entries) {
    const full = join(root, name);
    if (statSync(full).isDirectory()) out = out.concat(walkByExt(full, ext));
    else if (name.endsWith(ext)) out.push(full);
  }
  return out;
}

/**
 * Every discovered feature file and L2 doc, not just matched ones: an L2 that
 * matched nothing today can match, or make ambiguous, tomorrow's step.
 * Acceptance-relative, sorted within each class.
 */
export function collectManifestInputPaths(acceptanceRoot: string, dirs: CorpusDirs): string[] {
  return [
    ...walkByExt(join(acceptanceRoot, dirs.featuresDir), ".feature"),
    ...walkByExt(join(acceptanceRoot, dirs.actionsDir), ".md"),
    ...walkByExt(join(acceptanceRoot, dirs.verificationsDir), ".md"),
  ].map((abs) => relPosix(acceptanceRoot, abs));
}
