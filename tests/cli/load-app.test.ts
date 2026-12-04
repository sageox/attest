import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EXIT,
  compileCommand,
  execCommand,
  pruneCommand,
  reportCommand,
  verifyCommand,
} from "../../src/cli/commands.js";
import { APP_ENTRY_FILENAME, resolveAppPath } from "../../src/cli/load-app.js";

let sharedDir: string;
let cwd: string;

beforeEach(() => {
  sharedDir = mkdtempSync(join(tmpdir(), "attest-app-discovery-"));
  cwd = join(sharedDir, "project");
  mkdirSync(cwd);
});

afterEach(() => {
  rmSync(sharedDir, { recursive: true, force: true });
});

describe("resolveAppPath", () => {
  it("discovers an app in cwd even when an ancestor also has one", () => {
    const app = join(cwd, APP_ENTRY_FILENAME);
    writeFileSync(app, "export default {};");
    writeFileSync(join(sharedDir, APP_ENTRY_FILENAME), "export default null;");

    expect(resolveAppPath(cwd)).toBe(app);
  });

  it.each([".", "nested/work"])("does not search ancestors from %s", (subdir) => {
    writeFileSync(join(sharedDir, APP_ENTRY_FILENAME), "export default null;");
    const workingDir = join(cwd, subdir);
    mkdirSync(workingDir, { recursive: true });

    expect(() => resolveAppPath(workingDir)).toThrow("parent directories are not searched");
  });

  it("does not treat project markers in a shared ancestor as trusted context", () => {
    mkdirSync(join(sharedDir, ".git"));
    writeFileSync(join(sharedDir, "package.json"), "{}");
    writeFileSync(join(sharedDir, APP_ENTRY_FILENAME), "export default null;");

    expect(() => resolveAppPath(cwd)).toThrow("--app <path>");
  });

  it("requires --app when invoked below the app directory", () => {
    const app = join(cwd, APP_ENTRY_FILENAME);
    writeFileSync(app, "export default {};");
    const nested = join(cwd, "nested");
    mkdirSync(nested);

    expect(() => resolveAppPath(nested)).toThrow("--app <path>");
    expect(resolveAppPath(nested, "..")).toBe(app);
  });

  it("preserves explicit relative and absolute file/directory paths outside cwd", () => {
    const app = join(sharedDir, APP_ENTRY_FILENAME);
    writeFileSync(app, "export default {};");
    writeFileSync(join(cwd, APP_ENTRY_FILENAME), "export default null;");

    for (const explicit of ["..", join("..", APP_ENTRY_FILENAME), sharedDir, app]) {
      expect(resolveAppPath(cwd, explicit)).toBe(app);
    }
  });

  it("preserves explicit custom filenames and missing-path errors", () => {
    const app = join(cwd, "custom.ts");
    writeFileSync(app, "export default {};");

    expect(resolveAppPath(cwd, "custom.ts")).toBe(app);
    expect(() => resolveAppPath(cwd, "missing.ts")).toThrow(
      `--app path ${join(cwd, "missing.ts")} does not exist`,
    );
    expect(() => resolveAppPath(cwd, ".")).toThrow(
      `--app path ${join(cwd, APP_ENTRY_FILENAME)} does not exist`,
    );
  });
});

describe("commands refuse ancestor apps before import", () => {
  it.each([
    ["compile", compileCommand],
    ["verify", verifyCommand],
    ["exec", execCommand],
    ["prune", pruneCommand],
    ["report", reportCommand],
  ] as const)("%s fails closed without executing the ancestor module", async (name, command) => {
    const marker = join(sharedDir, "executed");
    writeFileSync(
      join(sharedDir, APP_ENTRY_FILENAME),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "executed");
export default null;
`,
    );
    const stderr: string[] = [];
    const result = await command({
      cwd,
      vars: {},
      dryRun: true,
      stdout: () => {},
      stderr: (text) => stderr.push(text),
    });

    expect(result).toBe(EXIT.INFRA);
    expect(stderr.join("")).toContain(`attest ${name}: no ${APP_ENTRY_FILENAME} found in ${cwd}`);
    expect(stderr.join("")).toContain("--app <path>");
    expect(existsSync(marker)).toBe(false);
  });
});
