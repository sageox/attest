import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  type BundleModules,
  type DaemonClient,
  type ProjectBundleManifest,
  createDaemonSession,
} from "../../src/index.js";
import { makeExecutor, makeManifest, makeModules } from "./harness.js";

function noopModules(): BundleModules {
  return makeModules(
    { noop: makeExecutor("noop", async () => ({ ok: true })) },
    {
      surface: "cli",
      module: "noop",
      verbs: {
        async ping() {
          return { ok: true };
        },
      },
    },
  );
}

const manifest: ProjectBundleManifest = makeManifest([{ id: "noop" }]);

const tmpDirs: string[] = [];
function artifactsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-artifacts-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function seedChannels(dir: string): void {
  mkdirSync(join(dir, "subproc"), { recursive: true });
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "subproc", "001-run.log"), "subproc bytes");
  writeFileSync(join(dir, "web", "001-goto.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(dir, "web", "001-goto.html"), "<html>dom</html>");
  writeFileSync(join(dir, "web", "002-act.log"), "console line");
  writeFileSync(join(dir, "web", "network.jsonl"), '{"requestId":"r1","outcome":"pending"}\n');
  // Outside every channel: an unmatched extension and a root-level file.
  writeFileSync(join(dir, "web", "003-cache.bin"), "not evidence");
  writeFileSync(join(dir, "rogue.log"), "outside every channel dir");
}

async function bootDaemon(dir: string): Promise<DaemonClient> {
  return createDaemonSession({
    sessionId: "sess-artifacts",
    manifest,
    modules: noopModules(),
    artifactsDir: dir,
  });
}

describe("daemon artifact channels", () => {
  it("listsEveryChannelKindWithTheUnchangedWireShape", async () => {
    const dir = artifactsDir();
    seedChannels(dir);
    const daemon = await bootDaemon(dir);
    try {
      const byId = new Map(daemon.artifacts().map((a) => [a.id, a]));
      expect([...byId.keys()].sort()).toEqual([
        "subproc/001-run.log",
        "web/001-goto.html",
        "web/001-goto.png",
        "web/002-act.log",
        "web/network.jsonl",
      ]);
      expect(byId.get("subproc/001-run.log")?.kind).toBe("subproc-log");
      expect(byId.get("web/001-goto.png")?.kind).toBe("web-screenshot");
      expect(byId.get("web/001-goto.html")?.kind).toBe("web-dom");
      expect(byId.get("web/002-act.log")?.kind).toBe("web-console");
      // No EvidenceRef names the ambient network log, so listing it is the only
      // thing that makes it reachable.
      expect(byId.get("web/network.jsonl")?.kind).toBe("web-network");
      for (const artifact of byId.values()) {
        expect(Object.keys(artifact).sort()).toEqual(["bytes", "id", "kind", "name"]);
      }
      expect(new TextDecoder().decode(await daemon.readArtifact("web/002-act.log"))).toBe(
        "console line",
      );
      // node's readFile returns a Buffer subclass; the contract is the bytes.
      expect(new Uint8Array(await daemon.readArtifact("web/001-goto.png"))).toEqual(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      );
    } finally {
      await daemon.dispose();
    }
  });

  it("readsResolveThroughTheListingOnly: traversal and unlisted ids are rejected", async () => {
    const dir = artifactsDir();
    seedChannels(dir);
    const daemon = await bootDaemon(dir);
    try {
      await expect(daemon.readArtifact("../../etc/passwd")).rejects.toThrow(/no artifact/);
      // Resolves to a real file on disk, but the id is not in the listing.
      await expect(daemon.readArtifact("web/../subproc/001-run.log")).rejects.toThrow(
        /no artifact/,
      );
      await expect(daemon.readArtifact("web/003-cache.bin")).rejects.toThrow(/no artifact/);
      await expect(daemon.readArtifact("rogue.log")).rejects.toThrow(/no artifact/);
    } finally {
      await daemon.dispose();
    }
  });

  it("emptyChannelsYieldAnEmptyListingNotAnError", async () => {
    const dir = artifactsDir();
    const daemon = await bootDaemon(dir);
    try {
      expect(daemon.artifacts()).toEqual([]);
    } finally {
      await daemon.dispose();
    }
  });
});
