import { describe, expect, it } from "vitest";
import { z } from "zod";
import { diagnosticSchema } from "../../src/contracts/index.js";
import { restApiConfigSchema, restApiExecutor } from "../../src/executors/index.js";
import {
  type AttestApp,
  AttestError,
  type SurfaceRef,
  createAttestApp,
  defineExecutor,
  defineSurface,
} from "../../src/index.js";
import { fakeExecutor } from "../helpers/fake-executor.js";

function baseConfig(): Record<string, unknown> {
  return {
    project: {
      name: "demo",
      acceptanceRoot: new URL("file:///tmp/acceptance/"),
      features: "f/**/*.feature",
      businessActions: "b/*.md",
      verifications: "v/*.md",
      compiledRoot: "compiled",
    },
    compiler: {
      excludedTags: [],
      phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
      ambiguity: "fail",
      requireFreshBeforeExpand: true,
      runSpecVersion: 2,
    },
    personas: "personas.md",
    evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
  };
}

function driverRoot(rel: string): URL {
  return new URL(`../fixtures/driver-cases/${rel}`, import.meta.url);
}

// Registers deliberately malformed inputs that the generic signature rejects at compile time.
function loose(app: AttestApp): (t: unknown, o?: unknown) => void {
  return app.registerExecutor as unknown as (t: unknown, o?: unknown) => void;
}

function looseSurface(app: AttestApp): (d: unknown) => unknown {
  return app.registerSurface as unknown as (d: unknown) => unknown;
}
function looseDrivers(app: AttestApp): (r: unknown) => void {
  return app.registerDrivers as unknown as (r: unknown) => void;
}

// defineExecutor validates the runtime location, so the export name must be a valid identifier.
function namedExecutor(id: string) {
  return defineExecutor({
    id,
    defaults: {},
    actions: {},
    runtime: { module: `attest-fixture:${id}`, exportName: "create" },
  });
}

async function expectFinalizeError(app: AttestApp): Promise<AttestError> {
  try {
    await app.finalize();
  } catch (err) {
    expect(err).toBeInstanceOf(AttestError);
    return err as AttestError;
  }
  throw new Error("expected finalize() to throw");
}

function codes(err: AttestError): string[] {
  return err.diagnostics.map((d) => diagnosticSchema.parse(d).code);
}

describe("finalize() happy path", () => {
  it("resolves surfaces, drivers, and executors and indexes verb addresses", async () => {
    const app = createAttestApp(baseConfig());
    const ok = app.registerSurface(defineSurface({ id: "ok", title: "OK" }));
    app.registerDrivers({ surface: ok, root: driverRoot("ok/") });
    app.registerExecutor(fakeExecutor);

    const registry = await app.finalize();
    expect([...registry.surfaces.keys()]).toEqual(["ok"]);
    expect(registry.drivers.map((d) => d.moduleId).sort()).toEqual(["greet", "nested/deep"]);
    expect(registry.executors.map((e) => e.id)).toEqual(["fake"]);
    expect(registry.executors[0]?.manifestEntry.evidence).toEqual({ onFailure: ["fake-log"] });
    expect(typeof registry.resolveVerb({ surface: "ok", module: "greet", verb: "hello" })).toBe(
      "function",
    );
  });

  it("is order-independent: drivers may be registered before their surface and executor", async () => {
    const app = createAttestApp(baseConfig());
    app.registerExecutor(fakeExecutor);
    const ok: SurfaceRef = { kind: "attest.surfaceRef", id: "ok" };
    app.registerDrivers({ surface: ok, root: driverRoot("ok/") });
    app.registerSurface(defineSurface({ id: "ok" }));

    const registry = await app.finalize();
    expect([...registry.surfaces.keys()]).toEqual(["ok"]);
    expect(registry.drivers.length).toBe(2);
  });

  it("resolveVerb throws a structured error for an unresolved address", async () => {
    const app = createAttestApp(baseConfig());
    const ok = app.registerSurface(defineSurface({ id: "ok" }));
    app.registerDrivers({ surface: ok, root: driverRoot("ok/") });
    const registry = await app.finalize();
    try {
      registry.resolveVerb({ surface: "ok", module: "greet", verb: "missing" });
      throw new Error("expected resolveVerb to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AttestError);
      expect(diagnosticSchema.parse((err as AttestError).diagnostics[0]).code).toBe(
        "attest.compile.unresolved-address",
      );
    }
  });
});

describe("finalize() merges a valid override into the resolved config", () => {
  // Each level has an un-overridden sibling and every override differs from its
  // default, so a shallow merge or an ignored override fails.
  const layeredExecutor = defineExecutor({
    id: "layered",
    defaults: { cache: { root: "default/root", ttl: 60 }, timeout: 30 },
    evidence: {},
    runtime: { module: "attest-fixture:layered", exportName: "createLayered" },
    actions: {},
  });

  it("changes the overridden value and preserves un-overridden siblings (deep merge)", async () => {
    const app = createAttestApp(baseConfig());
    app.registerExecutor(layeredExecutor, { cache: { root: "custom/root" } });
    const registry = await app.finalize();
    const resolved = registry.executors.find((e) => e.id === "layered");
    expect(resolved?.config).toEqual({
      cache: { root: "custom/root", ttl: 60 },
      timeout: 30,
    });
  });
});

describe("finalize() rejects invalid registrations", () => {
  it("duplicate surface ids", async () => {
    const app = createAttestApp(baseConfig());
    app.registerSurface(defineSurface({ id: "web", title: "A" }));
    app.registerSurface(defineSurface({ id: "web", title: "B" }));
    const err = await expectFinalizeError(app);
    expect(codes(err)).toContain("attest.registration.duplicate-surface-id");
    expect(diagnosticSchema.parse(err.diagnostics[0]).detail?.offender).toBe("web");
  });

  it("duplicate executor ids", async () => {
    const app = createAttestApp(baseConfig());
    app.registerExecutor(fakeExecutor);
    app.registerExecutor(fakeExecutor);
    const err = await expectFinalizeError(app);
    expect(codes(err)).toContain("attest.registration.duplicate-executor-id");
  });

  it("drivers bound to an unknown surface", async () => {
    const app = createAttestApp(baseConfig());
    const ghost: SurfaceRef = { kind: "attest.surfaceRef", id: "ghost" };
    app.registerDrivers({ surface: ghost, root: driverRoot("ok/") });
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.unknown-surface"]);
    expect(diagnosticSchema.parse(err.diagnostics[0]).detail?.offender).toBe("ghost");
  });

  it("an override that adds an undeclared config key", async () => {
    const app = createAttestApp(baseConfig());
    loose(app)(fakeExecutor, { bogus: 1 });
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.invalid-executor-override"]);
    expect(diagnosticSchema.parse(err.diagnostics[0]).detail?.offender).toBe("fake");
  });

  it("an override that changes the config shape (scalar to object) on a SCHEMA-LESS executor is caught by the merge gate", async () => {
    const app = createAttestApp(baseConfig());
    // No configSchema on purpose: with a schema the object/scalar flip is deferred
    // to schema validation, a different branch with a different message.
    const schemalessType = {
      kind: "attest.executorType",
      id: "shapeless-override",
      defaults: { prefix: "fake:" },
      evidence: {},
      actions: {},
      runtime: { module: "attest-fixture:shapeless-override", exportName: "createShapeless" },
    };
    loose(app)(schemalessType, { prefix: { nested: true } });
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.invalid-executor-override"]);
    // The merge gate's own message; the schema gate says "violates its config schema".
    expect(diagnosticSchema.parse(err.diagnostics[0]).message).toContain(
      "changes the config shape",
    );
  });

  it("configSchemaNullOnForgedTypeDoesNotCrashFinalize: a forged type whose configSchema is null finalizes without a raw TypeError (AC-16 never-crash)", async () => {
    const app = createAttestApp(baseConfig());
    const nullSchemaType = {
      kind: "attest.executorType",
      id: "null-schema",
      defaults: { prefix: "fake:" },
      configSchema: null,
      evidence: {},
      actions: {},
      runtime: { module: "attest-fixture:null-schema", exportName: "createNullSchema" },
    };
    loose(app)(nullSchemaType);
    const registry = await app.finalize();
    expect(registry.executors.find((e) => e.id === "null-schema")?.config).toEqual({
      prefix: "fake:",
    });
  });

  it("overridePrimitiveTypeFlipIsStructuredError: a string default overridden with a number fails the executor's config schema at finalize", async () => {
    const app = createAttestApp(baseConfig());
    loose(app)(fakeExecutor, { prefix: 42 });
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.invalid-executor-override"]);
    const diag = diagnosticSchema.parse(err.diagnostics[0]);
    expect(diag.detail?.offender).toBe("fake");
    expect(diag.message).toContain("violates its config schema");
  });

  it("a schema-valid override of the same primitive type still merges and finalizes", async () => {
    const app = createAttestApp(baseConfig());
    app.registerExecutor(fakeExecutor, { prefix: "custom:" });
    const registry = await app.finalize();
    expect(registry.executors[0]?.config).toEqual({ prefix: "custom:" });
  });

  it("overrideReplacesObjectDefaultWithLiteralUnionMember: a literal baseUrl override of the built-in rest-api executor finalizes", async () => {
    const app = createAttestApp(baseConfig());
    app.registerExecutor(restApiExecutor, { baseUrl: "http://127.0.0.1:9999" });
    const registry = await app.finalize();
    const resolved = registry.executors.find((e) => e.id === "rest-api");
    expect(resolved?.config).toEqual({
      ...restApiExecutor.defaults,
      baseUrl: "http://127.0.0.1:9999",
    });
  });

  it("finalizes serializable REST targets without merging primary header defaults", async () => {
    const app = createAttestApp(baseConfig());
    app.registerExecutor(restApiExecutor, {
      baseUrl: "https://mail.example.com",
      defaultHeaders: { "x-primary": "primary" },
      nonSensitiveCookieNames: ["primary_preference"],
      targets: {
        app: {
          baseUrl: { fromEnv: "APP_URL" },
          defaultHeaders: { "x-app": "app" },
          nonSensitiveCookieNames: ["last_workspace"],
        },
        public: { baseUrl: "https://public.example.com" },
      },
    });
    const registry = await app.finalize();
    expect(registry.executors.map((e) => e.id)).toEqual(["rest-api"]);
    const config = restApiConfigSchema.parse(
      JSON.parse(JSON.stringify(registry.executors[0]?.config)),
    );
    expect(config.nonSensitiveCookieNames).toEqual(["primary_preference"]);
    expect(config.targets).toEqual({
      app: {
        baseUrl: { fromEnv: "APP_URL" },
        defaultHeaders: { "x-app": "app" },
        nonSensitiveCookieNames: ["last_workspace"],
      },
      public: { baseUrl: "https://public.example.com" },
    });
  });

  it("rejects an ambiguous target shape during finalization", async () => {
    const app = createAttestApp(baseConfig());
    loose(app)(restApiExecutor, {
      baseUrl: "https://mail.example.com",
      targets: { app: { baseUrl: ["https://one.example.com", "https://two.example.com"] } },
    });
    await expect(app.finalize()).rejects.toBeInstanceOf(AttestError);
  });

  it("overrideExtendsOpenRecordConfigSubtree: a defaultHeaders override of the built-in rest-api executor finalizes with the new header", async () => {
    const app = createAttestApp(baseConfig());
    app.registerExecutor(restApiExecutor, { defaultHeaders: { "x-api-key": "k" } });
    const registry = await app.finalize();
    const resolved = registry.executors.find((e) => e.id === "rest-api");
    expect(resolved?.config.defaultHeaders).toEqual({ "x-api-key": "k" });
  });

  // A plain `z.object` strips an undeclared key and still parses, which is the case under test.
  const nonStrictCfgExecutor = defineExecutor({
    id: "loose-cfg",
    defaults: { prefix: "d:" },
    evidence: {},
    runtime: { module: "attest-fixture:loose-cfg", exportName: "createLooseCfg" },
    actions: {},
    configSchema: z.object({ prefix: z.string() }),
  });

  it("overrideAddingUndeclaredKeyRejectedByNonStrictConfigSchema: a plain z.object config schema does not silently admit an undeclared override key", async () => {
    const app = createAttestApp(baseConfig());
    loose(app)(nonStrictCfgExecutor, { prefix: "custom:", injected: "x" });
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.invalid-executor-override"]);
    expect(diagnosticSchema.parse(err.diagnostics[0]).detail?.key).toBe("injected");
  });

  it("strippedDefaultsKeyDiagnosticAttributesToDefaultsNotOverride: an undeclared key sourced from a type's own defaults (no override) is reported as 'defaults set', not a phantom override", async () => {
    const app = createAttestApp(baseConfig());
    const defaultsStripType = {
      kind: "attest.executorType",
      id: "defaults-strip",
      defaults: { prefix: "d:", injected: "x" },
      evidence: {},
      runtime: { module: "attest-fixture:defaults-strip", exportName: "createDefaultsStrip" },
      actions: {},
      configSchema: z.object({ prefix: z.string() }),
    };
    loose(app)(defaultsStripType);
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.invalid-executor-override"]);
    const diag = diagnosticSchema.parse(err.diagnostics[0]);
    expect(diag.detail?.key).toBe("injected");
    expect(diag.message).toContain('defaults set "injected"');
  });

  const arrayCfgExecutor = defineExecutor({
    id: "array-cfg",
    defaults: { items: [{ allowed: "a" }] },
    evidence: {},
    runtime: { module: "attest-fixture:array-cfg", exportName: "createArrayCfg" },
    actions: {},
    configSchema: z.object({ items: z.array(z.object({ allowed: z.string() })) }),
  });

  it("overrideAddingUndeclaredKeyInArrayElementRejected: a schema-stripped key inside an array-of-objects override is a structured fault, not a silent success", async () => {
    const app = createAttestApp(baseConfig());
    loose(app)(arrayCfgExecutor, { items: [{ allowed: "b", injected: "x" }] });
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.invalid-executor-override"]);
    expect(diagnosticSchema.parse(err.diagnostics[0]).detail?.key).toBe("items[0].injected");
  });

  it("overrideOfDeclaredArrayElementKeyFinalizes: a same-shape array-of-objects override is not over-rejected", async () => {
    const app = createAttestApp(baseConfig());
    app.registerExecutor(arrayCfgExecutor, { items: [{ allowed: "b" }, { allowed: "c" }] });
    const registry = await app.finalize();
    expect(registry.executors.find((e) => e.id === "array-cfg")?.config).toEqual({
      items: [{ allowed: "b" }, { allowed: "c" }],
    });
  });

  it("nestedProtoPollutionOverrideKeyRejectedNotLaundered: a JSON-parsed __proto__ override key is a structured fault, not a silent success", async () => {
    const app = createAttestApp(baseConfig());
    // JSON.parse makes `__proto__` an own key; an object literal would set the prototype.
    const override = JSON.parse('{"defaultHeaders": {"__proto__": {"polluted": "x"}}}');
    loose(app)(restApiExecutor, override);
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.invalid-executor-override"]);
    expect(diagnosticSchema.parse(err.diagnostics[0]).detail?.key).toBe("defaultHeaders.__proto__");
  });

  it("overrideOfDeclaredKeyUnderNonStrictConfigSchemaFinalizes: the stripped-key guard does not reject a legitimate declared-key override", async () => {
    const app = createAttestApp(baseConfig());
    app.registerExecutor(nonStrictCfgExecutor, { prefix: "custom:" });
    const registry = await app.finalize();
    expect(registry.executors.find((e) => e.id === "loose-cfg")?.config).toEqual({
      prefix: "custom:",
    });
  });

  it("a { fromEnv } baseUrl override of the built-in rest-api executor finalizes", async () => {
    const app = createAttestApp(baseConfig());
    app.registerExecutor(restApiExecutor, { baseUrl: { fromEnv: "MY_APP_BASE_URL" } });
    const registry = await app.finalize();
    const resolved = registry.executors.find((e) => e.id === "rest-api");
    expect(resolved?.config.baseUrl).toEqual({ fromEnv: "MY_APP_BASE_URL" });
  });

  it("overrideOutsideEveryUnionMemberStillRejected: a numeric baseUrl override of rest-api fails the config schema", async () => {
    const app = createAttestApp(baseConfig());
    loose(app)(restApiExecutor, { baseUrl: 42 });
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.invalid-executor-override"]);
    expect(diagnosticSchema.parse(err.diagnostics[0]).message).toContain(
      "violates its config schema",
    );
  });

  it("an override carrying a non-JSON value", async () => {
    const app = createAttestApp(baseConfig());
    loose(app)(fakeExecutor, { prefix: () => "no" });
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.invalid-executor-override"]);
  });

  it("a hand-built executor type whose defaults are not JSON-serializable", async () => {
    const app = createAttestApp(baseConfig());
    const badType = {
      kind: "attest.executorType",
      id: "leaky",
      defaults: { endpoint: new URL("https://app.example.com/") },
      evidence: {},
      actions: {},
      runtime: { module: "attest-fixture:leaky", exportName: "createLeaky" },
    };
    loose(app)(badType);
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.invalid-executor-defaults"]);
    expect(diagnosticSchema.parse(err.diagnostics[0]).detail?.path).toContain("endpoint");
  });

  it.each([
    ["an array", [] as unknown],
    ["a number", 42 as unknown],
    ["null", null as unknown],
  ])(
    "a hand-built executor type whose defaults are %s (not a JSON object)",
    async (_label, bad) => {
      const app = createAttestApp(baseConfig());
      const badType = {
        kind: "attest.executorType",
        id: "shapeless",
        defaults: bad,
        evidence: {},
        actions: {},
        runtime: { module: "attest-fixture:shapeless", exportName: "createShapeless" },
      };
      loose(app)(badType);
      const err = await expectFinalizeError(app);
      expect(codes(err)).toEqual(["attest.registration.invalid-executor-defaults"]);
    },
  );

  it.each([
    ["an array", [] as unknown],
    ["a number", 42 as unknown],
    ["null", null as unknown],
  ])("an override that is %s (not a JSON object)", async (_label, bad) => {
    const app = createAttestApp(baseConfig());
    loose(app)(fakeExecutor, bad);
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.invalid-executor-override"]);
  });

  it.each([
    ["null", null as unknown],
    ["an array", [] as unknown],
    ["a number", 42 as unknown],
  ])(
    "a forged executor registration that is %s becomes a diagnostic, not a crash",
    async (_label, forged) => {
      const app = createAttestApp(baseConfig());
      loose(app)(forged);
      const err = await expectFinalizeError(app);
      expect(codes(err)).toEqual(["attest.registration.invalid-executor-type"]);
    },
  );

  it("aggregates a forged registration alongside real faults instead of crashing", async () => {
    const app = createAttestApp(baseConfig());
    loose(app)(null);
    app.registerSurface(defineSurface({ id: "web" }));
    app.registerSurface(defineSurface({ id: "web" }));
    const err = await expectFinalizeError(app);
    expect(codes(err)).toContain("attest.registration.invalid-executor-type");
    expect(codes(err)).toContain("attest.registration.duplicate-surface-id");
  });

  it.each([
    ["null", null as unknown],
    ["an array", [] as unknown],
    ["a number", 42 as unknown],
  ])(
    "a forged surface registration that is %s becomes a diagnostic, not a crash",
    async (_label, forged) => {
      const app = createAttestApp(baseConfig());
      expect(() => looseSurface(app)(forged)).not.toThrow();
      const err = await expectFinalizeError(app);
      expect(codes(err)).toEqual(["attest.registration.invalid-surface-metadata"]);
    },
  );

  it("aggregates a forged surface alongside real faults instead of crashing", async () => {
    const app = createAttestApp(baseConfig());
    looseSurface(app)(null);
    app.registerExecutor(fakeExecutor);
    app.registerExecutor(fakeExecutor);
    const err = await expectFinalizeError(app);
    expect(codes(err)).toContain("attest.registration.invalid-surface-metadata");
    expect(codes(err)).toContain("attest.registration.duplicate-executor-id");
  });

  it.each([
    ["null", null as unknown],
    ["an array", [] as unknown],
    ["a number", 42 as unknown],
    ["a surface that is not a ref object", { surface: null, root: new URL("file:///tmp/d/") }],
  ])(
    "a forged driver registration that is %s becomes a diagnostic, not a crash",
    async (_label, forged) => {
      const app = createAttestApp(baseConfig());
      looseDrivers(app)(forged);
      const err = await expectFinalizeError(app);
      expect(codes(err)).toEqual(["attest.registration.invalid-driver-registration"]);
    },
  );

  it.each([
    ["null", null as unknown],
    ["a number", 7 as unknown],
    ["a string", "file:///tmp/d/" as unknown],
  ])(
    "a forged driver registration whose surface is registered but root is %s becomes a diagnostic, not a crash",
    async (_label, badRoot) => {
      const app = createAttestApp(baseConfig());
      const ok = app.registerSurface(defineSurface({ id: "ok", title: "OK" }));
      looseDrivers(app)({ surface: ok, root: badRoot });
      const err = await expectFinalizeError(app);
      expect(codes(err)).toEqual(["attest.registration.invalid-driver-registration"]);
    },
  );

  it("aggregates a forged driver registration alongside real faults instead of crashing", async () => {
    const app = createAttestApp(baseConfig());
    looseDrivers(app)(null);
    app.registerExecutor(fakeExecutor);
    app.registerExecutor(fakeExecutor);
    const err = await expectFinalizeError(app);
    expect(codes(err)).toContain("attest.registration.invalid-driver-registration");
    expect(codes(err)).toContain("attest.registration.duplicate-executor-id");
  });

  it("an executor type with invalid runtime metadata", async () => {
    const app = createAttestApp(baseConfig());
    const badType = {
      kind: "attest.executorType",
      id: "bad",
      defaults: {},
      evidence: {},
      actions: {},
      runtime: { module: "", exportName: "1nope" },
    };
    loose(app)(badType);
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.registration.invalid-runtime-metadata"]);
  });

  it("collects multiple faults in one finalize pass", async () => {
    const app = createAttestApp(baseConfig());
    app.registerSurface(defineSurface({ id: "web" }));
    app.registerSurface(defineSurface({ id: "web" }));
    app.registerExecutor(fakeExecutor);
    app.registerExecutor(fakeExecutor);
    const err = await expectFinalizeError(app);
    expect(codes(err)).toContain("attest.registration.duplicate-surface-id");
    expect(codes(err)).toContain("attest.registration.duplicate-executor-id");
    expect(err.diagnostics.length).toBeGreaterThanOrEqual(2);
  });
});

describe("finalize() aborts only on ERROR-severity diagnostics", () => {
  it('onNoVerbs:"warn" finalizes with the no-verbs file dropped and the warning surfaced', async () => {
    const app = createAttestApp(baseConfig());
    const nv = app.registerSurface(defineSurface({ id: "nv" }));
    app.registerDrivers({ surface: nv, root: driverRoot("no-verbs/"), onNoVerbs: "warn" });

    const registry = await app.finalize();
    expect(registry.drivers).toHaveLength(0);
    const warnings = registry.diagnostics.map((d) => diagnosticSchema.parse(d));
    const noVerbs = warnings.find((d) => d.code === "attest.drivers.no-verbs");
    expect(noVerbs?.severity).toBe("warning");
    expect(noVerbs?.detail?.offender).toBe("nv/notaverb");
  });

  it('onNoVerbs default ("fail") still aborts finalize with an error diagnostic', async () => {
    const app = createAttestApp(baseConfig());
    const nv = app.registerSurface(defineSurface({ id: "nv" }));
    app.registerDrivers({ surface: nv, root: driverRoot("no-verbs/") });
    const err = await expectFinalizeError(app);
    const diag = err.diagnostics
      .map((d) => diagnosticSchema.parse(d))
      .find((d) => d.code === "attest.drivers.no-verbs");
    expect(diag?.severity).toBe("error");
  });

  it('onNoVerbs:"skip" finalizes with the file silently dropped and no diagnostic', async () => {
    const app = createAttestApp(baseConfig());
    const nv = app.registerSurface(defineSurface({ id: "nv" }));
    app.registerDrivers({ surface: nv, root: driverRoot("no-verbs/"), onNoVerbs: "skip" });
    const registry = await app.finalize();
    expect(registry.drivers).toHaveLength(0);
    expect(registry.diagnostics).toHaveLength(0);
  });
});

describe("finalize() canonicalizes driver order (C5 — input-order-independent registry)", () => {
  it("sorts the drivers array by (surface, moduleId) regardless of registration order", async () => {
    const app = createAttestApp(baseConfig());
    // Registered in reverse lexical order.
    const zzz = app.registerSurface(defineSurface({ id: "zzz" }));
    const aaa = app.registerSurface(defineSurface({ id: "aaa" }));
    app.registerDrivers({ surface: zzz, root: driverRoot("ok/") });
    app.registerDrivers({ surface: aaa, root: driverRoot("ok/") });

    const registry = await app.finalize();
    // No .sort() here: the assertion checks the array's own order.
    expect(registry.drivers.map((d) => `${d.surface}/${d.moduleId}`)).toEqual([
      "aaa/greet",
      "aaa/nested/deep",
      "zzz/greet",
      "zzz/nested/deep",
    ]);
  });

  it("sorts the executors array by id regardless of registration order", async () => {
    const app = createAttestApp(baseConfig());
    // Registered in reverse lexical order.
    app.registerExecutor(namedExecutor("zebra"));
    app.registerExecutor(namedExecutor("alpha"));

    const registry = await app.finalize();
    // No .sort() here: the assertion checks the array's own order.
    expect(registry.executors.map((e) => e.id)).toEqual(["alpha", "zebra"]);
  });

  it("emits independent driver faults in the same order regardless of registration order", async () => {
    const offenders = async (first: string, second: string): Promise<unknown[]> => {
      const app = createAttestApp(baseConfig());
      const a: SurfaceRef = { kind: "attest.surfaceRef", id: first };
      const b: SurfaceRef = { kind: "attest.surfaceRef", id: second };
      app.registerDrivers({ surface: a, root: driverRoot("ok/") });
      app.registerDrivers({ surface: b, root: driverRoot("ok/") });
      const err = await expectFinalizeError(app);
      return err.diagnostics.map((d) => diagnosticSchema.parse(d).detail?.offender);
    };
    const forward = await offenders("zebra", "alpha");
    const reverse = await offenders("alpha", "zebra");
    expect(forward).toEqual(["alpha", "zebra"]);
    expect(reverse).toEqual(["alpha", "zebra"]);
  });
});

describe("finalize() driver collisions across registrations", () => {
  it("flags a module-slug collision when two files claim one module id (disjoint verbs)", async () => {
    const app = createAttestApp(baseConfig());
    const orders = app.registerSurface(defineSurface({ id: "orders" }));
    app.registerDrivers({ surface: orders, root: driverRoot("collision-a/") });
    app.registerDrivers({ surface: orders, root: driverRoot("collision-b/") });
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.drivers.module-slug-collision"]);
    expect(diagnosticSchema.parse(err.diagnostics[0]).detail?.offender).toBe("orders/orders");
  });

  it("flags a duplicate verb address when the colliding modules share a verb", async () => {
    const app = createAttestApp(baseConfig());
    const orders = app.registerSurface(defineSurface({ id: "orders" }));
    app.registerDrivers({ surface: orders, root: driverRoot("dupverb-a/") });
    app.registerDrivers({ surface: orders, root: driverRoot("dupverb-b/") });
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.drivers.duplicate-verb"]);
    expect(diagnosticSchema.parse(err.diagnostics[0]).detail?.offender).toBe("orders/orders/list");
  });

  async function dupOffender(first: string, second: string): Promise<string> {
    const app = createAttestApp(baseConfig());
    const orders = app.registerSurface(defineSurface({ id: "orders" }));
    app.registerDrivers({ surface: orders, root: driverRoot(first) });
    app.registerDrivers({ surface: orders, root: driverRoot(second) });
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.drivers.duplicate-verb"]);
    return diagnosticSchema.parse(err.diagnostics[0]).detail?.offender as string;
  }

  it("reports the same duplicate-verb offender regardless of registration order", async () => {
    const forward = await dupOffender("dupverb-multi-a/", "dupverb-multi-b/");
    const reverse = await dupOffender("dupverb-multi-b/", "dupverb-multi-a/");
    expect(forward).toBe("orders/orders/alpha");
    expect(reverse).toBe("orders/orders/alpha");
  });

  async function triCodesAndOffender(
    order: readonly string[],
  ): Promise<{ codes: string[]; offender: unknown }> {
    const app = createAttestApp(baseConfig());
    const orders = app.registerSurface(defineSurface({ id: "orders" }));
    for (const root of order) {
      app.registerDrivers({ surface: orders, root: driverRoot(root) });
    }
    const err = await expectFinalizeError(app);
    return {
      codes: codes(err),
      offender: diagnosticSchema.parse(err.diagnostics[0]).detail?.offender,
    };
  }

  it("reports one order-independent duplicate-verb for a 3-way collision, any order", async () => {
    const forward = await triCodesAndOffender(["tri-a/", "tri-b/", "tri-c/"]);
    const shuffled = await triCodesAndOffender(["tri-c/", "tri-a/", "tri-b/"]);
    const reverse = await triCodesAndOffender(["tri-c/", "tri-b/", "tri-a/"]);
    for (const result of [forward, shuffled, reverse]) {
      expect(result.codes).toEqual(["attest.drivers.duplicate-verb"]);
      expect(result.offender).toBe("orders/orders/shared");
    }
  });

  it("names two DISTINCT root-qualified files when identical specifiers collide", async () => {
    const app = createAttestApp(baseConfig());
    const orders = app.registerSurface(defineSurface({ id: "orders" }));
    app.registerDrivers({ surface: orders, root: driverRoot("collision-a/") });
    app.registerDrivers({ surface: orders, root: driverRoot("collision-b/") });
    const err = await expectFinalizeError(app);
    const files = z
      .array(z.string())
      .parse(diagnosticSchema.parse(err.diagnostics[0]).detail?.files);
    expect(files).toHaveLength(2);
    expect(new Set(files).size).toBe(2);
    expect(
      files.every(
        (f) => f.endsWith("/collision-a/orders.ts") || f.endsWith("/collision-b/orders.ts"),
      ),
    ).toBe(true);
  });

  it("rejects a driver verb whose key is not a camelCase call-address identifier", async () => {
    const app = createAttestApp(baseConfig());
    const catalog = app.registerSurface(defineSurface({ id: "catalog" }));
    app.registerDrivers({ surface: catalog, root: driverRoot("badverb/") });
    const err = await expectFinalizeError(app);
    expect(codes(err)).toEqual(["attest.drivers.invalid-verb-id"]);
    const detail = diagnosticSchema.parse(err.diagnostics[0]).detail;
    expect(detail?.offender).toBe("catalog/catalog/list_items");
    expect(detail?.verb).toBe("list_items");
  });
});
