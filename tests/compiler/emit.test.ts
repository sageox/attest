import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  type EmitResult,
  PlanArtifactSchema,
  SELECTION_MANIFEST_FILENAME,
  appConfigHash,
  committedSelectionManifestHash,
  driverRegistrySignature,
  emitCorpus,
  selectionManifestPath,
  sha256ContentHash,
  sha256ContentHashForFile,
} from "../../src/compiler/index.js";
import { parseRunSpecV2, parseSelectionManifest } from "../../src/contracts/index.js";
import {
  type AttestConfig,
  AttestError,
  type ResolvedDriver,
  parseAttestConfig,
} from "../../src/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, "..", "fixtures");

// Emission resolves every emitted call address against this registry, so it
// must cover every address the fixture corpus emits. Index 0 and 1 stay
// registration and welcome: the signature tests key off those positions.
const noop = () => ({});
const DRIVERS: ResolvedDriver[] = [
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

function configFor(rootAbs: string, personas = "personas.md"): AttestConfig {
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
      // Deliberately unsorted: the manifest must canonicalize tag order.
      excludedTags: ["@wip", "@pending", "@speculative"],
      phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
      ambiguity: "fail",
      requireFreshBeforeExpand: true,
      runSpecVersion: 2,
    },
    personas,
    evidence: { runsRoot: "runs", cacheRoot: "cache" },
  });
}

describe("emitCorpus — compiled artifacts + selectionManifest (C4/C5)", () => {
  let tmp: string;
  let root: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "attest-emit-"));
    root = join(tmp, "acceptance");
    cpSync(join(FIXTURES, "compiler-corpus"), root, { recursive: true });
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function emit(): EmitResult {
    return emitCorpus(configFor(root), DRIVERS);
  }

  it("writes one .plan.json per feature under compiledRoot, byte-equal to the returned artifacts", () => {
    const result = emit();
    expect(result.artifacts.map((a) => a.path)).toEqual([
      "compiled/navigation/sections.plan.json",
      "compiled/onboarding/registration.plan.json",
      "compiled/workspace/team-invite.plan.json",
    ]);
    for (const a of result.artifacts) {
      const onDisk = readFileSync(join(root, a.path), "utf8");
      expect(onDisk).toBe(a.bytes);
      expect(onDisk.endsWith("\n")).toBe(true);
    }
    expect(readFileSync(join(root, result.manifestPath), "utf8")).toBe(result.manifestBytes);
    expect(result.manifestPath).toBe(`compiled/${SELECTION_MANIFEST_FILENAME}`);
  });

  it("emits artifacts that re-parse under the artifact schema and RunSpec v2", () => {
    for (const a of emit().artifacts) {
      // Parse the emitted bytes, not the in-memory object.
      const parsed = PlanArtifactSchema.parse(JSON.parse(a.bytes));
      for (const scenario of parsed.scenarios) {
        for (const step of scenario.steps) {
          expect(() => parseRunSpecV2(step.spec)).not.toThrow();
        }
      }
    }
  });

  it("emits a manifest whose bytes parse under the strict selectionManifest schema", () => {
    const result = emit();
    const manifest = parseSelectionManifest(JSON.parse(result.manifestBytes));
    expect(manifest).toEqual(result.manifest);
  });

  it("fingerprints every C5 input class", () => {
    const manifest = emit().manifest;

    // archive-workspace.md is matched by no feature step and still appears: the
    // fingerprint covers the whole discovered corpus.
    expect(manifest.inputs.map((i) => i.path)).toEqual([
      "features/navigation/sections.feature",
      "features/onboarding/registration.feature",
      "features/workspace/team-invite.feature",
      "business-actions/archive-workspace.md",
      "business-actions/create-workspace.md",
      "business-actions/invite-member.md",
      "business-actions/open-invite.md",
      "business-actions/open-section.md",
      "business-actions/register-account.md",
      "verifications/signed-in.md",
    ]);
    for (const input of manifest.inputs) {
      expect(input.hash).toBe(sha256ContentHashForFile(join(root, input.path)));
    }
    expect(manifest.compilerVersion).toBe("1");
    expect(manifest.runSpecVersion).toBe(2);
    expect(manifest.matcherPolicy).toEqual({ ambiguity: "fail" });
    expect(manifest.phaseBuckets).toEqual({ Given: "fast", When: "primary", Then: "verification" });
    expect(manifest.excludedTags).toEqual(["@pending", "@speculative", "@wip"]);
    expect(manifest.corpusGlobs).toEqual([
      "features/**/*.feature",
      "business-actions/**/*.md",
      "verifications/**/*.md",
    ]);
    expect(manifest.personaCorpus.path).toBe("personas.md");
    expect(manifest.personaCorpus.hash).toBe(sha256ContentHashForFile(join(root, "personas.md")));
    expect(manifest.driverRegistrySignature).toBe(driverRegistrySignature(DRIVERS));
    expect(manifest.appConfigHash).toBe(appConfigHash(configFor(root)));
  });

  it("committedSelectionManifestHashEqualsTheEmittedBytesHash: the run-report corpus stamp names the manifest on disk", () => {
    // Must be the hash of the bytes emitCorpus wrote, not of a re-parse, so a
    // reader can recompute it from the committed file with shasum.
    const emitted = emit();
    const config = configFor(root);
    expect(selectionManifestPath(config)).toBe(join(root, "compiled", SELECTION_MANIFEST_FILENAME));
    expect(committedSelectionManifestHash(config)).toBe(sha256ContentHash(emitted.manifestBytes));
    unlinkSync(selectionManifestPath(config));
    expect(committedSelectionManifestHash(config)).toBeNull();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "committedSelectionManifestHashThrowsRatherThanReadingUnreadableAsAbsent",
    () => {
      // Root reads anything and Windows has no mode bits, so the case is skipped
      // where the permission cannot be made to fail.
      emit();
      const manifest = selectionManifestPath(configFor(root));
      chmodSync(manifest, 0o000);
      try {
        expect(() => committedSelectionManifestHash(configFor(root))).toThrow(/EACCES/);
      } finally {
        chmodSync(manifest, 0o644);
      }
    },
  );

  it("is byte-deterministic across repeated compile+emit runs (C2/C5)", () => {
    const first = emit();
    const firstBytes = new Map(first.artifacts.map((a) => [a.path, a.bytes]));
    const second = emit();
    expect(second.artifacts.map((a) => a.path)).toEqual([...firstBytes.keys()]);
    for (const a of second.artifacts) {
      expect(a.bytes).toBe(firstBytes.get(a.path));
      expect(readFileSync(join(root, a.path), "utf8")).toBe(a.bytes);
    }
    expect(second.manifestBytes).toBe(first.manifestBytes);
  });

  it("carries no absolute paths or machine identity in any emitted byte", () => {
    const result = emit();
    for (const bytes of [result.manifestBytes, ...result.artifacts.map((a) => a.bytes)]) {
      expect(bytes).not.toContain(root);
      expect(bytes).not.toContain(tmpdir());
    }
  });

  it("flips the manifest when an L2 doc's content changes (fingerprints are content-derived)", () => {
    const before = emit();
    const l2 = join(root, "verifications", "signed-in.md");
    writeFileSync(l2, `${readFileSync(l2, "utf8")}\n<!-- touched -->\n`, "utf8");
    const after = emit();
    expect(after.manifestBytes).not.toBe(before.manifestBytes);
  });

  it("fingerprints an L2 doc no feature step matched (whole corpus, not matched-only — C5/§09)", () => {
    // archive-workspace.md's alias is used by no feature step. A matched-only
    // fingerprint would drop it, and a later feature edit could bind to its
    // content without verify flipping stale.
    const unmatched = "business-actions/archive-workspace.md";

    const before = emit();
    const entry = before.manifest.inputs.find((i) => i.path === unmatched);
    expect(entry).toBeDefined();
    expect(entry?.hash).toBe(sha256ContentHashForFile(join(root, unmatched)));

    const abs = join(root, unmatched);
    writeFileSync(abs, `${readFileSync(abs, "utf8")}\n<!-- touched -->\n`, "utf8");
    const after = emit();
    expect(after.manifestBytes).not.toBe(before.manifestBytes);
  });

  it("refuses to write ANYTHING when the manifest fails the trust-boundary parse", () => {
    // A personas path that escapes the acceptance root passes the config schema
    // and loads, but relativePathSchema rejects it.
    mkdirSync(join(tmp, "outside"), { recursive: true });
    cpSync(join(root, "personas.md"), join(tmp, "outside", "personas.md"));
    const config = configFor(root, "../outside/personas.md");
    expect(() => emitCorpus(config, DRIVERS)).toThrow(/must be relative|escape/);
    expect(existsSync(join(root, "compiled"))).toBe(false);
  });

  it("refuses to emit a call address that resolves to no registered driver verb", () => {
    // The RunSpec schema proves the address grammar, not that the verb exists.
    const missingWelcome = DRIVERS.filter((d) => d.moduleId !== "welcome");

    let thrown: unknown;
    try {
      emitCorpus(configFor(root), missingWelcome);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(AttestError);
    const diagnostics = (thrown as AttestError).diagnostics;
    const welcome = diagnostics.find((d) => d.detail?.offender === "web/welcome/getSignedInState");
    expect(welcome).toBeDefined();
    expect(welcome?.code).toBe("attest.compile.unresolved-address");
    expect(welcome?.detail?.l2File).toBe("verifications/signed-in.md");

    expect(existsSync(join(root, "compiled"))).toBe(false);
  });

  it("resolves an address whose grammar is valid but whose verb is a typo", () => {
    const typoRegistry = DRIVERS.map((d) =>
      d.moduleId === "welcome" ? { ...d, verbs: { getSignedInStatus: noop } } : d,
    );
    expect(() => emitCorpus(configFor(root), typoRegistry)).toThrow(AttestError);
    expect(existsSync(join(root, "compiled"))).toBe(false);
  });
});

describe("driverRegistrySignature — stable, order-free, change-sensitive (C5)", () => {
  it("is identical for the same registry in any array order", () => {
    expect(driverRegistrySignature([...DRIVERS].reverse())).toBe(driverRegistrySignature(DRIVERS));
  });

  it("changes when a verb is added, renamed, or its module specifier moves", () => {
    const base = driverRegistrySignature(DRIVERS);
    const withExtraVerb = DRIVERS.map((d, i) =>
      i === 0 ? { ...d, verbs: { ...d.verbs, cancel: noop } } : d,
    );
    expect(driverRegistrySignature(withExtraVerb)).not.toBe(base);

    const renamedVerb = DRIVERS.map((d, i) =>
      i === 1 ? { ...d, verbs: { getSignedInStatus: noop } } : d,
    );
    expect(driverRegistrySignature(renamedVerb)).not.toBe(base);

    const movedModule = DRIVERS.map((d, i) =>
      i === 0 ? { ...d, specifier: "auth/registration.ts" } : d,
    );
    expect(driverRegistrySignature(movedModule)).not.toBe(base);
  });

  it("does not depend on verb-key insertion order within a module", () => {
    const swapped = DRIVERS.map((d, i) =>
      i === 0 ? { ...d, verbs: { open: noop, submit: noop } } : d,
    );
    expect(driverRegistrySignature(swapped)).toBe(driverRegistrySignature(DRIVERS));
  });
});

describe("appConfigHash — hashes exactly the compile/expand-relevant config subset (C5)", () => {
  function cfg(overrides: {
    compiledRoot?: string;
    personas?: string;
    requireFreshBeforeExpand?: boolean;
    projectName?: string;
    runsRoot?: string;
  }): AttestConfig {
    return parseAttestConfig({
      project: {
        name: overrides.projectName ?? "fixture",
        acceptanceRoot: new URL("file:///acceptance/"),
        features: "features/**/*.feature",
        businessActions: "business-actions/**/*.md",
        verifications: "verifications/**/*.md",
        compiledRoot: overrides.compiledRoot ?? "compiled",
      },
      compiler: {
        excludedTags: ["@wip"],
        phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
        ambiguity: "fail",
        requireFreshBeforeExpand: overrides.requireFreshBeforeExpand ?? true,
        runSpecVersion: 2,
      },
      personas: overrides.personas ?? "personas.md",
      evidence: { runsRoot: overrides.runsRoot ?? "runs", cacheRoot: "cache" },
    });
  }

  const base = () => appConfigHash(cfg({}));

  it("flips when compiledRoot moves (a move orphans committed plans)", () => {
    expect(appConfigHash(cfg({ compiledRoot: "dist/compiled" }))).not.toBe(base());
  });

  it("flips when the personas corpus path changes", () => {
    expect(appConfigHash(cfg({ personas: "people.md" }))).not.toBe(base());
  });

  it("flips when the requireFreshBeforeExpand gate policy changes", () => {
    expect(appConfigHash(cfg({ requireFreshBeforeExpand: false }))).not.toBe(base());
  });

  it("stays stable when only excluded fields change (project.name, evidence roots)", () => {
    // Hashing these would churn verify for cosmetic edits.
    expect(appConfigHash(cfg({ projectName: "renamed" }))).toBe(base());
    expect(appConfigHash(cfg({ runsRoot: "other-runs" }))).toBe(base());
  });
});
