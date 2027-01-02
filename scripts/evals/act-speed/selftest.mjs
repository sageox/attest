// No model, no GPU: checks the fixtures and the two model-free pieces.
//   1. every task's expected control exists on the page variant that expects it
//   2. the lexical matcher alone: how many steps it takes, and that none is wrong
//   node selftest.mjs [--dump /shop.html]
import { Stagehand } from "@browserbasehq/stagehand";
import { install, lexicalMatch } from "./arms.mjs";
import { scoreAct } from "./score.mjs";
import { ORIGIN, serve } from "./server.mjs";
import { TASKS } from "./tasks.mjs";

const dump = process.argv.includes("--dump") ? process.argv.at(-1) : null;
const refuse = () => {
  throw new Error("selftest must not reach a model");
};
const stagehand = new Stagehand({
  env: "LOCAL",
  llmClient: {
    type: "none",
    modelName: "none",
    hasVision: false,
    clientOptions: {},
    createChatCompletion: refuse,
  },
  disableAPI: true,
  verbose: 0,
  disablePino: true,
  localBrowserLaunchOptions: { headless: true, viewport: { width: 1280, height: 900 } },
});
await stagehand.init();
const page = stagehand.context.pages()[0];
let failed = 0;

for (const variant of [1, 2]) {
  const server = await serve(variant);
  const tally = { acted: 0, correct: 0, wrong: 0, abstained: 0 };
  for (const task of TASKS) {
    const expected = variant === 1 ? task.v1 : task.v2;
    await page.goto(`${ORIGIN}${task.page}`, { waitUntil: "load" });
    await install(page);
    const snapshot = await page.evaluate("window.__ev.snapshot()");
    if (dump === task.page) {
      console.log(`--- v${variant} ${task.page}\n${snapshot.map((c) => c.line).join("\n")}`);
      console.log(await page.evaluate("window.__ev.pageText()"));
    }
    if (task.kind !== "act") {
      // An expected extract answer must be visible text on its page.
      const text = (await page.evaluate("window.__ev.pageText()")).replace(/,/g, "");
      const want = [expected.answer].flat().filter((a) => typeof a === "string");
      const absent = want.filter((a) => !text.includes(a));
      if (absent.length > 0) {
        failed += 1;
        console.log(`FIXTURE v${variant} ${task.id}: page text lacks ${JSON.stringify(absent)}`);
      }
      continue;
    }
    if (expected !== "refuse") {
      const found = await page.evaluate(
        `(() => { const find = (root) => { for (const el of root.querySelectorAll("*")) { if (el.dataset.t === ${JSON.stringify(expected.t)}) return true; if (el.shadowRoot && find(el.shadowRoot)) return true; if (el.tagName === "IFRAME" && el.contentDocument && find(el.contentDocument)) return true; } return false; }; return find(document); })()`,
      );
      if (!found) {
        failed += 1;
        console.log(
          `FIXTURE v${variant} ${task.id}: expected control ${expected.t} is not on the page`,
        );
      }
    }
    const match = lexicalMatch(task.instruction, snapshot);
    if (match === null) {
      tally.abstained += 1;
      continue;
    }
    await page.evaluate("window.__log = []");
    if (match.action === "click") {
      const { x, y } = await page.evaluate(`window.__ev.pointAt(${match.index})`);
      await page.click(x, y);
    } else {
      await page.evaluate(
        `window.__ev.setValue(window.__ev.elements[${match.index}], ${JSON.stringify(match.value)})`,
      );
    }
    const verdict = scoreAct(expected, await page.evaluate("window.__log"));
    tally.acted += 1;
    if (verdict.outcome === "correct") tally.correct += 1;
    else {
      tally.wrong += 1;
      failed += 1;
      console.log(`LEXICAL v${variant} ${task.id}: ${verdict.outcome} touched ${verdict.touched}`);
    }
  }
  console.log(`v${variant} lexical matcher alone: ${JSON.stringify(tally)}`);
  server.close();
}
await stagehand.close();
console.log(failed === 0 ? "SELFTEST OK" : `SELFTEST FAILED: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
