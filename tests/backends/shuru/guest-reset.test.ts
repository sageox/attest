import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  type GuestProcess,
  captureGuestBaseline,
  guestResetRoots,
  parseProcStat,
} from "../../../src/backends/shuru/guest/guest-reset.js";

// Session reuse: the reset between two sessions of one VM must
// either prove the guest is back to its boot state or throw.

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-guest-reset-"));
  tmpDirs.push(dir);
  return dir;
}

const proc = (pid: number, startTime: string, extra: Partial<GuestProcess> = {}): GuestProcess => ({
  pid,
  startTime,
  kernelThread: false,
  zombie: false,
  ...extra,
});

function guest(boot: GuestProcess[]) {
  const root = freshDir();
  const artifactsDir = join(freshDir(), "artifacts");
  let processes = [...boot];
  const killed: number[] = [];
  let unkillable = new Set<number>();
  return {
    root,
    artifactsDir,
    killed,
    spawn: (...added: GuestProcess[]) => {
      processes = [...processes, ...added];
    },
    exit: (pid: number) => {
      processes = processes.filter((p) => p.pid !== pid);
    },
    makeUnkillable: (pid: number) => {
      unkillable = new Set([...unkillable, pid]);
    },
    capture: () =>
      captureGuestBaseline({
        roots: [root],
        artifactsDir,
        killWaitMs: 100,
        listProcesses: () => [...processes],
        kill: (pid) => {
          killed.push(pid);
          if (!unkillable.has(pid)) processes = processes.filter((p) => p.pid !== pid);
        },
      }),
  };
}

describe("parsing /proc/<pid>/stat", () => {
  it("readsStateFlagsAndStartTimePastACommandNameHoldingSpacesAndParentheses", () => {
    const stat =
      "4242 (evil) name (x)) S 1 4242 4242 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 98765 1000 10 18446744073709551615";
    expect(parseProcStat(4242, stat)).toEqual({
      pid: 4242,
      startTime: "98765",
      kernelThread: false,
      zombie: false,
    });
  });

  it("marksAKernelThreadAndAZombie", () => {
    const kthread = "2 (kthreadd) S 0 0 0 0 -1 2129984 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0 0";
    expect(parseProcStat(2, kthread)?.kernelThread).toBe(true);
    const zombie = "77 (sleep) Z 1 77 77 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 500 0 0 0";
    expect(parseProcStat(77, zombie)?.zombie).toBe(true);
  });
});

describe("the guest reset between two sessions of a reused VM", () => {
  it("killsEveryProcessTheBootDidNotStartAndLeavesBootProcessesAlone", async () => {
    const vm = guest([proc(1, "10"), proc(50, "20")]);
    const baseline = vm.capture();
    vm.spawn(proc(900, "3000"), proc(901, "3001"));
    await baseline.reset();
    expect(vm.killed.sort()).toEqual([900, 901]);
  });

  it("killsANewProcessUnderABootPidAndRefusesBecauseTheBootOneIsGone", async () => {
    const vm = guest([proc(1, "10")]);
    const baseline = vm.capture();
    // The same number with another start time is a different process.
    vm.spawn(proc(1, "9999"));
    await expect(baseline.reset()).rejects.toThrow(/boot process.*gone/);
    expect(vm.killed).toContain(1);
  });

  it("ignoresKernelThreadsAndZombiesItCannotKill", async () => {
    const vm = guest([proc(1, "10")]);
    const baseline = vm.capture();
    vm.spawn(proc(300, "400", { kernelThread: true }), proc(301, "401", { zombie: true }));
    await baseline.reset();
    expect(vm.killed).toEqual([]);
  });

  it("refusesWhenAServiceTheImageStartedIsGone", async () => {
    // A step that stops it to test an outage must not hand the outage on.
    const g = guest([proc(1, "10"), proc(20, "30"), proc(2, "5", { kernelThread: true })]);
    const baseline = g.capture();
    g.exit(2);
    await baseline.reset();
    g.exit(20);
    await expect(baseline.reset()).rejects.toThrow(/boot process.*gone.*20/);
  });

  it("refusesWhenAStrayProcessSurvivesTheKill", async () => {
    const vm = guest([proc(1, "10")]);
    const baseline = vm.capture();
    vm.spawn(proc(900, "3000"));
    vm.makeUnkillable(900);
    await expect(baseline.reset()).rejects.toThrow(/survived SIGKILL \(pids 900\)/);
  });

  it("removesAddedFilesAndDirectoriesAndTheWholeArtifactsDirectory", async () => {
    const vm = guest([proc(1, "10")]);
    writeFileSync(join(vm.root, "boot-file"), "boot");
    mkdirSync(join(vm.root, "boot-dir"));
    const baseline = vm.capture();

    writeFileSync(join(vm.root, "attest-leak-marker"), "1");
    mkdirSync(join(vm.root, "boot-dir", "profile", "deep"), { recursive: true });
    writeFileSync(join(vm.root, "boot-dir", "profile", "deep", "cookies"), "leak");
    mkdirSync(vm.artifactsDir, { recursive: true });
    writeFileSync(join(vm.artifactsDir, "trace.json"), "{}");

    await baseline.reset();
    expect(readdirSync(vm.root).sort()).toEqual(["boot-dir", "boot-file"]);
    expect(readdirSync(join(vm.root, "boot-dir"))).toEqual([]);
    expect(() => readdirSync(vm.artifactsDir)).toThrow(/ENOENT/);
  });

  it("refusesWhenASessionChangedAFileTheBootCreated", async () => {
    const vm = guest([proc(1, "10")]);
    writeFileSync(join(vm.root, "boot-file"), "boot");
    const baseline = vm.capture();
    writeFileSync(join(vm.root, "boot-file"), "tampered, and longer");
    await expect(baseline.reset()).rejects.toThrow(/boot-file was changed by a session/);
  });

  it("refusesWhenASessionRewroteABootFileAtTheSameSize", async () => {
    const vm = guest([proc(1, "10")]);
    const path = join(vm.root, "boot-file");
    writeFileSync(path, "boot");
    utimesSync(path, new Date(1_000_000), new Date(1_000_000));
    const baseline = vm.capture();
    writeFileSync(path, "evil");
    await expect(baseline.reset()).rejects.toThrow(/boot-file was changed by a session/);
  });

  it("refusesWhenASessionDeletedAFileTheBootCreated", async () => {
    const vm = guest([proc(1, "10")]);
    writeFileSync(join(vm.root, "boot-file"), "boot");
    const baseline = vm.capture();
    rmSync(join(vm.root, "boot-file"));
    await expect(baseline.reset()).rejects.toThrow(/boot-file was deleted by a session/);
  });
});

describe("which directories the reset returns to their boot content", () => {
  it("coversAnImageWhoseHomeIsTheFilesystemRoot: its new top-level entries, and root's own home", () => {
    // What the Attest base image really has: HOME=/ and /root in passwd.
    expect(guestResetRoots({ tmp: "/tmp", home: "/", accountHome: "/root" })).toEqual({
      roots: ["/tmp", "/root"],
      topLevelOf: ["/"],
    });
  });

  it("walksAnOrdinaryHomeWholeAndListsNoDirectoryTwice", () => {
    expect(guestResetRoots({ tmp: "/tmp", home: "/home/a", accountHome: "/home/a" })).toEqual({
      roots: ["/tmp", "/home/a"],
      topLevelOf: [],
    });
    expect(guestResetRoots({ tmp: "/tmp", home: undefined, accountHome: "/root" })).toEqual({
      roots: ["/tmp", "/root"],
      topLevelOf: [],
    });
  });

  it("removesALoginSavedInsideADotDirectoryTheImageAlreadyHadUnderAHomeOfRoot", async () => {
    const top = freshDir();
    mkdirSync(join(top, ".config", "boot"), { recursive: true });
    writeFileSync(join(top, ".config", "boot", "kept"), "1");
    const baseline = captureGuestBaseline({
      roots: [],
      topLevelOf: [top],
      artifactsDir: join(freshDir(), "artifacts"),
      listProcesses: () => [],
    });
    mkdirSync(join(top, ".config", "mycli"));
    writeFileSync(join(top, ".config", "mycli", "session.json"), "logged in");
    writeFileSync(join(top, ".config", "boot", "added"), "1");
    await baseline.reset();
    expect(readdirSync(join(top, ".config"))).toEqual(["boot"]);
    expect(readdirSync(join(top, ".config", "boot"))).toEqual(["kept"]);
  });

  it("coversTheHomeTempAndXdgDirectoriesTheSessionItselfIsGiven", () => {
    expect(
      guestResetRoots({
        tmp: "/tmp",
        home: "/",
        accountHome: "/root",
        sessionEnv: {
          HOME: "/work/home",
          TMPDIR: "/work/tmp",
          XDG_CONFIG_HOME: "/work/config",
          GREETING: "/not/a/home",
          XDG_CACHE_HOME: "relative",
        },
      }),
    ).toEqual({
      roots: ["/tmp", "/root", "/work/home", "/work/tmp", "/work/config"],
      topLevelOf: ["/"],
    });
  });

  it("removesWhatASessionAddedAtTheTopLevelWithoutWalkingTheBootDirectoriesBelowIt", async () => {
    const top = freshDir();
    mkdirSync(join(top, "usr"));
    writeFileSync(join(top, "usr", "boot"), "1");
    const baseline = captureGuestBaseline({
      roots: [],
      topLevelOf: [top],
      artifactsDir: join(freshDir(), "artifacts"),
      listProcesses: () => [],
    });
    writeFileSync(join(top, ".marker"), "1");
    mkdirSync(join(top, ".config", "app"), { recursive: true });
    writeFileSync(join(top, ".config", "app", "state"), "1");
    writeFileSync(join(top, "usr", "added"), "1");
    await baseline.reset();
    expect(readdirSync(top)).toEqual(["usr"]);
    // Outside what the reset promises, and documented so.
    expect(readdirSync(join(top, "usr")).sort()).toEqual(["added", "boot"]);
  });
});
