import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { stagingBaseFor } from "../../../src/backends/shuru/staging.js";

// Out of process, because the interrupt handler re-raises the signal, which a
// test worker cannot survive. Runs the built provider from `dist/`. Node emits
// no `exit` for a death by signal, so handlers disarmed while idle would leave
// the run root behind.

const stagingRoot = mkdtempSync(join(tmpdir(), "shuru-idle-signal-"));
afterAll(() => rmSync(stagingRoot, { recursive: true, force: true }));

const provider = pathToFileURL(resolve("dist/backends/shuru/provider.js")).href;

const script = `
const { shuruProviderWithLauncher } = await import(${JSON.stringify(provider)});
const launcher = {
  requireBinary: () => "/nonexistent/shuru",
  version: async () => undefined,
  launch: () => { throw new Error("never launched"); },
};
const p = shuruProviderWithLauncher({ stagingRoot: process.argv[1] }, launcher);
// Refused after the run root exists: the process is now idle with a root on disk.
await p.provision({
  sessionId: "sid-idle", persona: "shopper", baseUrl: "http://sut.invalid:3000",
  allowHosts: [], files: [{ location: "relative", content: { kind: "text", text: "" } }],
}).catch(() => {});
setInterval(() => {}, 1000);
process.kill(process.pid, process.argv[2]);
`;

describe.skipIf(process.platform === "win32")("a signal while no session is live", () => {
  it.each(["SIGTERM", "SIGINT"])("anIdleProcessKilledBy%sStillRemovesItsRunRoot", (signal) => {
    const child = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script, stagingRoot, signal],
      { encoding: "utf8", timeout: 30_000 },
    );
    // Died BY the signal (not exit 0): the handler re-raised it.
    expect(child.signal, child.stderr).toBe(signal);
    const base = stagingBaseFor(stagingRoot);
    expect(existsSync(base)).toBe(true);
    expect(readdirSync(base)).toEqual([]);
  });
});
