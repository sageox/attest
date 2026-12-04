import { z } from "zod";

/** Shared by CLI arguments, REST file bodies and browser file selection. */
export const sessionFilePathSchema = z.string().refine(
  (value) =>
    value.startsWith("/") &&
    !value.includes("\\") &&
    [...value].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127) &&
    value
      .slice(1)
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== ".."),
  "must be a normalized absolute POSIX session file path",
);
export type SessionFilePath = z.infer<typeof sessionFilePathSchema>;

// Literal-content transport buffers snapshots and adapter staging concurrently;
// cap both an individual allocation and the whole project, including empty files.
export const MAX_FIXTURE_BYTES = 64 * 1024 * 1024;
export const MAX_FIXTURE_TOTAL_BYTES = 128 * 1024 * 1024;
export const MAX_FIXTURE_COUNT = 128;

export const fixtureLocationSchema = sessionFilePathSchema.refine(
  (location) => location.split("/").length > 2 && !location.startsWith("/attest/"),
  "fixtures need a containing directory outside reserved /attest (bundle, runtime and microphone)",
);
export const fixtureMetadataSchema = z.strictObject({
  location: fixtureLocationSchema,
  size: z.number().int().min(0).max(MAX_FIXTURE_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type FixtureMetadata = z.infer<typeof fixtureMetadataSchema>;

export function fixtureLocationsDisjoint(entries: readonly { location: string }[]): boolean {
  return entries.every((entry, index) =>
    entries
      .slice(0, index)
      .every(
        (other) =>
          entry.location !== other.location &&
          !entry.location.startsWith(`${other.location}/`) &&
          !other.location.startsWith(`${entry.location}/`),
      ),
  );
}

export const fixtureMetadataListSchema = z
  .array(fixtureMetadataSchema)
  .max(MAX_FIXTURE_COUNT)
  .refine(fixtureLocationsDisjoint, "duplicate or overlapping fixture destinations")
  .refine(
    (entries) => entries.reduce((sum, entry) => sum + entry.size, 0) <= MAX_FIXTURE_TOTAL_BYTES,
    "fixture total exceeds 128 MiB",
  );
