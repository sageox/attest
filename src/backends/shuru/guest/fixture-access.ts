import { execFileSync } from "node:child_process";
import { sessionFilePathSchema } from "../../../contracts/session-fixture.js";

/** Enforce access intent before any project module or driver can execute. */
export function protectFixtureDirectories(directories: readonly string[]): void {
  for (const directory of directories) {
    sessionFilePathSchema.parse(directory);
    try {
      // Shuru :ro protects the host but permits guest writes through a tmpfs
      // overlay, so remount that overlay read-only.
      // https://github.com/superhq-ai/shuru#directory-mounts
      // `bind` changes the per-mount VFS flag; a plain filesystem remount asks
      // OverlayFS to reconfigure, which this kernel refuses.
      execFileSync("mount", ["-o", "remount,bind,ro", "--", directory], {
        encoding: "utf8",
        stdio: "pipe",
        // Bounds a broken mount helper so bootstrap fails fast.
        timeout: 10_000,
      });
    } catch (error) {
      const stderr = (error as { stderr?: unknown }).stderr;
      const detail =
        typeof stderr === "string" && stderr.trim() ? stderr.trim() : (error as Error).message;
      throw new Error(
        `cannot make fixture directory ${directory} read-only; session refused: ${detail}`,
      );
    }
  }
}
