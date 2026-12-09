/**
 * `attest init` writes `attest.server.ts`, so it never calls the app loader.
 *
 * Templates are string literals compiled into `dist/`, not a shipped
 * `templates/` tree, so the tarball carries them by construction. Only
 * `skills/attest/` is copied from disk, because it is also this repo's Claude
 * Code plugin payload.
 */

import { randomBytes } from "node:crypto";
import {
  constants,
  accessSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// CLI-owned wording, not the adapter's module: ADR-004 D1 keeps every
// `src/backends` import out of the porcelain.
import {
  SHURU_INSTALL_COMMAND,
  SHURU_INSTALL_FALLBACK_COMMAND,
  SHURU_KVM_GROUP_COMMAND,
  SHURU_PLATFORM_LIMIT,
} from "./backend-wording.js";
import { type CommandOptions, EXIT } from "./commands.js";

/** The host this scaffold is being written for. Injected for tests. */
export interface InitPlatform {
  /** `process.platform` (darwin, linux, win32, …). */
  os: string;
  /** `process.arch` (arm64, x64, …). */
  arch: string;
  /**
   * What this user meets opening `/dev/kvm`. Only consulted on Linux, where
   * the microVM needs it. Absent counts as missing.
   */
  kvm?: KvmAccess;
}

type KvmAccess = "usable" | "denied" | "missing";

/**
 * The CLI's own copy of the adapter's probe (ADR-004 D1). `access(2)` answers
 * for this process's credentials, so a group joined since this login does
 * not count yet, as it will not for the boot.
 */
export function kvmAccessAt(device = "/dev/kvm"): KvmAccess {
  try {
    accessSync(device, constants.R_OK | constants.W_OK);
    return "usable";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "denied";
  }
}

export interface InitOptions {
  /** Directory to scaffold, relative to `cwd`; default: `cwd` itself. */
  target?: string;
  /** Defaults to the running host. */
  platform?: InitPlatform;
}

type InitCommandOptions = Pick<CommandOptions, "cwd" | "stdout" | "stderr">;

/** The conventional app entry, duplicated here so init does not import the loader. */
const APP_ENTRY = "attest.server.ts";

/**
 * Where the Attest project lands, relative to the target directory. Nested so
 * `attest init` drops into an existing application repo. The cost: the CLI
 * discovers the app only in the cwd, so every printed command carries
 * `--app tests/bdd`.
 */
const PROJECT_DIR = "tests/bdd";

/**
 * Whether the bundled Shuru backend can boot a microVM here. Checked at init
 * time so an unsupported host is not handed a `shuruProvider({})` that
 * compiles and then fails on first run.
 */
function shuruRunsHere(platform: InitPlatform): boolean {
  if (platform.os === "darwin") return platform.arch === "arm64";
  // A Linux host without `/dev/kvm` (a container, a nested guest) cannot boot
  // a microVM on either CPU. A device this user cannot open still counts: the
  // project file is shared, and access is a per-user fix the output names.
  return (
    shuruBuildsForLinuxCpu(platform) && (platform.kvm === "usable" || platform.kvm === "denied")
  );
}

/** Shuru's Linux builds: `process.arch` names, which differ from `uname -m`. */
function shuruBuildsForLinuxCpu(platform: InitPlatform): boolean {
  return platform.os === "linux" && (platform.arch === "arm64" || platform.arch === "x64");
}

/**
 * The nearest existing app entry the scaffold would conflict with: the nested
 * path this command writes, then the target directory and every ancestor, so a
 * project is never nested beneath an existing one.
 */
function existingAppEntryNear(targetDir: string, nestedAppPath: string): string | undefined {
  if (existsSync(nestedAppPath)) return nestedAppPath;
  let dir = targetDir;
  while (true) {
    const candidate = join(dir, APP_ENTRY);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Homebrew is macOS-only, so supported Linux gets upstream's install script.
 * Only meaningful when {@link shuruRunsHere} is true.
 */
function shuruInstallCommand(platform: InitPlatform): string {
  return platform.os === "darwin" ? SHURU_INSTALL_COMMAND : SHURU_INSTALL_FALLBACK_COMMAND;
}

export async function initCommand(
  opts: InitCommandOptions,
  init: InitOptions = {},
): Promise<number> {
  const targetDir = resolve(opts.cwd, init.target ?? ".");
  const platform = init.platform ?? {
    os: process.platform,
    arch: process.arch,
    kvm: kvmAccessAt(),
  };

  if (existsSync(targetDir) && !statSync(targetDir).isDirectory()) {
    opts.stderr(`attest init: ${targetDir} exists and is not a directory\n`);
    return EXIT.INFRA;
  }

  // Refuse before writing anything: overwriting an existing app entry would
  // destroy the registrations the user wrote by hand.
  const appPath = join(targetDir, PROJECT_DIR, APP_ENTRY);
  const existingEntry = existingAppEntryNear(targetDir, appPath);
  if (existingEntry !== undefined) {
    opts.stderr(
      [
        `attest init: ${existingEntry} already exists — refusing to overwrite an existing Attest project.`,
        "  remedy: run `attest init <dir>` against a new directory, or delete the file first if",
        "  you meant to start over.",
        "",
      ].join("\n"),
    );
    return EXIT.INFRA;
  }

  const projectName = packageNameFor(targetDir);
  const supported = shuruRunsHere(platform);

  const files: Array<[string, string, number?]> = [
    [`${PROJECT_DIR}/README.md`, readmeTemplate(projectName, platform, supported)],
    // The user runs this script, so it is written executable.
    [`${PROJECT_DIR}/scripts/session-image.sh`, sessionImageTemplate(), 0o755],
    [`${PROJECT_DIR}/acceptance/personas.md`, PERSONAS],
    [`${PROJECT_DIR}/acceptance/features/session-sanity.feature`, SANITY_FEATURE],
    [`${PROJECT_DIR}/acceptance/features/app-home.feature`, WEB_FEATURE],
    [`${PROJECT_DIR}/acceptance/business-actions/run-sanity-command.md`, SANITY_ACTION],
    [`${PROJECT_DIR}/acceptance/business-actions/open-the-app.md`, WEB_ACTION],
    [`${PROJECT_DIR}/acceptance/verifications/session-release-visible.md`, SANITY_VERIFICATION],
    [`${PROJECT_DIR}/acceptance/verifications/app-page-loaded.md`, WEB_VERIFICATION],
    [`${PROJECT_DIR}/acceptance/drivers/smoke/session.ts`, SESSION_DRIVER],
    [`${PROJECT_DIR}/acceptance/drivers/web/pages.ts`, PAGES_DRIVER],
  ];

  try {
    for (const [rel, content, mode] of files) {
      write(opts, targetDir, rel, content, mode);
    }
    writeGitignore(opts, targetDir);
    writePackageJson(opts, targetDir, projectName);
    copySkills(opts, targetDir);
    // The app entry is written last because it is also the marker the refusal
    // above tests. Written first, any later failure would leave a half-written
    // scaffold that every rerun refuses. {@link writeFileAtomic} covers the
    // other half: a sentinel that died mid-write.
    write(
      opts,
      targetDir,
      `${PROJECT_DIR}/${APP_ENTRY}`,
      appServerTemplate(projectName, platform, supported),
    );
  } catch (err) {
    opts.stderr(
      [
        `attest init: ${(err as Error).message}`,
        `  the scaffold is INCOMPLETE — ${APP_ENTRY} is written last, so this directory has no`,
        "  app entry yet. Fix the cause above and run `attest init` again: files already written",
        "  are kept untouched, and the rerun writes only what is missing.",
        "",
      ].join("\n"),
    );
    return EXIT.INFRA;
  }

  opts.stdout(nextSteps(init.target, platform, supported));
  return EXIT.OK;
}

/**
 * Write a whole file through a sibling temp plus `renameSync`, so the
 * destination is only ever absent or complete. Init never overwrites an
 * existing file, so a truncated write would be permanent: the rerun reports it
 * as `kept`, and a truncated `attest.server.ts` makes every rerun refuse.
 *
 * The temp file is a sibling because `rename(2)` is atomic only within one
 * filesystem. On any failure it is unlinked.
 *
 * The name carries fresh entropy and the write is exclusive (`wx`): a
 * predictable name could be pre-created as a symlink by another local user,
 * and a plain write would follow it and clobber a file outside the scaffold.
 * `entropy` is injectable only so a test can pin that refusal.
 *
 * The parent directory itself is trusted: a user who can write it can already
 * rewrite every scaffolded file.
 */
/** @internal exported ONLY for the symlink-refusal regression test. */
export function writeFileAtomic(
  abs: string,
  content: string | Buffer,
  mode?: number,
  entropy: string = randomBytes(8).toString("hex"),
): void {
  const temp = join(dirname(abs), `${basename(abs)}.${entropy}.tmp`);
  try {
    writeFileSync(temp, content, { flag: "wx" });
    if (mode !== undefined) chmodSync(temp, mode);
    renameSync(temp, abs);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      // Never created, or already gone — either way there is nothing to clean.
    }
    throw err;
  }
}

/** An existing file is left untouched, including its mode. */
function write(
  opts: InitCommandOptions,
  targetDir: string,
  rel: string,
  content: string,
  mode?: number,
): void {
  const abs = join(targetDir, rel);
  if (existsSync(abs)) {
    opts.stdout(`kept ${rel} (already present)\n`);
    return;
  }
  mkdirSync(dirname(abs), { recursive: true });
  writeFileAtomic(abs, content, mode);
  opts.stdout(`created ${rel}\n`);
}

/**
 * `.attest/` has no leading slash, so it matches wherever the evidence tree
 * lands. The compiled tree is anchored because `compiled/` alone would match
 * any directory of that name in the host repo.
 */
const GITIGNORE_ENTRIES = ["node_modules/", ".attest/", `${PROJECT_DIR}/acceptance/compiled/`];

/** Create `.gitignore`, or add only the missing entries. Idempotent. */
function writeGitignore(opts: InitCommandOptions, targetDir: string): void {
  const abs = join(targetDir, ".gitignore");
  const header =
    "# Attest: dependencies, run evidence and compiled artifacts are generated, never committed.\n";
  if (!existsSync(abs)) {
    writeFileAtomic(abs, `${header}${GITIGNORE_ENTRIES.join("\n")}\n`);
    opts.stdout("created .gitignore\n");
    return;
  }
  const current = readFileSync(abs, "utf8");
  const lines = new Set(current.split("\n").map((line) => line.trim()));
  const missing = GITIGNORE_ENTRIES.filter((entry) => !lines.has(entry));
  if (missing.length === 0) {
    opts.stdout(`kept .gitignore (already ignores ${GITIGNORE_ENTRIES.join(", ")})\n`);
    return;
  }
  // A file that already carries the banner needs only the missing entries.
  const banner = current.includes(header.trimEnd()) ? "" : header;
  const added = `${current.endsWith("\n") ? "" : "\n"}\n${banner}${missing.join("\n")}\n`;
  // The whole file is rewritten atomically, not appended to: a failed append
  // would corrupt the user's own `.gitignore` in place. The mode is carried
  // across because the rename swaps the inode.
  writeFileAtomic(abs, `${current}${added}`, statSync(abs).mode & 0o777);
  opts.stdout(`updated .gitignore (added ${missing.join(", ")})\n`);
}

/**
 * Emit `package.json` or, when the project already has one, print the exact
 * additions instead of merging them: a merge would have to guess the user's
 * semver policy, dependency section and formatting.
 */
function writePackageJson(opts: InitCommandOptions, targetDir: string, projectName: string): void {
  const version = frameworkVersion();
  const abs = join(targetDir, "package.json");
  if (!existsSync(abs)) {
    const pkg = {
      name: projectName,
      version: "0.0.0",
      private: true,
      type: "module",
      dependencies: { "@sageox/attest": `^${version}` },
      // No pnpm.onlyBuiltDependencies approval is scaffolded: Attest has no
      // install script to approve, and the real browser ships inside the
      // attest-base VM image (ADR-006), so nothing is downloaded host-side.
    };
    writeFileAtomic(abs, `${JSON.stringify(pkg, null, 2)}\n`);
    opts.stdout("created package.json\n");
    return;
  }
  opts.stdout("kept package.json (already present)\n");
  // No `"type": "module"` request: ts-loader.ts loads every local `.ts` file as
  // an ES module whatever the manifest says, and switching an existing
  // CommonJS project's type breaks its own `require()` entry points.
  // The target is named as a folder, not printed as a `cd` command: the next
  // steps already start with one.
  const fromCwd = relative(opts.cwd, targetDir);
  const whereLine = fromCwd === "" ? [] : [`The project is ${fromCwd}/: run these there.`];
  opts.stderr(
    [
      "attest init: package.json already exists and was NOT modified.",
      ...whereLine,
      "Install @sageox/attest with `npm add @sageox/attest`, `pnpm add @sageox/attest`, or `yarn add @sageox/attest`.",
      `If you edit package.json by hand, add "@sageox/attest": "^${version}" to your existing dependencies.`,
      "Keep your project's current module type. Attest loads attest.server.ts as an ES module either way.",
      // A CommonJS project's own tsc build reads these files as CommonJS and
      // rejects their import.meta and ESM imports (TS1470/TS1479).
      "If your own tsc build includes tests/bdd/, exclude that folder: its files are ES module code, which Attest loads itself.",
      "",
    ].join("\n"),
  );
}

/** Both standard skill locations: Claude Code reads the first, Codex-style agents the second. */
const SKILL_DESTINATIONS = [".claude/skills/attest", ".agents/skills/attest"];

/** One source, two destinations: a skill authored twice drifts. */
function copySkills(opts: InitCommandOptions, targetDir: string): void {
  const source = join(packageRoot(), "skills", "attest");
  if (!existsSync(source)) {
    // The scaffold is still usable without the skills.
    opts.stderr(
      `attest init: no skills found at ${source}; skipped ${SKILL_DESTINATIONS.join(" and ")}\n`,
    );
    return;
  }
  for (const dest of SKILL_DESTINATIONS) {
    const count = copyTree(source, join(targetDir, dest));
    // `copyTree` keeps existing files, so a rerun can write nothing.
    opts.stdout(
      count === 0
        ? `kept ${dest} (already present)\n`
        : `created ${dest} (${count} file${count === 1 ? "" : "s"})\n`,
    );
  }
}

/** Recursive verbatim copy; returns the number of files written. Existing files are kept. */
function copyTree(source: string, dest: string): number {
  mkdirSync(dest, { recursive: true });
  let count = 0;
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) {
      count += copyTree(from, to);
    } else if (!existsSync(to)) {
      // Read then atomic write rather than `copyFileSync`, which writes in
      // place: a half-copied file is one the next run reports as `kept`.
      writeFileAtomic(to, readFileSync(from), statSync(from).mode & 0o777);
      count += 1;
    }
  }
  return count;
}

/**
 * Derived from this module's location (`dist/cli/init.js`, two levels up), so
 * it resolves the same in the repo and in a consumer's `node_modules`.
 */
function packageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

function frameworkVersion(): string {
  const nodeRequire = createRequire(import.meta.url);
  return (nodeRequire("../../package.json") as { version: string }).version;
}

function packageNameFor(dir: string): string {
  const cleaned = basename(dir)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+/, "")
    .replace(/-+$/, "");
  return cleaned === "" ? "attest-project" : cleaned;
}

/**
 * The printed recipe must run as printed on the host that ran init: `npx`
 * because `npm install` puts the bin in `node_modules/.bin`, not on PATH; the
 * install line for this host; no shuru step on a host that cannot boot a
 * microVM; and `--app` on every project command.
 */
function nextSteps(target: string | undefined, platform: InitPlatform, supported: boolean): string {
  const cd = target === undefined || target === "." ? "" : `cd ${shellQuote(target)} && `;
  // Before the image build, which boots a VM too.
  const kvmAccess: string[][] =
    supported && platform.kvm === "denied"
      ? [
          [
            `${SHURU_KVM_GROUP_COMMAND}   # then log out and back in`,
            "   your user cannot open /dev/kvm yet, so no session can boot; most",
            "   distributions give it to a `kvm` group (`ls -l /dev/kvm` shows the owner)",
          ],
        ]
      : [];
  const backend: string[][] = supported
    ? [
        ...kvmAccess,
        [
          shuruInstallCommand(platform),
          "   node_modules/@sageox/attest/scripts/attest-base/build.sh   # once per machine",
        ],
        [
          `npx --no-install attest compile --app ${PROJECT_DIR} && npx --no-install attest exec --app ${PROJECT_DIR}`,
          "   runs the model-free cli sample; the web sample is opt-in (needs your app and",
          `   a model key; see ${PROJECT_DIR}/README.md, "Turn on the web sample")`,
        ],
      ]
    : [
        [
          `this machine cannot host the bundled session backend — ${PROJECT_DIR}/${APP_ENTRY}`,
          "   names the two ways forward (a supported machine, or your own SessionProvider)",
        ],
        [
          `npx --no-install attest compile --app ${PROJECT_DIR}   (authoring and compiling work here)`,
        ],
      ];
  const steps = [[`${cd}npm install`], ...backend].map(([first, ...rest], index) =>
    [`  ${index + 1}. ${first}`, ...rest.map((line) => `  ${line}`)].join("\n"),
  );
  return [
    "",
    `Next steps (full detail in the generated ${PROJECT_DIR}/README.md):`,
    ...steps,
    "",
  ].join("\n");
}

/**
 * POSIX-shell-quote the directory operand so the printed `cd` line runs when
 * it holds a space or a metacharacter.
 */
function shellQuote(value: string): string {
  return /^[\w.\-+@:/]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function appServerTemplate(
  projectName: string,
  platform: InitPlatform,
  supported: boolean,
): string {
  const providerImport = supported
    ? '\nimport { shuruProvider } from "@sageox/attest/backends/shuru";'
    : "";
  return `import { networkInterfaces } from "node:os";
import { cliExecutor, createAttestApp, defineSurface, webExecutor, webSurface } from "@sageox/attest";${providerImport}

// ---------------------------------------------------------------------------
// The app under test — assumed to be a dev server on port 3000.
//
// This file is HOST-side code (the CLI loads it at exec time; it is never
// shipped into a session), so the address can be DERIVED here. Why derive it:
// inside a microVM session, \`localhost\` is the VM itself — a loopback URL can
// never reach a host-served app — so the browser must dial the HOST, by its
// LAN IP, dressed as a DNS name via sslip.io (192.168.0.17 →
// 192-168-0-17.sslip.io, which public DNS resolves back to that IP).
//
// Override with APP_URL for any other deployment:
//   APP_URL=https://staging.example.com attest exec --app ${PROJECT_DIR}
// And make the dev server listen on 0.0.0.0 (\`vite --host\`, \`next dev -H
// 0.0.0.0\`) — a server bound to 127.0.0.1 is unreachable from the VM too.
// ---------------------------------------------------------------------------
function lanHostname(): string | undefined {
  for (const nets of Object.values(networkInterfaces())) {
    for (const net of nets ?? []) {
      if (net.family === "IPv4" && !net.internal) {
        return \`\${net.address.replaceAll(".", "-")}.sslip.io\`;
      }
    }
  }
  return undefined;
}
const appUrl = process.env.APP_URL ?? \`http://\${lanHostname() ?? "localhost"}:3000\`;

// Session egress is an ALLOWLIST: the model provider's API, plus the app's own
// host when it is served over HTTPS. The list is enforced against TLS SNI, so
// it governs HTTPS only; a plain-HTTP app (the default dev server above) is
// refused by \`attest exec\` with the remedy rather than hanging in the VM.
// To widen it, add hosts here. \`allowAllHosts: true\` (in place of
// \`allowHosts\`) is the escape for a plain-HTTP app, or one addressed by an
// IP literal (TLS carries no name for an IP, so there is nothing to allowlist):
// it gives the page under test unrestricted egress while your model key is in
// the session. Another model provider? Replace api.anthropic.com with its API
// host here, in step with the model, \`secretNames\` and the secret binding.
const allowHosts = ["api.anthropic.com"];
const appHost = URL.canParse(appUrl) ? new URL(appUrl) : undefined;
if (
  appHost?.protocol === "https:" &&
  /^[A-Za-z0-9_-]+(\\.[A-Za-z0-9_-]+)*$/.test(appHost.hostname) &&
  !/^[\\d.]+$/.test(appHost.hostname)
) {
  allowHosts.push(appHost.hostname);
}

// Import-time registration only: importing this file must synchronously build
// the app and \`export default\` it. The CLI loads it through its own TypeScript
// loader (no build step) and finalizes it once for every command. Discovery
// checks only the working directory, so from the repo root pass
// \`--app ${PROJECT_DIR}\`; from inside ${PROJECT_DIR}/ no flag is needed.

const app = createAttestApp({
  project: {
    name: "${projectName}",
    // Every path below resolves under this root, and the root must sit inside
    // the directory holding this file.
    acceptanceRoot: new URL("./acceptance/", import.meta.url),
    features: "features/**/*.feature",
    businessActions: "business-actions/**/*.md",
    verifications: "verifications/**/*.md",
    compiledRoot: "compiled",
  },
  compiler: {
    // Scenarios carrying these tags are excluded at compile time. \`@wip\` parks
    // unfinished work. \`@web\` parks the sample web scenario, which needs YOUR
    // app running and a model API key; the first run stays model-free. To turn
    // it on, follow acceptance/features/app-home.feature, then delete "@web"
    // here.
    excludedTags: ["@wip", "@web"],
    // Which RunSpec fence each Gherkin keyword selects.
    phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
    ambiguity: "fail",
    requireFreshBeforeExpand: true,
    runSpecVersion: 2,
  },
  personas: "personas.md",
  evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
  // Portable session settings — meaningful to any backend. \`baseUrl\` is the
  // ONE choke point for the app's address: it travels into the session as
  // config and every driver verb reads it as \`ctx.session.baseUrl\` — the
  // corpus and personas never carry deployment facts. Two deliberate choices:
  //  - \`allowHosts\`, built above: no session gets open egress by default.
  //  - \`secretNames\` approves the LLM API key BY NAME for guest use; the
  //    provider block below binds it to the host value. The key never lands in
  //    reports or captured evidence — it is redacted at the session boundary.
  session: { baseUrl: appUrl, allowHosts, secretNames: ["ANTHROPIC_API_KEY"] },
});

// A surface is an address space for verbs, not machinery: "smoke" only says
// that these verb modules live under that name.
const smoke = app.registerSurface(defineSurface({ id: "smoke", title: "Smoke checks" }));

// Steps that drive a browser live on the "web" SURFACE (the preset the package
// exports). The surface name is load-bearing: \`attest exec\` decides whether a
// run needs a real browser by looking for steps on this surface, so browser
// verbs parked on another surface would silently run against the simulator.
const web = app.registerSurface(webSurface);

// Drivers are discovered by directory — one addressable (surface, module) pair
// per file, keyed by filename.
app.registerDrivers({
  surface: smoke,
  root: new URL("./acceptance/drivers/smoke/", import.meta.url),
});
app.registerDrivers({
  surface: web,
  root: new URL("./acceptance/drivers/web/", import.meta.url),
});

// The BUILT-IN executors the sample drivers dispatch to. \`cli\` runs
// subprocesses through the session's supervised runner (secret redaction and
// per-call transcripts come free); \`web\` drives the real Chromium baked into
// the session image. Their implementations ship with the framework — only
// executors you author yourself need a factory file in this project
// (see the "Writing custom executors" guide in the Attest docs).
// For browser-assisted CLI flows, dispatch start / waitFor / write / waitForExit
// and keep the handle in ctx.state. Bundled drivers use type-only imports.
app.registerExecutor(cliExecutor);
// A real browser's act/extract steps are LLM-driven. The provider prefix of
// the model id selects which API-key env var Stagehand reads
// (\`anthropic/…\` → ANTHROPIC_API_KEY) — swap in your provider and model, and
// keep \`session.secretNames\`, the provider's secret binding and its API host
// in \`allowHosts\` in step. If your suite uses only deterministic browser
// actions (\`goto\`, \`click\`, \`fill\`, \`waitFor\`, \`inspect\`), omit \`model\` and
// remove \`ANTHROPIC_API_KEY\` from \`session.secretNames\` and the Shuru secret
// bindings. Remove the provider hostname \`api.anthropic.com\` from \`allowHosts\`;
// retain any host your app needs. The deterministic actions run in real Chromium
// without a model key.
app.registerExecutor(webExecutor, { model: "anthropic/claude-sonnet-5" });

${supported ? SUPPORTED_PROVIDER_BLOCK : unsupportedProviderBlock(platform)}
export default app;
`;
}

const SUPPORTED_PROVIDER_BLOCK = `// Each scenario runs inside its own Shuru microVM. The adapter is told nothing
// about this project: \`attest exec\` bundles the finalized registry and hands
// the session the resolved file list every run, so a session can never execute
// material that lags the code under test.
//
// The provider boots the \`attest-base\` image this package pins — Node plus
// the Chromium that real web scenarios drive, so a browser needs no extra
// layer. When your scenarios need more — a database client, your app's own
// dependencies — layer your own image (see scripts/session-image.sh) and
// name it:  shuruProvider({ checkpoint: "my-app", secrets: { … } })
//
// Secrets reach a session by NAME: \`session.secretNames\` above approves the
// name, and this binding resolves it from the HOST environment and scopes it
// to the hosts it may be sent to. Export ANTHROPIC_API_KEY before
// \`attest exec\`; swap the binding (env var and host) alongside the model and
// \`allowHosts\` if you use another provider.
app.useSessionProvider(
  shuruProvider({
    secrets: { ANTHROPIC_API_KEY: { env: "ANTHROPIC_API_KEY", hosts: ["api.anthropic.com"] } },
  }),
);
`;

function unsupportedProviderBlock(platform: InitPlatform): string {
  // The comment must be true of the host it lands on: on a CPU Shuru builds for,
  // /dev/kvm is the missing piece; on any other, it is not.
  const why = shuruBuildsForLinuxCpu(platform) ? " without /dev/kvm" : "";
  return `// NO session backend is registered here, deliberately. This project was
// scaffolded on ${platform.os}-${platform.arch}${why}, and the bundled Shuru backend runs each
// session in a microVM that exists only for
// ${SHURU_PLATFORM_LIMIT} — nothing else can boot one.
// Generating \`shuruProvider({})\` on this machine would type-check, install
// cleanly, and then fail on your first \`attest exec\`; this comment is the
// honest version of that.
//
// \`attest compile\` works here today. To RUN scenarios, pick one:
//
//   1. Move to a supported machine and register the bundled backend:
//        import { shuruProvider } from "@sageox/attest/backends/shuru";
//        app.useSessionProvider(shuruProvider({}));
//
//   2. Register an adapter of your own. The contract is a single type exported
//      from the package root — implement \`provision\` and hand back a session:
//        import type { SessionProvider } from "@sageox/attest";
//        app.useSessionProvider(myProvider());
//
// Until then \`attest exec\` refuses and says the same thing. The platform limit
// belongs to the ADAPTER, not to Attest (ADR-004 decision 11): installing,
// compiling and authoring all work anywhere Node.js 22.15 or newer runs.
`;
}

const PERSONAS = `---
# Synthetic personas only — invented names and addresses, never real people.
# A step's "{persona}" placeholder binds to the key; the defaults become the
# substitution vars a driver can read.
personas:
  - key: robin
    name: robin
    defaults:
      NAME: Robin Placeholder
      EMAIL: robin@example.com
---

# Personas

One member per persona key above. Add the people your scenarios speak about;
every scenario step names one of them.
`;

const SANITY_FEATURE = `Feature: Session sanity

  Scenario: Robin verifies the session runtime
    When Robin runs a sanity command
    Then Robin should see the session release
`;

const WEB_FEATURE = `Feature: App home page

  # OPT-IN, and off by default: \`@web\` is in attest.server.ts's
  # \`excludedTags\`, so compile skips this scenario until you turn it on.
  #
  # It drives a REAL browser at YOUR app, and its extract step is LLM-driven.
  # To turn it on:
  #   1. Serve your app over HTTPS and \`export APP_URL=https://…\` — its host
  #      joins the session's network allowlist. A plain-HTTP dev server
  #      (listening on 0.0.0.0, not 127.0.0.1) needs \`allowAllHosts: true\`
  #      in attest.server.ts instead: unrestricted egress for the page under
  #      test while your key is in the session. Read its comment first.
  #   2. export ANTHROPIC_API_KEY=…  (another provider: in attest.server.ts
  #      swap the model, the key name in \`session.secretNames\`, the key
  #      binding, and api.anthropic.com in \`allowHosts\`, together).
  #   3. Delete "@web" from \`excludedTags\` in attest.server.ts, then compile
  #      and exec as usual.
  # No app yet? After step 3, \`attest exec --dry-run\` runs it through the
  # deterministic simulator: no browser, no model, no network.
  @web
  Scenario: Robin opens the app's home page
    When Robin opens the app
    Then Robin should see the app's main page
`;

const SANITY_ACTION = `---
aliases:
  primary:
    - "{persona} runs a sanity command"
---

# Business Action: Run a sanity command

The prose above the fence is for humans; the fence below is what compiles. The
alias binds the Gherkin step to this call, and \`{persona}\` matches any persona
key declared in personas.md.

\`\`\`yaml runspec=primary
version: 2
source:
  kind: action
  id: run-sanity-command
operations:
  - call:
      surface: smoke
      module: session
      verb: run
    # The body is the verb's parameters. It travels to the driver, and the
    # substituted, credential-redacted copy lands in the run report — the
    # "Driver API call" panel shows it per operation.
    body:
      note: first sanity check
    assert:
      - expr: ".data.ok == true"
        check: the sanity command completed inside the session
\`\`\`
`;

const SANITY_VERIFICATION = `---
aliases:
  verification:
    - "{persona} should see the session release"
---

# Verification: Session release visible

\`\`\`yaml runspec=verification
version: 2
source:
  kind: verification
  id: session-release-visible
operations:
  - call:
      surface: smoke
      module: session
      verb: release
    assert:
      - expr: ".data.releaseVisible == true"
        check: the session image's release stamp is readable
\`\`\`
`;

const WEB_ACTION = `---
aliases:
  primary:
    - "{persona} opens the app"
---

# Business Action: Open the app

No URL here, deliberately: a business action carries USER-level intent only. The app's
address is session config (\`session.baseUrl\` in attest.server.ts), which the
driver reads as \`ctx.session.baseUrl\` — deployment facts never pass through
the corpus.

\`\`\`yaml runspec=primary
version: 2
source:
  kind: action
  id: open-the-app
operations:
  - call:
      surface: web
      module: pages
      verb: open
    assert:
      - expr: ".data.opened == true"
        check: the page navigation settled
\`\`\`
`;

const WEB_VERIFICATION = `---
aliases:
  verification:
    - "{persona} should see the app's main page"
---

# Verification: App page loaded

\`\`\`yaml runspec=verification
version: 2
source:
  kind: verification
  id: app-page-loaded
operations:
  - call:
      surface: web
      module: pages
      verb: loaded
    assert:
      - expr: ".data.loaded == true"
        check: the page rendered extractable content
\`\`\`
`;

const SESSION_DRIVER = `import type { CliRunAction, VerbContext } from "@sageox/attest";

// The driver for (surface "smoke", module "session"): one exported \`verbs\`
// object, one function per verb a RunSpec addresses. Both verbs dispatch to
// the BUILT-IN cli executor — its implementation ships with the framework.
//
// The framework import is TYPE-ONLY on purpose — this module is transpiled and
// shipped into the session, where it must load on stock Node with nothing
// installed beside it. Every runtime capability arrives through \`ctx\`.

export const verbs = {
  // A sanity check with a command every session image carries. Annotating the
  // action as CliRunAction is what types \`outcome.raw\` (exitCode, stdout, …).
  // The second parameter is the RunSpec call's \`body:\` — echoed back here so
  // the report shows the round trip.
  async run(
    ctx: VerbContext,
    body?: { note?: string },
  ): Promise<{ ok: boolean; runtime: string; note: string | null }> {
    const action: CliRunAction = {
      executor: "cli",
      kind: "run",
      payload: {
        command: "uname",
        args: ["-sm"],
        // \`null\`, never \`undefined\`, for "unset" — the payload crosses a
        // serialization boundary, so it stays wire-clean JSON.
        cwd: null,
        stdin: null,
        timeoutMs: null,
        tag: "sanity",
      },
    };
    const outcome = await ctx.dispatch(action);
    return {
      ok: outcome.status === "completed" && outcome.raw.exitCode === 0,
      runtime: outcome.raw.stdout.trim(),
      note: typeof body?.note === "string" ? body.note : null,
    };
  },

  // \`/etc/attest/base-release\` is stamped into the session image and exists
  // nowhere on a developer's host, so readable non-empty output here is proof
  // the verb executed inside the microVM rather than in the process that
  // launched it — check \`release\` in your first run report.
  async release(ctx: VerbContext): Promise<{ releaseVisible: boolean; release: string }> {
    const action: CliRunAction = {
      executor: "cli",
      kind: "run",
      payload: {
        command: "cat",
        args: ["/etc/attest/base-release"],
        cwd: null,
        stdin: null,
        timeoutMs: null,
        tag: "base-release",
      },
    };
    const outcome = await ctx.dispatch(action);
    const release = outcome.raw.stdout.trim();
    return {
      releaseVisible:
        outcome.status === "completed" && outcome.raw.exitCode === 0 && release.length > 0,
      release,
    };
  },
};
`;

const PAGES_DRIVER = `import type { VerbContext, WebAction, WebExtractRaw, WebGotoRaw } from "@sageox/attest";

// The driver for (surface "web", module "pages"): both verbs dispatch to the
// BUILT-IN web executor, which drives the Chromium inside the session (or the
// deterministic simulator under \`attest exec --dry-run\`). The "web" surface
// name matters: it is how \`attest exec\` knows this run needs a real browser.
// Framework imports are TYPE-ONLY (see session.ts for why).

export const verbs = {
  // \`goto\` is pure navigation — no LLM involved. Targets are passed to the
  // browser VERBATIM (never joined onto a base URL), so the driver builds the
  // absolute URL itself from \`ctx.session.baseUrl\` — the session config's one
  // choke point for the app's address, set in attest.server.ts. The business
  // action stays free of deployment facts.
  async open(ctx: VerbContext): Promise<{ opened: boolean; url: string }> {
    const action: WebAction = {
      executor: "web",
      kind: "goto",
      // \`label\` names this action's row in the report's Sub-actions timeline.
      payload: {
        path: new URL("/", ctx.session.baseUrl).href,
        timeoutMs: null,
        label: "Open the app",
      },
    };
    const outcome = await ctx.dispatch(action);
    const raw = outcome.raw as WebGotoRaw;
    return { opened: outcome.status === "completed" && raw.settled, url: raw.url };
  },

  // TIP — waiting for a slow page: \`goto\` already settles on network idle,
  // but when an element renders later (a cold dev server, a client-side
  // fetch), dispatch a deterministic \`waitFor\` before the act that needs it —
  // no LLM, no tokens:
  //   await ctx.dispatch({ executor: "web", kind: "waitFor", payload: {
  //     selector: "#your-element", textContains: null, timeoutMs: null,
  //     label: "Wait for the page to mount" } });

  // \`extract\` asks the configured LLM to read the live page — under
  // \`--dry-run\` the simulator returns a deterministic stub instead.
  async loaded(ctx: VerbContext): Promise<{ loaded: boolean }> {
    const action: WebAction = {
      executor: "web",
      kind: "extract",
      payload: {
        query: "the page's main heading text",
        timeoutMs: null,
        label: "Read the page's main heading",
      },
    };
    const outcome = await ctx.dispatch(action);
    const raw = outcome.raw as WebExtractRaw;
    return { loaded: outcome.status === "completed" && raw.data !== null };
  },
};

// Optional human titles: the report headlines each verb row with these and
// demotes the \`pages/open\` path to the row's hint chip.
export const verbsMeta = {
  open: { title: "Open the app" },
  loaded: { title: "Verify the page rendered" },
};
`;

function sessionImageTemplate(): string {
  return `#!/usr/bin/env bash
# Layer THIS project's session image on top of \`attest-base\`.
#
# \`attest-base\` is Attest's own artifact — Debian 13 for this machine's CPU,
# plus Node and the Chromium real web scenarios drive, nothing else. Its recipe
# ships inside the installed package
# (node_modules/@sageox/attest/scripts/attest-base/build.sh) and you run it once
# per machine. Copy nothing out of it: LAYER on top, so a framework upgrade
# re-bases your image instead of forking it (ADR-004 decision 10).
#
# Uncomment and adapt when your scenarios need more than the base ships (Node,
# plus the Chromium real web scenarios drive) — a database client, your app's
# own dependencies. A layer costs about a second and a couple of megabytes.
set -euo pipefail

# shuru checkpoint create my-app --from attest-base \\
#   --allow-net --allow-host deb.debian.org \\
#   -- sh -c 'apt-get update && apt-get install -y --no-install-recommends postgresql-client'

echo "session-image.sh: nothing to layer yet — see the commented recipe in this file." >&2
echo "Then name your checkpoint in attest.server.ts: shuruProvider({ checkpoint: \\"my-app\\" })" >&2
`;
}

function readmeTemplate(projectName: string, platform: InitPlatform, supported: boolean): string {
  // `npx` because `npm install` puts nothing on PATH. `--no-install` because
  // npm carries an unrelated package named `attest`: a plain `npx attest` in a
  // project whose install has not run fetches and executes that one.
  const runSection = supported
    ? `Commands run from the repo root with \`--app ${PROJECT_DIR}\` (the CLI checks
only the working directory for the app entry); from inside \`${PROJECT_DIR}/\` the
flag can be dropped.

\`\`\`bash
npx --no-install attest compile --app ${PROJECT_DIR}   # corpus -> compiled artifacts
npx --no-install attest exec --app ${PROJECT_DIR}      # run every scenario in a microVM
npx --no-install attest report --app ${PROJECT_DIR}    # where the last run report landed
\`\`\`

\`exec\` refuses stale artifacts (exit 3), an unrunnable harness (exit 2) and a
failed scenario (exit 4) with distinct exit codes, so a wrapper never has to
parse prose to know what happened.`
    : `\`\`\`bash
npx --no-install attest compile --app ${PROJECT_DIR}   # corpus -> compiled artifacts; works on every platform
\`\`\`

Running scenarios needs a session backend, and this machine cannot host the
bundled one — \`${PROJECT_DIR}/attest.server.ts\` says exactly why and what the
two ways forward are.`;

  // Host-specific on purpose: there is no install recipe for a platform the
  // microVM cannot run on, and no Homebrew build for Linux.
  const brewHost = platform.os === "darwin";
  const backendIntro = brewHost
    ? "needs the `shuru` binary and one base image:"
    : "needs the `shuru` binary and one base image. Homebrew publishes no Linux\nbuild, so the binary comes from upstream's install script:";
  const backendAlternative = brewHost
    ? `\nNo Homebrew on this machine? Upstream's install script does the same job:\n\n\`\`\`bash\n${SHURU_INSTALL_FALLBACK_COMMAND}\n\`\`\`\n`
    : "";
  const kvmNote =
    platform.kvm === "denied"
      ? `**Your user cannot open \`/dev/kvm\` yet**, so no session can boot, and the
image build below boots one too. Most distributions give the device to a \`kvm\`
group (\`ls -l /dev/kvm\` shows the owner here). Join it, then log out and back
in, because a group applies only to new logins:

\`\`\`bash
${SHURU_KVM_GROUP_COMMAND}
\`\`\`

The backend is registered anyway: access is a per-user fix, and
\`attest.server.ts\` is shared with everyone who clones this project.

`
      : "";
  const backendSection = supported
    ? `## 2. Get a session backend (once per machine)

${kvmNote}Scenarios run inside a [Shuru](https://github.com/superhq-ai) microVM, which
${backendIntro}

\`\`\`bash
${shuruInstallCommand(platform)}
node_modules/@sageox/attest/scripts/attest-base/build.sh
\`\`\`
${backendAlternative}
The build is idempotent (a no-op when the checkpoint already exists). The first
one downloads a Debian base and Chromium, takes a couple of minutes, and leaves
a checkpoint of about 1.2 GB that each session boots from in seconds.`
    : `## 2. Session backend — not on this machine

\`${PROJECT_DIR}/attest.server.ts\` deliberately registers **no** session backend:
this project was scaffolded on a host the bundled Shuru backend cannot run on.
Its microVM needs ${SHURU_PLATFORM_LIMIT}, so there is nothing
to \`brew install\` and no base image to build here — the app file names the two
ways forward instead (move to a supported machine, or implement the
\`SessionProvider\` contract with an adapter of your own).`;

  return `# ${projectName}

Acceptance tests for this project, written with
[Attest](https://github.com/sageox/attest): Gherkin scenarios bind to
Markdown business actions and verifications, which address TypeScript drivers,
which dispatch to executors — each scenario running in its own isolated session.

## What was generated

Everything Attest-specific lives in this directory (\`${PROJECT_DIR}/\`); the
repo root gained only \`package.json\` fields, \`.gitignore\` entries and the
agent skills.

| Path | What it is |
|---|---|
| \`attest.server.ts\` | App registration + backend. Import-time only; commands take \`--app ${PROJECT_DIR}\` from the repo root. |
| \`acceptance/personas.md\` | The people your scenarios speak about. Synthetic names only. |
| \`acceptance/features/\` | Gherkin. Two samples: a model-free cli sanity check that runs out of the box, and an opt-in web scenario (tagged \`@web\`, excluded until you turn it on; see "Turn on the web sample"). |
| \`acceptance/business-actions/\` | Step alias → a RunSpec call + assertions (the \`When\` half). |
| \`acceptance/verifications/\` | Step alias → a RunSpec call + assertions (the \`Then\` half). |
| \`acceptance/drivers/smoke/\`, \`acceptance/drivers/web/\` | The verb functions those calls address, dispatching to the BUILT-IN \`cli\` and \`web\` executors. Browser verbs live on the \`web\` surface — the name is how \`exec\` knows a run needs a real browser. |
| \`scripts/session-image.sh\` | Recipe stub for layering your own session image. |
| \`../../.claude/skills/attest/\`, \`../../.agents/skills/attest/\` | Workflow skills for coding agents (same content, two conventions). |

## 1. Install

Requires Node.js 22.15 or newer.

\`\`\`bash
npm install                    # npm
pnpm install                   # pnpm
yarn install                   # yarn
\`\`\`

Adding it to an existing project instead:

\`\`\`bash
npm add @sageox/attest
pnpm add @sageox/attest
yarn add @sageox/attest
\`\`\`

If this project already had a \`package.json\`, \`attest init\` kept it verbatim.
Install Attest with one of the commands above. If you edit \`package.json\` by
hand, add \`"@sageox/attest": "^${frameworkVersion()}"\` to your existing
\`dependencies\`.

Keep your project's current module type. Attest loads \`attest.server.ts\` as an
ES module either way. If your own \`tsc\` build includes \`tests/bdd/\`, exclude
that folder (\`"exclude": ["tests/bdd"]\`): its files are ES module code, which
Attest loads itself.

No browser install is needed on this machine: web scenarios drive a real
Chromium that ships inside the \`attest-base\` session image, so the browser
boots with the session's microVM rather than being downloaded by your package
manager.

${backendSection}

## 3. Run it

${runSection}

\`npm install\` links the \`attest\` bin into \`node_modules/.bin\` and nowhere on
PATH, so the commands run through a package runner (\`pnpm exec attest …\` and
\`yarn attest …\` are the equivalents; under Yarn Plug'n'Play there is no
\`node_modules/.bin\` at all, so \`yarn attest …\` is the only one of the three
that resolves). Keep \`--no-install\`: an unrelated package named \`attest\` is
published on npm, and without the flag \`npx\` fetches and executes that one
whenever this project's install has not run.

## 4. The two samples

**Session sanity** (\`acceptance/features/session-sanity.feature\`) runs out of
the box, with no model and no app: it dispatches \`uname\` through the built-in
\`cli\` executor, then reads \`/etc/attest/base-release\` — a file stamped into
the session image that exists nowhere on your host, so a non-empty \`release\`
in the run report is proof the scenario executed inside the microVM.

**App home page** (\`acceptance/features/app-home.feature\`) is OPT-IN. It
navigates a real browser to YOUR app and asks an LLM to read the page's main
heading, so it needs your app running and a model API key. It carries the
\`@web\` tag, which \`attest.server.ts\` lists in \`excludedTags\`, so compile
skips it until you turn it on.

### Turn on the web sample

1. **Point it at your app over HTTPS**: \`export APP_URL=https://your.app.example\`
   (below). Sessions get an egress ALLOWLIST — the model provider's API plus,
   for an HTTPS \`APP_URL\`, your app's host — because the page under test runs
   next to your model key, and open egress would let it send data, or spend
   the key, anywhere. The allowlist matches TLS SNI, so it covers HTTPS only.
   A plain-HTTP dev server (listening on \`0.0.0.0:3000\`, never
   \`127.0.0.1\`, which the VM cannot reach) works only if you replace
   \`allowHosts\` with \`allowAllHosts: true\` in \`attest.server.ts\`: a
   conscious choice of unrestricted egress, recorded as \`network.unrestricted\`
   in every run report. Until you choose, \`attest exec\` refuses the
   plain-HTTP run and names both remedies.
2. **Export the key**: \`export ANTHROPIC_API_KEY=…\`. Using another provider?
   Change four things together in \`attest.server.ts\`: the model on
   \`registerExecutor\` (its prefix picks the key env var), that key's name in
   \`session.secretNames\`, the provider's secret binding, and
   \`api.anthropic.com\` in \`allowHosts\` (replace it with the new provider's
   API host). \`attest exec\` refuses a web run whose key name is missing from
   \`session.secretNames\` or whose provider host is missing from
   \`allowHosts\`; it does not check the binding itself, so a binding naming
   the wrong variable or host fails later, at the provider.
3. **Delete \`"@web"\`** from \`excludedTags\` in \`attest.server.ts\`, then:

\`\`\`bash
npx --no-install attest compile --app ${PROJECT_DIR} && npx --no-install attest exec --app ${PROJECT_DIR}
\`\`\`

No app yet? After step 3, \`npx --no-install attest exec --app ${PROJECT_DIR} --dry-run\`
runs the same scenario through the deterministic simulator — no browser, no
model, no network. Before any VM boots, \`attest exec\` refuses a real web run
whose declared model's provider host is not allowlisted, whose key name is not approved in
\`session.secretNames\`, whose \`baseUrl\` is loopback, or that targets plain
HTTP under the allowlist, and each refusal names the line to fix.

### How the app's address is plumbed (and why)

The corpus never carries deployment facts: Gherkin says what the user wanted,
the business action says which interactions accomplish it, and neither knows a URL. The
address flows through ONE typed channel instead:

    attest.server.ts session.baseUrl → session spec → the session daemon
      → ctx.session.baseUrl, read by the driver verb

The default is DERIVED when the CLI loads \`attest.server.ts\` (host-side
code): the host's LAN IP as an sslip.io name — \`192.168.0.17\` becomes
\`http://192-168-0-17.sslip.io:3000\` — because inside the microVM,
\`localhost\` is the VM itself and can never reach a host-served app. Override
it per run without editing anything:

\`\`\`bash
APP_URL=https://staging.example.com npx --no-install attest exec --app ${PROJECT_DIR}
\`\`\`

## 5. Make it yours

1. Rewrite \`acceptance/personas.md\` with the people your product has.
2. Replace the sample features with scenarios you actually care about.
3. Point the driver verbs in \`acceptance/drivers/\` at your system, and rename
   the \`smoke\` surface to whatever address space fits (keep browser verbs on
   the \`web\` surface — the name is load-bearing).
4. The built-in \`cli\`, \`web\` and \`rest-api\` executors cover most systems
   under test; author your own with \`defineExecutor\` when they don't (the
   "Writing custom executors" guide in the Attest docs walks it end to end).
5. Layer a session image (\`scripts/session-image.sh\`) when Node alone is not
   enough, then name the checkpoint in \`attest.server.ts\`.
`;
}
