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
  selector: "body:nth-of-type(1) > primary-action:nth-of-type(1)",
  ...over,
});

/** Records every model request and every page touch. */
function harness(controls: ActControl[], choice?: unknown, pageChanged = false, unseen = false) {
  const asked: string[] = [];
  const claimed: ActControl[] = [];
  let released = 0;
  const touched: { kind: string; selector: string; value: string | undefined }[] = [];
  const deps: FastActDeps = {
    snapshot: async () => ({ controls, unseen }),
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
    const h = harness(
      [
        control({
          name: "Back to cart",
          selector: "body:nth-of-type(1) > secondary:nth-of-type(1)",
        }),
        place,
      ],
      {
        action: "click",
        index: 1,
        value: "",
      },
    );
    const out = await runFastAct(h.deps, {
      instruction: "Click Place order",
      pathname: PATH,
      plans: new Map(),
    });
    expect(h.asked).toHaveLength(1);
    expect(h.touched).toEqual([
      {
        kind: "click",
        selector: "body:nth-of-type(1) > primary-action:nth-of-type(1)",
        value: undefined,
      },
    ]);
    expect(out).toEqual({
      kind: "done",
      via: "model",
      action: "click",
      selector: "body:nth-of-type(1) > primary-action:nth-of-type(1)",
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
    expect(h.touched).toEqual([
      {
        kind: "click",
        selector: "body:nth-of-type(1) > primary-action:nth-of-type(1)",
        value: undefined,
      },
    ]);
    expect(out).toEqual({
      kind: "done",
      via: "replay",
      action: "click",
      selector: "body:nth-of-type(1) > primary-action:nth-of-type(1)",
    });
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
    const moved = control({ selector: "body:nth-of-type(1) > confirm:nth-of-type(1)" });
    const h = harness([control({ name: "Cancel order" }), moved]);
    const out = await runFastAct(h.deps, {
      instruction: "Click Place order",
      pathname: PATH,
      plans: plansOf(planFor("Click Place order", recorded)),
    });
    expect(h.asked).toHaveLength(0);
    expect(h.touched).toEqual([
      { kind: "click", selector: "body:nth-of-type(1) > confirm:nth-of-type(1)", value: undefined },
    ]);
    expect(out).toEqual({
      kind: "done",
      via: "relocated",
      action: "click",
      selector: "body:nth-of-type(1) > confirm:nth-of-type(1)",
      plan: planFor("Click Place order", moved),
    });
  });

  it("asks the model when two controls carry the recorded identity", async () => {
    const recorded = control({
      name: "Apply",
      selector: "body:nth-of-type(1) > apply:nth-of-type(1)",
    });
    const h = harness(
      [
        control({ name: "Apply", selector: "body:nth-of-type(1) > apply-gift:nth-of-type(1)" }),
        control({ name: "Apply", selector: "body:nth-of-type(1) > apply-promo:nth-of-type(1)" }),
      ],
      { action: "click", index: 1, value: "" },
    );
    // Twins read the same to the model too, so its pick would be a guess.
    const twins = await runFastAct(h.deps, {
      instruction: "Click Apply",
      pathname: PATH,
      plans: plansOf(planFor("Click Apply", recorded)),
    });
    expect(h.asked).toHaveLength(1);
    expect(h.touched).toEqual([]);
    expect(twins.kind).toBe("handoff");
  });

  it("asks the model when the recorded control has moved and a different one sits at its selector", async () => {
    const recorded = control({
      name: "Apply",
      selector: "body:nth-of-type(1) > apply:nth-of-type(1)",
    });
    const h = harness(
      [
        control({
          name: "Apply",
          context: "Gift card",
          selector: "body:nth-of-type(1) > apply-gift:nth-of-type(1)",
        }),
        control({
          name: "Apply",
          context: "Promo code",
          selector: "body:nth-of-type(1) > apply-promo:nth-of-type(1)",
        }),
      ],
      { action: "click", index: 1, value: "" },
    );
    const out = await runFastAct(h.deps, {
      instruction: "Click Apply",
      pathname: PATH,
      plans: plansOf(planFor("Click Apply", recorded)),
    });
    expect(h.asked).toHaveLength(1);
    expect(h.touched).toEqual([
      {
        kind: "click",
        selector: "body:nth-of-type(1) > apply-promo:nth-of-type(1)",
        value: undefined,
      },
    ]);
    expect(out.kind).toBe("done");
  });

  it("types a variable's value but records only where its placeholder sits", async () => {
    const field = control({
      role: "textbox",
      type: "password",
      name: "Password",
      selector: "body:nth-of-type(1) > pw:nth-of-type(1)",
    });
    const instruction = "Type %password% into the Password field";
    const secret = "hunter2-correct-horse";
    const h = harness([field], { action: "fill", index: 0, value: "%password%" });
    const out = await runFastAct(h.deps, {
      instruction,
      pathname: "/login",
      variables: { password: secret },
      plans: new Map(),
    });
    expect(h.touched).toEqual([
      { kind: "fill", selector: "body:nth-of-type(1) > pw:nth-of-type(1)", value: secret },
    ]);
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
    expect(again.touched).toEqual([
      { kind: "fill", selector: "body:nth-of-type(1) > pw:nth-of-type(1)", value: secret },
    ]);
  });

  it("records no plan for a typed value the instruction does not contain", async () => {
    const field = control({
      role: "textbox",
      type: "text",
      name: "Quantity",
      selector: "body:nth-of-type(1) > qty:nth-of-type(1)",
    });
    const h = harness([field], { action: "fill", index: 0, value: "12" });
    const out = await runFastAct(h.deps, {
      instruction: "Enter a dozen in Quantity",
      pathname: PATH,
      plans: new Map(),
    });
    expect(out).toEqual({
      kind: "done",
      via: "model",
      action: "fill",
      selector: "body:nth-of-type(1) > qty:nth-of-type(1)",
    });
  });

  it.each([
    // Neither proves the page lacks the control, so neither may fail the step.
    ["a control the model invented", { action: "click", index: 7, value: "" }, "handoff"],
    [
      "typing into a control not listed as a textbox",
      { action: "fill", index: 0, value: "x" },
      "handoff",
    ],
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
    // Nothing but the index tells them apart, so Stagehand takes the step.
    expect(out.kind).toBe("handoff");
    expect(h.touched).toEqual([]);
  });

  it("hands over when long names cut at the same place read the same to the model", async () => {
    const long = "Download the quarterly report for the region ".repeat(4);
    const h = harness([control({ name: `${long}North` }), control({ name: `${long}South` })], {
      action: "click",
      index: 1,
      value: "",
    });
    const out = await runFastAct(h.deps, {
      instruction: "Download the South report",
      pathname: PATH,
      plans: new Map(),
    });
    expect(out.kind).toBe("handoff");
    expect(h.touched).toEqual([]);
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

describe("controls that hold a state", () => {
  const box = control({
    role: "checkbox",
    type: "checkbox",
    name: "Accept terms",
    selector: "body:nth-of-type(1) > terms:nth-of-type(1)",
  });
  const INSTRUCTION = "Check accept terms";

  it("never records a plan for a control that shows a state", async () => {
    const h = harness([control({}), { ...box, state: "unchecked" }], {
      action: "click",
      index: 1,
      value: "",
    });
    const out = await runFastAct(h.deps, {
      instruction: INSTRUCTION,
      pathname: PATH,
      plans: new Map(),
    });
    expect(out).toEqual({
      kind: "done",
      via: "model",
      action: "click",
      selector: "body:nth-of-type(1) > terms:nth-of-type(1)",
    });
    expect(h.touched).toHaveLength(1);
  });

  it.each(["checked", "unchecked", "pressed", "expanded"])(
    "asks the model instead of replaying onto a control that is now %s",
    async (state) => {
      const plan = planFor(INSTRUCTION, box);
      const h = harness([control({}), { ...box, state }], {
        action: "already",
        index: 1,
        value: "",
      });
      const out = await runFastAct(h.deps, {
        instruction: INSTRUCTION,
        pathname: PATH,
        plans: new Map([[plan.key, plan]]),
      });
      expect(h.asked).toHaveLength(1);
      expect(h.asked[0]).toContain(`(${state})`);
      // Already in the asked state: the step is done and nothing is clicked.
      expect(out).toEqual({
        kind: "done",
        via: "already",
        selector: "body:nth-of-type(1) > terms:nth-of-type(1)",
      });
      expect(h.touched).toEqual([]);
    },
  );

  it.each(["disabled", "state unknown", "disabled, state unknown"])(
    "does not pass a step on a control that only says: %s",
    async (state) => {
      // "Disabled" is not something a step asks for: "click Submit" on a
      // disabled Submit has not been done.
      const h = harness([control({ state })], { action: "already", index: 0, value: "" });
      const out = await runFastAct(h.deps, {
        instruction: "Place the order",
        pathname: PATH,
        plans: new Map(),
      });
      expect(out.kind).toBe("handoff");
      expect(h.touched).toEqual([]);
    },
  );

  it("hands over when the model says already about a control that shows no state", async () => {
    const h = harness([control({})], { action: "already", index: 0, value: "" });
    const out = await runFastAct(h.deps, {
      instruction: "Place the order",
      pathname: PATH,
      plans: new Map(),
    });
    expect(out.kind).toBe("handoff");
    expect(h.touched).toEqual([]);
  });

  it.each(["number", "date", "range", "color", "file", ""])(
    "hands over typing into an input of type %s, which the fill helper refuses",
    async (type) => {
      const field = control({ role: "textbox", type, name: "Quantity" });
      const h = harness([field], { action: "fill", index: 0, value: "3" });
      const out = await runFastAct(h.deps, {
        instruction: "Enter 3 in Quantity",
        pathname: PATH,
        plans: new Map(),
      });
      expect(out.kind).toBe("handoff");
      expect(h.touched).toEqual([]);
    },
  );

  it("does not pass a step as already done when the control changed while the model answered", async () => {
    const box = control({ role: "checkbox", type: "checkbox", name: "Terms", state: "checked" });
    const answer = { action: "already", index: 0, value: "" };
    const input = { instruction: "Check Terms", pathname: PATH, plans: new Map() };
    expect((await runFastAct(harness([box], answer, true).deps, input)).kind).toBe("refused");

    const still = harness([box], answer);
    expect((await runFastAct(still.deps, input)).kind).toBe("done");
    expect(still.claimed).toEqual([box]);
    expect(still.released()).toBe(1);
    expect(still.touched).toEqual([]);
  });

  it("hands over a page that lists no control at all", async () => {
    const h = harness([], { action: "none", index: 0, value: "" });
    const out = await runFastAct(h.deps, {
      instruction: INSTRUCTION,
      pathname: PATH,
      plans: new Map(),
    });
    expect(out.kind).toBe("handoff");
    expect(h.asked).toEqual([]);
  });

  it("keeps the interaction's own error when the release fails too", async () => {
    const h = harness([control({})], { action: "click", index: 0, value: "" });
    h.deps.interact = async () => {
      throw new Error("click intercepted");
    };
    h.deps.claim = async (expected) => ({
      selector: expected.selector ?? "",
      release: async () => {
        throw new Error("renderer gone");
      },
    });
    await expect(
      runFastAct(h.deps, { instruction: "Place the order", pathname: PATH, plans: new Map() }),
    ).rejects.toThrow("click intercepted");
  });
});

describe("steps that pick by position", () => {
  const row = (n: number, item: string): ActControl =>
    control({
      name: "Remove",
      context: item,
      selector: `ul:nth-of-type(1) > li:nth-of-type(${n}) > button:nth-of-type(1)`,
    });
  const INSTRUCTION = "Remove the first item";

  it("never records a step the instruction does not pin to one control by name", async () => {
    const h = harness([row(1, "Espresso beans"), row(2, "Decaf beans")], {
      action: "click",
      index: 0,
      value: "",
    });
    const out = await runFastAct(h.deps, {
      instruction: INSTRUCTION,
      pathname: PATH,
      plans: new Map(),
    });
    expect(out.kind).toBe("done");
    expect(out.kind === "done" ? out.plan : "n/a").toBeUndefined();
  });

  it("does not follow an old row once another is inserted before it", async () => {
    const beans = row(2, "Espresso beans");
    // A plan from before this rule, recorded when Espresso beans was first.
    const plan = planFor(INSTRUCTION, row(1, "Espresso beans"));
    const h = harness([row(1, "Cold brew"), beans], { action: "click", index: 0, value: "" });
    const out = await runFastAct(h.deps, {
      instruction: INSTRUCTION,
      pathname: PATH,
      plans: new Map([[plan.key, plan]]),
    });
    expect(h.asked).toHaveLength(1);
    expect(h.touched.map((t) => t.selector)).toEqual([row(1, "x").selector]);
    expect(out.kind === "done" ? out.via : out.kind).toBe("model");
  });

  it("records and replays a step whose words name the row", async () => {
    const instruction = "Remove the decaf beans";
    const controls = [row(1, "Espresso beans"), row(2, "Decaf beans")];
    const first = harness(controls, { action: "click", index: 1, value: "" });
    const out = await runFastAct(first.deps, { instruction, pathname: PATH, plans: new Map() });
    const plan = out.kind === "done" ? out.plan : undefined;
    expect(plan).toBeDefined();
    const again = harness([row(1, "Cold brew"), row(2, "Espresso beans"), row(3, "Decaf beans")]);
    const replayed = await runFastAct(again.deps, {
      instruction,
      pathname: PATH,
      plans: new Map(plan ? [[plan.key, plan]] : []),
    });
    expect(again.asked).toEqual([]);
    expect(replayed.kind === "done" ? replayed.via : replayed.kind).toBe("relocated");
    expect(again.touched.map((t) => t.selector)).toEqual([row(3, "x").selector]);
  });
});

describe("what a plan may hold", () => {
  it("accepts only a selector made of tag names and positions", () => {
    const plan = planFor("Click Place order", control({}));
    expect(actPlanSchema.safeParse(plan).success).toBe(true);
    for (const selector of [
      "#acct-4111111111111111",
      "#\\34 111",
      "button.pay",
      '[data-user="sam"]',
    ]) {
      expect(actPlanSchema.safeParse({ ...plan, selector }).success, selector).toBe(false);
    }
  });
});

describe("a page with a frame that cannot be read", () => {
  it("hands over instead of refusing when the model finds no match in the list", async () => {
    const h = harness([control({})], { action: "none", index: 0, value: "" }, false, true);
    const out = await runFastAct(h.deps, {
      instruction: "Click Pay now",
      pathname: PATH,
      plans: new Map(),
    });
    expect(out.kind).toBe("handoff");
  });

  it("still refuses when the whole page was listed", async () => {
    const h = harness([control({})], { action: "none", index: 0, value: "" });
    const out = await runFastAct(h.deps, {
      instruction: "Click Pay now",
      pathname: PATH,
      plans: new Map(),
    });
    expect(out.kind).toBe("refused");
  });
});
