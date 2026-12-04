// Host CLI only: the session daemon never imports this module or the TS loader.

import { existsSync, realpathSync, statSync } from "node:fs";
import * as nodeModule from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AttestApp, FinalizedRegistry } from "../index.js";
import { loadSync, resolveSync } from "./ts-loader.js";

export const APP_ENTRY_FILENAME = "attest.server.ts";

let loaderRegistered = false;

/** Idempotent, so repeated command dispatch in one process does not stack hooks. */
function ensureTsLoader(): void {
  if (loaderRegistered) return;
  // Prefer the in-thread hooks: `module.register()` prints a DEP0205
  // deprecation warning to the user's stderr on Node 26. Node 22 before 22.15
  // has no `registerHooks`, so it keeps the off-thread registration.
  if (typeof nodeModule.registerHooks === "function") {
    nodeModule.registerHooks({ resolve: resolveSync, load: loadSync });
  } else {
    nodeModule.register(new URL("./ts-loader.js", import.meta.url));
  }
  loaderRegistered = true;
}

/**
 * `explicit` (from `--app`) may be a file or a directory. Without it only `cwd`
 * is searched: ancestors may be shared writable directories and must not supply
 * executable code implicitly.
 */
export function resolveAppPath(cwd: string, explicit?: string): string {
  if (explicit !== undefined) {
    const abs = resolve(cwd, explicit);
    const candidate =
      existsSync(abs) && statSync(abs).isDirectory() ? join(abs, APP_ENTRY_FILENAME) : abs;
    if (!existsSync(candidate)) {
      throw new Error(`--app path ${candidate} does not exist`);
    }
    return candidate;
  }
  const candidate = resolve(cwd, APP_ENTRY_FILENAME);
  if (existsSync(candidate)) return candidate;
  throw new Error(
    `no ${APP_ENTRY_FILENAME} found in ${cwd}; run from the app directory or pass --app <path> (parent directories are not searched). New project? Run \`attest init\``,
  );
}

export interface LoadedApp {
  registry: FinalizedRegistry;
  /** Directory URL of the app entry — the base for resolving executor runtime
   *  module specifiers and evidence roots. */
  appDir: URL;
}

export async function loadApp(appPath: string): Promise<LoadedApp> {
  ensureTsLoader();
  // Node imports the real path; derive appDir from the same identity so a
  // symlinked --app (including macOS /var) agrees with import.meta.url.
  const appUrl = pathToFileURL(realpathSync(appPath)).href;
  const mod = (await import(appUrl)) as { default?: unknown };
  const exported = mod.default;
  if (exported === undefined || exported === null || typeof exported !== "object") {
    throw new Error(
      `${appPath} must \`export default\` the app built by createAttestApp (import-time registration only)`,
    );
  }
  const maybeApp = exported as Partial<AttestApp> & Partial<FinalizedRegistry>;
  const registry =
    typeof maybeApp.finalize === "function"
      ? await (exported as AttestApp).finalize()
      : (exported as FinalizedRegistry);
  return { registry, appDir: new URL(".", appUrl) };
}
