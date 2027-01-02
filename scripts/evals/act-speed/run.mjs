// One cell of the eval: one arm, one phase, one trial. Kept to a single cell
// per process so each holds the shared GPU for a few minutes at most.
//   node run.mjs --arm <arm> --phase first|repeat|change --trial <n> [--only <task-id>]
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Stagehand } from "@browserbasehq/stagehand";
import {
  attestFastAct,
  attestFastExtract,
  lexicalAct,
  replayAct,
  stagehandAct,
  stagehandExtract,
  stagehandLlmClient,
  system1Act,
  system1Extract,
} from "./arms.mjs";
import { HELDOUT2_TASKS, HELDOUT3_TASKS, HELDOUT_TASKS } from "./heldout.mjs";
import { LONG_CTX, MODEL, SHORT_CTX, chat, meter, resetMeter, setNumCtx } from "./llm.mjs";
import { scoreAct, scoreExtract, scoreObject } from "./score.mjs";
import { ORIGIN, serve } from "./server.mjs";
import { TASKS } from "./tasks.mjs";

const { values: args } = parseArgs({
  options: {
    arm: { type: "string" },
    phase: { type: "string" },
    trial: { type: "string", default: "1" },
    only: { type: "string" },
    // "act" or "extract": the two are run as separate batches.
    kind: { type: "string" },
    // "heldout" / "heldout2" / "heldout3": extract tasks written after a fix, in place of the main set.
    set: { type: "string", default: "main" },
    // Comma-separated hard-case tags; tasks run in the order the tags are given.
    tags: { type: "string" },
    // "1/2" runs the first half of the tasks: a Stagehand cell on a local model
    // is too long to hold the shared GPU for in one piece.
    slice: { type: "string", default: "1/1" },
    // "contended": run beside other work, so its latency is indicative only.
    // "locked": the host was held for this run; only these feed p50/p95.
    timing: { type: "string", default: "contended" },
    out: { type: "string", default: new URL("./results", import.meta.url).pathname },
  },
});
const ARMS = ["stagehand", "stagehand-cache", "system1", "replay", "lexical", "attest-fast"];
if (!ARMS.includes(args.arm) || !["first", "repeat", "change"].includes(args.phase)) {
  throw new Error(`usage: --arm ${ARMS.join("|")} --phase first|repeat|change`);
}
const variant = args.phase === "change" ? 2 : 1;
if (!["contended", "locked"].includes(args.timing)) throw new Error("--timing contended|locked");
const cacheDir = join(args.out, "cache", `${args.timing}-${args.arm}-t${args.trial}`);
const [sliceIndex, sliceCount] = args.slice.split("/").map(Number);
const file = join(args.out, args.timing === "locked" ? "latency.jsonl" : "samples.jsonl");

// Resumable: a task this cell already recorded is not run again, so a stopped
// run continues where it left off and a finished cell costs nothing.
const recorded = new Set(
  (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [])
    .map((line) => JSON.parse(line))
    .filter((r) => r.arm === args.arm && r.phase === args.phase && r.trial === Number(args.trial))
    .map((r) => r.task),
);
const wantedTags = args.tags?.split(",") ?? null;
const rank = (task) => {
  const at = wantedTags.findIndex((tag) => task.tags.includes(tag));
  return at === -1 ? wantedTags.length : at;
};
const SETS = {
  main: TASKS,
  heldout: HELDOUT_TASKS,
  heldout2: HELDOUT2_TASKS,
  heldout3: HELDOUT3_TASKS,
};
if (!(args.set in SETS)) throw new Error("--set main|heldout|heldout2|heldout3");
const todo = SETS[args.set].filter(
  (task, position) =>
    (!args.only || args.only.split(",").includes(task.id)) &&
    (!args.kind || task.kind === args.kind) &&
    (wantedTags === null || rank(task) < wantedTags.length) &&
    position % sliceCount === sliceIndex - 1 &&
    !recorded.has(task.id),
);
if (wantedTags !== null) todo.sort((a, b) => rank(a) - rank(b));
if (todo.length === 0) {
  console.log(`${args.arm}/${args.phase}/t${args.trial}: nothing left to run`);
  process.exit(0);
}
// A trial starts from an empty cache; later phases, and a resumed first
// phase, inherit what was recorded.
if (
  args.phase === "first" &&
  recorded.size === 0 &&
  (sliceIndex === 1 || args.timing === "locked")
) {
  rmSync(cacheDir, { recursive: true, force: true });
}
mkdirSync(cacheDir, { recursive: true });

const server = await serve(variant);
const stagehand = new Stagehand({
  env: "LOCAL",
  llmClient: stagehandLlmClient(MODEL),
  disableAPI: true,
  verbose: 0,
  disablePino: true,
  ...(args.arm === "stagehand-cache" ? { cacheDir } : {}),
  localBrowserLaunchOptions: { headless: true, viewport: { width: 1280, height: 900 } },
});
await stagehand.init();
const page = stagehand.context.pages()[0];
// A cell that throws must still close its Chrome, which otherwise outlives it.
process.on("uncaughtException", async (error) => {
  console.error(error);
  await stagehand.close().catch(() => undefined);
  process.exit(1);
});

// The long pages are the only ones that need the large context.
const LONG_PAGES = new Set(["/orders.html", "/log.html"]);
const ctxFor = (task) => (LONG_PAGES.has(task.page) ? LONG_CTX : SHORT_CTX);
// Short pages first, so the model is reloaded for the large context once.
todo.sort((a, b) => ctxFor(a) - ctxFor(b));
setNumCtx(ctxFor(todo[0]));

// Loads the model so the first task does not pay for it.
// Retried: a model that another process just unloaded can fail its first request.
for (let attempt = 1; ; attempt += 1) {
  try {
    await chat({ messages: [{ role: "user", content: "Reply with OK." }] });
    break;
  } catch (e) {
    if (attempt === 3) throw e;
  }
}

const usesStagehand = args.arm === "stagehand" || args.arm === "stagehand-cache";
async function runTask(task) {
  if (task.kind === "extract") {
    // No arm caches an extraction: the value on the page is the thing under test.
    if (args.arm === "attest-fast") return attestFastExtract(stagehand, page, task);
    return usesStagehand ? stagehandExtract(stagehand, task) : system1Extract(page, task);
  }
  if (usesStagehand) return stagehandAct(stagehand, task);
  if (args.arm === "system1") return system1Act(page, task);
  if (args.arm === "lexical") return lexicalAct(page, task);
  if (args.arm === "attest-fast") return attestFastAct(stagehand, page, task, cacheDir);
  return replayAct(page, task, cacheDir);
}

for (const task of todo) {
  await page.goto(`${ORIGIN}${task.page}`, { waitUntil: "load" });
  await page.evaluate("window.__log = []");
  setNumCtx(ctxFor(task));
  resetMeter();
  const started = performance.now();
  let result = {};
  let error;
  try {
    result = await runTask(task);
  } catch (e) {
    error = String(e?.message ?? e).slice(0, 300);
  }
  const ms = performance.now() - started;
  const expected = variant === 1 ? task.v1 : task.v2;
  let verdict;
  if (task.kind === "act") {
    const log = await page.evaluate("window.__log || []");
    verdict = scoreAct(expected, log);
  } else {
    const score = task.schema ? scoreObject : scoreExtract;
    verdict = error === undefined ? score(expected, result.answer) : { outcome: "miss" };
  }
  const record = {
    arm: args.arm,
    phase: args.phase,
    trial: Number(args.trial),
    timing: args.timing,
    model: MODEL,
    task: task.id,
    kind: task.kind,
    tags: task.tags,
    expectRefusal: expected === "refuse" || expected.answer === null,
    ...verdict,
    ...(task.kind === "extract" ? { answer: result.answer ?? null } : {}),
    path: result.path ?? "error",
    calls: meter.calls,
    inputTokens: meter.inputTokens,
    outputTokens: meter.outputTokens,
    ms: Math.round(ms),
    llmMs: Math.round(meter.llmMs),
    promptMs: Math.round(meter.promptMs),
    genMs: Math.round(meter.genMs),
    replies: meter.replies,
    load1: Number(loadavg()[0].toFixed(1)),
    ...(error === undefined ? {} : { error }),
    ...(result.detail === undefined ? {} : { detail: String(result.detail).slice(0, 200) }),
  };
  appendFileSync(file, `${JSON.stringify(record)}\n`);
  console.log(
    `${record.arm}/${record.phase}/t${record.trial} ${task.id}: ${record.outcome} via ${record.path} calls=${record.calls} in=${record.inputTokens} out=${record.outputTokens} ${record.ms}ms${error ? ` ERR ${error}` : ""}`,
  );
}

await stagehand.close();
server.close();
