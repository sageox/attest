// Builders for finished-scenario readings: just the fields the device judge
// reads, parsed through the real report schema so a drifting shape fails here.

import type { DeviceProfileName } from "../../src/contracts/device-profile.js";
import type {
  ControlInventory,
  ControlUse,
  OfferedControl,
  Sent,
} from "../../src/contracts/inventory.js";
import { type RunScenarioResult, runScenarioResultSchema } from "../../src/contracts/report.js";

export const SAVE = {
  page: "/settings",
  container: "main",
  role: "button",
  name: "Save",
} as const;
export const REASON = {
  page: "/lists/:id",
  container: "form /lists/:id/delete",
  role: "textbox",
  name: "Reason",
} as const;
export const MENU = {
  page: "*",
  container: "banner",
  role: "button",
  name: "Menu",
} as const;
export const DELETE = {
  page: "/lists/:id",
  container: "main",
  role: "menuitem",
  name: "Delete",
} as const;

export interface StepSpec {
  text?: string;
  status?: "passed" | "failed" | "skipped";
  /** Omit for a non-web step (no inventory). */
  offered?: OfferedControl[];
  used?: ControlUse[];
  sent?: Sent[];
  /** What the reading says it could not hold or never read. */
  truncated?: NonNullable<ControlInventory["truncated"]>;
  /** The real device when it differs from the instance's (a pinned persona). */
  ranOn?: DeviceProfileName;
}

export function click(control: Omit<ControlUse, "via">): ControlUse {
  return { ...control, via: "click" };
}

export function instance(input: {
  id: string;
  device: DeviceProfileName | undefined;
  steps: StepSpec[];
  outcome?: "passed" | "failed";
}): RunScenarioResult {
  const at = "2026-12-17T10:00:00.000Z";
  return runScenarioResultSchema.parse({
    scenarioInstanceId: input.device === undefined ? input.id : `${input.id}-d-${input.device}`,
    feature: "features/lists.feature",
    report: {
      version: 2,
      scenario: "The owner deletes the list",
      rule: null,
      ...(input.device !== undefined ? { device: input.device } : {}),
      outcome: input.outcome ?? "passed",
      sessionStatus: "completed",
      startedAt: at,
      durationMs: 1,
      sessions: [],
      steps: input.steps.map((step, ordinal) => {
        const inventory: ControlInventory | undefined =
          step.offered === undefined
            ? undefined
            : {
                device: step.ranOn ?? input.device ?? "desktop",
                persona: "sam",
                offered: step.offered,
                used: step.used ?? [],
                sent: step.sent ?? [],
                ...(step.truncated !== undefined ? { truncated: step.truncated } : {}),
              };
        return {
          stepText: step.text ?? `step ${ordinal + 1}`,
          phase: "when",
          persona: "sam",
          source: { l2File: "business-actions/x.md", kind: "action" },
          status: step.status ?? "passed",
          startedAt: at,
          durationMs: 1,
          operations: [],
          ...(inventory !== undefined ? { inventory } : {}),
        };
      }),
      pulledEvidence: [],
      diagnostics: [],
      llm: {
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        inferenceTimeMs: 0,
        costUsd: 0,
        verbCallCount: 0,
        meteredCallCount: 0,
        llmCallCount: 0,
      },
    },
  });
}

/** One scenario on both devices, each reading given per device. */
export function pair(
  desktop: StepSpec[],
  phone: StepSpec[],
  id = "features-lists--delete",
): RunScenarioResult[] {
  return [
    instance({ id, device: "desktop", steps: desktop }),
    instance({ id, device: "phone", steps: phone }),
  ];
}
