import { describe, expect, it } from "vitest";

import { PlanArtifactSchema } from "../../src/compiler/index.js";

// Every negative case below is this object with exactly one mutation.
function validArtifact(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    planContract: "v1",
    compilerVersion: 1,
    feature: "features/workspace/team-creation.feature",
    featureName: "Workspace Creation",
    fingerprint: {
      inputs: [
        {
          path: "features/workspace/team-creation.feature",
          oid: "8f3a0000000000000000000000000000000000ab",
        },
        {
          path: "business-actions/create-workspace.md",
          oid: "1c9d0000000000000000000000000000000000cd",
        },
      ],
    },
    excluded: [
      { name: "Quotas enforced", index: 7, tags: ["@pending"], reason: "tag" },
      {
        name: "Workspace archived",
        index: 9,
        tags: [],
        reason: "unmatched-step",
        stepText: "Gabe archives the workspace",
      },
    ],
    scenarios: [
      {
        name: "Successful workspace creation",
        index: 0,
        rule: null,
        tags: ["@validated"],
        inputs: [{ name: "WORKSPACE_NAME", source: "capture", required: true }],
        rows: null,
        steps: [
          {
            phase: "when",
            stepText: 'Gabe creates a workspace called "Aurora"',
            persona: "gabe",
            source: {
              l2File: "business-actions/create-workspace.md",
              variant: "primary",
              alias: '{persona} creates a workspace called "{workspace_name}"',
            },
            spec: {
              version: 2,
              source: { kind: "action", id: "create-workspace" },
              operations: [
                {
                  call: { surface: "web", module: "workspace", verb: "create" },
                  body: { name: "$WORKSPACE_NAME" },
                  exports: { WORKSPACE_SLUG: ".data.slug" },
                },
              ],
            },
            params: { WORKSPACE_NAME: "Aurora" },
          },
        ],
      },
    ],
  };
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => v as Rec;
const arr = (v: unknown): Rec[] => v as Rec[];
const scenario0 = (a: Rec): Rec => arr(a.scenarios)[0];
const step0 = (a: Rec): Rec => arr(scenario0(a).steps)[0];
const specOf = (a: Rec): Rec => rec(step0(a).spec);
const op0 = (a: Rec): Rec => arr(specOf(a).operations)[0];

describe("PlanArtifactSchema — accepts the canonical shape", () => {
  it("parses a structurally-complete artifact", () => {
    const parsed = PlanArtifactSchema.parse(validArtifact());
    expect(parsed.scenarios[0]?.steps[0]?.source.alias).toBe(
      '{persona} creates a workspace called "{workspace_name}"',
    );
    expect(parsed.scenarios[0]?.steps[0]?.spec.version).toBe(2);
    expect(parsed.scenarios[0]?.steps[0]?.spec.operations).toHaveLength(1);
  });

  it("accepts a minimal single-operation spec and a scenario with no captures", () => {
    const a = validArtifact();
    step0(a).spec = {
      version: 2,
      source: { kind: "action", id: "noop-ish" },
      operations: [{ call: { surface: "web", module: "welcome", verb: "getSignedInState" } }],
    };
    step0(a).params = undefined;
    scenario0(a).inputs = [];
    expect(() => PlanArtifactSchema.parse(a)).not.toThrow();
  });

  it("accepts an outline scenario with rows + a bespoke bucket variant", () => {
    const a = validArtifact();
    scenario0(a).rows = [{ PAGE: "Overview" }, { PAGE: "Sessions" }];
    scenario0(a).inputs = [{ name: "PAGE", source: "outline-row", required: true }];
    rec(step0(a).source).variant = "expire";
    expect(() => PlanArtifactSchema.parse(a)).not.toThrow();
  });

  it("does NOT false-positive on a timestamp-named Examples column header", () => {
    const a = validArtifact();
    scenario0(a).rows = [{ date: "2026-07-06", createdAt: "yesterday", event_at: "noon" }];
    scenario0(a).inputs = [{ name: "DATE", source: "outline-row", required: true }];
    expect(() => PlanArtifactSchema.parse(a)).not.toThrow();
  });

  it("does NOT false-positive on a timestamp-shaped field inside a spec body", () => {
    const a = validArtifact();
    op0(a).body = { name: "$WORKSPACE_NAME", scheduledAt: "2026-07-06" };
    expect(() => PlanArtifactSchema.parse(a)).not.toThrow();
  });

  it("accepts a NESTED l2File under a corpus dir (recursive walk produces subpaths)", () => {
    const a = validArtifact();
    rec(step0(a).source).l2File = "business-actions/nested/create-workspace.md";
    expect(() => PlanArtifactSchema.parse(a)).not.toThrow();
  });
});

const forbiddenKeyCases: {
  name: string;
  mutate: (a: Rec) => void;
  path: (string | number)[];
  msgIncludes: string;
}[] = [
  {
    name: "top-level baseUrl",
    mutate: (a) => {
      a.baseUrl = "http://localhost:3000";
    },
    path: ["baseUrl"],
    msgIncludes: "runtime-only",
  },
  {
    name: "scenario-level runId",
    mutate: (a) => {
      scenario0(a).runId = "run_abc";
    },
    path: ["scenarios", 0, "runId"],
    msgIncludes: "runtime-only",
  },
  {
    name: "forceFail inside a spec operation",
    mutate: (a) => {
      op0(a).forceFail = "boom";
    },
    path: ["scenarios", 0, "steps", 0, "spec", "operations", 0, "forceFail"],
    msgIncludes: "runtime-only",
  },
  {
    name: "top-level compiledAt timestamp",
    mutate: (a) => {
      a.compiledAt = "2026-07-06T00:00:00Z";
    },
    path: ["compiledAt"],
    msgIncludes: "timestamp-shaped",
  },
  {
    name: "step-level created_at timestamp",
    mutate: (a) => {
      step0(a).created_at = 12345;
    },
    path: ["scenarios", 0, "steps", 0, "created_at"],
    msgIncludes: "timestamp-shaped",
  },
];

describe("PlanArtifactSchema — forbidden keys are named, not just strict-rejected", () => {
  it.each(forbiddenKeyCases)(
    "rejects $name with a named scan issue at the offending key",
    ({ mutate, path, msgIncludes }) => {
      const a = validArtifact();
      mutate(a);
      const res = PlanArtifactSchema.safeParse(a);
      expect(res.success).toBe(false);
      if (!res.success) {
        const scanIssue = res.error.issues.find(
          (i) => i.code === "custom" && JSON.stringify(i.path) === JSON.stringify(path),
        );
        expect(
          scanIssue,
          `expected a custom forbidden-key issue at ${JSON.stringify(path)}`,
        ).toBeDefined();
        expect(scanIssue?.message).toContain(msgIncludes);
      }
    },
  );
});

const structuralCases: {
  name: string;
  mutate: (a: Rec) => void;
}[] = [
  {
    name: "unknown top-level key (strict)",
    mutate: (a) => {
      a.extra = true;
    },
  },
  {
    name: "unknown key inside a step (strict)",
    mutate: (a) => {
      step0(a).mystery = 1;
    },
  },
  {
    name: "oid that is not 40 hex",
    mutate: (a) => {
      arr(rec(a.fingerprint).inputs)[0].oid = "deadbeef";
    },
  },
  {
    name: "l2File with a path-traversal segment",
    mutate: (a) => {
      rec(step0(a).source).l2File = "business-actions/../secrets.md";
    },
  },
  {
    name: "l2File outside the allowed corpus dirs",
    mutate: (a) => {
      rec(step0(a).source).l2File = "personas/create.md";
    },
  },
  {
    name: "duplicate declared input names",
    mutate: (a) => {
      scenario0(a).inputs = [
        { name: "WORKSPACE_NAME", source: "capture", required: true },
        { name: "WORKSPACE_NAME", source: "caller", required: false },
      ];
    },
  },
  {
    name: "unmatched-step exclusion missing stepText",
    mutate: (a) => {
      arr(a.excluded)[1] = { name: "x", index: 1, tags: [], reason: "unmatched-step" };
    },
  },
  {
    name: "tag exclusion carrying a stepText",
    mutate: (a) => {
      arr(a.excluded)[0].stepText = "should not be here";
    },
  },
  {
    name: "invalid phase",
    mutate: (a) => {
      step0(a).phase = "and";
    },
  },
  {
    name: "input name not UPPERCASE",
    mutate: (a) => {
      arr(scenario0(a).inputs)[0].name = "workspaceName";
    },
  },
  {
    name: "input source out of vocabulary",
    mutate: (a) => {
      arr(scenario0(a).inputs)[0].source = "environment";
    },
  },
  {
    name: "negative scenario index",
    mutate: (a) => {
      scenario0(a).index = -1;
    },
  },
  {
    name: "empty steps array",
    mutate: (a) => {
      scenario0(a).steps = [];
    },
  },
  {
    name: "spec missing its version discriminator",
    mutate: (a) => {
      specOf(a).version = undefined;
    },
  },
  {
    name: "spec with an empty operations array",
    mutate: (a) => {
      specOf(a).operations = [];
    },
  },
  {
    name: "spec call address carrying a placeholder (literal addresses only)",
    mutate: (a) => {
      rec(op0(a).call).verb = "$VERB";
    },
  },
];

describe("PlanArtifactSchema — structural invariants", () => {
  it.each(structuralCases)("rejects: $name", ({ mutate }) => {
    const a = validArtifact();
    mutate(a);
    expect(PlanArtifactSchema.safeParse(a).success).toBe(false);
  });
});

describe("PlanArtifactSchema — nullable vs required", () => {
  it("accepts an explicit rule string", () => {
    const a = validArtifact();
    scenario0(a).rule = "Only owners may create workspaces";
    expect(() => PlanArtifactSchema.parse(a)).not.toThrow();
  });

  it("rejects a missing featureName (required, not nullable)", () => {
    const a = validArtifact();
    a.featureName = undefined;
    expect(PlanArtifactSchema.safeParse(a).success).toBe(false);
  });
});

// The persona names its session's evidence directory verbatim, so it must be a
// portable path segment.

describe("PlanArtifactSchema — persona is a portable evidence-directory segment", () => {
  const nonPortablePersonas: { name: string; persona: string }[] = [
    { name: "a path separator (traversal-shaped)", persona: "ops/alice" },
    { name: "a dot (dotfile / '..' family)", persona: "ops.alice" },
    { name: "a space (non-portable segment)", persona: "ops alice" },
    { name: "65 characters (over the 64 cap)", persona: "p".repeat(65) },
  ];

  it.each(nonPortablePersonas)(
    "refuses a persona containing $name, naming the persona",
    ({ persona }) => {
      const a = validArtifact();
      step0(a).persona = persona;
      const res = PlanArtifactSchema.safeParse(a);
      expect(res.success).toBe(false);
      if (!res.success) {
        const issue = res.error.issues.find((i) => i.message.includes(`persona "${persona}"`));
        expect(issue, `expected an issue naming persona "${persona}"`).toBeDefined();
        expect(issue?.message).toContain("[A-Za-z0-9_-]{1,64}");
      }
    },
  );

  it("accepts the full portable charset at the length cap", () => {
    const a = validArtifact();
    step0(a).persona = `Ops_alice-2${"x".repeat(53)}`; // 64 chars, all charset classes
    expect(() => PlanArtifactSchema.parse(a)).not.toThrow();
  });
});
