// Classifies where each `$VAR` a scenario's specs reference gets its value.
//
//   capture, outline-row   compile-time `inputs` entries.
//   caller                 an exec-time `--var` override; never emitted by the
//                          static compiler.
//   judgment               none of the others: the value is inferred from
//                          scenario intent, which no re-run can re-derive.
//   persona-default, export, runtime
//                          resolved by the runner at dispatch; neither inputs
//                          nor judgment.

import { RESERVED_EXPORT_NAMES } from "../contracts/run-spec.js";

// The set the RunSpec contract reserves, imported so a new reserved name is
// added in one place.
export const TRUSTED_RUNTIME_VARS: ReadonlySet<string> = new Set(RESERVED_EXPORT_NAMES);

/** Filled per actor from the persona corpus, so a reference is never external input. */
export const PERSONA_DEFAULT_VARS: ReadonlySet<string> = new Set(["NAME", "EMAIL", "PASSWORD"]);

export type ParamClass =
  | "capture"
  | "outline-row"
  | "caller"
  | "persona-default"
  | "export"
  | "runtime"
  | "judgment";

export interface ParamContext {
  /** UPPERCASE placeholder names any step captured (excludes the {persona} actor). */
  captures: ReadonlySet<string>;
  /** UPPERCASE Scenario Outline Examples column keys (HEADER_UPPER). */
  outlineColumns: ReadonlySet<string>;
  /** UPPERCASE export names any step in the scenario defines. */
  exports: ReadonlySet<string>;
}

/** The order is the precedence. `caller` is unreachable statically. */
export function classifyParam(name: string, ctx: ParamContext): ParamClass {
  if (ctx.captures.has(name)) return "capture";
  if (ctx.outlineColumns.has(name)) return "outline-row";
  if (PERSONA_DEFAULT_VARS.has(name)) return "persona-default";
  if (ctx.exports.has(name)) return "export";
  if (TRUSTED_RUNTIME_VARS.has(name)) return "runtime";
  return "judgment";
}

// Only UPPERCASE names are runner substitution vars; `$foo` is ignored.
const VAR_REF = /\$\{?([A-Z][A-Z0-9_]*)\}?/g;

export function collectVarRefs(text: string, into: Set<string>): void {
  for (const m of text.matchAll(VAR_REF)) into.add(m[1]);
}

/**
 * Every `$VAR` a RunSpec references. Call addresses are literal and export
 * names are definitions, so neither is scanned.
 */
export function collectSpecVarRefs(spec: unknown, into: Set<string>): void {
  if (spec === null || typeof spec !== "object") return;
  const s = spec as Record<string, unknown>;
  if (Array.isArray(s.operations)) {
    for (const op of s.operations) collectOperationVarRefs(op, into);
  }
}

function collectOperationVarRefs(op: unknown, into: Set<string>): void {
  if (op === null || typeof op !== "object") return;
  const o = op as Record<string, unknown>;
  if (o.body !== undefined) collectBodyVarRefs(o.body, into);
  if (Array.isArray(o.assert)) {
    for (const a of o.assert) {
      if (a && typeof a === "object" && typeof (a as { expr?: unknown }).expr === "string") {
        collectVarRefs((a as { expr: string }).expr, into);
      }
    }
  }
}

function collectBodyVarRefs(body: unknown, into: Set<string>): void {
  if (typeof body === "string") {
    collectVarRefs(body, into);
  } else if (Array.isArray(body)) {
    for (const el of body) collectBodyVarRefs(el, into);
  } else if (body !== null && typeof body === "object") {
    // Substitution touches string values only, never keys.
    for (const v of Object.values(body as Record<string, unknown>)) {
      collectBodyVarRefs(v, into);
    }
  }
}

export function collectSpecExportNames(spec: unknown, into: Set<string>): void {
  if (spec === null || typeof spec !== "object") return;
  const s = spec as Record<string, unknown>;
  if (!Array.isArray(s.operations)) return;
  for (const op of s.operations) {
    if (op === null || typeof op !== "object") continue;
    const exports = (op as Record<string, unknown>).exports;
    if (exports && typeof exports === "object" && !Array.isArray(exports)) {
      for (const name of Object.keys(exports)) into.add(name);
    }
  }
}
