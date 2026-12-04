import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The executor package the fixtures under tests/fixtures/executor-packages/ provide. */
export const ECHO_PACKAGE = "@fixture/attest-echo-executor";
export const ECHO_EXPORT = "createEchoExecutor";

const FIXTURES = fileURLToPath(new URL("../fixtures/executor-packages/", import.meta.url));

export interface FixtureProject {
  /** The project directory (where `attest.server.ts` would sit), with a trailing slash. */
  appDir: URL;
  dir: string;
}

/**
 * A fresh project with the echo executor package installed npm-style: the
 * package, its dependency and its optional dependency side by side in
 * `node_modules`. `version` rewrites the installed package.json, the way a
 * reinstall at another version would.
 */
export function fixtureProject(
  track: (dir: string) => void,
  options: { version?: string } = {},
): FixtureProject {
  const dir = mkdtempSync(join(tmpdir(), "attest-executor-package-project-"));
  track(dir);
  installEchoPackage(dir, options);
  return { appDir: pathToFileURL(`${dir}/`), dir };
}

/** Installs the echo executor package into an existing project directory. */
export function installEchoPackage(dir: string, options: { version?: string } = {}): void {
  const modules = join(dir, "node_modules");
  const install = (fixture: string, name: string): string => {
    const dest = join(modules, ...name.split("/"));
    mkdirSync(join(dest, ".."), { recursive: true });
    cpSync(join(FIXTURES, fixture), dest, { recursive: true });
    return dest;
  };
  const pkg = install("echo-executor", ECHO_PACKAGE);
  install("echo-dep", "echo-dep");
  install("echo-native", "echo-native");
  if (options.version !== undefined) {
    const manifestPath = join(pkg, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: options.version }, null, 2));
  }
}

/** The driver that dispatches to the echo executor, for a generated bundle. */
export const ECHO_DRIVER_SOURCE = new URL(
  "../fixtures/executor-packages/drivers/echo/echo.ts",
  import.meta.url,
);
