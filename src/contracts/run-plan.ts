import { z } from "zod";
import {
  RUN_SPEC_VERSION,
  assertionSchema,
  callAddressSchema,
  operationBodySchema,
  runSpecExportsSchema,
  slugSchema,
} from "./run-spec.js";
import { parseVersioned } from "./version.js";

/**
 * RunPlan v1: one runnable scenario instance. Call addresses stay literal
 * (resolved against the driver registry at compile time); step bodies may
 * still carry `$UPPER` placeholders bound from session-time exports.
 */

export const RUN_PLAN_VERSION = 1;

export const runPlanStepSchema = z.strictObject({
  call: callAddressSchema,
  body: operationBodySchema.optional(),
  assert: z.array(assertionSchema).min(1).optional(),
  exports: runSpecExportsSchema.optional(),
});

export type RunPlanStep = z.infer<typeof runPlanStepSchema>;

export const runPlanV1Schema = z.strictObject({
  version: z.literal(RUN_PLAN_VERSION),
  planId: slugSchema,
  /** Human-readable scenario instance name, e.g. the Gherkin scenario title. */
  scenario: z.string().min(1),
  /** Which RunSpec produced this plan. */
  spec: z.strictObject({
    specVersion: z.literal(RUN_SPEC_VERSION),
    source: z.strictObject({
      kind: z.enum(["action", "verification"]),
      id: slugSchema,
    }),
  }),
  steps: z.array(runPlanStepSchema).min(1),
});

export type RunPlanV1 = z.infer<typeof runPlanV1Schema>;

/** Trust-boundary parse: version gate then strict shape. */
export function parseRunPlanV1(input: unknown): RunPlanV1 {
  return parseVersioned("RunPlan", RUN_PLAN_VERSION, runPlanV1Schema, input);
}
