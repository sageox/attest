import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBrowserResource, createSubprocessResource } from "../../src/runtime/resources.js";

describe("dry-run browser resource stub (ADR-002 escape hatch)", () => {
  it("noLaunchYieldsDryRunResource: the default seam is the stub, close is a no-op", async () => {
    const { resource, close } = await createBrowserResource();
    expect(resource.dryRun).toBe(true);
    expect(resource.kind).toBe("browser");
    await expect(close()).resolves.toBeUndefined();
  });

  it("realPropertyAccessThrowsActionableError: a verb reaching for page.X gets a clear message", async () => {
    const { resource } = await createBrowserResource();
    const page = resource.page as { goto: unknown };
    expect(() => page.goto).toThrow(/dry-run browser stub/);
    expect(() => page.goto).toThrow(/page\.goto/);
  });

  it("thenAndSymbolAccessStaySilentlyUndefined: await and String() must not blow up", async () => {
    const { resource } = await createBrowserResource();
    const page = resource.page as Record<PropertyKey, unknown>;
    // `then === undefined` makes `await page` resolve to the proxy, not hang/throw.
    expect(page.then).toBeUndefined();
    // A symbol access (what String()/console.log reach for) is silently undefined.
    expect(page[Symbol.toPrimitive]).toBeUndefined();
    await expect(Promise.resolve(page)).resolves.toBe(page);
  });
});

// Secondary probe only: the sampling loop catches a torn truncate-then-write
// only when a sample lands inside the write window (~1 run in 4), so it must
// never be the sole guard. The deterministic cell is in
// resources-atomic-write.test.ts.
describe("browser evidence writer replaces a re-written artifact atomically", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("aReaderNeverSeesATornNetworkLogWhileANewerSnapshotIsBeingWritten", async () => {
    const dir = mkdtempSync(join(tmpdir(), "attest-evidence-atomic-"));
    dirs.push(dir);
    const { resource } = await createBrowserResource(undefined, { artifactsDir: dir });
    const evidence = resource.evidence;
    if (evidence === undefined) throw new Error("evidence writer was not armed");

    const record = (i: number) =>
      `${JSON.stringify({ requestId: `r${i}`, url: "https://app.example/x", outcome: "complete" })}\n`;
    const first = Array.from({ length: 400 }, (_, i) => record(i)).join("");
    const second = Array.from({ length: 800 }, (_, i) => record(i)).join("");
    const target = join(dir, "web", "network.jsonl");
    await evidence.write("web/network.jsonl", first, "jsonl");

    // Sample the file on every turn of the loop while the second snapshot is
    // being written: a truncate-then-write shows up as a sample that is neither
    // snapshot.
    let settled = false;
    const pending = evidence.write("web/network.jsonl", second, "jsonl").finally(() => {
      settled = true;
    });
    const observed: string[] = [];
    const siblings = new Set<string>();
    while (!settled) {
      const bytes = readFileSync(target, "utf8");
      observed.push(
        bytes === first ? "first" : bytes === second ? "second" : `torn:${bytes.length}`,
      );
      for (const name of readdirSync(join(dir, "web"))) {
        if (name !== "network.jsonl") siblings.add(name);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    await pending;

    expect(observed.length).toBeGreaterThan(0);
    expect([...new Set(observed)].filter((o) => o.startsWith("torn:"))).toEqual([]);
    // The daemon's artifact channel table matches by extension, so a scratch
    // file a crash leaves behind must never be listable as a session artifact.
    for (const name of siblings) {
      expect(name.endsWith(".jsonl")).toBe(false);
    }
    expect(readdirSync(join(dir, "web"))).toEqual(["network.jsonl"]);
    expect(readFileSync(target, "utf8")).toBe(second);
  });
});

describe("subprocess resource close flushes pending evidence", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("closeAwaitsOutstandingLogWrites: the subproc artifact is on disk the instant close() resolves", async () => {
    const dir = mkdtempSync(join(tmpdir(), "attest-flush-"));
    dirs.push(dir);
    const { resource, close } = createSubprocessResource({ artifactsDir: dir });
    // The per-invocation log write is fire-and-forget inside the runner: `run`
    // resolves before the artifact is on disk.
    await resource.run({ command: process.execPath, args: ["-e", "0"], tag: "flush" });

    await close();

    // No polling: a no-op close loses this race (the dir does not exist yet,
    // so readdirSync throws ENOENT).
    const files = readdirSync(join(dir, "subproc"));
    expect(files.length).toBeGreaterThan(0);
  });

  it("masksAValueLearnedAfterCreationWhenNoSessionRedactorIsGiven", async () => {
    const dir = mkdtempSync(join(tmpdir(), "attest-learned-"));
    dirs.push(dir);
    const learned: string[] = [];
    const { resource, close } = createSubprocessResource({
      artifactsDir: dir,
      learnedSecrets: () => learned,
    });
    // Synthetic value, learned after the resource exists.
    learned.push("lv-77aa9c-learned");
    await resource.run({
      command: process.execPath,
      args: ["-e", "process.stdout.write(require('node:fs').readFileSync(0, 'utf8'))"],
      stdin: "got lv-77aa9c-learned\n",
      tag: "learned",
    });
    await close();
    // One-shot runs write a plain-text `.log` (a header, then `--- stdout ---` /
    // `--- stderr ---` sections), not JSON.
    const logs = readdirSync(join(dir, "subproc")).map((name) =>
      readFileSync(join(dir, "subproc", name), "utf8"),
    );
    expect(logs).toHaveLength(1);
    const log = logs[0] as string;
    const stdout = log.slice(
      log.indexOf("--- stdout ---\n") + "--- stdout ---\n".length,
      log.indexOf("\n--- stderr ---"),
    );
    expect(stdout).toBe("got <redacted-secret>\n");
    expect(log.split("lv-77aa9c").length - 1).toBe(0);
  });
});
