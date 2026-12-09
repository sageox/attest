/**
 * This fixture's own host-process backend, written against the public package
 * exports only. There is no default backend (ADR-004 decision 11), and the
 * Shuru adapter runs only on Apple Silicon macOS and on ARM64 or x86-64 Linux.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type BundleModules,
  type ExecutorPackage,
  type ExecutorPackageSource,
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
  /** Test seam: a backend that cannot stage executor packages declares nothing. */
  withoutExecutorPackages?: boolean;
}

/**
 * Stages the declared executor packages the way a host-side backend must: as
 * the session's own node_modules, beside an `@sageox/attest` that is the
 * framework this backend runs, never a second copy. Resolution happens from a
 * module inside that tree, so a bare name finds the staged package first.
 */
async function stageExecutorPackages(
  packages: readonly ExecutorPackage[],
): Promise<ExecutorPackageSource> {
  const root = mkdtempSync(join(tmpdir(), "attest-fixture-packages-"));
  const modules = join(root, "node_modules");
  const write = (path: string, content: string | Uint8Array): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  for (const pkg of packages) {
    for (const file of pkg.files) {
      write(
        join(modules, ...pkg.name.split("/"), ...file.path.split("/")),
        file.content.kind === "text" ? file.content.text : file.content.bytes,
      );
    }
  }
  const framework = join(modules, "@sageox", "attest");
  write(
    join(framework, "package.json"),
    JSON.stringify({ name: "@sageox/attest", type: "module", exports: { ".": "./index.js" } }),
  );
  write(
    join(framework, "index.js"),
    `export * from ${JSON.stringify(import.meta.resolve("@sageox/attest"))};\n`,
  );
  write(join(root, "resolve.mjs"), "export const resolve = (s) => import.meta.resolve(s);\n");
  const { resolve } = (await import(pathToFileURL(join(root, "resolve.mjs")).href)) as {
    resolve: (specifier: string) => string;
  };
  return { modulesDir: pathToFileURL(`${modules}/`), resolve };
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
    const executorPackages =
      spec.executorPackages !== undefined && spec.executorPackages.length > 0
        ? await stageExecutorPackages(spec.executorPackages)
        : undefined;
    const client = await createDaemonSession({
      sessionId: spec.sessionId,
      manifest,
      modules,
      ...(executorPackages !== undefined ? { executorPackages } : {}),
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
    capabilities: {
      enforcesNetworkAllowlist: false,
      supportsRealBrowser: false,
      supportsExecutorPackages: opts.withoutExecutorPackages !== true,
    },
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
