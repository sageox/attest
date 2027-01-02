import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { packTarball } from "./helpers/npm-pack.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

// An exact allowlist, not a pattern on `dist/**`: a pattern would pass any
// credential authored as compilable TS source. A new emitted file turns the
// test red until someone adds it here on purpose; never loosen this to a glob.
const EXPECTED_PATHS = [
  "dist/executors/web-interaction.js",
  "dist/executors/web-interaction.d.ts",
  "dist/backends/shuru/guest/browser-interaction.js",
  "dist/backends/shuru/guest/browser-interaction.d.ts",
  "dist/executors/web-dom.js",
  "dist/executors/web-dom.d.ts",
  "dist/backends/shuru/guest/browser-file-selection.js",
  "dist/backends/shuru/guest/browser-file-selection.d.ts",
  "dist/backends/shuru/guest/fixture-access.js",
  "dist/backends/shuru/guest/fixture-access.d.ts",
  "dist/archive/index.js",
  "dist/archive/index.d.ts",
  "dist/archive/old-runs.js",
  "dist/archive/old-runs.d.ts",
  "dist/archive/png-pixels.js",
  "dist/archive/png-pixels.d.ts",
  "dist/archive/run-pack.js",
  "dist/archive/run-pack.d.ts",
  "dist/backends/shuru/guest/guest-reset.js",
  "dist/backends/shuru/guest/guest-reset.d.ts",
  "dist/backends/shuru/guest/session-supervisor.js",
  "dist/backends/shuru/guest/session-supervisor.d.ts",
  "dist/app/fixtures.js",
  "dist/app/fixtures.d.ts",
  "dist/runtime/project-fixtures.js",
  "dist/runtime/project-fixtures.d.ts",
  "dist/contracts/cli-process.js",
  "dist/contracts/cli-process.d.ts",
  "dist/runtime/process-types.js",
  "dist/runtime/process-types.d.ts",
  "dist/runtime/process-output.js",
  "dist/runtime/cleanup-limits.js",
  "dist/runtime/cleanup-limits.d.ts",
  "dist/runtime/process-output.d.ts",
  "dist/runtime/process-supervisor.js",
  "dist/runtime/process-supervisor.d.ts",
  "dist/runtime/program-status.js",
  "dist/runtime/program-status.d.ts",
  "dist/runtime/program-observation.js",
  "dist/runtime/program-observation.d.ts",
  "dist/executors/cli-actions.js",
  "dist/executors/cli-actions.d.ts",

  "README.md",
  // npm force-includes LICENSE regardless of the `files` allowlist.
  "LICENSE",
  "package.json",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/version.js",
  "dist/version.d.ts",
  "dist/cli.js",
  "dist/cli.d.ts",
  "dist/contracts/index.js",
  "dist/contracts/index.d.ts",
  "dist/contracts/journal-line.js",
  "dist/contracts/journal-line.d.ts",
  "dist/contracts/json.js",
  "dist/contracts/json.d.ts",
  "dist/contracts/session-fixture.js",
  "dist/contracts/session-fixture.d.ts",
  "dist/contracts/version.js",
  "dist/contracts/version.d.ts",
  "dist/contracts/diagnostic.js",
  "dist/contracts/diagnostic.d.ts",
  "dist/contracts/run-spec.js",
  "dist/contracts/run-spec.d.ts",
  "dist/contracts/run-plan.js",
  "dist/contracts/run-plan.d.ts",
  "dist/contracts/runtime-envelope.js",
  "dist/contracts/runtime-envelope.d.ts",
  "dist/contracts/project-bundle-manifest.js",
  "dist/contracts/project-bundle-manifest.d.ts",
  "dist/contracts/selection-manifest.js",
  "dist/contracts/selection-manifest.d.ts",
  "dist/contracts/corpus-snapshot.js",
  "dist/contracts/corpus-snapshot.d.ts",
  "dist/contracts/device-profile.js",
  "dist/contracts/device-profile.d.ts",
  "dist/contracts/report.js",
  "dist/contracts/report.d.ts",
  "dist/publication/index.js",
  "dist/publication/index.d.ts",
  "dist/publication/export.js",
  "dist/publication/export.d.ts",
  "dist/publication/frozen-record.js",
  "dist/publication/frozen-record.d.ts",
  "dist/publication/labels.js",
  "dist/publication/labels.d.ts",
  "dist/publication/admission.js",
  "dist/publication/admission.d.ts",
  "dist/publication/screens/png.js",
  "dist/publication/screens/png.d.ts",
  "dist/publication/screens/dhash.js",
  "dist/publication/screens/dhash.d.ts",
  "dist/publication/screens/group.js",
  "dist/publication/screens/group.d.ts",
  "dist/publication/screens/screens-file.js",
  "dist/publication/screens/screens-file.d.ts",
  "dist/publication/screens/sources.js",
  "dist/publication/screens/sources.d.ts",
  "dist/contracts/events.js",
  "dist/contracts/events.d.ts",
  "dist/contracts/inventory.js",
  "dist/contracts/inventory.d.ts",
  "dist/devices/inventory.js",
  "dist/devices/inventory.d.ts",
  "dist/events/index.js",
  "dist/events/index.d.ts",
  "dist/events/emitter.js",
  "dist/events/emitter.d.ts",
  "dist/events/journal.js",
  "dist/events/journal.d.ts",
  "dist/events/pricing.js",
  "dist/events/pricing.d.ts",
  "dist/events/record-json.js",
  "dist/events/record-json.d.ts",
  "dist/events/reducer.js",
  "dist/events/reducer.d.ts",
  "dist/events/report-file.js",
  "dist/events/report-file.d.ts",
  "dist/events/run-file.js",
  "dist/events/run-file.d.ts",
  "dist/events/corpus-snapshot-file.js",
  "dist/events/corpus-snapshot-file.d.ts",
  "dist/events/run-dir.js",
  "dist/events/run-dir.d.ts",
  "dist/dashboard/index.js",
  "dist/dashboard/index.d.ts",
  "dist/dashboard/channel.js",
  "dist/dashboard/channel.d.ts",
  "dist/dashboard/server.js",
  "dist/dashboard/server.d.ts",
  "dist/dashboard/placeholder.js",
  "dist/dashboard/placeholder.d.ts",
  "dist/dashboard/screencast.js",
  "dist/dashboard/screencast.d.ts",
  "dist/dashboard/assets.js",
  "dist/dashboard/assets.d.ts",
  "dist/dashboard/scenario-view.js",
  "dist/dashboard/scenario-view.d.ts",
  "dist/dashboard/view-model.js",
  "dist/dashboard/view-model.d.ts",
  "dist/dashboard/run-page.js",
  "dist/dashboard/run-page.d.ts",
  "dist/dashboard/report-build.js",
  "dist/dashboard/report-build.d.ts",
  // Prebuilt by prepack's esbuild step, not tsc, so there are no `.d.ts` peers.
  "dist/dashboard/spa/bundle.js",
  "dist/dashboard/spa/index.html",
  "dist/dashboard/spa/style.css",
  "dist/dashboard/spa/scenario.css",
  "dist/executor/index.js",
  "dist/executor/index.d.ts",
  "dist/executor/types.js",
  "dist/executor/types.d.ts",
  "dist/executor/define-executor.js",
  "dist/executor/define-executor.d.ts",
  "dist/executor/resources.js",
  "dist/executor/resources.d.ts",
  "dist/executor/evidence.js",
  "dist/executor/evidence.d.ts",
  "dist/executors/index.js",
  "dist/executors/index.d.ts",
  "dist/executors/web.js",
  "dist/executors/web.d.ts",
  "dist/executors/web-extract-schema.js",
  "dist/executors/web-extract-schema.d.ts",
  "dist/executors/web-act-plans.js",
  "dist/executors/web-act-plans.d.ts",
  "dist/executors/web-fast-act.js",
  "dist/executors/web-fast-act.d.ts",
  "dist/executors/web-fast-extract.js",
  "dist/executors/web-fast-extract.d.ts",
  "dist/executors/web-page-facts.js",
  "dist/executors/web-page-facts.d.ts",
  "dist/executors/id-segments.js",
  "dist/executors/id-segments.d.ts",
  "dist/executors/web-controls.js",
  "dist/executors/web-controls.d.ts",
  "dist/executors/web-views.js",
  "dist/executors/web-views.d.ts",
  "dist/devices/index.js",
  "dist/devices/index.d.ts",
  "dist/devices/compare.js",
  "dist/devices/compare.d.ts",
  "dist/devices/instance-ids.js",
  "dist/devices/instance-ids.d.ts",
  "dist/devices/uncovered.js",
  "dist/devices/uncovered.d.ts",
  "dist/devices/baseline.js",
  "dist/devices/baseline.d.ts",
  "dist/executors/web-capture.js",
  "dist/executors/web-capture.d.ts",
  "dist/executors/web-preflight.js",
  "dist/executors/web-preflight.d.ts",
  "dist/executors/cli.js",
  "dist/executors/cli.d.ts",
  "dist/executors/rest.js",
  "dist/executors/rest.d.ts",
  "dist/executors/rest-file.js",
  "dist/executors/rest-file.d.ts",
  "dist/executors/judge.js",
  "dist/executors/judge.d.ts",
  "dist/executors/screen.js",
  "dist/executors/screen.d.ts",
  "dist/executors/hyprland/index.js",
  "dist/executors/hyprland/index.d.ts",
  "dist/executors/hyprland/factory.js",
  "dist/executors/hyprland/factory.d.ts",
  "dist/executors/hyprland/types.js",
  "dist/executors/hyprland/types.d.ts",
  "dist/executors/tui/index.js",
  "dist/executors/tui/index.d.ts",
  "dist/executors/tui/executor.js",
  "dist/executors/tui/executor.d.ts",
  "dist/executors/tui/keys.js",
  "dist/executors/tui/keys.d.ts",
  "dist/executors/tui/schema.js",
  "dist/executors/tui/schema.d.ts",
  "dist/executors/tui/screen-evidence.js",
  "dist/executors/tui/screen-evidence.d.ts",
  "dist/executors/tui/screen-model.js",
  "dist/executors/tui/screen-model.d.ts",
  "dist/executors/tui/session.js",
  "dist/executors/tui/session.d.ts",
  "dist/executors/tui/pty/backend.js",
  "dist/executors/tui/pty/backend.d.ts",
  "dist/executors/tui/pty/load.js",
  "dist/executors/tui/pty/load.d.ts",
  "dist/executors/tui/pty/node-pty.js",
  "dist/executors/tui/pty/node-pty.d.ts",
  "dist/executors/tui/pty/script.js",
  "dist/executors/tui/pty/script.d.ts",
  "dist/app/index.js",
  "dist/app/index.d.ts",
  "dist/app/app.js",
  "dist/app/app.d.ts",
  "dist/app/config.js",
  "dist/app/config.d.ts",
  "dist/app/surface.js",
  "dist/app/surface.d.ts",
  "dist/app/drivers.js",
  "dist/app/drivers.d.ts",
  "dist/app/dispatch.js",
  "dist/app/dispatch.d.ts",
  "dist/app/errors.js",
  "dist/app/errors.d.ts",
  "dist/compiler/index.js",
  "dist/compiler/index.d.ts",
  "dist/compiler/parse.js",
  "dist/compiler/parse.d.ts",
  "dist/compiler/match.js",
  "dist/compiler/match.d.ts",
  "dist/compiler/bind-persona.js",
  "dist/compiler/bind-persona.d.ts",
  "dist/compiler/classify.js",
  "dist/compiler/classify.d.ts",
  "dist/compiler/extract-runspec.js",
  "dist/compiler/extract-runspec.d.ts",
  "dist/compiler/fingerprint.js",
  "dist/compiler/fingerprint.d.ts",
  "dist/compiler/schema.js",
  "dist/compiler/schema.d.ts",
  "dist/compiler/serialize.js",
  "dist/compiler/serialize.d.ts",
  "dist/compiler/compile.js",
  "dist/compiler/compile.d.ts",
  "dist/compiler/compile-corpus.js",
  "dist/compiler/compile-corpus.d.ts",
  "dist/compiler/manifest.js",
  "dist/compiler/manifest.d.ts",
  "dist/compiler/resolve-address.js",
  "dist/compiler/resolve-address.d.ts",
  "dist/compiler/devices.js",
  "dist/compiler/devices.d.ts",
  "dist/compiler/discover.js",
  "dist/compiler/discover.d.ts",
  "dist/compiler/verify.js",
  "dist/compiler/verify.d.ts",
  "dist/compiler/expand.js",
  "dist/compiler/expand.d.ts",
  "dist/compiler/corpus-snapshot.js",
  "dist/compiler/corpus-snapshot.d.ts",
  "dist/runtime/index.js",
  "dist/runtime/index.d.ts",
  "dist/runtime/bundle.js",
  "dist/runtime/mac-acl.js",
  "dist/runtime/mac-acl.d.ts",
  "dist/runtime/ts-transpile.js",
  "dist/runtime/ts-transpile.d.ts",
  "dist/runtime/bundle.d.ts",
  "dist/runtime/bundle-modules.js",
  "dist/runtime/bundle-modules.d.ts",
  "dist/runtime/framework-package.js",
  "dist/runtime/framework-package.d.ts",
  "dist/runtime/daemon.js",
  "dist/runtime/daemon.d.ts",
  "dist/runtime/resources.js",
  "dist/runtime/resources.d.ts",
  "dist/runtime/subproc.js",
  "dist/runtime/subproc.d.ts",
  "dist/runtime/redaction.js",
  "dist/runtime/redaction.d.ts",
  "dist/runtime/browser-cookies.js",
  "dist/runtime/browser-cookies.d.ts",
  "dist/runtime/session-secrets.js",
  "dist/runtime/session-secrets.d.ts",
  "dist/runtime/network-posture.js",
  "dist/runtime/network-posture.d.ts",
  "dist/runtime/runtime-executors.js",
  "dist/runtime/runtime-executors.d.ts",
  "dist/runtime/executor-package-binding.js",
  "dist/runtime/executor-package-binding.d.ts",
  "dist/runtime/executor-evidence.js",
  "dist/runtime/executor-evidence.d.ts",
  "dist/runtime/executor-packages.js",
  "dist/runtime/executor-packages.d.ts",
  "dist/runtime/package-closure.js",
  "dist/runtime/package-closure.d.ts",
  "dist/runtime/session-files.js",
  "dist/runtime/session-files.d.ts",
  "dist/runtime/orchestrator/index.js",
  "dist/runtime/orchestrator/index.d.ts",
  "dist/runtime/orchestrator/orchestrator.js",
  "dist/runtime/orchestrator/orchestrator.d.ts",
  "dist/runtime/orchestrator/provider.js",
  "dist/runtime/orchestrator/provider.d.ts",
  "dist/runtime/orchestrator/session-pool.js",
  "dist/runtime/orchestrator/session-pool.d.ts",
  "dist/runtime/runner/index.js",
  "dist/runtime/runner/index.d.ts",
  "dist/runtime/runner/runner.js",
  "dist/runtime/runner/runner.d.ts",
  "dist/runtime/runner/assertion-eval.js",
  "dist/runtime/runner/assertion-eval.d.ts",
  "dist/runtime/runner/evidence-compact.js",
  "dist/runtime/runner/evidence-compact.d.ts",
  "dist/runtime/runner/evidence-dedupe.js",
  "dist/runtime/runner/evidence-dedupe.d.ts",
  "dist/runtime/runner/evidence-sink.js",
  "dist/runtime/runner/evidence-sink.d.ts",
  "dist/cli/commands.js",
  "dist/cli/commands.d.ts",
  "dist/cli/terminal-text.js",
  "dist/cli/terminal-text.d.ts",
  "dist/cli/load-app.js",
  "dist/cli/load-app.d.ts",
  "dist/cli/ts-loader.js",
  "dist/cli/ts-loader.d.ts",
  "dist/cli/sessions.js",
  "dist/cli/sessions.d.ts",
  "dist/cli/bundle-project.js",
  "dist/cli/bundle-project.d.ts",
  "dist/cli/session-browser.js",
  "dist/cli/session-browser.d.ts",
  "dist/cli/init.js",
  "dist/cli/init.d.ts",
  "dist/cli/backend-wording.js",
  "dist/cli/backend-wording.d.ts",
  "dist/cli/exec-summary.js",
  "dist/cli/exec-summary.d.ts",
  "dist/cli/rerun.js",
  "dist/cli/rerun.d.ts",
  "dist/cli/selection.js",
  "dist/cli/selection.d.ts",
  "dist/cli/signal-scope.js",
  "dist/cli/signal-scope.d.ts",
  "dist/cli/system-under-test.js",
  "dist/cli/system-under-test.d.ts",
  "dist/backends/host/index.js",
  "dist/backends/host/index.d.ts",
  "dist/backends/host/provider.js",
  "dist/backends/host/provider.d.ts",
  "dist/backends/host/staging.js",
  "dist/backends/host/staging.d.ts",
  "dist/backends/shuru/index.js",
  "dist/backends/shuru/index.d.ts",
  "dist/backends/shuru/preflight.js",
  "dist/backends/shuru/preflight.d.ts",
  "dist/backends/shuru/config.js",
  "dist/backends/shuru/config.d.ts",
  "dist/backends/shuru/vm-reuse.js",
  "dist/backends/shuru/vm-reuse.d.ts",
  "dist/backends/shuru/protocol.js",
  "dist/backends/shuru/protocol.d.ts",
  "dist/backends/shuru/invocation.js",
  "dist/backends/shuru/invocation.d.ts",
  "dist/backends/shuru/staging.js",
  "dist/backends/shuru/staging.d.ts",
  "dist/backends/shuru/wire.js",
  "dist/backends/shuru/wire.d.ts",
  "dist/backends/shuru/transport.js",
  "dist/backends/shuru/transport.d.ts",
  "dist/backends/shuru/base-image.js",
  "dist/backends/shuru/base-image.d.ts",
  "dist/backends/shuru/prune.js",
  "dist/backends/shuru/prune.d.ts",
  "dist/backends/shuru/provider.js",
  "dist/backends/shuru/provider.d.ts",
  "dist/backends/shuru/guest/daemon-entry.js",
  "dist/backends/shuru/guest/daemon-entry.d.ts",
  "dist/backends/shuru/guest/network-capture.js",
  "dist/backends/shuru/guest/network-capture.d.ts",
  "dist/backends/shuru/guest/request-gate.js",
  "dist/backends/shuru/guest/request-gate.d.ts",
  "dist/backends/shuru/guest/response-watch.js",
  "dist/backends/shuru/guest/response-watch.d.ts",
  "dist/backends/shuru/guest/browser-dialogs.js",
  "dist/backends/shuru/guest/browser-dialogs.d.ts",
  "dist/backends/shuru/guest/browser-key-press.js",
  "dist/backends/shuru/guest/browser-key-press.d.ts",
  "dist/backends/shuru/guest/document-watch.js",
  "dist/backends/shuru/guest/document-watch.d.ts",
  "dist/backends/shuru/guest/browser-log.js",
  "dist/backends/shuru/guest/browser-log.d.ts",
  "dist/backends/shuru/guest/stagehand-launch.js",
  "dist/backends/shuru/guest/stagehand-launch.d.ts",
  "dist/backends/shuru/guest/screencast.js",
  "dist/backends/shuru/guest/screencast.d.ts",
  "dist/backends/shuru/guest/screencast-route.js",
  "dist/backends/shuru/guest/screencast-route.d.ts",
  "skills/attest/SKILL.md",
  "skills/attest/references/compile.md",
  "skills/attest/references/drivers.md",
  "skills/attest/references/exec.md",
  "skills/attest/references/executors.md",
  "skills/attest/references/onboarding.md",
  "skills/attest/references/review.md",
  "skills/attest/references/scenarios.md",
  "scripts/attest-base/build.sh",
  "scripts/attest-base/provision.sh",
  "scripts/attest-base/node-version.env",
];

let paths: string[];
let modes: Record<string, number>;
let tmp: string;
let distCliMtimeBeforePack: number | undefined;
let distCliMtimeAfterPack: number | undefined;

function distCliMtimeOrUndefined(): number | undefined {
  try {
    return statSync(join(repoRoot, "dist", "cli.js")).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "attest-pack-"));
  // Capture dist/cli.js mtime (or absence on a clean checkout) around the
  // single packTarball run so the non-rewrite guard proves the same invariant
  // without a second full build or failing beforeAll when dist/ is absent.
  distCliMtimeBeforePack = distCliMtimeOrUndefined();
  // packTarball builds into a staging copy, so the manifest reflects current
  // src even when a stale dist/ is on disk. Bypass the run-scoped cache so the
  // non-rewrite guard above always observes a real build even if fixture-e2e
  // packed first.
  ({ paths, modes } = packTarball(repoRoot, tmp, { bypassCache: true }));
  distCliMtimeAfterPack = distCliMtimeOrUndefined();
  // 130s is a wedge detector, not a performance budget: the staged build plus
  // `npm pack` has been measured near 90s on a cold, loaded CI runner.
}, 130_000);

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("pack guard: tarball contents", () => {
  it("ships exactly the runtime allowlist — nothing more, nothing less", () => {
    expect([...paths].sort()).toEqual([...EXPECTED_PATHS].sort());
  });

  it("packingNeverRewritesTheSharedDistOtherSuitesAreExecuting", () => {
    // Other suites spawn `node dist/cli.js` in parallel; a build that rewrote
    // dist/ in place would have them import half-written modules.
    expect(distCliMtimeAfterPack).toBe(distCliMtimeBeforePack);
  });

  it("shipsNoSourceMaps: the published dashboard bundle carries no map", () => {
    expect(paths.filter((p) => p.endsWith(".map"))).toEqual([]);
  });

  it("ships built ESM, declarations, and the CLI entry point", () => {
    expect(paths).toContain("dist/index.js");
    expect(paths).toContain("dist/index.d.ts");
    expect(paths).toContain("dist/cli.js");
  });

  it("everyExportedEntryPointResolvesToAShippedFile", () => {
    // Only the export map is read; the rest of package.json is not this test's.
    const manifest = z
      .object({
        exports: z.record(
          z.string(),
          z.strictObject({
            types: z.string().startsWith("./"),
            import: z.string().startsWith("./"),
          }),
        ),
      })
      .parse(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")));
    // Pinned, so an entry point cannot appear or vanish without this test changing.
    expect(Object.keys(manifest.exports).sort()).toEqual([
      ".",
      "./backends/host",
      "./backends/shuru",
      "./executors/hyprland",
    ]);
    expect(manifest.exports["./executors/hyprland"]).toEqual({
      types: "./dist/executors/hyprland/index.d.ts",
      import: "./dist/executors/hyprland/index.js",
    });
    for (const target of Object.values(manifest.exports)) {
      expect(paths).toContain(target.types.slice(2));
      expect(paths).toContain(target.import.slice(2));
    }
  });

  it("theHyprlandTestDesktopDoesNotShip", () => {
    expect(paths.filter((p) => /fake-compositor/.test(p))).toEqual([]);
  });

  it("noLocalBackendShips: the tarball carries no adapter that runs sessions in the host process", () => {
    // ADR-004 decision 11: a published fake or in-process backend is a default
    // backend in all but name.
    expect(paths.filter((p) => /fake-provider|in-process-provider/.test(p))).toEqual([]);
  });

  it("shipsTheBaseImageRecipeExecutable: a consumer builds the base straight out of node_modules", () => {
    // `mode & 0o100` rather than an exact mode: npm normalizes group/other bits.
    expect(modes["scripts/attest-base/build.sh"] & 0o100).toBe(0o100);
    expect(modes["scripts/attest-base/provision.sh"] & 0o100).toBe(0o100);
  });

  it("leaks no source, tests, configs, or credential-bearing files", () => {
    for (const p of paths) {
      expect(p).not.toMatch(/^(src|tests|docs|\.beads|\.sageox|\.claude|\.github)\//);
      // The base-image recipe is the one part of scripts/ that ships.
      expect(p).not.toMatch(/^scripts\/(?!attest-base\/)/);
      expect(p).not.toMatch(/\.(test|spec)\./);
      // Named for the masking it does; not a credential file.
      if (p !== "dist/runtime/session-secrets.js" && p !== "dist/runtime/session-secrets.d.ts")
        expect(p).not.toMatch(/npmrc|token|credential|secret/i);
    }
  });
});
