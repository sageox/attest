import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ShuruLauncher } from "../../../src/backends/shuru/provider.js";
import { SESSION_DESCRIPTOR, hostPathOf } from "./staged-mounts.js";

export const DAEMON_ENTRY_REL = join("backends", "shuru", "guest", "daemon-entry.js");

/**
 * Runs the real `daemon-entry.js` as a host child process from the runtime
 * tree the adapter staged, resolving every guest path through the adapter's
 * own `--mount` table. Everything before launch is the real provisioning
 * pipeline, so this proves what staging produced without a microVM.
 *
 * `beforeLaunch` may rewrite staged files first (what a stale or tampered
 * runtime carries); `children` collects each process for the caller's
 * teardown.
 */
export function hostProcessLauncher(options: {
  children: ChildProcess[];
  beforeLaunch?: (guestPath: (path: string) => string) => void;
}): ShuruLauncher {
  return {
    requireBinary: () => process.execPath,
    // A supported version string: the adapter refuses shuru < 0.7.0 before launch.
    version: async () => "shuru 0.11.0 (host-process guest harness, no real shuru)",
    launch: (_binary, args, launchOptions) => {
      const cwd = launchOptions.cwd;
      const guestPath = (path: string): string => hostPathOf(args, cwd, path);
      const forward = args[args.indexOf("-p") + 1];
      const hostPort = Number(String(forward).split(":")[0]);

      options.beforeLaunch?.(guestPath);

      const staged = JSON.parse(readFileSync(guestPath(SESSION_DESCRIPTOR), "utf8")) as Record<
        string,
        unknown
      >;
      const sessionDir = guestPath("/attest/session");
      const artifactsDir = join(dirname(sessionDir), "artifacts");
      mkdirSync(artifactsDir, { recursive: true });
      const hostDescriptor = {
        ...staged,
        port: hostPort,
        bundleDir: guestPath(String(staged.bundleDir)),
        artifactsDir,
      };
      const descriptorPath = join(sessionDir, "host-session.json");
      writeFileSync(descriptorPath, JSON.stringify(hostDescriptor, null, 2));

      const child = spawn(
        process.execPath,
        [guestPath(`/attest/runtime/${DAEMON_ENTRY_REL}`), descriptorPath],
        { cwd, stdio: ["ignore", "pipe", "pipe"] },
      );
      options.children.push(child);
      return child;
    },
  };
}
