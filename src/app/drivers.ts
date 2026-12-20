import { readdirSync, realpathSync, statSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { z } from "zod";
import { DEVICE_PROFILE_NAMES, type DeviceProfileName } from "../contracts/device-profile.js";
import type { Diagnostic } from "../contracts/diagnostic.js";
import type { JsonObject } from "../contracts/json.js";
import { moduleIdSchema, verbIdSchema } from "../contracts/run-spec.js";
import type { EvidencePolicy } from "../executor/types.js";
import type { VerbContext } from "./dispatch.js";
import { offense } from "./errors.js";
import type { SurfaceId, SurfaceRef } from "./surface.js";

// A driver file exports named `verbs` (and optional `verbsMeta`). It does not
// declare its surface: surface and module id come from the registration.

/**
 * A driver verb: takes the scenario context and an optional JSON body and
 * returns its result, which the daemon wraps in a RuntimeEnvelope.
 */
export type VerbFn = (ctx: VerbContext, body?: JsonObject) => unknown;

/**
 * One path per device where the product differs. A device with no key runs
 * its family's path (`laptop` and `desktop-large` run `desktop`'s); with
 * neither, the step fails (`attest.device.no-path`): a desktop path that
 * happens to pass on a phone would hide the phone's own path.
 */
export type DeviceVerbs = { [D in DeviceProfileName]?: VerbFn };

/** A verb is one function for every device, or an object keyed by device profile. */
export type DriverVerb = VerbFn | DeviceVerbs;

export interface VerbMeta {
  title?: string;
  inputSchema?: z.ZodType;
  resultSchema?: z.ZodType;
  evidence?: EvidencePolicy | "none";
  visibility?: "scenario" | "internal";
}

export interface DriverModule {
  verbs: Record<string, DriverVerb>;
  verbsMeta?: Record<string, VerbMeta>;
}

export interface DriverRegistration {
  surface: SurfaceRef;
  root: URL;
  include?: string[];
  exclude?: string[];
  visibility?: "scenario" | "internal";
  /** A matched file with no `verbs` export: fail (default), warn, or skip. */
  onNoVerbs?: "fail" | "warn" | "skip";
}

export interface ResolvedDriver {
  surface: SurfaceId;
  moduleId: string;
  /** POSIX path of the source file relative to its root. */
  specifier: string;
  /**
   * `file:` URL of the module's source on this machine. Host-side only, never
   * serialized: the CLI transpiles from it into the runtime bundle (ADR-004
   * decision 3).
   */
  sourceUrl: URL;
  verbs: Record<string, DriverVerb>;
  verbsMeta?: Record<string, VerbMeta>;
}

// Registration `exclude` adds to these and never shrinks them. Matched against
// the POSIX path relative to root.
const DEFAULT_EXCLUDES = ["**/*.test.ts", "**/*.spec.ts", "**/_*.ts", "**/_lib/**"] as const;

// `**` spans path segments, `*` stays within one. `?` has no glob meaning here
// but is a regex quantifier, so it is escaped like the other metacharacters.
const GLOB_META = ".+^${}()|[]\\?";
function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (GLOB_META.includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

function matchesAny(posixRel: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => globToRegExp(p).test(posixRel));
}

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

/** Sorted so the same inputs always produce the same registry. */
function listTsFiles(rootPath: string): string[] {
  const out: string[] = [];
  const walk = (dirAbs: string): void => {
    const entries = readdirSync(dirAbs, { withFileTypes: true });
    for (const entry of entries) {
      const childAbs = `${dirAbs}${sep}${entry.name}`;
      // A symlinked directory is not followed. A symlinked .ts file is still
      // listed so the realpath escape check downstream can reject it.
      if (entry.isDirectory()) {
        walk(childAbs);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".ts")) {
        out.push(toPosix(relative(rootPath, childAbs)));
      }
    }
  };
  walk(rootPath);
  return out.sort();
}

export function deriveModuleId(posixRel: string): string {
  return posixRel.replace(/\.ts$/, "");
}

function isDriverVerb(v: unknown): v is DriverVerb {
  if (typeof v === "function") return true;
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const entries = Object.entries(v);
  // Closed to profile names, so a typo (`phon`) is refused here rather than
  // surfacing as no-path on a device the author meant to cover.
  return (
    entries.length > 0 &&
    entries.every(
      ([device, fn]) =>
        (DEVICE_PROFILE_NAMES as readonly string[]).includes(device) && typeof fn === "function",
    )
  );
}

// invalidKeys lets the caller report a non-function entry
// (verbs = { list: fn, create: undefined }) instead of dropping it silently.
function readVerbs(
  mod: Record<string, unknown>,
): { verbs: Record<string, DriverVerb>; invalidKeys: string[] } | undefined {
  const verbs = mod.verbs;
  if (verbs === null || typeof verbs !== "object") return undefined;
  const all = Object.entries(verbs);
  const valid = all.filter(([, fn]) => isDriverVerb(fn));
  const invalidKeys = all.filter(([, fn]) => !isDriverVerb(fn)).map(([k]) => k);
  if (valid.length === 0 && invalidKeys.length === 0) return undefined;
  return { verbs: Object.fromEntries(valid) as Record<string, DriverVerb>, invalidKeys };
}

export interface DriverResolution {
  drivers: ResolvedDriver[];
  diagnostics: Diagnostic[];
}

/**
 * Resolves one driver registration against the filesystem by dynamic import.
 * Collisions across registrations for the same surface are detected by the
 * caller (finalize), which sees every module of the surface.
 */
export async function resolveDriverRegistration(
  reg: DriverRegistration,
): Promise<DriverResolution> {
  const diagnostics: Diagnostic[] = [];
  const drivers: ResolvedDriver[] = [];
  const surface = reg.surface.id;
  const onNoVerbs = reg.onNoVerbs ?? "fail";

  let rootPath: string;
  let realRoot: string;
  try {
    rootPath = fileURLToPath(reg.root);
    // Escape checks below compare real paths, so the root is resolved too.
    realRoot = realpathSync(rootPath);
    // A non-directory root passes realpathSync and would fail later in
    // readdirSync with a raw ENOTDIR.
    if (!statSync(realRoot).isDirectory()) {
      throw new Error("driver root is not a directory");
    }
  } catch {
    diagnostics.push(
      offense(
        "attest.drivers.root-missing",
        `driver root ${reg.root.href} for surface "${surface}" does not exist or is not a directory`,
        surface,
        { root: reg.root.href },
      ),
    );
    return { drivers, diagnostics };
  }

  const excludes = [...DEFAULT_EXCLUDES, ...(reg.exclude ?? [])];
  for (const posixRel of listTsFiles(rootPath)) {
    if (matchesAny(posixRel, excludes)) continue;
    if (reg.include && !matchesAny(posixRel, reg.include)) continue;

    const fileAbs = `${rootPath}${sep}${toPosix(posixRel).split("/").join(sep)}`;
    const moduleId = deriveModuleId(posixRel);

    if (!moduleIdSchema.safeParse(moduleId).success) {
      diagnostics.push(
        offense(
          "attest.drivers.invalid-module-id",
          `driver file "${posixRel}" under surface "${surface}" derives module id "${moduleId}", which is not a kebab-case path id; rename the file to lowercase kebab segments`,
          `${surface}/${moduleId}`,
          { file: posixRel },
        ),
      );
      continue;
    }

    // The file's real location must stay inside the root's real location, or
    // a symlink could pull in code the root never declared.
    let realFile: string;
    try {
      realFile = realpathSync(fileAbs);
    } catch {
      diagnostics.push(
        offense(
          "attest.drivers.import-failed",
          `driver file "${posixRel}" under surface "${surface}" could not be read`,
          `${surface}/${moduleId}`,
          { file: posixRel },
        ),
      );
      continue;
    }
    if (realFile !== realRoot && !realFile.startsWith(`${realRoot}${sep}`)) {
      diagnostics.push(
        offense(
          "attest.drivers.path-escape",
          `driver file "${posixRel}" under surface "${surface}" resolves to "${realFile}", ` +
            `outside its declared root "${realRoot}" (symlink escape)`,
          `${surface}/${moduleId}`,
          { file: posixRel, resolved: realFile },
        ),
      );
      continue;
    }

    let mod: Record<string, unknown>;
    try {
      mod = (await import(pathToFileURL(fileAbs).href)) as Record<string, unknown>;
    } catch (err) {
      diagnostics.push(
        offense(
          "attest.drivers.import-failed",
          `driver file "${posixRel}" under surface "${surface}" failed to import: ` +
            `${(err as Error).message}`,
          `${surface}/${moduleId}`,
          { file: posixRel },
        ),
      );
      continue;
    }

    const read = readVerbs(mod);
    if (read === undefined || Object.keys(read.verbs).length === 0) {
      // `skip` and `warn` apply only when there is no `verbs` export at all. An
      // export whose entries are all invalid is an error that names the keys.
      if (read === undefined && onNoVerbs === "skip") continue;
      diagnostics.push({
        severity: read === undefined && onNoVerbs === "warn" ? "warning" : "error",
        code: "attest.drivers.no-verbs",
        message: `driver file "${posixRel}" under surface "${surface}" exports no \`verbs\`; a matched driver file must export at least one verb (or be covered by excludes)`,
        detail: {
          offender: `${surface}/${moduleId}`,
          file: posixRel,
          ...(read && read.invalidKeys.length > 0 ? { droppedKeys: read.invalidKeys.sort() } : {}),
        },
      });
      continue;
    }
    const { verbs } = read;
    if (read.invalidKeys.length > 0) {
      // The valid verbs still register; each dropped key gets a diagnostic.
      for (const key of [...read.invalidKeys].sort()) {
        diagnostics.push(
          offense(
            "attest.drivers.invalid-verb-value",
            `driver file "${posixRel}" under surface "${surface}" exports \`verbs.${key}\` that is neither a function nor an object of functions keyed by device profile name (${DEVICE_PROFILE_NAMES.join(", ")}); the entry was ignored`,
            `${surface}/${moduleId}/${key}`,
            { file: posixRel, verb: key },
          ),
        );
      }
    }

    // A verb key becomes the `verb` segment of a CallAddress. One that fails
    // verbIdSchema could never be named by a RunSpec, so reject the file here
    // rather than register a dead verb.
    const invalidVerbIds = Object.keys(verbs)
      .filter((v) => !verbIdSchema.safeParse(v).success)
      .sort();
    if (invalidVerbIds.length > 0) {
      for (const verb of invalidVerbIds) {
        diagnostics.push(
          offense(
            "attest.drivers.invalid-verb-id",
            `driver file "${posixRel}" under surface "${surface}" exports verb "${verb}", which is not a camelCase identifier; verb names become call-address segments and must match the verb grammar`,
            `${surface}/${moduleId}/${verb}`,
            { file: posixRel, verb },
          ),
        );
      }
      continue;
    }

    const verbsMeta = (mod.verbsMeta ?? undefined) as Record<string, VerbMeta> | undefined;
    drivers.push({
      surface,
      moduleId,
      specifier: posixRel,
      sourceUrl: pathToFileURL(fileAbs),
      verbs,
      ...(verbsMeta ? { verbsMeta } : {}),
    });
  }

  return { drivers, diagnostics };
}
