import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  CompileError,
  type CompiledCorpus,
  classifyScenarioParams,
  compileCorpus,
} from "../../src/compiler/index.js";
import { parseRunSpecV2 } from "../../src/contracts/index.js";
import {
  type AliasCorpus,
  type AttestConfig,
  compileParsedFeature,
  parseAttestConfig,
  parseFeature,
} from "../../src/index.js";
import { must } from "../helpers/must.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, "..", "fixtures");

interface ConfigOverrides {
  personas?: string;
  features?: string;
  businessActions?: string;
  verifications?: string;
}

function configFor(
  corpusDir: string,
  ambiguity: "fail" | "warn" = "fail",
  overrides: ConfigOverrides = {},
): AttestConfig {
  return parseAttestConfig({
    project: {
      name: "fixture",
      acceptanceRoot: pathToFileURL(`${resolve(FIXTURES, corpusDir)}/`),
      features: overrides.features ?? "features/**/*.feature",
      businessActions: overrides.businessActions ?? "business-actions/**/*.md",
      verifications: overrides.verifications ?? "verifications/**/*.md",
      compiledRoot: "compiled",
    },
    compiler: {
      excludedTags: ["@pending", "@speculative", "@wip"],
      phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
      ambiguity,
      requireFreshBeforeExpand: true,
      runSpecVersion: 2,
    },
    personas: overrides.personas ?? "personas.md",
    evidence: { runsRoot: "runs", cacheRoot: "cache" },
  });
}

function findScenario(corpus: CompiledCorpus, feature: string, name: string) {
  const f = must(corpus.features.find((x) => x.feature === feature));
  return must(f.artifact.scenarios.find((s) => s.name === name));
}

describe("compileCorpus — deterministic compile of the fixture corpus (C2)", () => {
  it("produces byte-identical serialized artifacts across two independent compiles", () => {
    const a = compileCorpus(configFor("compiler-corpus"));
    const b = compileCorpus(configFor("compiler-corpus"));
    const serialize = (c: CompiledCorpus) =>
      c.features.map((f) => `=== ${f.feature} ===\n${f.serialized}`).join("");
    expect(serialize(a)).toBe(serialize(b));
    // Determinism over an empty set is vacuous.
    expect(a.features.length).toBeGreaterThan(0);
  });

  it("emits every step spec as a valid RunSpec v2", () => {
    const corpus = compileCorpus(configFor("compiler-corpus"));
    let steps = 0;
    for (const f of corpus.features) {
      for (const s of f.artifact.scenarios) {
        for (const step of s.steps) {
          expect(() => parseRunSpecV2(step.spec)).not.toThrow();
          steps++;
        }
      }
    }
    expect(steps).toBeGreaterThan(0);
  });
});

describe("multi-persona: the inviter acts, the invitee is a parameter", () => {
  const corpus = compileCorpus(configFor("compiler-corpus"));
  const scenario = findScenario(
    corpus,
    "features/workspace/team-invite.feature",
    "Gabe invites Riley, who joins",
  );

  it("binds the invite step to the inviter (gabe), not the last-named token (riley)", () => {
    const invite = must(scenario.steps.find((s) => s.stepText.startsWith("Gabe invites Riley")));
    expect(invite.persona).toBe("gabe");
    expect(invite.params).toMatchObject({ PERSONA2: "Riley" });
  });

  it("routes Riley's own join step to riley", () => {
    const join = must(scenario.steps.find((s) => s.stepText === "Riley opens the invite link"));
    expect(join.persona).toBe("riley");
  });

  it("declares PERSONA2 and WORKSPACE_NAME as capture inputs", () => {
    expect(scenario.inputs).toEqual([
      { name: "PERSONA2", source: "capture", required: true },
      { name: "WORKSPACE_NAME", source: "capture", required: true },
    ]);
  });

  it("classifies the cross-step export and persona defaults, never a caller", () => {
    const classes = classifyScenarioParams(scenario);
    expect(classes.get("WORKSPACE_SLUG")).toBe("export");
    expect(classes.get("EMAIL")).toBe("persona-default");
    expect([...classes.values()]).not.toContain("caller");
  });
});

describe("Scenario Outline: rows unexpanded, column is an outline-row input", () => {
  const corpus = compileCorpus(configFor("compiler-corpus"));
  const scenario = findScenario(
    corpus,
    "features/navigation/sections.feature",
    "Riley browses the workspace sections",
  );

  it("keeps Examples rows unexpanded, keyed by raw header", () => {
    expect(scenario.rows).toEqual([
      { section: "overview" },
      { section: "members" },
      { section: "settings" },
    ]);
  });

  it("classifies the <section> column as an outline-row input, never a capture", () => {
    const col = must(scenario.inputs.find((i) => i.name === "SECTION"));
    expect(col.source).toBe("outline-row");
    for (const step of scenario.steps) {
      expect(step.params?.SECTION).toBeUndefined();
    }
  });
});

describe("tag exclusion + pronoun binding + fast fallback", () => {
  const corpus = compileCorpus(configFor("compiler-corpus"));
  const feature = must(
    corpus.features.find((f) => f.feature === "features/onboarding/registration.feature"),
  );

  it("excludes the @wip scenario by tag, carrying no stepText", () => {
    const tagged = feature.artifact.excluded.filter((e) => e.reason === "tag");
    expect(tagged.length).toBeGreaterThan(0);
    for (const e of tagged) expect(e.stepText).toBeUndefined();
    expect(tagged.some((e) => e.name === "SSO onboarding is not built yet")).toBe(true);
  });

  it("binds a pronoun-subject step to the last-named actor and captures the quoted arg", () => {
    const scenario = must(
      feature.artifact.scenarios.find((s) => s.name === "A returning user creates a workspace"),
    );
    const create = must(scenario.steps.find((s) => s.stepText.startsWith("she creates")));
    expect(create.persona).toBe("riley");
    expect(create.params).toMatchObject({ WORKSPACE_NAME: "Aurora" });
    const register = must(scenario.steps.find((s) => s.stepText.startsWith("Riley registers")));
    expect(register.source.l2File).toBe("business-actions/register-account.md");
  });
});

describe("deterministic rejection of corrupt corpora (C9)", () => {
  it("records an unmatched step as a soft exclusion naming the offending step", () => {
    const onWarn = vi.fn();
    const corpus = compileCorpus(configFor("compiler-corpus-unmatched"), { onWarn });
    const feature = must(corpus.features[0]);
    const unmatched = feature.artifact.excluded.find((e) => e.reason === "unmatched-step");
    expect(unmatched).toMatchObject({
      reason: "unmatched-step",
      stepText: "Gabe teleports to the moon",
    });
    expect(feature.artifact.scenarios).toEqual([]);
    expect(corpus.warnings).toHaveLength(1);
    expect(corpus.warnings[0]).toContain(
      'features/unmatched.feature: scenario "A step nobody authored"',
    );
    expect(corpus.warnings[0]).toContain('"Gabe teleports to the moon"');
    expect(onWarn).toHaveBeenCalledWith(corpus.warnings[0]);
  });

  it("hard-errors on an ambiguous step under ambiguity: fail, naming the step and both files", () => {
    let thrown: unknown;
    try {
      compileCorpus(configFor("compiler-corpus-ambiguous", "fail"));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(CompileError);
    const msg = (thrown as Error).message;
    expect(msg).toMatch(/AMBIGUOUS/i);
    expect(msg).toContain("does the ambiguous thing");
    expect(msg).toContain("business-actions/action-one.md");
    expect(msg).toContain("business-actions/action-two.md");
  });

  it("under ambiguity: warn, picks the first claimant deterministically and compiles", () => {
    const a = compileCorpus(configFor("compiler-corpus-ambiguous", "warn"));
    const b = compileCorpus(configFor("compiler-corpus-ambiguous", "warn"));
    const step = must(a.features[0]?.artifact.scenarios[0]?.steps[0]);
    expect(step.source.l2File).toBe("business-actions/action-one.md");
    expect(a.features[0]?.serialized).toBe(b.features[0]?.serialized);
  });

  it("under ambiguity: warn, picks the FIRST claimant and never re-ranks across files by specificity", () => {
    // action-beta is more specific but sorts later, in a second file. The matcher
    // never ranks across files, so warn picks the first claimant in corpus-walk
    // order (alpha). Re-ranking by placeholder count would wrongly pick beta.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const a = compileCorpus(configFor("compiler-corpus-ambiguity-specificity", "warn"));
      const b = compileCorpus(configFor("compiler-corpus-ambiguity-specificity", "warn"));
      const step = must(a.features[0]?.artifact.scenarios[0]?.steps[0]);
      expect(step.source.l2File).toBe("business-actions/action-alpha.md");
      expect(step.source.alias).toBe("{persona} does {what}");
      expect(a.features[0]?.serialized).toBe(b.features[0]?.serialized);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("under ambiguity: warn, RECORDS the ambiguity via a diagnostic naming the step and the picked file", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      compileCorpus(configFor("compiler-corpus-ambiguous", "warn"));
      const msgs = warnSpy.mock.calls.map((c) => String(c[0]));
      const hit = msgs.find((m) => /AMBIGUOUS/.test(m) && m.includes("does the ambiguous thing"));
      expect(hit).toBeDefined();
      expect(hit).toContain("business-actions/action-one.md");
      expect(hit).toContain("business-actions/action-two.md");
      expect(hit).toMatch(/picked business-actions\/action-one\.md/);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("hard-errors (CompileError) on §4.3 corpus defects (C1/C9)", () => {
  // outlineInfo validates the Examples header before any step matching, so an
  // empty corpus is enough to reach it.
  const EMPTY_CORPUS: AliasCorpus = { actions: [], verifications: [] };
  const PERSONAS = new Set(["gabe"]);
  const compile = (src: string) =>
    compileParsedFeature(
      parseFeature(src, "features/bad.feature"),
      EMPTY_CORPUS,
      PERSONAS,
      "/nonexistent-root",
    );

  it("rejects an Examples header that is not a shell-safe lowercase identifier", () => {
    const src = `Feature: Bad outline header
  Scenario Outline: rows
    When Gabe does <thing>

    Examples:
      | Bad-Header |
      | x          |
`;
    expect(() => compile(src)).toThrow(CompileError);
    expect(() => compile(src)).toThrow(/Examples column "Bad-Header" must match/);
  });

  it("rejects a duplicate Examples header within one block (silent cell overwrite)", () => {
    const src = `Feature: Duplicate outline header
  Scenario Outline: rows
    When Gabe opens <section>

    Examples:
      | section | section |
      | a       | b       |
`;
    expect(() => compile(src)).toThrow(CompileError);
    expect(() => compile(src)).toThrow(/"section" is declared twice in one block/);
  });

  it("rejects Examples blocks with inconsistent column signatures", () => {
    const src = `Feature: Inconsistent outline headers
  Scenario Outline: rows
    When Gabe opens <section>

    Examples:
      | section |
      | a       |

    Examples:
      | region |
      | b      |
`;
    expect(() => compile(src)).toThrow(CompileError);
    expect(() => compile(src)).toThrow(/inconsistent .*columns/);
  });

  it("rejects a capture whose name collides with an Examples column", () => {
    let thrown: unknown;
    try {
      compileCorpus(configFor("compiler-corpus-collision"));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(CompileError);
    const msg = (thrown as Error).message;
    expect(msg).toMatch(/capture "NAME".*collides with Examples column "NAME"/);
    expect(msg).toContain("registers as Aurora");
  });

  it("wraps an unparseable matched fence into a CompileError naming the step", () => {
    let thrown: unknown;
    try {
      compileCorpus(configFor("compiler-corpus-badfence"));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(CompileError);
    const msg = (thrown as Error).message;
    expect(msg).toContain('step "Gabe does the broken thing"');
    expect(msg).toMatch(/schema:/);
  });
});

describe("consumes config plumbing: persona path + corpus globs (C5/C6)", () => {
  it("fingerprints the CONFIGURED persona corpus path, not a hardcoded personas.md", () => {
    // This fixture has people.md and no personas.md, so a compiler hardcoding
    // "personas.md" fails with ENOENT.
    const corpus = compileCorpus(
      configFor("compiler-corpus-personas-path", "fail", { personas: "people.md" }),
    );
    const feature = must(corpus.features[0]);
    const inputs = feature.artifact.fingerprint.inputs;
    const paths = inputs.map((i) => i.path);
    expect(paths).toContain("people.md");
    expect(paths).not.toContain("personas.md");
    // Must be the real git blob id of people.md (`git hash-object`), not just a
    // stable hash: verify diffs it against a live tree.
    const peopleOid = must(inputs.find((i) => i.path === "people.md")).oid;
    expect(peopleOid).toBe("278b435bcfa1fb4d6a81300942878735855359b1");
  });

  it("rejects a features glob whose shape the recursive walk cannot honor", () => {
    expect(() =>
      compileCorpus(configFor("compiler-corpus", "fail", { features: "specs/deep/one.feature" })),
    ).toThrow(/project\.features .* is not a corpus glob the compiler can honor/);
  });

  it("rejects a businessActions glob with a mismatched extension", () => {
    expect(() =>
      compileCorpus(
        configFor("compiler-corpus", "fail", { businessActions: "business-actions/**/*.txt" }),
      ),
    ).toThrow(/project\.businessActions .* is not a corpus glob/);
  });

  it("compiles a RELOCATED + NESTED L2 corpus, recording the actual witness path", () => {
    const corpus = compileCorpus(
      configFor("compiler-corpus-relocated", "fail", {
        businessActions: "l2-actions/**/*.md",
      }),
    );
    const step = must(corpus.features[0]?.artifact.scenarios[0]?.steps[0]);
    expect(step.source.l2File).toBe("l2-actions/nested/greet.md");
    expect(step.source.alias).toBe("{persona} greets the crowd");
  });
});
