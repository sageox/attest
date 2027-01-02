import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ACT_CLAIM_ATTRIBUTE,
  ACT_SNAPSHOT_EXPRESSION,
  type ActPlan,
  type FastActDeps,
  actClaimExpression,
  actSnapshotSchema,
  runFastAct,
} from "../../src/executors/web-fast-act.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

// The compact act resolver against real pages: what it lists, and what a
// recorded plan may and may not do to a control that holds a state.
describe.skipIf(!enabled)("compact act — real Chromium", () => {
  let stagehand: Stagehand;
  let page: ReturnType<Stagehand["context"]["pages"]>[number];

  beforeAll(async () => {
    stagehand = new Stagehand({
      env: "LOCAL",
      model: { modelName: "openai/gpt-4.1", apiKey: "synthetic-unused" },
      disableAPI: true,
      disablePino: true,
      verbose: 0,
      localBrowserLaunchOptions: { executablePath: chromium.executablePath(), headless: true },
    });
    await stagehand.init();
    page = stagehand.context.pages()[0] as typeof page;
  }, 60_000);

  afterAll(async () => {
    await stagehand?.close();
  });

  const show = async (html: string) => {
    await page.goto("about:blank");
    await page.evaluate(`document.body.innerHTML = ${JSON.stringify(html)}`);
  };
  const controls = async () =>
    actSnapshotSchema.parse(await page.evaluate(ACT_SNAPSHOT_EXPRESSION)).controls;

  /** The executor's wiring, with the model replaced by a fixed choice. */
  function deps(choice: (lines: string) => unknown): FastActDeps & { asked: string[] } {
    const asked: string[] = [];
    let nonce = 0;
    return {
      asked,
      snapshot: () => page.evaluate(ACT_SNAPSHOT_EXPRESSION),
      choose: async (messages) => {
        const lines = messages.map((m) => m.content).join("\n");
        asked.push(lines);
        return choice(lines);
      },
      claim: async (expected, unique) => {
        nonce += 1;
        const id = `t${nonce}`;
        if ((await page.evaluate(actClaimExpression(expected, unique, id))) !== true) return null;
        return { selector: `[${ACT_CLAIM_ATTRIBUTE}="${id}"]`, release: async () => undefined };
      },
      interact: async (_kind, selector) => {
        await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
      },
    };
  }
  const indexOf = (lines: string, name: string) =>
    Number(/\[(\d+)\]/.exec(lines.split("\n").find((l) => l.includes(`"${name}"`)) ?? "")?.[1]);
  const TERMS =
    '<label><input type="checkbox" id="terms"> Accept terms</label><button>Continue</button>';
  const ticked = () => page.evaluate("document.getElementById('terms').checked");

  it("aReplayNeverUnticksABoxThatStartsTicked", async () => {
    await show(TERMS);
    const plans = new Map<string, ActPlan>();
    const input = { instruction: "Check accept terms", pathname: "/signup", plans };
    const first = await runFastAct(
      deps((lines) => ({ action: "click", index: indexOf(lines, "Accept terms"), value: "" })),
      input,
    );
    expect(await ticked()).toBe(true);
    if (first.kind === "done" && first.plan !== undefined) plans.set(first.plan.key, first.plan);

    // The same step on a page where the box is already ticked.
    await show(TERMS.replace('id="terms"', 'id="terms" checked'));
    const second = deps((lines) => ({
      action: "already",
      index: indexOf(lines, "Accept terms"),
      value: "",
    }));
    const out = await runFastAct(second, input);
    expect(await ticked()).toBe(true);
    expect(second.asked).toHaveLength(1);
    expect(second.asked[0]).toContain("(checked)");
    expect(out.kind).toBe("done");
  });

  it("doesNotPassAnAlreadyTickedBoxThatTheAppClearedWhileTheModelAnswered", async () => {
    await show(TERMS.replace('id="terms"', 'id="terms" checked'));
    const d = deps((lines) => ({
      action: "already",
      index: indexOf(lines, "Accept terms"),
      value: "",
    }));
    const choose = d.choose;
    d.choose = async (messages) => {
      await page.evaluate("document.getElementById('terms').checked = false");
      return choose(messages);
    };
    const out = await runFastAct(d, {
      instruction: "Tick Accept terms",
      pathname: "/",
      plans: new Map(),
    });
    expect(out.kind).toBe("refused");
  });

  it("typesOnlyIntoFieldsTheFillHelperTakes", async () => {
    await show(`<textarea aria-label="Notes"></textarea><input type="number" aria-label="Quantity">
      <input type="date" aria-label="Due"><div role="textbox" contenteditable="true" tabindex="0" aria-label="Body">x</div>`);
    const fill = async (name: string) =>
      (
        await runFastAct(
          deps((lines) => ({ action: "fill", index: indexOf(lines, name), value: "3" })),
          { instruction: `Enter 3 in ${name}`, pathname: "/", plans: new Map() },
        )
      ).kind;
    expect(await fill("Notes")).toBe("done");
    for (const name of ["Quantity", "Due", "Body"]) expect(await fill(name), name).toBe("handoff");
  });

  it("showsTheStateOfEveryKindOfToggle", async () => {
    await show(
      `<div role="switch" aria-checked="true" tabindex="0">Wifi</div>
       <div role="checkbox" tabindex="0">Terms</div>
       <button aria-pressed="false">Mute</button>
       <button aria-expanded="true">Menu</button>
       <div role="tab" aria-selected="true" tabindex="0">Billing</div>
       <details><summary>More</summary><p>x</p></details>
       <input type="radio" name="r" aria-label="Monthly" checked>
       <button>Save</button>`,
    );
    const states = Object.fromEntries((await controls()).map((c) => [c.name, c.state]));
    expect(states).toEqual({
      Wifi: "checked",
      Terms: "state unknown",
      Mute: "not pressed",
      Menu: "expanded",
      Billing: "selected",
      More: "collapsed",
      Monthly: "checked",
      Save: "",
    });
  });

  it("aBoxTickedBetweenTheSnapshotAndTheClickIsNotClicked", async () => {
    await show(TERMS);
    const d = deps((lines) => ({
      action: "click",
      index: indexOf(lines, "Accept terms"),
      value: "",
    }));
    const choose = d.choose;
    d.choose = async (messages) => {
      const choice = await choose(messages);
      await page.evaluate("document.getElementById('terms').checked = true");
      return choice;
    };
    const out = await runFastAct(d, {
      instruction: "Check accept terms",
      pathname: "/signup",
      plans: new Map(),
    });
    expect(out.kind).toBe("refused");
    expect(await ticked()).toBe(true);
  });

  it("aSelectorHoldsNoPageData: not an id, a class or an attribute value", async () => {
    await show(
      '<main><button id="4111111111111111" class="acct-sam" data-user="sam@example.test">Pay</button></main>',
    );
    const [pay] = await controls();
    expect(pay?.selector).toBe(
      "html:nth-of-type(1) > body:nth-of-type(1) > main:nth-of-type(1) > button:nth-of-type(1)",
    );
  });

  it("aFrameFromAnotherOriginIsReportedUnseen", async () => {
    await show("<button>Save</button>");
    const read = async () => actSnapshotSchema.parse(await page.evaluate(ACT_SNAPSHOT_EXPRESSION));
    expect((await read()).unseen).toBe(false);
    // A sandboxed frame has an opaque origin: its document cannot be reached.
    await show('<button>Save</button><iframe sandbox srcdoc="<button>Pay now</button>"></iframe>');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const framed = await read();
    expect(framed.unseen).toBe(true);
    expect(framed.controls.map((c) => c.name)).toEqual(["Save"]);
  });

  it("aTextFieldWithAnotherRoleIsHandedOverNotRefused", async () => {
    await show(
      `<input role="combobox" aria-label="City"><input type="search" role="searchbox" aria-label="Find">
       <div contenteditable="true" aria-label="Notes"></div>`,
    );
    for (const name of ["City", "Find", "Notes"]) {
      const out = await runFastAct(
        deps((lines) => ({ action: "fill", index: indexOf(lines, name), value: "x" })),
        { instruction: `Type x into ${name}`, pathname: "/", plans: new Map() },
      );
      expect(out.kind, name).toBe("handoff");
    }
  });
});
