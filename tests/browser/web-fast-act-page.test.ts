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

  // "None of these" may fail a step only when the list is everything a person
  // could click or type into. Each page here holds a Save button plus one
  // thing a person can use that the list does not show.
  const HIDDEN_FROM_THE_LIST: [string, string][] = [
    ["a menu item that is a checkbox", '<div role="menuitemcheckbox" tabindex="-1">Wrap</div>'],
    ["a role this path has never heard of", '<div role="treeitem">Inbox</div>'],
    ["an editor with a bare contenteditable", '<div contenteditable="">Notes</div>'],
    ["a plain-text editor", '<div contenteditable="plaintext-only">Notes</div>'],
    ["an element with a click handler", '<div onclick="void 0">Archive</div>'],
    ["an element styled as clickable", '<div style="cursor:pointer">Archive</div>'],
    ["a focusable element", '<div tabindex="0">Archive</div>'],
    ["a canvas", '<canvas width="200" height="80"></canvas>'],
    [
      "a real checkbox hidden behind a drawn one",
      '<label><input type="checkbox" style="opacity:0;position:absolute"><span>Remember me</span></label>',
    ],
    [
      "a button under an overlay",
      '<div style="position:relative"><button>Pay</button><div style="position:absolute;inset:0;background:#fff"></div></div>',
    ],
    ["a details element with no summary of its own", "<details><p>More</p></details>"],
  ];
  it.each(HIDDEN_FROM_THE_LIST)("aPageWith %s isHandedOverOnNone", async (_what, extra) => {
    await show(`<button>Save</button>${extra}`);
    const snapshot = actSnapshotSchema.parse(await page.evaluate(ACT_SNAPSHOT_EXPRESSION));
    expect(snapshot.controls.map((c) => c.name)).toContain("Save");
    expect(snapshot.unseen).toBe(true);
    const out = await runFastAct(
      deps(() => ({ action: "none", index: 0, value: "" })),
      { instruction: "Do the other thing", pathname: "/", plans: new Map() },
    );
    expect(out.kind).toBe("handoff");
  });

  it("aCustomElementThatMayHoldAClosedShadowRootIsHandedOverOnNone", async () => {
    await show("<button>Save</button><x-closed></x-closed>");
    await page.evaluate(`(() => {
      if (!customElements.get('x-closed')) customElements.define('x-closed', class extends HTMLElement {
        constructor() { super(); this.attachShadow({ mode: 'closed' }).innerHTML = '<button>Pay</button>'; }
      });
    })()`);
    const snapshot = actSnapshotSchema.parse(await page.evaluate(ACT_SNAPSHOT_EXPRESSION));
    expect(snapshot.unseen).toBe(true);
  });

  it("anOrdinaryPageIsStillCompleteSoNoneFailsTheStep", async () => {
    await show(
      `<header><nav aria-label="Main"><a href="/a">Home</a></nav></header>
       <main role="main"><h1 tabindex="-1">Orders</h1>
         <form><label>Email <input type="email"></label>
           <label><input type="checkbox"> Remember me</label>
           <select aria-label="Sort"><option>Newest</option></select>
           <button style="cursor:pointer"><span>Save</span></button></form>
         <ul role="list"><li role="listitem">One</li></ul>
         <div role="tablist"><button role="tab" aria-selected="true">All</button></div>
         <details><summary>More</summary><p>Text</p></details>
         <button disabled>Delete</button>
         <button style="display:none">Hidden</button>
         <img alt="logo" role="img" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
       </main><footer role="contentinfo">Footer</footer>`,
    );
    const snapshot = actSnapshotSchema.parse(await page.evaluate(ACT_SNAPSHOT_EXPRESSION));
    expect(snapshot.unseen).toBe(false);
    const out = await runFastAct(
      deps(() => ({ action: "none", index: 0, value: "" })),
      { instruction: "Cancel the order", pathname: "/", plans: new Map() },
    );
    expect(out.kind).toBe("refused");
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
