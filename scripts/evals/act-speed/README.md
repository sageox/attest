# act-speed: tokens and latency for natural-language web steps

Measures what a `web.act` / `web.extract` step costs in model calls, tokens and
time, and whether a cheaper way of resolving it still touches the right control.

```bash
pnpm install --frozen-lockfile
node scripts/evals/act-speed/selftest.mjs   # fixtures + lexical matcher, no model
scripts/evals/act-speed/subset.sh           # the hard cases, 1 trial
scripts/evals/act-speed/run.sh              # all 60 tasks, 3 trials, resumable
ACT_SPEED_LOCK=<lockfile> scripts/evals/act-speed/latency.sh   # latency, held host
node scripts/evals/act-speed/report.mjs     # reprint the tables
```

## What it needs

- **Model:** a local Ollama model, `qwen3.8:27b-dflash2-nvfp4` unless `ACT_SPEED_MODEL` names another. No cloud key, no paid API.
- **Browser:** the Chrome that Stagehand's launcher finds on the host.
- **Build:** `run.sh` runs `pnpm build` once, for the `attest-fast` arm.

## Arms

| Arm | What it is |
|---|---|
| `stagehand` | Stagehand 3.7.4 `act` / `extract`, as Attest calls them today |
| `stagehand-cache` | the same with Stagehand's own `cacheDir` turned on |
| `system1` | one snapshot of visible controls, one closed-choice request |
| `lexical` | a word matcher that abstains when unsure, then `system1` |
| `replay` | record once, replay with a fingerprint check, `system1` on drift |
| `attest-fast` | the shipped `act.resolver: "compact"` code from `dist/`, act and extract |

Every arm uses the same model, with thinking off, through `llm.mjs`.

## Phases

| Phase | Page | Shows |
|---|---|---|
| `first` | v1 | cost with nothing recorded |
| `repeat` | v1 again | cost once a plan exists |
| `change` | v2, same URLs | what a stale plan does after a UI change |

## Verdicts

| Verdict | Meaning |
|---|---|
| `correct` | touched exactly the labeled control, or refused when that was right |
| `wrong_click` | touched anything else. Counted apart: this is the one that passes a broken test |
| `wrong_value` | right control, wrong typed or extracted value |
| `miss` | touched nothing although the target was there |

Ground truth is the `data-t` attribute, which no arm shows to the model.

## Read the numbers with these limits

- **Tokens** are the local model's tokenizer. A cloud model counts differently.
- **Latency** is local hardware. Only `latency.jsonl` (host held) feeds p50/p95; the matrix's own timings are labeled contended.
- **Most pages are small** (15 to 25 controls; two long pages exist for extract). Stagehand's prompt grows with page text, the compact snapshot with control count, so the ratio here is not the ratio on a large page.
- **Jev is not measured.** `system1` copies its shape (indexed controls, closed choice), not its model.

<details><summary>Files</summary>

| File | Role |
|---|---|
| `pages.mjs`, `tasks.mjs` | the fixture pages (two variants each) and 60 labeled tasks: 32 act, 28 extract |
| `heldout.mjs` | three held-out extract sets (12, 6 and 8 tasks), each written after a fix and before any run on it; `run.mjs --set heldout\|heldout2\|heldout3` |
| `inpage.js` | the in-page snapshot the eval's own arms use |
| `arms.mjs` | the arms |
| `run.mjs` | one arm, phase and trial (`--kind act\|extract` for half of it); skips tasks already recorded; keeps the start of each raw model reply |
| `score.mjs`, `report.mjs` | verdicts and tables; the report refuses incomplete cells |

</details>
