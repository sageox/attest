import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  discardSharedStaging,
  discardStagedSessions,
  stageSession,
  stagingBaseFor,
} from "../../../src/backends/shuru/staging.js";
import { macAclListingGrantsWrite } from "../../../src/runtime/mac-acl.js";

/**
 * Whoever can rename entries in the staging base can swap in their own runtime
 * (code every later guest runs) or config (whose `secrets[].command` Shuru
 * runs on the host). A base another user could write to, or one that
 * redirects elsewhere, is refused, never used or swept.
 */

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  discardSharedStaging();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-staging-trust-"));
  dirs.push(dir);
  return dir;
}

function stageUnder(stagingRoot: string) {
  return stageSession({
    sessionId: "trust",
    files: [],
    stagingRoot,
    sessionDir: "/attest/session",
    descriptorFilename: "session.json",
  });
}

const untrusted = /staging base .* (is a symbolic link|is writable by other users|is owned by uid)/;

describe.skipIf(process.platform === "win32")(
  "the Shuru staging base must be the user's own",
  () => {
    it("refusesAStagingBaseOtherUsersCanWrite", () => {
      const stagingRoot = root();
      const base = stagingBaseFor(stagingRoot);
      mkdirSync(base);
      chmodSync(base, 0o777);
      expect(() => stageUnder(stagingRoot)).toThrow(untrusted);
      expect(readdirSync(base)).toEqual([]);
    });

    it("refusesAStagingBaseThatIsASymlink", () => {
      const stagingRoot = root();
      const elsewhere = root();
      symlinkSync(elsewhere, stagingBaseFor(stagingRoot));
      expect(() => stageUnder(stagingRoot)).toThrow(untrusted);
      expect(readdirSync(elsewhere)).toEqual([]);
    });

    it("refusesAStagingBaseOwnedBySomeoneElse", () => {
      const stagingRoot = root();
      mkdirSync(stagingBaseFor(stagingRoot), { mode: 0o700 });
      const uid = process.getuid?.() ?? 0;
      vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
      expect(() => stageUnder(stagingRoot)).toThrow(untrusted);
    });

    it("createsAMissingBasePrivateAndStagesIntoIt", () => {
      const stagingRoot = root();
      const staged = stageUnder(stagingRoot);
      expect(staged.root.startsWith(stagingBaseFor(stagingRoot))).toBe(true);
      expect(statSync(stagingBaseFor(stagingRoot)).mode & 0o777).toBe(0o700);
    });

    it("pruneRefusesToSweepThroughASymlinkedBase", () => {
      const stagingRoot = root();
      const elsewhere = root();
      mkdirSync(join(elsewhere, "users-own-data"));
      symlinkSync(elsewhere, stagingBaseFor(stagingRoot));
      expect(() => discardStagedSessions(stagingBaseFor(stagingRoot))).toThrow(untrusted);
      expect(readdirSync(elsewhere)).toEqual(["users-own-data"]);
    });

    it("pruneOfABaseThatWasNeverCreatedIsANoOp", () => {
      expect(discardStagedSessions(stagingBaseFor(root()))).toMatchObject({ removed: 0 });
    });

    it("pruneReportsABaseItCannotInspectInsteadOfCallingItEmpty", (ctx) => {
      const stagingRoot = root();
      mkdirSync(stagingBaseFor(stagingRoot), { mode: 0o700 });
      chmodSync(stagingRoot, 0o000);
      try {
        // A process that bypasses directory permissions (root, or any holder
        // of CAP_DAC_OVERRIDE) cannot produce the EACCES this case needs.
        let bypassesPermissions = true;
        try {
          lstatSync(stagingBaseFor(stagingRoot));
        } catch {
          bypassesPermissions = false;
        }
        if (bypassesPermissions) ctx.skip();
        expect(() => discardStagedSessions(stagingBaseFor(stagingRoot))).toThrow(/EACCES/);
      } finally {
        chmodSync(stagingRoot, 0o700);
      }
    });

    it("refusesToReuseARunRootOnceItsBaseIsWidenedMidRun", () => {
      const stagingRoot = root();
      stageUnder(stagingRoot).cleanup();
      chmodSync(stagingBaseFor(stagingRoot), 0o777);
      expect(() => stageUnder(stagingRoot)).toThrow(untrusted);
    });

    it("refusesADanglingSymlinkAtTheBaseAsAStagingOffense", () => {
      const stagingRoot = root();
      symlinkSync(join(stagingRoot, "nowhere"), stagingBaseFor(stagingRoot));
      expect(() => stageUnder(stagingRoot)).toThrow(untrusted);
    });

    it("defaultsToAPerUserBaseSoOneUserCannotBlockAnother", () => {
      // Per user: a shared `/tmp/attest-shuru` would let any local user create it
      // first and refuse every other user's runs.
      const uid = process.getuid?.();
      expect(stagingBaseFor()).toBe(join(tmpdir(), `attest-shuru-${uid}`));
    });

    it("refusesAStagingRootOthersCanRenameEntriesIn", () => {
      // Writable by others without the sticky bit: anyone may rename the
      // `attest-shuru` segment itself and put their own in its place.
      const stagingRoot = root();
      chmodSync(stagingRoot, 0o777);
      expect(() => stageUnder(stagingRoot)).toThrow(/staging root .* is writable by other users/);
    });

    it("acceptsAStickyWorldWritableStagingRootLikeTmp", () => {
      const stagingRoot = root();
      chmodSync(stagingRoot, 0o1777);
      stageUnder(stagingRoot).cleanup();
    });

    it.skipIf(process.platform !== "darwin")(
      "refusesAStagingRootWhoseMacAclLetsOthersWriteDespiteModeBits",
      () => {
        // An inherited ACL leaves the base reading 0700 while everyone can
        // write it, and `attest-shuru.json` inside it.
        const stagingRoot = root();
        execFileSync("/bin/chmod", [
          "+a",
          "everyone allow list,search,add_file,add_subdirectory,delete_child,delete,write,writeattr,file_inherit,directory_inherit",
          stagingRoot,
        ]);
        expect(() => stageUnder(stagingRoot)).toThrow(/grants another user write access/);
      },
    );

    it.skipIf(process.platform !== "darwin")(
      "keepsAnInheritableReadGrantOnTheBaseOffTheRunRootAndTheDescriptor",
      () => {
        // A read grant is not refused, so the run root must not inherit it:
        // the descriptor holds the session's request token and hello proof.
        const stagingRoot = root();
        const base = stagingBaseFor(stagingRoot);
        mkdirSync(base, { mode: 0o700 });
        execFileSync("/bin/chmod", [
          "+a",
          "everyone allow list,search,readattr,readextattr,read,file_inherit,directory_inherit",
          base,
        ]);
        const staged = stageUnder(stagingRoot);
        staged.writeDescriptor({ requestToken: "invented-token" });
        const descriptor = join(staged.sessionRoot, "session", "session.json");
        // The run root, and the cache executor packages are published into.
        const runRoot = dirname(dirname(staged.sessionRoot));
        for (const path of [runRoot, dirname(staged.runtimeDir), staged.sessionRoot, descriptor]) {
          expect(aclEntries(path), path).toEqual([]);
        }
        staged.cleanup();
      },
    );
  },
);

function aclEntries(path: string): string[] {
  return execFileSync("/bin/ls", ["-lde", path], { encoding: "utf8" })
    .split("\n")
    .filter((line) => /^\s*\d+: /.test(line));
}

describe("macAclListingGrantsWrite", () => {
  const listing = (...entries: string[]) =>
    ["drwx------+ 3 persona  staff  96 Dec  3 10:00 /tmp/base", ...entries].join("\n");

  it.each([
    [" 0: group:CORP\\Domain Users allow list,add_file,search,delete_child"],
    [" 0: user:Jane Doe allow write"],
    [" 0: group:everyone inherited allow list,add_file,search,add_subdirectory"],
    [" 0: group:everyone deny delete", " 1: group:Domain Users allow add_file"],
  ])("readsAWriteGrant: %s", (...entries) => {
    expect(macAclListingGrantsWrite(listing(...entries))).toBe(true);
  });

  it.each([
    [" 0: group:Domain Users allow read,search"],
    [" 0: group:Domain Users inherited allow list,search,readattr,file_inherit"],
    [" 0: group:everyone deny delete"],
    [" 0: user:Jane Doe deny write,add_file"],
    // A principal's name is not a right.
    [" 0: group:Read and write allow list,search"],
    [" 0: group:allow write deny delete"],
    [],
  ])("doesNotReadAWriteGrant: %s", (...entries) => {
    expect(macAclListingGrantsWrite(listing(...entries))).toBe(false);
  });
});
