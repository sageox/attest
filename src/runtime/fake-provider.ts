// A test double: an in-process SessionProvider that boots a daemon from the
// spec's resolved file list through the production loader path. It isolates
// nothing and enforces no network boundary, so it is not re-exported from
// `src/runtime/index.ts` and is excluded from the published build (ADR-004
// decision 11: there is no default backend).

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// The guest's own resolution (host device first, then the persona's pin, then
// the session-wide one), reused so the fake agrees with Shuru by construction.
import { resolveSessionDevice } from "../backends/shuru/guest/stagehand-launch.js";
import type { ProjectBundleManifest } from "../contracts/project-bundle-manifest.js";
import type { BundleModules } from "./bundle-modules.js";
import { loadBundle, readBundleManifest } from "./bundle.js";
import { type RuntimeClock, type RuntimeScheduler, createDaemonSession } from "./daemon.js";
import type { ProvisionedSession, SessionProvider, SessionSpec } from "./orchestrator/provider.js";
import { redactAdapterError, withRedactedInvokeErrors } from "./orchestrator/provider.js";
import {
  type SessionFile,
  hostPathFor,
  materializeSessionFiles,
  sessionBundleDirOf,
  sessionFilesDigest,
} from "./session-files.js";

export interface FakeSessionProviderOptions {
  /**
   * Root that sessions write evidence under, as
   * `<artifactsRoot>/<runId ?? "adhoc">/<sessionId>`. Defaults to an OS temp dir.
   */
  artifactsRoot?: string;
  /** Resolves an approved secret name. Defaults to the host environment. */
  resolveSecret?: (name: string) => string | undefined;
  perInvocationTimeoutMs?: number;
  diagnosticsEnabled?: boolean;
  clock?: RuntimeClock;
  scheduler?: RuntimeScheduler;
}

// Scoped per run and per session so one session's captured output (a PII
// vector) is never mixed into another's.
function sessionArtifactsDir(root: string | undefined, spec: SessionSpec): string {
  return join(
    root ?? join(tmpdir(), "attest-fake-provider"),
    spec.runId ?? "adhoc",
    spec.sessionId,
  );
}

interface LoadedBundle {
  manifest: ProjectBundleManifest;
  modules: BundleModules;
}

export function createFakeSessionProvider(
  options: FakeSessionProviderOptions = {},
): SessionProvider {
  // Keyed by the content of the resolved list: two runs through one provider
  // may carry different bundles, and the second must not get the first's modules.
  const loadedByDigest = new Map<string, Promise<LoadedBundle>>();
  const resolveSecret = options.resolveSecret ?? ((name: string) => process.env[name]);

  function loadOnce(files: readonly SessionFile[]): Promise<LoadedBundle> {
    const digest = sessionFilesDigest(files);
    const existing = loadedByDigest.get(digest);
    if (existing) return existing;
    const loading = (async () => {
      // The materialized tree is never removed: ESM keeps resolving lazily out of
      // it for as long as the process lives, so removing it at teardown would break
      // sessions still running against the same digest.
      const root = mkdtempSync(join(tmpdir(), "attest-fake-session-"));
      materializeSessionFiles(files, root);
      const bundleDir = hostPathFor(root, sessionBundleDirOf(files));
      const manifest = readBundleManifest(bundleDir);
      const modules = await loadBundle(bundleDir, manifest);
      return { manifest, modules };
    })();
    // Drop a failed load so the memoized rejection does not poison later
    // provisions.
    loading.catch(() => {
      loadedByDigest.delete(digest);
    });
    loadedByDigest.set(digest, loading);
    return loading;
  }

  return {
    name: "attest-fake (in-process)",
    // This substrate is the host process, so there is no boundary to enforce an
    // allowlist on, and no launchBrowser is ever passed. Declaring both false
    // makes the core refuse such requests instead of silently ignoring them.
    capabilities: { enforcesNetworkAllowlist: false, supportsRealBrowser: false },
    async provision(spec: SessionSpec): Promise<ProvisionedSession> {
      try {
        return await provisionSession(spec);
      } catch (thrown) {
        // Only the adapter can scrub what it resolved (ADR-004 decision 5); the
        // core never sees the values.
        throw redactAdapterError(thrown, resolvedSecretsOf(spec));
      }
    },
  };

  function resolvedSecretsOf(spec: SessionSpec): string[] {
    return (spec.secretNames ?? [])
      .map((name) => resolveSecret(name))
      .filter((value): value is string => value !== undefined);
  }

  async function provisionSession(spec: SessionSpec): Promise<ProvisionedSession> {
    const { manifest, modules } = await loadOnce(spec.files);
    const device = resolveSessionDevice(spec, manifest);
    const client = await createDaemonSession({
      sessionId: spec.sessionId,
      manifest,
      modules,
      artifactsDir: sessionArtifactsDir(options.artifactsRoot, spec),
      baseUrl: spec.baseUrl,
      ...(device !== undefined ? { device } : {}),
      ...(spec.scenarioName !== undefined ? { scenarioName: spec.scenarioName } : {}),
      ...(spec.env !== undefined ? { env: spec.env } : {}),
      ...(spec.secretNames !== undefined ? { secretNames: spec.secretNames } : {}),
      resolveSecret,
      ...(options.perInvocationTimeoutMs !== undefined
        ? { perInvocationTimeoutMs: options.perInvocationTimeoutMs }
        : {}),
      ...(options.diagnosticsEnabled !== undefined
        ? { diagnosticsEnabled: options.diagnosticsEnabled }
        : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
      // No launchBrowser: the daemon uses the ADR-002 dry-run browser stub.
    });
    return {
      client: withRedactedInvokeErrors(client, resolvedSecretsOf(spec)),
      teardown: async () => {
        try {
          await client.dispose();
        } catch (thrown) {
          // Teardown diagnostics can quote session material, and the orchestrator
          // writes a teardown failure reason straight into the session record.
          throw redactAdapterError(thrown, resolvedSecretsOf(spec));
        }
      },
    };
  }
}
