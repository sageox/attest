// Shared by every compiler-side suite: a fixture that emits a new verb address
// adds it here once.

import { pathToFileURL } from "node:url";

import { type AttestConfig, type ResolvedDriver, parseAttestConfig } from "../../src/index.js";

const noop = () => ({});

export const FIXTURE_DRIVERS: ResolvedDriver[] = [
  {
    surface: "web",
    moduleId: "registration",
    specifier: "registration.ts",
    sourceUrl: new URL("file:///synthetic/drivers/registration.ts"),
    verbs: { submit: noop, open: noop },
  },
  {
    surface: "web",
    moduleId: "welcome",
    specifier: "welcome.ts",
    sourceUrl: new URL("file:///synthetic/drivers/welcome.ts"),
    verbs: { getSignedInState: noop },
  },
  {
    surface: "web",
    moduleId: "invite",
    specifier: "invite.ts",
    sourceUrl: new URL("file:///synthetic/drivers/invite.ts"),
    verbs: { open: noop },
  },
  {
    surface: "web",
    moduleId: "navigation",
    specifier: "navigation.ts",
    sourceUrl: new URL("file:///synthetic/drivers/navigation.ts"),
    verbs: { open: noop },
  },
  {
    surface: "web",
    moduleId: "workspace",
    specifier: "workspace.ts",
    sourceUrl: new URL("file:///synthetic/drivers/workspace.ts"),
    verbs: { create: noop, invite: noop, archive: noop },
  },
];

export function fixtureConfig(
  rootAbs: string,
  options: { requireFreshBeforeExpand?: boolean; excludedTags?: string[] } = {},
): AttestConfig {
  return parseAttestConfig({
    project: {
      name: "fixture",
      acceptanceRoot: pathToFileURL(`${rootAbs}/`),
      features: "features/**/*.feature",
      businessActions: "business-actions/**/*.md",
      verifications: "verifications/**/*.md",
      compiledRoot: "compiled",
    },
    compiler: {
      excludedTags: options.excludedTags ?? ["@wip", "@pending", "@speculative"],
      phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
      ambiguity: "fail",
      requireFreshBeforeExpand: options.requireFreshBeforeExpand ?? true,
      runSpecVersion: 2,
    },
    personas: "personas.md",
    evidence: { runsRoot: "runs", cacheRoot: "cache" },
  });
}
