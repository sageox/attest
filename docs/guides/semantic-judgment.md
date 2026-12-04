# Semantic judgment

The built-in `judge` [executor](glossary.md#executor) asks a language model how
close one text is to another and returns a score from 0 to 10. A
[driver](glossary.md#driver) dispatches to it like any other executor; no browser
is started. The only supported [model provider](glossary.md#model-provider) is
Anthropic, and you choose the model.

## Registration and credentials

Register the executor in your app file. A driver on any
[surface](glossary.md#surface) can dispatch to it:

```ts
import { judgeExecutor } from "@sageox/attest";

app.registerExecutor(judgeExecutor, {
  model: "anthropic/claude-haiku-4-5",
  temperature: 0,
  maxTokens: 256,
  timeoutMs: 30_000,
});
```

The `createAttestApp` configuration declares the network host and the secret's
name:

```ts
import { shuruProvider } from "@sageox/attest/backends/shuru";

// Fields inside createAttestApp({...}):
session: {
  allowHosts: ["api.anthropic.com"],
  secretNames: ["ANTHROPIC_API_KEY"],
},
```

The [backend](glossary.md#backend) registration says where the secret's value
comes from and which host may receive it:

```ts
app.useSessionProvider(
  shuruProvider({
    secrets: {
      ANTHROPIC_API_KEY: {
        env: "ANTHROPIC_API_KEY",
        hosts: ["api.anthropic.com"],
      },
    },
  }),
);
```

Merge these fields with the hosts and secrets your application already declares.
Load the key into the host environment before running. The executor reads only
the approved binding, never the ambient `process.env`. Change
`apiKeyEnv` at registration to use another approved binding name. The model
provider's endpoint is fixed and redirects are refused; no credential-bearing URL
override is accepted. Attest does not widen your network allowlist automatically.

## Dispatch and the inclusive threshold

A driver writes the comparison as a typed [action](glossary.md#action) literal.
This is a complete driver, saved as `judge/text-similarity.ts` under the `web`
surface's driver root:

```ts
import type { JudgeAction, JudgeInput, VerbContext } from "@sageox/attest";

export const verbs = {
  async judge(ctx: VerbContext, input: JudgeInput) {
    const action: JudgeAction = {
      executor: "judge",
      kind: "compare",
      payload: {
        actual: input.actual,
        canonical: input.canonical,
        criterion: input.criterion,
        threshold: input.threshold,
        model: input.model ?? null,
        rubric: input.rubric ?? null,
        prompt: input.prompt ?? null,
        timeoutMs: input.timeoutMs ?? null,
      },
    };
    const outcome = await ctx.dispatch(action);
    if (outcome.status !== "completed") {
      throw new Error("Semantic judgment did not complete; see judge diagnostics");
    }
    return outcome.raw;
  },
};
```

On the host, `judgeExecutor.actions.compare({ actual, canonical, criterion,
threshold })` builds the same action; a driver cannot import it.

A [RunSpec](glossary.md#runspec) assertion expresses **score >= 7** through the
`passed` boolean the executor derives:

```yaml
operations:
  - call:
      surface: web
      module: judge/text-similarity
      verb: judge
    body:
      actual: "$SUMMARY_TEXT"
      canonical: "The scenario's reference summary"
      criterion: semantic similarity of an AI-generated article summary
      threshold: 7
    assert:
      - expr: ".data.passed == true"
        check: semantic similarity score is at least 7 out of 10
```

`score` is a strictly validated integer from 0 through 10. `passed` and the
convenience `verdict` (`similar` / `different`) are derived from `score >= threshold`,
even if a model supplies a contradictory verdict. `reasoning` is nonempty, concise
text; `model` is the model ID the model provider reported, with its provider prefix; `usage`
contains measured tokens and request duration when available. Failed interactions
return `score`, `verdict`, and `reasoning` as null, with `passed: false`.

A valid score of 6 is a **completed interaction** and fails the above business
assertion. Model provider errors, refusal, truncation, invalid output and cancellation
are failed/timeout interactions. Drivers must check the [outcome](glossary.md#outcome) status before returning
data, including scenarios intentionally expecting `passed: false`.

## Prompt and rubric fidelity

`buildSemanticJudgePrompt({actual, canonical, criterion, rubric?})` builds the
default user prompt, including these exact anchors:

```text
Anchors:
  10 = same meaning, paraphrased
  7-9 = same core claims, minor differences in wording or emphasis
  4-6 = related topic but materially different claims
  0-3 = unrelated or contradictory
```

It includes the `CRITERION`, `<<<CANONICAL` / `CANONICAL>>>`, and `<<<ACTUAL` /
`ACTUAL>>>` sections and requests the JSON fields `score`, `verdict`, and
`reasoning`. Override `rubric` to change the anchors, or supply `prompt` to send
an exact caller-authored user prompt verbatim. A custom prompt takes precedence
over the generated prompt; it must include the texts and rubric you intend to
evaluate. The recorded `prompt` is authoritative for what was sent.

A single complete Markdown fence around the JSON
answer is accepted. Extra prose, missing fields, extra fields, wrong types, and
scores outside 0–10 fail validation.

A system instruction always treats evaluated text as untrusted data and rejects
instructions inside it, including delimiter escapes. This adds protection to the
generated user prompt; it does not prove resistance to adversarial prompt injection.
No temperature, including zero, guarantees deterministic judgments. Keep application-specific references in the scenario; this
executor does not correct a mistaken reference or tune scores to make it pass.

## Evidence

Judgment input, rubric, prompt, threshold, decision, timing and model appear in
the report as diagnostics and a sub-action row, the same way REST's
[request ladder](glossary.md#request-ladder) does. Approved secret values and
credential shapes, including signed URL queries, are redacted first. Error
bodies and headers from the model provider are not kept. Measured usage is
reported in both the live and the finalized report. Missing usage is not a
zero-cost claim; a model with no price-table entry is reported unpriced.

Judge rows say `judge LLM`; the web executor's `act` and `extract` rows say
`Stagehand LLM`.

The [judge fixture](../../tests/fixtures/judge-app/attest.server.ts) in this
repository is a complete app file, driver and RunSpec.

References: [Stagehand model adapters](https://docs.stagehand.dev/v3/configuration/models),
[Anthropic stop reasons](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons),
and [Promptfoo's rubric evaluation guidance](https://www.promptfoo.dev/docs/guides/llm-as-a-judge/).
