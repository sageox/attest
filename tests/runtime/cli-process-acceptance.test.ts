import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { processSnapshotSchema } from "../../src/contracts/cli-process.js";
import { createDaemonSession, generateBundle, loadBundle } from "../../src/index.js";
import type { DaemonClient } from "../../src/index.js";
import { headlessLauncher, launchChromium } from "../backends/shuru/chromium-gate.js";

const fixture = new URL("../fixtures/cli-process-app/", import.meta.url);
const dirs: string[] = [];
const sessions: DaemonClient[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.dispose();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function boot(launchBrowser?: Parameters<typeof createDaemonSession>[0]["launchBrowser"]) {
  const dir = await mkdtemp(join(tmpdir(), "attest-approval-"));
  dirs.push(dir);
  const { manifest } = generateBundle({
    bundleDir: dir,
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
    drivers: [
      {
        surface: "web",
        module: "approval",
        sourceUrl: new URL("acceptance/drivers/web/approval.ts", fixture),
      },
    ],
    executors: [
      {
        id: "cli",
        runtimeModule: "@sageox/attest",
        exportName: "createCliExecutor",
        config: {},
        evidence: {},
      },
      {
        id: "web",
        sourceUrl: new URL("deterministic-web.ts", fixture),
        exportName: "createDeterministicWebExecutor",
        config: {},
        evidence: {},
      },
    ],
  });
  const modules = await loadBundle(dir, manifest);
  const daemon = await createDaemonSession({
    sessionId: "approval-test",
    manifest,
    modules,
    artifactsDir: join(dir, "artifacts"),
    ...(launchBrowser ? { launchBrowser } : {}),
  });
  sessions.push(daemon);
  return { daemon, dir };
}
const call = (verb: string) => ({ surface: "web", module: "approval", verb });
const startSchema = z.strictObject({ url: z.string().url() });
const finishSchema = z.strictObject({ exitCode: z.number().nullable(), confirmed: z.boolean() });

it("bundles the approval journey and performs a real browser click between CLI actions", async (context) => {
  const launched = await launchChromium(headlessLauncher([]));
  if ("skip" in launched) {
    console.warn(`SKIP: ${launched.skip}`);
    context.skip();
    return;
  }
  const { browser } = launched;
  try {
    const { daemon } = await boot(async () => ({
      page: await browser.newPage(),
      close: () => browser.close(),
    }));
    const start = await daemon.invoke(call("start"));
    expect(start.status).toBe("completed");
    const { url } = startSchema.parse(start.data);
    expect(new URL(url).search).toBe("?flow=fixture");
    const ref = start.evidence[0];
    expect(ref).toBeDefined();
    const before = await daemon.readArtifact(ref?.path as string);
    expect(
      processSnapshotSchema.parse(JSON.parse(new TextDecoder().decode(before))).completion,
    ).toBeNull();
    expect((await daemon.invoke(call("approve"), { url })).status).toBe("completed");
    const finish = await daemon.invoke(call("finish"));
    expect(finishSchema.parse(finish.data)).toEqual({ exitCode: 0, confirmed: true });
    expect(await daemon.readArtifact(ref?.path as string)).toEqual(before);
    const preparation = await daemon.prepareForCollection();
    expect(preparation.diagnostics.filter((d) => d.severity !== "info")).toEqual([]);
    await expect(daemon.invoke(call("start"))).rejects.toThrow();
    const finalSnapshots = await Promise.all(
      daemon
        .artifacts()
        .map(async (a) =>
          processSnapshotSchema.parse(
            JSON.parse(new TextDecoder().decode(await daemon.readArtifact(a.id))),
          ),
        ),
    );
    expect(finalSnapshots.some((s) => s.completion?.exitCode === 0)).toBe(true);
  } finally {
    await browser.close();
  }
}, 30_000);

it("a failing browser verb leaves cleanup to preparation and keeps final evidence readable", async () => {
  const { daemon } = await boot();
  await daemon.invoke(call("start"));
  const failure = await daemon.invoke(call("approve"), { fail: true });
  expect(failure.status).toBe("failed");
  const [one, two] = await Promise.all([
    daemon.prepareForCollection(),
    daemon.prepareForCollection(),
  ]);
  expect(two).toEqual(one);
  expect(
    one.diagnostics.filter((d) => d.code === "attest.cli.unfinished-process-cleaned"),
  ).toHaveLength(1);
  const snapshots = await Promise.all(
    daemon
      .artifacts()
      .map(async (a) =>
        processSnapshotSchema.parse(
          JSON.parse(new TextDecoder().decode(await daemon.readArtifact(a.id))),
        ),
      ),
  );
  expect(snapshots.some((s) => s.completion?.terminationReason === "session-closed")).toBe(true);
});
