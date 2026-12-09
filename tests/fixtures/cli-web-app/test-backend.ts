/**
 * This fixture's own host-process backend, written against the public package
 * exports only. There is no default backend (ADR-004 decision 11), and the
 * Shuru adapter runs only on Apple Silicon macOS and on ARM64 or x86-64 Linux.
 *
 * Copied, not shared: this file is byte-identical in tests/fixtures/cli-gang-app,
 * cli-web-app and e2e-app. Each fixture is staged by copying it out of the repo,
 * so a relative import outside the project root would not survive the copy.
 * Edit all three together; tests/fixture-backend-parity.test.ts fails otherwise.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BundleModules,
  type ProjectBundleManifest,
  type ProvisionedSession,
  type SessionFile,
  type SessionProvider,
  type SessionSpec,
  createDaemonSession,
  hostPathFor,
  loadBundle,
  materializeSessionFiles,
  readBundleManifest,
  redactAdapterError,
  sessionBundleDirOf,
  sessionFilesDigest,
  withRedactedInvokeErrors,
} from "@sageox/attest";

export interface TestBackendOptions {
  /** Where session evidence is written, as
   *  `<artifactsRoot>/<runId ?? "adhoc">/<sessionId>`. */
  artifactsRoot?: string;
  /** Test seam: fail provisioning for exactly ONE persona, so a run can MIX a
   *  bootstrap fault with a business-assertion failure. */
  failBootPersona?: string;
  /** Test seam: throw from teardown on an otherwise-passing run. */
  failTeardown?: boolean;
}

interface LoadedBundle {
  manifest: ProjectBundleManifest;
  modules: BundleModules;
}

// Captured output is a PII vector, so one session's evidence is never mixed
// into another's.
function sessionArtifactsDir(root: string | undefined, spec: SessionSpec): string {
  return join(
    root ?? join(tmpdir(), "attest-fixture-backend"),
    spec.runId ?? "adhoc",
    spec.sessionId,
  );
}

export function createTestBackend(opts: TestBackendOptions = {}): SessionProvider {
  const loadedByDigest = new Map<string, Promise<LoadedBundle>>();
  const resolveSecret = (name: string): string | undefined => process.env[name];

  /** Keyed by the CONTENT of the resolved list (decision 3): a second run
   *  through the same adapter must never be served the first run's modules. */
  function loadOnce(files: readonly SessionFile[]): Promise<LoadedBundle> {
    const digest = sessionFilesDigest(files);
    const existing = loadedByDigest.get(digest);
    if (existing) return existing;
    const loading = (async () => {
      const root = mkdtempSync(join(tmpdir(), "attest-fixture-session-"));
      materializeSessionFiles(files, root);
      const bundleDir = hostPathFor(root, sessionBundleDirOf(files));
      const manifest = readBundleManifest(bundleDir);
      return { manifest, modules: await loadBundle(bundleDir, manifest) };
    })();
    loading.catch(() => loadedByDigest.delete(digest));
    loadedByDigest.set(digest, loading);
    return loading;
  }

  function resolvedSecrets(spec: SessionSpec): string[] {
    return (spec.secretNames ?? []).map(resolveSecret).filter((v): v is string => v !== undefined);
  }

  async function provisionSession(spec: SessionSpec): Promise<ProvisionedSession> {
    if (opts.failBootPersona !== undefined && opts.failBootPersona === spec.persona) {
      throw new Error(`fixture: simulated provision failure for persona "${spec.persona}"`);
    }
    const { manifest, modules } = await loadOnce(spec.files);
    const client = await createDaemonSession({
      sessionId: spec.sessionId,
      manifest,
      modules,
      artifactsDir: sessionArtifactsDir(opts.artifactsRoot, spec),
      ...(spec.env !== undefined ? { env: spec.env } : {}),
      ...(spec.secretNames !== undefined ? { secretNames: spec.secretNames } : {}),
      resolveSecret,
    });
    return {
      client: withRedactedInvokeErrors(client, resolvedSecrets(spec)),
      teardown: async () => {
        await client.dispose();
        if (opts.failTeardown === true) throw new Error("fixture: simulated teardown failure");
      },
    };
  }

  return {
    // A CLI test asserts this name reaches stderr verbatim.
    name: "attest-test-fixture",
    // No launchBrowser is supplied, so sessions get only the dry-run stub and
    // the core refuses a real-mode request.
    capabilities: { enforcesNetworkAllowlist: false, supportsRealBrowser: false },
    async provision(spec: SessionSpec): Promise<ProvisionedSession> {
      try {
        return await provisionSession(spec);
      } catch (thrown) {
        // ADR-004 decision 5: only the adapter can scrub the secret values it
        // resolved.
        throw redactAdapterError(thrown, resolvedSecrets(spec));
      }
    },
  };
}
