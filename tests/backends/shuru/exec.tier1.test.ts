import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { ATTEST_BASE_REVISION, parseBaseRelease } from "../../../src/backends/shuru/base-image.js";
import { flattenScenarioOperations } from "../../../src/contracts/index.js";
import { parseRunReport } from "../../../src/index.js";
import { repoRoot, stderrBesidesProgress, useTier1Substrate } from "./tier1.js";

// Nothing is staged by hand: the fixture's only backend configuration is
// `shuruProvider({})`. The verb's result carries `/etc/attest/base-release`,
// which exists only in the `attest-base` image, so the report proves the code
// ran inside the microVM. Skips when shuru, attest-base or dist/ is absent.

const cliEntry = join(repoRoot, "dist", "cli.js");
const fixtureDir = fileURLToPath(new URL("../../fixtures/shuru-app/", import.meta.url));

// Availability is probed under the tier-1 substrate lock. The CLI entry point
// additionally needs a build.
const substrate = useTier1Substrate("exec.tier1", { dist: true });
const reason =
  substrate.staticReason ?? (existsSync(cliEntry) ? null : "dist/ is not built (run `pnpm build`)");

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

// `spawnSync`, not `execFileSync`: the throwing variant surfaces output only
// through the exception, so a failed status would name neither stream.
function runCli(cwd: string, args: string[]): CliResult {
  const result = spawnSync("node", [cliEntry, ...args], {
    cwd,
    encoding: "utf8",
    // A warm attest-base session boots in ~1s; the ceiling only bounds a wedged VM.
    timeout: 300_000,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function runCliOk(cwd: string, args: string[]): CliResult {
  const result = runCli(cwd, args);
  if (result.status !== 0) {
    throw new Error(
      `attest ${args.join(" ")} exited ${result.status}\n--- stderr ---\n${result.stderr}\n--- stdout ---\n${result.stdout}`,
    );
  }
  return result;
}

const postDataSchema = z
  .object({
    posted: z.literal(true),
    echoed: z.literal("echo:posted:general"),
    baseRelease: z.string().min(1),
  })
  .strict();

// `kernel` comes from the built-in `cli` executor (ADR-004 D10) running
// `uname -s`. It proves binding, not location: a Linux CI host answers "Linux"
// too. Location is proved by `baseRelease` on the `post` result.
const checkDataSchema = z
  .object({ welcomed: z.literal(true), kernel: z.literal("Linux") })
  .strict();

describe.runIf(reason !== null)(
  "attest exec on a Shuru backend (tier 1) is not runnable here",
  () => {
    it(`skipped: ${reason}`, () => {
      expect(reason).toBeTruthy();
    });
  },
);

describe.skipIf(reason !== null)("attest exec on a Shuru backend (tier 1)", () => {
  let stageRoot: string;
  let project: string;

  beforeAll(() => {
    stageRoot = mkdtempSync(join(tmpdir(), "attest-shuru-exec-"));
    project = join(stageRoot, "proj");
    cpSync(fixtureDir, project, { recursive: true });
    // Resolve `@sageox/attest` (and its `/backends/shuru` entry point) the way an
    // installed consumer would, while running the current build.
    mkdirSync(join(project, "node_modules", "@sageox"), { recursive: true });
    symlinkSync(repoRoot, join(project, "node_modules", "@sageox", "attest"), "dir");
  });

  afterAll(() => {
    rmSync(stageRoot, { recursive: true, force: true });
  });

  it("runsAScenarioInsideAMicroVmWithNoHandStagedBundle: compile → exec → passed report, from project config alone", () => {
    runCliOk(project, ["compile"]);

    const result = runCli(project, ["exec", "--base-url", "http://sut.invalid:3000"]);
    expect(stderrBesidesProgress(result.stderr)).toEqual([]);
    expect(result.status).toBe(0);

    const reportPath = /^report (.+)$/m.exec(result.stdout)?.[1];
    expect(reportPath).toBeTruthy();
    const report = parseRunReport(JSON.parse(readFileSync(reportPath as string, "utf8")));
    expect(report.finalizeStatus).toBe("passed");

    const scenario0 = report.scenarios[0];
    const steps = scenario0 ? flattenScenarioOperations(scenario0.report) : [];
    expect(steps.map((s) => s.call.verb)).toEqual(["post", "check"]);
    const data = postDataSchema.parse(steps[0]?.envelope?.data);
    // Stamped into the attest-base image and absent on the host. Architecture-neutral
    // on purpose: the suite never gates on the host CPU, so pinning `linux-arm64`
    // would fail an x86_64 machine that has every gated prerequisite.
    const provenance = parseBaseRelease(data.baseRelease);
    expect(provenance?.ATTEST_BASE_REVISION).toBe(ATTEST_BASE_REVISION);
    expect(provenance?.ATTEST_BASE_NODE_ARCH).toMatch(/^linux-/);

    expect(checkDataSchema.parse(steps[1]?.envelope?.data).kernel).toBe("Linux");

    expect(report.network).toEqual({ allowHosts: [], enforced: true, unrestricted: false });
  }, 600_000);
});

// Kept in this suite to share its VM lock.
describe.skipIf(reason !== null)("declared session fixtures through normal CLI execution", () => {
  it("reads two synthetic files, checks hashes and finalizes fixture provenance", () => {
    const root = mkdtempSync(join(tmpdir(), "attest-declared-fixtures-"));
    try {
      const project = join(root, "project");
      cpSync(fixtureDir, project, { recursive: true });
      mkdirSync(join(project, "node_modules", "@sageox"), { recursive: true });
      symlinkSync(repoRoot, join(project, "node_modules", "@sageox", "attest"), "dir");
      const inputs = [
        Buffer.from([0, 255, 128, 195, 40, 13, 10]),
        Buffer.from("synthetic text\r\n"),
      ];
      mkdirSync(join(project, "data"));
      inputs.forEach((bytes, i) => writeFileSync(join(project, "data", `${i}.bin`), bytes));
      const hashes = inputs.map((bytes) => createHash("sha256").update(bytes).digest("hex"));
      const locations = ["/fixtures/media/0.bin", "/fixtures/media/1.bin"];
      const appPath = join(project, "attest.server.ts");
      writeFileSync(
        appPath,
        readFileSync(appPath, "utf8").replace(
          "session: { allowHosts: [] }",
          `session: { allowHosts: [], fixtures: [
        { source: new URL('./data/0.bin', import.meta.url), location: '${locations[0]}' },
        { source: new URL('./data/1.bin', import.meta.url), location: '${locations[1]}' }
      ] }`,
        ),
      );
      const driverPath = join(project, "acceptance/drivers/board/greetings.ts");
      const driver = readFileSync(driverPath, "utf8");
      const script = `const fs = require('node:fs'); const crypto = require('node:crypto');
        const paths = ${JSON.stringify(locations)};
        for (const path of paths) console.log(crypto.createHash('sha256').update(fs.readFileSync(path)).digest('hex'));
        try { fs.writeFileSync(paths[0], 'changed'); console.log('writable'); }
        catch (err) { console.log(err.code === 'EROFS' || err.code === 'EACCES' ? 'read-only' : err.code); }`;
      writeFileSync(
        driverPath,
        `${driver.slice(0, driver.indexOf("  async check("))}
        async check(ctx: VerbContext) {
          const outcome = await ctx.dispatch({ executor: 'cli', kind: 'run', payload: {
            command: 'node', args: ['-e', ${JSON.stringify(script)}], cwd: null, stdin: null,
            timeoutMs: null, tag: 'fixture-hashes' } });
          const raw = outcome.raw as { stdout: string; exitCode: number };
          const lines = raw.stdout.trim().split('\\n');
          return { welcomed: raw.exitCode === 0 && lines[0] === '${hashes[0]}' && lines[1] === '${hashes[1]}' && lines[2] === 'read-only',
            hashes: lines.slice(0, 2), access: lines[2] };
        }
      };`,
      );
      // --app from a DIFFERENT CWD proves sources bind to the declaring config.
      runCliOk(root, ["compile", "--app", appPath]);
      const result = runCli(root, ["exec", "--app", appPath, "--no-serve", "--report"]);
      const reportPath = /^report (.+)$/m.exec(result.stdout)?.[1];
      if (!reportPath) {
        if (process.env.ATTEST_FIXTURE_KEEP_RUN) {
          mkdirSync(process.env.ATTEST_FIXTURE_KEEP_RUN, { recursive: true });
          cpSync(join(project, ".attest"), join(process.env.ATTEST_FIXTURE_KEEP_RUN, "partial"), {
            recursive: true,
          });
        }
        throw new Error(
          `missing finalized report (exit ${result.status}): ${result.stderr}\n${result.stdout}`,
        );
      }
      const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
      if (process.env.ATTEST_FIXTURE_KEEP_RUN) {
        cpSync(dirname(reportPath), process.env.ATTEST_FIXTURE_KEEP_RUN, { recursive: true });
      }
      expect(result.status, JSON.stringify(report.scenarios)).toBe(0);
      expect(report.finalizeStatus).toBe("passed");
      expect(report.engine.fixtures).toEqual(
        inputs.map((bytes, i) => ({
          location: locations[i],
          size: bytes.length,
          sha256: hashes[i],
        })),
      );
      const scenario = report.scenarios[0];
      if (!scenario) throw new Error("missing scenario");
      const data = z
        .strictObject({
          welcomed: z.literal(true),
          hashes: z.array(z.string()),
          access: z.literal("read-only"),
        })
        .parse(flattenScenarioOperations(scenario.report)[1]?.envelope?.data);
      expect(data.hashes).toEqual(hashes);
      expect(readFileSync(join(project, "data/0.bin"))).toEqual(inputs[0]);
      // Optional retained evidence for a manual acceptance run; normal tests stay disposable.
      if (process.env.ATTEST_FIXTURE_KEEP_RUN) {
        cpSync(dirname(reportPath), process.env.ATTEST_FIXTURE_KEEP_RUN, { recursive: true });
      }
      writeFileSync(join(project, "data/0.bin"), "mutated after compile");
      const stale = runCli(root, ["exec", "--app", appPath, "--no-serve"]);
      expect(stale.status).not.toBe(0);
      expect(stale.stderr).toMatch(/stale|app-config/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 300_000); // Bounds CLI compile, VM boot, execution, collection and teardown.
});

// Guest writes land in the overlay Shuru layers inside each guest. The boundary
// is the host's read-only share, which shared-runtime.tier1.test.ts attacks
// directly. If a write reached the host tree, the second session would start on
// a changed runtime.
describe.skipIf(reason !== null)("no session can change the runtime another session mounts", () => {
  it("starts every session of a run on the runtime as staged, after earlier sessions wrote to it", () => {
    const root = mkdtempSync(join(tmpdir(), "attest-shared-runtime-"));
    try {
      const project = join(root, "project");
      cpSync(fixtureDir, project, { recursive: true });
      mkdirSync(join(project, "node_modules", "@sageox"), { recursive: true });
      symlinkSync(repoRoot, join(project, "node_modules", "@sageox", "attest"), "dir");
      const featurePath = join(project, "acceptance/features/greeting.feature");
      const feature = readFileSync(featurePath, "utf8");
      writeFileSync(
        featurePath,
        `${feature}\n  Scenario: Casey posts a second greeting\n    When Casey posts a greeting\n    Then Casey should see a welcome note\n`,
      );
      const script = `const fs = require('node:fs');
        const dir = '/attest/runtime';
        const read = () => { try { return fs.readFileSync(dir + '/package.json', 'utf8'); } catch (err) { return err.code; } };
        const before = { pkg: read(), probe: fs.existsSync(dir + '/probe.txt'), dirProbe: fs.existsSync(dir + '/probe-dir') };
        const attempts = {
          create: () => fs.writeFileSync(dir + '/probe.txt', 'x'),
          append: () => fs.appendFileSync(dir + '/package.json', ' '),
          mkdir: () => fs.mkdirSync(dir + '/probe-dir'),
          remove: () => fs.rmSync(dir + '/package.json'),
        };
        const writes = {};
        for (const [name, attempt] of Object.entries(attempts)) {
          try { attempt(); writes[name] = 'accepted-in-guest'; } catch (err) { writes[name] = err.code; }
        }
        console.log(JSON.stringify({ before, writes }));`;
      const driverPath = join(project, "acceptance/drivers/board/greetings.ts");
      const driver = readFileSync(driverPath, "utf8");
      writeFileSync(
        driverPath,
        `${driver.slice(0, driver.indexOf("  async check("))}
        async check(ctx: VerbContext) {
          const outcome = await ctx.dispatch({ executor: 'cli', kind: 'run', payload: {
            command: 'node', args: ['-e', ${JSON.stringify(script)}], cwd: null, stdin: null,
            timeoutMs: null, tag: 'runtime-write-probe' } });
          const raw = outcome.raw as { stdout: string; stderr: string; exitCode: number };
          let seen: Record<string, unknown>;
          try { seen = JSON.parse(raw.stdout.trim()); }
          catch { throw new Error('probe printed no JSON (exit ' + raw.exitCode + '): ' + raw.stderr.slice(0, 400)); }
          return { welcomed: raw.exitCode === 0, ...seen };
        }
      };`,
      );
      runCliOk(project, ["compile"]);
      // One session at a time, so the second boots only after the first wrote.
      const result = runCli(project, ["exec", "--no-serve", "--report", "--sessions", "1"]);
      const reportPath = /^report (.+)$/m.exec(result.stdout)?.[1];
      if (!reportPath)
        throw new Error(
          `missing report (exit ${result.status}): ${result.stderr}\n${result.stdout}`,
        );
      const report = parseRunReport(JSON.parse(readFileSync(reportPath, "utf8")));
      expect(report.scenarios).toHaveLength(2);
      expect(result.status, `${result.stderr}\n${JSON.stringify(report.scenarios)}`).toBe(0);
      const seenSchema = z.strictObject({
        welcomed: z.literal(true),
        before: z.strictObject({ pkg: z.string(), probe: z.boolean(), dirProbe: z.boolean() }),
        writes: z.record(z.string(), z.string()),
      });
      const runs = report.scenarios
        .map((scenario) => ({
          startedAt: Date.parse(scenario.report.startedAt),
          endedAt: Date.parse(scenario.report.startedAt) + scenario.report.durationMs,
          seen: seenSchema.parse(flattenScenarioOperations(scenario.report)[1]?.envelope?.data),
        }))
        .sort((a, b) => a.startedAt - b.startedAt);
      const [first, second] = runs;
      if (!first || !second) throw new Error("expected two sessions");
      expect(second.startedAt).toBeGreaterThanOrEqual(first.endedAt);
      expect(Object.keys(first.seen.writes).sort()).toEqual([
        "append",
        "create",
        "mkdir",
        "remove",
      ]);
      for (const { seen } of runs) {
        expect(seen.before).toEqual({
          pkg: `${JSON.stringify({ type: "module" })}\n`,
          probe: false,
          dirProbe: false,
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 300_000); // Bounds CLI compile, two sequential VM boots, execution, collection and teardown.
});
