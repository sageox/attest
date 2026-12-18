import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { exportFrozenRun } from "../../src/index.js";
import { createSubprocRunner } from "../../src/runtime/subproc.js";
import { PLAIN, writePerDeviceRun } from "./screens-fixture.js";

// The export a consumer reads, as this release writes it. ox publishes a copy of
// it in its own tests (sageox/ox internal/attestpublication/testdata/attest-export),
// because ox's checks once refused every real export while passing on a
// hand-written one. A change to the shape below changes what ox receives: refresh
// ox's copy in the same release with
//   ATTEST_GOLDEN_EXPORT_OUT=<dir> pnpm vitest run tests/publication/golden-export.test.ts

const temporary: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "attest-golden-export-"));
  temporary.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
  temporary.length = 0;
});

// What a suite that signs in through OAuth leaves in its evidence: the server's
// metadata, a client registration and a token response, recorded by the
// subprocess runner as a CLI step records them, its origin a session secret.
// Publishers have refused these protocol fields as credentials before.
const ORIGIN = "https://auth.golden.example";
const OAUTH_REPLIES = [
  {
    issuer: ORIGIN,
    token_endpoint: `${ORIGIN}/oauth/token`,
    token_endpoint_auth_methods_supported: ["none"],
  },
  { client_id: "client-golden", client_name: "Golden", token_endpoint_auth_method: "none" },
  {
    access_token: "k3J9sLq0Zp2Xw8Vn4Tb6Yc1Rm5Hd7FgQ",
    expires_in: 900,
    refresh_token: "Wb5Nq2Lx7Ze4Rt9Kp3Hv8Jd1Ms6Fc0Yg",
    scope: "notes",
    token_type: "Bearer",
  },
];
async function recordOAuthEvidence(runDir: string, device: string): Promise<void> {
  const instance = `${PLAIN}-d-${device}`;
  const personaDir = join(runDir, "scenarios", instance, "violet");
  const runner = createSubprocRunner({ artifactsDir: personaDir, secrets: [ORIGIN] });
  // The reply arrives on stdin, as a server's answer does: only the recorded
  // output carries it, so its credentials meet Attest's masking, never argv.
  for (const [ordinal, reply] of OAUTH_REPLIES.entries())
    await runner.run({
      // Bare `node` from / so the log records no path of the machine that wrote it.
      command: "node",
      args: ["-e", "process.stdin.pipe(process.stdout)"],
      cwd: "/",
      stdin: JSON.stringify(reply),
      tag: `oauth step ${ordinal}`,
    });
  await runner.drain();
  // The runner lists each pulled log on its scenario's report; the exporter
  // copies only what a report lists.
  const reportPath = join(runDir, "run-report.json");
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
    scenarios: { scenarioInstanceId: string; report: { pulledEvidence?: unknown[] } }[];
  };
  const scenario = report.scenarios.find((item) => item.scenarioInstanceId === instance);
  if (scenario === undefined) throw new Error(`fixture lost ${instance}`);
  scenario.report.pulledEvidence = [
    ...(scenario.report.pulledEvidence ?? []),
    ...readdirSync(join(personaDir, "subproc"))
      .sort()
      .map((name) => ({ persona: "violet", path: `subproc/${name}` })),
  ];
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
}

/** Every field path in a JSON document, array positions folded to `*`, sorted. */
function shapeOf(value: unknown, path = "", into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) shapeOf(item, `${path}/*`, into);
  else if (value !== null && typeof value === "object")
    for (const [key, item] of Object.entries(value)) {
      into.add(`${path}/${key}`);
      shapeOf(item, `${path}/${key}`, into);
    }
  return into;
}

describe("the golden export", () => {
  it("keepsTheDocumentShapeConsumersRead", async () => {
    const outDir = scratch();
    const runDir = writePerDeviceRun(scratch(), ["desktop", "phone"]);
    for (const device of ["desktop", "phone"]) await recordOAuthEvidence(runDir, device);
    await exportFrozenRun({ runDir, outDir });
    const read = (name: string) => JSON.parse(readFileSync(join(outDir, name), "utf8")) as unknown;
    const shape = {
      "run.json": [...shapeOf(read("run.json"))].sort(),
      "screens.json": [...shapeOf(read("screens.json"))].sort(),
    };
    await expect(`${JSON.stringify(shape, null, 2)}\n`).toMatchFileSnapshot(
      "./__snapshots__/golden-export-shape.json",
    );
    const keep = process.env.ATTEST_GOLDEN_EXPORT_OUT;
    if (keep) {
      // A merge into an older copy would keep files this export no longer has.
      if (existsSync(keep) && readdirSync(keep).length > 0)
        throw new Error(`ATTEST_GOLDEN_EXPORT_OUT must be a new or empty directory: ${keep}`);
      cpSync(outDir, keep, { recursive: true });
    }
  });
});
