import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExecutorPackageSource } from "../../runtime/executor-package-binding.js";
import {
  type ExecutorPackage,
  assertExecutorPackageFilePath,
} from "../../runtime/executor-packages.js";
import { FRAMEWORK_PACKAGE } from "../../runtime/framework-package.js";

function write(path: string, content: string | Uint8Array, executable = false): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, executable ? { mode: 0o755 } : {});
}

/**
 * Writes the project's executor packages as `<root>/node_modules`, beside an
 * `@sageox/attest` that re-exports the copy this process runs. A second copy
 * would carry its own classes, and `instanceof` checks across the two fail.
 *
 * `backends/host` is there too. The factory must come from a package's root
 * entry, so a package that also exports a provider built on this backend
 * imports it when the session loads that entry.
 */
export async function stageExecutorPackages(
  packages: readonly ExecutorPackage[],
  root: string,
  running: string = new URL("../../index.js", import.meta.url).href,
): Promise<ExecutorPackageSource> {
  const modules = join(root, "node_modules");
  for (const pkg of packages) {
    for (const file of pkg.files) {
      assertExecutorPackageFilePath(file.path);
      write(
        join(modules, ...pkg.name.split("/"), ...file.path.split("/")),
        file.content.kind === "text" ? file.content.text : file.content.bytes,
        file.executable === true,
      );
    }
  }
  const framework = join(modules, ...FRAMEWORK_PACKAGE.split("/"));
  write(
    join(framework, "package.json"),
    JSON.stringify({
      name: FRAMEWORK_PACKAGE,
      type: "module",
      exports: { ".": "./index.js", "./backends/host": "./host.js" },
    }),
  );
  write(join(framework, "index.js"), `export * from ${JSON.stringify(running)};\n`);
  const host = new URL("./backends/host/index.js", running).href;
  write(join(framework, "host.js"), `export * from ${JSON.stringify(host)};\n`);
  // Node resolves a bare name from the importing module's own place, so the
  // resolver has to be a module inside the tree.
  const resolver = join(root, "resolve.mjs");
  write(resolver, "export const resolve = (name) => import.meta.resolve(name);\n");
  const { resolve } = (await import(pathToFileURL(resolver).href)) as {
    resolve: ExecutorPackageSource["resolve"];
  };
  return { modulesDir: pathToFileURL(`${modules}/`), resolve };
}
