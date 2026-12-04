import { describe, expect, it } from "vitest";
import { createAttestApp, defineSurface } from "../../src/index.js";

// Pins the class: every public registration entry point crossed with every
// representative forged shape. Add new shapes here, not one-off tests.

const baseConfig = {
  project: {
    name: "probe",
    acceptanceRoot: new URL("./", import.meta.url),
    features: "features/**/*.feature",
    businessActions: "business-actions/*.md",
    verifications: "verifications/*.md",
    compiledRoot: "compiled",
  },
  compiler: {
    excludedTags: ["@wip"],
    phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
    ambiguity: "fail",
    requireFreshBeforeExpand: true,
    runSpecVersion: 2,
  },
  personas: "personas.md",
  evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
} as const;

type App = ReturnType<typeof createAttestApp>;
const makeApp = () =>
  createAttestApp(baseConfig as unknown as Parameters<typeof createAttestApp>[0]);
const forgeSurface = (app: App) => app.registerSurface as unknown as (d: unknown) => unknown;
const forgeDrivers = (app: App) => app.registerDrivers as unknown as (r: unknown) => void;
const forgeExecutor = (app: App) =>
  app.registerExecutor as unknown as (t: unknown, o?: unknown) => void;

const forged: Array<[string, unknown]> = [
  ["null", null],
  ["undefined", undefined],
  ["number", 42],
  ["string", "x"],
  ["array", []],
  ["fn", () => {}],
  ["date", new Date(0)],
  ["proto-smuggle", Object.create({ id: "web", title: "W" })],
  ["root-null", { surface: { kind: "attest.surfaceRef", id: "web" }, root: null }],
  ["root-num", { surface: { kind: "attest.surfaceRef", id: "web" }, root: 5 }],
];

describe("forged registration class probe", () => {
  for (const [name, bad] of forged) {
    it(`registerSurface(${name}) aggregates, never raw-throws`, async () => {
      const app = makeApp();
      forgeSurface(app)(bad);
      await expect(app.finalize()).rejects.toMatchObject({ name: "AttestError" });
    });
    it(`registerDrivers(${name}) aggregates, never raw-throws`, async () => {
      const app = makeApp();
      app.registerSurface(defineSurface({ id: "web", title: "Web" }));
      forgeDrivers(app)(bad);
      await expect(app.finalize()).rejects.toMatchObject({ name: "AttestError" });
    });
    it(`registerExecutor(${name}) aggregates, never raw-throws`, async () => {
      const app = makeApp();
      forgeExecutor(app)(bad);
      await expect(app.finalize()).rejects.toMatchObject({ name: "AttestError" });
    });
    it(`registerExecutor override (${name}) aggregates, never raw-throws`, async () => {
      const app = makeApp();
      const { fakeExecutor } = await import("../helpers/fake-executor.js");
      forgeExecutor(app)(fakeExecutor, bad);
      const r = app.finalize();
      // undefined override is legal; everything else must aggregate
      if (name === "undefined") {
        await expect(r).resolves.toBeDefined();
      } else {
        await expect(r).rejects.toMatchObject({ name: "AttestError" });
      }
    });
  }
});
