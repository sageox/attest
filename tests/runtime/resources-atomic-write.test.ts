import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Observes the fs operations through a seam. The race cell in
// resources-impl.test.ts catches a torn truncate-then-write only when a sample
// lands inside the write window (roughly 1 run in 4), so it cannot guard a
// revert to plain writeFile on its own.

const fsSeam = vi.hoisted(() => ({
  ops: [] as { op: "writeFile" | "rename"; path: string; to?: string }[],
  failRename: false,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    writeFile: (async (
      path: Parameters<typeof real.writeFile>[0],
      data: Parameters<typeof real.writeFile>[1],
      ...rest: unknown[]
    ) => {
      fsSeam.ops.push({ op: "writeFile", path: String(path) });
      return (real.writeFile as (...a: unknown[]) => Promise<void>)(path, data, ...rest);
    }) as typeof real.writeFile,
    rename: (async (
      from: Parameters<typeof real.rename>[0],
      to: Parameters<typeof real.rename>[1],
    ) => {
      fsSeam.ops.push({ op: "rename", path: String(from), to: String(to) });
      if (fsSeam.failRename) {
        throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
      }
      return real.rename(from, to);
    }) as typeof real.rename,
  };
});

// Imported after the mock is registered (vi.mock hoists above imports), so the
// writer under test resolves the seam, not the raw module.
import { createBrowserResource } from "../../src/runtime/resources.js";

describe("browser evidence writer: temp-file-then-rename is the mechanism, not a race outcome", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    fsSeam.ops.length = 0;
    fsSeam.failRename = false;
  });

  async function armedWriter() {
    const dir = mkdtempSync(join(tmpdir(), "attest-atomic-seam-"));
    dirs.push(dir);
    const { resource } = await createBrowserResource(undefined, { artifactsDir: dir });
    const evidence = resource.evidence;
    if (evidence === undefined) throw new Error("evidence writer was not armed");
    return { dir, evidence };
  }

  it("everyReplaceWritesADotTmpSiblingThenRenamesItOverTheTargetNeverTheTargetDirectly", async () => {
    const { dir, evidence } = await armedWriter();
    const target = join(dir, "web", "network.jsonl");
    const first = '{"requestId":"r1","url":"https://app.example/a","outcome":"complete"}\n';
    const second = '{"requestId":"r2","url":"https://app.example/b","outcome":"complete"}\n';

    await evidence.write("web/network.jsonl", first, "jsonl");
    await evidence.write("web/network.jsonl", second, "jsonl");

    expect(fsSeam.ops.map((o) => o.op)).toEqual(["writeFile", "rename", "writeFile", "rename"]);
    for (let i = 0; i < fsSeam.ops.length; i += 2) {
      const write = fsSeam.ops[i] as { path: string };
      const rename = fsSeam.ops[i + 1] as { path: string; to?: string };
      expect(write.path).not.toBe(target);
      expect(dirname(write.path)).toBe(dirname(target));
      // Dot-prefixed and `.tmp`-suffixed: the daemon's artifact channel table
      // matches by extension, so a crash-orphaned scratch file is not
      // listable, not pullable, and can never be reported as evidence.
      expect(basename(write.path).startsWith(".")).toBe(true);
      expect(write.path.endsWith(".tmp")).toBe(true);
      expect(rename.path).toBe(write.path);
      expect(rename.to).toBe(target);
    }
    expect(readFileSync(target, "utf8")).toBe(second);
    expect(readdirSync(join(dir, "web"))).toEqual(["network.jsonl"]);
  });

  it("aFailedRenamePropagatesTheOriginalErrorRemovesItsScratchFileAndLeavesThePriorSnapshot", async () => {
    const { dir, evidence } = await armedWriter();
    const target = join(dir, "web", "network.jsonl");
    const first = '{"requestId":"r1","url":"https://app.example/a","outcome":"complete"}\n';
    await evidence.write("web/network.jsonl", first, "jsonl");

    fsSeam.failRename = true;
    await expect(evidence.write("web/network.jsonl", "replacement\n", "jsonl")).rejects.toThrow(
      "EIO",
    );

    expect(readFileSync(target, "utf8")).toBe(first);
    const failedTmp = fsSeam.ops.filter((o) => o.op === "writeFile").at(-1)?.path as string;
    expect(failedTmp.endsWith(".tmp")).toBe(true);
    expect(existsSync(failedTmp)).toBe(false);
    expect(readdirSync(join(dir, "web"))).toEqual(["network.jsonl"]);
  });
});
