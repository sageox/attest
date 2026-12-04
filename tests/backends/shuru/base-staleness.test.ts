import { appendFileSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ATTEST_BASE_RECIPE_FILES,
  ATTEST_BASE_REVISION,
  checkBaseImage,
  computeAttestBaseRevision,
  parseBaseRelease,
  staleBaseImageError,
} from "../../../src/backends/shuru/base-image.js";

const recipeDir = fileURLToPath(new URL("../../../scripts/attest-base/", import.meta.url));

describe("attest-base revision pin", () => {
  it("pinnedRevisionMatchesALiveRecomputeOfTheRecipe", () => {
    // Editing scripts/attest-base/ changes the digest and turns this red until the
    // pin is bumped and the image rebuilt.
    expect(ATTEST_BASE_REVISION).toBe(computeAttestBaseRevision(recipeDir));
  });

  it("revisionChangesWhenAnyDeclaredRecipeFileChanges", () => {
    // Guards the derivation: a digest that dropped one of its inputs would still
    // satisfy the pin test above.
    const original = computeAttestBaseRevision(recipeDir);
    expect(original).toMatch(/^[0-9a-f]{16}$/);
    expect(computeAttestBaseRevision(recipeDir)).toBe(original);

    for (const name of ATTEST_BASE_RECIPE_FILES) {
      const scratch = mkdtempSync(join(tmpdir(), "attest-base-recipe-"));
      try {
        for (const copy of ATTEST_BASE_RECIPE_FILES) {
          copyFileSync(join(recipeDir, copy), join(scratch, copy));
        }
        expect(computeAttestBaseRevision(scratch)).toBe(original);

        appendFileSync(join(scratch, name), "\n# recipe edit\n");
        expect(computeAttestBaseRevision(scratch)).not.toBe(original);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  });
});

describe("provenance parsing", () => {
  it("readsTheRecipeStampedKeyValueLines", () => {
    expect(
      parseBaseRelease(
        "# comment\nATTEST_BASE_REVISION=abc123\nATTEST_BASE_NODE_VERSION=22.23.2\n\n",
      ),
    ).toEqual({ ATTEST_BASE_REVISION: "abc123", ATTEST_BASE_NODE_VERSION: "22.23.2" });
  });

  it("reportsAnAbsentProvenanceFileAsAbsentRatherThanEmpty", () => {
    expect(parseBaseRelease(null)).toBeNull();
  });
});

describe("the staleness verdict (host judges, image reports)", () => {
  it("acceptsAnImageStampedWithTheRevisionThisBuildShips", () => {
    expect(checkBaseImage({ ATTEST_BASE_REVISION: ATTEST_BASE_REVISION })).toEqual({ fresh: true });
  });

  it("refusesAUserLayerBuiltOnASupersededBase", () => {
    const verdict = checkBaseImage(
      { ATTEST_BASE_REVISION: "0000000000000000", ATTEST_BASE_NODE_VERSION: "22.11.0" },
      "ffffffffffffffff",
    );
    expect(verdict.fresh).toBe(false);
    if (verdict.fresh) return;
    expect(verdict.stale.class).toBe("base-revision");
    expect(verdict.stale.detail).toContain("0000000000000000");
    expect(verdict.stale.detail).toContain("ffffffffffffffff");
    expect(verdict.stale.detail).toContain("22.11.0");
  });

  it("refusesAnImageFromARecipeThatPredatesTheRevisionStamp", () => {
    const verdict = checkBaseImage({ ATTEST_BASE_NODE_VERSION: "22.23.2" });
    expect(verdict.fresh).toBe(false);
    if (verdict.fresh) return;
    expect(verdict.stale.class).toBe("base-revision-missing");
  });

  it("refusesAnImageThatWasNeverBuiltFromAttestBaseAtAll", () => {
    const verdict = checkBaseImage(null);
    expect(verdict.fresh).toBe(false);
    if (verdict.fresh) return;
    expect(verdict.stale.class).toBe("base-release-missing");
  });
});

describe("the refusal message carries the way out", () => {
  it("printsTheBaseRebuildAndTheLayerRebuildForALayeredCheckpoint", () => {
    const error = staleBaseImageError({ class: "base-revision", detail: "…" }, "my-app-checkpoint");
    // Both routes pinned separately: the repo-relative path is a substring of the
    // installed-package one, so asserting on it alone would not notice the
    // installed path going missing.
    expect(error.message).toContain(
      "node_modules/@sageox/attest/scripts/attest-base/build.sh --force",
    );
    expect(error.message).toContain("\n  scripts/attest-base/build.sh --force");
    expect(error.message).toContain("shuru checkpoint create my-app-checkpoint --from attest-base");
  });

  it("omitsTheLayerRebuildWhenTheSessionRunsOnTheBaseItself", () => {
    const error = staleBaseImageError({ class: "base-revision", detail: "…" }, "attest-base");
    expect(error.message).toContain("scripts/attest-base/build.sh --force");
    expect(error.message).not.toContain("shuru checkpoint create");
  });
});
