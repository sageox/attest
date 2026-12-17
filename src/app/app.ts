import { z } from "zod";
import type { Diagnostic } from "../contracts/diagnostic.js";
import {
  FORBIDDEN_JSON_KEYS,
  type JsonObject,
  type JsonValue,
  findJsonViolation,
} from "../contracts/json.js";
import {
  type ExecutorManifestEntry,
  executorManifestEntrySchema,
} from "../contracts/project-bundle-manifest.js";
import type { CallAddress } from "../contracts/run-spec.js";
import type { ConfigOverrides, ExecutorType } from "../executor/define-executor.js";
import type {
  ActionConstructors,
  AnyInteractionAction,
  EvidencePolicy,
  ExecutorId,
  InteractionAction,
} from "../executor/types.js";
import { type AttestConfig, parseAttestConfig } from "./config.js";
import {
  type DriverRegistration,
  type DriverVerb,
  type ResolvedDriver,
  resolveDriverRegistration,
} from "./drivers.js";
import { AttestError, offense } from "./errors.js";
import {
  type SurfaceDefinition,
  type SurfaceId,
  type SurfaceRef,
  surfaceDefinitionSchema,
} from "./surface.js";

/**
 * Registration calls only accumulate declarations, so call order never matters.
 * finalize() cross-validates everything at once and throws a single
 * {@link AttestError} naming every offender.
 */

type AnyExecutorType = ExecutorType<
  ExecutorId,
  JsonObject,
  AnyInteractionAction,
  ActionConstructors<AnyInteractionAction>
>;

interface ExecutorRegistration {
  type: AnyExecutorType;
  overrides?: JsonObject;
}

export interface FinalizedExecutor {
  id: ExecutorId;
  type: AnyExecutorType;
  /** Defaults merged with validated overrides. */
  config: JsonObject;
  evidence: EvidencePolicy;
  manifestEntry: ExecutorManifestEntry;
}

/**
 * What finalize() returns. It holds declarations only: executors are
 * instantiated from their runtime factories in the daemon.
 */
export interface FinalizedRegistry {
  config: AttestConfig;
  surfaces: ReadonlyMap<SurfaceId, SurfaceDefinition>;
  drivers: readonly ResolvedDriver[];
  executors: readonly FinalizedExecutor[];
  sessionProvider: unknown;
  /** Non-error diagnostics from finalize; error-severity ones throw instead. */
  diagnostics: readonly Diagnostic[];
  /** Throws an AttestError naming the address when it does not resolve. */
  resolveVerb(address: CallAddress): DriverVerb;
}

export interface AttestApp {
  readonly config: AttestConfig;
  registerSurface<S extends SurfaceId>(definition: SurfaceDefinition<S>): SurfaceRef<S>;
  registerDrivers(registration: DriverRegistration): void;
  registerExecutor<
    E extends ExecutorId,
    Config extends JsonObject,
    Action extends InteractionAction<E, string, JsonObject, unknown>,
    Actions extends ActionConstructors<Action>,
  >(
    executorType: ExecutorType<E, Config, Action, Actions>,
    overrides?: ConfigOverrides<Config>,
  ): void;
  useSessionProvider(provider: unknown): void;
  finalize(): Promise<FinalizedRegistry>;
}

function isPlainObject(v: unknown): v is JsonObject {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function describeNonObject(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

/**
 * Deep-merges executor defaults with overrides; overrides may only change
 * declared values. With `deferShapeToSchema` (the executor has a config schema)
 * undeclared keys and object/scalar shape flips pass through for that schema to
 * judge: a default shows only one variant of a union field and none of the keys
 * of an open record, so the merge alone would reject legitimate overrides.
 */
function mergeExecutorConfig(
  id: ExecutorId,
  defaults: JsonObject,
  overrides: JsonObject,
  path: string,
  diagnostics: Diagnostic[],
  deferShapeToSchema: boolean,
): JsonObject {
  const merged: JsonObject = { ...defaults };
  for (const [key, overrideValue] of Object.entries(overrides)) {
    const keyPath = path ? `${path}.${key}` : key;
    // A JSON-parsed override can carry `__proto__` as an own key. Assigning it
    // onto `merged` below would invoke the prototype setter and drop the key
    // with no diagnostic, so reject these keys outright.
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      diagnostics.push(
        offense(
          "attest.registration.invalid-executor-override",
          `executor "${id}" override sets "${keyPath}", a prototype-pollution key (${[...FORBIDDEN_JSON_KEYS].join(", ")} are rejected); overrides may only change declared config values`,
          id,
          { key: keyPath },
        ),
      );
      continue;
    }
    if (!Object.hasOwn(defaults, key)) {
      if (deferShapeToSchema) {
        merged[key] = overrideValue as JsonValue;
        continue;
      }
      diagnostics.push(
        offense(
          "attest.registration.invalid-executor-override",
          `executor "${id}" override sets "${keyPath}", which is not a declared config key; overrides may only change declared values, not add or replace identity/runtime`,
          id,
          { key: keyPath },
        ),
      );
      continue;
    }
    const defaultValue = defaults[key];
    if (isPlainObject(defaultValue) && isPlainObject(overrideValue)) {
      merged[key] = mergeExecutorConfig(
        id,
        defaultValue,
        overrideValue,
        keyPath,
        diagnostics,
        deferShapeToSchema,
      );
    } else if (
      isPlainObject(defaultValue) !== isPlainObject(overrideValue) &&
      !deferShapeToSchema
    ) {
      diagnostics.push(
        offense(
          "attest.registration.invalid-executor-override",
          `executor "${id}" override for "${keyPath}" changes the config shape (${isPlainObject(defaultValue) ? "object→scalar" : "scalar→object"}); overrides may only change values of the declared shape`,
          id,
          { key: keyPath },
        ),
      );
    } else {
      merged[key] = overrideValue as JsonValue;
    }
  }
  return merged;
}

/**
 * A plain `z.object` strips undeclared keys and still succeeds, and finalize
 * discards the parsed output, so a stripped key would reach the manifest
 * unvalidated. Returns the first key path present in the merged input but
 * absent from the parsed output, or null.
 */
function firstStrippedConfigKey(input: JsonObject, parsed: unknown, path: string): string | null {
  if (!isPlainObject(parsed)) return path || "<root>";
  for (const [key, value] of Object.entries(input)) {
    const keyPath = path ? `${path}.${key}` : key;
    if (!Object.hasOwn(parsed, key)) return keyPath;
    const nested = firstStrippedConfigValue(value, parsed[key], keyPath);
    if (nested !== null) return nested;
  }
  return null;
}

/**
 * The merge copies arrays through wholesale, so a stripped key inside an array
 * element is only found by comparing element by element.
 */
function firstStrippedConfigValue(value: JsonValue, parsed: unknown, path: string): string | null {
  if (isPlainObject(value)) return firstStrippedConfigKey(value, parsed, path);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const parsedElement = Array.isArray(parsed) ? parsed[i] : undefined;
      const nested = firstStrippedConfigValue(value[i], parsedElement, `${path}[${i}]`);
      if (nested !== null) return nested;
    }
  }
  return null;
}

// Re-validated at finalize because a hand-built type can bypass defineExecutor.
const executorRuntimeSchema = executorManifestEntrySchema.pick({ id: true, runtime: true });

// Surface, module id and verb slugs cannot contain a space (run-spec.ts
// grammars), so the joined key is unambiguous.
function addressKey(surface: string, moduleId: string, verb: string): string {
  return `${surface} ${moduleId} ${verb}`;
}

// Specifiers are root-relative, so modules under different roots can share one;
// resolving against the root gives a file URL unique across roots. The trailing
// slash makes URL resolution treat the root as a directory.
function driverOrigin(root: URL, specifier: string): string {
  const base = root.href.endsWith("/") ? root.href : `${root.href}/`;
  return new URL(specifier, base).href;
}

export function createAttestApp(rawConfig: unknown): AttestApp {
  const config = parseAttestConfig(rawConfig);

  const surfaceRegs: SurfaceDefinition[] = [];
  const driverRegs: DriverRegistration[] = [];
  const executorRegs: ExecutorRegistration[] = [];
  // The adapter constructed in config (ADR-004 decision 7); useSessionProvider()
  // overrides it.
  let sessionProvider: unknown = config.provider;

  const app: AttestApp = {
    config,

    registerSurface<S extends SurfaceId>(definition: SurfaceDefinition<S>): SurfaceRef<S> {
      surfaceRegs.push(definition);
      // A forged registration (null, an array, a scalar) has no `.id`. Return a
      // sentinel ref and let finalize report it instead of throwing here.
      const id = (isPlainObject(definition) ? definition.id : undefined) as S;
      return { kind: "attest.surfaceRef", id };
    },

    registerDrivers(registration: DriverRegistration): void {
      driverRegs.push(registration);
    },

    registerExecutor(executorType, overrides): void {
      executorRegs.push({
        type: executorType as unknown as AnyExecutorType,
        overrides: overrides as JsonObject | undefined,
      });
    },

    useSessionProvider(provider: unknown): void {
      sessionProvider = provider;
    },

    async finalize(): Promise<FinalizedRegistry> {
      const diagnostics: Diagnostic[] = [];

      const surfaces = new Map<SurfaceId, SurfaceDefinition>();
      for (const def of surfaceRegs) {
        // A forged registration becomes a diagnostic, not a TypeError. typeof checks
        // rather than isPlainObject keep `def` typed as SurfaceDefinition below.
        if (def === null || typeof def !== "object" || Array.isArray(def)) {
          diagnostics.push(
            offense(
              "attest.registration.invalid-surface-metadata",
              `registerSurface was given ${describeNonObject(def)} instead of a surface definition; register a definition built by defineSurface`,
              "<invalid-surface>",
            ),
          );
          continue;
        }
        const parsed = surfaceDefinitionSchema.safeParse(def);
        if (!parsed.success) {
          diagnostics.push(
            offense(
              "attest.registration.invalid-surface-metadata",
              `surface "${String(def.id)}" has invalid metadata: ${z.prettifyError(parsed.error)}`,
              String(def.id),
            ),
          );
          continue;
        }
        if (surfaces.has(def.id)) {
          diagnostics.push(
            offense(
              "attest.registration.duplicate-surface-id",
              `surface id "${def.id}" is registered more than once; surface ids must be unique`,
              def.id,
            ),
          );
          continue;
        }
        surfaces.set(def.id, def);
      }

      const executors: FinalizedExecutor[] = [];
      const seenExecutorIds = new Set<ExecutorId>();
      for (const reg of executorRegs) {
        const { type, overrides } = reg;
        // registerExecutor stores its argument unchecked; gate the shape so a forged
        // registration becomes a diagnostic rather than a TypeError.
        if (!isPlainObject(type)) {
          diagnostics.push(
            offense(
              "attest.registration.invalid-executor-type",
              `registerExecutor was given ${describeNonObject(type)} instead of an executor type; register a type built by defineExecutor`,
              "<invalid-executor>",
            ),
          );
          continue;
        }
        const runtimeParse = executorRuntimeSchema.safeParse({
          id: type.id,
          runtime: type.runtime,
        });
        if (!runtimeParse.success) {
          diagnostics.push(
            offense(
              "attest.registration.invalid-runtime-metadata",
              `executor "${String(type.id)}" has invalid runtime metadata: ${z.prettifyError(runtimeParse.error)}`,
              String(type.id),
            ),
          );
          continue;
        }
        if (seenExecutorIds.has(type.id)) {
          diagnostics.push(
            offense(
              "attest.registration.duplicate-executor-id",
              `executor id "${type.id}" is registered more than once; executor ids must be unique`,
              type.id,
            ),
          );
          continue;
        }
        seenExecutorIds.add(type.id);

        // Must precede the JSON walk and the spread: `{ ...defaults }` turns [], 42
        // or null into {}, and findJsonViolation accepts all three.
        if (!isPlainObject(type.defaults)) {
          diagnostics.push(
            offense(
              "attest.registration.invalid-executor-defaults",
              `executor "${type.id}" defaults must be a JSON object, not ${describeNonObject(type.defaults)}`,
              type.id,
            ),
          );
          continue;
        }
        // A non-JSON default (a URL, a Date) would spread to {} and then pass the
        // schema. defineExecutor runs the same check; a hand-built type skips it.
        const defaultsViolation = findJsonViolation(type.defaults);
        if (defaultsViolation) {
          diagnostics.push(
            offense(
              "attest.registration.invalid-executor-defaults",
              `executor "${type.id}" defaults are not JSON-serializable: ` +
                `found ${defaultsViolation.reason} at ${defaultsViolation.path}`,
              type.id,
              { path: defaultsViolation.path },
            ),
          );
          continue;
        }

        const configSchema = (type as { configSchema?: unknown }).configSchema;
        // A forged type's configSchema can be anything, including null; check
        // before reading `.safeParse`.
        const hasConfigSchema =
          configSchema !== null &&
          (typeof configSchema === "object" || typeof configSchema === "function") &&
          typeof (configSchema as { safeParse?: unknown }).safeParse === "function";

        let mergedConfig: JsonObject = { ...(type.defaults as JsonObject) };
        if (overrides !== undefined) {
          // The merge's Object.entries walk silently ignores a non-object override
          // ([], 42) and throws on null.
          if (!isPlainObject(overrides)) {
            diagnostics.push(
              offense(
                "attest.registration.invalid-executor-override",
                `executor "${type.id}" override must be a JSON object, not ${describeNonObject(overrides)}`,
                type.id,
              ),
            );
            continue;
          }
          const violation = findJsonViolation(overrides);
          if (violation) {
            diagnostics.push(
              offense(
                "attest.registration.invalid-executor-override",
                `executor "${type.id}" override is not JSON-serializable: ` +
                  `found ${violation.reason} at ${violation.path}`,
                type.id,
                { path: violation.path },
              ),
            );
            continue;
          }
          const before = diagnostics.length;
          mergedConfig = mergeExecutorConfig(
            type.id,
            mergedConfig,
            overrides,
            "",
            diagnostics,
            hasConfigSchema,
          );
          if (diagnostics.length > before) continue;
        }

        // Catches what the manifest JSON grammar accepts: primitive-type flips,
        // value-domain violations and the shape flips the merge deferred. The
        // parse output is discarded so schema defaults or coercion cannot rewrite
        // the registered config.
        if (hasConfigSchema) {
          const schemaParse = (configSchema as z.ZodType).safeParse(mergedConfig);
          if (!schemaParse.success) {
            diagnostics.push(
              offense(
                "attest.registration.invalid-executor-override",
                `executor "${type.id}" merged config violates its config schema: ${z.prettifyError(schemaParse.error)}`,
                type.id,
              ),
            );
            continue;
          }
          // A plain z.object succeeds by stripping undeclared keys. The parsed output
          // is discarded, so such a key would reach the manifest unvalidated.
          const stripped = firstStrippedConfigKey(mergedConfig, schemaParse.data, "");
          if (stripped !== null) {
            // Without overrides the stripped key comes from the type's own defaults,
            // so the message names the real source.
            const source =
              overrides === undefined
                ? `defaults set "${stripped}"`
                : `override sets "${stripped}"`;
            diagnostics.push(
              offense(
                "attest.registration.invalid-executor-override",
                `executor "${type.id}" ${source}, which its config schema does not declare; overrides may only change declared values, not add or replace identity/runtime`,
                type.id,
                { key: stripped },
              ),
            );
            continue;
          }
        }

        const manifestParse = executorManifestEntrySchema.safeParse({
          id: type.id,
          runtime: type.runtime,
          config: mergedConfig,
          evidence: type.evidence,
        });
        if (!manifestParse.success) {
          diagnostics.push(
            offense(
              "attest.registration.invalid-executor-override",
              `executor "${type.id}" merged config is invalid: ${z.prettifyError(manifestParse.error)}`,
              type.id,
            ),
          );
          continue;
        }
        executors.push({
          id: type.id,
          type,
          config: manifestParse.data.config,
          // From the validated manifest entry, so the two cannot drift.
          evidence: manifestParse.data.evidence,
          manifestEntry: manifestParse.data,
        });
      }

      // Sorted so the output is independent of registerExecutor call order. Ids
      // are unique here, so the order is total.
      executors.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      // --- Drivers: load modules, then per-surface collision detection -----
      const drivers: ResolvedDriver[] = [];
      // (surface, moduleId) -> every module claiming that address, with its
      // registration root. The whole group is kept, not just the first arrival, so
      // collision diagnostics do not depend on registration order.
      interface Origin {
        driver: ResolvedDriver;
        root: URL;
      }
      const perAddress = new Map<string, Origin[]>();
      // Collected and sorted after the loop so the diagnostics do not depend on
      // registerDrivers call order.
      const driverDiagnostics: Diagnostic[] = [];

      for (const reg of driverRegs) {
        // A forged registration (null, an array, a non-object surface or root)
        // becomes a diagnostic instead of a TypeError on `reg.surface.id` or
        // `reg.root.href`.
        const badSurface =
          reg === null ||
          typeof reg !== "object" ||
          Array.isArray(reg) ||
          reg.surface === null ||
          typeof reg.surface !== "object" ||
          Array.isArray(reg.surface);
        const badRoot = !badSurface && (reg.root === null || typeof reg.root !== "object");
        if (badSurface || badRoot) {
          driverDiagnostics.push(
            offense(
              "attest.registration.invalid-driver-registration",
              reg === null || typeof reg !== "object" || Array.isArray(reg)
                ? `registerDrivers was given ${describeNonObject(reg)} instead of a driver registration; pass { surface, root } where surface is the ref returned by registerSurface`
                : badRoot
                  ? `registerDrivers registration has an invalid \`root\` (${describeNonObject(reg.root)}); pass the file:// URL of the driver directory`
                  : `registerDrivers registration has an invalid \`surface\` (${describeNonObject(reg.surface)}); pass the SurfaceRef returned by registerSurface`,
              "<invalid-drivers>",
            ),
          );
          continue;
        }
        const surfaceId = reg.surface.id;
        if (!surfaces.has(surfaceId)) {
          driverDiagnostics.push(
            offense(
              "attest.registration.unknown-surface",
              `registerDrivers references surface "${surfaceId}", which was never registered; register it with app.registerSurface (order does not matter)`,
              surfaceId,
              { root: reg.root.href },
            ),
          );
          continue;
        }
        const { drivers: resolved, diagnostics: driverDiags } =
          await resolveDriverRegistration(reg);
        driverDiagnostics.push(...driverDiags);

        for (const driver of resolved) {
          const key = `${driver.surface} ${driver.moduleId}`;
          let group = perAddress.get(key);
          if (!group) {
            group = [];
            perAddress.set(key, group);
            // Only the first arrival goes into `drivers`; a collision throws before
            // the verb index is built.
            drivers.push(driver);
          }
          group.push({ driver, root: reg.root });
        }
      }

      driverDiagnostics.sort((a, b) => {
        const ka = `${a.code} ${String(a.detail?.offender ?? "")} ${a.message}`;
        const kb = `${b.code} ${String(b.detail?.offender ?? "")} ${b.message}`;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      diagnostics.push(...driverDiagnostics);

      // Sorted keys keep collision diagnostics independent of registration order.
      for (const key of [...perAddress.keys()].sort()) {
        const group = perAddress.get(key);
        if (!group || group.length < 2) continue;
        const { surface: surfaceId, moduleId } = group[0].driver;
        const files = group.map((o) => driverOrigin(o.root, o.driver.specifier)).sort();
        // A verb exported by two or more colliding modules makes this a duplicate
        // verb address rather than a slug collision. Naming the smallest shared
        // verb keeps the diagnostic order-independent.
        const verbCounts = new Map<string, number>();
        for (const { driver } of group) {
          for (const verb of Object.keys(driver.verbs)) {
            verbCounts.set(verb, (verbCounts.get(verb) ?? 0) + 1);
          }
        }
        const sharedVerb = [...verbCounts.entries()]
          .filter(([, n]) => n >= 2)
          .map(([verb]) => verb)
          .sort()[0];
        if (sharedVerb !== undefined) {
          diagnostics.push(
            offense(
              "attest.drivers.duplicate-verb",
              `verb "${surfaceId}/${moduleId}/${sharedVerb}" is defined by more than one driver module ` +
                `(${files.join(", ")}); a verb address must be unique`,
              `${surfaceId}/${moduleId}/${sharedVerb}`,
              { files },
            ),
          );
        } else {
          diagnostics.push(
            offense(
              "attest.drivers.module-slug-collision",
              `module id "${surfaceId}/${moduleId}" is claimed by more than one driver module ` +
                `(${files.join(", ")}); module ids must be unique per surface`,
              `${surfaceId}/${moduleId}`,
              { files },
            ),
          );
        }
      }

      // Only error-severity diagnostics abort. Warnings (onNoVerbs: "warn") are
      // returned on the registry.
      const errors = diagnostics.filter((d) => d.severity === "error");
      if (errors.length > 0) {
        throw new AttestError(
          errors,
          `app finalization failed with ${errors.length} error(s): ${errors.map((d) => d.message).join("; ")}`,
        );
      }
      const warnings = diagnostics.filter((d) => d.severity !== "error");

      // Sorted so the output is independent of registerDrivers call order;
      // (surface, moduleId) is unique here.
      drivers.sort((a, b) =>
        a.surface === b.surface
          ? a.moduleId < b.moduleId
            ? -1
            : a.moduleId > b.moduleId
              ? 1
              : 0
          : a.surface < b.surface
            ? -1
            : 1,
      );

      const verbIndex = new Map<string, DriverVerb>();
      for (const driver of drivers) {
        for (const [verb, fn] of Object.entries(driver.verbs)) {
          verbIndex.set(addressKey(driver.surface, driver.moduleId, verb), fn);
        }
      }

      return {
        config,
        surfaces,
        drivers,
        executors,
        sessionProvider,
        diagnostics: warnings,
        resolveVerb(address: CallAddress): DriverVerb {
          const fn = verbIndex.get(addressKey(address.surface, address.module, address.verb));
          if (fn === undefined) {
            throw AttestError.of(
              offense(
                "attest.compile.unresolved-address",
                `call address ${address.surface}/${address.module}/${address.verb} does not resolve against the driver registry`,
                `${address.surface}/${address.module}/${address.verb}`,
              ),
            );
          }
          return fn;
        },
      };
    },
  };

  return app;
}
