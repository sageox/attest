import { z } from "zod";
import {
  MAX_FIXTURE_COUNT,
  fixtureLocationSchema,
  fixtureLocationsDisjoint,
} from "../contracts/session-fixture.js";

// Host-only declarations stay out of the JSON contracts consumed by the report SPA.
export const projectFixtureSchema = z.strictObject({
  source: z
    .instanceof(URL)
    .refine(
      (url) => url.protocol === "file:" && !url.search && !url.hash,
      "fixture source must be a file URL, normally new URL('./data/file', import.meta.url)",
    ),
  location: fixtureLocationSchema,
});
export const projectFixturesSchema = z
  .array(projectFixtureSchema)
  .max(MAX_FIXTURE_COUNT)
  .refine(fixtureLocationsDisjoint, "duplicate or overlapping fixture destinations");
export type ProjectFixture = z.infer<typeof projectFixtureSchema>;
