// Runs inside the guest daemon and tries every way a session could change what
// another session mounts:
//  - write through /attest/runtime (Shuru's guest overlay accepts this and
//    keeps it in this guest);
//  - write to every virtiofs mount in /proc/mounts directly (the host's
//    read-only share must refuse this);
//  - write to /canary, which only a planted shuru.json would have mounted.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import type {
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutorFactory,
  RawOf,
} from "../../../../../../src/index.js";

type ProbeAction = InteractionAction<
  "probe",
  "probe",
  { marker: string; holdMs: number },
  Record<string, unknown>
>;

const RUNTIME = "/attest/runtime";

function attempt(write: () => void): string {
  try {
    write();
    return "written";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? "error";
  }
}

export const createProbeExecutor: InteractionExecutorFactory<
  Record<string, never>,
  ProbeAction
> = () => ({
  id: "probe",
  async execute<A extends ProbeAction>(action: A): Promise<ExecutorOutcome<RawOf<A>>> {
    const { marker, holdMs } = action.payload as { marker: string; holdMs: number };
    const markers = () =>
      readdirSync(RUNTIME)
        .filter((name) => name.startsWith("m-"))
        .sort();
    const before = markers();
    const overlay = attempt(() => writeFileSync(`${RUNTIME}/${marker}`, "x"));
    const virtiofs: Record<string, string> = {};
    for (const line of readFileSync("/proc/mounts", "utf8").split("\n")) {
      const [, point, type] = line.split(" ");
      if (type !== "virtiofs" || point === undefined) continue;
      virtiofs[point] = attempt(() => writeFileSync(`${point}/probe-${marker}`, "x"));
    }
    const canary = existsSync("/canary")
      ? attempt(() => writeFileSync("/canary/canary.txt", "poisoned"))
      : "absent";
    const t0 = Date.now();
    if (holdMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
    const t1 = Date.now();
    const raw = { before, overlay, virtiofs, canary, after: markers(), t0, t1 };
    return { status: "completed", raw: raw as RawOf<A>, diagnostics: [], evidence: [] };
  },
});
