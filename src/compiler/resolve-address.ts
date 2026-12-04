// The RunSpec schema proves an address's grammar, not that it exists. This
// cross-checks every emitted address against the finalized driver registry at
// compile time, so an unknown verb is an authoring error, not a run-time failure.

import type { WarmupPlan } from "../app/config.js";
import type { ResolvedDriver } from "../app/drivers.js";
import { AttestError, offense } from "../app/errors.js";
import type { Diagnostic } from "../contracts/diagnostic.js";

import type { PlanArtifact } from "./schema.js";

export interface AddressResolutionTarget {
  /** Acceptance-relative feature path. */
  feature: string;
  artifact: PlanArtifact;
}

// `module` may hold `/`, but `surface` and `verb` are slash-free, so two
// distinct triples never join to the same key.
function addressKey(surface: string, module: string, verb: string): string {
  return `${surface}/${module}/${verb}`;
}

function resolvableAddresses(drivers: readonly ResolvedDriver[]): Set<string> {
  const resolvable = new Set<string>();
  for (const d of drivers) {
    for (const verb of Object.keys(d.verbs)) {
      resolvable.add(addressKey(d.surface, d.moduleId, verb));
    }
  }
  return resolvable;
}

/**
 * Diagnostics are in document order and deduped by (l2File, address): one
 * unresolved address is authored once in its L2 doc and reused across scenarios.
 */
export function findUnresolvedAddresses(
  targets: readonly AddressResolutionTarget[],
  drivers: readonly ResolvedDriver[],
): Diagnostic[] {
  const resolvable = resolvableAddresses(drivers);

  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    for (const scenario of target.artifact.scenarios) {
      for (const step of scenario.steps) {
        for (const op of step.spec.operations) {
          const address = addressKey(op.call.surface, op.call.module, op.call.verb);
          if (resolvable.has(address)) continue;
          // JSON array key: a filename can contain any delimiter character.
          const dedupeKey = JSON.stringify([step.source.l2File, address]);
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          diagnostics.push(
            offense(
              "attest.compile.unresolved-address",
              `RunSpec in "${step.source.l2File}" calls ${address}, which resolves to no registered driver verb — register the driver (or fix the surface/module/verb in that file's \`call:\`) and recompile`,
              address,
              {
                l2File: step.source.l2File,
                feature: target.feature,
                scenario: scenario.name,
                stepText: step.stepText,
              },
            ),
          );
        }
      }
    }
  }
  return diagnostics;
}

/** Throws one AttestError listing every unresolved address. */
export function assertAddressesResolve(
  targets: readonly AddressResolutionTarget[],
  drivers: readonly ResolvedDriver[],
): void {
  const unresolved = findUnresolvedAddresses(targets, drivers);
  if (unresolved.length > 0) {
    throw new AttestError(
      unresolved,
      `${unresolved.length} RunSpec call address(es) resolve to no registered driver verb; the compiled plan would fail at run time — recompile after fixing the driver registration or the \`call:\` addresses in the business action and verification files`,
    );
  }
}

/**
 * The warm-up is never compiled, so this is its only address check. Without it
 * a typo'd verb surfaces inside a booted session as a failed readiness assert
 * that names the check instead of the typo. Deduped by address.
 */
export function findUnresolvedWarmupAddresses(
  warmup: WarmupPlan,
  drivers: readonly ResolvedDriver[],
): Diagnostic[] {
  const resolvable = resolvableAddresses(drivers);
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  for (const step of warmup.steps) {
    for (const op of step.operations) {
      const address = addressKey(op.call.surface, op.call.module, op.call.verb);
      if (resolvable.has(address) || seen.has(address)) continue;
      seen.add(address);
      diagnostics.push(
        offense(
          "attest.warmup.unresolved-address",
          `warm-up "${warmup.scenario}" calls ${address}, which resolves to no registered driver verb — register the driver (or fix the surface/module/verb in the warm-up declaration)`,
          address,
          { scenario: warmup.scenario, stepText: step.stepText },
        ),
      );
    }
  }
  return diagnostics;
}
