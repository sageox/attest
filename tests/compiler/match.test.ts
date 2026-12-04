import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  type AliasCorpus,
  type DriverVariant,
  type MatchOutcome,
  loadAliases,
  matchStepTotal,
} from "../../src/index.js";
import { must } from "../helpers/must.js";

let root: string;
let corpus: AliasCorpus;

const FIXTURES: Record<string, string> = {
  // Within-file rung overlap: the 1-arity template is a strict prefix-shape of
  // the 3-arity one.
  "business-actions/report-status.md": `---
aliases:
  primary:
    - "{persona} reports upload {state}"
    - "{persona} reports upload {state} with {done} of {total} chunks"
  fast:
    - "{persona} has reported upload {state}"
---
# BA: report status
`,
  // Escaped quotes in the template must match a real quoted step.
  "business-actions/create-team.md": `---
aliases:
  primary:
    - "{persona} creates a team called \\"{team_name}\\""
---
# BA: create team
`,
  "business-actions/legacy-flat.md": `---
aliases:
  - "the app is installed"
---
# BA: legacy flat
`,
  // Bespoke bucket (open vocabulary), reachable only via the tier-2 fallback.
  "business-actions/time-travel.md": `---
aliases:
  expire:
    - "7 days have passed"
---
# BA: time travel
`,
  "business-actions/duplicate-inside.md": `---
aliases:
  primary:
    - "the duplicate phrase fires"
    - "the duplicate phrase fires"
---
# BA: duplicate inside
`,
  "business-actions/length-rung.md": `---
aliases:
  primary:
    - "{persona} does {x}"
    - "{persona} does {x} right now"
---
# BA: length rung
`,
  // An action file declaring a verification: bucket, the tier-1 cross-corpus pattern.
  "business-actions/pipeline-wait.md": `---
aliases:
  primary:
    - "processing finishes"
  verification:
    - "it should finish within {minutes} minutes"
---
# BA: pipeline wait
`,
  // A verification file declaring a fast: bucket, the symmetric tier-1 direction.
  "verifications/cache-prewarmed.md": `---
aliases:
  fast:
    - "the cache is prewarmed"
---
# V: cache prewarmed
`,
  // Tier-precedence pair: tier 1 must shadow the tier-2 fallback claimant.
  "business-actions/prime-pipeline-declared.md": `---
aliases:
  fast:
    - "the pipeline is primed"
---
# BA: prime pipeline (declared fast)
`,
  "business-actions/prime-pipeline-legacy.md": `---
aliases:
  primary:
    - "the pipeline is primed"
---
# BA: prime pipeline (legacy primary)
`,
  // Tier-2 ambiguity: two action files whose only claim is the directory fallback.
  "business-actions/import-content-a.md": `---
aliases:
  primary:
    - "sample content has been imported"
---
# BA: import a
`,
  "business-actions/import-content-b.md": `---
aliases:
  primary:
    - "sample content has been imported"
---
# BA: import b
`,
  // Two verification files claiming one phrasing.
  "verifications/status-be.md": `---
aliases:
  - "the response should be 200 OK"
---
# V: status
`,
  "verifications/status-dup.md": `---
aliases:
  verification:
    - "the response should be 200 OK"
---
# V: status dup
`,
  // Three files claiming one phrasing: the ambiguity must name all claimants.
  "verifications/sync-health-a.md": `---
aliases:
  - "the sync should be healthy"
---
# V: sync a
`,
  "verifications/sync-health-b.md": `---
aliases:
  - "the sync should be healthy"
---
# V: sync b
`,
  "verifications/sync-health-c.md": `---
aliases:
  - "the sync should be healthy"
---
# V: sync c
`,
  "verifications/only-here.md": `---
aliases:
  - "the widget should be visible"
---
# V: only here
`,
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "alias-matcher-"));
  for (const [rel, content] of Object.entries(FIXTURES)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  corpus = loadAliases(root);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("loadAliases", () => {
  it("loads every fixture template incl. the bespoke `expire` bucket without throwing", () => {
    expect(corpus.actions.map((e) => e.bucket).sort()).toEqual(
      [
        "expire",
        "fast",
        "fast",
        "verification",
        "primary",
        "primary",
        "primary",
        "primary",
        "primary",
        "primary",
        "primary",
        "primary",
        "primary",
        "primary",
        "primary",
        "primary",
      ].sort(),
    );
    expect(corpus.verifications).toHaveLength(7);
    expect(corpus.verifications.filter((e) => e.bucket === "verification")).toHaveLength(6);
  });

  it('unescapes \\" in double-quoted templates so quoted-placeholder aliases can match', () => {
    const entry = must(corpus.actions.find((e) => e.name === "create-team"));
    expect(entry.template).toBe('{persona} creates a team called "{team_name}"');
  });
});

describe("matchStepTotal — total function", () => {
  interface Case {
    name: string;
    step: string;
    phase: DriverVariant;
    want:
      | {
          outcome: "match";
          entry: string;
          bucket: string;
          viaFallback: boolean;
          params?: Record<string, string>;
          template?: string;
        }
      | { outcome: "unmatched" }
      | { outcome: "ambiguous"; claimants: string[] };
  }

  const cases: Case[] = [
    {
      name: "higher-arity template beats the lazy-greedy lower-arity one",
      step: "Gabe reports upload complete with 3 of 5 chunks",
      phase: "primary",
      want: {
        outcome: "match",
        entry: "report-status",
        bucket: "primary",
        viaFallback: false,
        params: { persona: "Gabe", state: "complete", done: "3", total: "5" },
      },
    },
    {
      name: "lower-arity template still wins its own exact shape",
      step: "Gabe reports upload complete",
      phase: "primary",
      want: {
        outcome: "match",
        entry: "report-status",
        bucket: "primary",
        viaFallback: false,
        params: { persona: "Gabe", state: "complete" },
      },
    },
    {
      name: "duplicate phrasings inside ONE file are a benign tie, not ambiguous",
      step: "the duplicate phrase fires",
      phase: "primary",
      want: { outcome: "match", entry: "duplicate-inside", bucket: "primary", viaFallback: false },
    },
    {
      name: "equal-arity tie falls to the template-length rung",
      step: "Gabe does foo right now",
      phase: "primary",
      want: {
        outcome: "match",
        entry: "length-rung",
        bucket: "primary",
        viaFallback: false,
        template: "{persona} does {x} right now",
        params: { persona: "Gabe", x: "foo" },
      },
    },
    {
      name: "pronoun-subject step binds the persona slot (she)",
      step: "she reports upload complete",
      phase: "primary",
      want: {
        outcome: "match",
        entry: "report-status",
        bucket: "primary",
        viaFallback: false,
        params: { persona: "she", state: "complete" },
      },
    },
    {
      name: "pronoun-subject step binds the persona slot (he, fast bucket)",
      step: "he has reported upload complete",
      phase: "fast",
      want: {
        outcome: "match",
        entry: "report-status",
        bucket: "fast",
        viaFallback: false,
        params: { persona: "he", state: "complete" },
      },
    },
    {
      name: "possessive token binds the persona slot too (no exclusion)",
      step: "her reports upload complete",
      phase: "primary",
      want: {
        outcome: "match",
        entry: "report-status",
        bucket: "primary",
        viaFallback: false,
        params: { persona: "her", state: "complete" },
      },
    },
    {
      name: "a multiword name never fills the one-token persona slot",
      step: "Gabe Novak reports upload complete",
      phase: "primary",
      want: { outcome: "unmatched" },
    },
    {
      name: "Given picks the fast-bucket alias when the author declared one",
      step: "Gabe has reported upload complete",
      phase: "fast",
      want: { outcome: "match", entry: "report-status", bucket: "fast", viaFallback: false },
    },
    {
      name: "Then picks a verification alias in-bucket",
      step: "the widget should be visible",
      phase: "verification",
      want: { outcome: "match", entry: "only-here", bucket: "verification", viaFallback: false },
    },
    {
      name: "Then matches a verification-bucket alias declared inside a business-actions file via tier 1",
      step: "it should finish within 5 minutes",
      phase: "verification",
      want: {
        outcome: "match",
        entry: "pipeline-wait",
        bucket: "verification",
        viaFallback: false,
        params: { minutes: "5" },
      },
    },
    {
      name: "Given matches a fast-bucket alias declared inside a verifications file via tier 1",
      step: "the cache is prewarmed",
      phase: "fast",
      want: { outcome: "match", entry: "cache-prewarmed", bucket: "fast", viaFallback: false },
    },
    {
      name: "a declared tier-1 bucket shadows a coexisting directory-fallback claimant in another file",
      step: "the pipeline is primed",
      phase: "fast",
      want: {
        outcome: "match",
        entry: "prime-pipeline-declared",
        bucket: "fast",
        viaFallback: false,
      },
    },
    {
      name: "Given falls back to a primary-only alias (precondition phrasing)",
      step: 'Tina creates a team called "Acme"',
      phase: "fast",
      want: {
        outcome: "match",
        entry: "create-team",
        bucket: "primary",
        viaFallback: true,
        params: { persona: "Tina", team_name: "Acme" },
      },
    },
    {
      name: "Given falls back into a legacy flat action file (all-primary)",
      step: "the app is installed",
      phase: "fast",
      want: { outcome: "match", entry: "legacy-flat", bucket: "primary", viaFallback: true },
    },
    {
      name: "bespoke bucket (expire) is reachable only via the fallback and keeps its variant name",
      step: "7 days have passed",
      phase: "fast",
      want: { outcome: "match", entry: "time-travel", bucket: "expire", viaFallback: true },
    },
    {
      name: "a Given whose only match is a verification file with no fast/primary bucket is UNMATCHED (tier-2 refusal)",
      step: "the widget should be visible",
      phase: "fast",
      want: { outcome: "unmatched" },
    },
    {
      name: "a Then whose only match is a business action with no verification bucket is UNMATCHED (tier-2 refusal)",
      step: "the app is installed",
      phase: "verification",
      want: { outcome: "unmatched" },
    },
    {
      name: "one phrasing claimed by two verification files refuses as AMBIGUOUS",
      step: "the response should be 200 OK",
      phase: "verification",
      want: { outcome: "ambiguous", claimants: ["status-be", "status-dup"] },
    },
    {
      name: "two fallback-only claimants in the phase's corpus dir refuse as AMBIGUOUS",
      step: "sample content has been imported",
      phase: "fast",
      want: { outcome: "ambiguous", claimants: ["import-content-a", "import-content-b"] },
    },
    {
      name: "AMBIGUOUS names all claimants when three files bind one phrasing",
      step: "the sync should be healthy",
      phase: "verification",
      want: {
        outcome: "ambiguous",
        claimants: ["sync-health-a", "sync-health-b", "sync-health-c"],
      },
    },
    {
      name: "text no alias claims is UNMATCHED",
      step: "something nobody ever authored",
      phase: "primary",
      want: { outcome: "unmatched" },
    },
  ];

  it.each(cases)("$name", ({ step, phase, want }) => {
    const got: MatchOutcome = matchStepTotal(step, phase, corpus);
    expect(got.outcome).toBe(want.outcome);
    if (want.outcome === "match" && got.outcome === "match") {
      expect(got.entry.name).toBe(want.entry);
      expect(got.entry.bucket).toBe(want.bucket);
      expect(got.viaFallback).toBe(want.viaFallback);
      if (want.params) expect(got.params).toEqual(want.params);
      if (want.template) expect(got.entry.template).toBe(want.template);
    }
    if (want.outcome === "ambiguous" && got.outcome === "ambiguous") {
      const names = [...new Set(got.claimants.map((c) => c.name))].sort();
      expect(names).toEqual([...want.claimants].sort());
    }
  });

  it("is case-insensitive and trims the step text", () => {
    const got = matchStepTotal("  THE APP IS INSTALLED  ", "fast", corpus);
    expect(got.outcome).toBe("match");
  });
});
