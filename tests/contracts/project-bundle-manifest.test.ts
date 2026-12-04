import { describe, expect, it } from "vitest";
import {
  ForbiddenKeyError,
  JsonSerializationError,
  bundleContainedModulePath,
  parseProjectBundleManifest,
  projectBundleManifestSchema,
} from "../../src/contracts/index.js";
import { ContractVersionError } from "../../src/index.js";

function validManifest(): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify({
      version: 1,
      runtimeEntry: "./.attest/generated/runtime-entry.mjs",
      drivers: [
        {
          surface: "web",
          module: "registration",
          specifier: "./tests/acceptance/drivers/web/registration.ts",
        },
      ],
      executors: [
        {
          id: "tui",
          runtime: {
            module: "./tests/acceptance/attest/tui-executor.ts",
            exportName: "createTuiExecutor",
          },
          config: { command: "fixture-cli" },
          evidence: { after: ["terminal-screen"], onFailure: ["screenshot"] },
        },
      ],
      acceptanceRoot: "tests/acceptance",
      envAllowlist: ["FIXTURE_API_KEY"],
      networkAllowlist: ["app.example.com"],
    }),
  );
}

function firstExecutor(manifest: Record<string, unknown>): Record<string, unknown> {
  const entry = (manifest.executors as Record<string, unknown>[]).at(0);
  if (!entry) throw new Error("fixture has no executors");
  return entry;
}

describe("ProjectBundleManifest schema", () => {
  it("parses a valid JSON manifest and preserves module specifiers as strings", () => {
    const manifest = parseProjectBundleManifest(validManifest());
    expect(manifest.version).toBe(1);
    expect(manifest.runtimeEntry).toBe("./.attest/generated/runtime-entry.mjs");
    expect(manifest.drivers[0]).toEqual({
      surface: "web",
      module: "registration",
      specifier: "./tests/acceptance/drivers/web/registration.ts",
    });
    expect(manifest.executors[0]?.runtime.exportName).toBe("createTuiExecutor");
    expect(manifest.executors[0]?.config).toEqual({ command: "fixture-cli" });
  });

  it("carries the executor evidence policy to the VM", () => {
    const manifest = parseProjectBundleManifest(validManifest());
    expect(manifest.executors[0]?.evidence).toEqual({
      after: ["terminal-screen"],
      onFailure: ["screenshot"],
    });
  });

  it("carriesTheAllowAllGrantByPresenceOnly", () => {
    // An absent field is the allowlist posture and `false` never parses, so each
    // posture has one spelling.
    expect(parseProjectBundleManifest(validManifest()).allowAllHosts).toBeUndefined();
    expect(
      parseProjectBundleManifest({
        ...validManifest(),
        networkAllowlist: [],
        allowAllHosts: true,
      }).allowAllHosts,
    ).toBe(true);
    expect(
      projectBundleManifestSchema.safeParse({ ...validManifest(), allowAllHosts: false }).success,
    ).toBe(false);
    // Every producer refuses both postures at once, so a manifest carrying both
    // is hand-forged.
    expect(
      projectBundleManifestSchema.safeParse({
        ...validManifest(),
        networkAllowlist: ["api.example.com"],
        allowAllHosts: true,
      }).success,
    ).toBe(false);
  });

  it("rejectsAManifestDeclaringBothNetworkPosturesAtOnce", () => {
    const result = projectBundleManifestSchema.safeParse({
      ...validManifest(),
      networkAllowlist: ["api.example.com"],
      allowAllHosts: true,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.path.join("."))).toContain("allowAllHosts");
      expect(result.error.issues.map((i) => i.message).join("\n")).toContain("mutually exclusive");
    }
    expect(
      projectBundleManifestSchema.safeParse({
        ...validManifest(),
        networkAllowlist: [],
        allowAllHosts: true,
      }).success,
    ).toBe(true);
    expect(projectBundleManifestSchema.safeParse(validManifest()).success).toBe(true);
  });

  it("rejects an executor manifest entry missing its required evidence policy", () => {
    const manifest = validManifest();
    // Rebuild the entry without the key: `evidence: undefined` fails the JSON
    // gate instead, which is a different failure.
    const { evidence: _dropped, ...noEvidence } = firstExecutor(manifest);
    (manifest.executors as Record<string, unknown>[])[0] = noEvidence;
    expect(projectBundleManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it("rejects an evidence kind that is not a kebab-case slug", () => {
    const manifest = validManifest();
    firstExecutor(manifest).evidence = { onFailure: ["Not A Slug"] };
    expect(projectBundleManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it("round-trips losslessly through JSON (stringify → parse → deepEqual)", () => {
    const input = validManifest();
    const parsed = parseProjectBundleManifest(input);
    expect(JSON.parse(JSON.stringify(parsed))).toEqual(input);
  });

  it("rejects unknown keys anywhere in the strict shape", () => {
    const withExtra = { ...validManifest(), appModule: "./attest.server.ts" };
    expect(projectBundleManifestSchema.safeParse(withExtra).success).toBe(false);
  });
});

describe("doctrine: JSON-only manifest — non-JSON content rejected", () => {
  it("rejects a function value with the offending path", () => {
    const manifest = validManifest();
    (firstExecutor(manifest).config as Record<string, unknown>).onReady = () => {};
    let caught: unknown;
    try {
      parseProjectBundleManifest(manifest);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(JsonSerializationError);
    const { violation, component } = caught as JsonSerializationError;
    expect(component).toBe("ProjectBundleManifest");
    expect(violation.reason).toBe("function");
    expect(violation.path).toBe("$.executors[0].config.onReady");
  });

  it("rejects a host object (URL instance) instead of silently reading it as {}", () => {
    const manifest = validManifest();
    manifest.acceptanceRoot = new URL("file:///project/tests/acceptance/");
    expect(() => parseProjectBundleManifest(manifest)).toThrow(JsonSerializationError);
    try {
      parseProjectBundleManifest(manifest);
    } catch (err) {
      expect((err as JsonSerializationError).violation.reason).toContain("URL");
    }
  });

  it("rejects undefined values", () => {
    const manifest = validManifest();
    manifest.acceptanceRoot = undefined;
    try {
      parseProjectBundleManifest(manifest);
      expect.unreachable("undefined must not pass the JSON-only gate");
    } catch (err) {
      expect(err).toBeInstanceOf(JsonSerializationError);
      expect((err as JsonSerializationError).violation.reason).toBe("undefined");
    }
  });

  it("accepts a shared (diamond, acyclic) subtree — a repeated reference is not a cycle", () => {
    // findJsonViolation tracks ancestors only: a value reused across sibling
    // branches is legal JSON, not a cycle.
    const shared = { retries: 3, headers: { accept: "application/json" } };
    const manifest = validManifest();
    const executors = manifest.executors as Record<string, unknown>[];
    executors.push({
      id: "http",
      runtime: {
        module: "./tests/acceptance/attest/http-executor.ts",
        exportName: "createHttpExecutor",
      },
      config: { defaults: shared },
      evidence: {},
    });
    (firstExecutor(manifest).config as Record<string, unknown>).defaults = shared;

    const parsed = parseProjectBundleManifest(manifest);
    expect(parsed.executors[0]?.config).toEqual({ command: "fixture-cli", defaults: shared });
    expect(parsed.executors[1]?.config).toEqual({ defaults: shared });
  });

  it("rejects a circular reference instead of overflowing the stack", () => {
    const manifest = validManifest();
    const cyclic: Record<string, unknown> = { command: "x" };
    cyclic.self = cyclic;
    firstExecutor(manifest).config = cyclic;
    try {
      parseProjectBundleManifest(manifest);
      expect.unreachable("cycles must not pass the JSON-only gate");
    } catch (err) {
      expect(err).toBeInstanceOf(JsonSerializationError);
      expect((err as JsonSerializationError).violation.reason).toBe("circular reference");
    }
  });

  it("rejects class instances in executor config", () => {
    class CacheConfig {
      root = ".attest/cache/web";
    }
    const manifest = validManifest();
    (firstExecutor(manifest).config as Record<string, unknown>).cache = new CacheConfig();
    try {
      parseProjectBundleManifest(manifest);
      expect.unreachable("class instances must not pass the JSON-only gate");
    } catch (err) {
      expect(err).toBeInstanceOf(JsonSerializationError);
      expect((err as JsonSerializationError).violation.reason).toContain("CacheConfig");
    }
  });
});

describe("ProjectBundleManifest config prototype-pollution guard (RunSpec doctrine parity)", () => {
  it("rejects an own __proto__ key in executor config instead of silently dropping it", () => {
    const manifest = validManifest();
    // JSON.parse, not an object literal, so `__proto__` lands as an enumerable own
    // key, which z.record's rebuild would silently drop.
    firstExecutor(manifest).config = JSON.parse('{"command":"x","__proto__":{"polluted":true}}');
    const result = projectBundleManifestSchema.safeParse(manifest);
    expect(result.success).toBe(false);
  });

  // z.strictObject does not flag an own `__proto__` as unknown and drops it
  // silently, so the parse must sweep the whole document, not only config.
  it("rejects an own __proto__ key in a non-config subtree (runtime) at the parse boundary", () => {
    const manifest = validManifest();
    firstExecutor(manifest).runtime = JSON.parse(
      '{"module":"./e.ts","exportName":"createE","__proto__":{"polluted":true}}',
    );
    expect(() => parseProjectBundleManifest(manifest)).toThrow(ForbiddenKeyError);
  });
});

describe("ProjectBundleManifest uniqueness at the trust boundary (defense-in-depth)", () => {
  it("rejects two executor entries sharing an id", () => {
    const manifest = validManifest();
    const executors = manifest.executors as Record<string, unknown>[];
    executors.push({
      id: "tui",
      runtime: { module: "./other.ts", exportName: "createOther" },
      config: { command: "other-cli" },
      evidence: {},
    });
    expect(projectBundleManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it("rejects two driver entries sharing a (surface, module) address", () => {
    const manifest = validManifest();
    const drivers = manifest.drivers as Record<string, unknown>[];
    drivers.push({
      surface: "web",
      module: "registration",
      specifier: "./tests/acceptance/drivers/web/registration-copy.ts",
    });
    expect(projectBundleManifestSchema.safeParse(manifest).success).toBe(false);
  });
});

describe("ProjectBundleManifest version gate", () => {
  it("rejects an unsupported version with a component-naming diagnostic", () => {
    const future = { ...validManifest(), version: 9 };
    try {
      parseProjectBundleManifest(future);
      expect.unreachable("future versions must be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractVersionError);
      const { diagnostic } = err as ContractVersionError;
      expect(diagnostic.component).toBe("ProjectBundleManifest");
      expect(diagnostic.supported).toBe(1);
      expect(diagnostic.received).toBe(9);
    }
  });
});

// The schema accepts any specifier string, so everything that turns a specifier
// into a filesystem operation shares this one rule.
describe("bundleContainedModulePath: what a manifest is allowed to name", () => {
  it("acceptsABundleRelativeSpecifierAndReturnsItsNormalizedPath", () => {
    expect(bundleContainedModulePath("./runtime-entry.js", "runtimeEntry")).toBe(
      "runtime-entry.js",
    );
    expect(bundleContainedModulePath("./modules/drivers/web/greet.js", "specifier")).toBe(
      "modules/drivers/web/greet.js",
    );
  });

  it("refusesASpecifierEscapingTheBundleDirectory", () => {
    expect(() => bundleContainedModulePath("../../attest.server.js", "runtimeEntry")).toThrow(
      /outside the bundle directory/,
    );
    // Traversal inside an otherwise innocent path, which a prefix check would miss.
    expect(() => bundleContainedModulePath("./modules/../../secrets.js", "specifier")).toThrow(
      /outside the bundle directory/,
    );
  });

  it("refusesAnAbsoluteOrBareSpecifierAsSomethingABundleCouldCarry", () => {
    // An absolute path binds to the authoring machine; a bare specifier names a
    // package nothing installs beside a bundle.
    expect(() => bundleContainedModulePath("/etc/passwd", "runtimeEntry")).toThrow(
      /not a bundle-relative specifier/,
    );
    expect(() => bundleContainedModulePath("@sageox/attest", "runtimeEntry")).toThrow(
      /not a bundle-relative specifier/,
    );
  });
});
