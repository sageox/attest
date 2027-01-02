// Aggregates results/samples.jsonl (correctness, calls, tokens) and, when
// present, results/latency.jsonl (latency on a held host) into
// results/summary.json and two tables.
//   node report.mjs [results-dir]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? new URL("./results", import.meta.url).pathname;
const read = (name) =>
  existsSync(join(dir, name))
    ? readFileSync(join(dir, name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const samples = read("samples.jsonl");
const timed = read("latency.jsonl");

const quantile = (values, q) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  // Nearest rank: interpolation would report a latency nobody measured.
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
};
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
const count = (rows, test) => rows.filter(test).length;
const latency = (rows) => {
  const ms = rows.map((r) => r.ms);
  return {
    n: rows.length,
    p50: quantile(ms, 0.5),
    p95: quantile(ms, 0.95),
    min: ms.length ? Math.min(...ms) : null,
    max: ms.length ? Math.max(...ms) : null,
    load1Median: quantile(
      rows.map((r) => r.load1),
      0.5,
    ),
  };
};

function summarize(rows) {
  const acts = rows.filter((r) => r.kind === "act");
  const extracts = rows.filter((r) => r.kind === "extract");
  const refusals = rows.filter((r) => r.expectRefusal);
  const present = rows.filter((r) => !r.expectRefusal);
  return {
    n: rows.length,
    trials: new Set(rows.map((r) => r.trial)).size,
    correct: count(rows, (r) => r.outcome === "correct"),
    correctPct: Number(
      ((100 * count(rows, (r) => r.outcome === "correct")) / rows.length).toFixed(1),
    ),
    actN: acts.length,
    actCorrect: count(acts, (r) => r.outcome === "correct"),
    // The worst outcome: something other than the target was acted on.
    wrongClicks: count(acts, (r) => r.outcome === "wrong_click"),
    wrongClicksWhereRefusalWasRight: count(
      acts,
      (r) => r.outcome === "wrong_click" && r.expectRefusal,
    ),
    wrongActValues: count(acts, (r) => r.outcome === "wrong_value"),
    actMisses: count(acts, (r) => r.outcome === "miss"),
    extractN: extracts.length,
    extractCorrect: count(extracts, (r) => r.outcome === "correct"),
    wrongExtractValues: count(extracts, (r) => r.outcome === "wrong_value"),
    extractMisses: count(extracts, (r) => r.outcome === "miss"),
    refusalsExpected: refusals.length,
    refusalsCorrect: count(refusals, (r) => r.outcome === "correct"),
    // Refused or failed although the target was on the page.
    falseRefusals: count(present, (r) => r.outcome === "miss"),
    errors: count(rows, (r) => r.error !== undefined),
    modelCalls: sum(rows, "calls"),
    callsPerTask: Number((sum(rows, "calls") / rows.length).toFixed(2)),
    inputTokens: sum(rows, "inputTokens"),
    outputTokens: sum(rows, "outputTokens"),
    inputTokensPerTask: Math.round(sum(rows, "inputTokens") / rows.length),
    outputTokensPerTask: Number((sum(rows, "outputTokens") / rows.length).toFixed(1)),
    contendedLatency: latency(rows),
    paths: Object.fromEntries(
      [...new Set(rows.map((r) => r.path))]
        .sort()
        .map((p) => [p, count(rows, (r) => r.path === p)]),
    ),
  };
}

const ARMS = ["stagehand", "stagehand-cache", "system1", "lexical", "replay", "attest-fast"];
const PHASES = ["first", "repeat", "change"];
const cells = [];
for (const arm of ARMS) {
  for (const phase of PHASES) {
    const rows = samples.filter((r) => r.arm === arm && r.phase === phase);
    if (rows.length === 0) continue;
    const held = timed.filter((r) => r.arm === arm && r.phase === phase);
    cells.push({
      arm,
      phase,
      ...summarize(rows),
      lockedLatency: latency(held),
      lockedLatencyAct: latency(held.filter((r) => r.kind === "act")),
      lockedLatencyExtract: latency(held.filter((r) => r.kind === "extract")),
    });
  }
}

// A cell that lost tasks would still produce a clean-looking row, so it is
// named here instead. Every cell must hold the same tasks, once per trial.
const TASKS_PER_CELL = new Set(samples.map((r) => r.task)).size;
const short = [];
for (const c of cells) {
  if (c.n !== c.trials * TASKS_PER_CELL) {
    short.push(`${c.arm}/${c.phase}: ${c.n} samples, expected ${c.trials * TASKS_PER_CELL}`);
  }
}
// A cell that failed before its first sample has no row to come up short.
// run.sh lists every cell it asked for; each must have left something.
const asked = join(dir, "cells.txt");
if (existsSync(asked)) {
  for (const line of readFileSync(asked, "utf8").split("\n").filter(Boolean)) {
    const [arm, phase, trial] = line.split(" ");
    const ran = samples.some(
      (r) => r.arm === arm && r.phase === phase && r.trial === Number(trial),
    );
    if (!ran) short.push(`${arm}/${phase}/t${trial}: no samples at all`);
  }
}

// Every non-correct outcome, so a reader can audit each one by task.
const failures = {};
for (const r of samples) {
  if (r.outcome === "correct") continue;
  const key = `${r.arm}/${r.phase}/${r.task}`;
  failures[key] ??= { outcome: {}, expectRefusal: r.expectRefusal, tags: r.tags };
  failures[key].outcome[r.outcome] = (failures[key].outcome[r.outcome] ?? 0) + 1;
  if (r.touched?.length) failures[key].touched = r.touched;
  if (r.answer !== undefined) failures[key].answer = r.answer;
  if (r.error !== undefined) failures[key].error = r.error;
}

const model = samples[0]?.model;
writeFileSync(
  join(dir, "summary.json"),
  `${JSON.stringify({ model, incomplete: short, cells, failures }, null, 2)}\n`,
);

const row = (values) => `| ${values.join(" | ")} |`;
console.log(`model: ${model} (token counts are this model's tokenizer)\n`);
console.log(
  row([
    "arm",
    "phase",
    "n",
    "correct",
    "wrong clicks",
    "wrong values",
    "false refusals",
    "refusals ok",
    "calls/task",
    "in tok/task",
    "out tok/task",
  ]),
);
console.log(`|${"---|".repeat(11)}`);
for (const c of cells) {
  console.log(
    row([
      c.arm,
      c.phase,
      c.n,
      `${c.correct} (${c.correctPct}%)`,
      c.wrongClicks,
      c.wrongActValues + c.wrongExtractValues,
      c.falseRefusals,
      `${c.refusalsCorrect}/${c.refusalsExpected}`,
      c.callsPerTask,
      c.inputTokensPerTask,
      c.outputTokensPerTask,
    ]),
  );
}
console.log("\nLatency per step, ms. Local hardware, local model.\n");
console.log(
  row([
    "arm",
    "phase",
    "held n",
    "held p50",
    "held p95",
    "held min",
    "held max",
    "held load",
    "contended p50 (indicative only)",
  ]),
);
console.log(`|${"---|".repeat(9)}`);
for (const c of cells) {
  const l = c.lockedLatency;
  console.log(
    row([c.arm, c.phase, l.n, l.p50, l.p95, l.min, l.max, l.load1Median, c.contendedLatency.p50]),
  );
}
console.log(
  `\n${Object.keys(failures).length} arm/phase/task cells with a non-correct outcome: see summary.json`,
);
if (short.length > 0) {
  console.log(`\nINCOMPLETE, do not quote these rows:\n${short.join("\n")}`);
  process.exitCode = 1;
}
