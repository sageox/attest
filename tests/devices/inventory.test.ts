import { describe, expect, it } from "vitest";
import {
  type ControlCapture,
  INVENTORY_LIMITS,
  controlInventorySchema,
} from "../../src/contracts/inventory.js";
import {
  controlKey,
  evidenceDirOf,
  mergeInventory,
  stepDeviceOf,
} from "../../src/devices/inventory.js";

const SAVE = { page: "/settings", container: "main", role: "button", name: "Save" } as const;

function capture(partial: Partial<ControlCapture> = {}): ControlCapture {
  return { device: "phone", used: [], sent: [], ...partial };
}

describe("controlKey", () => {
  it("separatesTheSameControlOnTwoPages", () => {
    expect(controlKey(SAVE)).not.toBe(controlKey({ ...SAVE, page: "/profile" }));
  });

  it("separatesTheSameControlInTwoContainers", () => {
    expect(controlKey(SAVE)).not.toBe(controlKey({ ...SAVE, container: 'dialog "Confirm"' }));
  });

  it("isCaseSensitiveOnTheName", () => {
    expect(controlKey(SAVE)).not.toBe(controlKey({ ...SAVE, name: "save" }));
  });

  it("cannotBeForgedByMovingATextAcrossAFieldBoundary", () => {
    expect(controlKey({ ...SAVE, page: "/a", container: "b" })).not.toBe(
      controlKey({ ...SAVE, page: "/a b", container: "" }),
    );
  });
});

describe("evidenceDirOf and stepDeviceOf", () => {
  it("prefersTheSeatOverThePersona", () => {
    expect(evidenceDirOf({ persona: "sam" })).toBe("sam");
    expect(evidenceDirOf({ persona: "sam", seat: "sam@phone" })).toBe("sam@phone");
  });

  it("readsTheStepsSeatDeviceBeforeItsInventory", () => {
    expect(stepDeviceOf({})).toBeUndefined();
    expect(stepDeviceOf({ inventory: { device: "phone" } })).toBe("phone");
    expect(stepDeviceOf({ device: "desktop", inventory: { device: "phone" } })).toBe("desktop");
  });
});

describe("mergeInventory", () => {
  it("returnsNothingWhenNoActionCarriedControls", () => {
    expect(mergeInventory("sam", [])).toBeUndefined();
  });

  it("unionsOfferedByIdentityKeepsTheMaxCountAndSortsDeterministically", () => {
    const merged = mergeInventory("sam", [
      capture({ offered: [{ ...SAVE, name: "Zed" }, SAVE] }),
      capture({
        offered: [
          { ...SAVE, count: 3 },
          { ...SAVE, count: 2 },
        ],
      }),
    ]);
    expect(merged?.offered.map((c) => c.name)).toEqual(["Save", "Zed"]);
    expect(merged?.offered[0]?.count).toBe(3);
    expect(controlInventorySchema.safeParse(merged).success).toBe(true);
  });

  it("isIndependentOfCaptureOrderForOffered", () => {
    const a = capture({ offered: [{ ...SAVE, name: "A" }] });
    const b = capture({ offered: [{ ...SAVE, name: "B" }] });
    expect(mergeInventory("sam", [a, b])?.offered).toEqual(mergeInventory("sam", [b, a])?.offered);
  });

  it("keepsUsedInOrderDedupedByControlAndVerbAndOrsAmbiguity", () => {
    const merged = mergeInventory("sam", [
      capture({
        used: [
          { ...SAVE, via: "click" },
          { ...SAVE, via: "key" },
        ],
      }),
      capture({ used: [{ ...SAVE, via: "click", ambiguous: true }] }),
    ]);
    expect(merged?.used).toEqual([
      { ...SAVE, via: "click", ambiguous: true },
      { ...SAVE, via: "key" },
    ]);
  });

  it("unionsSentKeysPerRequestWithoutDuplicates", () => {
    const merged = mergeInventory("sam", [
      capture({ sent: [{ kind: "request", method: "POST", path: "/x", keys: ["b", "a"] }] }),
      capture({ sent: [{ kind: "request", method: "POST", path: "/x", keys: ["c", "a"] }] }),
    ]);
    expect(merged?.sent).toEqual([
      { kind: "request", method: "POST", path: "/x", keys: ["a", "b", "c"] },
    ]);
  });

  it("stillReportsUsedAndSentFromAnActionThatNeverReadTheOfferedList", () => {
    const merged = mergeInventory("sam", [capture({ used: [{ ...SAVE, via: "click" }] })]);
    expect(merged?.offered).toEqual([]);
    expect(merged?.used).toHaveLength(1);
    // empty because unread, not because the page offered nothing
    expect(merged?.truncated).toEqual(["offered"]);
  });

  it("doesNotMarkOfferedIncompleteWhenAnyActionReadIt", () => {
    const merged = mergeInventory("sam", [capture(), capture({ offered: [] })]);
    expect(merged?.truncated).toBeUndefined();
  });

  it("namesWhateverTheStepCapsCutInTruncated", () => {
    const many = Array.from({ length: INVENTORY_LIMITS.capture.offered }, (_, i) => ({
      ...SAVE,
      name: `a${String(i).padStart(4, "0")}`,
    }));
    const more = many.map((c) => ({ ...c, page: "/other" }));
    const merged = mergeInventory("sam", [
      capture({ offered: many }),
      capture({ offered: more }),
      capture({ offered: more.map((c) => ({ ...c, page: "/third" })), truncated: ["used"] }),
    ]);
    expect(merged?.offered).toHaveLength(INVENTORY_LIMITS.step.offered);
    expect(merged?.truncated).toEqual(["offered", "used"]);
    expect(controlInventorySchema.safeParse(merged).success).toBe(true);
  });

  it("takesTheDeviceFromTheCapturesAndThePersonaFromTheCaller", () => {
    const merged = mergeInventory("riley", [capture({ device: "desktop" })]);
    expect(merged).toMatchObject({ device: "desktop", persona: "riley" });
  });
});
