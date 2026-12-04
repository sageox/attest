// The gate-off cases (missing, mangled, stale, orphaned artifacts) are made in a
// temp copy: a committed corpus that fails the gate would turn every other
// compiler suite red.

import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  type CorpusTree,
  artifactsByFeature,
  assembleCorpusSnapshot,
  collectCorpusTree,
  emitCorpus,
  expandArtifacts,
  readCorpus,
} from "../../src/compiler/index.js";
import { type CorpusSnapshot, parseCorpusSnapshot } from "../../src/contracts/index.js";
import type { AttestConfig } from "../../src/index.js";
import { FIXTURE_DRIVERS, fixtureConfig } from "../helpers/compiler-fixture.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, "..", "fixtures");

const INVOICES = "features/billing/invoices.feature";
const ROOT = "features/root-level.feature";
const EMPTY = "features/billing/empty.feature";
const HASH = `sha256:${"c".repeat(64)}`;

function treeOf(config: AttestConfig, features?: string[]): CorpusTree {
  const read = readCorpus(config, FIXTURE_DRIVERS, {
    ...(features ? { features } : {}),
    includeOutOfScope: true,
  });
  return collectCorpusTree({
    config,
    artifacts: artifactsByFeature(read.all),
    unreadableArtifacts: read.unreadable,
  });
}

function snapshotOf(config: AttestConfig, features: string[] = []): CorpusSnapshot {
  return assembleCorpusSnapshot(treeOf(config, features), {
    runId: "run_snapshot_test",
    corpusHash: HASH,
    selection: { features, tags: [], scenarios: [] },
  });
}

function featureOf(snapshot: CorpusSnapshot, path: string) {
  const f = snapshot.features.find((x) => x.path === path);
  if (f === undefined) throw new Error(`no feature ${path} in the snapshot`);
  return f;
}

function codes(tree: { diagnostics: { code: string }[] }): string[] {
  return tree.diagnostics.map((d) => d.code);
}

describe("collectCorpusTree over the compiler-corpus-snapshot fixture", () => {
  let tmp: string;
  let root: string;
  let config: AttestConfig;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "attest-corpus-snapshot-"));
    root = join(tmp, "acceptance");
    cpSync(join(FIXTURES, "compiler-corpus-snapshot"), root, { recursive: true });
    config = fixtureConfig(root);
    emitCorpus(config, FIXTURE_DRIVERS);
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("snapshotsTheWholeCorpusRegardlessOfTheRunsScope", () => {
    const scoped = snapshotOf(config, [ROOT]);
    expect(scoped.selection.features).toEqual([ROOT]);
    expect(scoped.features.map((f) => f.path)).toEqual([EMPTY, INVOICES, ROOT]);
    expect(scoped.features.map((f) => f.plan.status)).toEqual(["present", "present", "present"]);
    const whole = snapshotOf(config);
    expect({ ...scoped, selection: whole.selection }).toEqual(whole);
  });

  it("recordsTheCapabilityAsTheFirstDirectorySegment_emptyAtTheRoot", () => {
    const snapshot = snapshotOf(config);
    expect(featureOf(snapshot, ROOT).capability).toBe("");
    expect(featureOf(snapshot, INVOICES).capability).toBe("billing");
    expect(featureOf(snapshot, EMPTY).capability).toBe("billing");
    expect(featureOf(snapshot, ROOT).plan).toEqual({
      status: "present",
      path: "compiled/root-level.plan.json",
    });
  });

  it("keepsOwnTagsApartFromTheMergedSet_onTheFeatureRuleScenarioAndExamplesBlock", () => {
    const invoices = featureOf(snapshotOf(config), INVOICES);
    expect(invoices.tags).toEqual(["@billing"]);
    expect(invoices.rules).toEqual([
      { index: 0, line: 20, name: "Invoice sections are auditable", tags: ["@audit"] },
    ]);
    const outline = invoices.scenarios[3];
    expect(outline).toMatchObject({
      name: "Riley audits the <section> section",
      kind: "outline",
      rule: "Invoice sections are auditable",
      ruleIndex: 0,
      tags: { own: [], merged: ["@billing", "@audit"] },
    });
    expect(outline?.examples).toEqual([
      { index: 0, name: "Core sections", tags: [], header: ["section"], rowCount: 2 },
      { index: 1, name: "Parked sections", tags: ["@pending"], header: ["section"], rowCount: 1 },
    ]);
    expect(outline?.status).toEqual({ kind: "compiled" });
    expect(outline?.tags.merged).not.toContain("@pending");
  });

  it("recomputesEveryConfiguredTagThatExcludedAScenario_notJustTheFirstHit", () => {
    const invoices = featureOf(snapshotOf(config), INVOICES);
    expect(invoices.scenarios[0]).toMatchObject({
      name: "Quinn views a parked invoice",
      tags: { own: ["@pending"], merged: ["@billing", "@pending"] },
      status: { kind: "excluded-tag", excludedTags: ["@pending"] },
    });
    expect(invoices.scenarios[1]).toMatchObject({
      name: "Nova sees a draft invoice parked twice",
      tags: { own: ["@wip", "@pending"], merged: ["@billing", "@wip", "@pending"] },
      status: { kind: "excluded-tag", excludedTags: ["@wip", "@pending"] },
    });
  });

  it("namesTheUnmatchedStepAnExcludedScenarioStoppedAt", () => {
    const invoices = featureOf(snapshotOf(config), INVOICES);
    expect(invoices.scenarios[2]).toMatchObject({
      name: "Riley exports an invoice nobody wired up",
      stepCount: 3,
      status: { kind: "unmatched-step", stepText: "Riley exports the invoice as a spreadsheet" },
      scenarioInstanceId: expect.stringMatching(/-i2-[0-9a-f]{8}$/),
    });
  });

  it("numbersOutlineRowsGloballyAcrossExamplesBlocks_withTheBlockAsProvenance", () => {
    const outline = featureOf(snapshotOf(config), INVOICES).scenarios[3];
    expect(outline?.scenarioInstanceId).toBeNull();
    expect(outline?.rows.map((r) => [r.rowIndex, r.examplesIndex, r.name, r.values])).toEqual([
      [0, 0, "Riley audits the overview section", { section: "overview" }],
      [1, 0, "Riley audits the members section", { section: "members" }],
      [2, 1, "Riley audits the settings section", { section: "settings" }],
    ]);
    expect(outline?.rows.map((r) => r.scenarioInstanceId)).toEqual([
      expect.stringMatching(/-i3-r0-[0-9a-f]{8}$/),
      expect.stringMatching(/-i3-r1-[0-9a-f]{8}$/),
      expect.stringMatching(/-i3-r2-[0-9a-f]{8}$/),
    ]);
  });

  it("aPendingOutlineStillListsItsRows_soAConsumerCanCountWhatIsParked", () => {
    const parked = featureOf(snapshotOf(config), INVOICES).scenarios[6];
    expect(parked).toMatchObject({
      name: "Nova reviews the <section> ledger",
      kind: "outline",
      status: { kind: "excluded-tag", excludedTags: ["@pending"] },
      scenarioInstanceId: null,
    });
    expect(parked?.rows).toEqual([
      {
        rowIndex: 0,
        examplesIndex: 0,
        scenarioInstanceId: expect.stringMatching(/-i6-r0-[0-9a-f]{8}$/),
        name: "Nova reviews the history ledger",
        values: { section: "history" },
      },
    ]);
  });

  it("recordsExamplesBlockTagsAsIgnoredFacts_withAnInfoDiagnostic", () => {
    const tree = treeOf(config);
    const ignored = tree.diagnostics.filter(
      (d) => d.code === "attest.corpus-snapshot.examples-tags-ignored",
    );
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).toMatchObject({
      severity: "info",
      detail: { feature: INVOICES, scenario: 3, examples: 1, tags: ["@pending"] },
    });
  });

  it("aFeatureWithNoScenariosIsAnEmptyNodeWithItsCompiledPlan", () => {
    expect(featureOf(snapshotOf(config), EMPTY)).toEqual({
      path: EMPTY,
      line: 1,
      capability: "billing",
      title: "Billing placeholder",
      titleSource: "authored",
      tags: [],
      rules: [],
      plan: { status: "present", path: "compiled/billing/empty.plan.json" },
      scenarios: [],
    });
  });

  it("sameNamedScenariosGetDistinctIdsAndAnInfoDiagnostic", () => {
    const tree = treeOf(config);
    const invoices = tree.features.find((f) => f.path === INVOICES);
    const twins = invoices?.scenarios.filter((s) => s.name === "Gabe creates a ledger workspace");
    expect(twins?.map((s) => s.index)).toEqual([4, 5]);
    expect(twins?.map((s) => s.status.kind)).toEqual(["compiled", "compiled"]);
    expect(new Set(twins?.map((s) => s.scenarioInstanceId)).size).toBe(2);
    expect(
      tree.diagnostics.find((d) => d.code === "attest.corpus-snapshot.duplicate-scenario-name"),
    ).toMatchObject({
      severity: "info",
      detail: { feature: INVOICES, name: "Gabe creates a ledger workspace", indices: [4, 5] },
    });
  });

  it("isDeterministicAndCarriesNoMachineLocalValue", () => {
    const a = JSON.stringify(snapshotOf(config));
    const b = JSON.stringify(snapshotOf(config));
    expect(a).toBe(b);
    expect(a).not.toContain(root);
    expect(a).not.toContain(tmp);
    expect(a).not.toContain(hostname());
    const user = userInfo().username;
    if (user.length >= 4) expect(a).not.toContain(user);
    expect(a).not.toMatch(/"createdAt"|"timestamp"/);
  });

  it("theFixtureExercisesEveryStatusKindTheContractDeclares", () => {
    // If the fixture stops covering a kind, the tests above that assert on it
    // assert on nothing.
    const kinds = new Set(
      snapshotOf(config).features.flatMap((f) => f.scenarios.map((s) => s.status.kind)),
    );
    expect([...kinds].sort()).toEqual(["compiled", "excluded-tag", "unmatched-step"]);
  });

  it("anUnnamedRuleIsAnEmptyNamedRosterEntry_andItsScenariosStillSnapshot", () => {
    // A bare `Rule:` with no title is legal Gherkin that compiles and runs; the
    // parser sets only `ruleIndex` for it. A refusal here would abort a run that
    // compiled.
    writeFileSync(
      join(root, "features", "unnamed-rule.feature"),
      [
        "Feature: Unnamed rule",
        "",
        "  Rule:",
        "",
        "    Scenario: Quinn registers under an untitled rule",
        "      When Quinn registers for an account",
        "      Then Quinn should be signed in",
        "",
      ].join("\n"),
      "utf8",
    );
    emitCorpus(config, FIXTURE_DRIVERS);
    const feature = featureOf(snapshotOf(config), "features/unnamed-rule.feature");
    expect(feature.rules).toEqual([{ index: 0, line: 3, name: "", tags: [] }]);
    expect(feature.scenarios.map((s) => [s.rule, s.ruleIndex, s.status])).toEqual([
      ["", 0, { kind: "compiled" }],
    ]);
  });

  it("aPendingOutlineWithAnUnrepresentableColumnIsDiagnosedUnderTheGate_notOnlyGateOff", () => {
    // Tag exclusion runs before the compiler validates an outline's header, so
    // this file compiles and the gate blesses it.
    writeFileSync(
      join(root, "features", "odd.feature"),
      [
        "Feature: Odd columns",
        "",
        "  @pending",
        "  Scenario Outline: Gabe opens <__proto__> and <>",
        "    When Gabe opens the <__proto__> section",
        "",
        "    Examples:",
        "      | __proto__ | | section |",
        "      | a         | b | c |",
        "",
      ].join("\n"),
      "utf8",
    );
    emitCorpus(config, FIXTURE_DRIVERS);
    const snapshot = snapshotOf(config);
    const odd = featureOf(snapshot, "features/odd.feature");
    expect(odd.plan.status).toBe("present");
    expect(odd.scenarios[0]?.status).toEqual({ kind: "excluded-tag", excludedTags: ["@pending"] });
    expect(odd.scenarios[0]?.rows[0]?.values).toEqual({ section: "c" });
    expect(codes(snapshot)).toContain("attest.corpus-snapshot.examples-column-unrepresentable");
  });

  describe("gate off: the compiled tree has drifted from the feature tree", () => {
    let ungated: AttestConfig;
    beforeEach(() => {
      ungated = fixtureConfig(root, { requireFreshBeforeExpand: false });
    });

    it("aMissingArtifactIsAMissingPlan_andEveryScenarioHasNoCompiledPlan", () => {
      rmSync(join(root, "compiled", "root-level.plan.json"));
      const snapshot = snapshotOf(ungated);
      const feature = featureOf(snapshot, ROOT);
      expect(feature.plan).toEqual({ status: "missing", path: "compiled/root-level.plan.json" });
      expect(feature.scenarios.map((s) => s.status)).toEqual([
        { kind: "no-compiled-plan", reason: "artifact-missing" },
      ]);
    });

    it("aMangledArtifactIsUnreadableNotFatal_whenItIsOutOfScope", () => {
      writeFileSync(join(root, "compiled", "root-level.plan.json"), "{ not json", "utf8");
      const snapshot = snapshotOf(ungated, [INVOICES]);
      const feature = featureOf(snapshot, ROOT);
      expect(feature.plan).toMatchObject({
        status: "unreadable",
        path: "compiled/root-level.plan.json",
        detail: expect.stringContaining("not parseable JSON"),
      });
      expect(feature.scenarios[0]?.status).toEqual({
        kind: "no-compiled-plan",
        reason: "artifact-unreadable",
      });
      expect(() => snapshotOf(ungated, [ROOT])).toThrow(/not parseable JSON/);
    });

    // chmod is a no-op for root and for Windows ACLs.
    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "anUnreadableArtifactRecordsTheErrnoCodeOnly_neverTheAbsolutePath",
      () => {
        const plan = join(root, "compiled", "root-level.plan.json");
        chmodSync(plan, 0o000);
        try {
          const snapshot = snapshotOf(ungated, [INVOICES]);
          expect(featureOf(snapshot, ROOT).plan).toEqual({
            status: "unreadable",
            path: "compiled/root-level.plan.json",
            detail: "could not read (EACCES)",
          });
          // Node's own message names the absolute file; the snapshot must carry no
          // machine-local value, not even inside a diagnostic.
          const bytes = JSON.stringify(snapshot);
          expect(bytes).not.toContain(root);
          expect(bytes).not.toContain(tmp);
        } finally {
          chmodSync(plan, 0o644);
        }
      },
    );

    it("aStaleArtifactRecordsTheNewScenarioAsNotInArtifact_andTheChangedRowsAsDrift", () => {
      const featureAbs = join(root, "features", "root-level.feature");
      writeFileSync(
        featureAbs,
        [
          "Feature: Root level registration",
          "",
          "  Scenario: Gabe registers at the root",
          "    When Gabe registers for an account",
          "    Then Gabe should be signed in",
          "",
          "  Scenario: Riley registers after the compile",
          "    When Riley registers for an account",
          "    Then Riley should be signed in",
          "",
        ].join("\n"),
      );
      const invoicesAbs = join(root, "features", "billing", "invoices.feature");
      writeFileSync(
        invoicesAbs,
        readFileSync(invoicesAbs, "utf8").replace("| members  |\n", "| members  |\n| billing  |\n"),
      );
      const tree = treeOf(ungated);
      const rootNode = tree.features.find((f) => f.path === ROOT);
      expect(rootNode?.scenarios.map((s) => [s.name, s.status])).toEqual([
        ["Gabe registers at the root", { kind: "compiled" }],
        [
          "Riley registers after the compile",
          { kind: "no-compiled-plan", reason: "not-in-artifact" },
        ],
      ]);
      const outline = tree.features.find((f) => f.path === INVOICES)?.scenarios[3];
      expect(outline?.rows.map((r) => r.values.section)).toEqual([
        "overview",
        "members",
        "settings",
      ]);
      expect(outline?.examples.map((e) => e.rowCount)).toEqual([3, 1]);
      expect(codes(tree)).toContain("attest.corpus-snapshot.scenario-not-in-artifact");
      expect(codes(tree)).toContain("attest.corpus-snapshot.rows-drift");
      expect(() => assembleCorpusSnapshot(tree, snapshotRun())).not.toThrow();
    });

    it("anOrphanedArtifactIsAWarning_neverAFeatureNode", () => {
      rmSync(join(root, "features", "root-level.feature"));
      const tree = treeOf(ungated);
      expect(tree.features.map((f) => f.path)).toEqual([EMPTY, INVOICES]);
      expect(
        tree.diagnostics.find((d) => d.code === "attest.corpus-snapshot.orphan-artifact"),
      ).toMatchObject({ severity: "warning", detail: { feature: ROOT } });
    });

    it("aTitleLessFeatureIsNamedByItsFileWithAWarning", () => {
      writeFileSync(
        join(root, "features", "untitled.feature"),
        "Feature:\n\n  Scenario: Gabe registers untitled\n    When Gabe registers for an account\n",
        "utf8",
      );
      const snapshot = snapshotOf(ungated);
      const feature = featureOf(snapshot, "features/untitled.feature");
      expect(feature).toMatchObject({ title: "untitled", titleSource: "basename", capability: "" });
      expect(feature.plan.status).toBe("missing");
      expect(feature.scenarios[0]?.status).toEqual({
        kind: "no-compiled-plan",
        reason: "artifact-missing",
      });
      expect(
        snapshot.diagnostics.find((d) => d.code === "attest.corpus-snapshot.feature-title-missing"),
      ).toMatchObject({ severity: "warning", detail: { feature: "features/untitled.feature" } });
    });

    it("anUnparseableFeatureIsAnEmptyNodeWithAnErrorDiagnostic_notAThrow", () => {
      writeFileSync(
        join(root, "features", "billing", "broken.feature"),
        // A ragged data table is what gherkin refuses outright; a stray step or a
        // second `Feature:` line merely reads as description text.
        "Feature: Broken\n  Scenario: S\n    Given a step\n      | a |\n      | b | c |\n",
        "utf8",
      );
      const snapshot = snapshotOf(ungated);
      const feature = featureOf(snapshot, "features/billing/broken.feature");
      expect(feature).toMatchObject({
        title: "broken",
        titleSource: "basename",
        capability: "billing",
        scenarios: [],
        plan: { status: "missing" },
      });
      const err = snapshot.diagnostics.find(
        (d) => d.code === "attest.corpus-snapshot.feature-parse-failed",
      );
      expect(err).toMatchObject({ severity: "error" });
      expect(err?.message).toContain("features/billing/broken.feature");
      expect(err?.message).not.toContain(root);
    });

    it("anExcludedScenarioWhoseTagIsNoLongerConfiguredIsRecordedAsSuch", () => {
      // Compiled under @wip/@pending; read under a config that excludes neither.
      const relaxed = fixtureConfig(root, {
        requireFreshBeforeExpand: false,
        excludedTags: ["@speculative"],
      });
      const tree = treeOf(relaxed);
      const parked = tree.features.find((f) => f.path === INVOICES)?.scenarios[0];
      expect(parked?.status).toEqual({ kind: "excluded-tag", excludedTags: [] });
      expect(codes(tree)).toContain("attest.corpus-snapshot.excluded-tag-not-configured");
      expect(tree.compiler.excludedTags).toEqual(["@speculative"]);
    });

    it("aPendingOutlineWithAnUnrepresentableColumnDropsItWithADiagnostic", () => {
      // Compile refuses such a header, so only a pending outline can carry one to
      // the snapshot.
      writeFileSync(
        join(root, "features", "odd.feature"),
        [
          "Feature: Odd columns",
          "",
          "  @pending",
          "  Scenario Outline: Gabe opens <__proto__> and <>",
          "    When Gabe opens the <__proto__> section",
          "",
          "    Examples:",
          "      | __proto__ | | section |",
          "      | a         | b | c |",
          "",
        ].join("\n"),
        "utf8",
      );
      const snapshot = snapshotOf(ungated);
      const odd = featureOf(snapshot, "features/odd.feature").scenarios[0];
      expect(odd?.rows[0]?.values).toEqual({ section: "c" });
      expect(odd?.examples[0]?.header).toEqual(["__proto__", "", "section"]);
      const dropped = snapshot.diagnostics.filter(
        (d) => d.code === "attest.corpus-snapshot.examples-column-unrepresentable",
      );
      expect(dropped.map((d) => d.detail?.header)).toEqual(["__proto__", ""]);
    });
  });
});

function snapshotRun() {
  return {
    runId: "run_snapshot_test",
    corpusHash: null,
    selection: { features: [], tags: [], scenarios: [] },
  };
}

describe("assembleCorpusSnapshot", () => {
  it("selfValidatesAndNamesABuilderBug", () => {
    const tree: CorpusTree = {
      compiler: {
        compilerVersion: "1",
        artifactSchemaVersion: 1,
        excludedTags: [],
        featuresDir: "features",
        compiledRoot: "compiled",
      },
      features: [],
      diagnostics: [],
    };
    const ok = assembleCorpusSnapshot(tree, snapshotRun());
    expect(parseCorpusSnapshot(JSON.parse(JSON.stringify(ok)))).toEqual(ok);
    expect(() =>
      assembleCorpusSnapshot(tree, {
        ...snapshotRun(),
        selection: { features: ["features/nowhere.feature"], tags: [], scenarios: [] },
      }),
    ).toThrow(/builder bug/);
    expect(
      assembleCorpusSnapshot(
        {
          ...tree,
          features: [featureNode("features/b.feature"), featureNode("features/a.feature")],
        },
        {
          ...snapshotRun(),
          selection: {
            features: ["features/b.feature", "features/a.feature"],
            tags: ["@x"],
            scenarios: [],
          },
        },
      ).selection.features,
    ).toEqual(["features/a.feature", "features/b.feature"]);
  });
});

function featureNode(path: string): CorpusSnapshot["features"][number] {
  return {
    path,
    capability: "",
    title: "T",
    titleSource: "authored",
    tags: [],
    rules: [],
    plan: {
      status: "missing",
      path: path.replace("features/", "compiled/").replace(".feature", ".plan.json"),
    },
    scenarios: [],
  };
}

describe("every compiled instance id in the snapshot is the id the runner dispatches", () => {
  // A publisher joins the snapshot to run-report.json on scenarioInstanceId, so
  // the builder's ids (from the parse tree) must equal the expander's (from the
  // artifact), in order.
  for (const fixture of ["compiler-corpus", "compiler-corpus-snapshot"]) {
    it(`${fixture}: everyCompiledInstanceIdMatchesProjectScenario`, () => {
      const tmp = mkdtempSync(join(tmpdir(), "attest-snapshot-agree-"));
      try {
        const root = join(tmp, "acceptance");
        cpSync(join(FIXTURES, fixture), root, { recursive: true });
        const config = fixtureConfig(root);
        emitCorpus(config, FIXTURE_DRIVERS);
        const read = readCorpus(config, FIXTURE_DRIVERS, { includeOutOfScope: true });
        const tree = collectCorpusTree({ config, artifacts: artifactsByFeature(read.all) });

        const fromSnapshot = tree.features.flatMap((f) =>
          f.scenarios
            .filter((s) => s.status.kind === "compiled")
            .flatMap((s) =>
              s.kind === "scenario"
                ? [s.scenarioInstanceId as string]
                : s.rows.map((r) => r.scenarioInstanceId),
            ),
        );
        const fromExpander = [
          ...new Set(expandArtifacts(read.inScope).map((p) => p.scenarioInstanceId)),
        ];
        expect(fromSnapshot.length).toBeGreaterThan(0);
        expect(fromSnapshot).toEqual(fromExpander);
        const names = new Map(
          expandArtifacts(read.inScope).map((p) => [p.scenarioInstanceId, p.plan.scenario]),
        );
        for (const f of tree.features) {
          for (const s of f.scenarios) {
            for (const r of s.rows) {
              if (s.status.kind === "compiled")
                expect(names.get(r.scenarioInstanceId)).toBe(r.name);
            }
          }
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }
});
