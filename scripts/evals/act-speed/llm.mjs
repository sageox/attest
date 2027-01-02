// The one path every arm uses to reach the model, so calls, tokens and model
// time are counted the same way for all of them.
// Token counts are Ollama's own `prompt_eval_count` / `eval_count`: they come
// from the local model's tokenizer and will differ on a cloud model.

export const MODEL = process.env.ACT_SPEED_MODEL ?? "qwen3.8:27b-dflash2-nvfp4";
const HOST = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
// Ollama's default context would silently truncate Stagehand's page snapshot.
// Two sizes, because the context is memory held for the whole batch: every arm
// gets the small one on short pages and the large one only on the long pages.
export const SHORT_CTX = 8192;
export const LONG_CTX = 32768;
let numCtx = LONG_CTX;
export function setNumCtx(value) {
  numCtx = value;
}
// Same cap for every arm. The longest right answer here is a few hundred tokens;
// a local model that misses its stop token would otherwise generate until the
// context is full. The cut answer does not parse, so the task counts as wrong.
const MAX_OUTPUT = 2048;

// `llmMs` is wall time around the request; `promptMs` and `genMs` are Ollama's own
// split of it into reading the prompt and writing the answer.
// `replies` keeps the start of each raw answer: a miss cannot be explained from
// token counts alone.
export const meter = {
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  llmMs: 0,
  promptMs: 0,
  genMs: 0,
  replies: [],
};
const REPLY_KEPT = 400;

export function resetMeter() {
  meter.calls = 0;
  meter.inputTokens = 0;
  meter.outputTokens = 0;
  meter.llmMs = 0;
  meter.promptMs = 0;
  meter.genMs = 0;
  meter.replies = [];
}

/** `temperature` undefined leaves the model's own default in place. */
export async function chat({ messages, schema, temperature }) {
  const started = performance.now();
  const response = await fetch(`${HOST}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      messages,
      // Streamed so the response headers arrive at once: a long prompt on a
      // busy machine otherwise outlasts fetch's 300 s wait for headers and
      // fails as "fetch failed" with nothing measured.
      stream: true,
      // Held off for every arm: with thinking on, latency measures the
      // model's reasoning budget instead of the prompt each arm builds.
      think: false,
      keep_alive: "15m",
      ...(schema === undefined ? {} : { format: schema }),
      options: {
        num_ctx: numCtx,
        num_predict: MAX_OUTPUT,
        ...(temperature === undefined ? {} : { temperature }),
      },
    }),
  });
  if (!response.ok) throw new Error(`ollama ${response.status}: ${await response.text()}`);
  let text = "";
  let body = {};
  let pending = "";
  const decoder = new TextDecoder();
  for await (const bytes of response.body) {
    pending += decoder.decode(bytes, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines.filter(Boolean)) {
      body = JSON.parse(line);
      if (body.error) throw new Error(`ollama: ${body.error}`);
      text += body.message?.content ?? "";
    }
  }
  const inputTokens = body.prompt_eval_count ?? 0;
  if (inputTokens >= numCtx) throw new Error(`prompt of ${inputTokens} tokens hit num_ctx`);
  meter.calls += 1;
  meter.inputTokens += inputTokens;
  meter.outputTokens += body.eval_count ?? 0;
  meter.llmMs += performance.now() - started;
  meter.promptMs += (body.prompt_eval_duration ?? 0) / 1e6;
  meter.genMs += (body.eval_duration ?? 0) / 1e6;
  const content = text;
  // "length" means the output cap cut the answer off.
  meter.replies.push({ stop: body.done_reason ?? "", text: content.slice(0, REPLY_KEPT) });
  return { content, inputTokens, outputTokens: body.eval_count ?? 0 };
}
