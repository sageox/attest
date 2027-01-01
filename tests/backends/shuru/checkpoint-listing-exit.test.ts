import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { checkpointProbe, execWithoutHoldingExit } from "../../../src/backends/shuru/provider.js";

/**
 * `attest exec` ends by setting an exit code and letting the event loop drain.
 * A checkpoint listing still running then (seconds, on a store holding many
 * checkpoints) kept a finished run from returning to the shell.
 */
describe("a checkpoint listing never keeps a finished run from exiting", () => {
  const dir = mkdtempSync(join(tmpdir(), "attest-listing-exit-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function fakeShuru(name: string, body: string): string {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  }

  /** Child processes Node counts as a reason to stay alive. */
  function childrenHoldingTheProcess(): number {
    return process.getActiveResourcesInfo().filter((kind) => kind === "ProcessWrap").length;
  }

  it("leavesARunningListingOutOfWhatKeepsTheProcessAlive_andStillEndsItOnTimeout", async () => {
    const slow = fakeShuru("slow-shuru", "sleep 5");
    const before = childrenHoldingTheProcess();
    const pending = execWithoutHoldingExit(slow, ["checkpoint", "list"], {
      encoding: "utf8",
      timeout: 300,
    });
    const outcome = pending.then(
      () => "answered",
      (err: Error) => err.message,
    );
    // Long enough for the spawn to register, far inside the child's sleep.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(childrenHoldingTheProcess()).toBe(before);
    expect(await outcome).toMatch(/did not answer in 300 ms/);
  });

  it("stillReadsTheListingThroughTheDefaultProbe", async () => {
    const fast = fakeShuru(
      "fast-shuru",
      "printf 'NAME                       SIZE CREATED      RECIPE\\nattest-base              1.2 GB 2d ago\\n'",
    );
    const probe = checkpointProbe();
    expect(await probe(fast, "attest-base")).toEqual({ exists: true });
    expect(await probe(fast, "absent")).toEqual({ exists: false, listed: ["attest-base"] });
    const failing = fakeShuru("failing-shuru", "exit 3");
    expect(await checkpointProbe()(failing, "attest-base")).toBeUndefined();
  });
});
