/**
 * Evaluates assertions and exports over the transport envelope as generic
 * JSON. This module must import no verb-specific result type; a module-graph
 * test enforces that.
 *
 * The grammar is a bounded `<selector> ==|!= <literal>` mirrored from
 * contracts/run-spec.ts `assertionSchema`. Widen the regex there and this
 * parser together.
 */

import type { JsonValue } from "../../contracts/json.js";

export class SubstitutionError extends Error {
  constructor(missingVar: string) {
    super(`missing substitution variable: ${missingVar}`);
    this.name = "SubstitutionError";
  }
}

// Only a whole-string `$UPPER` leaf substitutes; there is no interpolation
// inside a larger string.
const WHOLE_PLACEHOLDER = /^\$([A-Z][A-Z0-9_]*)$/;

/**
 * Substitutes values only, never object keys. A placeholder still unbound at
 * dispatch throws {@link SubstitutionError} rather than sending `$NAME`.
 */
export function substituteBody(value: JsonValue, vars: Record<string, string>): JsonValue {
  if (typeof value === "string") {
    const m = WHOLE_PLACEHOLDER.exec(value);
    if (!m) return value;
    const name = m[1];
    if (name === undefined || !Object.prototype.hasOwnProperty.call(vars, name)) {
      throw new SubstitutionError(name ?? value);
    }
    const bound = vars[name];
    if (bound === undefined) throw new SubstitutionError(name);
    return bound;
  }
  if (Array.isArray(value)) return value.map((v) => substituteBody(v, vars));
  if (value !== null && typeof value === "object") {
    const out: { [k: string]: JsonValue } = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteBody(v, vars);
    return out;
  }
  return value;
}

/** The var names {@link substituteBody} would replace. */
export function bodyPlaceholders(value: JsonValue, into: Set<string> = new Set()): Set<string> {
  if (typeof value === "string") {
    const name = WHOLE_PLACEHOLDER.exec(value)?.[1];
    if (name !== undefined) into.add(name);
  } else if (Array.isArray(value)) {
    for (const v of value) bodyPlaceholders(v, into);
  } else if (value !== null && typeof value === "object") {
    for (const v of Object.values(value)) bodyPlaceholders(v, into);
  }
  return into;
}

// A placeholder in the literal slot, in either form the grammar admits:
//   bare `$VAR`     literalized by value type, so a digit-shaped export matches
//                   a numeric field (`.data.count == $COUNT`).
//   quoted `"$VAR"` forced string, so a digit-shaped string field (an OTP, a
//                   zip code) matches as a string (`.data.code == "$CODE"`).
// Both must substitute: the grammar accepts an unsubstituted `"$VAR"` as a
// plain string literal, which would compare against the text `$VAR`.
// Group 1 is the quoted name, group 2 the bare name; exactly one is set.
const ASSERT_PLACEHOLDER_TAIL = /(?:"\$([A-Z][A-Z0-9_]*)"|\$([A-Z][A-Z0-9_]*))$/;

const NUMBER_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;

/**
 * Exports are always stringified scalars (the number 42 exports as `"42"`). A
 * value that re-parses as a number, boolean or null is emitted raw so
 * `.data.count == $COUNT` can match a numeric field; everything else is
 * JSON-quoted.
 */
function literalizeAssertionValue(value: string): string {
  if (value === "true" || value === "false" || value === "null") return value;
  if (NUMBER_LITERAL_RE.test(value)) return value;
  return JSON.stringify(value);
}

/** The var an assertion's literal slot references, bare or quoted, if any. */
export function assertionPlaceholder(expr: string): string | undefined {
  const m = ASSERT_PLACEHOLDER_TAIL.exec(expr);
  return m === null ? undefined : (m[1] ?? m[2]);
}

/**
 * Uses a function replacement because `String.prototype.replace` reinterprets
 * `$1`/`$&` inside a replacement string, which would mangle a value containing
 * `$`. A missing var throws {@link SubstitutionError}.
 */
export function substituteAssertionExpr(expr: string, vars: Record<string, string>): string {
  const m = ASSERT_PLACEHOLDER_TAIL.exec(expr);
  if (!m) return expr;
  const quotedName = m[1];
  const name = quotedName ?? m[2];
  if (name === undefined || !Object.prototype.hasOwnProperty.call(vars, name)) {
    throw new SubstitutionError(name ?? expr);
  }
  const value = vars[name];
  if (value === undefined) throw new SubstitutionError(name);
  const replacement =
    quotedName !== undefined ? JSON.stringify(value) : literalizeAssertionValue(value);
  return expr.replace(ASSERT_PLACEHOLDER_TAIL, () => replacement);
}

export class AssertionParseError extends Error {
  constructor(expr: string, message: string) {
    super(`failed to parse assertion \`${expr}\`: ${message}`);
    this.name = "AssertionParseError";
  }
}

export interface ComparisonAssertion {
  op: "==" | "!=";
  selector: string;
  value: JsonValue;
}

// A `$UPPER` placeholder is not a literal here: it must be substituted before
// parse, so a leftover one never becomes a literal-text comparison.
const SELECTOR_SRC = String.raw`\.[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])*`;
const ASSERT_RE = new RegExp(`^(${SELECTOR_SRC})\\s*(==|!=)\\s*(.+)$`);

export function parseComparisonAssertion(expr: string): ComparisonAssertion {
  const trimmed = expr.trim();
  const m = ASSERT_RE.exec(trimmed);
  if (!m || m[1] === undefined || m[2] === undefined || m[3] === undefined) {
    throw new AssertionParseError(trimmed, "expected `<.selector> ==|!= <literal>`");
  }
  return {
    selector: m[1],
    op: m[2] as "==" | "!=",
    value: parseLiteral(m[3].trim(), trimmed),
  };
}

function parseLiteral(raw: string, fullExpr: string): JsonValue {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw) as JsonValue;
    } catch (e) {
      throw new AssertionParseError(fullExpr, `bad string literal ${raw}: ${(e as Error).message}`);
    }
  }
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  throw new AssertionParseError(fullExpr, `unsupported literal: ${raw}`);
}

export interface AssertionResult {
  ok: boolean;
  /** Human-readable reason on failure; absent on pass. */
  reason?: string;
  /** The value the selector resolved to, set on pass and fail. */
  actual?: JsonValue;
}

/** Selectors address the whole envelope: `.status` is infra, `.data` is the business result. */
export function evaluateComparison(
  envelope: JsonValue,
  assertion: ComparisonAssertion,
): AssertionResult {
  const actual = readPath(envelope, assertion.selector);
  const equal = deepEqual(actual, assertion.value);
  const ok = assertion.op === "==" ? equal : !equal;
  if (ok) return { ok: true, actual };
  return {
    ok: false,
    actual,
    reason: `${assertion.selector} ${assertion.op} ${formatValue(assertion.value)} but got ${formatValue(actual)}`,
  };
}

/**
 * Returns the stringified scalar (jq `-r` semantics), or null when the path
 * does not resolve to a scalar.
 */
export function resolveExport(envelope: JsonValue, selector: string): string | null {
  const v = readPath(envelope, selector);
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}

// Own-property access only: matches jq field semantics and keeps authored
// selectors from reaching `.constructor` or `.__proto__`.
const SELECTOR_TOKEN_RE = /\.([A-Za-z_][A-Za-z0-9_]*)|\[(\d+)\]/g;

function readPath(root: JsonValue, selector: string): JsonValue | undefined {
  let cur: JsonValue | undefined = root;
  SELECTOR_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null = SELECTOR_TOKEN_RE.exec(selector);
  while (match !== null) {
    if (cur === null || cur === undefined) return undefined;
    const field = match[1];
    const index = match[2];
    if (field !== undefined) {
      if (typeof cur !== "object" || Array.isArray(cur)) return undefined;
      if (!Object.prototype.hasOwnProperty.call(cur, field)) return undefined;
      cur = (cur as { [k: string]: JsonValue })[field];
    } else if (index !== undefined) {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[Number(index)];
    }
    match = SELECTOR_TOKEN_RE.exec(selector);
  }
  return cur;
}

/**
 * The array and object branches are unreachable through the assertion grammar,
 * whose literals are scalar. They are exported behaviour and unit-tested
 * directly.
 */
export function deepEqual(a: JsonValue | undefined, b: JsonValue): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i] as JsonValue)) return false;
    return true;
  }
  const ao = a as { [k: string]: JsonValue };
  const bo = b as { [k: string]: JsonValue };
  const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
  for (const k of keys) if (!deepEqual(ao[k], bo[k] as JsonValue)) return false;
  return true;
}

function formatValue(v: JsonValue | undefined): string {
  if (v === undefined) return "undefined";
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
