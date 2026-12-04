import type { z } from "zod";
import {
  ForbiddenKeyError,
  JsonSerializationError,
  findForbiddenKey,
  findJsonCycle,
} from "./json.js";

export interface VersionMismatchDiagnostic {
  code: "attest.contract.version-mismatch";
  /** Which contract failed, e.g. "RunSpec". */
  component: string;
  supported: number;
  /** The version found in the document; null when absent or non-numeric. */
  received: number | null;
  message: string;
}

export class ContractVersionError extends Error {
  readonly diagnostic: VersionMismatchDiagnostic;

  constructor(component: string, supported: number, receivedRaw: unknown) {
    const received = typeof receivedRaw === "number" ? receivedRaw : null;
    const receivedText =
      received === null ? "a document with no numeric version field" : `version ${received}`;
    const message =
      `${component} version mismatch: this Attest build supports ` +
      `${component} version ${supported} but received ${receivedText}`;
    super(message);
    this.name = "ContractVersionError";
    this.diagnostic = {
      code: "attest.contract.version-mismatch",
      component,
      supported,
      received,
      message,
    };
  }
}

// The version must be an own property of a plain object: an inherited
// `version` on a hand-crafted prototype must not satisfy the gate.
function ownVersion(input: unknown): unknown {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  return Object.hasOwn(input, "version") ? (input as Record<string, unknown>).version : undefined;
}

/**
 * Rejects prototype-pollution keys and unsupported versions before the strict
 * schema runs. The forbidden-key sweep comes first because z.record and
 * z.strictObject silently drop an own `__proto__`. The version gate precedes
 * shape validation so a future-version document reports "your build is too
 * old", not shape errors from fields this build has never heard of.
 */
export function parseVersioned<Schema extends z.ZodType>(
  component: string,
  supported: number,
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  const forbidden = findForbiddenKey(input, component);
  if (forbidden) {
    throw new ForbiddenKeyError(component, forbidden);
  }
  // The lazy recursive JSON schemas recurse forever on a cycle. Use the
  // cycle-only walk, not findJsonViolation: an earlier Date or undefined would
  // mask a later cycle. Non-cycle violations are left to the schemas, which
  // report them per field.
  const cycle = findJsonCycle(input, component);
  if (cycle) {
    throw new JsonSerializationError(component, cycle);
  }
  const received = ownVersion(input);
  if (received !== supported) {
    throw new ContractVersionError(component, supported, received);
  }
  return schema.parse(input);
}
