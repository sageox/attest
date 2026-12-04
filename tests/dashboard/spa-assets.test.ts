import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  REQUIRED_SPA_FILES,
  SPA_ASSET_ROUTES,
  SPA_SHELL_FILENAME,
  resolveSpaAssets,
  spaAssetsComplete,
} from "../../src/dashboard/index.js";

let root: string;

function assetsDir(at: string, files: readonly string[]): string {
  mkdirSync(at, { recursive: true });
  for (const file of files) writeFileSync(join(at, file), `/* ${file} */\n`);
  return at;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "attest-spa-resolve-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the built SPA is found in both layouts this repo produces", () => {
  it("thePackagedLayoutIsFoundBesideTheCompiledServer", () => {
    const packaged = join(root, "packaged", "dashboard");
    assetsDir(join(packaged, "spa"), REQUIRED_SPA_FILES);
    const found = resolveSpaAssets(packaged);
    expect(found.dir).toBe(join(packaged, "spa"));
  });

  it("theDevBuildIsFoundUnderTheSourceTreeSoADashboardDevLoopStillWorks", () => {
    // The source shell and stylesheet sit in `src/dashboard/spa` as they do in the
    // repo: a resolution that only asked for an index.html would pick that
    // directory and serve a shell whose bundle 404s.
    const source = join(root, "source", "dashboard");
    assetsDir(join(source, "spa"), [SPA_SHELL_FILENAME, "style.css"]);
    assetsDir(join(source, "spa", "dist"), REQUIRED_SPA_FILES);
    const found = resolveSpaAssets(source);
    expect(found.dir).toBe(join(source, "spa", "dist"));
  });

  it("aCheckoutHoldingBothPrefersTheOneAConsumerWouldGet", () => {
    const both = join(root, "both", "dashboard");
    assetsDir(join(both, "spa"), REQUIRED_SPA_FILES);
    assetsDir(join(both, "spa", "dist"), REQUIRED_SPA_FILES);
    expect(resolveSpaAssets(both).dir).toBe(join(both, "spa"));
  });

  it("aTreeWithNoBuildReportsEveryDirectoryItLookedInRatherThanABareMiss", () => {
    const bare = join(root, "bare", "dashboard");
    mkdirSync(bare, { recursive: true });
    const found = resolveSpaAssets(bare);
    expect(found.dir).toBeUndefined();
    expect(found.searched).toEqual([join(bare, "spa"), join(bare, "spa", "dist")]);
  });

  it("aBuildMissingAnyFileTheShellNeedsDoesNotCountAsABuild", () => {
    // Spelled out rather than read off `REQUIRED_SPA_FILES`: a check derived from
    // the list agrees with a list that dropped `bundle.js`.
    const shipped = ["index.html", "bundle.js", "style.css", "scenario.css"];
    expect([...REQUIRED_SPA_FILES].sort()).toEqual([...shipped].sort());
    for (const missing of shipped) {
      const partial = assetsDir(
        join(root, `partial-${missing}`),
        shipped.filter((file) => file !== missing),
      );
      expect(spaAssetsComplete(partial), `${missing} was treated as optional`).toBe(false);
    }
    expect(spaAssetsComplete(assetsDir(join(root, "complete"), shipped))).toBe(true);
  });
});

describe("the allowlist covers the shell and nothing more", () => {
  it("everyAssetTheShippedShellReferencesHasARouteOnThisServer", () => {
    const shell = readFileSync(
      fileURLToPath(new URL("../../src/dashboard/spa/index.html", import.meta.url)),
      "utf8",
    );
    // Every href/src, not only those spelled `./name`, so a future
    // `href="style.css"` is not skipped.
    const refs = [...shell.matchAll(/(?:href|src)="([^"]+)"/g)].map((match) => match[1] as string);
    const referenced = refs
      // A scheme, a protocol-relative url or an in-page fragment is never served
      // from the assets directory.
      .filter((ref) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref))
      .map((ref) => ref.replace(/^\.\//, ""));
    expect(referenced.length, "the shell references no assets at all").toBeGreaterThan(0);
    for (const file of referenced) {
      expect(file, `${file} is not a same-directory reference`).not.toMatch(/[/\\]/);
      expect(SPA_ASSET_ROUTES.get(`/${file}`)?.file, `${file} has no route`).toBe(file);
    }
  });

  it("noRouteCanNameAFileOutsideTheAssetsDirectory", () => {
    // The request path selects a filename that is joined onto the assets
    // directory, so a route file with a separator or `..` would be a traversal.
    for (const [path, asset] of SPA_ASSET_ROUTES) {
      expect(path.startsWith("/"), path).toBe(true);
      expect(asset.file, path).not.toContain("/");
      expect(asset.file, path).not.toContain("\\");
      expect(asset.file, path).not.toContain("..");
      expect(`/${asset.file}`, path).toBe(path);
    }
  });

  it("everyRouteAnnouncesATypeItsReaderWillAccept", () => {
    for (const [path, asset] of SPA_ASSET_ROUTES) {
      if (asset.file.endsWith(".css")) expect(asset.contentType, path).toMatch(/^text\/css\b/);
      else if (asset.file.endsWith(".js")) expect(asset.contentType, path).toMatch(/javascript/);
      else expect(asset.contentType, path).toMatch(/^application\/json\b/);
      expect(asset.contentType, path).toContain("charset=utf-8");
    }
  });
});
