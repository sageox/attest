import { symlinkSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deriveModuleId, resolveDriverRegistration } from "../../src/app/index.js";
import { diagnosticSchema } from "../../src/contracts/index.js";
import type { DriverRegistration, SurfaceRef } from "../../src/index.js";

function root(rel: string): URL {
  return new URL(`../fixtures/driver-cases/${rel}`, import.meta.url);
}

function surface(id: string): SurfaceRef {
  return { kind: "attest.surfaceRef", id };
}

function reg(
  part: Partial<DriverRegistration> & { root: URL; surface: SurfaceRef },
): DriverRegistration {
  return part;
}

function codes(diagnostics: unknown[]): string[] {
  return diagnostics.map((d) => diagnosticSchema.parse(d).code);
}

describe("deriveModuleId", () => {
  it("drops the .ts extension and keeps the POSIX relative path", () => {
    expect(deriveModuleId("registration.ts")).toBe("registration");
    expect(deriveModuleId("nested/deep.ts")).toBe("nested/deep");
  });
});

describe("resolveDriverRegistration", () => {
  it("resolves module ids deterministically from root-relative paths", async () => {
    const { drivers, diagnostics } = await resolveDriverRegistration(
      reg({ surface: surface("ok"), root: root("ok/") }),
    );
    expect(diagnostics).toEqual([]);
    expect(drivers.map((d) => d.moduleId)).toEqual(["greet", "nested/deep"]);
  });

  it("produces the SAME registry for the same inputs (order-independent)", async () => {
    const a = await resolveDriverRegistration(reg({ surface: surface("ok"), root: root("ok/") }));
    const b = await resolveDriverRegistration(reg({ surface: surface("ok"), root: root("ok/") }));
    expect(a.drivers.map((d) => d.moduleId)).toEqual(b.drivers.map((d) => d.moduleId));
  });

  it("applies default excludes: *.test.ts, *.spec.ts, _*.ts, _lib/**", async () => {
    const { drivers } = await resolveDriverRegistration(
      reg({ surface: surface("ok"), root: root("ok/") }),
    );
    const ids = drivers.map((d) => d.moduleId);
    expect(ids).not.toContain("_priv");
    expect(ids).not.toContain("greet.spec");
  });

  it("applies project excludes on top of the defaults", async () => {
    const { drivers } = await resolveDriverRegistration(
      reg({ surface: surface("ok"), root: root("ok/"), exclude: ["nested/**"] }),
    );
    expect(drivers.map((d) => d.moduleId)).toEqual(["greet"]);
  });

  it("honors an include allowlist, dropping unmatched files", async () => {
    const { drivers } = await resolveDriverRegistration(
      reg({ surface: surface("io"), root: root("include-only/"), include: ["keep.ts"] }),
    );
    expect(drivers.map((d) => d.moduleId)).toEqual(["keep"]);
  });

  it("fails a matched file that exports no verbs", async () => {
    const { drivers, diagnostics } = await resolveDriverRegistration(
      reg({ surface: surface("nv"), root: root("no-verbs/") }),
    );
    expect(drivers).toEqual([]);
    expect(codes(diagnostics)).toEqual(["attest.drivers.no-verbs"]);
    expect(diagnosticSchema.parse(diagnostics[0]).detail?.offender).toBe("nv/notaverb");
  });

  it('downgrades no-verbs to a warning (severity:"warning") but still drops the file when onNoVerbs is warn', async () => {
    const { drivers, diagnostics } = await resolveDriverRegistration(
      reg({ surface: surface("nv"), root: root("no-verbs/"), onNoVerbs: "warn" }),
    );
    expect(drivers).toEqual([]);
    const [diag] = diagnostics.map((d) => diagnosticSchema.parse(d));
    expect(diag.severity).toBe("warning");
    expect(diag.code).toBe("attest.drivers.no-verbs");
  });

  it("downgrades no-verbs to a skip when onNoVerbs is skip", async () => {
    const { drivers, diagnostics } = await resolveDriverRegistration(
      reg({ surface: surface("nv"), root: root("no-verbs/"), onNoVerbs: "skip" }),
    );
    expect(drivers).toEqual([]);
    expect(diagnostics).toEqual([]);
  });

  it("registers a verb keyed by device profile and refuses a typo'd or empty one", async () => {
    const { drivers, diagnostics } = await resolveDriverRegistration(
      reg({ surface: surface("dv"), root: root("device-verbs/") }),
    );
    expect(drivers.map((d) => Object.keys(d.verbs))).toEqual([["remove"]]);
    expect(codes(diagnostics)).toEqual([
      "attest.drivers.invalid-verb-value",
      "attest.drivers.invalid-verb-value",
    ]);
    expect(diagnostics.map((d) => d.detail?.verb)).toEqual(["empty", "typo"]);
  });

  it("registers valid verbs but diagnoses non-function verbs entries (partial drop)", async () => {
    const { drivers, diagnostics } = await resolveDriverRegistration(
      reg({ surface: surface("pv"), root: root("partial-verbs/") }),
    );
    expect(drivers.map((d) => Object.keys(d.verbs))).toEqual([["list"]]);
    expect(codes(diagnostics)).toEqual(["attest.drivers.invalid-verb-value"]);
    expect(diagnosticSchema.parse(diagnostics[0]).detail?.offender).toBe("pv/mixed/create");
  });

  it("an ALL-invalid verbs export is an error even under onNoVerbs warn/skip (deliberate override)", async () => {
    for (const onNoVerbs of ["warn", "skip"] as const) {
      const { drivers, diagnostics } = await resolveDriverRegistration(
        reg({ surface: surface("ai"), root: root("all-invalid-verbs/"), onNoVerbs }),
      );
      expect(drivers).toEqual([]);
      const [diag] = diagnostics.map((d) => diagnosticSchema.parse(d));
      expect(diag.severity).toBe("error");
      expect(diag.code).toBe("attest.drivers.no-verbs");
      expect(diag.detail?.droppedKeys).toEqual(["create", "list"]);
    }
  });

  it("reports an import failure with the offending module path", async () => {
    const { diagnostics } = await resolveDriverRegistration(
      reg({ surface: surface("imp"), root: root("import-fail/") }),
    );
    expect(codes(diagnostics)).toEqual(["attest.drivers.import-failed"]);
    expect(diagnosticSchema.parse(diagnostics[0]).message).toContain("driver boom at import time");
  });
});

// symlinkSync needs elevation or Developer Mode on Windows, so the setup would EPERM there.
describe.skipIf(process.platform === "win32")("resolveDriverRegistration path escape", () => {
  const escapeRoot = root("escape/");
  const linkPath = `${fileURLToPath(escapeRoot)}linked.ts`;

  beforeAll(() => {
    // Created at runtime, not committed: a symlink inside the root that points outside it.
    try {
      unlinkSync(linkPath);
    } catch {
      /* not present yet */
    }
    symlinkSync("../ok/greet.ts", linkPath);
  });

  afterAll(() => {
    try {
      unlinkSync(linkPath);
    } catch {
      /* already gone */
    }
  });

  it("rejects a symlink whose real path climbs outside the root", async () => {
    const { drivers, diagnostics } = await resolveDriverRegistration(
      reg({ surface: surface("esc"), root: escapeRoot }),
    );
    expect(drivers.map((d) => d.moduleId)).toEqual(["inside"]);
    expect(codes(diagnostics)).toEqual(["attest.drivers.path-escape"]);
  });
});

describe("resolveDriverRegistration missing root", () => {
  it("reports a missing driver root rather than throwing", async () => {
    const { diagnostics } = await resolveDriverRegistration(
      reg({ surface: surface("gone"), root: root("does-not-exist/") }),
    );
    expect(codes(diagnostics)).toEqual(["attest.drivers.root-missing"]);
  });

  it("reports a regular FILE passed as a root as root-missing, not a raw ENOTDIR", async () => {
    const { drivers, diagnostics } = await resolveDriverRegistration(
      reg({ surface: surface("file"), root: root("ok/greet.ts") }),
    );
    expect(drivers).toEqual([]);
    expect(codes(diagnostics)).toEqual(["attest.drivers.root-missing"]);
  });
});
