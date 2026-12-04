import { describe, expect, it } from "vitest";
import {
  JsonSerializationError,
  parseSelectionManifest,
  selectionManifestSchema,
} from "../../src/contracts/index.js";
import { ContractVersionError } from "../../src/index.js";

const HASH_A = `sha256:${"a".repeat(64)}`;
const HASH_B = `sha256:${"b".repeat(64)}`;

function validSelectionManifest(): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify({
      version: 1,
      compilerVersion: "0.1.0",
      runSpecVersion: 2,
      matcherPolicy: { ambiguity: "fail" },
      excludedTags: ["@pending", "@wip"],
      phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
      corpusGlobs: ["features/**/*.feature", "business-actions/*.md"],
      inputs: [
        { path: "features/registration.feature", hash: HASH_A },
        { path: "business-actions/register-account.md", hash: HASH_B },
      ],
      personaCorpus: { path: "personas.md", hash: HASH_A },
      driverRegistrySignature: HASH_B,
      appConfigHash: HASH_A,
    }),
  );
}

describe("selectionManifest v1 schema", () => {
  it("parses a full fingerprint set and preserves every input", () => {
    const manifest = parseSelectionManifest(validSelectionManifest());
    expect(manifest.inputs).toHaveLength(2);
    expect(manifest.inputs[0]).toEqual({ path: "features/registration.feature", hash: HASH_A });
    // ADR-003: persona corpus is a required freshness input.
    expect(manifest.personaCorpus).toEqual({ path: "personas.md", hash: HASH_A });
    expect(manifest.driverRegistrySignature).toBe(HASH_B);
  });

  it("rejects malformed content hashes", () => {
    for (const bad of ["deadbeef", "sha256:xyz", `md5:${"a".repeat(64)}`, ""]) {
      const manifest = validSelectionManifest();
      manifest.appConfigHash = bad;
      expect(selectionManifestSchema.safeParse(manifest).success).toBe(false);
    }
  });

  it("rejects a manifest missing the persona corpus fingerprint", () => {
    const { personaCorpus: _omitted, ...manifest } = validSelectionManifest();
    expect(selectionManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it("rejects runtime values smuggled in as extra keys (strict shape)", () => {
    const withRuntime = { ...validSelectionManifest(), baseUrl: "http://localhost:3000" };
    expect(selectionManifestSchema.safeParse(withRuntime).success).toBe(false);
    const withRunId = { ...validSelectionManifest(), runId: "run-42" };
    expect(selectionManifestSchema.safeParse(withRunId).success).toBe(false);
  });

  it("rejects fingerprint paths that are absolute or escape the acceptance root", () => {
    // URI references (`file:///…`, `https://…`, protocol-relative `//host`) clear
    // the leading-slash and `..` checks, yet a `new URL(path, root)` consumer
    // resolves them out of the root.
    for (const bad of [
      "/etc/passwd",
      "../../secrets",
      "a/../../b",
      "C:\\win\\x",
      "file:///etc/passwd",
      "https://host/x",
      "//host/x",
    ]) {
      const manifest = validSelectionManifest();
      (manifest.inputs as Record<string, unknown>[])[0] = { path: bad, hash: HASH_A };
      expect(selectionManifestSchema.safeParse(manifest).success).toBe(false);
    }
  });

  it("rejects a persona corpus path that escapes the acceptance root", () => {
    const manifest = validSelectionManifest();
    manifest.personaCorpus = { path: "../personas.md", hash: HASH_A };
    expect(selectionManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it("rejects a RunSpec version this build does not emit", () => {
    const manifest = { ...validSelectionManifest(), runSpecVersion: 1 };
    expect(selectionManifestSchema.safeParse(manifest).success).toBe(false);
  });
});

describe("selectionManifest cycle guard at the trust boundary", () => {
  it("rejects a cyclic matcherPolicy with a structured error, never a stack overflow", () => {
    const policy: Record<string, unknown> = { ambiguity: "fail" };
    policy.self = policy;
    const manifest = validSelectionManifest();
    manifest.matcherPolicy = policy;
    expect(() => parseSelectionManifest(manifest)).toThrow(JsonSerializationError);
    expect(() => parseSelectionManifest(manifest)).toThrow(/circular reference/);
  });
});

describe("selectionManifest version gate", () => {
  it("rejects an unsupported version, naming selectionManifest and both versions", () => {
    try {
      parseSelectionManifest({ ...validSelectionManifest(), version: 2 });
      expect.unreachable("unsupported versions must be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractVersionError);
      const { diagnostic } = err as ContractVersionError;
      expect(diagnostic.component).toBe("selectionManifest");
      expect(diagnostic.supported).toBe(1);
      expect(diagnostic.received).toBe(2);
    }
  });
});
