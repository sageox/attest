/**
 * The resolved file list (ADR-004 decision 3). Core hands the adapter content,
 * a location inside the session, and writability; never a host path, so a
 * backend with no view of this filesystem can satisfy the list by upload.
 */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { AttestError, offense } from "../app/errors.js";
import {
  type ProjectBundleManifest,
  bundleContainedModulePath,
  readBundleContainedFile,
  readBundleManifestFile,
} from "../contracts/project-bundle-manifest.js";
import type { FixtureMetadata } from "../contracts/session-fixture.js";
import { fixtureMetadata, snapshotProjectFixtures } from "./project-fixtures.js";

/**
 * Byte views are read-only by contract: adapters copy before transforming them.
 * Only literal content: a host-path variant could not be read by an off-machine
 * backend (ADR-004 decision 3).
 */
export type SessionFileContent =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "bytes"; readonly bytes: Uint8Array };

export interface SessionFile {
  /** Absolute POSIX path inside the session, never a host path. */
  readonly location: string;
  /** Distinguishes user fixtures from boot modules, including a fixture named manifest.json. */
  readonly role?: "fixture";
  readonly content: SessionFileContent;
  /**
   * Whether the session must be able to write this entry. Core resolves
   * nothing writable; the field exists so an adapter that cannot honor it
   * refuses explicitly instead of silently downgrading.
   */
  readonly writable?: boolean;
}

/** Default session location of the project bundle. Adapters read the actual one via {@link sessionBundleDirOf}. */
export const SESSION_BUNDLE_DIR = "/attest/bundle";

function sessionFileOffense(message: string, subject: string): AttestError {
  return AttestError.of(offense("attest.session-files.invalid", message, subject));
}

/**
 * Rejects `..` in particular: every adapter turns a location into a
 * filesystem write, and a traversing entry would escape its staging tree.
 */
export function assertSessionFileLocation(location: string): void {
  if (!location.startsWith("/")) {
    throw sessionFileOffense(
      `session file location "${location}" is not absolute; a location is a path INSIDE the session`,
      location,
    );
  }
  const segments = location.split("/").slice(1);
  if (segments.length === 0 || segments.some((s) => s === "" || s === "." || s === "..")) {
    throw sessionFileOffense(
      `session file location "${location}" is not a normalized absolute path (empty, "." or ".." segments are rejected)`,
      location,
    );
  }
  if (
    location.includes("\\") ||
    [...location].some(
      (char) => (char.charCodeAt(0) > 0 && char.charCodeAt(0) < 32) || char.charCodeAt(0) === 127,
    )
  ) {
    throw sessionFileOffense(
      "session paths cannot contain backslashes or control characters",
      location,
    );
  }
  if (location.includes("\0")) {
    throw sessionFileOffense(`session file location "${location}" contains a NUL byte`, location);
  }
}

export interface ResolveBundleFilesOptions {
  /** Session location the bundle is needed at. Defaults to {@link SESSION_BUNDLE_DIR}. */
  location?: string;
}

/**
 * Driven by the manifest, not a directory walk: a stray file from an older
 * generation is not shipped, and a manifest entry with no file fails here on
 * the host instead of at daemon boot.
 */
export function resolveBundleSessionFiles(
  bundleDir: string,
  options: ResolveBundleFilesOptions = {},
): SessionFile[] {
  const root = options.location ?? SESSION_BUNDLE_DIR;
  assertSessionFileLocation(root);
  // Not `readBundleManifest`: that lives in bundle.ts, which pulls in the
  // TypeScript transpiler, and this module is in the session daemon's graph.
  const manifest = readManifest(bundleDir);

  const files: SessionFile[] = [];
  const seen = new Set<string>();
  const add = (rel: string): void => {
    if (seen.has(rel)) return;
    seen.add(rel);
    files.push({
      location: posix.join(root, rel),
      content: { kind: "text", text: readBundleFile(bundleDir, rel) },
    });
  };

  // Byte-for-byte as generated: the session re-parses it at the trust boundary,
  // so it must be the same document the host validated.
  add("manifest.json");
  // `{"type":"module"}`: without it Node reads the transpiled `.js` as CommonJS.
  add("package.json");
  for (const rel of bundleRelativePaths(manifest)) add(rel);
  const snapshots = snapshotProjectFixtures(
    (manifest.fixtures ?? []).map((fixture) => ({
      source: pathToFileURL(join(bundleDir, "fixtures", `${fixture.sha256}.bin`)),
      location: fixture.location,
    })),
  );
  for (const snapshot of snapshots) {
    const expected = manifest.fixtures?.find((fixture) => fixture.location === snapshot.location);
    if (snapshot.sha256 !== expected?.sha256 || snapshot.size !== expected.size) {
      throw sessionFileOffense(
        "fixture snapshot integrity mismatch; regenerate the bundle",
        snapshot.location,
      );
    }
    if (locationContains(root, snapshot.location) || locationContains(snapshot.location, root)) {
      throw sessionFileOffense("fixture destination overlaps generated bundle", snapshot.location);
    }
    files.push({
      location: snapshot.location,
      role: "fixture",
      content: { kind: "bytes", bytes: snapshot.bytes },
      writable: false,
    });
  }
  return files;
}

function readManifest(bundleDir: string): ProjectBundleManifest {
  try {
    return readBundleManifestFile(bundleDir);
  } catch (err) {
    throw sessionFileOffense((err as Error).message, "manifest.json");
  }
}

function bundleRelativePaths(manifest: ProjectBundleManifest): string[] {
  const specifiers = [
    manifest.runtimeEntry,
    ...manifest.drivers.map((d) => d.specifier),
    ...manifest.executors.map((e) => e.runtime.module),
  ];
  const rels: string[] = [];
  for (const specifier of specifiers) {
    // A bare specifier names code the session runtime supplies (ADR-004 decision 10).
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
    rels.push(assertContained(specifier));
  }
  return rels;
}

// The manifest schema accepts any specifier, so apply the shared containment
// rule before turning one into a host read.
function assertContained(specifier: string): string {
  try {
    return bundleContainedModulePath(specifier, "specifier");
  } catch (err) {
    throw sessionFileOffense((err as Error).message, specifier);
  }
}

function readBundleFile(bundleDir: string, rel: string): string {
  try {
    return readBundleContainedFile(bundleDir, `./${rel}`, "specifier").bytes.toString("utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw sessionFileOffense(
        `the bundle at ${bundleDir} declares "${rel}" but it could not be read (${(err as Error).message}); regenerate the bundle`,
        rel,
      );
    }
    throw sessionFileOffense((err as Error).message, rel);
  }
}

/**
 * Reads the bundle directory back from the entry that carries `manifest.json`,
 * so an adapter does not hardcode {@link SESSION_BUNDLE_DIR} and boot the wrong
 * directory when a caller resolved the bundle elsewhere.
 */
export function sessionBundleDirOf(files: readonly SessionFile[]): string {
  const manifests = files.filter(
    (f) => f.role !== "fixture" && posix.basename(f.location) === "manifest.json",
  );
  const first = manifests[0];
  if (first === undefined) {
    throw sessionFileOffense(
      "the resolved file list carries no bundle manifest.json, so no session could be booted from it; the core resolves one with resolveBundleSessionFiles()",
      "files",
    );
  }
  if (manifests.length > 1) {
    throw sessionFileOffense(
      `the resolved file list carries ${manifests.length} manifest.json entries (${manifests.map((m) => m.location).join(", ")}); exactly one bundle may be booted per session`,
      "files",
    );
  }
  return posix.dirname(first.location);
}

/**
 * Content identity of a resolved file list, for reusing one materialized bundle
 * across sessions. Keyed by content because one provider instance serves runs
 * whose lists differ; memoizing by identity would run stale code.
 */
export function sessionFilesDigest(files: readonly SessionFile[]): string {
  const hash = createHash("sha256");
  // Sorted because list order is not part of what a session runs.
  const sorted = [...files].sort((a, b) => (a.location < b.location ? -1 : 1));
  // The encoding must be injective (length-prefixed fields, entry count bound
  // in): locations and content are arbitrary bytes, and two lists that hashed
  // alike would share a cache entry and run the wrong module tree.
  field(hash, Buffer.from(String(sorted.length), "utf8"));
  for (const file of sorted) {
    field(hash, Buffer.from(file.location, "utf8"));
    field(hash, Buffer.from(file.role ?? "module", "utf8"));
    field(hash, Buffer.from(file.content.kind, "utf8"));
    field(
      hash,
      file.content.kind === "text" ? Buffer.from(file.content.text, "utf8") : file.content.bytes,
    );
    field(hash, Buffer.from(file.writable === true ? "rw" : "ro", "utf8"));
  }
  return hash.digest("hex");
}

/** One length-prefixed field: `<byte length>:<bytes>`. */
function field(hash: ReturnType<typeof createHash>, bytes: Uint8Array): void {
  hash.update(`${bytes.length}:`);
  hash.update(bytes);
}

/**
 * Mirrors each session location under `hostRoot`. One adapter mechanism, not
 * the contract: a remote backend would upload instead.
 */
export function materializeSessionFiles(files: readonly SessionFile[], hostRoot: string): void {
  for (const file of files) {
    assertSessionFileLocation(file.location);
    const target = hostPathFor(hostRoot, file.location);
    mkdirSync(dirname(target), { recursive: true });
    if (file.content.kind === "text") writeFileSync(target, file.content.text);
    else writeFileSync(target, file.content.bytes);
  }
}

/** Host path a session location mirrors to under `hostRoot`. */
export function hostPathFor(hostRoot: string, location: string): string {
  assertSessionFileLocation(location);
  return join(hostRoot, ...location.split("/").slice(1));
}

/** Whether `ancestor` is `path` or contains it (both absolute POSIX locations). */
export function locationContains(ancestor: string, path: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor === "/" ? "" : ancestor}/`);
}

/**
 * The fewest session directories that cover every entry, for a substrate that
 * mounts one tree per directory.
 *
 * Only merges a directory into an ancestor the list itself names. Climbing to
 * an undeclared ancestor would mount over it: one entry at
 * `/etc/app/config.json` must not replace the session's `/etc`.
 *
 * A directory that contains or sits inside a `reserved` location (the
 * adapter's own runtime and per-session mounts) is refused: it would shadow
 * the daemon's code or nest a mount within a mount.
 */
export function coveringDirectories(
  locations: readonly string[],
  reserved: readonly string[] = [],
): string[] {
  const dirs = new Set<string>();
  for (const location of locations) {
    assertSessionFileLocation(location);
    dirs.add(posix.dirname(location));
  }
  const roots = [...dirs]
    .filter((dir) => ![...dirs].some((other) => other !== dir && locationContains(other, dir)))
    .sort();
  for (const root of roots) {
    const shadowed = reserved.find((r) => locationContains(root, r));
    if (shadowed !== undefined) {
      throw sessionFileOffense(
        `a resolved file would place content at "${root}", which contains "${shadowed}" — a location the backend adapter needs for its own session runtime. Resolve the file somewhere else.`,
        root,
      );
    }
    const invaded = reserved.find((r) => locationContains(r, root));
    if (invaded !== undefined) {
      throw sessionFileOffense(
        `a resolved file would place content at "${root}", inside "${invaded}" — a location the backend adapter satisfies itself, so mounting there would nest one mount inside another. Resolve the file somewhere else.`,
        root,
      );
    }
  }
  return roots;
}

/** Safe provenance for the exact fixture bytes dispatched to the provider. */
export function sessionFixtureMetadata(files: readonly SessionFile[]): FixtureMetadata[] {
  return fixtureMetadata(
    files
      .filter((file) => file.role === "fixture")
      .map((file) => {
        const bytes =
          file.content.kind === "bytes" ? file.content.bytes : Buffer.from(file.content.text);
        return {
          location: file.location,
          size: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
      }),
  );
}
