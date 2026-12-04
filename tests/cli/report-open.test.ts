import { ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CommandOptions, EXIT, reportCommand } from "../../src/cli/commands.js";
import { stageSyntheticRun } from "../helpers/synthetic-run.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));

const nativePlatform = process.platform;
const originalCwd = process.cwd();
const hostSystemRoot = process.env.SystemRoot;
let root: string;
let runDir: string;
let pagePath: string;
let child: ChildProcess;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "attest-report-open-"));
  // The filesystem path, not the JSON runId, supplies the shell metacharacters.
  runDir = stageSyntheticRun(
    join(root, "artifact&echo.ATTEST_INJECTED&'$(echo.ATTEST_INJECTED)^%!"),
    {
      runId: "run_open",
      scenarios: 1,
      shotsPerScenario: 0,
    },
  );
  pagePath = join(runDir, "report", "index.html");
  // The artifact plants its own opener where a bare-name lookup looks first:
  // libuv on Windows searches the current directory before PATH.
  writeFileSync(join(runDir, "powershell.exe"), "artifact-supplied executable");
  process.chdir(runDir);
  vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
  child = new ChildProcess();
  vi.spyOn(child, "unref").mockImplementation(() => {});
  vi.mocked(spawn).mockReturnValue(child);
  // Exercise the Windows branch on every CI host, with no real browser launch.
  Object.defineProperty(process, "platform", { value: "win32" });
});

afterEach(() => {
  Object.defineProperty(process, "platform", { value: nativePlatform });
  process.chdir(originalCwd);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(spawn).mockReset();
  rmSync(root, { recursive: true, force: true });
});

async function report(options: Pick<CommandOptions, "open" | "interactive" | "html"> = {}) {
  let stdout = "";
  let stderr = "";
  const code = await reportCommand({
    cwd: root,
    run: runDir,
    vars: {},
    dryRun: false,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    ...options,
  });
  return { code, stdout, stderr };
}

const SYSTEM32 = String.raw`C:\Windows\System32`;
const SYSTEM_POWERSHELL = win32.join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe");

describe("Windows report opening", () => {
  it.each([{ interactive: true }, { interactive: false, open: true }])(
    "opens a metacharacter-bearing report path as data with system PowerShell: %j",
    async (options) => {
      const result = await report(options);
      expect(result.code).toBe(EXIT.OK);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain(`html ${pagePath}\n`);
      expect(existsSync(pagePath)).toBe(true);
      const url = pathToFileURL(pagePath).href;
      expect(url).toContain("&");
      // An absolute path in the OS directory, run from there: never a bare
      // name that the artifact's cwd or PATH could answer.
      expect(spawn).toHaveBeenCalledExactlyOnceWith(
        SYSTEM_POWERSHELL,
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", expect.any(String)],
        {
          cwd: SYSTEM32,
          detached: true,
          stdio: "ignore",
          env: { ...process.env, ATTEST_OPEN_URL: url },
        },
      );
      const args = vi.mocked(spawn).mock.calls[0]?.[1] as string[];
      // Decoding must yield a fixed program, with no path interpolated into it.
      expect(Buffer.from(args[3] ?? "", "base64").toString("utf16le")).toBe(
        "Start-Process -FilePath $env:ATTEST_OPEN_URL",
      );
      expect(child.unref).toHaveBeenCalledOnce();
    },
  );

  it("prints the page without spawning an opener in noninteractive use", async () => {
    const result = await report({ interactive: false });
    expect(result.code).toBe(EXIT.OK);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`html ${pagePath}\n`);
    expect(existsSync(pagePath)).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not write or open a page for --no-html, even in a terminal", async () => {
    const result = await report({ interactive: true, html: false });
    expect(result.code).toBe(EXIT.OK);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("scenarios 1/1 passed\n");
    expect(existsSync(pagePath)).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("keeps opening best-effort when PowerShell is unavailable", async () => {
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new Error("spawn powershell.exe ENOENT");
    });
    const result = await report({ open: true });
    expect(result.code).toBe(EXIT.OK);
    expect(result.stderr).toBe(
      "attest report: could not open the report (spawn powershell.exe ENOENT)\n",
    );
    expect(existsSync(pagePath)).toBe(true);
  });

  it.each([
    ["darwin", "open"],
    ["linux", "xdg-open"],
  ])("keeps the %s opener on PATH, which never searches the cwd", async (platform, opener) => {
    Object.defineProperty(process, "platform", { value: platform });
    expect((await report({ open: true })).code).toBe(EXIT.OK);
    expect(spawn).toHaveBeenCalledExactlyOnceWith(opener, [pathToFileURL(pagePath).href], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
  });

  it.skipIf(nativePlatform !== "win32")(
    "passes the literal URL through real PowerShell without executing injected commands",
    async () => {
      // The real interpreter: use this host's own Windows directory, not the
      // fixed value the mocked cases assert against.
      vi.stubEnv("SystemRoot", hostSystemRoot);
      expect((await report({ open: true })).code).toBe(EXIT.OK);
      const [opener, args, options] = vi.mocked(spawn).mock.calls[0] as [
        string,
        string[],
        { env: NodeJS.ProcessEnv; cwd: string },
      ];
      // Intercept only the shell-API leaf to avoid opening a browser; keep the
      // real PowerShell argument decoder and parser. Any injected echo would
      // produce extra output or an error instead of this single literal URL.
      const script = `function Start-Process { param([string] $FilePath) [Console]::WriteLine($FilePath) }\n${Buffer.from(args[3] ?? "", "base64").toString("utf16le")}`;
      const opened = spawnSync(
        opener,
        [...args.slice(0, 3), Buffer.from(script, "utf16le").toString("base64")],
        {
          cwd: options.cwd,
          env: options.env,
          encoding: "utf8",
          // A local interpreter launch should be quick; bound a broken host.
          timeout: 10_000,
        },
      );
      expect(opened.error).toBeUndefined();
      expect(opened.status, opened.stderr).toBe(0);
      expect(opened.stderr).toBe("");
      expect(opened.stdout.trim()).toBe(pathToFileURL(pagePath).href);
    },
  );
});
