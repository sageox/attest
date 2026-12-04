/**
 * Base-image staleness gate (ADR-004 D10). A user checkpoint layered on
 * `attest-base` is a copy with no link to its parent, so it keeps running the
 * old runtime after the base changes. The recipe stamps a revision derived from
 * its own bytes into the image; the host compares it with
 * {@link ATTEST_BASE_REVISION} and refuses on mismatch.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { AttestError, offense } from "../../app/errors.js";
import { ATTEST_BASE_CHECKPOINT } from "./config.js";
import { BASE_RELEASE_PATH } from "./protocol.js";

/** Key the recipe stamps the revision under, inside {@link BASE_RELEASE_PATH}. */
export const BASE_REVISION_KEY = "ATTEST_BASE_REVISION";

/**
 * Recipe files the revision is derived from, in the exact order the guest-side
 * shell hashes them (`scripts/attest-base/provision.sh`).
 */
export const ATTEST_BASE_RECIPE_FILES = ["node-version.env", "provision.sh"] as const;

/**
 * The base revision this build of Attest ships. After any edit to
 * `scripts/attest-base/`, rebuild the image (`build.sh --force`) and set this to
 * what `computeAttestBaseRevision()` returns; base-staleness.test.ts fails when
 * the two drift.
 */
export const ATTEST_BASE_REVISION = "bf19b33dffcf67c8";

/**
 * `"<name> <sha256(file)>"` per file in declared order, hashed again and
 * truncated to 16 hex chars. Two levels so a POSIX shell in the VM can produce
 * the identical string with `sha256sum` and `cut`.
 */
export function computeAttestBaseRevision(recipeDir: string): string {
  const listing = ATTEST_BASE_RECIPE_FILES.map((name) => {
    const digest = createHash("sha256")
      .update(readFileSync(join(recipeDir, name)))
      .digest("hex");
    return `${name} ${digest}\n`;
  }).join("");
  return createHash("sha256").update(listing).digest("hex").slice(0, 16);
}

/** Parses the `key=value` lines of {@link BASE_RELEASE_PATH}; blank and `#` lines are ignored. */
export function parseBaseRelease(text: string | null): Record<string, string> | null {
  if (text === null) return null;
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

export type StaleBaseClass =
  /** No provenance file: the checkpoint was not layered on any attest-base. */
  | "base-release-missing"
  /** Provenance file present, but from a recipe that predates the revision stamp. */
  | "base-revision-missing"
  /** Stamped with a different base than this build ships. */
  | "base-revision";

export interface StaleBase {
  class: StaleBaseClass;
  detail: string;
}

export type BaseImageVerdict = { fresh: true } | { fresh: false; stale: StaleBase };

/**
 * Judges the provenance a session reported. The host judges, never the guest:
 * an image grading itself would compare against whatever it was built with.
 */
export function checkBaseImage(
  release: Record<string, string> | null,
  expectedRevision: string = ATTEST_BASE_REVISION,
): BaseImageVerdict {
  if (release === null) {
    return {
      fresh: false,
      stale: {
        class: "base-release-missing",
        detail: `the session image carries no ${BASE_RELEASE_PATH}, so it was not built from ${ATTEST_BASE_CHECKPOINT}`,
      },
    };
  }
  const actual = release[BASE_REVISION_KEY];
  if (actual === undefined) {
    return {
      fresh: false,
      stale: {
        class: "base-revision-missing",
        detail: `the session image's ${BASE_RELEASE_PATH} carries no ${BASE_REVISION_KEY}; it was built from an ${ATTEST_BASE_CHECKPOINT} that predates the revision stamp`,
      },
    };
  }
  if (actual !== expectedRevision) {
    const node = release.ATTEST_BASE_NODE_VERSION;
    return {
      fresh: false,
      stale: {
        class: "base-revision",
        detail: `the session image was built from ${ATTEST_BASE_CHECKPOINT} revision ${actual}${
          node !== undefined ? ` (Node ${node})` : ""
        }, but this build of Attest ships revision ${expectedRevision}`,
      },
    };
  }
  return { fresh: true };
}

/**
 * The error offers no "run anyway" flag: disabling the gate takes the explicit
 * `requireCurrentBaseImage: false` in config.
 */
export function staleBaseImageError(stale: StaleBase, checkpoint: string): AttestError {
  const layered = checkpoint !== ATTEST_BASE_CHECKPOINT;
  const message = [
    `Refusing to run: session checkpoint "${checkpoint}" is not built on the ${ATTEST_BASE_CHECKPOINT} this Attest ships.`,
    "",
    stale.detail,
    "",
    "Rebuild the base, then rebuild your layer on top of it:",
    "",
    // Both paths: consumers have the recipe in the installed package,
    // maintainers in the repo checkout.
    "  node_modules/@sageox/attest/scripts/attest-base/build.sh --force   # installed package",
    "  scripts/attest-base/build.sh --force                               # Attest repo checkout",
    ...(layered
      ? [
          `  shuru checkpoint delete ${checkpoint}`,
          `  shuru checkpoint create ${checkpoint} --from ${ATTEST_BASE_CHECKPOINT} -- <your provisioning command>`,
        ]
      : []),
  ].join("\n");
  return AttestError.of(
    offense("attest.backend.shuru.base-image-stale", message, checkpoint, {
      staleClass: stale.class,
      expectedRevision: ATTEST_BASE_REVISION,
    }),
  );
}

/**
 * 20 keeps a refusal readable on a machine with many layers: it is printed
 * once per refused scenario, and the count already says how many there were.
 */
const MAX_LISTED_NAMES = 20;

function listedNames(listed: readonly string[]): string {
  if (listed.length === 0) return "";
  const more = listed.length - MAX_LISTED_NAMES;
  return `: ${listed.slice(0, MAX_LISTED_NAMES).join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

/**
 * The refusal for a checkpoint the substrate does not hold. The default one is
 * Attest's own base; any other name is the user's layer on top of it.
 */
export function missingCheckpointError(checkpoint: string, listed: readonly string[]): AttestError {
  const layered = checkpoint !== ATTEST_BASE_CHECKPOINT;
  const message = [
    `Refusing to run: the Shuru checkpoint "${checkpoint}" does not exist on this machine${layered ? "" : " — it is built once per machine"}.`,
    "",
    ...(layered
      ? [
          `Build ${ATTEST_BASE_CHECKPOINT} if this machine lacks it, then create your layer on top of it:`,
          "",
          "  node_modules/@sageox/attest/scripts/attest-base/build.sh",
          `  shuru checkpoint create ${checkpoint} --from ${ATTEST_BASE_CHECKPOINT} -- <your provisioning command>`,
        ]
      : [
          "Build it (idempotent; the first build takes a couple of minutes):",
          "",
          "  node_modules/@sageox/attest/scripts/attest-base/build.sh   # installed package",
          "  scripts/attest-base/build.sh                               # Attest repo checkout",
        ]),
    "",
    // In the message, not the diagnostic's detail: the adapter rebuilds every
    // provisioning error from its masked message alone, so detail is dropped.
    // 0 names means an empty or different store, not a listing that skipped a row.
    `\`shuru checkpoint list\` was asked twice and named ${listed.length} ${listed.length === 1 ? "checkpoint" : "checkpoints"}, none of them "${checkpoint}"${listedNames(listed)}.`,
  ].join("\n");
  return AttestError.of(offense("attest.backend.shuru.checkpoint-missing", message, checkpoint));
}
