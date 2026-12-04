// Drives the shipped entry the way the VM starts it
// (`node dist/…/daemon-entry.js session.json`), because the route lives inside
// `daemon-entry.ts`'s `main()`. The host treats 404 as terminal, so a listed
// artifact the guest failed to read must get another status.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import {
  ROUTE,
  SESSION_PROTOCOL_VERSION,
  SESSION_TOKEN_HEADER,
} from "../../../src/backends/shuru/protocol.js";
import { generateContractBundleInto } from "../../runtime/contract-bundle.js";

// The daemon refuses requests without the descriptor's request token.
const TEST_REQUEST_TOKEN = "1".repeat(64);
const AUTH = { [SESSION_TOKEN_HEADER]: TEST_REQUEST_TOKEN };

const distEntry = fileURLToPath(
  new URL("../../../dist/backends/shuru/guest/daemon-entry.js", import.meta.url),
);

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return address.port;
}

async function get(port: number, path: string): Promise<{ status: number; body: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: AUTH });
  return { status: res.status, body: await res.text() };
}

// A dangling symlink is listed (`readdir` names it, at zero bytes) and its read
// fails with ENOENT rather than with the daemon's own refusal.
function seedArtifacts(): string {
  const dir = freshDir("attest-guest-artifact-route-");
  mkdirSync(join(dir, "subproc"), { recursive: true });
  writeFileSync(join(dir, "subproc", "000-cmd.log"), "# subproc invocation\n");
  const rotated = join(dir, "subproc", "rotated-away.log");
  writeFileSync(rotated, "# rotated\n");
  symlinkSync(rotated, join(dir, "subproc", "001-cmd.log"));
  rmSync(rotated);
  return dir;
}

const reason = existsSync(distEntry) ? null : `no built dist/ at ${distEntry} — run \`pnpm build\``;

describe.runIf(reason !== null)("the guest artifact route is not testable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)("the guest daemon's artifact route", () => {
  it("answers404OnlyForAnIdItsOwnListingNeverNamedAnd500ForOneItCannotRead", async () => {
    const bundleDir = freshDir("attest-guest-artifact-bundle-");
    generateContractBundleInto(bundleDir, freshDir("attest-guest-artifact-src-"));
    const artifactsDir = seedArtifacts();
    const port = await freePort();
    const descriptorPath = join(freshDir("attest-guest-artifact-descriptor-"), "session.json");
    writeFileSync(
      descriptorPath,
      JSON.stringify({
        protocolVersion: SESSION_PROTOCOL_VERSION,
        sessionId: "guest-artifact-route",
        port,
        bundleDir,
        artifactsDir,
        env: {},
        secretNames: [],
        requestToken: TEST_REQUEST_TOKEN,
        helloProof: "2".repeat(64),
      }),
    );

    const child = spawn(process.execPath, [distEntry, descriptorPath], { stdio: "pipe" });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    try {
      const deadline = Date.now() + 30_000;
      for (;;) {
        if (child.exitCode !== null) throw new Error(`daemon exited early: ${stderr}`);
        try {
          if ((await get(port, ROUTE.hello)).status === 200) break;
        } catch {
          // Not listening yet.
        }
        if (Date.now() > deadline) throw new Error(`daemon never answered ${ROUTE.hello}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      const ok = await get(port, `${ROUTE.artifact}?id=subproc%2F000-cmd.log`);
      expect(ok.status).toBe(200);
      expect(ok.body).toBe("# subproc invocation\n");

      const listed = JSON.parse((await get(port, ROUTE.artifacts)).body) as {
        artifacts: { id: string }[];
      };
      expect(listed.artifacts.map((a) => a.id)).toContain("subproc/001-cmd.log");
      const unreadable = await get(port, `${ROUTE.artifact}?id=subproc%2F001-cmd.log`);
      expect(unreadable.status).toBe(500);
      expect(unreadable.body).toContain("ENOENT");

      for (const id of ["subproc%2Fnever-written.log", "..%2F..%2Fetc%2Fpasswd"]) {
        const refused = await get(port, `${ROUTE.artifact}?id=${id}`);
        expect(refused.status).toBe(404);
        expect(refused.body).toContain("no artifact");
      }
    } finally {
      child.kill("SIGKILL");
    }
    // Well past the boot poll's ceiling, so a hang is reported by the poll, naming
    // the route.
  }, 60_000);
});
