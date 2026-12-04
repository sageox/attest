import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("waits for a pending command to report failure even when its handles are unreferenced", () => {
  const root = mkdtempSync(join(tmpdir(), "attest-pending-command-"));
  try {
    writeFileSync(
      join(root, "attest.server.ts"),
      `
      // Model an adapter/load operation awaiting an unreferenced retry timer.
      await new Promise(resolve => { setTimeout(resolve, 100).unref(); });
      throw new Error("synthetic pending-command failure");
    `,
    );
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../../dist/cli.js", import.meta.url)),
        "compile",
        "--app",
        join(root, "attest.server.ts"),
      ],
      {
        cwd: root,
        encoding: "utf8",
        // A cold CLI import may take seconds under the full suite; bound a hang.
        timeout: 30_000,
      },
    );
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain("synthetic pending-command failure");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
