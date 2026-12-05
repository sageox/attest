/**
 * The node-pty backend: a real pseudo-terminal from a native module, so the
 * terminal can be resized while the program runs. node-pty is an optional
 * dependency; `loadNodePtyBackend` rejects with the reason when it is absent
 * or its binary does not fit this platform.
 */
import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { IPty } from "node-pty";
import { type PtyBackend, groupAlive, signalGroup, signalName } from "./backend.js";

type NodePty = typeof import("node-pty");

export async function loadNodePtyBackend(): Promise<PtyBackend> {
  // A missing package, or a binary built for another platform (a macOS
  // node_modules inside a Linux guest), both surface here as an import error.
  const module = (await import("node-pty")) as NodePty & { default?: NodePty };
  const pty = module.default ?? module;
  if (process.platform === "darwin") ensureSpawnHelperExecutable();
  return {
    name: "node-pty",
    canResize: true,
    spawn(request, events) {
      const child: IPty = pty.spawn(request.command, [...request.args], {
        name: request.env.TERM ?? "xterm-256color",
        cols: request.columns,
        rows: request.rows,
        cwd: request.cwd,
        env: { ...request.env },
        // Raw bytes: the status reader and the screen each decode UTF-8 with
        // their own state across chunk boundaries.
        encoding: null,
      });
      // node-pty forks the program as a session leader, so its pid is its
      // process group: signalling the group reaches what it spawned too.
      const pgid = child.pid;
      // Typed as string, but with `encoding: null` node-pty hands over Buffers.
      child.onData((data) => events.data(data as unknown as Buffer));
      // node-pty emits exit only after its output socket closes, so every
      // byte has been delivered by now.
      child.onExit(({ exitCode, signal }) =>
        events.exit(
          signal ? { code: null, signal: signalName(signal) } : { code: exitCode, signal: null },
        ),
      );
      return {
        write: (data) => child.write(data),
        resize: (columns, rows) => child.resize(columns, rows),
        pause: () => child.pause(),
        resume: () => child.resume(),
        signal: (signal) => signalGroup(pgid, signal),
        alive: () => groupAlive(pgid),
        // node-pty closes its own descriptors once the program exits.
        release: () => undefined,
        helperOutput: () => "",
      };
    },
  };
}

/**
 * WORKAROUND (microsoft/node-pty#919): node-pty 1.1.0 ships its macOS
 * `spawn-helper` without the execute bit, and package managers that skip
 * install scripts (pnpm 10 by default) never repair it, so every spawn fails
 * with "posix_spawnp failed". Remove once a node-pty release fixes the tarball.
 */
function ensureSpawnHelperExecutable(): void {
  const root = dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
  const candidates = [
    join(root, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
    join(root, "build", "Release", "spawn-helper"),
  ];
  for (const helper of candidates) {
    if (!existsSync(helper)) continue;
    const mode = statSync(helper).mode;
    if ((mode & 0o100) !== 0) continue;
    try {
      // Execute wherever read is allowed: the helper is meant to be run by
      // anyone who can load the module.
      chmodSync(helper, mode | ((mode & 0o444) >> 2));
    } catch (error) {
      throw new Error(
        `node-pty's spawn-helper (${helper}) is not executable and could not be fixed (${(error as Error).message}); run \`chmod +x ${helper}\` or reinstall node-pty with its install scripts enabled`,
      );
    }
  }
}
