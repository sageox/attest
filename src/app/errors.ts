import type { Diagnostic } from "../contracts/diagnostic.js";
import type { JsonValue } from "../contracts/json.js";

/**
 * A structured failure carrying every {@link Diagnostic} that caused it. Each
 * diagnostic has a stable `code` and a `detail.offender` naming what is at fault.
 */
export class AttestError extends Error {
  readonly diagnostics: readonly Diagnostic[];

  constructor(diagnostics: Diagnostic[], summary?: string) {
    super(summary ?? diagnostics.map((d) => d.message).join("; "));
    this.name = "AttestError";
    this.diagnostics = diagnostics;
  }

  static of(diagnostic: Diagnostic): AttestError {
    return new AttestError([diagnostic]);
  }
}

/**
 * Builds an error diagnostic with a required `detail.offender`: an aggregated
 * AttestError holds many faults, and the offender is how callers tell them apart.
 */
export function offense(
  code: string,
  message: string,
  offender: string,
  extra?: Record<string, JsonValue>,
): Diagnostic {
  return {
    severity: "error",
    code,
    message,
    // offender spreads last so `extra` cannot override who the diagnostic blames.
    detail: { ...extra, offender },
  };
}
