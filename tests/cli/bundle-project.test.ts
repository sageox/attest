import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { bundleProject } from "../../src/cli/bundle-project.js";
import { relativePathSchema } from "../../src/contracts/index.js";
import { AttestError, type FinalizedRegistry } from "../../src/index.js";

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function registryWithAcceptanceRoot(acceptanceRoot: URL): FinalizedRegistry {
  return {
    config: { project: { acceptanceRoot } },
    drivers: [],
    executors: [],
  } as unknown as FinalizedRegistry;
}

function bundleWith(appDir: string, acceptanceRoot: string) {
  return bundleProject({
    registry: registryWithAcceptanceRoot(pathToFileURL(`${acceptanceRoot}/`)),
    appDir: pathToFileURL(`${appDir}/`),
    bundleDir: freshDir("attest-bundle-project-out-"),
    envAllowlist: [],
    networkAllowlist: [],
  });
}

describe("the manifest's project-relative acceptanceRoot", () => {
  it("recordsARootInsideTheAppDirectoryRelativeToIt", () => {
    const appDir = freshDir("attest-bundle-project-app-");
    const generated = bundleWith(appDir, join(appDir, "acceptance"));
    expect(generated.manifest.acceptanceRoot).toBe("acceptance");
  });

  it("refusesARootOutsideTheAppDirectoryInsteadOfInventingAPath", () => {
    const appDir = freshDir("attest-bundle-project-app-");
    const outside = join(freshDir("attest-bundle-project-elsewhere-"), "acceptance");
    let thrown: unknown;
    try {
      bundleWith(appDir, outside);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AttestError);
    expect((thrown as AttestError).message).toContain(outside);
    expect((thrown as AttestError).message).toContain(appDir);
  });

  it("spellsARootThatIsTheAppDirectoryAsDotNotAsAGuessedDefault", () => {
    const appDir = freshDir("attest-bundle-project-app-");
    const generated = bundleWith(appDir, appDir);
    expect(generated.manifest.acceptanceRoot).toBe(".");
    expect(relativePathSchema.safeParse(generated.manifest.acceptanceRoot).success).toBe(true);
  });

  it("acceptsAContainedDirectoryWhoseNameBeginsWithTwoDots", () => {
    const appDir = freshDir("attest-bundle-project-app-");
    const generated = bundleWith(appDir, join(appDir, "..staging"));
    expect(generated.manifest.acceptanceRoot).toBe("..staging");
  });
});
