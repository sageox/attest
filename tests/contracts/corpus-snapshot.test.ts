import { describe, expect, it } from "vitest";
import {
  CORPUS_SNAPSHOT_VERSION,
  ForbiddenKeyError,
  corpusSnapshotSchema,
  parseCorpusSnapshot,
} from "../../src/contracts/index.js";
import { ContractVersionError } from "../../src/index.js";

const HASH = `sha256:${"a".repeat(64)}`;

function validSnapshot(): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify({
      version: CORPUS_SNAPSHOT_VERSION,
      runId: "run_snapshot_1",
      corpusHash: HASH,
      compiler: {
        compilerVersion: "1",
        artifactSchemaVersion: 1,
        excludedTags: ["@pending", "@wip"],
        featuresDir: "features",
        compiledRoot: "compiled",
      },
      selection: {
        features: ["features/billing/invoices.feature"],
        tags: ["@smoke"],
        scenarios: ["Riley audits the overview section"],
      },
      features: [
        {
          path: "features/root-level.feature",
          capability: "",
          title: "Root level registration",
          titleSource: "authored",
          tags: [],
          rules: [],
          plan: { status: "present", path: "compiled/root-level.plan.json" },
          scenarios: [
            {
              index: 0,
              name: "Gabe registers at the root",
              kind: "scenario",
              rule: null,
              ruleIndex: null,
              tags: { own: [], merged: [] },
              stepCount: 2,
              status: { kind: "compiled" },
              scenarioInstanceId: "features-root-level-gabe-registers-at-the-root-i0-0a1b2c3d",
              examples: [],
              rows: [],
            },
          ],
        },
        {
          path: "features/billing/invoices.feature",
          capability: "billing",
          title: "Invoices",
          titleSource: "authored",
          tags: ["@billing"],
          rules: [{ index: 0, name: "Invoice sections are auditable", tags: ["@audit"] }],
          plan: { status: "present", path: "compiled/billing/invoices.plan.json" },
          scenarios: [
            {
              index: 0,
              name: "Nova sees a draft invoice parked twice",
              kind: "scenario",
              rule: null,
              ruleIndex: null,
              tags: { own: ["@wip", "@pending"], merged: ["@billing", "@wip", "@pending"] },
              stepCount: 2,
              status: { kind: "excluded-tag", excludedTags: ["@wip", "@pending"] },
              scenarioInstanceId: "features-billing-invoices-nova-sees-i0-11223344",
              examples: [],
              rows: [],
            },
            {
              index: 1,
              name: "Riley exports an invoice nobody wired up",
              kind: "scenario",
              rule: null,
              ruleIndex: null,
              tags: { own: [], merged: ["@billing"] },
              stepCount: 3,
              status: {
                kind: "unmatched-step",
                stepText: "Riley exports the invoice as a spreadsheet",
              },
              scenarioInstanceId: "features-billing-invoices-riley-exports-i1-11223344",
              examples: [],
              rows: [],
            },
            {
              index: 2,
              name: "Riley audits the <section> section",
              kind: "outline",
              rule: "Invoice sections are auditable",
              ruleIndex: 0,
              tags: { own: [], merged: ["@billing", "@audit"] },
              stepCount: 3,
              status: { kind: "compiled" },
              scenarioInstanceId: null,
              examples: [
                { index: 0, name: "Core sections", tags: [], header: ["section"], rowCount: 1 },
                { index: 1, name: "Parked", tags: ["@pending"], header: ["section"], rowCount: 1 },
              ],
              rows: [
                {
                  rowIndex: 0,
                  examplesIndex: 0,
                  scenarioInstanceId: "features-billing-invoices-riley-audits-i2-r0-11223344",
                  name: "Riley audits the overview section",
                  values: { section: "overview" },
                },
                {
                  rowIndex: 1,
                  examplesIndex: 1,
                  scenarioInstanceId: "features-billing-invoices-riley-audits-i2-r1-11223344",
                  name: "Riley audits the settings section",
                  values: { section: "settings" },
                },
              ],
            },
          ],
        },
        {
          path: "features/billing/empty.feature",
          capability: "billing",
          title: "Billing placeholder",
          titleSource: "authored",
          tags: [],
          rules: [],
          plan: { status: "missing", path: "compiled/billing/empty.plan.json" },
          scenarios: [],
        },
      ],
      diagnostics: [
        {
          severity: "info",
          code: "attest.corpus-snapshot.examples-tags-ignored",
          message: "Examples block 1 is tagged @pending; the compiler ignores it",
        },
      ],
    }),
  );
}

type Mutable = Record<string, unknown>;
function feature(doc: Mutable, i: number): Mutable {
  return (doc.features as Mutable[])[i] as Mutable;
}
function scenario(doc: Mutable, fi: number, si: number): Mutable {
  return (feature(doc, fi).scenarios as Mutable[])[si] as Mutable;
}

function rejects(doc: unknown, pattern: RegExp): void {
  const result = corpusSnapshotSchema.safeParse(doc);
  expect(result.success).toBe(false);
  if (result.success) return;
  expect(result.error.issues.map((i) => i.message).join("\n")).toMatch(pattern);
}

describe("CorpusSnapshot v1 shape", () => {
  it("roundTripsTheWorkedExampleThroughTheStrictParse", () => {
    const snapshot = parseCorpusSnapshot(validSnapshot());
    expect(snapshot.features.map((f) => [f.path, f.capability])).toEqual([
      ["features/root-level.feature", ""],
      ["features/billing/invoices.feature", "billing"],
      ["features/billing/empty.feature", "billing"],
    ]);
    expect(snapshot.features[1]?.scenarios[2]?.rows.map((r) => r.scenarioInstanceId)).toEqual([
      "features-billing-invoices-riley-audits-i2-r0-11223344",
      "features-billing-invoices-riley-audits-i2-r1-11223344",
    ]);
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(validSnapshot());
  });

  it("rejectsAnUnsupportedVersionNamingTheComponent", () => {
    try {
      parseCorpusSnapshot({ ...validSnapshot(), version: 99 });
      expect.unreachable("unsupported versions must be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractVersionError);
      const { diagnostic } = err as ContractVersionError;
      expect(diagnostic.component).toBe("CorpusSnapshot");
      expect(diagnostic.supported).toBe(1);
      expect(diagnostic.received).toBe(99);
    }
  });

  it("refusesRuntimeValuesAsExtraKeysAtTheTopLevelAndOnARow", () => {
    for (const extra of [
      { baseUrl: "http://localhost:3000" },
      { vars: { SECRET: "hunter2" } },
      { createdAt: "2026-09-09T00:00:00.000Z" },
      { env: { TOKEN: "x" } },
    ]) {
      rejects({ ...validSnapshot(), ...extra }, /unrecognized key/i);
    }
    const doc = validSnapshot();
    const row = (scenario(doc, 1, 2).rows as Mutable[])[0] as Mutable;
    row.vars = { SECRET: "hunter2" };
    rejects(doc, /unrecognized key/i);
  });

  it("rejectsFeaturePathsThatAreAbsoluteEscapingOrURIs", () => {
    for (const bad of ["/abs/x.feature", "../x.feature", "file:///x.feature"]) {
      const doc = validSnapshot();
      feature(doc, 0).path = bad;
      rejects(doc, /relative to its root/);
    }
  });

  it("rejectsAnInstanceIdThatIsNotAPathSegment", () => {
    // Evidence lives at <run>/scenarios/<scenarioInstanceId>/, so a separator in
    // the id is a directory escape.
    const doc = validSnapshot();
    scenario(doc, 0, 0).scenarioInstanceId = "features/root-level-i0";
    rejects(doc, /path segment/);
    const row = (scenario(validSnapshot(), 1, 2).rows as Mutable[])[0] as Mutable;
    const doc2 = validSnapshot();
    (scenario(doc2, 1, 2).rows as Mutable[])[0] = { ...row, scenarioInstanceId: "../r0" };
    rejects(doc2, /path segment/);
  });

  it("rejectsAPrototypePollutionKeyAnywhereInTheDocument", () => {
    const doc = validSnapshot();
    const row = (scenario(doc, 1, 2).rows as Mutable[])[0] as Mutable;
    row.values = JSON.parse('{"section": "overview", "__proto__": {"polluted": true}}');
    expect(() => parseCorpusSnapshot(doc)).toThrow(ForbiddenKeyError);
  });
});

describe("CorpusSnapshot v1 refinements — each one has a red case", () => {
  it("featurePathsAreUniqueUnderTheFeaturesDirAndEndInFeature", () => {
    const dup = validSnapshot();
    feature(dup, 2).path = "features/root-level.feature";
    rejects(dup, /appears twice/);
    const outside = validSnapshot();
    feature(outside, 0).path = "specs/root-level.feature";
    rejects(outside, /not under compiler.featuresDir/);
    const ext = validSnapshot();
    feature(ext, 0).path = "features/root-level.gherkin";
    rejects(ext, /does not end in \.feature/);
  });

  it("scenariosAreListedInIndexOrder", () => {
    const doc = validSnapshot();
    scenario(doc, 1, 1).index = 5;
    rejects(doc, /listed in index order/);
  });

  it("aPlainScenarioHasOneIdAndNoRows_anOutlineHasRowIdsAndANullNode", () => {
    const plainWithRows = validSnapshot();
    scenario(plainWithRows, 0, 0).rows = (scenario(validSnapshot(), 1, 2).rows as Mutable[]).slice(
      0,
      1,
    );
    rejects(plainWithRows, /plain scenario has no Examples blocks and no rows/);
    const plainNoId = validSnapshot();
    scenario(plainNoId, 0, 0).scenarioInstanceId = null;
    rejects(plainNoId, /carries its one instance id/);
    const outlineWithId = validSnapshot();
    scenario(outlineWithId, 1, 2).scenarioInstanceId = "some-id";
    rejects(outlineWithId, /node's is null/);
  });

  it("outlineRowsAreNumberedGloballyAndPointAtADeclaredExamplesBlock", () => {
    const misnumbered = validSnapshot();
    ((scenario(misnumbered, 1, 2).rows as Mutable[])[1] as Mutable).rowIndex = 7;
    rejects(misnumbered, /global row order/);
    const noBlock = validSnapshot();
    ((scenario(noBlock, 1, 2).rows as Mutable[])[1] as Mutable).examplesIndex = 2;
    rejects(noBlock, /names no Examples block/);
  });

  it("excludedTagsAreASubsetOfTheMergedTags", () => {
    const doc = validSnapshot();
    scenario(doc, 1, 0).status = { kind: "excluded-tag", excludedTags: ["@speculative"] };
    rejects(doc, /is not in tags.merged/);
  });

  it("ruleAndRuleIndexAgreeWithTheRuleRoster", () => {
    const half = validSnapshot();
    scenario(half, 1, 2).ruleIndex = null;
    rejects(half, /both null or both set/);
    const dangling = validSnapshot();
    scenario(dangling, 1, 2).ruleIndex = 3;
    rejects(dangling, /names no Rule/);
    const renamed = validSnapshot();
    scenario(renamed, 1, 2).rule = "Some other rule";
    rejects(renamed, /does not match rules\[0\]\.name/);
    // A bare `Rule:` is legal Gherkin: its roster entry and every scenario under
    // it carry "", and the index is the key.
    const unnamed = validSnapshot();
    ((feature(unnamed, 1).rules as Mutable[])[0] as Mutable).name = "";
    scenario(unnamed, 1, 2).rule = "";
    expect(corpusSnapshotSchema.safeParse(unnamed).success).toBe(true);
  });

  it("instanceIdsAreUniqueAcrossTheWholeDocument", () => {
    const doc = validSnapshot();
    scenario(doc, 1, 0).scenarioInstanceId = scenario(doc, 0, 0).scenarioInstanceId;
    rejects(doc, /is also used at/);
    const rowClash = validSnapshot();
    ((scenario(rowClash, 1, 2).rows as Mutable[])[1] as Mutable).scenarioInstanceId = (
      (scenario(rowClash, 1, 2).rows as Mutable[])[0] as Mutable
    ).scenarioInstanceId;
    rejects(rowClash, /is also used at/);
  });

  it("aSelectedFeatureMustBeInTheSnapshot", () => {
    const doc = validSnapshot();
    (doc.selection as Mutable).features = ["features/billing/nowhere.feature"];
    rejects(doc, /is not in the snapshot/);
  });

  it("selectionTagsCarryTheLeadingAtAndNoWhitespace", () => {
    const doc = validSnapshot();
    (doc.selection as Mutable).tags = ["smoke"];
    rejects(doc, /leading @/);
  });
});
