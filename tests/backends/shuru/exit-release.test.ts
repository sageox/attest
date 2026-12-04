import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  type ShuruLauncher,
  releaseHostResources,
  shuruProviderWithLauncher,
} from "../../../src/backends/shuru/provider.js";
import { stagingBaseFor } from "../../../src/backends/shuru/staging.js";

// Its own file because the exit listener is installed once per process: after
// an earlier test provisioned a session it would already be there.

const stagingRoot = mkdtempSync(join(tmpdir(), "shuru-exit-release-"));
afterAll(() => {
  process.removeListener("exit", releaseHostResources);
  rmSync(stagingRoot, { recursive: true, force: true });
});

const neverLaunches: ShuruLauncher = {
  requireBinary: () => "/nonexistent/shuru",
  version: async () => undefined,
  launch: () => {
    throw new Error("a refused stage must never reach the launch");
  },
};

describe("the process exit release", () => {
  it("isInstalledBeforeTheFirstStageSoARunWhoseEveryProvisionFailsLeavesNoRunRoot", async () => {
    expect(process.listeners("exit")).not.toContain(releaseHostResources);
    const provider = shuruProviderWithLauncher({ stagingRoot }, neverLaunches);
    await expect(
      provider.provision({
        sessionId: "sid-refused",
        persona: "shopper",
        baseUrl: "http://sut.invalid:3000",
        allowHosts: [],
        // Refused by staging after it has created this process's run root.
        files: [{ location: "relative", content: { kind: "text", text: "" } }],
      }),
    ).rejects.toThrow(/not absolute/);
    const base = stagingBaseFor(stagingRoot);
    expect(existsSync(base)).toBe(true);
    expect(process.listeners("exit")).toContain(releaseHostResources);
    releaseHostResources();
    expect(readdirSync(base)).toEqual([]);
  });
});
