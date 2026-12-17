import { describe, expect, it } from "vitest";
import { evidenceRefSchema } from "../../src/contracts/diagnostic.js";
import {
  baselineFileSchema,
  controlCaptureSchema,
  controlIdentitySchema,
  controlInventorySchema,
  fieldFactsSchema,
  runDevicesSchema,
  sentSchema,
} from "../../src/contracts/inventory.js";
import { subActionRecordSchema } from "../../src/contracts/runtime-envelope.js";

const IDENTITY = {
  page: "/lists/:id",
  container: "form /lists/:id/delete",
  role: "textbox",
  name: "Reason",
} as const;

describe("control inventory shapes hold no field value", () => {
  it("rejectsAFieldValueSmuggledInAsAnExtraKey", () => {
    expect(
      controlCaptureSchema.safeParse({
        device: "phone",
        offered: [{ ...IDENTITY, field: { type: "text", required: true, value: "hunter2" } }],
        used: [],
        sent: [],
      }).success,
    ).toBe(false);
    expect(fieldFactsSchema.safeParse({ type: "text", required: true, value: "x" }).success).toBe(
      false,
    );
  });

  it("rejectsAFieldTypeThatIsNotAnInputTypeToken", () => {
    expect(fieldFactsSchema.safeParse({ type: "hunter2 secret!", required: false }).success).toBe(
      false,
    );
  });

  it("rejectsASentRecordCarryingValuesOrLowercaseMethods", () => {
    expect(
      sentSchema.safeParse({ kind: "form", method: "POST", path: "/x", keys: [], body: "a=b" })
        .success,
    ).toBe(false);
    expect(
      sentSchema.safeParse({ kind: "form", method: "post", path: "/x", keys: [] }).success,
    ).toBe(false);
  });

  it("refusesARoleOutsideTheClosedSet", () => {
    expect(controlIdentitySchema.safeParse({ ...IDENTITY, role: "heading" }).success).toBe(false);
  });

  it("capsANameAtTheLimitSoALongRenderedSecretCannotRideAlong", () => {
    expect(controlIdentitySchema.safeParse({ ...IDENTITY, name: "x".repeat(129) }).success).toBe(
      false,
    );
  });
});

describe("inventory transport", () => {
  it("ridesASubActionRecordAndRoundTrips", () => {
    const record = {
      seq: 1,
      executor: "web",
      kind: "act",
      label: "Click Delete",
      status: "completed",
      durationMs: 3,
      failureMessage: null,
      cacheStatus: null,
      llm: null,
      evidence: [],
      controls: {
        device: "desktop",
        offered: [{ ...IDENTITY, count: 2 }],
        used: [{ ...IDENTITY, via: "click", ambiguous: true }],
        sent: [{ kind: "request", method: "POST", path: "/lists/:id/delete", keys: ["reason"] }],
      },
    };
    expect(subActionRecordSchema.parse(record)).toEqual(record);
  });

  it("omitsControlsFromARecordThatNeverHadThem", () => {
    const parsed = subActionRecordSchema.parse({
      seq: 1,
      executor: "web",
      kind: "goto",
      label: "x",
      status: "completed",
      durationMs: 1,
      failureMessage: null,
      cacheStatus: null,
      llm: null,
      evidence: [],
    });
    expect("controls" in parsed).toBe(false);
  });

  it("carriesAViewOnAnEvidenceRefAndRefusesAnUnknownView", () => {
    const ref = { kind: "view-screenshot", path: "web/012-click.dark.png", view: "dark" };
    expect(evidenceRefSchema.parse(ref)).toEqual(ref);
    expect(evidenceRefSchema.safeParse({ ...ref, view: "sepia" }).success).toBe(false);
  });

  it("requiresAPersonaAndDeviceOnAStepInventory", () => {
    expect(
      controlInventorySchema.safeParse({ device: "phone", offered: [], used: [], sent: [] })
        .success,
    ).toBe(false);
  });
});

describe("run devices and baseline", () => {
  it("acceptsAComparisonAndAFailedGate", () => {
    const devices = {
      comparisons: [
        {
          group: "features-lists-delete-i0",
          feature: "features/lists.feature",
          scenario: "The owner deletes the list",
          devices: ["desktop", "phone"],
          verdict: "splits",
          splitAt: 2,
          steps: [
            {
              stepOrdinal: 2,
              stepText: "Sam deletes the list",
              controls: [{ control: IDENTITY, on: ["phone"], lacking: ["desktop"] }],
              sent: [],
            },
          ],
        },
      ],
      gate: {
        status: "failed",
        uncovered: [
          {
            ...IDENTITY,
            device: "phone",
            lackingOn: ["desktop"],
            baselined: false,
            firstShown: {
              scenarioInstanceId: "features-lists-delete-i0-d-phone",
              feature: "features/lists.feature",
              scenario: "The owner deletes the list",
              stepOrdinal: 2,
              stepText: "Sam deletes the list",
            },
          },
        ],
        stale: [],
        baseline: null,
      },
    };
    expect(runDevicesSchema.parse(devices)).toEqual(devices);
  });

  it("refusesABaselineWithAnUnknownKeyBecauseItIsHandReviewed", () => {
    expect(baselineFileSchema.safeParse({ version: 1, uncovered: [], note: "x" }).success).toBe(
      false,
    );
  });
});
