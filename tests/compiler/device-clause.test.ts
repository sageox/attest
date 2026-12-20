// D9: "Sam opens the link on Sam's phone". The phrase is stripped before alias
// matching and persona binding, and names the device its actor's step runs on.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { DevicePlan } from "../../src/compiler/devices.js";
import { journeyDevicePlanFromWebConfig, splitDeviceClause } from "../../src/compiler/devices.js";
import { CompileError, compileCorpus, projectScenario } from "../../src/compiler/index.js";
import { fixtureConfig } from "../helpers/compiler-fixture.js";
import { must } from "../helpers/must.js";

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

const FEATURE = (steps: string) => `Feature: Journeys

  Scenario: Sam shares the link
${steps}
`;

const OPEN_LINK = `---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} opens the link"
---

# Business Action: Open Link

\`\`\`yaml runspec=primary
version: 2
source:
  kind: action
  id: open-link
operations:
  - call:
      surface: web
      module: invite
      verb: open
\`\`\`
`;

describe("the device clause", () => {
  let tmp: string;
  let root: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "attest-device-clause-"));
    root = join(tmp, "acceptance");
    cpSync(join(FIXTURES, "compiler-corpus"), root, { recursive: true });
    const personas = join(root, "personas.md");
    writeFileSync(
      personas,
      readFileSync(personas, "utf8").replace(
        "personas:\n",
        "personas:\n  - key: sam\n    name: sam\n    defaults:\n      NAME: Sam Placeholder\n",
      ),
    );
    writeFileSync(join(root, "business-actions/open-link.md"), OPEN_LINK);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  function compile(steps: string) {
    // Only this feature, so another feature's compile is never the subject.
    for (const file of ["onboarding/registration", "workspace/team-invite", "navigation/sections"])
      rmSync(join(root, `features/${file}.feature`), { force: true });
    writeFileSync(join(root, "features/journeys.feature"), FEATURE(steps));
    const corpus = compileCorpus(fixtureConfig(root));
    const feature = must(corpus.features.find((f) => f.feature === "features/journeys.feature"));
    return { artifact: feature.artifact, scenario: feature.artifact.scenarios[0] };
  }

  it("bindsTheStepToItsOwnActorAndRecordsTheDeviceUnderRunOnInOneInstance", () => {
    const { artifact, scenario: compiled } = compile(
      [
        "    Given Sam registers for an account",
        "    When Sam opens the link on Sam's phone",
        "    Then Sam should be signed in",
      ].join("\n"),
    );
    const scenario = must(compiled);
    expect(scenario.steps.map((s) => [s.persona, s.device ?? null, s.stepText])).toEqual([
      ["sam", null, "Sam registers for an account"],
      ["sam", "phone", "Sam opens the link on Sam's phone"],
      ["sam", null, "Sam should be signed in"],
    ]);

    const devices: DevicePlan = { runOn: ["desktop", "phone"], limits: new Map(), pinned: {} };
    const plans = projectScenario(scenario, artifact, { devices });
    // one instance, no -d- suffix, no instance device
    expect(new Set(plans.map((p) => p.scenarioInstanceId)).size).toBe(1);
    expect(plans.some((p) => p.scenarioInstanceId.includes("-d-"))).toBe(false);
    expect(plans.some((p) => p.device !== undefined)).toBe(false);
    // home device runOn[0] before the phrase, then the persona keeps the phone
    expect(plans.map((p) => p.seatDevice)).toEqual(["desktop", "phone", "phone"]);
  });

  it("aStepNamedDeviceBeatsAPinAndAPersonaKeepsItsLastNamedDevice", () => {
    const { artifact, scenario: compiled } = compile(
      [
        "    Given Sam registers for an account",
        "    When Sam opens the link on Sam's phone",
        "    And Sam opens the link on his desktop",
        "    Then Sam should be signed in",
      ].join("\n"),
    );
    const scenario = must(compiled);
    const devices: DevicePlan = { runOn: [], limits: new Map(), pinned: { sam: "phone" } };
    expect(projectScenario(scenario, artifact, { devices }).map((p) => p.seatDevice)).toEqual([
      "phone",
      "phone",
      "desktop",
      "desktop",
    ]);
  });

  it("usesBrowserDeviceAsHomeWhenThereIsNoPinAndNoRunOn", () => {
    const { artifact, scenario: compiled } = compile(
      "    Given Sam registers for an account\n    When Sam opens the link on Sam's phone",
    );
    const scenario = must(compiled);
    const devices = journeyDevicePlanFromWebConfig({ browser: { device: "desktop" } });
    expect(devices).toBeDefined();
    expect(projectScenario(scenario, artifact, { devices }).map((p) => p.seatDevice)).toEqual([
      "desktop",
      "phone",
    ]);
    // and with no device config at all there is no home device
    expect(projectScenario(scenario, artifact, {}).map((p) => p.seatDevice)).toEqual([
      undefined,
      "phone",
    ]);
  });

  it("refusesAPhraseNamingAnotherPersonasDevice", () => {
    expect(() =>
      compile(
        [
          "    Given Sam registers for an account",
          "    When Riley opens the link on Sam's phone",
        ].join("\n"),
      ),
    ).toThrow(CompileError);
    expect(() =>
      compile(
        "    Given Sam registers for an account\n    When Riley opens the link on Sam's phone",
      ),
    ).toThrow(/a step can only use its own actor's device/);
  });

  it("leavesATrailingWordThatIsNotAProfileUntouched", () => {
    expect(splitDeviceClause("Sam comments on Sam's list")).toBeUndefined();
    expect(splitDeviceClause("Sam opens the link on Sam's tablet")).toBeUndefined();
    expect(splitDeviceClause("Sam opens the link on Sam's laptop")).toMatchObject({
      device: "laptop",
      persona: "sam",
    });
    expect(splitDeviceClause("Sam opens the link on Sam's desktop-large")).toMatchObject({
      device: "desktop-large",
      persona: "sam",
    });
    expect(splitDeviceClause("Sam opens the link ON SAM'S PHONE")).toEqual({
      text: "Sam opens the link",
      device: "phone",
      persona: "sam",
    });
    const { artifact } = compile("    When Sam opens the link on Sam's list");
    expect(artifact.scenarios).toEqual([]);
    expect(artifact.excluded[0]).toMatchObject({
      reason: "unmatched-step",
      stepText: "Sam opens the link on Sam's list",
    });
  });

  it("underStrictRefusesANamedDeviceOutsideTheScenariosLimit", () => {
    compile("    Given Sam registers for an account\n    When Sam opens the link on Sam's phone");
    writeFileSync(
      join(root, "features/journeys.feature"),
      FEATURE(
        "    Given Sam registers for an account\n    When Sam opens the link on Sam's phone",
      ).replace("  Scenario:", "  @desk-only\n  Scenario:"),
    );
    const devices: DevicePlan = {
      runOn: ["desktop", "phone"],
      limits: new Map([["@desk-only", { runOn: ["desktop"], reason: "Operators work at a desk" }]]),
      pinned: {},
    };
    expect(() => compileCorpus(fixtureConfig(root), { strict: true, devices })).toThrow(
      /names phone, outside the devices its limit tags allow/,
    );
  });

  it("writesNoDeviceKeyForAnyStepOfAFeatureWithoutThePhrase", () => {
    const corpus = compileCorpus(fixtureConfig(join(FIXTURES, "compiler-corpus")));
    const steps = corpus.features.flatMap((f) => f.artifact.scenarios.flatMap((s) => s.steps));
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.every((s) => !("device" in s))).toBe(true);
  });
});
