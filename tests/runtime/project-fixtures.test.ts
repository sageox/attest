import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { projectFixturesSchema } from "../../src/app/fixtures.js";
import { bundleProject } from "../../src/cli/bundle-project.js";
import { emitCorpus, readCorpus, verifySelection } from "../../src/compiler/index.js";
import { MAX_FIXTURE_BYTES, MAX_FIXTURE_COUNT } from "../../src/contracts/session-fixture.js";
import type { FinalizedRegistry } from "../../src/index.js";
import { Orchestrator } from "../../src/runtime/index.js";
import { fixtureMetadata, snapshotProjectFixtures } from "../../src/runtime/project-fixtures.js";
import {
  resolveBundleSessionFiles,
  sessionBundleDirOf,
  sessionFilesDigest,
} from "../../src/runtime/session-files.js";
import { FIXTURE_DRIVERS, fixtureConfig } from "../helpers/compiler-fixture.js";
import { FakeProvider } from "./orchestrator/fake-provider.js";

const roots: string[] = [];
function temp() {
  const root = mkdtempSync(join(tmpdir(), "attest-fixtures-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const binary = Buffer.from([0, 255, 128, 195, 40, 13, 10]);
function project() {
  const root = temp();
  const source = pathToFileURL(join(root, "input.bin"));
  writeFileSync(source, binary);
  const config = fixtureConfig(root);
  config.session.fixtures = [{ source, location: "/fixtures/media/input.bin" }];
  const registry = { config, drivers: [], executors: [] } as unknown as FinalizedRegistry;
  const bundle = (fixtures = snapshotProjectFixtures(config.session.fixtures)) =>
    bundleProject({
      registry,
      appDir: pathToFileURL(`${root}/`),
      bundleDir: join(root, "bundle"),
      envAllowlist: [],
      networkAllowlist: [],
      fixtures,
    });
  return { root, source, config, bundle };
}

describe("portable project fixture snapshots", () => {
  it("ships exact binary bytes to an off-host provider after the host sources disappear", async () => {
    const p = project();
    const generated = p.bundle();
    writeFileSync(join(generated.bundleDir, "undeclared.bin"), "private");
    const files = resolveBundleSessionFiles(generated.bundleDir);
    const fixture = files.find((file) => file.role === "fixture");
    expect(fixture).toEqual({
      role: "fixture",
      location: "/fixtures/media/input.bin",
      writable: false,
      content: { kind: "bytes", bytes: binary },
    });
    expect(files.map((file) => file.location)).toEqual([
      "/attest/bundle/manifest.json",
      "/attest/bundle/package.json",
      "/attest/bundle/runtime-entry.js",
      "/fixtures/media/input.bin",
    ]);
    expect(generated.manifest.fixtures).toEqual([
      {
        location: "/fixtures/media/input.bin",
        size: binary.length,
        sha256: createHash("sha256").update(binary).digest("hex"),
      },
    ]);
    // With all host inputs gone, only literal content can satisfy this provider.
    rmSync(p.root, { recursive: true, force: true });
    const provider = new FakeProvider();
    provider.capabilities.supportsSessionFixtures = true;
    const spec = {
      sessionId: "remote",
      persona: "casey",
      baseUrl: "http://example.test",
      allowHosts: [],
      files,
    };
    const session = await provider.provision(spec);
    expect(provider.readSessionFile("remote", "/fixtures/media/input.bin")).toEqual(binary);
    const copy = provider.readSessionFile("remote", "/fixtures/media/input.bin");
    copy?.fill(0);
    expect(provider.readSessionFile("remote", "/fixtures/media/input.bin")).toEqual(binary);
    expect(Object.keys(fixture ?? {}).sort()).toEqual(["content", "location", "role", "writable"]);
    await session.teardown();
  });

  it("refuses an unsupported provider before provisioning", async () => {
    const p = project();
    const files = resolveBundleSessionFiles(p.bundle().bundleDir);
    const provider = new FakeProvider();
    const orchestrator = new Orchestrator({ provider });
    const result = await orchestrator.requestSession({
      persona: "casey",
      baseUrl: "http://example.test",
      files,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("BACKEND_CANNOT_STAGE_FIXTURES");
    expect(provider.provisionedSpecs).toEqual([]);
  });

  it("checks and stages the same snapshot despite a later host mutation", () => {
    const p = project();
    cpSync(new URL("../fixtures/compiler-corpus/", import.meta.url), p.root, { recursive: true });
    emitCorpus(p.config, FIXTURE_DRIVERS);
    const snapshots = snapshotProjectFixtures(p.config.session.fixtures);
    expect(verifySelection(p.config, FIXTURE_DRIVERS).fresh).toBe(true);
    writeFileSync(p.source, "changed");
    expect(verifySelection(p.config, FIXTURE_DRIVERS).fresh).toBe(false);
    expect(() => readCorpus(p.config, FIXTURE_DRIVERS)).toThrow();
    expect(
      readCorpus(p.config, FIXTURE_DRIVERS, { fixtures: snapshots }).inScope.length,
    ).toBeGreaterThan(0);
    const before = resolveBundleSessionFiles(p.bundle(snapshots).bundleDir);
    expect(before.find((f) => f.role === "fixture")?.content).toEqual({
      kind: "bytes",
      bytes: binary,
    });
    const after = resolveBundleSessionFiles(p.bundle().bundleDir);
    expect(sessionFilesDigest(before)).not.toBe(sessionFilesDigest(after));
    expect(fixtureMetadata(snapshots)[0]?.sha256).not.toBe(
      fixtureMetadata(snapshotProjectFixtures(p.config.session.fixtures))[0]?.sha256,
    );
  });

  it("rejects corruption of the bundled snapshot", () => {
    const p = project();
    const generated = p.bundle();
    writeFileSync(
      join(generated.bundleDir, "fixtures", `${generated.manifest.fixtures?.[0]?.sha256}.bin`),
      "corrupt",
    );
    expect(() => resolveBundleSessionFiles(generated.bundleDir)).toThrow(/integrity mismatch/);
  });

  it.each([
    "relative",
    "/fixtures/../escape",
    "/fixtures/./a",
    "/fixtures//a",
    "/fixtures/a/",
    "/fixtures/a\\b",
    "/fixtures/a\0b",
    "/attest/bundle/a",
    "/attest/runtime/a",
    "/attest/fixtures/mic.wav",
    "/attest",
    "/file",
  ])("rejects malformed or reserved destination %j", (location) => {
    expect(
      projectFixturesSchema.safeParse([{ source: new URL("file:///tmp/input"), location }]).success,
    ).toBe(false);
  });

  it("rejects duplicate and parent/child destinations, but permits distinct copies of a source", () => {
    const p = project();
    const first = p.config.session.fixtures[0];
    if (!first) throw new Error("missing declaration");
    expect(() => snapshotProjectFixtures([first, first])).toThrow(/duplicate/);
    expect(() =>
      snapshotProjectFixtures([
        first,
        { source: p.source, location: "/fixtures/media/input.bin/child" },
      ]),
    ).toThrow(/overlapping/);
    expect(
      snapshotProjectFixtures([first, { source: p.source, location: "/fixtures/copy.bin" }]),
    ).toHaveLength(2);
  });

  it("follows symlinks at snapshot time and rejects dangling links and directories", () => {
    const p = project();
    const link = join(p.root, "link");
    symlinkSync(p.source.pathname, link);
    const declaration = [{ source: pathToFileURL(link), location: "/fixtures/link.bin" }];
    const snapshot = snapshotProjectFixtures(declaration);
    expect(snapshot[0]?.bytes).toEqual(binary);
    rmSync(p.source);
    expect(() => snapshotProjectFixtures(declaration)).toThrow(/ENOENT/);
    expect(snapshot[0]?.bytes).toEqual(binary);
    mkdirSync(join(p.root, "directory"));
    expect(() =>
      snapshotProjectFixtures([
        { source: pathToFileURL(join(p.root, "directory")), location: "/fixtures/directory" },
      ]),
    ).toThrow(/regular file/);
  });

  it("rejects missing and unreadable sources without exposing a host path", () => {
    const p = project();
    chmodSync(p.source, 0);
    try {
      if (process.getuid?.() !== 0) {
        expect(() => snapshotProjectFixtures(p.config.session.fixtures)).toThrow(
          "fixture /fixtures/media/input.bin: EACCES",
        );
      }
    } finally {
      chmodSync(p.source, 0o600);
    }
    rmSync(p.source);
    expect(() => snapshotProjectFixtures(p.config.session.fixtures)).toThrow(
      "fixture /fixtures/media/input.bin: ENOENT",
    );
  });

  it("rejects non-file source URLs and a guest-write declaration", () => {
    const p = project();
    expect(
      projectFixturesSchema.safeParse([
        { source: new URL("https://example.test/input"), location: "/fixtures/input" },
      ]).success,
    ).toBe(false);
    expect(
      projectFixturesSchema.safeParse([
        { source: p.source, location: "/fixtures/input", writable: true },
      ]).success,
    ).toBe(false);
  });

  it("bounds allocations, aggregate bytes and declaration count", () => {
    const p = project();
    truncateSync(p.source, MAX_FIXTURE_BYTES + 1);
    expect(() => snapshotProjectFixtures(p.config.session.fixtures)).toThrow(/limit/);
    expect(() =>
      snapshotProjectFixtures(
        Array.from({ length: MAX_FIXTURE_COUNT + 1 }, (_, i) => ({
          source: p.source,
          location: `/fixtures/${i}`,
        })),
      ),
    ).toThrow();
    truncateSync(p.source, MAX_FIXTURE_BYTES);
    expect(() =>
      snapshotProjectFixtures(
        [0, 1, 2].map((i) => ({ source: p.source, location: `/fixtures/${i}` })),
      ),
    ).toThrow(/total limit/);
  });

  it("allows a fixture called manifest.json without confusing bundle discovery", () => {
    const p = project();
    p.config.session.fixtures = [{ source: p.source, location: "/fixtures/manifest.json" }];
    expect(sessionBundleDirOf(resolveBundleSessionFiles(p.bundle().bundleDir))).toBe(
      "/attest/bundle",
    );
    expect(() =>
      resolveBundleSessionFiles(p.bundle().bundleDir, { location: "/fixtures" }),
    ).toThrow(/overlaps/);
  });
});
