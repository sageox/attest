import { z } from "zod";
import { diagnosticSchema } from "./diagnostic.js";
import { pathSegmentSchema, relativePathSchema } from "./json.js";
import { contentHashSchema } from "./selection-manifest.js";
import { parseVersioned } from "./version.js";

/**
 * CorpusSnapshot v1 (`<runsRoot>/<runId>/corpus-snapshot.json`): the whole
 * feature corpus as it stood when a run was created, with what the compiler
 * made of each scenario. Join to `run-report.json` on `scenarioInstanceId`: a
 * "compiled" scenario with a report entry was dispatched and the entry's
 * `outcome` says how it ended, one without was not run, and every other status
 * kind is pending.
 *
 * Written before dispatch, so it is not a finality marker (ADR-007 R4). It
 * carries no timestamp and no machine-local value: it is a pure function of
 * corpus bytes, compiler config, selection and runId. Step text appears only
 * for the one step an `unmatched-step` status names. Examples-block tags are
 * recorded as facts; the engine does not honor them.
 */

export const CORPUS_SNAPSHOT_VERSION = 1;

// `--tag smoke` is normalized to `@smoke` before it lands here.
const tagSchema = z.string().regex(/^@\S+$/, "authored tags carry a leading @ and no whitespace");

const nonnegInt = z.number().int().nonnegative();

export const corpusSnapshotTagsSchema = z.strictObject({
  /** Tags on the scenario's own line. */
  own: z.array(tagSchema),
  /** feature ∪ rule ∪ scenario, de-duped in that order — the set the compiler judges. */
  merged: z.array(tagSchema),
});

export const corpusSnapshotScenarioStatusSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("compiled") }),
  z.strictObject({
    kind: z.literal("excluded-tag"),
    /** `tags.merged ∩ compiler.excludedTags` — recomputed, because the
     *  artifact records only that a tag hit, never which. */
    excludedTags: z.array(tagSchema),
  }),
  z.strictObject({
    kind: z.literal("unmatched-step"),
    /** The first step no L2 alias matched — the remedy names it. */
    stepText: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("no-compiled-plan"),
    reason: z.enum(["artifact-missing", "artifact-unreadable", "not-in-artifact"]),
  }),
]);

export const corpusSnapshotExampleRowSchema = z.strictObject({
  /** GLOBAL row index across every Examples block — the `-r<n>` of the instance id. */
  rowIndex: nonnegInt,
  /** Which Examples block the row was authored in (provenance only). */
  examplesIndex: nonnegInt,
  scenarioInstanceId: pathSegmentSchema,
  /** The scenario name with `<header>` substituted — the report's `scenario`. */
  name: z.string(),
  values: z.record(z.string().min(1), z.string()),
});

export const corpusSnapshotExamplesBlockSchema = z.strictObject({
  index: nonnegInt,
  name: z.string(),
  /** Tags authored ON the block. NOT honored by the compiler — facts only. */
  tags: z.array(tagSchema),
  header: z.array(z.string()),
  rowCount: nonnegInt,
});

export const corpusSnapshotRuleSchema = z.strictObject({
  index: nonnegInt,
  name: z.string(),
  description: z.string().optional(),
  line: z.number().int().positive().optional(),
  /** The Rule's OWN tags (already folded into each child scenario's `merged`). */
  tags: z.array(tagSchema),
});

export const corpusSnapshotScenarioSchema = z.strictObject({
  /** Document-order ordinal; half of the (index, name) key duplicate names need. */
  index: nonnegInt,
  name: z.string(),
  description: z.string().optional(),
  line: z.number().int().positive().optional(),
  kind: z.enum(["scenario", "outline"]),
  /**
   * A copy of `rules[ruleIndex].name`, or null outside any Rule. `ruleIndex`
   * is the key: an untitled `Rule:` is legal Gherkin, so the name may be "".
   */
  rule: z.string().nullable(),
  ruleIndex: nonnegInt.nullable(),
  tags: corpusSnapshotTagsSchema,
  /** Background steps included, as the compiler counts them. */
  stepCount: nonnegInt,
  status: corpusSnapshotScenarioStatusSchema,
  /** A plain scenario's one id; null for an outline, whose ids live on `rows`. */
  scenarioInstanceId: pathSegmentSchema.nullable(),
  examples: z.array(corpusSnapshotExamplesBlockSchema),
  /** [] for a plain scenario; one per Examples row otherwise, pending or not. */
  rows: z.array(corpusSnapshotExampleRowSchema),
});

export const corpusSnapshotFeaturePlanSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("present"), path: relativePathSchema }),
  z.strictObject({ status: z.literal("missing"), path: relativePathSchema }),
  z.strictObject({
    status: z.literal("unreadable"),
    path: relativePathSchema,
    detail: z.string().min(1),
  }),
]);

export const corpusSnapshotFeatureSchema = z.strictObject({
  /** Acceptance-relative POSIX, e.g. `features/billing/invoices.feature`. */
  path: relativePathSchema,
  /** FIRST directory segment under the features dir; "" for a root-level feature. */
  capability: z.string(),
  /** The authored `Feature:` title, never a slug. */
  title: z.string().min(1),
  description: z.string().optional(),
  line: z.number().int().positive().optional(),
  titleSource: z.enum(["authored", "basename"]),
  tags: z.array(tagSchema),
  rules: z.array(corpusSnapshotRuleSchema),
  plan: corpusSnapshotFeaturePlanSchema,
  scenarios: z.array(corpusSnapshotScenarioSchema),
});

export const corpusSnapshotSchema = z
  .strictObject({
    version: z.literal(CORPUS_SNAPSHOT_VERSION),
    runId: pathSegmentSchema,
    /** `RunReport.engine.corpusHash` — the same committed-manifest hash. */
    corpusHash: contentHashSchema.nullable(),
    compiler: z.strictObject({
      compilerVersion: z.string().min(1),
      artifactSchemaVersion: z.number().int().positive(),
      /** `config.compiler.excludedTags`, sorted. */
      excludedTags: z.array(z.string().min(1)),
      featuresDir: relativePathSchema,
      compiledRoot: relativePathSchema,
    }),
    selection: z.strictObject({
      /** Resolved positional scope, sorted; [] ⇒ the whole corpus. */
      features: z.array(relativePathSchema),
      /** `--tag`, normalized with the leading `@`. */
      tags: z.array(tagSchema),
      /** `--scenario` names, verbatim. */
      scenarios: z.array(z.string().min(1)),
    }),
    features: z.array(corpusSnapshotFeatureSchema),
    diagnostics: z.array(diagnosticSchema),
  })
  .superRefine((doc, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });

    const featurePaths = new Set<string>();
    const instanceIds = new Map<string, string>();
    const claimId = (id: string, path: (string | number)[]) => {
      const prior = instanceIds.get(id);
      if (prior !== undefined) {
        issue(
          path,
          `scenarioInstanceId "${id}" is also used at ${prior}: ids are unique across the snapshot`,
        );
      } else {
        instanceIds.set(id, path.join("."));
      }
    };

    doc.features.forEach((feature, fi) => {
      const fpath: (string | number)[] = ["features", fi];
      if (featurePaths.has(feature.path)) {
        issue([...fpath, "path"], `feature "${feature.path}" appears twice`);
      }
      featurePaths.add(feature.path);
      if (!feature.path.startsWith(`${doc.compiler.featuresDir}/`)) {
        issue(
          [...fpath, "path"],
          `feature "${feature.path}" is not under compiler.featuresDir "${doc.compiler.featuresDir}/"`,
        );
      }
      if (!feature.path.endsWith(".feature")) {
        issue([...fpath, "path"], `feature "${feature.path}" does not end in .feature`);
      }

      feature.scenarios.forEach((scenario, si) => {
        const spath = [...fpath, "scenarios", si];
        if (scenario.index !== si) {
          issue(
            [...spath, "index"],
            `scenario index ${scenario.index} at position ${si}: scenarios are listed in index order`,
          );
        }
        if (scenario.kind === "scenario") {
          if (scenario.rows.length !== 0 || scenario.examples.length !== 0) {
            issue([...spath, "rows"], "a plain scenario has no Examples blocks and no rows");
          }
          if (scenario.scenarioInstanceId === null) {
            issue([...spath, "scenarioInstanceId"], "a plain scenario carries its one instance id");
          } else {
            claimId(scenario.scenarioInstanceId, [...spath, "scenarioInstanceId"]);
          }
        } else {
          if (scenario.scenarioInstanceId !== null) {
            issue(
              [...spath, "scenarioInstanceId"],
              "an outline's instance ids live on its rows; the node's is null",
            );
          }
          scenario.rows.forEach((row, ri) => {
            const rpath = [...spath, "rows", ri];
            if (row.rowIndex !== ri) {
              issue(
                [...rpath, "rowIndex"],
                `rowIndex ${row.rowIndex} at position ${ri}: rows are listed in global row order`,
              );
            }
            if (row.examplesIndex >= scenario.examples.length) {
              issue(
                [...rpath, "examplesIndex"],
                `examplesIndex ${row.examplesIndex} names no Examples block (${scenario.examples.length} declared)`,
              );
            }
            claimId(row.scenarioInstanceId, [...rpath, "scenarioInstanceId"]);
          });
        }
        if (scenario.status.kind === "excluded-tag") {
          const merged = new Set(scenario.tags.merged);
          for (const tag of scenario.status.excludedTags) {
            if (!merged.has(tag)) {
              issue(
                [...spath, "status", "excludedTags"],
                `excluded tag "${tag}" is not in tags.merged`,
              );
            }
          }
        }
        if ((scenario.rule === null) !== (scenario.ruleIndex === null)) {
          issue([...spath, "ruleIndex"], "rule and ruleIndex are both null or both set");
        } else if (scenario.ruleIndex !== null) {
          const rule = feature.rules[scenario.ruleIndex];
          if (rule === undefined) {
            issue(
              [...spath, "ruleIndex"],
              `ruleIndex ${scenario.ruleIndex} names no Rule (${feature.rules.length} declared)`,
            );
          } else if (rule.name !== scenario.rule) {
            issue(
              [...spath, "rule"],
              `rule "${scenario.rule}" does not match rules[${scenario.ruleIndex}].name "${rule.name}"`,
            );
          }
        }
      });
    });

    doc.selection.features.forEach((selected, i) => {
      if (!featurePaths.has(selected)) {
        issue(
          ["selection", "features", i],
          `selected feature "${selected}" is not in the snapshot`,
        );
      }
    });
  });

export type CorpusSnapshot = z.infer<typeof corpusSnapshotSchema>;
export type CorpusSnapshotFeature = CorpusSnapshot["features"][number];
export type CorpusSnapshotScenario = CorpusSnapshotFeature["scenarios"][number];
export type CorpusSnapshotScenarioStatus = CorpusSnapshotScenario["status"];

/** Trust-boundary parse: version gate then strict shape + refinements. */
export function parseCorpusSnapshot(input: unknown): CorpusSnapshot {
  return parseVersioned("CorpusSnapshot", CORPUS_SNAPSHOT_VERSION, corpusSnapshotSchema, input);
}
