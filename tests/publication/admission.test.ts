import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { ZERO_LLM_ROLLUP, parseCorpusSnapshot } from "../../src/contracts/index.js";
import {
  RUN_REPORT_VERSION,
  SCENARIO_REPORT_VERSION,
  exportFrozenRun,
  parseRunReport,
} from "../../src/index.js";
import {
  type RunAdmission,
  capturePublicationCorpusKey,
  captureRunAdmission,
  repositoryNameFromRemote,
  runAdmissionPath,
  scenarioKey,
  writeRunAdmissionFile,
} from "../../src/publication/index.js";
import { validatePublicationDocument } from "./contract-validation.js";

// Git learned SSH commit signing (gpg.format=ssh) in 2.34.
const SSH_SIGNING_AVAILABLE = (() => {
  if (spawnSync("ssh-keygen", ["-?"], { stdio: "ignore" }).error !== undefined) return false;
  const version = /git version (\d+)\.(\d+)/.exec(
    execFileSync("git", ["--version"], { encoding: "utf8" }),
  );
  if (version === null) return false;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  return major > 2 || (major === 2 && minor >= 34);
})();

const RUN_ID = "run_publication_admission";
const INSTANCE_ID = "features-provenance-i0";
const CORPUS_HASH = `sha256:${"a".repeat(64)}`;
const CORPUS_KEY = "attest:example-org/example-repo:apps/board/acceptance/features";
const STARTED_AT = "2026-09-14T00:00:00.000Z";
const HEAD_SHA = "1".repeat(40);
const OTHER_SHA = "2".repeat(40);

const temporaryDirectories: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function initializeGitRepository(): string {
  const directory = temporaryDirectory("attest-publication-git-");
  execFileSync("git", ["init", "--initial-branch=main"], { cwd: directory, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "attest@example.test"], {
    cwd: directory,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Attest publication test"], {
    cwd: directory,
    stdio: "pipe",
  });
  writeFileSync(join(directory, "README.md"), "initial\n");
  execFileSync("git", ["add", "README.md"], { cwd: directory, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: directory, stdio: "pipe" });
  return directory;
}

function writeFrozenRun(
  runsRoot: string,
  opts: {
    reportRunId?: string;
    reportCorpusHash?: string | null;
    snapshotCorpusHash?: string | null;
  } = {},
): string {
  const directory = join(runsRoot, RUN_ID);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "corpus-snapshot.json"),
    JSON.stringify({
      version: 1,
      runId: RUN_ID,
      corpusHash: opts.snapshotCorpusHash === undefined ? CORPUS_HASH : opts.snapshotCorpusHash,
      compiler: {
        compilerVersion: "1",
        artifactSchemaVersion: 1,
        excludedTags: [],
        featuresDir: "features",
        compiledRoot: "compiled",
      },
      selection: { features: [], tags: [], scenarios: [] },
      features: [
        {
          path: "features/provenance.feature",
          capability: "provenance",
          title: "Publication provenance",
          titleSource: "authored",
          tags: [],
          rules: [],
          plan: { status: "missing", path: "compiled/provenance.plan.json" },
          scenarios: [
            {
              index: 0,
              name: "captures admission",
              kind: "scenario",
              rule: null,
              ruleIndex: null,
              tags: { own: [], merged: [] },
              stepCount: 1,
              status: { kind: "compiled" },
              scenarioInstanceId: INSTANCE_ID,
              examples: [],
              rows: [],
            },
          ],
        },
      ],
      diagnostics: [],
    }),
  );
  const report = parseRunReport({
    version: RUN_REPORT_VERSION,
    runId: opts.reportRunId ?? RUN_ID,
    engine: {
      name: "@sageox/attest",
      version: "1.0.0",
      corpusHash: opts.reportCorpusHash === undefined ? CORPUS_HASH : opts.reportCorpusHash,
      corpusRoot: "acceptance",
    },
    createdAt: STARTED_AT,
    durationMs: 1000,
    finalizeStatus: "passed",
    scenarios: [
      {
        scenarioInstanceId: INSTANCE_ID,
        feature: "features/provenance.feature",
        report: {
          version: SCENARIO_REPORT_VERSION,
          scenario: "captures admission",
          rule: null,
          outcome: "passed",
          sessionStatus: "completed",
          startedAt: STARTED_AT,
          durationMs: 1000,
          sessions: [{ persona: "writer", sessionId: "ses_writer", baseRelease: "release" }],
          steps: [],
          pulledEvidence: [{ persona: "writer", path: "evidence/capture.txt" }],
          diagnostics: [],
          llm: ZERO_LLM_ROLLUP,
        },
      },
    ],
    network: { allowHosts: [], enforced: false, unrestricted: false },
    diagnostics: [],
    llmTotals: ZERO_LLM_ROLLUP,
  });
  writeFileSync(join(directory, "run-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  const evidenceDirectory = join(directory, "scenarios", INSTANCE_ID, "writer", "evidence");
  mkdirSync(evidenceDirectory, { recursive: true });
  writeFileSync(join(evidenceDirectory, "capture.txt"), "frozen evidence\n");
  return directory;
}

interface PublishedRun {
  source: { git: { branch: string | null; commit_sha: string | null; dirty: boolean | null } };
  corpus: { key: string };
  outcomes: Array<{ instance: { scenario_key: string }; evidence_entrypoint?: string }>;
  extensions: Record<string, unknown>;
}

function parsePublishedRun(path: string): PublishedRun {
  const document: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!validatePublicationDocument("run", document))
    throw new Error("invalid publication run document");
  return document as PublishedRun;
}

function withoutGit<T>(body: () => T): T {
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = temporaryDirectory("attest-publication-no-git-");
    return body();
  } finally {
    // Assigning undefined to process.env stores the string "undefined".
    if (originalPath === undefined) Reflect.deleteProperty(process.env, "PATH");
    else process.env.PATH = originalPath;
  }
}

afterEach(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
  temporaryDirectories.length = 0;
});

describe("publication admission provenance", () => {
  it("freezes a clean checkout before later changes and exports relative evidence paths", async () => {
    const checkout = initializeGitRepository();
    const runsRoot = temporaryDirectory("attest-publication-runs-");
    const admission = captureRunAdmission({
      runId: RUN_ID,
      cwd: checkout,
      startedAt: STARTED_AT,
      corpusKey: CORPUS_KEY,
    });
    writeFileSync(join(checkout, "changed-after-admission.txt"), "dirty after capture\n");
    const runDir = writeFrozenRun(runsRoot);
    writeRunAdmissionFile(runsRoot, admission);
    const outDir = temporaryDirectory("attest-publication-export-");

    const exported = await exportFrozenRun({ runDir, outDir });
    const published = parsePublishedRun(exported.runPath);

    expect(admission.git).toMatchObject({ branch: "main", dirty: false });
    expect(published.corpus.key).toBe(CORPUS_KEY);
    expect(published.extensions).toEqual({
      "attest.corpus_hash": CORPUS_HASH,
      "attest.git.first_parent": [admission.git.commitSha],
    });
    expect(published.source.git).toEqual({
      branch: admission.git.branch,
      commit_sha: admission.git.commitSha,
      dirty: false,
    });
    expect(
      readFileSync(
        join(outDir, "scenarios", INSTANCE_ID, "writer", "evidence/capture.txt"),
        "utf8",
      ),
    ).toBe("frozen evidence\n");
    const entrypoint = published.outcomes[0]?.evidence_entrypoint;
    expect(entrypoint).toBeDefined();
    expect(isAbsolute(entrypoint ?? "")).toBe(false);
    expect(entrypoint?.split("/")).not.toContain("..");
  });

  it("exports a dirty checkout as dirty", async () => {
    const checkout = initializeGitRepository();
    writeFileSync(join(checkout, "uncommitted.txt"), "dirty\n");
    const runsRoot = temporaryDirectory("attest-publication-runs-");
    const admission = captureRunAdmission({
      runId: RUN_ID,
      cwd: checkout,
      startedAt: STARTED_AT,
      corpusKey: CORPUS_KEY,
    });
    const runDir = writeFrozenRun(runsRoot);
    writeRunAdmissionFile(runsRoot, admission);

    const exported = await exportFrozenRun({
      runDir,
      outDir: temporaryDirectory("attest-publication-export-"),
    });

    expect(admission.git.dirty).toBe(true);
    expect(parsePublishedRun(exported.runPath).source.git.dirty).toBe(true);
  });

  it("exports unavailable Git provenance as explicit unknowns", async () => {
    const checkout = initializeGitRepository();
    const admission = withoutGit(() =>
      captureRunAdmission({
        runId: RUN_ID,
        cwd: checkout,
        startedAt: STARTED_AT,
        corpusKey: CORPUS_KEY,
      }),
    );
    const runsRoot = temporaryDirectory("attest-publication-runs-");
    const runDir = writeFrozenRun(runsRoot);
    writeRunAdmissionFile(runsRoot, admission);

    const exported = await exportFrozenRun({
      runDir,
      outDir: temporaryDirectory("attest-publication-export-"),
    });

    expect(admission.git).toEqual({ branch: null, commitSha: null, dirty: null });
    expect(parsePublishedRun(exported.runPath).source.git).toEqual({
      branch: null,
      commit_sha: null,
      dirty: null,
    });
  });

  it("rejects a frozen snapshot and terminal report that name different runs", async () => {
    const runsRoot = temporaryDirectory("attest-publication-runs-");
    const runDir = writeFrozenRun(runsRoot, { reportRunId: "run_other" });
    const outDir = temporaryDirectory("attest-publication-export-");

    await expect(exportFrozenRun({ runDir, outDir })).rejects.toThrow(
      "frozen snapshot and terminal report name different runs",
    );
    expect(existsSync(join(outDir, "run.json"))).toBe(false);
  });
  it.each([
    { reportCorpusHash: `sha256:${"b".repeat(64)}` },
    { reportCorpusHash: null },
    { snapshotCorpusHash: null },
  ])("rejects inconsistent frozen corpus provenance: %j", async (hashes) => {
    const runDir = writeFrozenRun(temporaryDirectory("attest-publication-runs-"), hashes);
    const outDir = temporaryDirectory("attest-publication-export-");

    await expect(exportFrozenRun({ runDir, outDir })).rejects.toThrow(
      "frozen snapshot and terminal report name different corpora",
    );
    expect(existsSync(join(outDir, "run.json"))).toBe(false);
  });

  it("keeps pre-admission runs with no corpus hash publishable using explicit unknowns", async () => {
    const runDir = writeFrozenRun(temporaryDirectory("attest-publication-runs-"), {
      reportCorpusHash: null,
      snapshotCorpusHash: null,
    });
    const exported = await exportFrozenRun({
      runDir,
      outDir: temporaryDirectory("attest-publication-export-"),
    });
    // No admission means no checkout facts: the scope is the app-relative path.
    expect(exported.run.corpus.key).toBe("attest:acceptance/features");
    expect(exported.run.extensions).toEqual({ "attest.corpus_hash": null });
    expect(parsePublishedRun(exported.runPath).source.git).toEqual({
      branch: null,
      commit_sha: null,
      dirty: null,
    });
  });

  it("publishes a run admitted under its manifest hash by Attest 0.0.5 exactly as it was admitted", async () => {
    const runDir = writeFrozenRun(temporaryDirectory("attest-publication-runs-"));
    const legacy: RunAdmission = {
      version: 1,
      runId: RUN_ID,
      producer: { name: "@sageox/attest", version: "0.0.5" },
      git: { branch: null, commitSha: null, dirty: null },
      startedAt: STARTED_AT,
      corpusKey: CORPUS_HASH,
    };
    writeFileSync(join(runDir, "run-admission.json"), JSON.stringify(legacy));

    const exported = await exportFrozenRun({
      runDir,
      outDir: temporaryDirectory("attest-publication-export-"),
    });
    const published = parsePublishedRun(exported.runPath);

    expect(published.corpus.key).toBe(CORPUS_HASH);
    expect(published.outcomes[0]?.instance.scenario_key).toBe(
      scenarioKey(
        CORPUS_HASH,
        "features/provenance.feature",
        "Publication provenance",
        null,
        "captures admission",
      ),
    );
    expect(published.extensions).toEqual({ "attest.corpus_hash": CORPUS_HASH });
  });

  it.each([
    ["conflicting corpus", { corpusKey: "attest:other" }],
    [
      "corpus in another features directory",
      { corpusKey: "attest:example-org/example-repo:apps/board/acceptance/other" },
    ],
    [
      "corpus whose path only shares a name suffix",
      { corpusKey: "attest:example-org/example-repo:apps/board/my-acceptance/features" },
    ],
    ["legacy hash of another corpus", { corpusKey: `sha256:${"b".repeat(64)}` }],
    ["missing corpus", { corpusKey: undefined }],
    ["missing producer", { producer: undefined }],
    ["invalid producer", { producer: { name: "", version: "1" } }],
    ["missing Git", { git: undefined }],
    ["invalid Git value", { git: { branch: null, commitSha: null, dirty: "false" } }],
    ["invalid commit", { git: { branch: null, commitSha: "oops", dirty: null } }],
    ["invalid start timestamp", { startedAt: "yesterday" }],
    ["unsupported version", { version: 2 }],
    ["different run", { runId: "run_other" }],
    [
      "first-parent history on a dirty run",
      { git: { branch: null, commitSha: HEAD_SHA, dirty: true, firstParent: [HEAD_SHA] } },
    ],
    [
      "first-parent history that starts at another commit",
      { git: { branch: null, commitSha: HEAD_SHA, dirty: false, firstParent: [OTHER_SHA] } },
    ],
    [
      "first-parent history with a reference that is not a token",
      {
        git: {
          branch: null,
          commitSha: HEAD_SHA,
          dirty: false,
          firstParent: [`${HEAD_SHA} team/repo#7`],
        },
      },
    ],
    [
      "empty first-parent history",
      { git: { branch: null, commitSha: HEAD_SHA, dirty: false, firstParent: [] } },
    ],
  ])("rejects an admission with %s instead of inventing provenance", async (_name, change) => {
    const runDir = writeFrozenRun(temporaryDirectory("attest-publication-runs-"));
    const admission: RunAdmission = {
      version: 1,
      runId: RUN_ID,
      producer: { name: "@sageox/attest", version: "1.0.0" },
      git: { branch: null, commitSha: null, dirty: null },
      startedAt: STARTED_AT,
      corpusKey: CORPUS_KEY,
    };
    writeFileSync(join(runDir, "run-admission.json"), JSON.stringify({ ...admission, ...change }));
    const outDir = temporaryDirectory("attest-publication-export-");

    await expect(exportFrozenRun({ runDir, outDir })).rejects.toThrow(/admission/);
    expect(existsSync(join(outDir, "run.json"))).toBe(false);
  });

  it.each([
    ["top level", (admission: RunAdmission) => ({ ...admission, surprise: true })],
    [
      "producer",
      (admission: RunAdmission) => ({
        ...admission,
        producer: { ...admission.producer, surprise: true },
      }),
    ],
    [
      "git",
      (admission: RunAdmission) => ({ ...admission, git: { ...admission.git, surprise: true } }),
    ],
  ])("writes no admission carrying an unknown field at the %s", (_level, extend) => {
    const runsRoot = temporaryDirectory("attest-publication-runs-");
    const admission: RunAdmission = {
      version: 1,
      runId: RUN_ID,
      producer: { name: "@sageox/attest", version: "1.0.0" },
      git: { branch: "main", commitSha: HEAD_SHA, dirty: false, firstParent: [HEAD_SHA] },
      startedAt: STARTED_AT,
      corpusKey: CORPUS_KEY,
    };

    expect(() => writeRunAdmissionFile(runsRoot, extend(admission) as RunAdmission)).toThrow(
      "invalid run admission",
    );
    expect(existsSync(runAdmissionPath(runsRoot, RUN_ID))).toBe(false);
  });

  it("publishes an admission a later release extended at every level exactly as without the additions", async () => {
    const admission: RunAdmission = {
      version: 1,
      runId: RUN_ID,
      producer: { name: "@sageox/attest", version: "1.0.0" },
      git: { branch: "main", commitSha: HEAD_SHA, dirty: false, firstParent: [HEAD_SHA] },
      startedAt: STARTED_AT,
      corpusKey: CORPUS_KEY,
    };
    const extended = {
      ...admission,
      surprise: { nested: true },
      producer: { ...admission.producer, build: "later-release" },
      git: { ...admission.git, signer: "later-release" },
    };
    const publish = async (document: unknown) => {
      const runDir = writeFrozenRun(temporaryDirectory("attest-publication-runs-"));
      writeFileSync(join(runDir, "run-admission.json"), JSON.stringify(document));
      const exported = await exportFrozenRun({
        runDir,
        outDir: temporaryDirectory("attest-publication-export-"),
      });
      return parsePublishedRun(exported.runPath);
    };

    const known = await publish(admission);
    const later = await publish(extended);

    expect(later).toEqual(known);
    expect(later.source.git).toEqual({ branch: "main", commit_sha: HEAD_SHA, dirty: false });
    expect(later.extensions["attest.git.first_parent"]).toEqual([HEAD_SHA]);
  });

  it("rejects a reused export destination and preserves the prior package", async () => {
    const runDir = writeFrozenRun(temporaryDirectory("attest-publication-runs-"));
    const outDir = temporaryDirectory("attest-publication-export-");
    const exported = await exportFrozenRun({ runDir, outDir });
    const originalRun = parsePublishedRun(exported.runPath);
    const originalPath = join(outDir, "scenarios", INSTANCE_ID, "writer", "evidence/capture.txt");
    rmSync(join(runDir, "scenarios"), { recursive: true });

    await expect(exportFrozenRun({ runDir, outDir })).rejects.toThrow(
      "publication output directory must be empty",
    );
    expect(parsePublishedRun(exported.runPath)).toEqual(originalRun);
    expect(readFileSync(originalPath, "utf8")).toBe("frozen evidence\n");
  });

  it("rejects unrelated destination contents without deleting them", async () => {
    const runDir = writeFrozenRun(temporaryDirectory("attest-publication-runs-"));
    const outDir = temporaryDirectory("attest-publication-export-");
    writeFileSync(join(outDir, "keep.txt"), "other work");

    await expect(exportFrozenRun({ runDir, outDir })).rejects.toThrow(
      "publication output directory must be empty",
    );
    expect(readFileSync(join(outDir, "keep.txt"), "utf8")).toBe("other work");
    expect(existsSync(join(outDir, "run.json"))).toBe(false);
  });

  it("rejects ambiguous publication names before writing report or evidence files", async () => {
    const runDir = writeFrozenRun(temporaryDirectory("attest-publication-runs-"));
    const snapshotPath = join(runDir, "corpus-snapshot.json");
    const snapshot = parseCorpusSnapshot(JSON.parse(readFileSync(snapshotPath, "utf8")));
    const feature = snapshot.features[0];
    feature.scenarios.push({
      ...feature.scenarios[0],
      index: 1,
      scenarioInstanceId: "features-provenance-i1",
    });
    writeFileSync(snapshotPath, JSON.stringify(snapshot));
    const outDir = temporaryDirectory("attest-publication-export-");

    await expect(exportFrozenRun({ runDir, outDir })).rejects.toThrow(
      "ambiguous scenario identity",
    );
    expect(readdirSync(outDir)).toEqual([]);
    expect(
      existsSync(join(runDir, "scenarios", INSTANCE_ID, "writer", "evidence/capture.txt")),
    ).toBe(true);
  });
  it.each(["fallback features", "plain examples", "failed", "pending", "not_run"])(
    "rejects exported run JSON with invalid conditional semantics: %s",
    async (defect) => {
      const runDir = writeFrozenRun(temporaryDirectory("attest-publication-runs-"));
      const exported = await exportFrozenRun({
        runDir,
        outDir: temporaryDirectory("attest-publication-export-"),
      });
      parsePublishedRun(exported.runPath);
      const capability = exported.run.corpus.capabilities[0] as {
        source: string;
        features: Array<{ scenarios: Array<{ examples: unknown[] }> }>;
      };
      if (defect === "fallback features") {
        capability.source = "fallback";
        capability.features.push(structuredClone(capability.features[0]));
      } else if (defect === "plain examples") {
        capability.features[0].scenarios[0].examples.push({
          tags: [],
          columns: ["value"],
          rows: [{ values: ["one"] }],
        });
      } else {
        exported.run.outcomes[0].status = defect;
        exported.run.outcomes[0].failure = undefined;
        exported.run.outcomes[0].reason = undefined;
      }
      writeFileSync(exported.runPath, JSON.stringify(exported.run));

      expect(() => parsePublishedRun(exported.runPath)).toThrow("invalid publication run document");
    },
  );
});

describe("publication corpus key", () => {
  function appInRepository(checkout: string, name: string): string {
    const appDir = join(checkout, "apps", name);
    mkdirSync(join(appDir, "acceptance", "features"), { recursive: true });
    return appDir;
  }

  function addOrigin(checkout: string, url: string): void {
    execFileSync("git", ["remote", "add", "origin", url], { cwd: checkout, stdio: "pipe" });
  }

  it("names the origin repository and the features directory's path inside the checkout", () => {
    const checkout = initializeGitRepository();
    addOrigin(checkout, "git@github.com:example-org/example-repo.git");
    const appDir = appInRepository(checkout, "board");

    expect(
      capturePublicationCorpusKey({ appDir, corpusRoot: "acceptance", featuresDir: "features" }),
    ).toBe(CORPUS_KEY);
  });

  it("keeps two apps in one repository in separate scopes", () => {
    const checkout = initializeGitRepository();
    addOrigin(checkout, "git@github.com:example-org/example-repo.git");
    const keys = ["board", "admin"].map((name) =>
      capturePublicationCorpusKey({
        appDir: appInRepository(checkout, name),
        corpusRoot: "acceptance",
        featuresDir: "features",
      }),
    );

    expect(keys).toEqual([
      "attest:example-org/example-repo:apps/board/acceptance/features",
      "attest:example-org/example-repo:apps/admin/acceptance/features",
    ]);
    const [board, admin] = keys.map((key) =>
      scenarioKey(key, "features/a.feature", "Feature", null, "Scenario"),
    );
    expect(board).not.toBe(admin);
  });

  it("names the path alone when the checkout has no origin remote", () => {
    const appDir = appInRepository(initializeGitRepository(), "board");
    expect(
      capturePublicationCorpusKey({ appDir, corpusRoot: "acceptance", featuresDir: "features" }),
    ).toBe("attest:apps/board/acceptance/features");
  });

  it("names the app directory itself when it is the acceptance root", () => {
    const checkout = initializeGitRepository();
    addOrigin(checkout, "https://github.com/example-org/example-repo.git");
    const appDir = appInRepository(checkout, "board");
    expect(capturePublicationCorpusKey({ appDir, corpusRoot: ".", featuresDir: "features" })).toBe(
      "attest:example-org/example-repo:apps/board/features",
    );
  });

  it("falls back to the app-relative path outside a Git checkout", () => {
    const appDir = temporaryDirectory("attest-publication-no-checkout-");
    expect(
      capturePublicationCorpusKey({ appDir, corpusRoot: "acceptance", featuresDir: "features" }),
    ).toBe("attest:acceptance/features");
  });

  it("falls back to the app-relative path when Git is unavailable", () => {
    const appDir = appInRepository(initializeGitRepository(), "board");
    expect(
      withoutGit(() =>
        capturePublicationCorpusKey({ appDir, corpusRoot: "acceptance", featuresDir: "features" }),
      ),
    ).toBe("attest:acceptance/features");
  });

  it.each([
    ["scp-like SSH", "git@github.com:example-org/example-repo.git", "example-org/example-repo"],
    ["HTTPS", "https://github.com/example-org/example-repo.git", "example-org/example-repo"],
    [
      "HTTPS without .git",
      "https://github.com/example-org/example-repo",
      "example-org/example-repo",
    ],
    ["trailing slash", "https://github.com/example-org/example-repo/", "example-org/example-repo"],
    [
      "SSH URL with port",
      "ssh://git@github.com:22/example-org/example-repo.git",
      "example-org/example-repo",
    ],
    ["nested group", "git@gitlab.example.com:group/sub/example-repo.git", "group/sub/example-repo"],
    ["file URL", "file:///srv/git/example-repo.git", "example-repo"],
    ["local path", "/srv/git/example-repo.git", "example-repo"],
  ])("reads the repository name from a %s remote", (_name, remote, expected) => {
    expect(repositoryNameFromRemote(remote)).toBe(expected);
  });

  it.each([
    ["drive path", "C:\\Users\\alice\\src\\example-repo", "example-repo"],
    ["drive path with .git", "C:\\Users\\alice\\src\\example-repo.git\\", "example-repo"],
    ["drive path with forward slashes", "D:/work/alice/example-repo.git", "example-repo"],
    ["UNC share", "\\\\fileserver\\git\\alice\\example-repo.git", "example-repo"],
    ["relative path", "..\\alice\\example-repo", "example-repo"],
    ["drive-relative path", "C:Users\\alice\\src\\example-repo.git", "example-repo"],
    ["drive path with a doubled slash", "C://work/alice/example-repo.git", "example-repo"],
  ])("keeps only the directory name of a Windows %s remote", (_name, remote, expected) => {
    expect(repositoryNameFromRemote(remote)).toBe(expected);
  });

  it.each([
    ["POSIX local path", "/srv/git/team\\example-repo.git"],
    ["scp-like path", "git@git.example.com:team\\example-repo.git"],
  ])("reads a backslash in a %s as a separator too", (_name, remote) => {
    // Nothing in the string says which system wrote it, and the two readings
    // differ only in how much is recorded: the shorter name is the safe one.
    expect(repositoryNameFromRemote(remote)).toBe("example-repo");
  });

  it.each([
    ["ext command", `ext::sh -c "git-remote-run --token FAKE-TOKEN-not-a-credential %S"`],
    ["ext command with a path", "ext::ssh -i /srv/keys/deploy git.example.com %S example-repo"],
    ["ext command shaped like a URL", "ext::https://git.example.com/example-org/example-repo"],
    ["another helper", "example-helper::address/example-org/example-repo"],
    ["digit-leading helper", "1helper::private-address"],
    [
      "helper command after a URL",
      "example-helper::https://git.example.com/example-repo --token FAKE-TOKEN-not-a-credential",
    ],
    ["helper URL with a substitution", "example-helper::us-west-2://$(cat /srv/keys/deploy)"],
    ["helper URL with a quoted segment", `example-helper::us-west-2://"example-repo"`],
    ["helper URL with a port and no path", "example-helper::https://git.example.com:8443"],
    ["helper URL with nothing after the scheme", "codecommit::us-west-2://"],
    [
      "helper URL with an @ in its query",
      "codecommit::us-west-2://example-repo?as=FAKE-TOKEN-not-a-credential@example",
    ],
  ])("records nothing from a helper-transport remote: %s", (_name, remote) => {
    expect(repositoryNameFromRemote(remote)).toBeNull();
  });

  it.each([
    ["region", "codecommit::us-west-2://example-repo", "example-repo"],
    ["region and profile", "codecommit::us-west-2://example-profile@example-repo", "example-repo"],
    [
      "region and an encoded profile delimiter",
      "codecommit::us-west-2://example-profile%40example-repo",
      "example-repo",
    ],
    [
      "region and a credential-shaped profile",
      "codecommit::us-west-2://u:FAKE-TOKEN-not-a-credential@example-repo",
      "example-repo",
    ],
    ["URL", "example-helper::https://git.example.com/v1/repos/example-repo.git/", "example-repo"],
    [
      "region and a query",
      "codecommit::us-west-2://example-repo?as=FAKE-TOKEN-not-a-credential",
      "example-repo",
    ],
  ])(
    "reads only the repository name from a helper remote with a %s address",
    (_name, remote, expected) => {
      const name = repositoryNameFromRemote(remote);
      expect(name).toBe(expected);
      expect(name).not.toContain("FAKE-TOKEN");
    },
  );

  it("keys two CodeCommit helper checkouts with one features path apart", () => {
    const keyFor = (remote: string) => {
      const checkout = initializeGitRepository();
      execFileSync("git", ["remote", "add", "origin", remote], { cwd: checkout, stdio: "pipe" });
      mkdirSync(join(checkout, "acceptance", "features"), { recursive: true });
      return capturePublicationCorpusKey({
        appDir: checkout,
        corpusRoot: "acceptance",
        featuresDir: "features",
      });
    };
    expect(keyFor("codecommit::us-west-2://example-repo")).toBe(
      "attest:example-repo:acceptance/features",
    );
    expect(keyFor("codecommit::us-west-2://example-profile@other-repo")).toBe(
      "attest:other-repo:acceptance/features",
    );
  });

  it("never carries remote credentials into the key", () => {
    // Assembled from parts so secret scanners do not flag a URI credential
    // literal; the value is an obvious fake either way.
    const userinfo = ["x-access-token", "FAKE-TOKEN-not-a-credential"].join(":");
    const remote = `https://${userinfo}@github.com/example-org/example-repo.git`;
    const name = repositoryNameFromRemote(remote);
    expect(name).toBe("example-org/example-repo");
    expect(name).not.toContain("FAKE-TOKEN");
  });

  // Assembled from parts so secret scanners do not flag a URI credential
  // literal; every value is an obvious fake.
  const TOKEN = ["FAKE", "TOKEN", "not", "a", "credential"].join("-");
  const AT = "@";
  const credentialedRemotes: Array<[string, string, string | null]> = [
    [
      "token@ HTTPS",
      `https://${TOKEN}${AT}github.com/example-org/example-repo.git`,
      "example-org/example-repo",
    ],
    [
      "user:pass@ HTTPS",
      `https://user:${TOKEN}${AT}git.example.com/example-org/example-repo.git`,
      "example-org/example-repo",
    ],
    [
      "percent-encoded userinfo",
      `https://us%40er:${TOKEN}%3A%40%2F${AT}git.example.com/example-org/example-repo.git`,
      "example-org/example-repo",
    ],
    [
      "user:pass@ SSH URL with port",
      `ssh://git:${TOKEN}${AT}git.example.com:22/example-org/example-repo.git`,
      "example-org/example-repo",
    ],
    [
      "scp-like with a password",
      `git:${TOKEN}${AT}git.example.com:example-org/example-repo.git`,
      "example-org/example-repo",
    ],
    // Git cannot use the forms below, but `git remote get-url` still prints them.
    [
      "scheme-less user:pass@host/path",
      `u:${TOKEN}${AT}git.example.com/example-org/example-repo`,
      "example-repo",
    ],
    [
      "scheme-less token@host/path",
      `${TOKEN}${AT}git.example.com/example-org/example-repo`,
      "example-repo",
    ],
    [
      "single-slash scheme",
      `https:/${TOKEN}${AT}git.example.com/example-org/example-repo.git`,
      "example-repo",
    ],
    [
      "doubled scheme",
      `https://https://u:${TOKEN}${AT}git.example.com/example-org/example-repo.git`,
      "example-org/example-repo",
    ],
    [
      "doubled scheme with an encoded @",
      `https://https://u:${TOKEN}%40git.example.com/example-org/example-repo.git`,
      "example-org/example-repo",
    ],
    [
      "scheme-less remote with a twice-encoded @",
      `user:${TOKEN}%2540git.example.com/example-org/example-repo`,
      "example-repo",
    ],
    [
      "doubled scheme with a thrice-encoded @",
      `https://https://u:${TOKEN}%252540git.example.com/example-org/example-repo.git`,
      "example-org/example-repo",
    ],
    // An `@` after a `?` or `#` cannot say which side holds the userinfo.
    [
      "doubled scheme with a query before the @",
      `https://https://u:${TOKEN}?x${AT}git.example.com/example-org/example-repo.git`,
      null,
    ],
    [
      "doubled scheme with a fragment before the @",
      `https://https://${TOKEN}:x#${AT}git.example.com/example-org/example-repo.git`,
      null,
    ],
    [
      "path segment holding the @ and removed by ..",
      `https://git.example.com/u:${TOKEN}${AT}x/../example-org/example-repo.git`,
      "example-org/example-repo",
    ],
    [
      "scp-like with a fragment before the @",
      `u:${TOKEN}#${AT}git.example.com:example-org/example-repo.git`,
      null,
    ],
    [
      "query token after an @ in the query",
      `https://git.example.com/example-org/example-repo.git?next=https://alice${AT}example.net/&access_token=${TOKEN}`,
      null,
    ],
    [
      "fragment token after an encoded @ in the query",
      `https://git.example.com/example-org/example-repo.git?next=alice%40example.net#access_token=${TOKEN}`,
      null,
    ],
    [
      "query token on an HTTPS remote",
      `https://git.example.com/example-org/example-repo.git?access_token=${TOKEN}`,
      "example-org/example-repo",
    ],
    [
      "query token on an scp-like remote",
      `git${AT}git.example.com:example-org/example-repo.git?access_token=${TOKEN}`,
      "example-org/example-repo",
    ],
    [
      "fragment token on a scheme-less remote",
      `u:${TOKEN}${AT}git.example.com:example-org/example-repo.git#access_token=${TOKEN}`,
      "example-org/example-repo",
    ],
    [
      "backslash separators",
      `https:\\\\u:${TOKEN}${AT}git.example.com\\example-org\\example-repo`,
      // Not a URL, so a local path: its directory name only.
      "example-repo",
    ],
    [
      "slash inside the password",
      `u:${TOKEN}/x${AT}git.example.com:example-org/example-repo.git`,
      "example-org/example-repo",
    ],
    [
      "unparseable port",
      `https://u:${TOKEN}${AT}git.example.com:notaport/example-org/example-repo`,
      null,
    ],
    ["userinfo and nothing else", `u:${TOKEN}${AT}`, null],
  ];

  it.each(credentialedRemotes)(
    "drops the credentials of a %s remote",
    (_name, remote, expected) => {
      const name = repositoryNameFromRemote(remote);
      expect(name).toBe(expected);
      expect(name ?? "").not.toContain(TOKEN);
      expect(name ?? "").not.toMatch(/@|%40/i);
    },
  );

  it.each([
    ["local path", "/srv/git/team@example-repo.git", "example-repo"],
    ["scp-like path", "git@git.example.com:example-org/example@repo.git", "repo"],
    ["HTTPS path", "https://git.example.com/example-org/example%40repo.git", null],
  ])("keeps only what follows an @ in a %s, credential or not", (_name, remote, expected) => {
    expect(repositoryNameFromRemote(remote)).toBe(expected);
  });

  it.each(credentialedRemotes)(
    "admits a checkout whose origin is a %s remote under a key without its credentials",
    (_name, remote, expected) => {
      const checkout = initializeGitRepository();
      execFileSync("git", ["remote", "add", "origin", remote], { cwd: checkout, stdio: "pipe" });
      mkdirSync(join(checkout, "acceptance", "features"), { recursive: true });

      const key = capturePublicationCorpusKey({
        appDir: checkout,
        corpusRoot: "acceptance",
        featuresDir: "features",
      });
      expect(key).toBe(
        expected === null ? "attest:acceptance/features" : `attest:${expected}:acceptance/features`,
      );
      expect(key).not.toContain(TOKEN);
    },
  );
});

function sessionId(n: number): string {
  return `ses_0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

/**
 * A caller's reference pattern, shaped like a hosted session link; the package
 * itself knows no product's format. No `g` flag: admission scans globally anyway.
 */
const SESSION_REFERENCES =
  /\/c\/(ses_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;

const firstParentSchema = z
  .array(
    z
      .string()
      .max(1024)
      .regex(/^[0-9a-f]{40}(?: [A-Za-z0-9_.:-]{1,128})*$/),
  )
  .min(1);

function decodeFirstParent(
  run: PublishedRun,
): Array<{ sha: string; references: string[] }> | undefined {
  if (!Object.hasOwn(run.extensions, "attest.git.first_parent")) return undefined;
  return firstParentSchema.parse(run.extensions["attest.git.first_parent"]).map((entry) => {
    const [sha, ...references] = entry.split(" ");
    return { sha, references };
  });
}

/** The receiving server's byte count; these fixtures hold no character its encoder escapes. */
function extensionBytes(extensions: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(extensions));
}

describe("publication first-parent history", () => {
  function gitOutput(checkout: string, ...args: string[]): string {
    return execFileSync("git", args, { cwd: checkout, encoding: "utf8", stdio: "pipe" }).trim();
  }

  function commit(checkout: string, message: string): string {
    gitOutput(checkout, "commit", "--allow-empty", "--quiet", "-m", message);
    return gitOutput(checkout, "rev-parse", "HEAD");
  }

  /**
   * An SSH-signed empty commit, with a throwaway key so no agent or hardware
   * key is asked to sign. The agent socket is dropped because some agents
   * block on a key they do not hold instead of declining.
   */
  function signedCommit(checkout: string, message: string): string {
    const keyDirectory = temporaryDirectory("attest-publication-signing-");
    const key = join(keyDirectory, "signing-key");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "attest-test", "-f", key], {
      stdio: "pipe",
    });
    const { SSH_AUTH_SOCK: _agent, ...environment } = process.env;
    execFileSync(
      "git",
      [
        "-c",
        "gpg.format=ssh",
        "-c",
        `user.signingkey=${key}`,
        "commit",
        "--allow-empty",
        "--quiet",
        "-S",
        "-m",
        message,
      ],
      { cwd: checkout, env: environment, stdio: "pipe", timeout: 20_000 },
    );
    return gitOutput(checkout, "rev-parse", "HEAD");
  }

  /** `count` empty commits on main in one process; one git spawn per commit is too slow. */
  function appendCommits(checkout: string, count: number): void {
    let stream = "";
    for (let index = 0; index < count; index++) {
      const message = `chore: step ${index}\n`;
      stream += "commit refs/heads/main\n";
      stream += `committer Attest publication test <attest@example.test> ${1_700_000_000 + index} +0000\n`;
      stream += `data ${Buffer.byteLength(message)}\n${message}`;
      if (index === 0) stream += "from refs/heads/main^0\n";
      stream += "\n";
    }
    execFileSync("git", ["fast-import", "--quiet"], {
      cwd: checkout,
      input: stream,
      stdio: "pipe",
    });
  }

  async function admitAndExport(checkout: string, firstParentReferences?: RegExp) {
    const admission = captureRunAdmission({
      runId: RUN_ID,
      cwd: checkout,
      startedAt: STARTED_AT,
      corpusKey: CORPUS_KEY,
      firstParentReferences,
    });
    const runsRoot = temporaryDirectory("attest-publication-runs-");
    const runDir = writeFrozenRun(runsRoot);
    writeRunAdmissionFile(runsRoot, admission);
    const exported = await exportFrozenRun({
      runDir,
      outDir: temporaryDirectory("attest-publication-export-"),
    });
    const run = parsePublishedRun(exported.runPath);
    return { admission, run, history: decodeFirstParent(run) };
  }

  async function exportAdmittedHistory(history: string[], extensions: Record<string, string>) {
    const runDir = writeFrozenRun(temporaryDirectory("attest-publication-runs-"));
    const admission: RunAdmission = {
      version: 1,
      runId: RUN_ID,
      producer: { name: "@sageox/attest", version: "1.0.0" },
      git: {
        branch: "main",
        commitSha: history[0].slice(0, 40),
        dirty: false,
        firstParent: history,
      },
      startedAt: STARTED_AT,
      corpusKey: CORPUS_KEY,
    };
    writeFileSync(join(runDir, "run-admission.json"), JSON.stringify(admission));
    const exported = await exportFrozenRun({
      runDir,
      outDir: temporaryDirectory("attest-publication-export-"),
      extensions,
    });
    return parsePublishedRun(exported.runPath);
  }

  it("lists HEAD's first-parent commits newest first, starting at the run's own commit", async () => {
    const checkout = initializeGitRepository();
    commit(checkout, "feat: first change");
    commit(checkout, "feat: second change");

    const { run, history } = await admitAndExport(checkout);

    expect(history?.map((entry) => entry.sha)).toEqual(
      gitOutput(checkout, "rev-list", "--first-parent", "HEAD").split("\n"),
    );
    expect(history?.[0]?.sha).toBe(run.source.git.commit_sha);
    expect(history?.[0]?.sha).toBe(gitOutput(checkout, "rev-parse", "HEAD"));
  });

  it("finds a session link a squash merge carries inside its PR body", async () => {
    const checkout = initializeGitRepository();
    const session = sessionId(1);
    const head = commit(
      checkout,
      [
        "feat(board): show who moved each run (#123)",
        "",
        "Runs now name whose work landed between them.",
        "",
        "* feat(board): first pass",
        "",
        "  Captured in the coding session at",
        `  <https://ledger.example.test/c/${session}>`,
        "",
        `* fix(board): address review ([session](https://ledger.example.test/c/${session}))`,
        "",
        "Co-authored-by: Coworker A <coworker-a@example.test>",
        "Co-authored-by: Coworker B <coworker-b@example.test>",
      ].join("\n"),
    );

    const { history } = await admitAndExport(checkout, SESSION_REFERENCES);

    expect(history?.[0]).toEqual({ sha: head, references: [session] });
  });

  it("records every distinct session one commit links, in first-seen order", async () => {
    const checkout = initializeGitRepository();
    const [earlier, later] = [sessionId(1), sessionId(2)];
    const head = commit(
      checkout,
      [
        "fix(import): pair on the importer",
        "",
        `Session-Link: https://ledger.example.test/c/${later}`,
        `Session-Link: https://ledger.example.test/c/${earlier}`,
        `Session-Link: https://ledger.example.test/c/${later}`,
      ].join("\n"),
    );

    const { history } = await admitAndExport(checkout, SESSION_REFERENCES);

    expect(history?.[0]).toEqual({ sha: head, references: [later, earlier] });
  });

  it("records a commit that links no session as its sha alone", async () => {
    const checkout = initializeGitRepository();
    const head = commit(
      checkout,
      "chore: tidy\n\nNot a session: https://ledger.example.test/c/ses_not-a-session-id\n",
    );

    const { run, history } = await admitAndExport(checkout, SESSION_REFERENCES);

    expect(history?.[0]).toEqual({ sha: head, references: [] });
    expect((run.extensions["attest.git.first_parent"] as string[])[0]).toBe(head);
  });

  it("records shas alone when the caller names no reference pattern", async () => {
    const checkout = initializeGitRepository();
    const head = commit(
      checkout,
      `feat: change\n\nSession-Link: https://ledger.example.test/c/${sessionId(1)}`,
    );

    const { run, history } = await admitAndExport(checkout);

    expect(history).toEqual([
      { sha: head, references: [] },
      { sha: gitOutput(checkout, "rev-parse", "HEAD~1"), references: [] },
    ]);
    expect(run.extensions["attest.git.first_parent"]).toEqual(history?.map((entry) => entry.sha));
  });

  it("records any tracker's tokens and skips captures that are not one", async () => {
    const checkout = initializeGitRepository();
    const head = commit(
      checkout,
      [
        "fix(import): pair on the importer",
        "",
        "Refs: PROJ-42",
        "Refs: team/repo#7",
        `Refs: ${"x".repeat(129)}`,
        "Fixes: gh:1234",
        "Refs: PROJ-42",
        "Closes the loop.",
      ].join("\n"),
    );

    // `Closes` matches with the group absent; slashes, `#` and 129 characters are not tokens.
    const { history } = await admitAndExport(checkout, /(?:Refs|Fixes): (\S+)|Closes/);

    expect(history?.[0]).toEqual({ sha: head, references: ["PROJ-42", "gh:1234"] });
  });

  it.each([
    ["no capture group", /ses_[0-9a-f-]+/],
    ["two capture groups", /(ses)_([0-9a-f-]+)/],
  ])("refuses a reference pattern with %s before probing Git", (_name, pattern) => {
    // Not a checkout, so no history would be captured: only a check made
    // before the Git probes can refuse the pattern here.
    const checkout = temporaryDirectory("attest-publication-no-git-");

    expect(() =>
      captureRunAdmission({
        runId: RUN_ID,
        cwd: checkout,
        startedAt: STARTED_AT,
        corpusKey: CORPUS_KEY,
        firstParentReferences: pattern,
      }),
    ).toThrow("firstParentReferences must have exactly one capture group");
  });

  it.skipIf(!SSH_SIGNING_AVAILABLE)(
    "reads the history the same when Git is configured to show commit signatures (needs ssh-keygen and Git >= 2.34)",
    async () => {
      const checkout = initializeGitRepository();
      const initial = gitOutput(checkout, "rev-parse", "HEAD");
      const session = sessionId(1);
      const head = signedCommit(
        checkout,
        `feat: signed\n\nhttps://ledger.example.test/c/${session}`,
      );
      gitOutput(checkout, "config", "log.showSignature", "true");
      // The hazard is live: a plain log now interleaves signature text with the records.
      expect(gitOutput(checkout, "log", "--format=%H").split("\n")).not.toEqual([head, initial]);

      const { history } = await admitAndExport(checkout, SESSION_REFERENCES);

      expect(history).toEqual([
        { sha: head, references: [session] },
        { sha: initial, references: [] },
      ]);
    },
  );

  it("omits the history from a dirty checkout", async () => {
    const checkout = initializeGitRepository();
    commit(checkout, `feat: change\n\nSession-Link: https://ledger.example.test/c/${sessionId(1)}`);
    writeFileSync(join(checkout, "uncommitted.txt"), "dirty\n");

    const { admission, run } = await admitAndExport(checkout, SESSION_REFERENCES);

    expect(admission.git.dirty).toBe(true);
    expect(admission.git.firstParent).toBeUndefined();
    expect(Object.keys(run.extensions)).toEqual(["attest.corpus_hash"]);
  });

  it("follows first parents only, so a merged branch's own commits are not listed", async () => {
    const checkout = initializeGitRepository();
    const initial = gitOutput(checkout, "rev-parse", "HEAD");
    gitOutput(checkout, "checkout", "--quiet", "-b", "feature");
    commit(
      checkout,
      `feat: on the branch\n\nSession-Link: https://ledger.example.test/c/${sessionId(9)}`,
    );
    gitOutput(checkout, "checkout", "--quiet", "main");
    gitOutput(
      checkout,
      "merge",
      "--no-ff",
      "--quiet",
      "-m",
      `Merge feature\n\nSession-Link: https://ledger.example.test/c/${sessionId(1)}`,
      "feature",
    );
    const merge = gitOutput(checkout, "rev-parse", "HEAD");

    const { history } = await admitAndExport(checkout, SESSION_REFERENCES);

    expect(history).toEqual([
      { sha: merge, references: [sessionId(1)] },
      { sha: initial, references: [] },
    ]);
  });

  it("keeps the 120 newest commits of a longer history", async () => {
    const checkout = initializeGitRepository();
    appendCommits(checkout, 125);
    const newest = gitOutput(checkout, "rev-list", "--first-parent", "HEAD").split("\n");

    const { history } = await admitAndExport(checkout);

    expect(newest).toHaveLength(126);
    expect(history?.map((entry) => entry.sha)).toEqual(newest.slice(0, 120));
  });

  it("cuts a commit linking more sessions than fit to the whole ids within 1024 bytes", async () => {
    const checkout = initializeGitRepository();
    const sessions = Array.from({ length: 30 }, (_, index) => sessionId(index));
    const head = commit(
      checkout,
      [
        "feat: big pairing day",
        "",
        ...sessions.map((id) => `https://ledger.example.test/c/${id}`),
      ].join("\n"),
    );

    const { run, history } = await admitAndExport(checkout, SESSION_REFERENCES);

    // 40 sha bytes plus 41 per " ses_<uuid>" reaches exactly 1024 at 24 ids.
    expect(history?.[0]).toEqual({ sha: head, references: sessions.slice(0, 24) });
    expect(Buffer.byteLength((run.extensions["attest.git.first_parent"] as string[])[0])).toBe(
      1024,
    );
  });

  it("publishes no history when a commit message forges a log record", async () => {
    const checkout = initializeGitRepository();
    commit(
      checkout,
      `feat: innocent\n\x1e\n${"f".repeat(40)}\x1fhttps://ledger.example.test/c/${sessionId(1)}\n`,
    );

    const { admission, run } = await admitAndExport(checkout, SESSION_REFERENCES);

    expect(admission.git.dirty).toBe(false);
    expect(admission.git.firstParent).toBeUndefined();
    expect(Object.keys(run.extensions)).toEqual(["attest.corpus_hash"]);
  });

  it("drops the oldest commits until the history and the caller's extensions fit 16 KiB together", async () => {
    // 120 commits of 1024 bytes each: far over budget on their own.
    const history = Array.from({ length: 120 }, (_, commitIndex) =>
      [
        commitIndex.toString(16).padStart(40, "0"),
        ...Array.from({ length: 24 }, (_, index) => sessionId(commitIndex * 24 + index)),
      ].join(" "),
    );
    const extensions = {
      george_cohort: "A",
      george_partition_sha256: "b".repeat(64),
      george_notes: "n".repeat(1024),
    };

    const run = await exportAdmittedHistory(history, extensions);
    const published = firstParentSchema.parse(run.extensions["attest.git.first_parent"]);

    expect(run.extensions).toMatchObject({ ...extensions, "attest.corpus_hash": CORPUS_HASH });
    expect(published.length).toBeGreaterThan(0);
    expect(published).toEqual(history.slice(0, published.length));
    expect(extensionBytes(run.extensions)).toBeLessThanOrEqual(16 * 1024);
    // Trimmed only as far as needed: one more commit would not fit.
    expect(
      extensionBytes({
        ...run.extensions,
        "attest.git.first_parent": history.slice(0, published.length + 1),
      }),
    ).toBeGreaterThan(16 * 1024);
  });

  it("leaves the history out rather than failing an export the caller's extensions nearly fill", async () => {
    const extensions: Record<string, string> = Object.fromEntries(
      Array.from({ length: 15 }, (_, index) => [`caller_${index}`, "x".repeat(1024)]),
    );
    extensions.caller_pad = "";
    const spare = 16 * 1024 - extensionBytes({ ...extensions, "attest.corpus_hash": CORPUS_HASH });
    // Room for an empty list (29 bytes) but not HEAD's sha-only entry (71 bytes).
    extensions.caller_pad = "p".repeat(spare - 50);

    const run = await exportAdmittedHistory([HEAD_SHA], extensions);

    expect(run.extensions).toEqual({ ...extensions, "attest.corpus_hash": CORPUS_HASH });
  });
});
