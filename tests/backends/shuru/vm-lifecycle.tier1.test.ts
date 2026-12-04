import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SHURU_BINARY } from "../../../src/backends/shuru/preflight.js";
import { hostCanReach, skipWhenHostLostTheNetwork, useTier1Substrate } from "./tier1.js";

/**
 * Drives the `shuru` CLI directly rather than the adapter: this pins the
 * substrate behaviour the adapter depends on.
 *
 * Skips, never fails, when shuru or attest-base is absent. Rebuild the
 * checkpoint with: scripts/attest-base/build.sh
 */

const CHECKPOINT = "attest-base";
const EXPECTED_NODE_MAJOR = "v22.";

/**
 * `chromium-sandbox` is not installed, so the two sandbox flags are what let
 * the browser start, and the guest has no `/dev/shm`, so Chromium aborts
 * without `--disable-dev-shm-usage` (ADR-006).
 */
const HEADLESS_LAUNCH = [
  "chromium",
  "--headless=new",
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--dump-dom",
  "about:blank",
];

/**
 * The allowlist probes need one host that is reachable, or "blocked" proves
 * nothing. nodejs.org is the recipe's own single network dependency.
 */
const ALLOWED_HOST = "nodejs.org";
const ALLOWED_URL = `https://${ALLOWED_HOST}/dist/index.json`;
/** IANA-reserved, so it is nobody's service. */
const DENIED_URL = "https://example.com/";

// Everything shuru mounts must live under its CWD, so scratch space is repo-local.
// `fileURLToPath`, not `.pathname`: the latter stays percent-encoded, so a
// checkout under a path containing a space would name a directory that does not
// exist.
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRATCH_ROOT = join(REPO_ROOT, ".attest-tier1");

function shuru(args: readonly string[], cwd = REPO_ROOT): string {
  return execFileSync(SHURU_BINARY, [...args], {
    cwd,
    encoding: "utf8",
    // A boot is sub-second in practice; this ceiling only catches a wedged VM.
    timeout: 120_000,
  });
}

// Availability is probed under the shared substrate lock, not at module
// evaluation.
const substrate = useTier1Substrate("vm-lifecycle.tier1");
const reason = substrate.staticReason;

/**
 * Runs both probes inside one guest so the allowed result is the control for
 * the denied one.
 */
function probeNetwork(flags: readonly string[]): string[] {
  const out = shuru([
    "run",
    "--from",
    CHECKPOINT,
    ...flags,
    "--",
    "sh",
    "-c",
    `curl -sS -m 20 -o /dev/null ${ALLOWED_URL} && echo ALLOWED_REACHED || echo ALLOWED_BLOCKED; ` +
      `curl -sS -m 20 -o /dev/null ${DENIED_URL} && echo DENIED_REACHED || echo DENIED_BLOCKED`,
  ]);
  return out.trim().split("\n");
}

const networkReason: string | null =
  reason ??
  (hostCanReach(ALLOWED_URL)
    ? null
    : `this host cannot reach ${ALLOWED_HOST}, so a blocked guest would prove nothing`);

/** An OS-assigned free port, released just before shuru claims it. */
async function reserveHostPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function fetchWhenReady(url: string, attempts = 60): Promise<string> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await (await fetch(url)).text();
    } catch (err) {
      last = err;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`${url} never answered: ${String(last)}`);
}

describe.runIf(reason !== null)("shuru VM lifecycle (tier 1) is not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)("shuru VM lifecycle against attest-base (tier 1)", () => {
  let scratch: string;

  beforeAll(() => {
    mkdirSync(SCRATCH_ROOT, { recursive: true });
    scratch = mkdtempSync(join(SCRATCH_ROOT, "session-"));
  });

  afterAll(() => {
    rmSync(SCRATCH_ROOT, { recursive: true, force: true });
  });

  it("bootsTheCheckpointWithNode22OnPath", () => {
    const version = shuru(["run", "--from", CHECKPOINT, "--", "node", "--version"]);
    expect(version).toContain(EXPECTED_NODE_MAJOR);
  });

  it("carriesTheRecipeProvenanceMarker", () => {
    const release = shuru(["run", "--from", CHECKPOINT, "--", "cat", "/etc/attest/base-release"]);
    expect(release).toMatch(/ATTEST_BASE_NODE_VERSION=22\./);
    // apt resolves a moving target, so only the version's shape is asserted.
    expect(release).toMatch(/ATTEST_BASE_CHROMIUM_VERSION=\d+\.\d+\.\d+\.\d+/);
  });

  it("shipsALaunchableHeadlessBrowser", () => {
    // Rendering a DOM is the assertion rather than `command -v chromium`:
    // presence on PATH does not show the browser starts here. Stderr is
    // buffered because a healthy headless start in this guest still emits about
    // 30 D-Bus `ERROR:` lines; it surfaces only when the assertion fails.
    const { stdout, stderr, status } = spawnSync(
      SHURU_BINARY,
      ["run", "--from", CHECKPOINT, "--", ...HEADLESS_LAUNCH],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000 },
    );
    // Exit status first: partial HTML from a crashed chromium can still
    // contain "<html".
    expect(status, `chromium exited ${status}; its stderr:\n${stderr}`).toBe(0);
    expect(
      stdout,
      `chromium did not render a DOM (exit ${status}); its stderr:\n${stderr}`,
    ).toContain("<html");
  });

  it("readsAReadOnlyMountFromInsideTheSession", () => {
    writeFileSync(join(scratch, "resource.txt"), "resolved-file-content");
    const out = shuru([
      "run",
      "--from",
      CHECKPOINT,
      "--mount",
      `${scratch}:/session:ro`,
      "--",
      "cat",
      "/session/resource.txt",
    ]);
    expect(out.trim()).toBe("resolved-file-content");
  });

  it("keepsGuestWritesOffTheHostFilesystem", () => {
    // ADR-004 D9: nothing reaches the host without --allow-host-writes, which
    // the adapter never passes.
    shuru([
      "run",
      "--from",
      CHECKPOINT,
      "--mount",
      `${scratch}:/session:ro`,
      "--",
      "sh",
      "-c",
      "echo escaped > /session/escapee.txt",
    ]);
    expect(existsSync(join(scratch, "escapee.txt"))).toBe(false);
  });

  it("forwardsAHostPortToAServerInsideTheSessionWithNoNetworkGrant", async () => {
    // Forwarding needs no --allow-net, so the adapter can reach its daemon
    // while the session's outbound allowlist stays empty (ADR-004 D6, D9).
    const hostPort = await reserveHostPort();
    const guestPort = 8099;
    const marker = "attest-port-forward-ok";
    const child = spawn(
      SHURU_BINARY,
      [
        "run",
        "--from",
        CHECKPOINT,
        "-p",
        `${hostPort}:${guestPort}`,
        "--",
        "node",
        "-e",
        `require("http").createServer((_,res)=>res.end("${marker}")).listen(${guestPort},"0.0.0.0")`,
      ],
      { cwd: REPO_ROOT, stdio: "ignore" },
    );
    try {
      expect(await fetchWhenReady(`http://127.0.0.1:${hostPort}/`)).toBe(marker);
    } finally {
      // SIGINT is the teardown the adapter itself uses.
      child.kill("SIGINT");
      await once(child, "exit");
    }
  }, 60_000);

  it("tearsDownSoTheNextSessionStartsFromTheCheckpointAgain", () => {
    shuru(["run", "--from", CHECKPOINT, "--", "sh", "-c", "echo residue > /var/tmp/residue"]);
    const after = shuru([
      "run",
      "--from",
      CHECKPOINT,
      "--",
      "sh",
      "-c",
      "test -e /var/tmp/residue && echo LEAKED || echo CLEAN",
    ]);
    expect(after.trim().split("\n").at(-1)).toBe("CLEAN");
  });

  it("leavesTheCheckpointItselfIntact", () => {
    const listing = shuru(["checkpoint", "list"]);
    expect(listing).toContain(CHECKPOINT);
    const recipe = readFileSync(join(REPO_ROOT, "scripts/attest-base/node-version.env"), "utf8");
    expect(recipe).toMatch(/ATTEST_BASE_NODE_VERSION=22\./);
  });
});

describe.runIf(reason === null && networkReason !== null)(
  "shuru network allowlist (tier 1) is not runnable here",
  () => {
    it(`skipped: ${networkReason}`, () => {
      expect(networkReason).toBeTruthy();
    });
  },
);

describe.skipIf(networkReason !== null)("shuru network allowlist (tier 1)", () => {
  it("reachesNoHostAtAllWhenNoAllowlistIsPassed", () => {
    expect(probeNetwork([])).toEqual(["ALLOWED_BLOCKED", "DENIED_BLOCKED"]);
  }, 120_000);

  it("reachesOnlyTheAllowlistedHostWhenAnAllowlistIsPassed", (ctx) => {
    // --allow-net alone would open everything; the enforcement being tested is
    // that --allow-host narrows it to exactly the declared host.
    const probes = probeNetwork(["--allow-net", "--allow-host", ALLOWED_HOST]);
    // Asserted before any skip: `ctx.skip()` aborts the case, and a deny probe
    // checked after it would go unexamined.
    expect(probes[1]).toBe("DENIED_BLOCKED");
    // A blocked allowed probe may be the network, so it is re-judged against
    // this machine's own connectivity. The guest probe is never repeated.
    if (probes[0] !== "ALLOWED_REACHED") {
      skipWhenHostLostTheNetwork(ctx, ALLOWED_URL, "an allowlisted host that answers nothing");
    }
    expect(probes).toEqual(["ALLOWED_REACHED", "DENIED_BLOCKED"]);
  }, 120_000);
});
