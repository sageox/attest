import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// An fs seam over reads of the target plan.json, inert unless `active`. When
// active, the first read returns `original` and later reads return `swapped`,
// simulating a swap between verify's read and expand's read.
const fsRace = vi.hoisted(() => ({
  active: false,
  targetSuffix: "",
  original: "",
  swapped: "",
  reads: 0,
  /** When set, every read of the target throws an errno-shaped error with this code. */
  throwsCode: "",
}));

vi.mock("node:fs", async (importActual) => {
  const actual = await importActual<typeof import("node:fs")>();
  const matches = (p: unknown): p is string =>
    typeof p === "string" && p.replaceAll("\\", "/").endsWith(fsRace.targetSuffix);
  return {
    ...actual,
    // biome-ignore lint/suspicious/noExplicitAny: readFileSync is heavily overloaded; the shim forwards untouched
    readFileSync: (p: any, opts: any) => {
      if (fsRace.active && fsRace.targetSuffix && matches(p)) {
        fsRace.reads += 1;
        if (fsRace.throwsCode) {
          // Shaped like Node's own: the message names the absolute path, which a
          // caller must not copy into a portable artifact.
          const err = new Error(`${fsRace.throwsCode}: permission denied, open '${p}'`);
          (err as NodeJS.ErrnoException).code = fsRace.throwsCode;
          throw err;
        }
        return fsRace.reads === 1 ? fsRace.original : fsRace.swapped;
      }
      return (actual.readFileSync as (a: unknown, b: unknown) => unknown)(p, opts);
    },
  };
});

import {
  ExpandError,
  ScopeError,
  compileCorpus,
  emitCorpus,
  expandCorpus,
  expandWarmup,
  filterScenariosByName,
  readCorpus,
  readCorpusArtifacts,
  resolveFeatureScopes,
} from "../../src/compiler/index.js";
import { sha256ContentHashForFile } from "../../src/compiler/manifest.js";
import { parseRunPlanV1 } from "../../src/contracts/index.js";
import {
  type AttestConfig,
  type ExpandedRunPlan,
  type WarmupPlan,
  expandArtifact,
} from "../../src/index.js";
import { FIXTURE_DRIVERS, fixtureConfig } from "../helpers/compiler-fixture.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, "..", "fixtures");

const DRIVERS = FIXTURE_DRIVERS;

function configFor(rootAbs: string, requireFreshBeforeExpand = true): AttestConfig {
  return fixtureConfig(rootAbs, { requireFreshBeforeExpand });
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

describe("expandCorpus — compiled artifacts → ordered RunPlan v1 (C7)", () => {
  let tmp: string;
  let root: string;
  let config: AttestConfig;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "attest-expand-"));
    root = join(tmp, "acceptance");
    cpSync(join(FIXTURES, "compiler-corpus"), root, { recursive: true });
    config = configFor(root);
    emitCorpus(config, DRIVERS);
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function plansFor(feature: string, plans: ExpandedRunPlan[]): ExpandedRunPlan[] {
    return plans.filter((p) => p.feature === feature);
  }

  it("every expanded plan round-trips the RunPlan v1 trust-boundary parse", () => {
    const plans = expandCorpus(config, DRIVERS);
    expect(plans.length).toBeGreaterThan(0);
    for (const p of plans) {
      const reparsed = parseRunPlanV1(JSON.parse(JSON.stringify(p.plan)));
      expect(reparsed).toEqual(p.plan);
    }
  });

  it("expands a Scenario Outline row-major with row values substituted (snapshot)", () => {
    const plans = plansFor("features/navigation/sections.feature", expandCorpus(config, DRIVERS));
    // 3 Examples rows × 3 steps = 9 plans, rows outermost.
    expect(plans.length).toBe(9);
    const openOverview = plans[1];
    expect(openOverview.plan.steps[0]?.body?.section).toBe("overview");
    expect(openOverview.plan.steps[0]?.assert?.[0]?.expr).toBe('.data.section == "overview"');
    expect(plans).toMatchSnapshot();
  });

  it("fans out multi-persona scenarios in step order with stable actor binding (snapshot)", () => {
    const plans = plansFor("features/workspace/team-invite.feature", expandCorpus(config, DRIVERS));
    expect(plans.map((p) => p.persona)).toEqual(["gabe", "gabe", "gabe", "riley", "riley"]);
    const invite = plans[2];
    expect(invite.persona).toBe("gabe");
    expect(invite.plan.steps[0]?.body?.invitee).toBe("Riley");
    expect(plans).toMatchSnapshot();
  });

  it("threads the enclosing Gherkin Rule name onto every expanded plan", () => {
    // Needs a fixture that has a Rule: reading the wrong artifact field reports
    // `rule: null`, which looks the same as a Rule-less feature.
    const all = expandCorpus(config, DRIVERS);
    const ruled = plansFor("features/workspace/team-invite.feature", all);
    expect(ruled.length).toBeGreaterThan(0);
    expect(ruled.map((p) => p.rule)).toEqual(
      ruled.map(() => "Only invited people join a workspace"),
    );
    const unruled = plansFor("features/navigation/sections.feature", all);
    expect(unruled.length).toBeGreaterThan(0);
    expect(unruled.every((p) => p.rule === null)).toBe(true);
  });

  it("substitutes compile-time captures and leaves session-bound $VARs symbolic", () => {
    const plans = plansFor(
      "features/onboarding/registration.feature",
      expandCorpus(config, DRIVERS),
    );
    const createWorkspace = plans.find((p) => p.plan.spec.source.id === "create-workspace");
    expect(createWorkspace?.plan.steps[0]?.body?.name).toBe("Aurora");
    const register = plans.find((p) => p.plan.spec.source.id === "register-account");
    expect(register?.plan.steps[0]?.body?.password).toBe("$PASSWORD");
  });

  it("gives caller vars highest precedence over Examples-row values", () => {
    const plans = plansFor(
      "features/navigation/sections.feature",
      expandCorpus(config, DRIVERS, { vars: { SECTION: "forced-by-caller" } }),
    );
    expect(plans[1].plan.steps[0]?.body?.section).toBe("forced-by-caller");
  });

  // `String.prototype.replace` with a replacement string interprets `$1`, `$&` and
  // `$$`, so a `$`-bearing value would mangle the assertion literal while the body
  // kept the true value.
  it.each([
    ["$1boom", '.data.section == "$1boom"'],
    ["a$$b", '.data.section == "a$$b"'],
    ["x$&y", '.data.section == "x$&y"'],
  ])(
    "substitutes a $-bearing value verbatim into the assertion literal, matching the body (%s)",
    (value, expectedExpr) => {
      const plans = expandCorpus(config, DRIVERS, {
        name: "Riley browses the workspace sections",
        row: 0,
        vars: { SECTION: value },
      });
      const openStep = plans[1].plan.steps[0];
      expect(openStep?.body?.section).toBe(value);
      expect(openStep?.assert?.[0]?.expr).toBe(expectedExpr);
    },
  );

  it("expands deterministically: two runs produce deeply equal ordered plans", () => {
    expect(expandCorpus(config, DRIVERS)).toEqual(expandCorpus(config, DRIVERS));
  });

  it("keeps runtime-only values out of every committed artifact (C7)", () => {
    const runtimeSecret = "runtime-secret-hunter2-3f9a"; // synthetic, test-only
    const compiledDir = join(root, "compiled");
    const before = new Map(
      walkFiles(compiledDir).map((f) => [f, readFileSync(f, "utf8")] as const),
    );

    const plans = expandCorpus(config, DRIVERS, { vars: { PASSWORD: runtimeSecret } });
    // The runtime value must bind into the in-memory plans, or the scan below
    // proves nothing.
    const register = plans.find((p) => p.plan.spec.source.id === "register-account");
    expect(register?.plan.steps[0]?.body?.password).toBe(runtimeSecret);

    const after = walkFiles(compiledDir);
    expect(after).toEqual([...before.keys()]);
    for (const f of after) {
      const bytes = readFileSync(f, "utf8");
      expect(bytes).toBe(before.get(f));
      expect(bytes.includes(runtimeSecret)).toBe(false);
    }
  });

  it("refuses to expand when the corpus drifted, naming the stale class (requireFreshBeforeExpand)", () => {
    const featureAbs = join(root, "features/onboarding/registration.feature");
    const original = readFileSync(featureAbs, "utf8");
    writeFileSync(featureAbs, `${original}\n# drift\n`);
    expect(() => expandCorpus(config, DRIVERS)).toThrowError(ExpandError);
    expect(() => expandCorpus(config, DRIVERS)).toThrowError(/\[feature\].*registration\.feature/);
    writeFileSync(featureAbs, original);
    expect(() => expandCorpus(config, DRIVERS)).not.toThrow();
  });

  it("skips the gate only when requireFreshBeforeExpand is false (deliberate opt-out)", () => {
    const featureAbs = join(root, "features/onboarding/registration.feature");
    writeFileSync(featureAbs, `${readFileSync(featureAbs, "utf8")}\n# drift\n`);
    const ungated = configFor(root, false);
    expect(expandCorpus(ungated, DRIVERS).length).toBeGreaterThan(0);
  });

  it("rejects an out-of-range Examples row selection with an actionable error", () => {
    expect(() =>
      expandCorpus(config, DRIVERS, { name: "Riley browses the workspace sections", row: 9 }),
    ).toThrowError(/3 row\(s\); row 9 is out of range/);
  });

  it("selects one Examples row when asked", () => {
    const plans = expandCorpus(config, DRIVERS, {
      name: "Riley browses the workspace sections",
      row: 2,
    });
    expect(plans.length).toBe(3);
    expect(plans[1].plan.scenario).toBe("Riley browses the workspace sections");
    expect(plans[1].plan.steps[0]?.body?.section).toBe("settings");
    expect(plans[1].plan.planId).toBe("riley-browses-the-workspace-sections-i0-r2-s1");
  });

  it("rejects an unknown scenario name selection", () => {
    expect(() => expandCorpus(config, DRIVERS, { name: "No Such Scenario" })).toThrowError(
      /no scenario named "No Such Scenario"/,
    );
  });

  it("filters by tags without resurrecting compile-time exclusions", () => {
    expect(expandCorpus(config, DRIVERS, { tags: ["wip"] })).toEqual([]);
  });

  it("filters by scenario name without resurrecting compile-time exclusions", () => {
    expect(
      expandCorpus(config, DRIVERS, { scenarios: ["SSO onboarding is not built yet"] }),
    ).toEqual([]);
  });

  const PLAN_REL = "compiled/onboarding/registration.plan.json";

  it("refuses a byte-truncated committed plan with an ExpandError naming the file", () => {
    const ungated = configFor(root, false); // gate off so the reader guard is what fires
    const planAbs = join(root, PLAN_REL);
    const original = readFileSync(planAbs, "utf8");
    expect(expandCorpus(ungated, DRIVERS).length).toBeGreaterThan(0);

    writeFileSync(planAbs, original.slice(0, Math.floor(original.length / 2)));
    expect(() => expandCorpus(ungated, DRIVERS)).toThrowError(ExpandError);
    expect(() => expandCorpus(ungated, DRIVERS)).toThrowError(
      /onboarding\/registration\.plan\.json is not parseable JSON/,
    );

    writeFileSync(planAbs, original);
    expect(expandCorpus(ungated, DRIVERS).length).toBeGreaterThan(0);
  });

  it("refuses a schema-invalid committed plan with an ExpandError naming the file", () => {
    const ungated = configFor(root, false);
    const planAbs = join(root, PLAN_REL);
    const original = readFileSync(planAbs, "utf8");
    const parsed = JSON.parse(original) as Record<string, unknown>;
    parsed.smuggled = true;
    writeFileSync(planAbs, JSON.stringify(parsed));

    expect(() => expandCorpus(ungated, DRIVERS)).toThrowError(ExpandError);
    expect(() => expandCorpus(ungated, DRIVERS)).toThrowError(
      /onboarding\/registration\.plan\.json fails the compiled-plan schema/,
    );

    writeFileSync(planAbs, original);
    expect(expandCorpus(ungated, DRIVERS).length).toBeGreaterThan(0);
  });

  it("refuses to expand a hand-edited (schema-valid) committed plan under the gate", () => {
    const planAbs = join(root, PLAN_REL);
    const original = readFileSync(planAbs, "utf8");
    const parsed = JSON.parse(original) as {
      scenarios: { steps: { params?: Record<string, string> }[] }[];
    };
    const step = parsed.scenarios.flatMap((s) => s.steps).find((st) => st.params);
    const key = step?.params ? Object.keys(step.params)[0] : undefined;
    if (!step?.params || key === undefined) {
      throw new Error("fixture lacks a captured param to tamper");
    }
    step.params[key] = `${step.params[key]}-TAMPERED`;
    writeFileSync(planAbs, JSON.stringify(parsed));

    expect(() => expandCorpus(config, DRIVERS)).toThrowError(ExpandError);
    expect(() => expandCorpus(config, DRIVERS)).toThrowError(/artifact-tampered/);

    writeFileSync(planAbs, original);
    expect(() => expandCorpus(config, DRIVERS)).not.toThrow();
  });

  it("selects scenarios by 0-based index across the corpus", () => {
    const all = expandCorpus(config, DRIVERS);
    const atZero = expandCorpus(config, DRIVERS, { index: 0 });
    expect(atZero.length).toBeGreaterThan(0);
    // planId embeds `-i<index>-`. The corpus has scenarios at index > 0, so an
    // ignored index would return `all` and fail the equality.
    expect(atZero.every((p) => p.plan.planId.includes("-i0-"))).toBe(true);
    const zeroFromAll = all.filter((p) => p.plan.planId.includes("-i0-"));
    expect(atZero.map((p) => p.plan.planId).sort()).toEqual(
      zeroFromAll.map((p) => p.plan.planId).sort(),
    );
    expect(atZero.length).toBeLessThan(all.length);
  });

  it("rejects an out-of-corpus index selection with an actionable error", () => {
    expect(() => expandCorpus(config, DRIVERS, { index: 999 })).toThrowError(ExpandError);
    expect(() => expandCorpus(config, DRIVERS, { index: 999 })).toThrowError(
      /no scenario at index 999/,
    );
  });

  it("rejects a corpus-wide duplicate scenario name as ambiguous, resolved by index", () => {
    // Gate off so the freshness gate does not reject the hand-edit first.
    const ungated = configFor(root, false);
    const planAbs = join(root, PLAN_REL);
    const original = readFileSync(planAbs, "utf8");
    const parsed = JSON.parse(original) as { scenarios: { index: number; name: string }[] };
    const first = parsed.scenarios[0];
    const dupIndex = Math.max(...parsed.scenarios.map((s) => s.index)) + 1;
    const dup = JSON.parse(JSON.stringify(first)) as { index: number; name: string };
    dup.index = dupIndex;
    parsed.scenarios.push(dup);
    writeFileSync(planAbs, JSON.stringify(parsed));

    expect(() => expandCorpus(ungated, DRIVERS, { name: first.name })).toThrowError(ExpandError);
    expect(() => expandCorpus(ungated, DRIVERS, { name: first.name })).toThrowError(
      /is ambiguous.*pass index to disambiguate/,
    );
    const resolved = expandCorpus(ungated, DRIVERS, { name: first.name, index: dupIndex });
    expect(resolved.length).toBeGreaterThan(0);
    expect(resolved.every((p) => p.plan.planId.includes(`-i${dupIndex}-`))).toBe(true);

    writeFileSync(planAbs, original);
  });

  it("rejects a per-artifact duplicate scenario name via expandArtifact, resolved by index", () => {
    const compiled = compileCorpus(config);
    const feature = compiled.features.find((f) => f.artifact.scenarios.length > 0);
    if (!feature) throw new Error("fixture corpus produced no scenarios");
    const artifact = JSON.parse(JSON.stringify(feature.artifact)) as {
      scenarios: { index: number; name: string }[];
    };
    const first = artifact.scenarios[0];
    const dupIndex = Math.max(...artifact.scenarios.map((s) => s.index)) + 1;
    const dup = JSON.parse(JSON.stringify(first)) as { index: number; name: string };
    dup.index = dupIndex;
    artifact.scenarios.push(dup);

    // biome-ignore lint/suspicious/noExplicitAny: hand-built dup artifact for the guard test
    const art = artifact as any;
    expect(() => expandArtifact(art, { name: first.name })).toThrowError(
      /is ambiguous.*pass index to disambiguate/,
    );
    const resolved = expandArtifact(art, { name: first.name, index: dupIndex });
    expect(resolved.length).toBeGreaterThan(0);
    expect(resolved.every((p) => p.plan.planId.includes(`-i${dupIndex}-`))).toBe(true);
  });

  it("dispatches the bytes verify blessed, never a plan.json swapped after the verify read (F1 TOCTOU)", () => {
    // Verify reads each committed plan once to byte-compare it against a fresh
    // compile. Expand must consume those bytes rather than re-open the file, or a
    // schema-valid swap between the two reads is dispatched unverified.
    const planAbs = join(root, PLAN_REL);
    const original = readFileSync(planAbs, "utf8");
    const swapped = original.replaceAll("Aurora", "Aurora-SWAPPED-AFTER-VERIFY");
    expect(swapped).not.toBe(original);

    fsRace.targetSuffix = "compiled/onboarding/registration.plan.json";
    fsRace.original = original;
    fsRace.swapped = swapped;
    fsRace.reads = 0;
    fsRace.active = true;
    try {
      const plans = expandCorpus(config, DRIVERS);
      const createWorkspace = plans.find((p) => p.plan.spec.source.id === "create-workspace");
      expect(createWorkspace?.plan.steps[0]?.body?.name).toBe("Aurora");
      expect(fsRace.reads).toBe(1);
    } finally {
      fsRace.active = false;
    }
  });
});

// slugSegment collapses `/`, `.` and name punctuation into `-`, so
// `auth/login.feature`+`Reset` and `auth.feature`+`Login Reset` both slug to
// `auth-login-reset` at index 0.

describe("scenarioInstanceId is injective across features whose slugs collide", () => {
  // expandArtifact does not re-validate, and projectScenario reads only feature
  // and scenario.{name,index,steps}, so the other fields need not be
  // schema-perfect.
  function collideArtifact(
    feature: string,
    scenarioName: string,
  ): Parameters<typeof expandArtifact>[0] {
    return {
      schemaVersion: 1,
      planContract: "attest.plan/v1",
      compilerVersion: 1,
      feature,
      featureName: feature,
      fingerprint: { algo: "sha256", value: "0", inputs: [] },
      excluded: [],
      scenarios: [
        {
          name: scenarioName,
          index: 0,
          rule: null,
          tags: [],
          inputs: [],
          rows: null,
          steps: [
            {
              phase: "when",
              stepText: scenarioName,
              persona: "p",
              source: { l2File: "business-actions/x.md", variant: "v", alias: "a" },
              spec: {
                version: 2,
                source: { kind: "action", id: "s" },
                operations: [{ call: { surface: "web", module: "m", verb: "go" } }],
              },
            },
          ],
        },
      ],
    } as unknown as Parameters<typeof expandArtifact>[0];
  }

  it("twoFeaturesWhoseSlugPlusScenarioCollideProduceDistinctInstanceIds", () => {
    const a = expandArtifact(collideArtifact("auth/login.feature", "Reset"))[0];
    const b = expandArtifact(collideArtifact("auth.feature", "Login Reset"))[0];
    expect(a?.scenarioInstanceId.startsWith("auth-login-reset-i0")).toBe(true);
    expect(b?.scenarioInstanceId.startsWith("auth-login-reset-i0")).toBe(true);
    expect(a?.scenarioInstanceId).not.toBe(b?.scenarioInstanceId);
  });
});

// The corpus adds a tagged feature beside the fixture's own so every filter has
// something to leave out: a filter that returns the whole corpus looks the same
// as one that was ignored.
describe("exec selection — feature scope, tags, scenario names", () => {
  const TAGGED_FEATURE = "features/onboarding/tagged.feature";
  const REGISTRATION_FEATURE = "features/onboarding/registration.feature";
  const INVITE_FEATURE = "features/workspace/team-invite.feature";
  const GANG_SCENARIO = "Gabe invites Riley, who joins";

  let tmp: string;
  let root: string;
  let config: AttestConfig;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "attest-select-"));
    root = join(tmp, "acceptance");
    cpSync(join(FIXTURES, "compiler-corpus"), root, { recursive: true });
    // Three scenarios under two tags, one carrying both, so OR across tags and
    // AND against a name give different sets.
    writeFileSync(
      join(root, TAGGED_FEATURE),
      [
        "Feature: Tagged registration paths",
        "",
        "  @smoke",
        "  Scenario: Smoke registration",
        "    When Gabe registers for an account",
        "    Then Gabe should be signed in",
        "",
        "  @critical",
        "  Scenario: Critical registration",
        "    When Riley registers for an account",
        "    Then Riley should be signed in",
        "",
        "  @smoke @critical",
        "  Scenario: Smoke and critical registration",
        "    When Gabe registers for an account",
        "    Then Gabe should be signed in",
        "",
      ].join("\n"),
    );
    config = configFor(root);
    emitCorpus(config, DRIVERS);
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const scenarioNames = (plans: readonly ExpandedRunPlan[]): string[] => [
    ...new Set(plans.map((p) => p.plan.scenario)),
  ];

  function taggedScenarios() {
    const compiled = compileCorpus(config).features.find((f) => f.feature === TAGGED_FEATURE);
    if (!compiled) throw new Error("tagged feature did not compile");
    return compiled.artifact.scenarios;
  }

  it("filterScenariosByName keeps only the requested names, OR across names, in artifact order", () => {
    const scenarios = taggedScenarios();
    expect(filterScenariosByName(scenarios, ["Critical registration"]).map((s) => s.name)).toEqual([
      "Critical registration",
    ]);
    expect(
      filterScenariosByName(scenarios, [
        "Smoke and critical registration",
        "Smoke registration",
      ]).map((s) => s.name),
    ).toEqual(["Smoke registration", "Smoke and critical registration"]);
  });

  it("filterScenariosByName with no names returns the set unchanged", () => {
    const scenarios = taggedScenarios();
    expect(filterScenariosByName(scenarios, undefined)).toHaveLength(3);
    expect(filterScenariosByName(scenarios, [])).toHaveLength(3);
  });

  it("filterScenariosByName matches EXACTLY — no trimming, no prefix, no case-folding", () => {
    const scenarios = taggedScenarios();
    expect(filterScenariosByName(scenarios, ["Smoke"])).toEqual([]);
    expect(filterScenariosByName(scenarios, ["smoke registration"])).toEqual([]);
    expect(filterScenariosByName(scenarios, [" Smoke registration "])).toEqual([]);
  });

  it("a scenario name matching nothing yields zero plans WITHOUT throwing (unlike `name`)", () => {
    expect(expandCorpus(config, DRIVERS, { scenarios: ["No such scenario"] })).toEqual([]);
    expect(() => expandCorpus(config, DRIVERS, { name: "No such scenario" })).toThrowError(
      ExpandError,
    );
  });

  it("tags OR across values and a leading @ is optional", () => {
    const bare = expandCorpus(config, DRIVERS, { tags: ["smoke"] });
    const at = expandCorpus(config, DRIVERS, { tags: ["@smoke"] });
    expect(bare).toEqual(at);
    expect(scenarioNames(bare)).toEqual(["Smoke registration", "Smoke and critical registration"]);
    const union = expandCorpus(config, DRIVERS, { tags: ["smoke", "@critical"] });
    expect(scenarioNames(union)).toEqual([
      "Smoke registration",
      "Critical registration",
      "Smoke and critical registration",
    ]);
  });

  it("tags and scenario names compose as AND — a name can never resurrect a tag-excluded scenario", () => {
    expect(
      expandCorpus(config, DRIVERS, { tags: ["@critical"], scenarios: ["Smoke registration"] }),
    ).toEqual([]);
    const both = expandCorpus(config, DRIVERS, {
      tags: ["critical"],
      scenarios: ["Smoke registration", "Critical registration"],
    });
    expect(scenarioNames(both)).toEqual(["Critical registration"]);
  });

  it("selects a multi-persona scenario instance atomically — every persona's steps or none", () => {
    const selected = expandCorpus(config, DRIVERS, { scenarios: [GANG_SCENARIO] });
    const unfiltered = expandCorpus(config, DRIVERS).filter((p) => p.feature === INVITE_FEATURE);
    expect(selected.length).toBeGreaterThan(0);
    expect(selected).toEqual(unfiltered);
    expect(new Set(selected.map((p) => p.persona))).toEqual(new Set(["gabe", "riley"]));
  });

  it("a feature scope reads and expands only that feature's artifact, in corpus order", () => {
    const all = expandCorpus(config, DRIVERS);
    const scoped = expandCorpus(config, DRIVERS, { features: [REGISTRATION_FEATURE] });
    expect(scoped.length).toBeGreaterThan(0);
    expect(scoped.every((p) => p.feature === REGISTRATION_FEATURE)).toBe(true);
    expect(scoped).toEqual(all.filter((p) => p.feature === REGISTRATION_FEATURE));
    expect(scoped.length).toBeLessThan(all.length);
    expect(readCorpusArtifacts(config, DRIVERS, { features: [REGISTRATION_FEATURE] })).toEqual([
      expect.objectContaining({ path: "compiled/onboarding/registration.plan.json" }),
    ]);
  });

  it("gate off: a feature scope never opens an out-of-scope artifact — the read is filtered by path", () => {
    // Gate off is the only path that reads plan files here. Observed through the
    // fs seam rather than chmod: a permission test is a no-op under root, a read
    // count is not.
    const ungated = configFor(root, false);
    const inviteSuffix = "compiled/workspace/team-invite.plan.json";
    const bytes = readFileSync(join(root, inviteSuffix), "utf8");
    fsRace.targetSuffix = inviteSuffix;
    fsRace.original = bytes;
    fsRace.swapped = bytes;
    fsRace.active = true;
    try {
      // Control: unscoped, the seam sees the read, so a zero below means filtered
      // by path, not that the seam never matched.
      fsRace.reads = 0;
      expect(expandCorpus(ungated, DRIVERS).some((p) => p.feature === INVITE_FEATURE)).toBe(true);
      expect(fsRace.reads).toBe(1);
      fsRace.reads = 0;
      const scoped = expandCorpus(ungated, DRIVERS, { features: [REGISTRATION_FEATURE] });
      expect(scoped.length).toBeGreaterThan(0);
      expect(scoped.every((p) => p.feature === REGISTRATION_FEATURE)).toBe(true);
      expect(fsRace.reads).toBe(0);
    } finally {
      fsRace.active = false;
    }
  });

  it("gate on: includeOutOfScope reads the whole corpus from the blessed bytes — no extra open", () => {
    // Under the gate verify already holds every byte, so the whole-corpus read
    // must parse from memory rather than open the file a second time.
    const inviteSuffix = "compiled/workspace/team-invite.plan.json";
    const bytes = readFileSync(join(root, inviteSuffix), "utf8");
    fsRace.targetSuffix = inviteSuffix;
    fsRace.original = bytes;
    fsRace.swapped = bytes;
    fsRace.active = true;
    try {
      fsRace.reads = 0;
      const read = readCorpus(config, DRIVERS, {
        features: [REGISTRATION_FEATURE],
        includeOutOfScope: true,
      });
      // Exactly verify's one read of the invite plan.
      expect(fsRace.reads).toBe(1);
      expect(read.inScope.map((a) => a.artifact.feature)).toEqual([REGISTRATION_FEATURE]);
      expect(read.all.map((a) => a.artifact.feature)).toContain(INVITE_FEATURE);
      expect(read.all.length).toBeGreaterThan(read.inScope.length);
      expect(read.unreadable.size).toBe(0);
      const narrow = readCorpus(config, DRIVERS, { features: [REGISTRATION_FEATURE] });
      expect(narrow.all).toEqual(narrow.inScope);
    } finally {
      fsRace.active = false;
    }
  });

  it("manifestHash is the verified manifest's own bytes under the gate, and the committed file's without it", () => {
    const manifest = join(root, "compiled", "selection.manifest.json");
    const expected = sha256ContentHashForFile(manifest);
    expect(readCorpus(configFor(root, true), DRIVERS).manifestHash).toBe(expected);
    expect(readCorpus(configFor(root, false), DRIVERS).manifestHash).toBe(expected);
  });

  it("gate off: includeOutOfScope opens the out-of-scope artifact, and a mangled one is recorded, not thrown", () => {
    const ungated = configFor(root, false);
    const inviteSuffix = "compiled/workspace/team-invite.plan.json";
    fsRace.targetSuffix = inviteSuffix;
    fsRace.original = "{ not json";
    fsRace.swapped = "{ not json";
    fsRace.active = true;
    try {
      fsRace.reads = 0;
      const read = readCorpus(ungated, DRIVERS, {
        features: [REGISTRATION_FEATURE],
        includeOutOfScope: true,
      });
      expect(fsRace.reads).toBe(1);
      expect(read.inScope.map((a) => a.artifact.feature)).toEqual([REGISTRATION_FEATURE]);
      expect(read.all.map((a) => a.artifact.feature)).not.toContain(INVITE_FEATURE);
      expect(read.unreadable.get(inviteSuffix)).toMatch(/not parseable JSON/);
      expect(() => readCorpus(ungated, DRIVERS, { features: [INVITE_FEATURE] })).toThrow(
        /not parseable JSON/,
      );
    } finally {
      fsRace.active = false;
    }
  });

  it("gate off: an unreadable out-of-scope artifact is recorded by errno code only — never by Node's path-bearing message", () => {
    // Through the seam rather than chmod: a permission test is a no-op under
    // root, and the seam names the absolute path the way Node does.
    const ungated = configFor(root, false);
    const inviteSuffix = "compiled/workspace/team-invite.plan.json";
    fsRace.targetSuffix = inviteSuffix;
    fsRace.throwsCode = "EACCES";
    fsRace.active = true;
    try {
      const read = readCorpus(ungated, DRIVERS, {
        features: [REGISTRATION_FEATURE],
        includeOutOfScope: true,
      });
      expect(read.unreadable.get(inviteSuffix)).toBe("could not read (EACCES)");
      expect(read.unreadable.get(inviteSuffix)).not.toContain(root);
      expect(() => readCorpus(ungated, DRIVERS, { features: [INVITE_FEATURE] })).toThrow(/EACCES/);
    } finally {
      fsRace.active = false;
      fsRace.throwsCode = "";
    }
  });

  it("scoping to every feature is the identity — unfiltered expansion is byte-identical", () => {
    const every = readCorpusArtifacts(config, DRIVERS).map((a) => a.artifact.feature);
    expect(every.length).toBeGreaterThan(1);
    expect(expandCorpus(config, DRIVERS, { features: every })).toEqual(
      expandCorpus(config, DRIVERS),
    );
    expect(expandCorpus(config, DRIVERS, { tags: [], scenarios: [] })).toEqual(
      expandCorpus(config, DRIVERS),
    );
  });

  it("a scoped feature with no compiled plan is an error naming it, not an empty selection", () => {
    // Gate off so the freshness gate does not flag the missing artifact as stale
    // first.
    const ungated = configFor(root, false);
    rmSync(join(root, "compiled/onboarding/registration.plan.json"));
    expect(() => expandCorpus(ungated, DRIVERS, { features: [REGISTRATION_FEATURE] })).toThrowError(
      /no compiled plan for "features\/onboarding\/registration\.feature"/,
    );
    expect(() =>
      expandCorpus(ungated, DRIVERS, { features: ["onboarding/registration.feature"] }),
    ).toThrowError(/not an acceptance-relative feature path under features\//);
  });

  it("the freshness gate still checks the WHOLE corpus under a feature scope", () => {
    const other = join(root, INVITE_FEATURE);
    writeFileSync(other, `${readFileSync(other, "utf8")}\n# drift\n`);
    expect(() => expandCorpus(config, DRIVERS, { features: [REGISTRATION_FEATURE] })).toThrowError(
      /refusing to expand stale compiled artifacts.*team-invite\.feature/,
    );
  });

  describe("resolveFeatureScopes", () => {
    const ONBOARDING = [REGISTRATION_FEATURE, TAGGED_FEATURE];

    it("resolves a feature path against cwd first, then the acceptance root, then the feature dir", () => {
      expect(
        resolveFeatureScopes(config, ["acceptance/features/onboarding/registration.feature"], tmp),
      ).toEqual([REGISTRATION_FEATURE]);
      expect(resolveFeatureScopes(config, [REGISTRATION_FEATURE], tmp)).toEqual([
        REGISTRATION_FEATURE,
      ]);
      expect(resolveFeatureScopes(config, ["onboarding/registration.feature"], tmp)).toEqual([
        REGISTRATION_FEATURE,
      ]);
      expect(resolveFeatureScopes(config, [join(root, REGISTRATION_FEATURE)], tmp)).toEqual([
        REGISTRATION_FEATURE,
      ]);
    });

    it("resolves a directory to every feature under it, in either short form", () => {
      expect(resolveFeatureScopes(config, ["onboarding"], tmp)).toEqual(ONBOARDING);
      expect(resolveFeatureScopes(config, ["features/onboarding"], tmp)).toEqual(ONBOARDING);
      expect(resolveFeatureScopes(config, ["acceptance/features/onboarding"], tmp)).toEqual(
        ONBOARDING,
      );
    });

    it("expands a glob over the feature tree; a bare glob is feature-relative, not cwd-relative", () => {
      expect(resolveFeatureScopes(config, ["features/onboarding/*.feature"], tmp)).toEqual(
        ONBOARDING,
      );
      expect(resolveFeatureScopes(config, ["onboarding/reg*.feature"], tmp)).toEqual([
        REGISTRATION_FEATURE,
      ]);
      expect(resolveFeatureScopes(config, ["**/*.feature"], tmp)).toEqual(
        readCorpusArtifacts(config, DRIVERS).map((a) => a.artifact.feature),
      );
      expect(() => resolveFeatureScopes(config, ["*.feature"], tmp)).toThrowError(ScopeError);
    });

    it("`**/` spans ZERO directories too — a top-level feature beside nested ones is never dropped", () => {
      // Every fixture feature sits one directory down, so a `**/` that demanded at
      // least one directory would still pass above; stage a top-level feature. The
      // corpus is read before the file lands because the gate would call the
      // uncompiled feature stale.
      const nested = readCorpusArtifacts(config, DRIVERS).map((a) => a.artifact.feature);
      writeFileSync(join(root, "features/top.feature"), "Feature: top\n");
      const everyFeature = [...nested, "features/top.feature"].sort();
      expect(resolveFeatureScopes(config, ["**/*.feature"], tmp)).toEqual(everyFeature);
      expect(resolveFeatureScopes(config, ["features/**/*.feature"], tmp)).toEqual(everyFeature);
      expect(resolveFeatureScopes(config, ["onboarding/**/*.feature"], tmp)).toEqual(ONBOARDING);
      expect(resolveFeatureScopes(config, ["*.feature"], tmp)).toEqual(["features/top.feature"]);
      expect(resolveFeatureScopes(config, ["features/*.feature"], tmp)).toEqual([
        "features/top.feature",
      ]);
    });

    it("de-duplicates and sorts across overlapping scopes", () => {
      expect(
        resolveFeatureScopes(config, [REGISTRATION_FEATURE, "onboarding", "workspace"], tmp),
      ).toEqual([...ONBOARDING, INVITE_FEATURE]);
    });

    it("refuses a scope that names nothing — missing file, empty directory, unmatched glob", () => {
      expect(() => resolveFeatureScopes(config, ["no-such.feature"], tmp)).toThrowError(
        /no feature file "no-such\.feature"/,
      );
      expect(() => resolveFeatureScopes(config, ["no-such-dir"], tmp)).toThrowError(ScopeError);
      mkdirSync(join(root, "features/empty"));
      expect(() => resolveFeatureScopes(config, ["empty"], tmp)).toThrowError(
        /directory "empty" holds no \*\.feature file/,
      );
      expect(() => resolveFeatureScopes(config, ["onboarding/zzz*.feature"], tmp)).toThrowError(
        /matched no feature file/,
      );
    });

    it("refuses anything outside the feature directory — nothing there is compiled", () => {
      writeFileSync(join(tmp, "stray.feature"), "Feature: stray\n");
      expect(() => resolveFeatureScopes(config, ["stray.feature"], tmp)).toThrowError(
        /outside the feature directory features\//,
      );
      expect(() => resolveFeatureScopes(config, ["."], tmp)).toThrowError(
        /outside the feature directory/,
      );
      expect(() => resolveFeatureScopes(config, ["../*.feature"], root)).toThrowError(
        /outside the feature directory/,
      );
    });
  });
});

describe("expandWarmup — the declared warm-up as runner input", () => {
  const warmup: WarmupPlan = {
    scenario: "Warm the sign-in route",
    persona: "probe",
    steps: [
      {
        phase: "given",
        stepText: "the sign-in page is interactive",
        operations: [
          {
            call: { surface: "web", module: "registration", verb: "open" },
            body: { path: "/sign-in" },
            assert: [
              {
                expr: ".data.ready == true",
                check: "the sign-in form is owned by the client before scenarios begin",
              },
            ],
          },
        ],
      },
      {
        phase: "then",
        stepText: "the route answered a probe",
        operations: [
          {
            call: { surface: "web", module: "registration", verb: "submit" },
            assert: [{ expr: ".data.ok == true", check: "the route accepted a probe" }],
          },
        ],
      },
    ],
  };

  it("projects one plan per step under ONE scenario instance, persona and asserts intact", () => {
    const plans = expandWarmup(warmup);
    expect(plans).toHaveLength(2);
    expect(new Set(plans.map((p) => p.scenarioInstanceId)).size).toBe(1);
    expect(plans.map((p) => p.persona)).toEqual(["probe", "probe"]);
    expect(plans.map((p) => p.phase)).toEqual(["given", "then"]);
    expect(plans.map((p) => p.stepText)).toEqual([
      "the sign-in page is interactive",
      "the route answered a probe",
    ]);
    expect(plans.map((p) => p.plan.scenario)).toEqual([warmup.scenario, warmup.scenario]);
    expect(plans[0].plan.steps).toEqual(warmup.steps[0].operations);
    expect(plans[1].plan.steps).toEqual(warmup.steps[1].operations);
  });

  it("every warm-up plan round-trips the RunPlan v1 trust-boundary parse", () => {
    for (const p of expandWarmup(warmup)) expect(parseRunPlanV1(p.plan)).toEqual(p.plan);
  });

  it("refuses a step whose operations fail the RunPlan v1 contract, naming the scenario and the step", () => {
    // The config schema admits only RunPlan-shaped operations, so this guard
    // fires only when a schema and the projection drift. A non-kebab verb stands
    // in for that: type-valid, contract-invalid.
    const bad: WarmupPlan = {
      scenario: warmup.scenario,
      persona: warmup.persona,
      steps: [
        // A valid step first: the error must name the offender, not step one.
        ...warmup.steps.slice(0, 1),
        {
          phase: "then",
          stepText: "the route answered a probe",
          operations: [
            {
              call: { surface: "web", module: "registration", verb: "Not A Verb" },
              assert: [{ expr: ".data.ok == true", check: "the route accepted a probe" }],
            },
          ],
        },
      ],
    };
    expect(() => expandWarmup(bad)).toThrowError(ExpandError);
    expect(() => expandWarmup(bad)).toThrowError(
      /^warm-up "Warm the sign-in route" step "the route answered a probe" fails the RunPlan v1 contract: [\s\S]*verb/,
    );
  });

  it("is deterministic and claims no corpus provenance — no feature path, no L2 file, no Rule", () => {
    expect(expandWarmup(warmup)).toEqual(expandWarmup(warmup));
    for (const p of expandWarmup(warmup)) {
      expect(p.feature).toBe("<warmup>");
      expect(p.l2File).toBe("<warmup>");
      expect(p.rule).toBeNull();
    }
  });
});
