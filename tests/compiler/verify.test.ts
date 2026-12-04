// Table-driven so a new manifest input class without a row here is visible at
// review time.
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  SELECTION_MANIFEST_FILENAME,
  type StaleClass,
  buildCurrentSelectionManifest,
  compareSelectionManifest,
  emitCorpus,
  verifySelection,
} from "../../src/compiler/index.js";
import { type AttestConfig, type ResolvedDriver, parseAttestConfig } from "../../src/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, "..", "fixtures");

// Must cover every address the fixture corpus emits, or emission's address
// check fails.
const noop = () => ({});
function makeDrivers(): ResolvedDriver[] {
  return [
    {
      surface: "web",
      moduleId: "registration",
      specifier: "registration.ts",
      sourceUrl: new URL("file:///synthetic/drivers/registration.ts"),
      verbs: { submit: noop, open: noop },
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
}

interface ConfigTweaks {
  excludedTags?: string[];
  ambiguity?: "fail" | "warn";
  phaseBuckets?: { Given: string; When: string; Then: string };
  features?: string;
  requireFreshBeforeExpand?: boolean;
}

function configFor(rootAbs: string, tweaks: ConfigTweaks = {}): AttestConfig {
  return parseAttestConfig({
    project: {
      name: "fixture",
      acceptanceRoot: pathToFileURL(`${rootAbs}/`),
      features: tweaks.features ?? "features/**/*.feature",
      businessActions: "business-actions/**/*.md",
      verifications: "verifications/**/*.md",
      compiledRoot: "compiled",
    },
    compiler: {
      excludedTags: tweaks.excludedTags ?? ["@wip", "@pending", "@speculative"],
      phaseBuckets: tweaks.phaseBuckets ?? { Given: "fast", When: "primary", Then: "verification" },
      ambiguity: tweaks.ambiguity ?? "fail",
      requireFreshBeforeExpand: tweaks.requireFreshBeforeExpand ?? true,
      runSpecVersion: 2,
    },
    personas: "personas.md",
    evidence: { runsRoot: "runs", cacheRoot: "cache" },
  });
}

describe("verifySelection — per-class freshness gate (C6)", () => {
  let tmp: string;
  let root: string;
  let config: AttestConfig;
  let drivers: ResolvedDriver[];
  let manifestAbs: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "attest-verify-"));
    root = join(tmp, "acceptance");
    cpSync(join(FIXTURES, "compiler-corpus"), root, { recursive: true });
    config = configFor(root);
    drivers = makeDrivers();
    emitCorpus(config, drivers);
    manifestAbs = join(root, "compiled", SELECTION_MANIFEST_FILENAME);
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function staleClasses(cfg: AttestConfig = config, drv: ResolvedDriver[] = drivers): StaleClass[] {
    const outcome = verifySelection(cfg, drv);
    if (outcome.fresh) return [];
    return [...new Set(outcome.stale.map((s) => s.class))];
  }

  it("reports fresh for an unchanged corpus + config + registry", () => {
    const outcome = verifySelection(config, drivers);
    expect(outcome.fresh).toBe(true);
    if (outcome.fresh) {
      expect(outcome.manifest.version).toBe(1);
    }
  });

  it("stays fresh when config merely reorders excluded tags (set semantics)", () => {
    const reordered = configFor(root, {
      excludedTags: ["@speculative", "@wip", "@pending"],
    });
    expect(verifySelection(reordered, drivers).fresh).toBe(true);
  });

  interface ClassCase {
    clazz: StaleClass;
    detailIncludes: string;
    mutate: () => {
      config?: AttestConfig;
      drivers?: ResolvedDriver[];
      restore: () => void;
    };
  }

  function fileEdit(rel: string, edit: (original: string) => string) {
    const abs = join(root, rel);
    const original = readFileSync(abs, "utf8");
    writeFileSync(abs, edit(original));
    return { restore: () => writeFileSync(abs, original) };
  }

  const cases: ClassCase[] = [
    {
      clazz: "feature",
      detailIncludes: "features/onboarding/registration.feature changed",
      mutate: () =>
        fileEdit("features/onboarding/registration.feature", (s) => `${s}\n# drift comment\n`),
    },
    {
      clazz: "l2-doc",
      detailIncludes: "business-actions/register-account.md changed",
      mutate: () =>
        fileEdit("business-actions/register-account.md", (s) => `${s}\n<!-- drift -->\n`),
    },
    {
      clazz: "l2-doc",
      detailIncludes: "verifications/signed-in.md was removed",
      mutate: () => {
        const abs = join(root, "verifications/signed-in.md");
        const original = readFileSync(abs, "utf8");
        unlinkSync(abs);
        return { restore: () => writeFileSync(abs, original) };
      },
    },
    {
      clazz: "l2-doc",
      detailIncludes: "business-actions/brand-new.md was added",
      mutate: () => {
        // A new L2 doc that matches nothing today still flips stale: it can claim
        // or ambiguate a later step.
        const abs = join(root, "business-actions/brand-new.md");
        writeFileSync(abs, "# Placeholder L2 (synthetic)\n");
        return { restore: () => unlinkSync(abs) };
      },
    },
    {
      clazz: "persona-corpus",
      detailIncludes: "personas.md changed",
      mutate: () => fileEdit("personas.md", (s) => `${s}\n<!-- persona rules drift -->\n`),
    },
    {
      clazz: "excluded-tags",
      detailIncludes: "excludedTags changed",
      mutate: () => ({
        config: configFor(root, {
          excludedTags: ["@wip", "@pending", "@speculative", "@nightly"],
        }),
        restore: () => {},
      }),
    },
    {
      clazz: "matcher-policy",
      detailIncludes: "matcherPolicy changed",
      mutate: () => ({
        config: configFor(root, { ambiguity: "warn" }),
        restore: () => {},
      }),
    },
    {
      clazz: "phase-buckets",
      detailIncludes: "phaseBuckets changed",
      mutate: () => ({
        config: configFor(root, {
          phaseBuckets: { Given: "primary", When: "primary", Then: "verification" },
        }),
        restore: () => {},
      }),
    },
    {
      clazz: "corpus-globs",
      detailIncludes: "corpusGlobs changed",
      mutate: () => ({
        // Same base dir, different declared glob string: discovery lands on the
        // same files.
        config: configFor(root, { features: "features/*.feature" }),
        restore: () => {},
      }),
    },
    {
      clazz: "driver-registry",
      detailIncludes: "driver registry signature changed",
      mutate: () => {
        const mutated = makeDrivers();
        mutated[4] = { ...mutated[4], verbs: { create: noop, invite: noop, retire: noop } };
        return { drivers: mutated, restore: () => {} };
      },
    },
    {
      clazz: "app-config",
      detailIncludes: "compile-relevant app config changed",
      mutate: () => ({
        config: configFor(root, { requireFreshBeforeExpand: false }),
        restore: () => {},
      }),
    },
    {
      clazz: "compiler-version",
      detailIncludes: "compiled by compiler 999",
      mutate: () =>
        fileEdit(`compiled/${SELECTION_MANIFEST_FILENAME}`, (s) =>
          s.replace('"compilerVersion": "1"', '"compilerVersion": "999"'),
        ),
    },
    {
      clazz: "run-spec-version",
      detailIncludes: "compiled for RunSpec v999",
      mutate: () =>
        fileEdit(`compiled/${SELECTION_MANIFEST_FILENAME}`, (s) =>
          s.replace('"runSpecVersion": 2', '"runSpecVersion": 999'),
        ),
    },
    {
      clazz: "manifest-version",
      detailIncludes: "manifest version 999",
      mutate: () =>
        fileEdit(`compiled/${SELECTION_MANIFEST_FILENAME}`, (s) =>
          s.replace('"version": 1', '"version": 999'),
        ),
    },
  ];

  it.each(cases.map((c) => [c.clazz, c] as const))(
    "names input class %s: mutate → stale(class) → restore → fresh",
    (_label, c) => {
      // Baseline must be fresh or the mutation proves nothing.
      expect(verifySelection(config, drivers).fresh).toBe(true);

      const { config: cfg, drivers: drv, restore } = c.mutate();
      const outcome = verifySelection(cfg ?? config, drv ?? drivers);
      expect(outcome.fresh).toBe(false);
      if (!outcome.fresh) {
        expect([...new Set(outcome.stale.map((s) => s.class))]).toEqual([c.clazz]);
        expect(outcome.stale.map((s) => s.detail).join("; ")).toContain(c.detailIncludes);
      }

      restore();
      expect(verifySelection(config, drivers).fresh).toBe(true);
    },
  );

  it("reports every mismatched class at once, not just the first", () => {
    const editFeature = fileEdit(
      "features/onboarding/registration.feature",
      (s) => `${s}\n# drift\n`,
    );
    const editPersonas = fileEdit("personas.md", (s) => `${s}\n<!-- drift -->\n`);
    expect(staleClasses().sort()).toEqual(["feature", "persona-corpus"]);
    editFeature.restore();
    editPersonas.restore();
    expect(verifySelection(config, drivers).fresh).toBe(true);
  });

  it("names manifest-missing when the corpus was never compiled", () => {
    unlinkSync(manifestAbs);
    expect(staleClasses()).toEqual(["manifest-missing"]);
  });

  it("names manifest-unparseable for corrupt/truncated manifest bytes", () => {
    const bytes = readFileSync(manifestAbs, "utf8");
    writeFileSync(manifestAbs, bytes.slice(0, Math.floor(bytes.length / 2)));
    expect(staleClasses()).toEqual(["manifest-unparseable"]);
  });

  it("names manifest-shape when stamps match but the shape is hand-mangled", () => {
    const parsed = JSON.parse(readFileSync(manifestAbs, "utf8")) as Record<string, unknown>;
    parsed.smuggled = true;
    writeFileSync(manifestAbs, JSON.stringify(parsed));
    expect(staleClasses()).toEqual(["manifest-shape"]);
  });

  it("names persona-corpus (never throws) when personas.md is deleted after compile", () => {
    // The persona corpus path is fixed by config and always read during
    // recompute, so a deleted personas.md makes that read throw ENOENT.
    expect(verifySelection(config, drivers).fresh).toBe(true);

    const personaAbs = join(root, "personas.md");
    const original = readFileSync(personaAbs, "utf8");
    unlinkSync(personaAbs);

    const outcome = verifySelection(config, drivers);
    expect(outcome.fresh).toBe(false);
    if (!outcome.fresh) {
      expect(outcome.stale.map((s) => s.class)).toContain("persona-corpus");
      expect(outcome.stale.find((s) => s.class === "persona-corpus")?.detail).toContain(
        "personas.md",
      );
    }

    writeFileSync(personaAbs, original);
    expect(verifySelection(config, drivers).fresh).toBe(true);
  });

  // The manifest fingerprints inputs, never the compiled artifact bytes, so a
  // hand-edited or orphaned plan.json passes every input class. Only recompiling
  // and byte-comparing catches it.
  const REG_PLAN_REL = "compiled/onboarding/registration.plan.json";

  it("names artifact-tampered when a committed plan is hand-edited but inputs are clean", () => {
    expect(verifySelection(config, drivers).fresh).toBe(true);

    const planAbs = join(root, REG_PLAN_REL);
    const original = readFileSync(planAbs, "utf8");
    const parsed = JSON.parse(original) as Record<string, unknown>;
    const scenarios = parsed.scenarios as { steps: { params?: Record<string, string> }[] }[];
    const step = scenarios.flatMap((s) => s.steps).find((st) => st.params);
    const key = step?.params ? Object.keys(step.params)[0] : undefined;
    if (!step?.params || key === undefined) {
      throw new Error("fixture lacks a captured param to tamper");
    }
    step.params[key] = `${step.params[key]}-TAMPERED`;
    writeFileSync(planAbs, JSON.stringify(parsed));

    const outcome = verifySelection(config, drivers);
    expect(outcome.fresh).toBe(false);
    if (!outcome.fresh) {
      expect([...new Set(outcome.stale.map((s) => s.class))]).toEqual(["artifact-tampered"]);
      expect(outcome.stale[0]?.detail).toContain(REG_PLAN_REL);
    }

    writeFileSync(planAbs, original);
    expect(verifySelection(config, drivers).fresh).toBe(true);
  });

  it("names artifact-orphan for a committed plan whose feature no longer exists", () => {
    expect(verifySelection(config, drivers).fresh).toBe(true);

    // Copy a valid artifact to a path with no source feature: the orphan check
    // keys on the missing feature, not on bad bytes.
    const orphanAbs = join(root, "compiled/onboarding/ghost.plan.json");
    writeFileSync(orphanAbs, readFileSync(join(root, REG_PLAN_REL), "utf8"));

    const outcome = verifySelection(config, drivers);
    expect(outcome.fresh).toBe(false);
    if (!outcome.fresh) {
      expect(outcome.stale.map((s) => s.class)).toContain("artifact-orphan");
      expect(outcome.stale.find((s) => s.class === "artifact-orphan")?.detail).toContain(
        "compiled/onboarding/ghost.plan.json",
      );
    }

    unlinkSync(orphanAbs);
    expect(verifySelection(config, drivers).fresh).toBe(true);
  });

  it("names artifact-missing for a committed plan deleted while its feature remains", () => {
    expect(verifySelection(config, drivers).fresh).toBe(true);

    const planAbs = join(root, REG_PLAN_REL);
    unlinkSync(planAbs);

    const outcome = verifySelection(config, drivers);
    expect(outcome.fresh).toBe(false);
    if (!outcome.fresh) {
      expect(outcome.stale.map((s) => s.class)).toContain("artifact-missing");
      expect(outcome.stale.find((s) => s.class === "artifact-missing")?.detail).toContain(
        REG_PLAN_REL,
      );
    }

    emitCorpus(config, drivers);
    expect(existsSync(planAbs)).toBe(true);
    expect(verifySelection(config, drivers).fresh).toBe(true);
  });

  it("stays fresh after a rename because emitCorpus prunes the old artifact", () => {
    const oldFeature = join(root, "features/onboarding/registration.feature");
    const newFeature = join(root, "features/onboarding/enrollment.feature");
    cpSync(oldFeature, newFeature);
    unlinkSync(oldFeature);

    emitCorpus(config, drivers);

    expect(existsSync(join(root, REG_PLAN_REL))).toBe(false);
    expect(existsSync(join(root, "compiled/onboarding/enrollment.plan.json"))).toBe(true);
    expect(verifySelection(config, drivers).fresh).toBe(true);
  });

  it("compareSelectionManifest is pure and total over hand-built manifests", () => {
    const current = buildCurrentSelectionManifest(config, drivers);
    expect(compareSelectionManifest(current, current)).toEqual([]);
    const bumped = { ...current, runSpecVersion: 3 as never };
    expect(compareSelectionManifest(bumped, current).map((s) => s.class)).toEqual([
      "run-spec-version",
    ]);
  });
});
