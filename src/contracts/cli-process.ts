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
const programStream = z.enum(["stdout", "stderr"]);
const programStatusEventSchema = z.strictObject({
  protocol: z.literal("program-status"),
  stream: programStream,
  offset: z.number().int().nonnegative(),
  atMs: z.number().nonnegative(),
  id: z.string(),
  state: z.enum(["idle", "working", "done", "blocked", "error", "clear"]),
  kind: z.enum(["permission", "question", "auth"]).nullable(),
  progress: z.number().int().min(0).max(100).nullable(),
  app: z.string().nullable(),
  title: z.string().nullable(),
  message: z.string().nullable(),
  revision: z.string(),
});
const programResumeEventSchema = z.strictObject({
  protocol: z.literal("program-resume"),
  stream: programStream,
  offset: z.number().int().nonnegative(),
  atMs: z.number().nonnegative(),
  verified: z.boolean(),
  pid: z.number().int(),
  time: z.number().int(),
  argv: z.array(z.string()).nullable(),
  cwd: z.string().nullable(),
  clear: z.boolean(),
  need: z.array(z.string()),
  revision: z.string(),
});
const seq = { seq: z.number().int().nonnegative() };
/** OSC 7501 / 7577 reports, as process evidence stores them (free text masked). */
export const programObservationSchema = z.strictObject({
  status: programStatusEventSchema.extend(seq).nullable(),
  records: z.array(programStatusEventSchema),
  resume: programResumeEventSchema.nullable(),
  events: z.array(
    z.union([programStatusEventSchema.extend(seq), programResumeEventSchema.extend(seq)]),
  ),
  counts: z.strictObject({
    accepted: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
    dropped: z.number().int().nonnegative(),
    queries: z.number().int().nonnegative(),
  }),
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
  // Optional: snapshots written before Attest read OSC 7501 / 7577 have none.
  program: programObservationSchema.optional(),
});
