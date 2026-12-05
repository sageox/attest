import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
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

export interface EchoInstallOptions {
  /** Rewrites the installed version, the way a reinstall at another version would. */
  version?: string;
  /** Top-level fields merged over the installed package.json. */
  manifest?: Record<string, unknown>;
}

/**
 * A fresh project with the echo executor package installed npm-style: the
 * package, its dependency and its optional dependency side by side in
 * `node_modules`.
 */
export function fixtureProject(
  track: (dir: string) => void,
  options: EchoInstallOptions = {},
): FixtureProject {
  const dir = mkdtempSync(join(tmpdir(), "attest-executor-package-project-"));
  track(dir);
  installEchoPackage(dir, options);
  return { appDir: pathToFileURL(`${dir}/`), dir };
}

/** Installs the echo executor package into an existing project directory. */
export function installEchoPackage(dir: string, options: EchoInstallOptions = {}): void {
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
  if (options.version !== undefined || options.manifest !== undefined) {
    const manifestPath = join(pkg, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          ...manifest,
          ...options.manifest,
          ...(options.version !== undefined ? { version: options.version } : {}),
        },
        null,
        2,
      ),
    );
  }
}

/** The outside-the-checkout file a linked package's `dist/host-link` points at. */
export const LINKED_OUTSIDE_SECRET = "host-only credential (synthetic)";

export interface LinkedFixtureOptions {
  /** The package's `files` list, `["dist"]` by default; `false` drops it. */
  files?: readonly string[] | false;
  /** More checkout files: checkout-relative path → text. */
  write?: Record<string, string>;
  /** More checkout symlinks: checkout-relative path → target, as `ln -s` takes it. */
  links?: Record<string, string>;
}

/**
 * A project whose echo executor package is LINKED (`npm link`, a workspace):
 * its `node_modules` entry is a symlink to a checkout outside the project. The
 * checkout holds what a working tree does and a published tarball never
 * would: `.env` files, an `.npmrc`, VCS metadata, sources outside `files`,
 * `dist/host-link` (a symlink to a file outside the checkout) and
 * `dist/settings` (a symlink to the checkout's `.env`). Every one is
 * written at runtime, so nothing credential-shaped is committed.
 */
export function linkedFixtureProject(
  track: (dir: string) => void,
  options: LinkedFixtureOptions = {},
): FixtureProject & { checkout: string } {
  const root = mkdtempSync(join(tmpdir(), "attest-executor-package-linked-"));
  track(root);
  const checkout = join(root, "checkout");
  const write = (rel: string, text: string): void => {
    mkdirSync(dirname(join(checkout, rel)), { recursive: true });
    writeFileSync(join(checkout, rel), text);
  };
  write(
    "package.json",
    JSON.stringify(
      {
        name: ECHO_PACKAGE,
        version: "1.2.3",
        type: "module",
        main: "./legacy.js",
        exports: {
          ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
          "./extra": "./extra.js",
        },
        ...(options.files === false ? {} : { files: options.files ?? ["dist"] }),
        dependencies: { "echo-dep": "1.0.0" },
        peerDependencies: { "@sageox/attest": "*" },
      },
      null,
      2,
    ),
  );
  write("dist/index.js", 'export { createEchoExecutor } from "./echo.js";\n');
  write("dist/echo.js", "export function createEchoExecutor() {}\n");
  write("dist/index.d.ts", "export declare function createEchoExecutor(): void;\n");
  write("dist/.env.local", "SYNTHETIC_TOKEN=dist-env\n");
  write("legacy.js", "export {};\n");
  write("extra.js", "export {};\n");
  write("LICENSE", "fixture\n");
  write("src/echo.ts", "export function createEchoExecutor() {}\n");
  write(".env", "SYNTHETIC_TOKEN=root-env\n");
  write(".npmrc", "//registry.example.invalid/:_authToken=synthetic\n");
  write(".git/config", "[core]\n");
  // Resolved from the checkout's real path, as a workspace's own install is.
  cpSync(join(FIXTURES, "echo-dep"), join(checkout, "node_modules", "echo-dep"), {
    recursive: true,
  });
  const outside = join(root, "host-credentials");
  writeFileSync(outside, LINKED_OUTSIDE_SECRET);
  chmodSync(outside, 0o600);
  symlinkSync(outside, join(checkout, "dist", "host-link"));
  // Inside the checkout, but still the `.env` under another name.
  symlinkSync(join("..", ".env"), join(checkout, "dist", "settings"));
  for (const [rel, text] of Object.entries(options.write ?? {})) write(rel, text);
  for (const [rel, target] of Object.entries(options.links ?? {})) {
    mkdirSync(dirname(join(checkout, rel)), { recursive: true });
    symlinkSync(target, join(checkout, rel));
  }

  const dir = join(root, "project");
  const link = join(dir, "node_modules", ...ECHO_PACKAGE.split("/"));
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(checkout, link, "dir");
  return { appDir: pathToFileURL(`${dir}/`), dir, checkout };
}

/** One package of a pnpm-style virtual store, keyed by a store id such as `b@2`. */
export interface StorePackage {
  name: string;
  version: string;
  /** Dependency name → the store id it resolves to. */
  deps?: Record<string, string>;
}

/**
 * A project installed pnpm-style: each package once, at
 * `node_modules/.pnpm/<id>/node_modules/<name>`, with its dependencies as
 * symlinked siblings. One real directory serves every dependent of a
 * version, so instance identity alone cannot tell a layout where it is
 * shadowed. Each package is CommonJS with a `main`, so a test resolves from
 * a staged copy with `createRequire`. `entry` is the store id of the
 * package the project depends on.
 */
export function storeProject(
  track: (dir: string) => void,
  entry: string,
  store: Record<string, StorePackage>,
): FixtureProject {
  const dir = mkdtempSync(join(tmpdir(), "attest-executor-package-store-"));
  track(dir);
  const at = (id: string): string => {
    const pkg = store[id];
    if (pkg === undefined) throw new Error(`store has no ${id}`);
    return join(dir, "node_modules", ".pnpm", id, "node_modules", ...pkg.name.split("/"));
  };
  for (const [id, pkg] of Object.entries(store)) {
    const pkgDir = at(id);
    mkdirSync(pkgDir, { recursive: true });
    const dependencies = Object.fromEntries(
      Object.entries(pkg.deps ?? {}).map(([name, depId]) => [name, store[depId]?.version ?? ""]),
    );
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: pkg.name, version: pkg.version, main: "index.js", dependencies }),
    );
    writeFileSync(join(pkgDir, "index.js"), `module.exports = "${pkg.name}@${pkg.version}";\n`);
    for (const [name, depId] of Object.entries(pkg.deps ?? {})) {
      const sibling = join(dir, "node_modules", ".pnpm", id, "node_modules", ...name.split("/"));
      mkdirSync(dirname(sibling), { recursive: true });
      symlinkSync(relative(dirname(sibling), at(depId)), sibling, "dir");
    }
  }
  const pkg = store[entry];
  if (pkg === undefined) throw new Error(`store has no ${entry}`);
  const link = join(dir, "node_modules", ...pkg.name.split("/"));
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(relative(dirname(link), at(entry)), link, "dir");
  return { appDir: pathToFileURL(`${dir}/`), dir };
}

/** The driver that dispatches to the echo executor, for a generated bundle. */
export const ECHO_DRIVER_SOURCE = new URL(
  "../fixtures/executor-packages/drivers/echo/echo.ts",
  import.meta.url,
);
