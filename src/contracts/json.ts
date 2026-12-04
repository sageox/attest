import { z } from "zod";

/**
 * Everything that crosses a trust boundary is JSON. Zod alone stack-overflows
 * on cycles and reads host objects like URL as `{}`, so values built in-process
 * also go through {@link findJsonViolation}.
 */

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

export const jsonObjectSchema: z.ZodType<JsonObject> = z.lazy(() =>
  z.record(z.string(), jsonValueSchema),
);

export interface JsonViolation {
  /** Dotted/bracketed path from the root to the offending value. */
  path: string;
  reason: string;
}

function describeNonJson(value: unknown): string | undefined {
  switch (typeof value) {
    case "function":
      return "function";
    case "undefined":
      return "undefined";
    case "symbol":
      return "symbol";
    case "bigint":
      return "bigint";
    case "number":
      return Number.isFinite(value) ? undefined : "non-finite number";
    default:
      return undefined;
  }
}

/**
 * Returns the first thing that would not survive
 * `JSON.parse(JSON.stringify(value))` unchanged (functions, undefined, symbols,
 * bigints, non-finite numbers, class or host instances, cycles), or undefined
 * for plain JSON.
 */
export function findJsonViolation(value: unknown, path = "$"): JsonViolation | undefined {
  // Ancestors (not a global seen-set): shared subtrees are legal JSON, only
  // a value containing itself is a cycle.
  const ancestors = new Set<object>();

  function walk(v: unknown, p: string): JsonViolation | undefined {
    const primitiveReason = describeNonJson(v);
    if (primitiveReason) return { path: p, reason: primitiveReason };
    if (v === null || typeof v !== "object") return undefined;
    if (ancestors.has(v)) return { path: p, reason: "circular reference" };
    ancestors.add(v);
    try {
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          const hit = walk(v[i], `${p}[${i}]`);
          if (hit) return hit;
        }
        return undefined;
      }
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) {
        const name = (v as object).constructor?.name ?? "unknown";
        return { path: p, reason: `non-plain object (instance of ${name})` };
      }
      for (const [key, child] of Object.entries(v)) {
        const hit = walk(child, `${p}.${key}`);
        if (hit) return hit;
      }
      return undefined;
    } finally {
      ancestors.delete(v);
    }
  }

  return walk(value, path);
}

/**
 * Finds a circular reference only, ignoring every other violation.
 * {@link findJsonViolation} returns the first violation of any kind, so an
 * earlier `Date` or `undefined` can mask a cycle that then overflows a lazy
 * recursive schema. Descends by `Object.entries` regardless of prototype,
 * matching z.record's reach.
 */
export function findJsonCycle(value: unknown, path = "$"): JsonViolation | undefined {
  const ancestors = new Set<object>();

  function walk(v: unknown, p: string): JsonViolation | undefined {
    if (v === null || typeof v !== "object") return undefined;
    if (ancestors.has(v)) return { path: p, reason: "circular reference" };
    ancestors.add(v);
    try {
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          const hit = walk(v[i], `${p}[${i}]`);
          if (hit) return hit;
        }
        return undefined;
      }
      for (const [key, child] of Object.entries(v)) {
        const hit = walk(child, `${p}.${key}`);
        if (hit) return hit;
      }
      return undefined;
    } finally {
      ancestors.delete(v);
    }
  }

  return walk(value, path);
}

/**
 * Own keys rejected on the wire. JSON.parse makes `__proto__` an enumerable own
 * key, but z.record's rebuild silently drops it; `constructor` and `prototype`
 * are prototype-pollution vectors. Guard raw input before any record parse.
 */
export const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Returns the path of the first {@link FORBIDDEN_JSON_KEYS} own key, or
 * undefined. Must run on the pre-parse value: z.record's output has already
 * dropped an own `__proto__`. `seen` keeps a cyclic value from hanging the walk.
 */
export function findForbiddenKey(
  value: unknown,
  path: string,
  seen = new WeakSet<object>(),
): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbiddenKey(value[i], `${path}[${i}]`, seen);
      if (hit) return hit;
    }
    return undefined;
  }
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) return `${path}.${key}`;
    const hit = findForbiddenKey(child, `${path}.${key}`, seen);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Thrown when a raw wire document carries a {@link FORBIDDEN_JSON_KEYS} own key
 * anywhere in its tree. {@link parseVersioned} sweeps the whole document before
 * any schema runs, because z.record and z.strictObject silently drop an own
 * `__proto__`.
 */
export class ForbiddenKeyError extends Error {
  readonly component: string;
  readonly path: string;

  constructor(component: string, path: string) {
    super(
      `${component} carries a prototype-pollution key at ${path}; ` +
        `keys ${[...FORBIDDEN_JSON_KEYS].join(", ")} are rejected on the wire (they are silently dropped by record/strictObject parsing)`,
    );
    this.name = "ForbiddenKeyError";
    this.component = component;
    this.path = path;
  }
}

/**
 * A POSIX-style path relative to a declared root that cannot escape it: no
 * absolute path, no Windows drive prefix, no URI or scheme prefix, no `..`
 * segment.
 */
export const relativePathSchema = z
  .string()
  .min(1)
  .refine((p) => {
    // Leading `/`/`\\` also covers the protocol-relative `//host` form.
    if (p.startsWith("/") || p.startsWith("\\")) return false;
    // A scheme prefix (`file:`, `https:`, or a Windows drive `C:`) would let a
    // `new URL(path, root)` consumer escape the root.
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(p)) return false;
    return p.split(/[/\\]/).every((seg) => seg !== "..");
  }, "path must be relative to its root and must not escape it (no leading /, no scheme/URI prefix, no .. segment)");

/**
 * One path segment a reader may join into a filesystem path: nonempty, no
 * separator, no dot segment. Identity fields such as `persona` sit above the
 * evidence leaf path, so a value of `..` would walk a reader out of the
 * per-session directory.
 */
export const pathSegmentSchema = relativePathSchema.refine(
  (s) => !s.includes("/") && !s.includes("\\") && s !== ".",
  'path segment must name exactly one directory entry (no "/" or "\\", not "." or "..")',
);

/** Thrown when a JSON-only contract receives a value that cannot round-trip. */
export class JsonSerializationError extends Error {
  readonly component: string;
  readonly violation: JsonViolation;

  constructor(component: string, violation: JsonViolation) {
    super(`${component} must be JSON-serializable: found ${violation.reason} at ${violation.path}`);
    this.name = "JsonSerializationError";
    this.component = component;
    this.violation = violation;
  }
}

/**
 * Enforces JSON-only content and returns the round-tripped copy, so the caller
 * holds exactly what a reader on the other side of the wire would see.
 */
export function toJsonOnly(component: string, input: unknown): unknown {
  const violation = findJsonViolation(input);
  if (violation) throw new JsonSerializationError(component, violation);
  return JSON.parse(JSON.stringify(input));
}
