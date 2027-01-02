import { z } from "zod";

/**
 * What a person calls a run and filters it by. Every label is display or filter
 * data: none of them enters a scenario's identity, so relabelling a suite never
 * starts a new history.
 */

/** The user's own tags for the whole run, such as `official` or `nightly`. */
export const PUBLICATION_TAGS_EXTENSION = "attest.tags";
/** The run's name, shown in place of its id. */
export const PUBLICATION_TITLE_EXTENSION = "attest.title";
/** What the whole run ran on: a platform (`macos`, `windows`, `linux`) or a device (`iphone`). */
export const PUBLICATION_DEVICE_EXTENSION = "attest.device";
/** The text a person reads for it, such as `Omarchy 4.6.0 · aarch64`. */
export const PUBLICATION_DEVICE_NAME_EXTENSION = "attest.device_name";

// 20 tags of 40 characters stay under 1 KiB, a sliver of the 16 KiB every
// extension shares, and still fit one row of chips in a viewer.
export const RUN_TAGS_MAX = 20;
const TITLE_MAX_CHARACTERS = 120;
/** The receiving server drops a longer device name rather than truncating it. */
const DEVICE_NAME_MAX_CHARACTERS = 128;

/**
 * Lowercase only, so `Nightly` and `nightly` can never be two filters. No comma
 * or whitespace: both separate tags wherever people write several.
 */
const tagSchema = z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,39}$/, {
  error:
    "a run tag is 1 to 40 characters of a-z, 0-9 and . _ : / -, starting with a letter or digit",
});

const lineSchema = (what: string, max: number) =>
  z
    .string()
    .refine(
      (value) => value.trim() === value && value.length > 0 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value),
      {
        error: `${what} must be one non-empty line`,
      },
    )
    .refine((value) => [...value].length <= max, {
      error: `${what} is at most ${max} characters`,
    });

const labelsShape = {
  title: lineSchema("a run title", TITLE_MAX_CHARACTERS).optional(),
  tags: z
    .array(tagSchema)
    .max(RUN_TAGS_MAX, { error: `a run carries at most ${RUN_TAGS_MAX} tags` })
    .refine((tags) => new Set(tags).size === tags.length, { error: "run tags must be unique" })
    .optional(),
  device: z
    .string()
    .regex(/^[a-z0-9-]{1,32}$/, {
      error: "a run device is 1 to 32 characters of a-z, 0-9 and -, such as linux or windows",
    })
    .optional(),
  deviceName: lineSchema("a run device name", DEVICE_NAME_MAX_CHARACTERS).optional(),
};

export const runLabelsSchema = z.strictObject(labelsShape);
export type RunLabels = z.infer<typeof runLabelsSchema>;

/** Folds what people type (`@Nightly`, a repeat) to the stored form, then validates. */
export function parseRunLabels(input: RunLabels): RunLabels {
  const tags = input.tags?.map((tag) => tag.trim().replace(/^@/, "").toLowerCase());
  const result = runLabelsSchema.safeParse({
    ...input,
    ...(tags === undefined ? {} : { tags: [...new Set(tags)] }),
  });
  if (!result.success) throw new Error(result.error.issues[0]?.message ?? "invalid run labels");
  return result.data;
}

/**
 * Labels given at export, over the ones the run was started with. Tags add up;
 * a title or device replaces. A new device drops the old device's name, which
 * describes something the run is no longer said to have run on.
 */
export function mergeRunLabels(admitted: RunLabels = {}, given: RunLabels = {}): RunLabels {
  const { deviceName, ...kept } = admitted;
  const sameDevice = given.device === undefined || given.device === admitted.device;
  return parseRunLabels({
    ...kept,
    ...(deviceName !== undefined && sameDevice ? { deviceName } : {}),
    ...given,
    tags: [...(admitted.tags ?? []), ...(given.tags ?? [])],
  });
}

/** The extensions a run's labels become; an absent label writes no key. */
export function labelExtensions(labels: RunLabels): Record<string, string | string[]> {
  return {
    ...(labels.title === undefined ? {} : { [PUBLICATION_TITLE_EXTENSION]: labels.title }),
    // Sorted, so the same tags given in another order export the same bytes.
    ...(labels.tags === undefined || labels.tags.length === 0
      ? {}
      : { [PUBLICATION_TAGS_EXTENSION]: [...labels.tags].sort() }),
    ...(labels.device === undefined ? {} : { [PUBLICATION_DEVICE_EXTENSION]: labels.device }),
    ...(labels.deviceName === undefined
      ? {}
      : { [PUBLICATION_DEVICE_NAME_EXTENSION]: labels.deviceName }),
  };
}
