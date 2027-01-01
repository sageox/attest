// A backend adapter a project keeps in its own tree, written against the
// package's public exports only: sessions run inside the `attest` process
// itself. No VM, no container, no boot. It is for scenarios that drive a
// command or an HTTP API the developer would run on this machine anyway, where
// a sandbox boot is the whole cost of the run.
//
// Attest ships no such adapter (ADR-004 decision 11), so copying this file is
// the opt-in. It isolates NOTHING, and says so three ways: it is constructed
// only with an explicit acknowledgement, it declares every capability off so
// the core refuses what it cannot honor (decision 6), and every session
// records the fact in its report.

import { mkdtempSync, rmSync } from "node:fs";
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

export interface HostProcessProviderConfig {
  /**
   * Required, and only `true` is accepted. Sessions run as this user, on this
   * machine, with this process's environment, filesystem and network: a
   * scenario can read and change anything the developer can.
   */
  acknowledgeNoIsolation: true;
  /**
   * Where a session's captured evidence waits until the runner pulls it, as
   * `<artifactsRoot>/<runId ?? "adhoc">/<sessionId>`. Defaults to an OS temp
   * directory. Each session's directory is removed at teardown.
   */
  artifactsRoot?: string;
}

export const HOST_PROCESS_NO_ISOLATION_CODE = "attest.backend.host-process.no-isolation";

interface LoadedBundle {
  manifest: ProjectBundleManifest;
  modules: BundleModules;
}

export function hostProcessProvider(config: HostProcessProviderConfig): SessionProvider {
  // Checked at runtime too: an app file is often plain JavaScript, or cast.
  if ((config as { acknowledgeNoIsolation?: unknown })?.acknowledgeNoIsolation !== true) {
    throw new Error(
      "hostProcessProvider runs scenarios inside the attest process with no sandbox: they can read and change anything you can, and no network allowlist is enforced. Pass { acknowledgeNoIsolation: true } to accept that, or configure an isolating backend (shuruProvider).",
    );
  }
  const artifactsRoot = config.artifactsRoot ?? join(tmpdir(), "attest-host-process");
  // Keyed by the content of the resolved list (ADR-004 decision 3): a second
  // run through one provider must never be served the first run's modules.
  const loadedByDigest = new Map<string, Promise<LoadedBundle>>();

  function loadOnce(files: readonly SessionFile[]): Promise<LoadedBundle> {
    const digest = sessionFilesDigest(files);
    const existing = loadedByDigest.get(digest);
    if (existing) return existing;
    const loading = (async () => {
      // Never removed: ESM keeps resolving lazily out of this tree for as long
      // as the process lives, and sessions of the same digest share it.
      const root = mkdtempSync(join(tmpdir(), "attest-host-bundle-"));
      materializeSessionFiles(files, root);
      const bundleDir = hostPathFor(root, sessionBundleDirOf(files));
      const manifest = readBundleManifest(bundleDir);
      return { manifest, modules: await loadBundle(bundleDir, manifest) };
    })();
    // A failed load must not poison later provisions.
    loading.catch(() => loadedByDigest.delete(digest));
    loadedByDigest.set(digest, loading);
    return loading;
  }

  // ADR-004 decision 5: only the adapter can scrub the values it resolved.
  const resolveSecret = (name: string): string | undefined => process.env[name];
  const resolvedSecrets = (spec: SessionSpec): string[] =>
    (spec.secretNames ?? []).map(resolveSecret).filter((v): v is string => v !== undefined);

  async function provisionSession(spec: SessionSpec): Promise<ProvisionedSession> {
    const { manifest, modules } = await loadOnce(spec.files);
    // Per run and per session: captured output is a PII vector and must never
    // mix with another session's.
    const artifactsDir = join(artifactsRoot, spec.runId ?? "adhoc", spec.sessionId);
    const client = await createDaemonSession({
      sessionId: spec.sessionId,
      manifest,
      modules,
      artifactsDir,
      baseUrl: spec.baseUrl,
      ...(spec.scenarioName !== undefined ? { scenarioName: spec.scenarioName } : {}),
      ...(spec.env !== undefined ? { env: spec.env } : {}),
      ...(spec.secretNames !== undefined ? { secretNames: spec.secretNames } : {}),
      resolveSecret,
      // No launchBrowser: this adapter declares no browser, so the core never
      // asks for one and sessions hold only the dry-run stub.
    });
    return {
      client: withRedactedInvokeErrors(client, resolvedSecrets(spec)),
      teardown: async () => {
        try {
          await client.dispose();
        } catch (thrown) {
          throw redactAdapterError(thrown, resolvedSecrets(spec));
        } finally {
          // The runner pulls evidence before teardown (decision 9); what stays
          // here is an unmanaged copy of captured output.
          rmSync(artifactsDir, { recursive: true, force: true });
        }
      },
      diagnostics: [
        {
          severity: "info",
          code: HOST_PROCESS_NO_ISOLATION_CODE,
          message:
            "this session ran inside the attest process on the host: no sandbox, no network allowlist, the developer's own environment and files",
        },
      ],
    };
  }

  return {
    name: "host-process (no isolation)",
    // Every capability off. Fixtures in particular: a session location is an
    // absolute path (`/fixtures/app`), and this adapter cannot write there.
    capabilities: { enforcesNetworkAllowlist: false, supportsRealBrowser: false },
    async provision(spec: SessionSpec): Promise<ProvisionedSession> {
      try {
        return await provisionSession(spec);
      } catch (thrown) {
        throw redactAdapterError(thrown, resolvedSecrets(spec));
      }
    },
  };
}
