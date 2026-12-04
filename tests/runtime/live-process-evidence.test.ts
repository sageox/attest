import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { processSnapshotSchema } from "../../src/contracts/cli-process.js";
import { type SubprocRunner, createSubprocRunner } from "../../src/runtime/subproc.js";
import { deferred, flush } from "./harness.js";

const io = vi.hoisted(() => ({ beforeWrite: undefined as undefined | (() => Promise<void>) }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      if (String(args[0]).endsWith(".json.tmp")) await io.beforeWrite?.();
      return fs.writeFile(...args);
    },
  };
});
let runner: SubprocRunner;
let dir: string;
afterEach(async () => {
  io.beforeWrite = undefined;
  await runner?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});
async function setup(suppressLogs = false) {
  dir = await mkdtemp(join(tmpdir(), "attest-process-write-"));
  runner = createSubprocRunner({ artifactsDir: dir, suppressLogs });
}
const child = {
  command: process.execPath,
  args: ["-e", "console.log('ready');process.stdin.resume()"],
  until: { pattern: { source: "ready" } },
};

it("does not hand out a ref until atomic publication finishes, and abort during publication still kills the child", async () => {
  await setup();
  const entered = deferred<void>();
  const release = deferred<void>();
  io.beforeWrite = async () => {
    entered.resolve();
    await release.promise;
  };
  const abort = new AbortController();
  let settled = false;
  const start = runner.start({ ...child, signal: abort.signal }).then((result) => {
    settled = true;
    return result;
  });
  await entered.promise;
  await flush();
  expect(settled).toBe(false);
  expect((await readdir(join(dir, "subproc"))).filter((p) => p.endsWith(".json"))).toEqual([]);
  abort.abort();
  release.resolve();
  const result = await start;
  expect(result.status).toBe("timeout");
  expect(result.raw.completion?.signal).toBe("SIGTERM");
  const snapshot = processSnapshotSchema.parse(
    JSON.parse(await readFile(join(dir, result.evidence[0]?.path as string), "utf8")),
  );
  expect(snapshot.completion?.terminationReason).toBe("invocation-aborted");
});
it("keeps the execution result and reports disk failure without a phantom ref", async () => {
  await setup();
  io.beforeWrite = async () => {
    throw new Error("synthetic ENOSPC");
  };
  const result = await runner.start(child);
  expect(result.status).toBe("completed");
  expect(result.evidence).toEqual([]);
  expect(result.diagnostics.some((d) => d.code === "attest.cli.evidence-write-failed")).toBe(true);
});
it("the diagnostics kill switch suppresses process files", async () => {
  await setup(true);
  const result = await runner.start(child);
  expect(result.evidence).toEqual([]);
  expect(await readdir(dir)).toEqual([]);
});

it("drain waits for its captured write checkpoint, not later producers", async () => {
  await setup();
  const firstEntered = deferred<void>();
  const secondEntered = deferred<void>();
  const firstRelease = deferred<void>();
  const secondRelease = deferred<void>();
  let count = 0;
  io.beforeWrite = async () => {
    const writeNumber = ++count;
    if (writeNumber === 1) {
      firstEntered.resolve();
      await firstRelease.promise;
    }
    if (writeNumber === 2) {
      secondEntered.resolve();
      await secondRelease.promise;
    }
  };
  const first = runner.start(child);
  await firstEntered.promise;
  const checkpoint = runner.drain();
  let secondSettled = false;
  const second = runner.start(child).then((result) => {
    secondSettled = true;
    return result;
  });
  await secondEntered.promise;
  firstRelease.resolve();
  await checkpoint;
  expect(secondSettled).toBe(false);
  secondRelease.resolve();
  await Promise.all([first, second]);
});
