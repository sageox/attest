import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { stageSession } from "../../../src/backends/shuru/staging.js";
import { parseRuntimeEnvelope } from "../../../src/contracts/index.js";
import { type SessionFile, type SessionSpec, generateBundle } from "../../../src/index.js";
import { resolveBundleSessionFiles } from "../../../src/runtime/index.js";
import { runtimeDirsOf } from "./staged-mounts.js";
import { useTier1Substrate } from "./tier1.js";

/**
 * Sessions of one process share one staged runtime tree, so no session may be
 * able to change what another mounts.
 *
 * Skips, never fails, when shuru, `attest-base` or `dist/` is absent.
 */

const substrate = useTier1Substrate("shared-runtime.tier1", { dist: true });
const reason = substrate.staticReason;

/** Real microVMs: a boot dominates, and a wedged one must fail, not hang. */
const VM_CASE_TIMEOUT_MS = 240_000;
/** Long enough that two concurrent sessions each write inside the other's hold. */
const HOLD_MS = 8_000;

const fixture = new URL("fixtures/runtime-probe/", import.meta.url);
const tempDirs: string[] = [];
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function probeFiles(): SessionFile[] {
  const bundleDir = freshDir("shuru-runtime-probe-bundle-");
  generateBundle({
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
    drivers: [
      { surface: "web", module: "probe", sourceUrl: new URL("drivers/web/probe.ts", fixture) },
    ],
    executors: [
      {
        id: "probe",
        exportName: "createProbeExecutor",
        config: {},
        evidence: {},
        sourceUrl: new URL("executors/probe.ts", fixture),
      },
    ],
  });
  return resolveBundleSessionFiles(bundleDir);
}

function spec(sessionId: string, files: readonly SessionFile[]): SessionSpec {
  return {
    sessionId,
    persona: "shopper",
    baseUrl: "http://sut.invalid:3000",
    allowHosts: [],
    files: [...files],
  };
}

const probeSchema = z.strictObject({
  before: z.array(z.string()),
  overlay: z.string(),
  virtiofs: z.record(z.string(), z.string()),
  canary: z.string(),
  after: z.array(z.string()),
  t0: z.number(),
  t1: z.number(),
});

function treeHash(dir: string): string {
  const hash = createHash("sha256");
  const walk = (at: string) => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      const stat = statSync(path);
      hash.update(`${relative(dir, path)}\0${stat.mode}\0`);
      if (stat.isDirectory()) walk(path);
      else hash.update(readFileSync(path));
    }
  };
  walk(dir);
  return hash.digest("hex");
}

/**
 * Staged up front so the test can hash the runtime before any VM mounts it and
 * plant files beside it. The provider's sessions reuse the same run root: it
 * is per process and per staging base.
 */
function plantedRunRoot(stagingRoot: string): { run: string; canary: string; runtime: string } {
  const staged = stageSession({
    sessionId: "sid-plant",
    files: [],
    stagingRoot,
    sessionDir: "/attest/session",
    descriptorFilename: "session.json",
  });
  staged.cleanup();
  const run = staged.root;
  const canary = join(run, "canary");
  mkdirSync(canary);
  writeFileSync(join(canary, "canary.txt"), "original");
  // What `shuru run` would merge from its CWD if the adapter let it.
  writeFileSync(
    join(run, "shuru.json"),
    JSON.stringify({ allow_host_writes: true, mounts: ["./canary:/canary:rw"] }),
  );
  return { run, canary, runtime: staged.runtimeDir };
}

async function probe(
  provider: ReturnType<typeof shuruProvider>,
  files: readonly SessionFile[],
  marker: string,
  holdMs: number,
) {
  const session = await provider.provision(spec(`sid-${marker}`, files));
  try {
    const envelope = parseRuntimeEnvelope(
      await session.client.invoke(
        { surface: "web", module: "probe", verb: "probe" },
        {
          marker,
          holdMs,
        },
      ),
    );
    expect(envelope.status, JSON.stringify(envelope.diagnostics)).toBe("completed");
    return probeSchema.parse(envelope.data);
  } finally {
    await session.teardown();
  }
}

function expectEveryVirtiofsWriteRefused(virtiofs: Record<string, string>): void {
  // The runtime, the session descriptor and the bundle at least.
  expect(Object.keys(virtiofs).length).toBeGreaterThanOrEqual(3);
  for (const [point, outcome] of Object.entries(virtiofs)) {
    expect(["EROFS", "EPERM", "EACCES"], `${point} answered ${outcome}`).toContain(outcome);
  }
}

describe.skipIf(reason !== null)("one staged runtime shared by a run's sessions (tier 1)", () => {
  it(
    "refuses every host-side write, keeps the host tree byte-identical and ignores a planted shuru.json",
    async () => {
      const stagingRoot = freshDir("shuru-shared-seq-");
      const { run, canary, runtime } = plantedRunRoot(stagingRoot);
      const staged = treeHash(runtime);
      const provider = shuruProvider({ stagingRoot });
      const files = probeFiles();
      const marker = (n: number) => `m-${n}-${randomUUID().slice(0, 8)}`;

      const first = await probe(provider, files, marker(1), 0);
      const second = await probe(provider, files, marker(2), 0);

      for (const seen of [first, second]) {
        expectEveryVirtiofsWriteRefused(seen.virtiofs);
        expect(seen.canary).toBe("absent");
        expect(seen.before).toEqual([]);
      }
      expect(second.before).toEqual([]);
      expect(second.after).toEqual([expect.stringMatching(/^m-2-/)]);
      expect(treeHash(runtime)).toBe(staged);
      expect(readFileSync(join(canary, "canary.txt"), "utf8")).toBe("original");
      expect(runtimeDirsOf(run, "lean")).toEqual([runtime]);
    },
    VM_CASE_TIMEOUT_MS * 2,
  );

  it(
    "keeps two overlapping sessions from seeing each other's runtime writes",
    async () => {
      // Would catch a Shuru release that moved the overlay's upper layer onto the
      // host.
      const provider = shuruProvider({ stagingRoot: freshDir("shuru-shared-conc-") });
      const files = probeFiles();
      const [a, b] = await Promise.all([
        probe(provider, files, `m-a-${randomUUID().slice(0, 8)}`, HOLD_MS),
        probe(provider, files, `m-b-${randomUUID().slice(0, 8)}`, HOLD_MS),
      ]);
      // The precondition: each wrote before the other finished holding.
      expect(a.t0 < b.t1 && b.t0 < a.t1).toBe(true);
      expect(a.before).toEqual([]);
      expect(b.before).toEqual([]);
      expect(a.after).toEqual([expect.stringMatching(/^m-a-/)]);
      expect(b.after).toEqual([expect.stringMatching(/^m-b-/)]);
    },
    VM_CASE_TIMEOUT_MS * 2,
  );
});
