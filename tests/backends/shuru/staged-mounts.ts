import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { stagingBaseFor } from "../../../src/backends/shuru/staging.js";

export const SESSION_DESCRIPTOR = "/attest/session/session.json";

/**
 * Resolved from the `--mount` table of the argv the adapter handed Shuru and
 * the CWD it ran Shuru in, the way the substrate resolves it, so stand-ins for
 * a guest do not assume a staging layout.
 */
export function hostPathOf(args: readonly string[], cwd: string, guestPath: string): string {
  let best: { source: string; location: string } | undefined;
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] !== "--mount") continue;
    const [source, location] = String(args[i + 1]).split(":");
    if (source === undefined || location === undefined) continue;
    const covers = guestPath === location || guestPath.startsWith(`${location}/`);
    if (covers && (best === undefined || location.length > best.location.length))
      best = { source, location };
  }
  if (best === undefined) throw new Error(`no --mount covers ${guestPath}`);
  return join(cwd, best.source, guestPath.slice(best.location.length));
}

export function stagedRun(stagingRoot: string): { run: string; sessions: string[] } {
  const base = stagingBaseFor(stagingRoot);
  // Published runtimes sit beside the run roots, in their own directory.
  const runs = readdirSync(base, { withFileTypes: true }).filter(
    (e) => e.isDirectory() && e.name.startsWith("run-"),
  );
  if (runs.length !== 1)
    throw new Error(`expected one run root under ${base}, found ${runs.length}`);
  const run = join(base, runs[0]?.name ?? "");
  return { run, sessions: readdirSync(join(run, "sessions")) };
}

export function runtimeDirsOf(run: string, variant: "lean" | "browser"): string[] {
  // `run` is a run root or the staging base itself (a session's `root`).
  const cache = [join(run, "runtime-cache"), join(dirname(run), "runtime-cache")].find((dir) =>
    existsSync(dir),
  );
  if (cache === undefined) return [];
  return readdirSync(cache)
    .filter((name) => name.startsWith(`runtime-${variant}-`))
    .map((name) => join(cache, name));
}
