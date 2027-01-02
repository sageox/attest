import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { chat, meter } from "./llm.mjs";

const INPAGE = readFileSync(new URL("./inpage.js", import.meta.url), "utf8");

export const EXTRACT_SCHEMAS = {
  string: z.object({ answer: z.string().nullable() }),
  number: z.object({ answer: z.number().nullable() }),
  list: z.object({ answer: z.array(z.string()) }),
};

// A held-out task brings its own schema and is scored on the whole object.
const schemaOf = (task) => task.schema ?? EXTRACT_SCHEMAS[task.type];
const answerOf = (task, data) => (task.schema ? data : data.answer);

// ── Arm 1: Stagehand as Attest drives it today ────────────────────────────

/**
 * Stagehand's own prompts, snapshot and parsing, with the transport swapped for
 * the shared Ollama client. Its built-in `ollama/` provider cannot turn
 * thinking off, which would make this arm slower for a reason that has nothing
 * to do with Stagehand.
 */
export function stagehandLlmClient(modelName) {
  return {
    type: "ollama-direct",
    modelName,
    hasVision: false,
    clientOptions: {},
    async createChatCompletion({ options }) {
      const messages = options.messages.map((m) => ({
        role: m.role,
        content:
          typeof m.content === "string" ? m.content : m.content.map((c) => c.text ?? "").join("\n"),
      }));
      const model = options.response_model;
      const reply = await chat({
        messages,
        schema: model ? z.toJSONSchema(model.schema) : undefined,
        temperature: options.temperature,
      });
      return {
        data: model ? model.schema.parse(JSON.parse(reply.content)) : reply.content,
        usage: {
          prompt_tokens: reply.inputTokens,
          completion_tokens: reply.outputTokens,
          reasoning_tokens: 0,
          cached_input_tokens: 0,
          total_tokens: reply.inputTokens + reply.outputTokens,
        },
      };
    },
  };
}

export async function stagehandAct(stagehand, task) {
  // Generous: on a busy host a slow answer must not be scored as a miss.
  const result = await stagehand.act(task.instruction, { timeout: 300_000 });
  // A local act result carries no cache flag; a step that cost no model call
  // was replayed from Stagehand's cache.
  return { path: meter.calls === 0 ? "stagehand-replay" : "llm", detail: result.message };
}

export async function stagehandExtract(stagehand, task) {
  const result = await stagehand.extract(task.instruction, schemaOf(task));
  return { path: "llm", answer: answerOf(task, result) };
}

// ── Arm 3: System 1 ───────────────────────────────────────────────────────

const S1_SYSTEM = `You choose the one control on a web page that carries out an instruction.
Each line is a visible control: [index] role "name", then "near:" the text beside it and "in:" the page region it sits in.
Answer with JSON only.
- action "click": press, open, toggle, check or select that control.
- action "fill": type "value" into that textbox.
- action "select": pick the option named in "value" from that combobox.
- action "none": when no listed control is exactly what the instruction asks for. A control that is merely similar, or the right control for a different item, is NOT a match. Prefer "none" to a guess.`;

const S1_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["click", "fill", "select", "none"] },
    index: { type: "integer" },
    value: { type: "string" },
  },
  required: ["action", "index", "value"],
};

const EXTRACT_SYSTEM = `You answer a question from the visible text of a web page.
Answer with JSON only, copying values exactly as the page shows them. When the page does not contain the answer, use null.`;

export async function install(page) {
  await page.evaluate(INPAGE);
}

async function perform(page, ref, decision) {
  if (decision.action === "click") {
    const { x, y } = await page.evaluate(`window.__ev.point(${ref})`);
    await page.click(x, y);
    return true;
  }
  const value = JSON.stringify(decision.value ?? "");
  const method = decision.action === "fill" ? "setValue" : "choose";
  return await page.evaluate(`window.__ev.${method}(${ref}, ${value})`);
}

/** One snapshot, one closed-choice request. Returns the decision it acted on. */
export async function resolveWithModel(page, instruction, snapshot) {
  const reply = await chat({
    messages: [
      { role: "system", content: S1_SYSTEM },
      {
        role: "user",
        content: `Instruction: ${instruction}\nControls:\n${snapshot.map((c) => c.line).join("\n")}`,
      },
    ],
    schema: S1_SCHEMA,
    temperature: 0,
  });
  const decision = JSON.parse(reply.content);
  if (decision.action === "none") return null;
  // An index outside the list is the model inventing a control: refuse.
  if (!Number.isInteger(decision.index) || snapshot[decision.index] === undefined) return null;
  const role = snapshot[decision.index].fingerprint.role;
  if (decision.action === "fill" && role !== "textbox") return null;
  if (decision.action === "select" && role !== "combobox") return null;
  return { action: decision.action, index: decision.index, value: decision.value ?? "" };
}

export async function system1Act(page, task) {
  await install(page);
  const snapshot = await page.evaluate("window.__ev.snapshot()");
  const decision = await resolveWithModel(page, task.instruction, snapshot);
  if (decision === null) return { path: "llm", refused: true };
  await perform(page, `window.__ev.elements[${decision.index}]`, decision);
  return { path: "llm" };
}

export async function system1Extract(page, task) {
  await install(page);
  const text = await page.evaluate("window.__ev.pageText()");
  const reply = await chat({
    messages: [
      { role: "system", content: EXTRACT_SYSTEM },
      { role: "user", content: `Question: ${task.instruction}\nPage text:\n${text}` },
    ],
    schema: z.toJSONSchema(EXTRACT_SCHEMAS[task.type]),
    temperature: 0,
  });
  return { path: "llm", answer: JSON.parse(reply.content).answer };
}

// ── Arm 4: lexical matcher that abstains ──────────────────────────────────

const STOP = new Set(
  "the a an in on of for to by with from that this into at and is as it its then please button link field checkbox input box icon click press tap open go".split(
    " ",
  ),
);
const tokens = (s) =>
  (s.toLowerCase().match(/[a-z0-9$#@.]+/g) ?? []).map((w) => w.replace(/\.$/, ""));

/**
 * Acts only when exactly one control's whole name is in the instruction AND
 * every content word of the instruction is accounted for by that control's
 * name, neighboring text or region. An unexplained word is a reason to
 * abstain: it is how "Deactivate account" stays away from "Delete account".
 * Never refuses on its own; abstaining hands the step to the model.
 */
export function lexicalMatch(instruction, snapshot) {
  let text = instruction;
  let action = "click";
  let value = "";
  if (/^(type|enter|fill|input|write)\b/i.test(instruction)) {
    const quoted = instruction.match(/'([^']+)'|"([^"]+)"/);
    if (!quoted) return null;
    action = "fill";
    value = quoted[1] ?? quoted[2];
    text = instruction.replace(quoted[0], " ").replace(/^\w+/, " ");
  } else if (!/^(click|press|tap|open)\b/i.test(instruction)) {
    // Verbs such as "turn on", "choose", "archive" carry meaning a word
    // overlap cannot check (is it already on? which option?).
    return null;
  }
  const want = tokens(text).filter((w) => !STOP.has(w));
  if (want.length === 0) return null;
  const wanted = new Set(want);
  const matches = [];
  snapshot.forEach((control, index) => {
    const f = control.fingerprint;
    if (action === "fill" ? f.role !== "textbox" : f.role === "textbox" || f.role === "combobox")
      return;
    const name = tokens(f.name).filter((w) => !STOP.has(w));
    if (name.length === 0 || !name.every((w) => wanted.has(w))) return;
    const explained = new Set([...name, ...tokens(f.context), ...tokens(f.region)]);
    if (want.every((w) => explained.has(w))) matches.push(index);
  });
  return matches.length === 1 ? { action, index: matches[0], value } : null;
}

export async function lexicalAct(page, task) {
  await install(page);
  const snapshot = await page.evaluate("window.__ev.snapshot()");
  const match = lexicalMatch(task.instruction, snapshot);
  if (match !== null) {
    await perform(page, `window.__ev.elements[${match.index}]`, match);
    return { path: "lexical" };
  }
  const decision = await resolveWithModel(page, task.instruction, snapshot);
  if (decision === null) return { path: "llm", refused: true };
  await perform(page, `window.__ev.elements[${decision.index}]`, decision);
  return { path: "llm" };
}

// ── Arm 2: record once, replay with a fingerprint check ───────────────────

const sameFingerprint = (a, b) =>
  a.role === b.role &&
  a.type === b.type &&
  a.name === b.name &&
  a.context === b.context &&
  a.region === b.region;

/**
 * Replays a recorded step without the model only while the recorded selector
 * still points at the control that was recorded: same role, type, name,
 * neighboring text and region. On any difference it looks for the one control
 * that still has that exact fingerprint (it moved), and failing that asks the
 * model again. A refusal is never recorded, so a control that appears later is
 * found.
 */
export async function replayAct(page, task, cacheDir) {
  const key = createHash("sha256")
    .update(`${new URL(page.url()).pathname}\0${task.instruction}`)
    .digest("hex")
    .slice(0, 24);
  const file = join(cacheDir, `${key}.json`);
  const entry = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  await install(page);

  if (entry !== null) {
    const now = await page.evaluate(`window.__ev.probe(${JSON.stringify(entry.selector)})`);
    if (now !== null && sameFingerprint(now, entry.fingerprint)) {
      await perform(page, "window.__ev.probed", entry);
      return { path: "replay" };
    }
  }
  const snapshot = await page.evaluate("window.__ev.snapshot()");
  if (entry !== null) {
    const moved = snapshot
      .map((c, index) => ({ c, index }))
      .filter(({ c }) => sameFingerprint(c.fingerprint, entry.fingerprint));
    if (moved.length === 1) {
      const { c, index } = moved[0];
      await perform(page, `window.__ev.elements[${index}]`, entry);
      writeFileSync(file, JSON.stringify({ ...entry, selector: c.selector }));
      return { path: "relocate" };
    }
  }
  const decision = await resolveWithModel(page, task.instruction, snapshot);
  if (decision === null) return { path: entry === null ? "llm" : "llm-after-drift", refused: true };
  const control = snapshot[decision.index];
  await perform(page, `window.__ev.elements[${decision.index}]`, decision);
  writeFileSync(
    file,
    JSON.stringify({
      instruction: task.instruction,
      action: decision.action,
      value: decision.value,
      selector: control.selector,
      fingerprint: control.fingerprint,
    }),
  );
  return { path: entry === null ? "llm" : "llm-after-drift" };
}

// ── Arm 5: the shipped code path (`act.resolver: "compact"`) ───────────────

const DIST = new URL("../../../dist/", import.meta.url);

/**
 * Runs the product's own module from `dist/`, not a copy of its logic: the
 * snapshot expression, the plan format, the fingerprint check and Attest's
 * deterministic click. What it cannot address goes to Stagehand's `act`, as
 * in the executor. Needs `pnpm build` first.
 */
/** The shipped one-request `extract`; Stagehand's takes what it hands over. */
export async function attestFastExtract(stagehand, page, task) {
  const fast = await import(new URL("executors/web-fast-extract.js", DIST).href);
  const outcome = await fast.runFastExtract(
    {
      pageText: () => page.evaluate(fast.EXTRACT_TEXT_EXPRESSION),
      // Throws on an answer that is not JSON, as the product's model client
      // does; the product path hands that to Stagehand.
      ask: async (messages, schema) =>
        JSON.parse(
          (await chat({ messages, schema: z.toJSONSchema(schema), temperature: 0 })).content,
        ),
    },
    { query: task.instruction, schema: schemaOf(task) },
  );
  if (outcome.kind === "handoff") {
    return {
      ...(await stagehandExtract(stagehand, task)),
      path: "handoff-to-stagehand",
      detail: outcome.reason,
    };
  }
  // A failed extract fails the step: the caller gets no value at all.
  if (outcome.kind === "failed") throw new Error(outcome.message);
  return {
    path: "llm",
    answer: outcome.kind === "missing" ? null : answerOf(task, outcome.data),
  };
}

export async function attestFastAct(stagehand, page, task, cacheDir) {
  const fast = await import(new URL("executors/web-fast-act.js", DIST).href);
  const { interactWithBrowser } = await import(
    new URL("backends/shuru/guest/browser-interaction.js", DIST).href
  );
  const file = join(cacheDir, "plans.json");
  const plans = new Map(
    (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []).map((p) => [
      p.key,
      fast.actPlanSchema.parse(p),
    ]),
  );
  const outcome = await fast.runFastAct(
    {
      snapshot: () => page.evaluate(fast.ACT_SNAPSHOT_EXPRESSION),
      choose: async (messages) =>
        JSON.parse(
          (
            await chat({
              messages,
              schema: z.toJSONSchema(fast.actChoiceSchema),
              temperature: 0,
            })
          ).content,
        ),
      claim: async (expected, unique) => {
        const nonce = randomUUID();
        const selector = `[${fast.ACT_CLAIM_ATTRIBUTE}="${nonce}"]`;
        if ((await page.evaluate(fast.actClaimExpression(expected, unique, nonce))) !== true) {
          return null;
        }
        return {
          selector,
          release: () =>
            page
              .evaluate(
                `document.querySelector(${JSON.stringify(selector)})?.removeAttribute("${fast.ACT_CLAIM_ATTRIBUTE}")`,
              )
              .then(
                () => undefined,
                () => undefined,
              ),
        };
      },
      interact: (kind, selector, value) =>
        interactWithBrowser(page, kind, selector, value, AbortSignal.timeout(30_000)),
    },
    { instruction: task.instruction, pathname: new URL(page.url()).pathname, plans },
  );
  if (outcome.kind === "handoff") {
    await stagehand.act(task.instruction, { timeout: 300_000 });
    return { path: "handoff-to-stagehand", detail: outcome.reason };
  }
  if (outcome.kind === "refused") return { path: "llm", refused: true, detail: outcome.message };
  if (outcome.plan !== undefined) {
    plans.set(outcome.plan.key, outcome.plan);
    writeFileSync(file, JSON.stringify([...plans.values()], null, 2));
  }
  return { path: outcome.via === "model" ? "llm" : outcome.via };
}
