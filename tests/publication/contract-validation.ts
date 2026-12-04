import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

export type JSONValue = null | boolean | number | string | JSONValue[] | JSONObject;
export type JSONObject = { [key: string]: JSONValue };

export const contractRoot = join(dirname(fileURLToPath(import.meta.url)), "contract");

export function readContractJSON(path: string): JSONObject {
  return JSON.parse(readFileSync(join(contractRoot, path), "utf8")) as JSONObject;
}

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const contractManifestSchema = z
  .object({
    contract_version: z.string(),
    files: z.array(z.object({ path: z.string().min(1), sha256: sha256Hex }).strict()),
  })
  .strict();
export type ContractManifest = z.infer<typeof contractManifestSchema>;

export const contractIndexSchema = z
  .object({
    contract_version: z.string(),
    cases: z.array(
      z
        .object({
          name: z.string().min(1),
          kind: z.string().min(1),
          path: z.string().min(1),
          valid: z.boolean(),
        })
        .strict(),
    ),
    package_case: z
      .object({ run: z.string(), manifest: z.string(), expected_observations: z.string() })
      .strict(),
  })
  .strict();
export type ContractIndex = z.infer<typeof contractIndexSchema>;

function withoutConditionals(value: JSONValue): JSONValue {
  if (Array.isArray(value)) return value.map(withoutConditionals);
  if (value === null || typeof value !== "object") return value;
  const result = Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "if" && key !== "then" && key !== "else")
      .map(([key, child]) => [key, withoutConditionals(child)]),
  );
  // Stripping conditionals leaves allOf:[{}]. Zod 4.4.3 can discard the
  // parent's strict object checks for that no-op intersection.
  if (Array.isArray(result.allOf)) {
    const constraints = result.allOf.filter(
      (child) => child !== null && (typeof child !== "object" || Object.keys(child).length > 0),
    );
    if (constraints.length === 0) {
      const { allOf: _allOf, ...withoutNoopIntersection } = result;
      return withoutNoopIntersection;
    }
    result.allOf = constraints;
  }
  return result;
}

function instanceKey(instance: JSONObject): string {
  const scenario = instance.scenario_key as string;
  const block = instance.examples_block_ordinal;
  const row = instance.row_ordinal;
  return block === undefined || row === undefined ? scenario : `${scenario}:${block}:${row}`;
}

export function validateRunSemantics(run: JSONObject): string | undefined {
  const expected = new Set<string>();
  const corpus = run.corpus as JSONObject;
  for (const capability of corpus.capabilities as JSONObject[]) {
    if (capability.source === "fallback" && (capability.features as JSONObject[]).length !== 1) {
      return "fallback capability must contain exactly one feature";
    }
    for (const feature of capability.features as JSONObject[]) {
      const add = (ruleTitle: string | null, scenarios: JSONObject[]): string | undefined => {
        for (const scenario of scenarios) {
          const tuple = JSON.stringify([
            corpus.key,
            feature.path,
            feature.title,
            ruleTitle,
            scenario.title,
          ])
            .replace(/\u2028/g, "\\u2028")
            .replace(/\u2029/g, "\\u2029");
          const want = createHash("sha256").update(tuple).digest("hex");
          if (scenario.key !== want)
            return `scenario key ${String(scenario.key)} does not match ${want}`;
          if (scenario.kind === "scenario") {
            if ((scenario.examples as JSONObject[]).length !== 0)
              return "plain scenario contains Examples rows";
            expected.add(scenario.key as string);
          } else {
            for (const [block, examples] of (scenario.examples as JSONObject[]).entries()) {
              for (const row of (examples.rows as JSONValue[]).keys()) {
                expected.add(`${scenario.key as string}:${block}:${row}`);
              }
            }
          }
        }
        return undefined;
      };
      const directError = add(null, feature.scenarios as JSONObject[]);
      if (directError !== undefined) return directError;
      for (const rule of feature.rules as JSONObject[]) {
        // Empty string is an authored bare Rule; null alone means no Rule.
        const ruleError = add(rule.title as string, rule.scenarios as JSONObject[]);
        if (ruleError !== undefined) return ruleError;
      }
    }
  }
  const seen = new Set<string>();
  for (const outcome of run.outcomes as JSONObject[]) {
    const key = instanceKey(outcome.instance as JSONObject);
    if (!expected.has(key)) return `unknown outcome ${key}`;
    if (seen.has(key)) return `duplicate outcome ${key}`;
    // The status rules, C1 controls, and the failure byte bound come from the
    // publication server's outcome validation;
    // the schema states none of them.
    if (outcome.status === "failed" && outcome.failure === undefined)
      return `failed outcome ${key} has no failure summary`;
    if (outcome.status !== "failed" && outcome.failure !== undefined)
      return `${String(outcome.status)} outcome ${key} has a failure summary`;
    const failure = outcome.failure as JSONObject | undefined;
    for (const text of [outcome.reason, failure?.message])
      if (typeof text === "string" && /[\u0080-\u009f]/.test(text))
        return `outcome ${key} has a control character in a label`;
    // The receiving server escapes <, >, &, U+2028 and U+2029 to six bytes; stringify does not.
    if (
      failure !== undefined &&
      Buffer.byteLength(JSON.stringify(failure).replace(/[<>&\u2028\u2029]/g, "\\u0000")) > 4096
    )
      return `failed outcome ${key} has a failure summary over 4 KiB`;
    if (
      (outcome.status === "pending" || outcome.status === "not_run") &&
      outcome.reason === undefined
    )
      return `${String(outcome.status)} outcome ${key} has no reason`;
    seen.add(key);
  }
  for (const key of expected) if (!seen.has(key)) return `missing outcome ${key}`;
  return undefined;
}

function validateManifestSemantics(manifest: JSONObject): string | undefined {
  const paths = (manifest.files as JSONObject[]).map((file) => file.path as string);
  if (!paths.includes("run.json")) return "manifest is missing run.json";
  for (let index = 1; index < paths.length; index++) {
    if (paths[index - 1] >= paths[index]) return "manifest paths are not sorted and unique";
  }
  return undefined;
}

function validateObservationsSemantics(observations: JSONObject): string | undefined {
  const evidence = observations.evidence as JSONObject[];
  const counts = observations.counts as JSONObject;
  const expected = { referenced: evidence.length, available: 0, missing: 0, invalid: 0 };
  for (const item of evidence) {
    expected[item.status as "available" | "missing" | "invalid"]++;
  }
  for (const [status, count] of Object.entries(expected)) {
    if (counts[status] !== count) return `observations ${status} count does not match evidence`;
  }
  return undefined;
}

export type SemanticValidator = (input: JSONObject) => string | undefined;

export function validateAgainstSchema(
  schema: JSONObject,
  input: unknown,
  semanticValidator?: SemanticValidator,
): boolean {
  // Zod's JSON-Schema bridge does not implement if/then. The semantic
  // validators preserve every conditional used by these contracts.
  const zodSchema = z.fromJSONSchema(
    withoutConditionals(schema) as Parameters<typeof z.fromJSONSchema>[0],
  );
  if (!zodSchema.safeParse(input).success) return false;
  return semanticValidator?.(input as JSONObject) === undefined;
}

export const EXPORT_FORMAT_VALIDATORS: Record<string, SemanticValidator> = {
  run: validateRunSemantics,
  manifest: validateManifestSemantics,
  observations: validateObservationsSemantics,
};

export function validatePublicationDocument(kind: string, input: unknown): boolean {
  if (!Object.hasOwn(EXPORT_FORMAT_VALIDATORS, kind))
    throw new Error(`unknown document kind ${kind}`);
  return validateAgainstSchema(
    readContractJSON(`schema/v1/${kind}.schema.json`),
    input,
    EXPORT_FORMAT_VALIDATORS[kind],
  );
}
