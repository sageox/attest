import { describe, expect, it } from "vitest";
import {
  ACT_SNAPSHOT_EXPRESSION,
  type ActControl,
  type ActPlan,
  type FastActDeps,
  actPlanSchema,
  choiceMessages,
  fingerprintOf,
  planKey,
  runFastAct,
} from "../../src/executors/web-fast-act.js";

const control = (over: Partial<ActControl>): ActControl => ({
  role: "button",
  type: "",
  name: "Place order",
  context: "",
  region: 'section "Actions"',
  state: "",
  selector: "#primary-action",
  ...over,
});

/** Records every model request and every page touch. */
function harness(controls: ActControl[], choice?: unknown, pageChanged = false) {
  const asked: string[] = [];
  const claimed: ActControl[] = [];
  let released = 0;
  const touched: { kind: string; selector: string; value: string | undefined }[] = [];
  const deps: FastActDeps = {
    snapshot: async () => controls,
    choose: async (messages) => {
      asked.push(messages.map((m) => m.content).join("\n"));
      return choice;
    },
    claim: async (expected) => {
      claimed.push(expected);
      if (pageChanged || expected.selector === null) return null;
      return {
        selector: expected.selector,
        release: async () => {
          released += 1;
        },
      };
    },
    interact: async (kind, selector, value) => {
      touched.push({ kind, selector, value });
    },
  };
  return { deps, asked, touched, claimed, released: () => released };
}

const PATH = "/checkout";
const planFor = (instruction: string, c: ActControl, over: Partial<ActPlan> = {}): ActPlan => ({
  key: planKey(instruction, PATH),
  action: "click",
  selector: c.selector ?? "",
  fingerprint: fingerprintOf(c),
  valueSpan: null,
  ...over,
});
const plansOf = (...plans: ActPlan[]) => new Map(plans.map((p) => [p.key, p]));

describe("runFastAct", () => {
  it("asks the model once, clicks its choice and returns a replayable plan", async () => {
    const place = control({});
    const h = harness([control({ name: "Back to cart", selector: "#secondary" }), place], {
      action: "click",
      index: 1,
      value: "",
    });
    const out = await runFastAct(h.deps, {
      instruction: "Click Place order",
      pathname: PATH,
      plans: new Map(),
    });
    expect(h.asked).toHaveLength(1);
    expect(h.touched).toEqual([{ kind: "click", selector: "#primary-action", value: undefined }]);
    expect(out).toEqual({
      kind: "done",
      via: "model",
      selector: "#primary-action",
      plan: planFor("Click Place order", place),
    });
  });

  it("replays a recorded plan without the model while the control is unchanged", async () => {
    const place = control({});
    const h = harness([place]);
    const out = await runFastAct(h.deps, {
      instruction: "Click Place order",
      pathname: PATH,
      plans: plansOf(planFor("Click Place order", place)),
    });
    expect(h.asked).toHaveLength(0);
    expect(h.touched).toEqual([{ kind: "click", selector: "#primary-action", value: undefined }]);
    expect(out).toEqual({ kind: "done", via: "replay", selector: "#primary-action" });
  });

  it("does not replay onto a different control that took over the selector", async () => {
    const recorded = control({});
    // Same id, same position, now the opposite button.
    const h = harness([control({ name: "Cancel order" })], { action: "none", index: 0, value: "" });
    const out = await runFastAct(h.deps, {
      instruction: "Click Place order",
      pathname: PATH,
      plans: plansOf(planFor("Click Place order", recorded)),
    });
    expect(h.touched).toEqual([]);
    expect(h.asked).toHaveLength(1);
    expect(out.kind).toBe("refused");
  });

  it("follows a control that moved, without the model, and updates the plan", async () => {
    const recorded = control({});
    const moved = control({ selector: "#confirm" });
    const h = harness([control({ name: "Cancel order" }), moved]);
    const out = await runFastAct(h.deps, {
      instruction: "Click Place order",
      pathname: PATH,
      plans: plansOf(planFor("Click Place order", recorded)),
    });
    expect(h.asked).toHaveLength(0);
    expect(h.touched).toEqual([{ kind: "click", selector: "#confirm", value: undefined }]);
    expect(out).toEqual({
      kind: "done",
      via: "relocated",
      selector: "#confirm",
      plan: planFor("Click Place order", moved),
    });
  });

  it("asks the model when two controls carry the recorded identity", async () => {
    const recorded = control({ name: "Apply", selector: "#apply" });
    const h = harness(
      [
        control({ name: "Apply", selector: "#apply-gift" }),
        control({ name: "Apply", selector: "#apply-promo" }),
      ],
      { action: "click", index: 1, value: "" },
    );
    const out = await runFastAct(h.deps, {
      instruction: "Click Apply",
      pathname: PATH,
      plans: plansOf(planFor("Click Apply", recorded)),
    });
    expect(h.asked).toHaveLength(1);
    expect(h.touched).toEqual([{ kind: "click", selector: "#apply-promo", value: undefined }]);
    expect(out.kind).toBe("done");
  });

  it("types a variable's value but records only where its placeholder sits", async () => {
    const field = control({ role: "textbox", type: "password", name: "Password", selector: "#pw" });
    const instruction = "Type %password% into the Password field";
    const secret = "hunter2-correct-horse";
    const h = harness([field], { action: "fill", index: 0, value: "%password%" });
    const out = await runFastAct(h.deps, {
      instruction,
      pathname: "/login",
      variables: { password: secret },
      plans: new Map(),
    });
    expect(h.touched).toEqual([{ kind: "fill", selector: "#pw", value: secret }]);
    expect(h.asked.join("\n")).not.toContain(secret);
    if (out.kind !== "done" || out.plan === undefined) throw new Error("expected a plan");
    const plan = actPlanSchema.parse(JSON.parse(JSON.stringify(out.plan)));
    expect(plan.valueSpan).toEqual([5, 15]);
    expect(instruction.slice(5, 15)).toBe("%password%");
    // Nothing but digests, a selector, an action and two offsets.
    expect(Object.values(plan).flat().join(" ")).not.toMatch(/hunter2|Password|%password%/);

    // The replay types the secret again, still without the model.
    const again = harness([field]);
    await runFastAct(again.deps, {
      instruction,
      pathname: "/login",
      variables: { password: secret },
      plans: plansOf(plan),
    });
    expect(again.asked).toHaveLength(0);
    expect(again.touched).toEqual([{ kind: "fill", selector: "#pw", value: secret }]);
  });

  it("records no plan for a typed value the instruction does not contain", async () => {
    const field = control({ role: "textbox", type: "text", name: "Quantity", selector: "#qty" });
    const h = harness([field], { action: "fill", index: 0, value: "12" });
    const out = await runFastAct(h.deps, {
      instruction: "Enter a dozen in Quantity",
      pathname: PATH,
      plans: new Map(),
    });
    expect(out).toEqual({ kind: "done", via: "model", selector: "#qty" });
  });

  it.each([
    ["a control the model invented", { action: "click", index: 7, value: "" }, "refused"],
    ["typing into a button", { action: "fill", index: 0, value: "x" }, "refused"],
    ["a step beyond click and fill", { action: "other", index: 0, value: "" }, "handoff"],
    ["an unreadable choice", { action: "press", index: 0 }, "handoff"],
  ])("touches nothing for %s", async (_name, choice, kind) => {
    const h = harness([control({})], choice);
    const out = await runFastAct(h.deps, {
      instruction: "Click Place order",
      pathname: PATH,
      plans: new Map(),
    });
    expect(out.kind).toBe(kind);
    expect(h.touched).toEqual([]);
  });

  it("hands a control inside a frame or shadow root to Stagehand untouched", async () => {
    const h = harness([control({ name: "Pay now", selector: null })], {
      action: "click",
      index: 0,
      value: "",
    });
    const out = await runFastAct(h.deps, {
      instruction: "Click Pay now",
      pathname: PATH,
      plans: new Map(),
    });
    expect(out.kind).toBe("handoff");
    expect(h.touched).toEqual([]);
  });

  it("does not replay when a second control carries the recorded identity", async () => {
    // Two identical rows: after a reorder the positional selector still
    // resolves, and still matches, but may now be the other row's button.
    const first = control({ name: "Remove", selector: "li:nth-of-type(1) > button" });
    const second = control({ name: "Remove", selector: "li:nth-of-type(2) > button" });
    const h = harness([first, second], { action: "none", index: 0, value: "" });
    const out = await runFastAct(h.deps, {
      instruction: "Remove the first item",
      pathname: PATH,
      plans: plansOf(planFor("Remove the first item", first)),
    });
    expect(h.asked).toHaveLength(1);
    expect(h.touched).toEqual([]);
    expect(out.kind).toBe("refused");
  });

  it("records no plan for a control whose identity is not unique on the page", async () => {
    const first = control({ name: "Remove", selector: "li:nth-of-type(1) > button" });
    const second = control({ name: "Remove", selector: "li:nth-of-type(2) > button" });
    const h = harness([first, second], { action: "click", index: 0, value: "" });
    const out = await runFastAct(h.deps, {
      instruction: "Remove the first item",
      pathname: PATH,
      plans: new Map(),
    });
    expect(out).toEqual({ kind: "done", via: "model", selector: "li:nth-of-type(1) > button" });
  });

  it("tells apart two controls that differ only past what the model is shown", () => {
    const long = "Download the quarterly report for the region ".repeat(4);
    const a = control({ name: `${long}North`, context: `${"row ".repeat(30)}A` });
    const b = control({ name: `${long}South`, context: `${"row ".repeat(30)}A` });
    expect(fingerprintOf(a)).not.toBe(fingerprintOf(b));
    // The page must hand over the whole text, or the digests above never see
    // the difference; only the model's line is shortened.
    expect(ACT_SNAPSHOT_EXPRESSION).not.toMatch(/\.slice\(0, ?\d+\)/);
    const line = choiceMessages("Download North", [a])[1]?.content.split("\n")[2] ?? "";
    expect(line.length).toBeLessThan(260);
    expect(line).not.toContain("North");
  });

  it("touches nothing when the page changed between the snapshot and the click", async () => {
    const place = control({});
    const replay = harness([place], undefined, true);
    const replayed = await runFastAct(replay.deps, {
      instruction: "Click Place order",
      pathname: PATH,
      plans: plansOf(planFor("Click Place order", place)),
    });
    expect(replay.claimed).toEqual([place]);
    expect(replay.touched).toEqual([]);
    expect(replayed.kind).toBe("refused");

    const model = harness([place], { action: "click", index: 0, value: "" }, true);
    const chosen = await runFastAct(model.deps, {
      instruction: "Click Place order",
      pathname: PATH,
      plans: new Map(),
    });
    expect(model.touched).toEqual([]);
    expect(chosen.kind).toBe("refused");
  });

  it("clicks the claimed element, then releases the claim even when the click throws", async () => {
    const place = control({});
    const h = harness([place], { action: "click", index: 0, value: "" });
    h.deps.claim = async () => ({
      selector: '[data-attest-act="n1"]',
      release: async () => {
        h.touched.push({ kind: "release", selector: "", value: undefined });
      },
    });
    h.deps.interact = async (kind, selector) => {
      h.touched.push({ kind, selector, value: undefined });
      throw new Error("not hit");
    };
    await expect(
      runFastAct(h.deps, { instruction: "Click Place order", pathname: PATH, plans: new Map() }),
    ).rejects.toThrow("not hit");
    expect(h.touched).toEqual([
      { kind: "click", selector: '[data-attest-act="n1"]', value: undefined },
      { kind: "release", selector: "", value: undefined },
    ]);
  });
});
