import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ATTEST_BASE_REVISION } from "../../../src/backends/shuru/base-image.js";
import { shuruProvider } from "../../../src/backends/shuru/index.js";
import type { SessionFile, SessionSpec } from "../../../src/index.js";
import {
  ATTEST_BASE_CHECKPOINT,
  checkpointNames,
  probeBundleFiles,
  shuruCli,
  useTier1Substrate,
} from "./tier1.js";

/**
 * Builds a real checkpoint layered on `attest-base` whose `base-release`
 * carries a wrong revision, to catch drift between what
 * `scripts/attest-base/provision.sh` stamps into an image and what
 * `checkBaseImage` reads back.
 *
 * The throwaway checkpoint name is fixed and every delete is guarded by its
 * prefix: other checkpoints on this machine are never touched.
 */

const STALE_CHECKPOINT = "attest-stale-probe";
const STALE_REVISION = "0000000000000000";

// Availability is probed under the shared substrate lock, not at module
// evaluation: `checkpoint list` is the operation the lock serializes.
const substrate = useTier1Substrate("stale-base.tier1", { dist: true });
const reason = substrate.staticReason;

/** Deleting anything not our own throwaway is a bug, not a cleanup. */
function deleteThrowawayCheckpoint(name: string): void {
  if (!name.startsWith("attest-stale-probe")) {
    throw new Error(`refusing to delete checkpoint "${name}": not a throwaway this suite created`);
  }
  if (checkpointNames().includes(name)) shuruCli(["checkpoint", "delete", name]);
}

const tempDirs: string[] = [];
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function spec(sessionId: string, files: readonly SessionFile[]): SessionSpec {
  return {
    sessionId,
    persona: "shopper",
    baseUrl: "http://sut.invalid:3000",
    allowHosts: [],
    files,
  };
}

describe.runIf(reason !== null)("the stale-base refusal (tier 1) is not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)("a REAL checkpoint on a superseded base is refused", () => {
  let files: SessionFile[];

  beforeAll(() => {
    // The dynamic skip is a `beforeEach` and cannot reach this hook, so ask the
    // substrate directly (see Tier1Substrate.lockedReason).
    if (substrate.lockedReason() !== null) return;
    // A layer left by a run that died before its cleanup must not be reused.
    deleteThrowawayCheckpoint(STALE_CHECKPOINT);
    // `sed` rather than an overwrite so the other provenance keys survive: the
    // refusal quotes the image's Node version when it has one.
    shuruCli([
      "checkpoint",
      "create",
      STALE_CHECKPOINT,
      "--from",
      ATTEST_BASE_CHECKPOINT,
      "--",
      "sh",
      "-c",
      `sed -i 's/^ATTEST_BASE_REVISION=.*/ATTEST_BASE_REVISION=${STALE_REVISION}/' /etc/attest/base-release`,
    ]);
    files = probeBundleFiles(freshDir("shuru-stale-bundle-"));
  }, 300_000);

  afterAll(() => {
    // Same guard on the way out: `staticReason` alone does not know what the
    // locked probe found.
    if (substrate.lockedReason() === null) deleteThrowawayCheckpoint(STALE_CHECKPOINT);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  it("refusesToProvisionAgainstTheStaleLayerAndNamesBothRevisionsAndTheRebuild", async () => {
    const failure = await shuruProvider({ checkpoint: STALE_CHECKPOINT })
      .provision(spec("t1-stale-refused", files))
      .catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain(`revision ${STALE_REVISION}`);
    expect(message).toMatch(/\(Node \d+\.\d+\.\d+\)/);
    expect(message).toContain(ATTEST_BASE_REVISION);
    expect(message).toContain("scripts/attest-base/build.sh --force");
    expect(message).toContain(
      `shuru checkpoint create ${STALE_CHECKPOINT} --from ${ATTEST_BASE_CHECKPOINT}`,
    );
  }, 300_000);

  it("provisionsTheSameStaleLayerWhenTheUserExplicitlyDisabledTheGate", async () => {
    // Shows the refusal above is the gate firing, not the stale image being
    // unusable.
    const session = await shuruProvider({
      checkpoint: STALE_CHECKPOINT,
      requireCurrentBaseImage: false,
    }).provision(spec("t1-stale-allowed", files));
    try {
      expect(session.client.health()).toMatchObject({
        sessionId: "t1-stale-allowed",
        status: "ok",
      });
    } finally {
      await session.teardown();
    }
  }, 300_000);
});
