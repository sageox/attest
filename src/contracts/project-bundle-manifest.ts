import { readFileSync, realpathSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { z } from "zod";
import { findForbiddenKey, jsonObjectSchema, toJsonOnly } from "./json.js";
import { moduleIdSchema, slugSchema, surfaceIdSchema } from "./run-spec.js";
import { fixtureMetadataListSchema } from "./session-fixture.js";
import { parseVersioned } from "./version.js";

/**
 * What the backend ships to a session VM. JSON only: every module reference is
 * a specifier string the generated runtime entry imports, and the host
 * `attest.server.ts` is never sent to the VM.
 */

export const PROJECT_BUNDLE_MANIFEST_VERSION = 1;

// Any non-empty specifier without whitespace. Resolution is the loader's job.
const moduleSpecifierSchema = z
  .string()
  .min(1)
  .refine((s) => !/\s/.test(s), { message: "module specifiers cannot contain whitespace" });

const exportNameSchema = z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/);

// z.record's rebuild silently drops a raw `__proto__`/`constructor`/`prototype`
// own key, so guard the raw value before the record parse.
const executorConfigSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    const forbidden = findForbiddenKey(raw, "config");
    if (forbidden) {
      ctx.addIssue({ code: "custom", message: `prototype-pollution key rejected at ${forbidden}` });
    }
  })
  .pipe(jsonObjectSchema);

// Required on the manifest entry so a bundled executor's capture policy
// survives to the VM.
export const evidencePolicySchema = z.strictObject({
  before: z.array(slugSchema).optional(),
  after: z.array(slugSchema).optional(),
  onFailure: z.array(slugSchema).optional(),
});

/**
 * An npm package name, scoped or not, as the registry accepts it for a new
 * package. No subpath: provenance names the package the version check reads.
 */
export const npmPackageNameSchema = z
  .string()
  .max(214)
  .regex(/^(?:@[a-z0-9-*~][a-z0-9-*._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/, {
    message: "not an npm package name (lowercase, optionally @scope/, no subpath)",
  });

/**
 * Provenance of an executor whose factory comes from an installed npm package
 * (ADR-004 decision 10, amended 2026-12-03). The version is the one the bundle
 * generator found installed for the project; the daemon binds the package only
 * when the session runtime holds exactly this version.
 */
export const executorPackageProvenanceSchema = z.strictObject({
  name: npmPackageNameSchema,
  version: z
    .string()
    .min(1)
    .max(256)
    .regex(/^\S+$/, { message: "a package version cannot contain whitespace" }),
});

export type ExecutorPackageProvenance = z.infer<typeof executorPackageProvenanceSchema>;

export const executorManifestEntrySchema = z.strictObject({
  id: slugSchema,
  runtime: z.strictObject({
    module: moduleSpecifierSchema,
    exportName: exportNameSchema,
  }),
  /** Merged defaults and validated overrides. */
  config: executorConfigSchema,
  evidence: evidencePolicySchema,
  /**
   * Present iff the factory comes from an executor package; `runtime.module`
   * is then the package name (checked on the whole manifest, below).
   */
  package: executorPackageProvenanceSchema.optional(),
});

export type ExecutorManifestEntry = z.infer<typeof executorManifestEntrySchema>;

export const driverManifestEntrySchema = z.strictObject({
  surface: surfaceIdSchema,
  module: moduleIdSchema,
  specifier: moduleSpecifierSchema,
});

export type DriverManifestEntry = z.infer<typeof driverManifestEntrySchema>;

export const projectBundleManifestSchema = z
  .strictObject({
    version: z.literal(PROJECT_BUNDLE_MANIFEST_VERSION),
    /** The generated session runtime entry, the first module the daemon loads. */
    runtimeEntry: moduleSpecifierSchema,
    fixtures: fixtureMetadataListSchema.optional(),
    drivers: z.array(driverManifestEntrySchema),
    executors: z.array(executorManifestEntrySchema),
    acceptanceRoot: z.string().min(1),
    envAllowlist: z.array(z.string().min(1)),
    networkAllowlist: z.array(z.string().min(1)),
    /**
     * Presence records that the session was granted unrestricted egress
     * (`session.allowAllHosts`). `true` or absent; `false` never lands in a
     * manifest. A record only: enforcement does not read it.
     */
    allowAllHosts: z.literal(true).optional(),
  })
  // The registration producer already enforces uniqueness, but a hand-forged
  // manifest with duplicates would be resolved arbitrarily by the daemon's
  // map-building.
  .superRefine((manifest, ctx) => {
    const seenExecutorIds = new Set<string>();
    manifest.executors.forEach((executor, i) => {
      if (seenExecutorIds.has(executor.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["executors", i, "id"],
          message: `duplicate executor id "${executor.id}"; executor ids must be unique`,
        });
      }
      seenExecutorIds.add(executor.id);
      // Checked here rather than on the entry schema, which `app.ts` `.pick`s.
      // A provenance naming one package while the entry imports another would
      // version-check the wrong package.json.
      if (executor.package !== undefined && executor.runtime.module !== executor.package.name) {
        ctx.addIssue({
          code: "custom",
          path: ["executors", i, "package", "name"],
          message: `executor "${executor.id}" declares package "${executor.package.name}" but runtime module "${executor.runtime.module}"; an executor package is imported by its own name`,
        });
      }
    });
    const seenDriverAddresses = new Set<string>();
    manifest.drivers.forEach((driver, i) => {
      const address = `${driver.surface}/${driver.module}`;
      if (seenDriverAddresses.has(address)) {
        ctx.addIssue({
          code: "custom",
          path: ["drivers", i],
          message: `duplicate driver address "${address}"; (surface, module) must be unique`,
        });
      }
      seenDriverAddresses.add(address);
    });
    // Producers enforce that allow-all and an allowlist are mutually exclusive;
    // a manifest asserting both is ambiguous, so refuse it rather than let a
    // reader pick a posture.
    if (manifest.allowAllHosts === true && manifest.networkAllowlist.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["allowAllHosts"],
        message:
          "manifest declares both `allowAllHosts: true` and a non-empty `networkAllowlist`; the two are mutually exclusive by the portable config schema, and no posture can be chosen for a contradictory declaration",
      });
    }
  });

export type ProjectBundleManifest = z.infer<typeof projectBundleManifestSchema>;

/**
 * Resolves a manifest module specifier to the bundle-relative path it names,
 * or throws. The schema accepts any specifier string, so every reader (core,
 * host loader, guest loader) must call this before touching the file. `field`
 * names the manifest field in the refusal. It catches generation and
 * hand-editing mistakes; it is not a defence against the project's own author.
 */
export function bundleContainedModulePath(specifier: string, field: string): string {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    throw new Error(
      `manifest ${field} "${specifier}" is not a bundle-relative specifier (it must start with "./"); a session may load only modules the bundle itself carries`,
    );
  }
  const normalized = posix.normalize(specifier.replace(/^\.\//, ""));
  if (normalized === ".." || normalized.startsWith("../") || posix.isAbsolute(normalized)) {
    throw new Error(
      `manifest ${field} "${specifier}" resolves outside the bundle directory; a bundle may only carry modules contained within itself`,
    );
  }
  return normalized;
}

/**
 * Resolves a manifest specifier to the real host file it names, symlinks
 * collapsed, so a caller reads exactly the file that was resolved.
 */
export function bundleContainedFilePath(
  bundleDir: string,
  specifier: string,
  field: string,
): string {
  const rel = bundleContainedModulePath(specifier, field);
  // Throws ENOENT for a declared-but-absent file.
  return realpathSync(resolve(bundleDir, ...rel.split("/")));
}

/**
 * Resolves and reads in one step so the bytes a caller uses are the ones this
 * resolution produced.
 */
export function readBundleContainedFile(
  bundleDir: string,
  specifier: string,
  field: string,
): { rel: string; realPath: string; bytes: Buffer } {
  const rel = bundleContainedModulePath(specifier, field);
  const realPath = bundleContainedFilePath(bundleDir, specifier, field);
  return { rel, realPath, bytes: readFileSync(realPath) };
}

/** Read + trust-boundary-parse a bundle's `manifest.json`. */
export function readBundleManifestFile(bundleDir: string): ProjectBundleManifest {
  const bytes = readFileSync(join(bundleDir, "manifest.json"));
  return parseProjectBundleManifest(JSON.parse(bytes.toString("utf8")));
}

/**
 * Trust-boundary parse: JSON-only gate, then version gate, then strict shape,
 * all on the round-tripped value.
 */
export function parseProjectBundleManifest(input: unknown): ProjectBundleManifest {
  const roundTripped = toJsonOnly("ProjectBundleManifest", input);
  return parseVersioned(
    "ProjectBundleManifest",
    PROJECT_BUNDLE_MANIFEST_VERSION,
    projectBundleManifestSchema,
    roundTripped,
  );
}
