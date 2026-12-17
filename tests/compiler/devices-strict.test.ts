import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { DevicePlan } from "../../src/compiler/devices.js";
import { CompileError, compileCorpus, emitCorpus } from "../../src/compiler/index.js";
import { FIXTURE_DRIVERS, fixtureConfig } from "../helpers/compiler-fixture.js";

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

const plan = (tag: string, runOn: DevicePlan["runOn"] = ["desktop", "phone"]): DevicePlan => ({
  runOn,
  limits: new Map([[tag, { runOn: ["desktop"], reason: "Operators work at a desk" }]]),
  pinned: {},
});

describe("attest compile --strict over browser.limits", () => {
  let tmp: string;
  let root: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "attest-devices-strict-"));
    root = join(tmp, "acceptance");
    cpSync(join(FIXTURES, "compiler-corpus"), root, { recursive: true });
    const feature = join(root, "features/onboarding/registration.feature");
    writeFileSync(
      feature,
      readFileSync(feature, "utf8").replace(
        "  Scenario: A new user",
        "  @desktop-only\n  Scenario: A new user",
      ),
    );
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("passesWhenEveryLimitTagIsCarriedAndInsideRunOn", () => {
    expect(() =>
      compileCorpus(fixtureConfig(root), { strict: true, devices: plan("@desktop-only") }),
    ).not.toThrow();
  });

  it("failsAnUnusedLimitTagAndWritesNothing", () => {
    expect(() =>
      emitCorpus(fixtureConfig(root), FIXTURE_DRIVERS, {
        strict: true,
        devices: plan("@desktop-onyl"),
      }),
    ).toThrow(/@desktop-onyl matches no scenario/);
    expect(existsSync(join(root, "compiled"))).toBe(false);
  });

  it("failsALimitOutsideRunOn", () => {
    expect(() =>
      compileCorpus(fixtureConfig(root), {
        strict: true,
        devices: plan("@desktop-only", ["phone"]),
      }),
    ).toThrow(CompileError);
  });

  it("warnsInsteadOfFailingWhenNotStrict", () => {
    const warnings: string[] = [];
    compileCorpus(fixtureConfig(root), {
      devices: plan("@desktop-onyl"),
      onWarn: (message) => warnings.push(message),
    });
    expect(warnings.join("\n")).toMatch(/@desktop-onyl matches no scenario/);
  });

  it("ignoresDevicesEntirelyWhenNoPlanIsGiven", () => {
    expect(() => compileCorpus(fixtureConfig(root), { strict: true })).not.toThrow();
  });
});
