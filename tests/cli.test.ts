import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { main, run } from "../src/cli.js";
import { initCommand, kvmAccessAt } from "../src/cli/init.js";
import { ATTEST_VERSION } from "../src/index.js";

let writeFault: ((path: string) => boolean) | undefined;

// How much of the faulted write lands before it throws.
const FRAGMENT_BYTES = 32;

// `node:fs` with one injectable fault: the armed write leaves a truncated prefix on disk and
// then throws. Mocked because no portable arrangement of permissions or mounts produces a
// half-written file: `EACCES` and `EISDIR` both fail before the first byte.
vi.mock("node:fs", async (importActual) => {
  const actual = await importActual<typeof import("node:fs")>();
  const fail = (): never => {
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  };
  const writeFileSync: typeof actual.writeFileSync = (path, data, options) => {
    if (!writeFault?.(String(path))) return actual.writeFileSync(path, data, options);
    actual.writeFileSync(path, String(data).slice(0, FRAGMENT_BYTES));
    return fail();
  };
  // Intercepted as well as `writeFileSync`, so an in-place `appendFileSync` of `.gitignore`
  // is still faulted.
  const appendFileSync: typeof actual.appendFileSync = (path, data, options) => {
    if (!writeFault?.(String(path))) return actual.appendFileSync(path, data, options);
    actual.appendFileSync(path, String(data).slice(0, FRAGMENT_BYTES));
    return fail();
  };
  // The default export carries the same faulted functions, so `import fs from "node:fs"` in the
  // code under test does not silence the fault.
  const faulted = { ...actual, writeFileSync, appendFileSync };
  return { ...faulted, default: faulted };
});

// Strict on purpose: a field added to or removed from the template fails this parse.
const GeneratedPackageJsonSchema = z.strictObject({
  name: z.string(),
  version: z.string(),
  private: z.literal(true),
  type: z.literal("module"),
  dependencies: z.record(z.string(), z.string()),
});

let stdout: string;
let stderr: string;

beforeEach(() => {
  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the CLI prints data, never terminal control sequences", () => {
  // Printed raw, a terminal acts on these: OSC 52 writes the clipboard, and erase-line
  // plus cursor-up can overwrite a failure so a red run reads green.
  const hostile = "x\u001b]52;c;cHduZWQ=\u0007\u001b[2K\u001b[1A\u009bINJ";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
  const TERMINAL_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

  it("escapesControlSequencesInAnArgumentEchoedBackByTheParser", async () => {
    expect(await main(["exec", "--serve-port", hostile])).toBe(1);
    expect(stderr).not.toMatch(TERMINAL_CONTROL);
    expect(stderr).toContain("\\x1b]52;c;cHduZWQ=\\x07\\x1b[2K\\x1b[1A\\x9bINJ");
  });

  it("escapesControlSequencesInACommandsOwnErrorText", async () => {
    await main(["report", `/nonexistent/${hostile}`]);
    expect(stderr).toContain("/nonexistent/x\\x1b]52;");
    expect(stderr).not.toMatch(TERMINAL_CONTROL);
  });
});

describe("cli run() exit-code and output contract", () => {
  it("returns 0 and prints the package version for --version (and -v)", () => {
    expect(run(["--version"])).toBe(0);
    expect(stdout).toBe(`${ATTEST_VERSION}\n`);
    expect(run(["-v"])).toBe(0);
    expect(stderr).toBe("");
  });

  it("returns 0 and prints usage for --help (and -h)", () => {
    expect(run(["--help"])).toBe(0);
    expect(stdout).toContain("Usage:");
    expect(stdout).toContain("attest");
    expect(run(["-h"])).toBe(0);
    expect(stderr).toBe("");
  });

  it("returns 0 and prints usage for no args", () => {
    expect(run([])).toBe(0);
    expect(stdout).toContain("Usage:");
  });

  it("returns 1 and writes a diagnostic to stderr for an unknown option", () => {
    expect(run(["--frob"])).toBe(1);
    expect(stderr).toContain("attest:");
    expect(stderr.endsWith("Run 'attest --help' for usage.\n")).toBe(true);
    expect(stdout).toBe("");
  });

  it("points at --help for an unknown option after a command, too", () => {
    expect(run(["compile", "--frob"])).toBe(1);
    expect(stderr).toContain("--frob");
    expect(stderr.endsWith("Run 'attest --help' for usage.\n")).toBe(true);
    expect(stdout).toBe("");
  });

  it("returns 1 and names the unknown command with a help pointer on stderr", () => {
    expect(run(["frob"])).toBe(1);
    expect(stderr).toContain("unknown command 'frob'");
    expect(stderr).toContain("--help");
    expect(stdout).toBe("");
  });

  it("helpDocumentsInitAndItsRefusal: the scaffold command is in the command list", () => {
    expect(run(["--help"])).toBe(0);
    expect(stdout).toContain("attest init [dir]");
    expect(stdout).toContain("Scaffold a runnable project");
    expect(stdout).toContain("overwrite an existing attest.server.ts");
  });
});

describe("attest init argument handling", () => {
  // These run in-process safely because the guard fires before dispatch: no command body
  // executes and nothing is written to disk.
  it("initTakesExactlyOneOperand: a second directory is still a usage error", async () => {
    expect(await main(["init", "a", "b"])).toBe(1);
    expect(stderr).toContain("unexpected argument 'b'");
    expect(existsSync(join(process.cwd(), "a"))).toBe(false);
  });

  it("relaxingTheGuardForInitLeftEveryOtherCommandStrict: compile still rejects an operand", async () => {
    expect(await main(["compile", "x"])).toBe(1);
    expect(stderr).toContain("unexpected argument 'x'");
  });

  it("initRejectsUnknownFlags: strict parsing is unchanged for the new command", async () => {
    expect(await main(["init", "--frob"])).toBe(1);
    expect(stderr).toContain("attest:");
  });
});

describe("attest exec selection arguments", () => {
  it('execRejectsABlankTag: --tag "" is a usage error, not a zero-match run', async () => {
    expect(await main(["exec", "--tag", ""])).toBe(1);
    expect(stderr).toContain("--tag expects a non-empty value");
  });

  it('execRejectsABlankScenarioName: --scenario "  " is a usage error too', async () => {
    expect(await main(["exec", "--scenario", "  "])).toBe(1);
    expect(stderr).toContain("--scenario expects a non-empty value");
  });

  it("selectorsAreExecOnly: --tag / --scenario on another command are usage errors, not silently ignored", async () => {
    // Exit 1, not 2: without the guard these fall through to the command, which fails on the
    // missing app (2) or, in a project, runs.
    expect(await main(["compile", "--tag", "smoke"])).toBe(1);
    expect(stderr).toContain("--tag is an exec option; 'compile' does not read it");
    stderr = "";
    expect(await main(["report", "--scenario", "Casey posts a greeting"])).toBe(1);
    expect(stderr).toContain("--scenario is an exec option");
    stderr = "";
    expect(await main(["verify", "--tag", "@smoke"])).toBe(1);
    expect(stderr).toContain("--tag is an exec option");
  });

  it.each([
    [
      ["compile", "--base-url", "http://x"],
      "--base-url is an exec option; 'compile' does not read it",
    ],
    [["compile", "--sessions", "3"], "--sessions is an exec option; 'compile' does not read it"],
    [["compile", "--var", "A=b"], "--var is an exec option; 'compile' does not read it"],
    [["verify", "--dry-run"], "--dry-run is an exec option; 'verify' does not read it"],
    [["verify", "--strict"], "--strict is a compile option; 'verify' does not read it"],
    [["report", "--serve"], "--serve is an exec option; 'report' does not read it"],
    [
      ["prune", "--runs-root", "runs"],
      "--runs-root is an exec, report and export option; 'prune' does not read it",
    ],
    [["exec", "--no-html"], "--no-html is a report option; 'exec' does not read it"],
  ])(
    "flagsAreScopedToTheirCommand: %j is a usage error naming the owning command",
    async (argv, line) => {
      expect(await main(argv)).toBe(1);
      expect(stderr).toBe(`attest: ${line}\nRun 'attest --help' for usage.\n`);
    },
  );

  it("flagsAreScopedToTheirCommand: init refuses --app and writes nothing", async () => {
    // A temp target: init writes a project, so a regression that let the flag through would
    // scaffold into the directory it names.
    const target = join(mkdtempSync(join(tmpdir(), "attest-flag-scope-")), "project");
    try {
      expect(await main(["init", target, "--app", "x"])).toBe(1);
      expect(stderr).toBe(
        "attest: --app is a compile, verify, exec, report, export and prune option; 'init' does not read it\nRun 'attest --help' for usage.\n",
      );
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(dirname(target), { recursive: true, force: true });
    }
  });

  it("helpDocumentsTheSelectionSurface: positional scopes, --tag and --scenario are in --help", async () => {
    expect(await main(["exec", "--help"])).toBe(0);
    expect(stdout).toContain("attest exec [<feature>|<glob>|<dir>]...");
    expect(stdout).toContain("--tag <tag>");
    expect(stdout).toContain("--scenario <name>");
    expect(stdout).toContain("finish with one unfiltered run");
  });
});

/** Asserted as the exact line so it stays copy-pasteable. */
const KVM_GROUP_COMMAND = 'sudo usermod -aG kvm "$USER"';

describe("attest init: what this user meets opening /dev/kvm", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "attest-kvm-probe-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("answersMissingWhenTheDeviceDoesNotExist", () => {
    expect(kvmAccessAt(join(dir, "kvm"))).toBe("missing");
  });

  it("answersUsableWhenThisUserCanReadAndWriteIt", () => {
    writeFileSync(join(dir, "kvm"), "");
    chmodSync(join(dir, "kvm"), 0o600);
    expect(kvmAccessAt(join(dir, "kvm"))).toBe("usable");
  });

  // Root passes access(2) whatever the mode, so the denied case needs a non-root user.
  it.skipIf(process.getuid?.() === 0)(
    "answersDeniedWhenTheDeviceExistsButThisUserCannotOpenIt",
    () => {
      writeFileSync(join(dir, "kvm"), "");
      chmodSync(join(dir, "kvm"), 0o400);
      expect(kvmAccessAt(join(dir, "kvm"))).toBe("denied");
    },
  );
});

describe("attest init scaffold emission", () => {
  let projectDir: string;
  let out: string;
  let err: string;

  function opts(): Parameters<typeof initCommand>[0] {
    return {
      cwd: projectDir,
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    };
  }

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "attest-init-"));
    out = "";
    err = "";
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("initOnASupportedPlatformEmitsAWorkingBackendCall: no scaffold ships an unrunnable project", async () => {
    expect(await initCommand(opts(), { platform: { os: "darwin", arch: "arm64" } })).toBe(0);
    const app = readFileSync(join(projectDir, "tests", "bdd", "attest.server.ts"), "utf8");
    expect(app).toContain('import { shuruProvider } from "@sageox/attest/backends/shuru";');
    expect(app).toContain("app.useSessionProvider(shuruProvider({}));");
    // Parsed strictly: losing `private: true` from the template would make every scaffolded
    // project publishable.
    const pkg = GeneratedPackageJsonSchema.parse(
      JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8")),
    );
    expect(pkg.name).toMatch(/^attest-init-/);
    expect(pkg.private).toBe(true);
    expect(pkg.dependencies["@sageox/attest"]).toBe(`^${ATTEST_VERSION}`);
    expect(pkg.type).toBe("module");
    expect(out).toContain("\n  1. npm install\n");
    expect(out).toContain("brew tap superhq-ai/tap && brew install superhq-ai/tap/shuru");
    expect(out).not.toContain("ANTHROPIC_API_KEY");
    expect(out).toContain("the web sample is opt-in");
  });

  it("scaffoldedStepDefinitionsCarryOnlyAliases: no front-matter key the compiler ignores", async () => {
    expect(await initCommand(opts(), { platform: { os: "darwin", arch: "arm64" } })).toBe(0);
    const frontMatter = z.strictObject({
      aliases: z.record(z.string(), z.array(z.string()).min(1)),
    });
    for (const rel of [
      "business-actions/run-sanity-command.md",
      "business-actions/open-the-app.md",
      "verifications/session-release-visible.md",
      "verifications/app-page-loaded.md",
    ]) {
      const text = readFileSync(join(projectDir, "tests", "bdd", "acceptance", rel), "utf8");
      const block = /^---\n([\s\S]*?)\n---\n/.exec(text);
      expect(block, `${rel} has no front matter`).not.toBeNull();
      const parsed = frontMatter.safeParse(parseYaml(block?.[1] ?? ""));
      expect(parsed.success, `${rel}: ${parsed.error?.message}`).toBe(true);
    }
  });

  it("initEmitsTheWholeSampleCorpusInventory: both scenarios, their L2 halves, both drivers", async () => {
    expect(await initCommand(opts(), { platform: { os: "darwin", arch: "arm64" } })).toBe(0);
    const scaffolded = [
      "attest.server.ts",
      "README.md",
      "scripts/session-image.sh",
      "acceptance/personas.md",
      "acceptance/features/session-sanity.feature",
      "acceptance/features/app-home.feature",
      "acceptance/business-actions/run-sanity-command.md",
      "acceptance/business-actions/open-the-app.md",
      "acceptance/verifications/session-release-visible.md",
      "acceptance/verifications/app-page-loaded.md",
      "acceptance/drivers/smoke/session.ts",
      "acceptance/drivers/web/pages.ts",
    ];
    for (const rel of scaffolded) {
      expect(existsSync(join(projectDir, "tests", "bdd", rel)), `missing ${rel}`).toBe(true);
    }
    const appTs = readFileSync(join(projectDir, "tests", "bdd", "attest.server.ts"), "utf8");
    expect(appTs).toContain('excludedTags: ["@wip", "@web"]');
    expect(
      readFileSync(
        join(projectDir, "tests", "bdd", "acceptance", "features", "app-home.feature"),
        "utf8",
      ),
    ).toContain("  @web\n  Scenario: Robin opens the app's home page");
    // A model, an approved key name or a provider host in executable code would
    // make the first real web run demand a key (issue #53); the opt-in recipe
    // lives in comments only.
    const appCode = appTs
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    expect(appCode).toContain("app.registerExecutor(webExecutor);");
    expect(appCode).toContain("session: { baseUrl: appUrl, allowHosts },");
    expect(appCode).toContain("const allowHosts: string[] = [];");
    expect(appCode).not.toMatch(/model|secretNames|ANTHROPIC|api\.anthropic\.com/);
    expect(appTs).toContain('model: "anthropic/claude-sonnet-5"');
    const pagesDriver = readFileSync(
      join(projectDir, "tests", "bdd", "acceptance", "drivers", "web", "pages.ts"),
      "utf8",
    );
    expect(pagesDriver).not.toMatch(/kind: "(act|extract)"/);
    expect(appTs).not.toMatch(/^[^/]*allowAllHosts: true/m);
    expect(appTs).toContain("baseUrl: appUrl");
    expect(appTs).toContain('process.env.APP_URL ?? `http://${lanHostname() ?? "localhost"}:3000`');
    expect(
      readFileSync(join(projectDir, "tests", "bdd", "acceptance", "personas.md"), "utf8"),
    ).not.toContain("APP_URL");
    expect(
      readFileSync(
        join(projectDir, "tests", "bdd", "acceptance", "drivers", "web", "pages.ts"),
        "utf8",
      ),
    ).toContain("ctx.session.baseUrl");
  });

  it("initOnAnUnsupportedPlatformEmitsAnHonestCommentInsteadOfACallThatCannotRun", async () => {
    expect(await initCommand(opts(), { platform: { os: "win32", arch: "x64" } })).toBe(0);
    const app = readFileSync(join(projectDir, "tests", "bdd", "attest.server.ts"), "utf8");
    // The emission shows both calls inside a comment block, so only the executable lines are checked.
    const code = app
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    expect(code).not.toContain("useSessionProvider");
    expect(code).not.toContain("shuruProvider");
    expect(app).toContain("win32-x64");
    expect(app).toContain("SessionProvider");
    expect(app).toContain("ADR-004 decision 11");
    expect(app).toContain("`attest compile` works here today");
    expect(out).not.toContain("brew install superhq-ai/tap/shuru");
    expect(out).not.toContain("attest-base/build.sh");
    const readme = readFileSync(join(projectDir, "tests", "bdd", "README.md"), "utf8");
    expect(readme).not.toContain("brew install superhq-ai/tap/shuru");
    expect(readme).not.toContain("attest-base/build.sh");
    expect(readme).toContain("registers **no** session backend");
  });

  it("initOnArm64LinuxWithoutKvmTellsTheTruthToo: the microVM needs more than an ARM cpu", async () => {
    expect(
      await initCommand(opts(), { platform: { os: "linux", arch: "arm64", kvm: "missing" } }),
    ).toBe(0);
    const app = readFileSync(join(projectDir, "tests", "bdd", "attest.server.ts"), "utf8");
    const code = app
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    expect(code).not.toContain("useSessionProvider");
    expect(app).toContain("linux-arm64 without /dev/kvm");
  });

  it("initOnArm64LinuxWithKvmRegistersTheBundledBackend: the supported half of that gate", async () => {
    expect(
      await initCommand(opts(), { platform: { os: "linux", arch: "arm64", kvm: "usable" } }),
    ).toBe(0);
    expect(readFileSync(join(projectDir, "tests", "bdd", "attest.server.ts"), "utf8")).toContain(
      "app.useSessionProvider(",
    );

    // Homebrew publishes no ARM64 Linux build, so a `brew install` line here would fail.
    const install = "curl -fsSL https://raw.githubusercontent.com/superhq-ai/shuru/main/install.sh";
    expect(out).toContain(install);
    expect(out).not.toContain("brew install superhq-ai/tap/shuru");
    const readme = readFileSync(join(projectDir, "tests", "bdd", "README.md"), "utf8");
    expect(readme).toContain(install);
    expect(readme).not.toContain("brew install superhq-ai/tap/shuru");
    expect(readme).toContain("node_modules/@sageox/attest/scripts/attest-base/build.sh");
  });

  it("initOnX64LinuxWithKvmRegistersTheBundledBackend: Shuru builds for both Linux CPUs", async () => {
    expect(
      await initCommand(opts(), { platform: { os: "linux", arch: "x64", kvm: "usable" } }),
    ).toBe(0);
    expect(readFileSync(join(projectDir, "tests", "bdd", "attest.server.ts"), "utf8")).toContain(
      "app.useSessionProvider(",
    );

    const install = "curl -fsSL https://raw.githubusercontent.com/superhq-ai/shuru/main/install.sh";
    expect(out).toContain(install);
    expect(out).not.toContain("brew install superhq-ai/tap/shuru");
    const readme = readFileSync(join(projectDir, "tests", "bdd", "README.md"), "utf8");
    expect(readme).toContain(install);
    expect(readme).not.toContain("brew install superhq-ai/tap/shuru");
    expect(readme).toContain("node_modules/@sageox/attest/scripts/attest-base/build.sh");
    // A user who can open /dev/kvm is not sent to fix access they already have.
    expect(out).not.toContain(KVM_GROUP_COMMAND);
    expect(readme).not.toContain(KVM_GROUP_COMMAND);
  });

  it.each(["arm64", "x64"])(
    "initWhereThisUserCannotOpenKvmRegistersShuruAndPutsTheAccessFixFirst (%s)",
    async (arch) => {
      expect(await initCommand(opts(), { platform: { os: "linux", arch, kvm: "denied" } })).toBe(0);
      // The project file is shared, so the backend is registered for this host anyway.
      expect(readFileSync(join(projectDir, "tests", "bdd", "attest.server.ts"), "utf8")).toContain(
        "app.useSessionProvider(",
      );

      expect(out).toContain("your user cannot open /dev/kvm yet");
      expect(out).toContain(`2. ${KVM_GROUP_COMMAND}   # then log out and back in`);
      // The image build boots a VM, so the fix must come before it.
      expect(out.indexOf(KVM_GROUP_COMMAND)).toBeLessThan(out.indexOf("attest-base/build.sh"));
      expect(out).toContain("3. curl -fsSL https://raw.githubusercontent.com/superhq-ai/shuru");

      const readme = readFileSync(join(projectDir, "tests", "bdd", "README.md"), "utf8");
      expect(readme).toContain("**Your user cannot open `/dev/kvm` yet**");
      expect(readme).toContain(KVM_GROUP_COMMAND);
      expect(readme.indexOf(KVM_GROUP_COMMAND)).toBeLessThan(
        readme.indexOf("attest-base/build.sh"),
      );
    },
  );

  it("initOnX64LinuxWithoutKvmNamesKvmAsTheMissingPiece", async () => {
    expect(
      await initCommand(opts(), { platform: { os: "linux", arch: "x64", kvm: "missing" } }),
    ).toBe(0);
    const app = readFileSync(join(projectDir, "tests", "bdd", "attest.server.ts"), "utf8");
    const code = app
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    expect(code).not.toContain("useSessionProvider");
    expect(app).toContain("linux-x64 without /dev/kvm");
  });

  it("initOnAnIntelMacStaysUnsupported: Shuru's macOS build is Apple Silicon only", async () => {
    expect(await initCommand(opts(), { platform: { os: "darwin", arch: "x64" } })).toBe(0);
    const app = readFileSync(join(projectDir, "tests", "bdd", "attest.server.ts"), "utf8");
    const code = app
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    expect(code).not.toContain("useSessionProvider");
    expect(app).toContain("scaffolded on darwin-x64,");
    expect(out).not.toContain("brew install superhq-ai/tap/shuru");
  });

  it("initOnLinuxWithKvmButACpuShuruDoesNotBuildForStaysUnsupported", async () => {
    expect(
      await initCommand(opts(), { platform: { os: "linux", arch: "riscv64", kvm: "usable" } }),
    ).toBe(0);
    const app = readFileSync(join(projectDir, "tests", "bdd", "attest.server.ts"), "utf8");
    const code = app
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    expect(code).not.toContain("useSessionProvider");
    // /dev/kvm is present, so naming it as the missing piece would send the user the wrong way.
    expect(app).toContain("scaffolded on linux-riscv64,");
  });

  it("initRefusesToClobberAnExistingProject: exit 2, and the existing app file is untouched", async () => {
    const appPath = join(projectDir, "tests", "bdd", "attest.server.ts");
    mkdirSync(join(projectDir, "tests", "bdd"), { recursive: true });
    writeFileSync(appPath, "// hand-written registrations\n");

    expect(await initCommand(opts())).toBe(2);
    expect(err).toContain("attest init:");
    expect(err).toContain("refusing to overwrite");
    expect(readFileSync(appPath, "utf8")).toBe("// hand-written registrations\n");
    expect(existsSync(join(projectDir, "tests", "bdd", "acceptance"))).toBe(false);
    expect(out).toBe("");
  });

  it("initRefusesWhenARootLevelAppEntryExists: pre-nested-layout projects are recognized", async () => {
    const appPath = join(projectDir, "attest.server.ts");
    writeFileSync(appPath, "// a pre-tests/bdd project\n");

    expect(await initCommand(opts())).toBe(2);
    expect(err).toContain("refusing to overwrite");
    expect(readFileSync(appPath, "utf8")).toBe("// a pre-tests/bdd project\n");
    expect(existsSync(join(projectDir, "tests"))).toBe(false);
    expect(out).toBe("");
  });

  it("initRefusesBelowAnAncestorAppEntry: no second app under an existing project", async () => {
    writeFileSync(join(projectDir, "attest.server.ts"), "// the ancestor project\n");

    expect(await initCommand(opts(), { target: "packages/api" })).toBe(2);
    expect(err).toContain("refusing to overwrite");
    expect(err).toContain(join(projectDir, "attest.server.ts"));
    expect(existsSync(join(projectDir, "packages"))).toBe(false);
    expect(out).toBe("");
  });

  it("initPrintsPackageJsonAdditionsInsteadOfRewritingOne: the user's manifest stays theirs", async () => {
    const manifest = '{\n  "name": "existing",\n  "scripts": { "build": "tsc" }\n}\n';
    writeFileSync(join(projectDir, "package.json"), manifest);

    expect(await initCommand(opts(), { platform: { os: "darwin", arch: "arm64" } })).toBe(0);
    expect(readFileSync(join(projectDir, "package.json"), "utf8")).toBe(manifest);
    // `npm install` against a kept manifest installs everything except Attest,
    // and the next step then fails on a missing node_modules/@sageox/attest.
    expect(out).toContain("\n  1. npm add @sageox/attest\n");
    expect(out).not.toContain("npm install");
    expect(err).toContain("was NOT modified");
    expect(err).toContain(`"@sageox/attest": "^${ATTEST_VERSION}"`);
    expect(err).toContain("Keep your project's current module type.");
    expect(err).not.toContain('"type": "module"');
    expect(err).toContain("exclude that folder");
    expect(err).not.toContain("Run these from the project");
    expect(err).not.toContain("onlyBuiltDependencies");

    const readme = readFileSync(join(projectDir, "tests", "bdd", "README.md"), "utf8");
    expect(readme).toContain("Keep your project's current module type.");
    expect(readme).not.toContain('"type": "module"');
    expect(readme).toContain(`"@sageox/attest": "^${ATTEST_VERSION}"`);
    expect(readme).not.toContain("onlyBuiltDependencies");
    expect(readme).toContain("ships inside the `attest-base` session image");
  });

  it("initNamesTheProjectToInstallInWhenTheTargetIsElsewhere: the commands reach the right manifest", async () => {
    mkdirSync(join(projectDir, "service"));
    writeFileSync(join(projectDir, "service", "package.json"), '{ "name": "service" }\n');

    expect(
      await initCommand(opts(), { target: "service", platform: { os: "darwin", arch: "arm64" } }),
    ).toBe(0);
    expect(err).toContain("The project is service/: run these there.");
    expect(err.indexOf("The project is service/")).toBeLessThan(
      err.indexOf("npm add @sageox/attest"),
    );
    expect(err).not.toContain("cd service");
  });

  it("initCopiesTheCanonicalSkillsIntoBothStandardPaths: one source, two conventions", async () => {
    expect(await initCommand(opts())).toBe(0);
    const claude = join(projectDir, ".claude", "skills", "attest", "SKILL.md");
    const agents = join(projectDir, ".agents", "skills", "attest", "SKILL.md");
    expect(existsSync(claude)).toBe(true);
    expect(readFileSync(agents, "utf8")).toBe(readFileSync(claude, "utf8"));
  });

  it("initEmitsTheLayeringRecipeNotACopyOfTheBaseImageRecipe (ADR-004 D10)", async () => {
    // Pinned to a supported host: the base-image step is emitted only where it can run, so the
    // host this suite executes on must not decide what the README says.
    expect(await initCommand(opts(), { platform: { os: "darwin", arch: "arm64" } })).toBe(0);
    const script = readFileSync(
      join(projectDir, "tests", "bdd", "scripts", "session-image.sh"),
      "utf8",
    );
    expect(script).toContain("shuru checkpoint create my-app --from attest-base");
    expect(script).not.toContain("provision.sh");
    expect(existsSync(join(projectDir, "tests", "bdd", "scripts", "build.sh"))).toBe(false);
    const readme = readFileSync(join(projectDir, "tests", "bdd", "README.md"), "utf8");
    expect(readme).toContain("node_modules/@sageox/attest/scripts/attest-base/build.sh");
    expect(readme).toContain("pnpm add @sageox/attest");
    expect(readme).toContain("yarn add @sageox/attest");
    expect(readme).not.toContain("npm.pkg.github.com");
    expect(readme).not.toContain("GITHUB_TOKEN");
    expect(readme).toContain("npx --no-install attest compile");
    expect(readme).not.toMatch(/^attest (compile|exec|report)/m);
    // npm's public registry carries an unrelated package named `attest`, so `npx attest` without a
    // local install would download and run it. `--no-install` makes the missing bin an error.
    expect(readme).not.toMatch(/\bnpx attest\b/);
    expect(out).toContain("npx --no-install attest compile");
    expect(out).not.toMatch(/\bnpx attest\b/);
  });

  it("initQuotesTheDirectoryOperandItPrintsBack: a target with a space stays runnable", async () => {
    expect(await initCommand(opts(), { target: "hello attest" })).toBe(0);
    expect(existsSync(join(projectDir, "hello attest", "tests", "bdd", "attest.server.ts"))).toBe(
      true,
    );
    expect(out).toContain("cd 'hello attest' && npm install");
  });

  it("initIgnoresGeneratedTrees: run evidence and compiled artifacts never reach git", async () => {
    expect(await initCommand(opts())).toBe(0);
    expect(readFileSync(join(projectDir, ".gitignore"), "utf8")).toContain(".attest/");

    writeFileSync(join(projectDir, ".gitignore"), "node_modules/\n");
    rmSync(join(projectDir, "tests", "bdd", "attest.server.ts"));
    out = "";
    expect(await initCommand(opts())).toBe(0);
    const gitignore = readFileSync(join(projectDir, ".gitignore"), "utf8");
    expect(gitignore).toContain("node_modules/");
    expect(gitignore).toContain("tests/bdd/acceptance/compiled/");
    expect(out).toContain("updated .gitignore");
  });

  it("initAppendsMissingIgnoresWithoutRepeatingTheHeader: one explanation, not one per run", async () => {
    const banner =
      "# Attest: dependencies, run evidence and compiled artifacts are generated, never committed.";
    writeFileSync(join(projectDir, ".gitignore"), `${banner}\nnode_modules/\n.attest/\n`);

    expect(await initCommand(opts())).toBe(0);
    const gitignore = readFileSync(join(projectDir, ".gitignore"), "utf8");
    expect(gitignore.split(banner).length - 1).toBe(1);
    expect(gitignore).toContain("tests/bdd/acceptance/compiled/");
    expect(out).toContain("updated .gitignore (added tests/bdd/acceptance/compiled/)");
  });
});

describe("attest init write atomicity under a failing write", () => {
  // The claim: a scaffold output is absent or complete, never a fragment. A truncated
  // `attest.server.ts` is a sentinel the up-front refusal reads as an existing project, and a
  // fragment of any other output is kept by the rerun's never-clobber rule.
  let projectDir: string;
  let out: string;
  let err: string;

  function opts(): Parameters<typeof initCommand>[0] {
    return {
      cwd: projectDir,
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    };
  }

  // Covers a sibling temp name as well as the path itself.
  function failWriteOf(abs: string): void {
    writeFault = (path) => path === abs || path.startsWith(`${abs}.`);
  }

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "attest-init-atomic-"));
    out = "";
    err = "";
  });

  afterEach(() => {
    writeFault = undefined;
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("aFailedSentinelWriteLeavesNoAppEntryAndNoDebris: the rerun finishes the scaffold", async () => {
    const appPath = join(projectDir, "tests", "bdd", "attest.server.ts");
    failWriteOf(appPath);

    expect(await initCommand(opts(), { platform: { os: "darwin", arch: "arm64" } })).toBe(2);
    expect(err).toContain("INCOMPLETE");
    expect(err).toContain("run `attest init` again");
    expect(existsSync(appPath)).toBe(false);
    expect(
      readdirSync(join(projectDir, "tests", "bdd")).filter((name) =>
        name.startsWith("attest.server.ts"),
      ),
    ).toEqual([]);

    writeFault = undefined;
    out = "";
    expect(await initCommand(opts(), { platform: { os: "darwin", arch: "arm64" } })).toBe(0);
    expect(out).toContain("created tests/bdd/attest.server.ts");
    expect(out).toContain("kept tests/bdd/README.md (already present)");
    const app = readFileSync(appPath, "utf8");
    expect(app).toContain("app.useSessionProvider(shuruProvider({}));");
    expect(app.endsWith("export default app;\n")).toBe(true);
  });

  it("aFailedCorpusWriteLeavesNoPartialFile: the rerun writes the file it could not finish", async () => {
    const personas = join(projectDir, "tests", "bdd", "acceptance", "personas.md");
    failWriteOf(personas);

    expect(await initCommand(opts())).toBe(2);
    expect(err).toContain("INCOMPLETE");
    expect(existsSync(personas)).toBe(false);
    expect(readdirSync(join(projectDir, "tests", "bdd", "acceptance"))).toEqual([]);
    expect(existsSync(join(projectDir, "tests", "bdd", "README.md"))).toBe(true);

    writeFault = undefined;
    out = "";
    expect(await initCommand(opts())).toBe(0);
    expect(out).toContain("created tests/bdd/acceptance/personas.md");
    expect(out).toContain("created tests/bdd/attest.server.ts");
    const written = readFileSync(personas, "utf8");
    expect(written.startsWith("---\n")).toBe(true);
    expect(written).toContain("every scenario step names one of them.");
  });

  it("aFailedGitignoreUpdateLeavesTheUsersFileByteIdentical: the one file init did not write", async () => {
    // `.gitignore` is the only output init edits rather than creates, so a partial in-place
    // write would damage content the user authored.
    const gitignore = join(projectDir, ".gitignore");
    const original = "# mine\nnode_modules/\ndist/\n";
    writeFileSync(gitignore, original);
    failWriteOf(gitignore);

    expect(await initCommand(opts())).toBe(2);
    expect(err).toContain("INCOMPLETE");
    expect(readFileSync(gitignore, "utf8")).toBe(original);
    expect(readdirSync(projectDir).filter((name) => name.startsWith(".gitignore."))).toEqual([]);

    writeFault = undefined;
    out = "";
    expect(await initCommand(opts())).toBe(0);
    expect(out).toContain("updated .gitignore");
    const updated = readFileSync(gitignore, "utf8");
    expect(updated.startsWith(original)).toBe(true);
    expect(updated).toContain(".attest/");
  });
});
