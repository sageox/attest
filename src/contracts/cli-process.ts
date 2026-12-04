import { z } from "zod";

export const processRangeSchema = z.strictObject({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export const processRangesSchema = z.strictObject({
  stdout: processRangeSchema,
  stderr: processRangeSchema,
});
export const processResultSchema = z.strictObject({
  stdout: z.string(),
  stderr: z.string(),
  ranges: processRangesSchema,
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  terminationReason: z.string().nullable(),
  durationMs: z.number().nonnegative(),
});
export const processSnapshotSchema = z.strictObject({
  format: z.literal("attest.cli.process.v1"),
  handle: z.string(),
  ordinal: z.number().int().positive(),
  revision: z.number().int().positive(),
  operation: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  tag: z.string(),
  envKeys: z.array(z.string()),
  stdinBytes: z.number().int().nonnegative(),
  completion: processResultSchema.nullable(),
  stdout: z.string(),
  stderr: z.string(),
  ranges: processRangesSchema,
});
