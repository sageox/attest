// A repeat compile of the same corpus enumerates the filesystem in the same
// order, so it cannot show that the compiler's walks are sorted. This file
// reverses readdirSync to force a different discovery order.
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ResolvedDriver } from "../../src/index.js";

const discovery = vi.hoisted(() => ({ reverse: false }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const realReaddir = actual.readdirSync as (...a: unknown[]) => unknown;
  return {
    ...actual,
    // Cast the whole function to sidestep readdirSync's overload set; the walkers
    // only call the string-returning overload.
    readdirSync: ((...args: unknown[]) => {
      const result = realReaddir(...args);
      return discovery.reverse && Array.isArray(result) ? [...result].reverse() : result;
    }) as typeof actual.readdirSync,
  };
});

// Imported after the mock is registered so the compiler binds the wrapped fs.
const { compileCorpus, emitCorpus } = await import("../../src/compiler/index.js");
const { parseAttestConfig } = await import("../../src/index.js");
const { must } = await import("../helpers/must.js");
const { cpSync, mkdtempSync, readFileSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");

const HERE = resolve(fileURLToPath(import.meta.url), "..");
const FIXTURES = resolve(HERE, "..", "fixtures");

function configFor(corpusDir: string, ambiguity: "fail" | "warn" = "fail") {
  return parseAttestConfig({
    project: {
      name: "fixture",
      acceptanceRoot: pathToFileURL(`${resolve(FIXTURES, corpusDir)}/`),
      features: "features/**/*.feature",
      businessActions: "business-actions/**/*.md",
      verifications: "verifications/**/*.md",
      compiledRoot: "compiled",
    },
    compiler: {
      excludedTags: ["@pending", "@speculative", "@wip"],
      phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
      ambiguity,
      requireFreshBeforeExpand: true,
      runSpecVersion: 2,
    },
    personas: "personas.md",
    evidence: { runsRoot: "runs", cacheRoot: "cache" },
  });
}

const serialize = (corpus: { features: { feature: string; serialized: string }[] }) =>
  corpus.features.map((f) => `=== ${f.feature} ===\n${f.serialized}`).join("");

function compileWith(reverse: boolean, corpusDir: string, ambiguity?: "fail" | "warn") {
  discovery.reverse = reverse;
  try {
    return compileCorpus(configFor(corpusDir, ambiguity));
  } finally {
    discovery.reverse = false;
  }
}

describe("compileCorpus — determinism across input-discovery order (C2)", () => {
  it("emits identical bytes when the feature-tree walk is enumerated in reverse (walkFeatures sort)", () => {
    const sorted = compileWith(false, "compiler-corpus");
    const reversed = compileWith(true, "compiler-corpus");
    expect(sorted.features.length).toBeGreaterThan(1);
    expect(serialize(reversed)).toBe(serialize(sorted));
    expect(reversed.features.map((f) => f.feature)).toEqual(sorted.features.map((f) => f.feature));
  });

  it("emits identical bytes when the alias-corpus walk is enumerated in reverse (walkDir sort)", () => {
    const sorted = compileWith(false, "compiler-corpus-ambiguous", "warn");
    const reversed = compileWith(true, "compiler-corpus-ambiguous", "warn");
    const pick = (c: typeof sorted) =>
      must(c.features[0]?.artifact.scenarios[0]?.steps[0]).source.l2File;
    expect(pick(sorted)).toBe("business-actions/action-one.md");
    expect(pick(reversed)).toBe(pick(sorted));
    expect(serialize(reversed)).toBe(serialize(sorted));
  });
});

describe("emitCorpus — emitted bytes are identical across input-discovery order (C2/C5)", () => {
  // Each emit run gets its own copy of the corpus, so the first run's compiled/
  // output cannot influence the second.
  let tmp: string;
  let rootA: string;
  let rootB: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "attest-emit-order-"));
    rootA = join(tmp, "a");
    rootB = join(tmp, "b");
    for (const root of [rootA, rootB]) {
      cpSync(resolve(FIXTURES, "compiler-corpus"), root, { recursive: true });
    }
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  // Emission resolves every emitted call address against this registry, so it
  // must cover every address the fixture corpus emits.
  const noop = () => ({});
  const DRIVERS: ResolvedDriver[] = [
    {
      surface: "web",
      moduleId: "registration",
      specifier: "registration.ts",
      sourceUrl: new URL("file:///synthetic/drivers/registration.ts"),
      verbs: { submit: noop },
    },
    {
      surface: "web",
      moduleId: "welcome",
      specifier: "welcome.ts",
      sourceUrl: new URL("file:///synthetic/drivers/welcome.ts"),
      verbs: { getSignedInState: noop },
    },
    {
      surface: "web",
      moduleId: "invite",
      specifier: "invite.ts",
      sourceUrl: new URL("file:///synthetic/drivers/invite.ts"),
      verbs: { open: noop },
    },
    {
      surface: "web",
      moduleId: "navigation",
      specifier: "navigation.ts",
      sourceUrl: new URL("file:///synthetic/drivers/navigation.ts"),
      verbs: { open: noop },
    },
    {
      surface: "web",
      moduleId: "workspace",
      specifier: "workspace.ts",
      sourceUrl: new URL("file:///synthetic/drivers/workspace.ts"),
      verbs: { create: noop, invite: noop, archive: noop },
    },
  ];

  function configForRoot(rootAbs: string) {
    return parseAttestConfig({
      project: {
        name: "fixture",
        acceptanceRoot: pathToFileURL(`${rootAbs}/`),
        features: "features/**/*.feature",
        businessActions: "business-actions/**/*.md",
        verifications: "verifications/**/*.md",
        compiledRoot: "compiled",
      },
      compiler: {
        excludedTags: ["@pending", "@speculative", "@wip"],
        phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
        ambiguity: "fail",
        requireFreshBeforeExpand: true,
        runSpecVersion: 2,
      },
      personas: "personas.md",
      evidence: { runsRoot: "runs", cacheRoot: "cache" },
    });
  }

  function emitWith(reverse: boolean, rootAbs: string) {
    discovery.reverse = reverse;
    try {
      return emitCorpus(configForRoot(rootAbs), DRIVERS);
    } finally {
      discovery.reverse = false;
    }
  }

  it("artifacts AND manifest are byte-identical when every corpus walk is enumerated in reverse", () => {
    const sorted = emitWith(false, rootA);
    const reversed = emitWith(true, rootB);
    expect(sorted.artifacts.length).toBeGreaterThan(1);
    expect(reversed.artifacts.map((a) => a.path)).toEqual(sorted.artifacts.map((a) => a.path));
    reversed.artifacts.forEach((a, i) => {
      expect(a.bytes).toBe(must(sorted.artifacts[i]).bytes);
      expect(readFileSync(join(rootB, a.path), "utf8")).toBe(a.bytes);
    });
    expect(reversed.manifestBytes).toBe(sorted.manifestBytes);
    expect(readFileSync(join(rootB, reversed.manifestPath), "utf8")).toBe(sorted.manifestBytes);
  });
});
