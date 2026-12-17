import { z } from "zod";
import { deviceProfileNameSchema } from "./device-profile.js";
import { pathSegmentSchema, relativePathSchema } from "./json.js";

/**
 * Per-device control inventory and what is judged from it (ADR-009 D5-D9).
 * Zod only, so the reducer that imports these shapes stays bundled into the
 * dashboard SPA.
 *
 * Nothing here may hold a field VALUE. Every string leaf is an identity part
 * (a path, a role, an accessible name, a container label), a closed enum, or a
 * name a submit would send. The collector never reads `.value`, and the daemon
 * redacts the free-text leaves (`src/runtime/daemon.ts redactControls`).
 */

/** Diagnostic codes of the device gate. Hyphenated like every other code. */
export const DEVICE_NO_PATH_CODE = "attest.device.no-path";
export const DEVICE_UNCOVERED_CONTROL_CODE = "attest.device.uncovered-control";
export const DEVICE_BASELINE_STALE_CODE = "attest.device.baseline-stale";

/** Closed on purpose, like device profiles: a view is a bundle of emulation facts. */
export const VIEW_NAMES = ["wide", "dark"] as const;
export const viewNameSchema = z.enum(VIEW_NAMES);
export type ViewName = z.infer<typeof viewNameSchema>;

/**
 * Caps. A capture is one action; an inventory is one step (several actions
 * merged). Whatever a cap cuts is named in `truncated`, never dropped silently.
 */
export const INVENTORY_LIMITS = {
  capture: { offered: 256, used: 64, sent: 32 },
  step: { offered: 512, used: 128, sent: 64 },
  keys: 32,
  keyChars: 64,
  nameChars: 128,
  pathChars: 512,
  containerChars: 200,
} as const;

export const controlRoleSchema = z.enum([
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
]);

export type ControlRole = z.infer<typeof controlRoleSchema>;

/** Where chrome controls (S4) are identified from every page: `page` is this. */
export const CHROME_PAGE = "*";

/**
 * What a control IS, independent of what it holds. Includes the page and the
 * container so a `Save` on `/settings` never stands in for a `Save` on
 * `/profile` (D7).
 */
export const controlIdentitySchema = z.strictObject({
  /** URL path only: no query or fragment, id-like segments `:id` (S2), or {@link CHROME_PAGE} for chrome (S4). */
  page: z.string().min(1).max(INVENTORY_LIMITS.pathChars),
  /** `form /lists/:id/delete`, `dialog "Confirm"`, `navigation "Primary"`, `main`, or "" (S3). */
  container: z.string().max(INVENTORY_LIMITS.containerChars),
  role: controlRoleSchema,
  /** Accessible name, whitespace-collapsed, NFC; "" when none. */
  name: z.string().max(INVENTORY_LIMITS.nameChars),
});

export type ControlIdentity = z.infer<typeof controlIdentitySchema>;

export const fieldFactsSchema = z.strictObject({
  /** input type, or "textarea" | "select" | "contenteditable". */
  type: z.string().regex(/^[a-z-]{1,24}$/),
  required: z.boolean(),
  inputMode: z
    .enum(["none", "text", "decimal", "numeric", "tel", "search", "email", "url"])
    .optional(),
  /** The `name` attribute: what a submit sends. id-like names are `:id`. */
  key: z.string().min(1).max(INVENTORY_LIMITS.keyChars).optional(),
});

export type FieldFacts = z.infer<typeof fieldFactsSchema>;

export const offeredControlSchema = controlIdentitySchema.extend({
  field: fieldFactsSchema.optional(),
  /** At least 2 controls share this identity on the page: ambiguous. */
  count: z.number().int().min(2).optional(),
});

export type OfferedControl = z.infer<typeof offeredControlSchema>;

export const controlUseSchema = controlIdentitySchema.extend({
  via: z.enum(["click", "input", "change", "submit", "key"]),
  /** Computed in-page when the control acted. */
  ambiguous: z.literal(true).optional(),
});

export type ControlUse = z.infer<typeof controlUseSchema>;

export const sentSchema = z.strictObject({
  kind: z.enum(["form", "request"]),
  method: z.string().regex(/^[A-Z]{1,16}$/),
  /** Same templating as `page`. */
  path: z.string().min(1).max(INVENTORY_LIMITS.pathChars),
  /** Sorted, unique; names only, never values. */
  keys: z.array(z.string().min(1).max(INVENTORY_LIMITS.keyChars)).max(INVENTORY_LIMITS.keys),
});

export type Sent = z.infer<typeof sentSchema>;

export const truncatedPartSchema = z.enum(["offered", "used", "sent"]);

/** Per sub-action: `SubActionRecord.controls`, redacted by the daemon. */
export const controlCaptureSchema = z.strictObject({
  device: deviceProfileNameSchema,
  /** Absent means not read (failure, waitForURL, abort). */
  offered: z.array(offeredControlSchema).max(INVENTORY_LIMITS.capture.offered).optional(),
  used: z.array(controlUseSchema).max(INVENTORY_LIMITS.capture.used),
  sent: z.array(sentSchema).max(INVENTORY_LIMITS.capture.sent),
  truncated: z.array(truncatedPartSchema).min(1).optional(),
});

export type ControlCapture = z.infer<typeof controlCaptureSchema>;

/** Per Gherkin step: the `step-inventory` event and `GherkinStep.inventory`. */
export const controlInventorySchema = z.strictObject({
  /** The browser's real device (from the captures), so a pinned persona is itself. */
  device: deviceProfileNameSchema,
  persona: pathSegmentSchema,
  offered: z.array(offeredControlSchema).max(INVENTORY_LIMITS.step.offered),
  used: z.array(controlUseSchema).max(INVENTORY_LIMITS.step.used),
  sent: z.array(sentSchema).max(INVENTORY_LIMITS.step.sent),
  truncated: z.array(truncatedPartSchema).min(1).optional(),
});

export type ControlInventory = z.infer<typeof controlInventorySchema>;

/**
 * D9: the session that acts a step. A persona on one device is its own seat;
 * on two devices in one instance the seats are `persona@device`. `@` cannot
 * appear in a persona key, and it is a valid path segment, so a seat names its
 * evidence folder directly.
 */
export const seatSchema = pathSegmentSchema;

// ---------------------------------------------------------------------------
// D6: step comparison

const deviceListSchema = z.array(deviceProfileNameSchema);

const controlDifferenceSchema = z.strictObject({
  control: controlIdentitySchema,
  on: deviceListSchema,
  lacking: deviceListSchema,
});

export const deviceComparisonStepSchema = z.strictObject({
  stepOrdinal: z.number().int().nonnegative(),
  stepText: z.string(),
  controls: z.array(controlDifferenceSchema).max(32),
  /** Chrome (S4) differences: reported, never the cause of a split. */
  chrome: z.array(controlDifferenceSchema).max(32).optional(),
  fields: z
    .array(
      z.strictObject({
        control: controlIdentitySchema,
        byDevice: z.record(z.string(), fieldFactsSchema),
      }),
    )
    .max(16)
    .optional(),
  sent: z
    .array(
      z.strictObject({
        sent: sentSchema.omit({ keys: true }),
        on: deviceListSchema,
        lacking: deviceListSchema,
        /** Same request on every device but with different key names. */
        keysByDevice: z.record(z.string(), z.array(z.string())).optional(),
      }),
    )
    .max(16),
});

export const deviceComparisonSchema = z.strictObject({
  group: pathSegmentSchema,
  feature: z.string(),
  scenario: z.string(),
  devices: z.array(deviceProfileNameSchema).min(2),
  verdict: z.enum(["uniform", "splits", "incomparable"]),
  /** 0-based; present iff `splits`. */
  splitAt: z.number().int().nonnegative().optional(),
  /** Some step was not compared (a failure upstream). */
  partial: z.literal(true).optional(),
  steps: z.array(deviceComparisonStepSchema).max(20),
});

export type DeviceComparison = z.infer<typeof deviceComparisonSchema>;

// ---------------------------------------------------------------------------
// D7: uncovered-control gate and its baseline

/** One baselined gap: an identity plus the device that lacks coverage. */
export const baselineEntrySchema = controlIdentitySchema.extend({
  device: deviceProfileNameSchema,
});

export type BaselineEntry = z.infer<typeof baselineEntrySchema>;

/** `<acceptanceRoot>/uncovered-controls.baseline.json`; sorted and unique by the writer. */
export const baselineFileSchema = z.strictObject({
  version: z.literal(1),
  uncovered: z.array(baselineEntrySchema),
});

export type BaselineFile = z.infer<typeof baselineFileSchema>;

export const GATE_NOT_JUDGED_REASONS = [
  "filtered",
  "dry-run",
  "simulated",
  "scenarios-not-passed",
] as const;

export const deviceGateSchema = z.strictObject({
  status: z.enum(["passed", "failed", "not-judged"]),
  reason: z.enum(GATE_NOT_JUDGED_REASONS).optional(),
  uncovered: z
    .array(
      baselineEntrySchema.extend({
        lackingOn: deviceListSchema,
        ambiguous: z.literal(true).optional(),
        baselined: z.boolean(),
        firstShown: z.strictObject({
          scenarioInstanceId: pathSegmentSchema,
          feature: z.string(),
          scenario: z.string(),
          stepOrdinal: z.number().int().nonnegative(),
          stepText: z.string(),
        }),
      }),
    )
    .max(500),
  stale: z.array(baselineEntrySchema).max(500),
  baseline: relativePathSchema.nullable(),
});

export type DeviceGate = z.infer<typeof deviceGateSchema>;

/**
 * What a run says about its devices: carried on `run-finished.devices` and
 * copied to `RunReport.devices`. Absent when the run was not judged for
 * devices at all (no `browser.runOn`).
 */
export const runDevicesSchema = z.strictObject({
  comparisons: z.array(deviceComparisonSchema),
  gate: deviceGateSchema.optional(),
});

export type RunDevices = z.infer<typeof runDevicesSchema>;
