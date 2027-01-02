import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { transpileTypeScript } from "../../src/runtime/ts-transpile.js";

const SOURCE = 'import type { A } from "./a.js";\nexport const n: number = 1;\n';
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("transpileTypeScript", () => {
  let home: string;
  const saved = { ...process.env };
  const entries = () => {
    const dir = join(home, "attest", "ts-transpile-v1");
    return readdirSync(dir).map((name) => join(dir, name));
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "attest-ts-cache-"));
    process.env.XDG_CACHE_HOME = home;
    // biome-ignore lint/performance/noDelete: assigning undefined would store the string "undefined"
    delete process.env.ATTEST_NO_TRANSPILE_CACHE;
  });
  afterEach(() => {
    process.env = { ...saved };
    rmSync(home, { recursive: true, force: true });
  });

  it("elides type-only imports and writes one entry", () => {
    const output = transpileTypeScript(SOURCE, "/x/mod.ts");
    expect(output).toContain("export const n = 1;");
    expect(output).not.toContain("./a.js");
    expect(entries()).toHaveLength(1);
  });

  it("serves a warm call from the entry, not the compiler", () => {
    transpileTypeScript(SOURCE, "/x/mod.ts");
    const [entry] = entries();
    // An entry no compiler would produce: only a cache read can return it.
    const marked = "export const n = 'from-cache';\n";
    writeFileSync(entry as string, `${sha(marked)}\n${marked}`);
    expect(transpileTypeScript(SOURCE, "/x/mod.ts")).toBe(marked);
  });

  it("recompiles an entry whose bytes do not match its digest", () => {
    const compiled = transpileTypeScript(SOURCE, "/x/mod.ts");
    const [entry] = entries();
    writeFileSync(entry as string, `${sha(compiled)}\nexport const n = 'tampered';\n`);
    expect(transpileTypeScript(SOURCE, "/x/mod.ts")).toBe(compiled);
    expect(readFileSync(entry as string, "utf8")).toBe(`${sha(compiled)}\n${compiled}`);
  });

  it("keys on the source text and the extension", () => {
    transpileTypeScript(SOURCE, "/x/mod.ts");
    transpileTypeScript(`${SOURCE}export const m = 2;\n`, "/x/mod.ts");
    transpileTypeScript(SOURCE, "/x/mod.tsx");
    expect(entries()).toHaveLength(3);
  });

  it.each(["", "relative/cache"])(
    "ignores XDG_CACHE_HOME=%j: what is cached is executed, so it never lands in the project",
    (value) => {
      const project = mkdtempSync(join(tmpdir(), "attest-ts-project-"));
      const cwd = process.cwd();
      process.chdir(project);
      process.env.XDG_CACHE_HOME = value;
      try {
        transpileTypeScript(SOURCE, "/x/mod.ts");
        expect(readdirSync(project)).toEqual([]);
      } finally {
        process.chdir(cwd);
        rmSync(project, { recursive: true, force: true });
      }
    },
  );

  it("writes nothing when the cache is switched off", () => {
    process.env.ATTEST_NO_TRANSPILE_CACHE = "1";
    expect(transpileTypeScript(SOURCE, "/x/mod.ts")).toContain("export const n = 1;");
    expect(readdirSync(home)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("refuses a directory others can write to", () => {
    const dir = join(home, "attest", "ts-transpile-v1");
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o777);
    expect(transpileTypeScript(SOURCE, "/x/mod.ts")).toContain("export const n = 1;");
    expect(readdirSync(dir)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a cache whose parent others can write to",
    () => {
      // Whoever can rename entries there can swap the whole cache directory.
      mkdirSync(join(home, "attest"));
      chmodSync(join(home, "attest"), 0o777);
      expect(transpileTypeScript(SOURCE, "/x/mod.ts")).toContain("export const n = 1;");
      expect(entries()).toEqual([]);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "refuses a directory whose mode is 0700 but whose inherited ACL lets others write",
    () => {
      execFileSync("/bin/chmod", [
        "+a",
        "everyone allow add_file,delete_child,file_inherit,directory_inherit",
        home,
      ]);
      expect(transpileTypeScript(SOURCE, "/x/mod.ts")).toContain("export const n = 1;");
      expect(entries()).toEqual([]);
    },
  );
});
