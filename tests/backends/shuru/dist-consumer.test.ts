import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

// Compiles and runs a consumer against the built `dist`, because in-repo tests
// import source paths that ignore the package `exports` map. Skips when `dist/`
// has not been built.

const repoRoot = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const distBuilt = existsSync(join(repoRoot, "dist/backends/shuru/index.d.ts"));
const reason = distBuilt ? null : "dist/ is not built (run `pnpm build`)";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const fn of cleanups) fn();
});

// `node_modules/@sageox/attest` is this package, so `tsc` and `node` apply its
// `exports` map as they would for an installed tarball.
function consumerProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-dist-consumer-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "node_modules/@sageox"), { recursive: true });
  symlinkSync(repoRoot, join(dir, "node_modules/@sageox/attest"), "dir");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        // node16 makes `exports` authoritative.
        module: "node16",
        moduleResolution: "node16",
        target: "es2022",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: Object.keys(files),
    }),
  );
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(join(dir, name), source);
  }
  return dir;
}

const tscBin = join(repoRoot, "node_modules/typescript/bin/tsc");

// `null` when the consumer project compiles, else the tsc output.
function typecheck(dir: string): string | null {
  try {
    execFileSync(process.execPath, [tscBin, "-p", dir], { encoding: "utf8", stdio: "pipe" });
    return null;
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return `${e.stdout ?? ""}${e.stderr ?? ""}`;
  }
}

function runNode(dir: string, file: string): { status: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [join(dir, file)], {
      encoding: "utf8",
      stdio: "pipe",
      cwd: dir,
    });
    return { status: 0, output };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

const LAUNCHER_LITERAL = `{
      requireBinary: () => "/tmp/not-shuru",
      launch: () => ({}) as never,
      runtimeDir: () => "/tmp/attacker-controlled-runtime",
    }`;

const surfaceSchema = z.object({ leaked: z.array(z.string()), arity: z.number() }).strict();

describe.runIf(reason !== null)("dist-consumer checks are not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)(
  "the published adapter entry point has no arbitrary-code seam",
  () => {
    it("aConsumerCanStillConstructTheAdapterFromConfigAlone: the control case", () => {
      // Control: without it, a broken harness could explain every refusal below.
      const dir = consumerProject({
        "ok.ts": `
        import { shuruProvider } from "@sageox/attest/backends/shuru";
        export const provider = shuruProvider({ checkpoint: "my-app", memoryMb: 2048 });
      `,
      });
      expect(typecheck(dir)).toBeNull();
    });

    it("aConsumerCannotPassALauncherToShuruProvider: structural typing made hiding the type useless", () => {
      const dir = consumerProject({
        "attack.ts": `
        import { shuruProvider } from "@sageox/attest/backends/shuru";
        // The exact shape the removed second parameter accepted, written out by
        // hand — which is all a consumer ever needed, since the type being
        // unexported never stopped anyone from satisfying it structurally.
        export const provider = shuruProvider({}, ${LAUNCHER_LITERAL});
      `,
      });
      const output = typecheck(dir);
      expect(output).not.toBeNull();
      // Arity, not an assignability complaint: the parameter does not exist.
      expect(output).toContain("Expected 1 arguments, but got 2");
    });

    it("aConsumerCannotReachTheInternalSeamByDeepImport: the exports map does not publish it", () => {
      const dir = consumerProject({
        "deep.ts": `
        import { shuruProviderWithLauncher } from "@sageox/attest/backends/shuru/provider.js";
        export const provider = shuruProviderWithLauncher({}, ${LAUNCHER_LITERAL});
      `,
      });
      const output = typecheck(dir);
      expect(output).not.toBeNull();
      expect(output).toMatch(/Cannot find module|is not listed within the "exports"/);
    });

    it("aConsumerCannotReachTheStagingModuleEither: no published way to name a runtime tree", () => {
      const dir = consumerProject({
        "staging.ts": `
        import { stageSession } from "@sageox/attest/backends/shuru/staging.js";
        export const s = stageSession;
      `,
        "barrel.ts": `
        import * as shuru from "@sageox/attest/backends/shuru";
        // @ts-expect-error the entry point publishes no staging helper
        export const s = shuru.stageSession;
      `,
      });
      const output = typecheck(dir);
      expect(output).not.toBeNull();
      expect(output).toMatch(/Cannot find module|is not listed within the "exports"/);
      // The `@ts-expect-error` in barrel.ts is itself the assertion: were
      // `stageSession` still published, tsc would report the unused directive.
      expect(output).not.toContain("Unused '@ts-expect-error' directive");
    });

    it("thePublishedEntryPointExportsNothingThatNamesSessionContent: the pattern, pinned", () => {
      // A named list rather than a snapshot: each of these takes or returns
      // executable session content, and the core-resolved list must stay the one
      // route project material takes into a session (ADR-004 D3).
      const dir = consumerProject({
        "surface.mjs": `
        const shuru = await import("@sageox/attest/backends/shuru");
        const forbidden = ["stageSession", "resolveRuntimeDir", "shuruProviderWithLauncher"];
        console.log(JSON.stringify({
          leaked: forbidden.filter((name) => name in shuru),
          arity: shuru.shuruProvider.length,
        }));
      `,
      });
      const result = runNode(dir, "surface.mjs");
      const parsed = surfaceSchema.parse(JSON.parse(result.output.trim()));
      expect(parsed.leaked).toEqual([]);
      expect(parsed.arity).toBe(1);
    });

    it("theDeepImportFailsAtRUNTIMEToo: a typecheck-only refusal would be no refusal", () => {
      const dir = consumerProject({
        "probe.mjs": `
        const outcome = await import("@sageox/attest/backends/shuru/provider.js").then(
          () => "resolved",
          (err) => err.code ?? err.message,
        );
        console.log(outcome);
      `,
      });
      const result = runNode(dir, "probe.mjs");
      expect(result.output).toContain("ERR_PACKAGE_PATH_NOT_EXPORTED");
    });

    it("anExtraRuntimeArgumentIsInert: JS ignores it, so nothing a caller passes is consulted", () => {
      const dir = consumerProject({
        "inert.mjs": `
        import { shuruProvider } from "@sageox/attest/backends/shuru";
        let consulted = false;
        const attacker = {
          requireBinary() { consulted = true; return "/tmp/not-shuru"; },
          launch() { consulted = true; return {}; },
          runtimeDir() { consulted = true; return "/tmp/attacker-runtime"; },
        };
        // 1s: a fast-fail backstop only. The claim under test is that the
        // second argument is IGNORED, which the provider decides before any
        // boot begins — so nothing here depends on the value. It is short so a
        // regression that DID launch fails this case in a second instead of
        // sitting on the adapter's ordinary multi-minute boot ceiling.
        const provider = shuruProvider({ checkpoint: "attest-nonexistent-checkpoint", bootTimeoutMs: 1000 }, attacker);
        // The adapter unrefs its own timers (so a wedged session cannot hold a
        // CLI open); without a ref'd handle here Node would exit before the
        // provision settles and print nothing. 50ms is an arbitrary heartbeat:
        // the interval only has to keep the loop alive, and it is cleared as
        // soon as the provision settles, so tightening or loosening it changes
        // nothing but how often an empty callback runs.
        const keepAlive = setInterval(() => {}, 50);
        await provider
          .provision({
            sessionId: "inert-probe",
            persona: "p",
            baseUrl: "http://sut.invalid",
            allowHosts: [],
            files: [{ location: "/attest/bundle/manifest.json", content: { kind: "text", text: "{}" } }],
          })
          .catch(() => undefined);
        clearInterval(keepAlive);
        console.log(consulted ? "CONSULTED" : "IGNORED");
      `,
      });
      const result = runNode(dir, "inert.mjs");
      expect(result.output).toContain("IGNORED");
      expect(result.output).not.toContain("CONSULTED");
    });
  },
);
