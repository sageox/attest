/**
 * Pruning is never automatic: `shuru prune` cannot tell which VMs belong to
 * whom, so a prune at provider startup would destroy the instance data of a
 * concurrent run (ADR-004).
 */

import { spawnSync } from "node:child_process";

import { AttestError, offense } from "../../app/errors.js";
import { type BinaryLookup, requireShuruBinary } from "./preflight.js";

export interface PruneResult {
  /** `shuru prune`'s own report, or a one-line note when this Shuru has no `prune`. */
  output: string;
}

function shuru(binary: string, args: readonly string[]): { status: number | null; output: string } {
  // Both streams: `shuru prune` reports what it removed on stderr.
  const run = spawnSync(binary, [...args], { encoding: "utf8" });
  if (run.error !== undefined) throw run.error;
  return { status: run.status, output: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}

function pruneFailed(binary: string, args: string, run: { status: number | null; output: string }) {
  return AttestError.of(
    offense(
      "attest.backend.shuru.prune-failed",
      `\`${binary} ${args}\` exited ${run.status ?? "on a signal"}: ${run.output.trim()}`,
      binary,
    ),
  );
}

/**
 * Shuru 0.9.2 removed `prune`. Read from the CLI's command list, not from its
 * version or a failed `prune`'s error text: a wording change must not turn a
 * real failure into a silent skip.
 */
function hasPruneSubcommand(binary: string): boolean {
  const help = shuru(binary, ["--help"]);
  // Fails closed: a CLI that cannot list its commands has not said it keeps
  // nothing behind.
  if (help.status !== 0) throw pruneFailed(binary, "--help", help);
  return /^\s+prune\s/m.test(help.output);
}

/** Call only from an explicit cleanup command, never from provisioning. */
export function pruneShuruInstances(lookup?: BinaryLookup): PruneResult {
  const binary = requireShuruBinary(lookup);
  if (!hasPruneSubcommand(binary)) {
    return {
      output:
        "attest: skipped `shuru prune`: this Shuru has no such command, because it frees a VM's instance data itself when the run ends.",
    };
  }
  const run = shuru(binary, ["prune"]);
  if (run.status !== 0) throw pruneFailed(binary, "prune", run);
  return { output: run.output };
}
