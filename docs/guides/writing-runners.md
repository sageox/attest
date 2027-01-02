# Writing custom executors

An [executor](glossary.md#executor) is the plug-in a [driver](glossary.md#driver) [verb](glossary.md#verb) dispatches to when it needs to touch something outside itself. Attest ships six (web, CLI, terminal, REST, rendered screens and semantic judgment), and you can write your own with `defineExecutor`.

The built-in executors cover most systems under test. For anything else, such as a lab instrument on a serial port, an internal RPC client or a phone simulator, define an executor with `defineExecutor`, register it like a built-in, and dispatch to it from a driver verb. The [executor catalog](runner-catalog.md) lists the built-in executors and where to list yours.

This guide walks `defineExecutor` field by field, explains the one non-obvious design decision in the contract (why an executor's runtime is a *location*, not a function), and ends with a full worked example: a custom executor for a serial-connected lab instrument, built from nothing but the public API.

Looking for how to click a button or read the page? That is the built-in web executor's [action reference](web-actions.md). Terms used here are defined in the [glossary](glossary.md).

## Start from a built-in

Before writing your own, read one of the built-ins end to end — they're the copy-me models, and every pattern below is lifted straight from them:

| Executor | File | What it leases |
|---|---|---|
| `web` | [`src/executors/web.ts`](../../src/executors/web.ts) | the shared browser (`resources.require("browser")`) |
| `cli` | [`src/executors/cli.ts`](../../src/executors/cli.ts) | the shared subprocess resource (`resources.require("subprocess")`) |
| `rest-api` | [`src/executors/rest.ts`](../../src/executors/rest.ts) | nothing shared — it owns a plain `fetch` client |
| `judge` | [`src/executors/judge.ts`](../../src/executors/judge.ts) | nothing shared — text inference through an AI SDK model adapter |
| `screen` | [`src/executors/screen.ts`](../../src/executors/screen.ts) | the shared browser, to render email and terminal captures ([guide](rendered-screens.md)) |
| `tui` | [`src/executors/tui/`](../../src/executors/tui/index.ts) | nothing for its programs — it owns every PTY it starts; the shared browser only to draw a screen ([guide](terminal-programs.md)) |

For scored text comparisons, use the built-in [semantic judgment executor](semantic-judgment.md).
It provides typed scores and threshold booleans through dispatch, with declared
credentials and reports that name the model; it needs no browser.

Not every executor needs a supervised session resource. `rest-api` owns a plain `fetch` client because a request holds no session-lived handle to tear down — the [request ladder](glossary.md#request-ladder) *is* the record. If your executor opens and closes its own connection per call with nothing to share across a session, skip `resources.require` and follow `rest-api`'s shape instead of `cli`'s.

## Anatomy of `defineExecutor`

Every executor — built-in or yours — is a value built by `defineExecutor({...})`:

```ts
export const myExecutor = defineExecutor({
  id: "my-executor",
  defaults: { /* ... */ },
  configSchema: myConfigSchema, // optional, but strongly recommended
  evidence: { /* ... */ },
  runtime: { module: "./executors/my-executor-factory.js", exportName: "createMyExecutor" },
  actions: { /* ... */ },
});
```

| Field | What it is |
|---|---|
| `id` | The static routing key (`ExecutorId`, a kebab-case string). `ctx.dispatch(action)` routes purely by `action.executor` — independent of which surface the driver verb lives on. |
| `defaults` | The executor's default config, as plain JSON. `defineExecutor` walks it and throws if it contains anything non-JSON (a `URL`, a `Date`, a class instance) — configs cross a serialization boundary, so they have to be JSON-honest from the start. |
| `configSchema` | An optional Zod schema. Without one, a project can only ever change *values* your defaults already declare, and a type-flipping override (a string default overridden with a number) surfaces only when the session factory chokes on it. With one, `finalize()` validates the merged config against it — before any session boots, with a message that names the field. |
| `evidence` | An `EvidencePolicy` — `{ before?, after?, onFailure? }`, each an array of kebab-case evidence kind slugs (`"screenshot"`, `"terminal-screen"`, whatever vocabulary makes sense for your executor). `web` declares `{ after: ["screenshot"], onFailure: ["screenshot", "dom", "console"] }`; an executor with nothing to capture declares `{}`, same as `cli` and `rest-api`. |
| `actions` | A record of **typed action constructors** — plain functions that build an `InteractionAction`, performing no I/O. `web`'s `goto(path)`, `act(instruction)`, and `extract(query)` are the model: ergonomic inputs in, a serializable `{ executor, kind, payload }` out. |
| `runtime` | `{ module, exportName }` — see the next section. This is the one field worth slowing down for. |
| `browser` | Optional. `"render"` when the factory draws screens with `createScreenCapturer`: every session then starts a render-only browser. Omit it otherwise. See [Ship an executor as a package](#ship-an-executor-as-a-package). |

### Why `runtime` is a location, not a function

`defineExecutor` takes your factory's *address*, not the function itself — a real constraint, not a preference. A registered executor type is projected into the `ProjectBundleManifest`, a plain-JSON document the session daemon boots from, and a function can't be JSON. Just as important, that daemon never imports your `attest.server.ts` — a live function reference would drag a closure over your entire host config across a boundary meant to stay thin. A `{ module, exportName }` pair lets the daemon `import()` exactly your factory and nothing else.

Built-ins point `module` at the package — `{ module: "@sageox/attest", exportName: "createWebExecutor" }`. A published executor points it at its own package name ([Ship an executor as a package](#ship-an-executor-as-a-package)). Your own executor points at your file, resolved relative to `attest.server.ts`:

```ts
runtime: { module: "./executors/my-executor-factory.js", exportName: "createMyExecutor" }
```

Write the `.js` you'll produce, not the `.ts` you're editing — the standard TypeScript NodeNext convention. Attest's CLI resolves it at dev time (no build step to iterate locally); a production bundle ships the real transpiled `.js`.

**So the factory module and the `defineExecutor` call belong in two different files.** `attest exec` transpiles the `runtime.module` target into the [session bundle](glossary.md#session-bundle), and the framework is not installed beside a bundle — nor is anything else your project depends on. A runtime `import { defineExecutor } from "@sageox/attest"` (or `import { z } from "zod"`) in that module is refused at bundle generation rather than dying at daemon boot with a module-not-found. Keep the factory's framework imports `import type`, and keep registration — `defineExecutor`, config schemas, action constructors — in a sibling host module. Drivers follow the same rule for the same reason.

### The session factory

The function your `runtime` location points at has one fixed shape (ADR-002 calls this the session-resources facade — see [`docs/adr/002-session-resources-port-fixed-daemon-behavior-def.md`](../adr/002-session-resources-port-fixed-daemon-behavior-def.md) for the full design reasoning):

```ts
export type InteractionExecutorFactory<Config, Action> =
  (config: Config, resources: SessionResources) => InteractionExecutor<Action> | Promise<InteractionExecutor<Action>>;
```

The daemon calls it once per session, handing it the merged JSON config and a `resources` object. `resources.require(name)` — `"browser"` or `"subprocess"` today — is the **only** sanctioned path to a shared resource; there is no other way in, and that's deliberate. The daemon creates both eagerly at session start with framework-level guarantees neither of us has to reimplement per-executor: forced teardown that doesn't trust your code, and (for `subprocess`) redaction of approved secrets from every persisted transcript.

The returned object is your live executor instance — an `id` plus an `execute(action, ctx)` that returns an `ExecutorOutcome`:

```ts
interface InteractionExecutor<Action> {
  id: Action["executor"];
  execute<A extends Action>(action: A, ctx: ExecutorContext): Promise<ExecutorOutcome<RawOf<A>>>;
  dispose?(): void | Promise<void>; // release anything YOU own — never a borrowed session resource
}
```

`ctx.signal` is an `AbortSignal` that fires when the invocation times out — thread it into whatever you await so a slow call can actually be cancelled, not just abandoned. `status` on the outcome is infrastructure lifecycle only (`completed | failed | timeout`); a `completed` outcome whose `raw` data encodes, say, an HTTP 404 or a non-zero exit code is normal — the RunSpec's own `assert` expression decides business pass/fail, exactly as in the [getting-started](getting-started.md) walkthrough. Reserve `failed`/`timeout` for cases where your executor itself couldn't perform the action, the way `web`'s `act` reports `failed` when Stagehand returns `success: false` without throwing.

`resources.require()` returns a deliberately **brand-only** type — `{ kind: "subprocess" }`, not a typed `run()` method. The daemon injects the real capability behind that brand. These resource shapes are unstable before 1.0, so the public contract stays thin. To reach the concrete methods, narrow the resource with a small duck-typed interface naming only the calls you make, plus the `kind` brand so a plain cast compiles — exactly what the worked example below does, and exactly the pattern `cli.ts` uses internally.

## Worked example: a serial bench-instrument executor

Say your team tests firmware against a programmable bench power supply — the kind of lab instrument that takes commands over a USB-serial connection and reports back voltage/current telemetry. You already have a small companion CLI (`benchctl`) that speaks the instrument's wire protocol; Attest doesn't need to know that protocol at all, only how to shell out to a tool that does.

It's two modules, for the reason the previous section gave: the factory travels into the session, the registration stays on the host. Start with the one that travels.

```ts
// executors/bench-supply-factory.ts
import type {
  ExecutorContext,
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutorFactory,
  RawOf,
} from "@sageox/attest";

// The `runtime.module` target — bundled into every session, so EVERY framework
// import here is `import type` (elided by transpilation) and nothing else is
// imported at all. Zod and `defineExecutor` live in the host module below.

// --- Config ------------------------------------------------------------
// Which serial device to talk to, and the companion CLI that knows the
// instrument's wire protocol. A consumer overrides these at registration; the
// schema that validates an override is host-side, where Zod is installed.
// A `type`, not an `interface`: config and action payloads must be JSON
// objects, and TypeScript gives an interface no implicit index signature.
export type BenchSupplyConfig = {
  device: string;
  binary: string;
  defaultTimeoutMs: number;
};

// --- Typed actions -------------------------------------------------------

export type SetOutputInput = {
  voltage: number;
  currentLimitAmps: number;
  enabled: boolean;
};
type SetOutputRaw = { applied: boolean; exitCode: number };
export type SetOutputAction = InteractionAction<"bench-supply", "set-output", SetOutputInput, SetOutputRaw>;

export interface ReadTelemetryInput {
  /** Which output channel to sample; omit for the default (channel 1). */
  channel?: number;
}
// null, never undefined, for "unset" — keeps the payload wire-clean JSON,
// matching the convention every built-in follows.
type ReadTelemetryPayload = { channel: number | null };
// Terminal exit code lives in the DATA, not the outcome status (the completed-
// vs-failed contract): telemetry is present only on a clean read, so a RunSpec
// assertion checks `.data.exitCode == 0` before reading `.data.telemetry`.
type ReadTelemetryRaw = {
  exitCode: number;
  telemetry: { voltageVolts: number; currentAmps: number; temperatureCelsius: number } | null;
};
export type ReadTelemetryAction = InteractionAction<
  "bench-supply",
  "read-telemetry",
  ReadTelemetryPayload,
  ReadTelemetryRaw
>;

export type BenchSupplyAction = SetOutputAction | ReadTelemetryAction;

// --- Session factory -------------------------------------------------------
//
// resources.require("subprocess") hands back the brand-only { kind: "subprocess" }.
// Narrow it to the one method this executor calls — same pattern the built-in
// cli executor uses internally. Repeating `kind` keeps this a subtype of the
// brand, so the plain `as` below compiles.
interface SubprocessResource {
  readonly kind: "subprocess";
  run(opts: {
    command: string;
    args: string[];
    timeoutMs?: number;
    tag?: string;
    // Forward the invocation's abort so an outer timeout/cancel SIGKILLs benchctl
    // instead of leaving it operating the instrument as an orphan.
    signal?: AbortSignal;
  }): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>;
}

export const createBenchSupplyExecutor: InteractionExecutorFactory<BenchSupplyConfig, BenchSupplyAction> = (
  config,
  resources,
) => {
  const subprocess = resources.require("subprocess") as SubprocessResource;

  // ctx.signal is the daemon's per-invocation abort — thread it into every child
  // so a cancelled or timed-out verb actually stops benchctl (the built-in cli
  // executor forwards the same signal for the same reason).
  const run = (args: string[], ctx: ExecutorContext) =>
    subprocess.run({
      command: config.binary,
      args: ["--device", config.device, ...args],
      timeoutMs: config.defaultTimeoutMs,
      tag: "bench-supply",
      signal: ctx.signal,
    });

  return {
    id: "bench-supply",
    async execute<A extends BenchSupplyAction>(
      action: A,
      ctx: ExecutorContext,
    ): Promise<ExecutorOutcome<RawOf<A>>> {
      const args =
        action.kind === "set-output"
          ? [
              "set",
              "--voltage",
              String(action.payload.voltage),
              "--current-limit",
              String(action.payload.currentLimitAmps),
              "--enabled",
              String(action.payload.enabled),
            ]
          : action.payload.channel !== null
            ? ["read", "--json", "--channel", String(action.payload.channel)]
            : ["read", "--json"];

      // The subprocess resource never throws for a nonzero exit or a missing binary
      // (it surfaces those as a result carrying the exit code) — so a terminal
      // command is executor-level `completed` regardless of exit code, and
      // `failed` stays reserved for genuine infrastructure breakage. Only a
      // timeout — the resource's own cap, or the outer ctx.signal firing — is a
      // non-`completed` outcome.
      const result = await run(args, ctx);
      const status = result.timedOut || ctx.signal.aborted ? "timeout" : "completed";

      if (action.kind === "set-output") {
        // NOT `exitCode === 0 ? completed : failed`. The exit code rides in the
        // data; a RunSpec assertion (`.data.exitCode == 0` or `.data.applied ==
        // true`) decides business pass/fail — the executor only reports that the
        // command ran to completion.
        return {
          status,
          raw: { applied: result.exitCode === 0, exitCode: result.exitCode } as RawOf<A>,
        };
      }

      // Parse telemetry only on a clean read, and NEVER let a bad parse throw:
      // a clean exit with empty or malformed stdout is still a completed command,
      // so a `JSON.parse` SyntaxError must not reject `execute` and collapse the
      // whole invocation. Keep telemetry null on any failure so the scenario sees
      // the exit code (and the null) via `.data` and decides.
      let telemetry: ReadTelemetryRaw["telemetry"] = null;
      if (status === "completed" && result.exitCode === 0) {
        try {
          telemetry = JSON.parse(result.stdout) as ReadTelemetryRaw["telemetry"];
        } catch {
          telemetry = null;
        }
      }
      return { status, raw: { exitCode: result.exitCode, telemetry } as RawOf<A> };
    },
  };
};
```

Now the host module — the executor *type*, which never leaves your machine and so may import whatever it likes:

```ts
// executors/bench-supply.ts
import { defineExecutor } from "@sageox/attest";
import { z } from "zod";
import type {
  BenchSupplyConfig,
  ReadTelemetryAction,
  ReadTelemetryInput,
  SetOutputAction,
  SetOutputInput,
} from "./bench-supply-factory.js";

export const benchSupplyConfigSchema = z.strictObject({
  device: z.string().min(1).default("/dev/ttyUSB0"),
  binary: z.string().min(1).default("benchctl"),
  // 10s: comfortably above a healthy instrument's round trip, low enough that a
  // stalled one is cancelled while the run can still say why.
  defaultTimeoutMs: z.number().int().positive().default(10_000),
});

// Annotating the parsed defaults is what keeps the schema and the factory's
// BenchSupplyConfig in step across the module boundary: drop a field from one
// and this line stops compiling.
const defaults: BenchSupplyConfig = benchSupplyConfigSchema.parse({});

export const benchSupplyExecutor = defineExecutor({
  id: "bench-supply",
  defaults,
  configSchema: benchSupplyConfigSchema,
  evidence: {}, // nothing to capture beyond the subprocess transcript the session already records
  runtime: { module: "./executors/bench-supply-factory.js", exportName: "createBenchSupplyExecutor" },
  actions: {
    setOutput: (input: SetOutputInput): SetOutputAction => ({
      executor: "bench-supply",
      kind: "set-output",
      payload: input,
    }),
    readTelemetry: (input: ReadTelemetryInput = {}): ReadTelemetryAction => ({
      executor: "bench-supply",
      kind: "read-telemetry",
      payload: { channel: input.channel ?? null },
    }),
  },
});
```

Register it exactly like a built-in:

```ts
import { benchSupplyExecutor } from "./executors/bench-supply.js";

app.registerExecutor(benchSupplyExecutor, { device: "/dev/ttyUSB1" }); // override a default, optionally
```

And dispatch to it from a driver verb the same way [getting-started](getting-started.md) dispatches to `web` (see [`examples/scorekeeper/acceptance/drivers/web/scorekeeper.ts`](../../examples/scorekeeper/acceptance/drivers/web/scorekeeper.ts)) — by routing key, since a driver is bundled and so cannot import the host module the action constructors live in:

```ts
import type { VerbContext } from "@sageox/attest";
import type { ReadTelemetryAction, SetOutputAction } from "../../executors/bench-supply-factory.js";

async function chargeToFourVolts(ctx: VerbContext) {
  // Exactly the JSON `benchSupplyExecutor.actions.setOutput(...)` builds; the
  // action-type annotation is what makes `outcome.raw` below concrete.
  const setOutput: SetOutputAction = {
    executor: "bench-supply",
    kind: "set-output",
    payload: { voltage: 4.0, currentLimitAmps: 0.5, enabled: true },
  };
  await ctx.dispatch(setOutput);

  const readTelemetry: ReadTelemetryAction = {
    executor: "bench-supply",
    kind: "read-telemetry",
    payload: { channel: null },
  };
  const outcome = await ctx.dispatch(readTelemetry);
  return outcome.raw; // { exitCode, telemetry: { voltageVolts, currentAmps, temperatureCelsius } | null }
}
```

Because the executor reports `completed` for any terminal exit, the pass/fail decision lives in the scenario, not the executor. A `Then` step asserts on the data — `.data.exitCode == 0`, `.data.applied == true`, or `.data.telemetry.voltageVolts >= 3.9` — so an *expected* command failure is just another assertion, not an executor that swallowed the verdict.

Nothing here is special-cased — `bench-supply` is an executor with the same standing as `web`, `cli`, and `rest-api`. That's the whole point of the contract: writing an executor for hardware your team owns should feel exactly like writing one for a browser or an HTTP API.

## Failures with two causes

Some steps can fail for two unrelated reasons that share one symptom and have two different fixes. A message that names only one of them is worse than a vague one: it sends the reader confidently down the wrong path. The rule for every message an executor throws or emits as a diagnostic:

> **Name both causes, each with its own fix. When the executor cannot tell which one fired, put the harness misconfiguration first.**

Harness-first because that is the cause the reader will not suspect. A failure in a test run reads as a product failure by default — nobody's first thought on "no verification code arrived" is "my inbox credentials are wrong" — and a misconfigured harness that masquerades as a product bug costs a debugging session per reader.

### The example that made this a rule

A signup flow shows an emailed verification code. The harness read that code out of the recipient's mailbox through an inbox API, and when nothing came back it said so:

```text
completeEmailVerification: the verification screen is showing at https://app.example.test/verify
but no code arrived for persona-a@example.test within 10000ms.
```

Every reader took that at face value — the product never sent the email — and went looking at the mail pipeline. The inbox API had been answering `401 Unauthorized` the whole time: the harness's mailbox token was wrong, no code could *ever* have arrived, and the error swallowed that fact into "no code". It took a week to notice. The rewrite carries each path's own failure reason forward verbatim and says which fix belongs to which line:

```text
completeEmailVerification: the verification screen is showing at https://app.example.test/verify
and no code could be obtained after 45210ms for persona-a@example.test.
  mailbox (inbox API): 401 Unauthorized from https://mail.example.test/v1/messages
  dev endpoint (/api/dev/verification-code): returned no code in 10000ms (this route exists only
  when the app runs in development, so on a deployed environment it can never succeed).
If the mailbox line says no message arrived, the SEND is the bug — check the sending service's
outbound mail configuration. If it names a token or host error, this harness is misconfigured,
not the product.
```

Three things changed, and they are the mechanism to copy:

1. **Each path reports its own reason, verbatim.** The mailbox read's exception is not caught and collapsed into "no code"; its message rides into the final error. A misconfiguration (a 401, a wrong host) must never masquerade as "nothing happened".
2. **Each fallback gets its own budget.** The mailbox read can legitimately spend 45 seconds; sharing one deadline with the dev-endpoint poll would leave the fallback no time at all, and the message would then blame the wrong path.
3. **The fix is spelled out per cause.** The reader does not have to know that "token error" means "harness" — the message says so.

### Where the built-ins apply it

Read these as copy-me models when your executor has a symptom with two owners:

| Symptom | Cause the reader suspects | Cause they don't | Where |
|---|---|---|---|
| `cli` exit 127 | the binary is not installed | the action's `cwd` does not exist — Node reports both as the same `spawn ENOENT` | [`src/executors/cli.ts`](../../src/executors/cli.ts), the `attest.cli.command-result` message |
| `rest-api` `fetch failed` | nothing is listening at `baseUrl` | the host is missing from an armed `session.allowHosts` and fails at DNS inside the session | [`src/executors/rest.ts`](../../src/executors/rest.ts), `attest.rest.network-error` |
| `rest-api` timeout on an `http://` target | the endpoint is slow | plain HTTP under an armed allowlist hangs silently (the allowlist matches TLS SNI) | `rest.ts`, `attest.rest.timeout` |
| `rest-api` `{ fromEnv }` unresolved | the name was never declared | it was approved as a secret name, but the backend resolved no value for it | `rest.ts`, `attest.rest.unresolved-base-url` |
| any timeout | the per-call cap is too small | the verb's invocation budget fired, and raising the per-call cap changes nothing | the `cli` and `rest-api` timeout offenses |

Notice the last row: when the executor *can* tell the causes apart (`ctx.signal.aborted` says the invocation budget fired), it says which one. The rule is "name both when you cannot distinguish", not "always hedge" — wording a message that could be specific as a two-way guess is its own way of sending the reader astray.

### The checklist

Before an error message ships, ask of it:

- Can this symptom have a second cause with a different fix? Two owners — harness vs product, config vs environment — is the usual tell.
- Does the message name both, with the fix for each?
- If the executor cannot tell which fired, is the harness-side cause first?
- If it can tell, does it say so instead of hedging?
- Did an underlying error get swallowed into a generic phrase ("no result", "failed") on the way here? Carry it verbatim.

## Attaching your own evidence

An executor that already holds a picture or a log, such as a screenshot of a
native app or a device's state as JSON, attaches it with `resources.evidence`.
The file shows in the report's sub-action timeline beside the action that
returned it.

```ts
const shot = await resources.evidence.write("001-omarchy-menu", png, "png", {
  label: "after Super+Alt+Space",
  screen: { kind: "native", name: "omarchy-menu" },
});
return { status: "completed", raw: { opened: true }, evidence: shot ? [shot] : [] };
```

| Rule | Detail |
|---|---|
| Name | A lowercase slug (`001-omarchy-menu`), once per session. The file lands at `x/<executor-id>/<name>.<format>`; no path is handed out. |
| Format | `png`, `jpg`, `webp` (bytes, never masked, so keep secrets off the screen); `txt`, `log` (masked as text); `json`, `jsonl` (masked per value and key, and a field such as `"password": "…"` is masked as it would be in text; still parseable, and a number that is not a secret keeps the digits it was written with). |
| Masking | The session's whole set: every approved and plain env value, every value learned so far, and credential shapes. |
| `resources.secrets.learn(values)` | Adds a value your executor minted, such as a session token, to that set. Call it before anything can print the value. |
| `screen` | On a `png` only. `{ kind: "native", name }` places the screenshot in the published run map under `/<name>`; use a stable screen name, never user data. An action that also returns a screenshot of another screen, or of none, is left unplaced. |
| Result | The ref to return in `evidence`, or `undefined` when nothing landed (diagnostics off, an empty payload). A write the contract refuses throws. |

### Keep evidence small

Evidence is most of what a run leaves on disk. Attest stores identical files of
4 KB or more once per run, for your executor as well as the built-in ones, as
long as the bytes match exactly.

| Do | Why |
|---|---|
| Attach what `Page.captureScreenshot` or your tool returned, unchanged | Steps should not wait for compression. The run recompresses every PNG after its last scenario, yours included, with identical pixels. |
| Pass `optimizeForSpeed: true` when you call `Page.captureScreenshot` yourself | Same pixels, less waiting. The larger file is recompressed for you. |
| Keep timestamps, run ids and counters out of the picture and its metadata | One changed byte makes a second full copy. |
| Attach a picture when the screen may have changed, not on every poll | The cheapest screenshot is the one not taken. |
| Use `png` for screens | Only a `png` shows as an image in the report and can carry a `screen`. |
| Return large text once, in `raw` or in `evidence`, not in both | Each copy is stored. |
| Measure any new format on screenshots of real apps | Synthetic pages made WebP look 2 to 5 times smaller; on real ones the fast mode saved nothing. |

## Drawing a screen and reading program status

An executor that drives a terminal should leave a picture and report what the
program said about itself. Both come from the same code the built-ins use, so
masking and placement match `cli`, `tui` and `screen` exactly.

| Export | Use it to |
|---|---|
| `createScreenCapturer(resources, prefix)` | Draw a `ScreenPayload` (a terminal's text, with an optional status chip) with the session's browser and get back evidence and a page to place it. Captures land as `screen/<prefix>-001-tui.png`; `prefix` is a short slug such as `tui`. Pass `{ secrets }` as the third argument of a capture to mask values only that call knows, such as a per-call credential or the child's `OSC7577_TOKEN`. A capture can complete with `captured: false` and no evidence, in a dry run or a session with no evidence writer, so check `captured` before you use the result as evidence. Throws `MissingSessionResourceError` without a browser. |
| `ProgramStatusReader` | Feed it the raw bytes the program prints; it parses [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status) status and [OSC 7577](https://www.superlogical.com/rex/docs/build/program-resume) resume reports. |
| `programObservation`, `maskProgramObservation` | Return the reader's state as `raw.program`, and store a masked copy in evidence. |
| `matchesStatusWait`, `findProgramStatus` | Implement a `status: { state, kind?, id?, after? }` wait with the same meaning as `cli.waitFor`. |
| `newProgramResumeToken`, `PROGRAM_RESUME_TOKEN_ENV` | Give each child its own `OSC7577_TOKEN`, replacing one inherited from the host terminal. |

Return the program observation from your actions. A status may decide when a
wait ends, never whether a step passed: it is the program's own claim. A resume
command is recorded, never run.

A session has a browser to draw with only when something asks for one. Declare
`browser: "render"` on your `defineExecutor` so every session starts a
render-only one.

## Ship an executor as a package

Publish an executor to npm, and any project uses it with one install and one
`registerExecutor` line. Attest stages the package into every session and
imports it by name. No custom VM image is needed.

| You publish | The adopter does |
|---|---|
| A package whose `defineExecutor` names the package itself as `runtime.module` | `npm install --save-dev <your-package>` |
| The session factory as a named export of the package's main entry | `app.registerExecutor(yourExecutor)` in `attest.server.ts` |

Start from the [authoring checklist](../../skills/attest/references/executors.md);
the sections below explain each rule.

### `package.json`

```json
{
  "name": "@acme/attest-exec-serial",
  "version": "1.0.0",
  "type": "module",
  "keywords": ["attest-executor"],
  "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
  "files": ["dist"],
  "dependencies": { "zod": "^4.0.0" },
  "optionalDependencies": { "serialport": "^13.0.0" },
  "peerDependencies": { "@sageox/attest": ">=0.0.24" }
}
```

| Field | Rule |
|---|---|
| `peerDependencies` | `@sageox/attest`, never a dependency. In a session it resolves to the session runtime itself. |
| `dependencies` | Staged with the package. Keep them pure JavaScript: they run in a Linux guest. |
| `optionalDependencies` | Never staged, even when `dependencies` also names the package. Put native addons here and fall back without them. |
| `files` | What sessions receive, as npm would publish it. Credential and VCS files never ship. |
| `exports` | The factory is a named export of the root entry. Subpaths are not importable. |
| `name` | Use the recommended prefix: `@<scope>/attest-exec-<what-it-drives>`, such as `@acme/attest-exec-serial`. Never `attest-driver-`: a driver is a project's verb module. |
| `keywords` | Include `attest-executor`. It is how adopters find your package: the catalog links an npm search for it. |

<details><summary>Why dependencies must be pure JavaScript</summary>

- The Shuru backend runs sessions in a Linux microVM. A native addon your
  adopter built on a Mac cannot load there.
- So a native addon belongs in `optionalDependencies`, and the package must
  work without it. The built-in `tui` executor works this way: it loads
  `node-pty` when it can and falls back to the system `script(1)`.
- Attest copies the package and its `dependencies` closure from the adopter's
  install into the session, without type declarations, source maps or
  Markdown. The adopter's lockfile decides every version.

</details>

<details><summary>Which of your package's files reach a session</summary>

- **With `files`:** what npm would publish. That is the listed entries, plus
  `package.json`, `README*`, `LICENSE*` and the `main` and `exports` targets.
  A `!` entry removes what earlier entries added, an `exports` target
  included; the last matching entry wins.
- **Without `files`:** everything outside the package's own `node_modules`.
- **Never:** `.git`, `.hg`, `.svn`, `.env`, `.env.*`, `.npmrc`, `.yarnrc`,
  `.yarnrc.yml`, `.netrc`, `.pypirc`, `.aws` or `.ssh`, at any depth.
- **A symlink out of the package, or a dangling one,** is left out, and
  `attest exec` warns (`attest.executor-package.link-outside-package`). Make a
  file the session needs a real file of the package. A link `files` does not
  select is never followed.
- This matters most for a linked or workspace checkout, which is a working
  tree rather than a published tarball.

</details>

### The registration

```ts
import { defineExecutor } from "@sageox/attest";

export const serialExecutor = defineExecutor({
  id: "serial",
  defaults: { port: "/dev/ttyUSB0" },
  runtime: { module: "@acme/attest-exec-serial", exportName: "createSerialExecutor" },
  // Only if the factory draws screens with createScreenCapturer.
  browser: "render",
  actions: {},
});
```

`runtime.module` is the package's own name. When `attest exec` bundles a
project, it resolves that name from the project's `node_modules` and records
the installed version. The session imports exactly that version, or refuses to
boot.

<details><summary>What the version check refuses, and why</summary>

- **Not installed:** bundling fails and names the install command.
- **Another version staged:** the session refuses to boot, naming the package
  and both versions. A stale shared runtime can never serve the wrong code.
- **No package provenance:** a bare specifier in a manifest is never imported.
  Only a registration that names a package records the provenance the daemon
  checks.
- **Backend cannot stage packages:** `attest exec` refuses before any session,
  naming the packages and `capabilities.supportsExecutorPackages`. The Shuru
  backend stages them.

</details>

### The session factory

The factory may import `@sageox/attest` at runtime, unlike a project factory:
inside a session the name resolves to the runtime itself, so
`MissingSessionResourceError`, `createScreenCapturer` and the program status
reader are the daemon's own.

```ts
import { MissingSessionResourceError, createScreenCapturer } from "@sageox/attest";
import type { InteractionExecutor, SessionResources } from "@sageox/attest";

export function createSerialExecutor(
  config: { port: string },
  resources: SessionResources,
): InteractionExecutor<SerialAction> {
  let draw: ReturnType<typeof createScreenCapturer> | null = null;
  try {
    draw = createScreenCapturer(resources, "serial");
  } catch (error) {
    if (!(error instanceof MissingSessionResourceError)) throw error;
  }
  const port = openPort(config.port);
  return {
    id: "serial",
    async execute(action, ctx) {
      /* talk to the port; thread ctx.signal into every await */
    },
    // Release what the factory opened, even after a failed action.
    dispose: () => port.close(),
  };
}
```

| Rule | Why |
|---|---|
| Declare `browser: "render"` only if you draw | Every session of the adopter's project then launches Chromium, a few seconds each. |
| Implement `dispose()` | The daemon calls it in reverse registration order, on success and failure. |
| Mask what you write yourself | Evidence written through `resources.evidence` or `createScreenCapturer` is masked; raw text you return is not. |

<details><summary>What a render-only browser is</summary>

- Chromium launched only to draw. It never navigates, calls no model, and
  opens no network channel the session did not already have.
- A `web` action against it fails with `attest.web.render-only-browser`. Web
  steps in the run get the session a real browser instead.
- `screenExecutor` declares it. `cli` does not, so a project using `cli`'s
  `screen: true` registers `screenExecutor` to get the pictures.
- On a backend that cannot launch a browser, or under `--dry-run`, captures
  complete with `captured: false`.

</details>

### List it in the catalog

Two steps, so adopters can find it:

- **Tag it:** `"keywords": ["attest-executor"]` puts it in the catalog's npm
  search the day you publish.
- **List it:** open a pull request adding a row to the
  [community executors](runner-catalog.md#community-executor-packages) table:
  the package name, what it drives, and the platforms its dependencies load on.

## Driving something a microVM cannot hold

A Windows desktop, an iOS simulator or a phone on a cable lives on a real
machine, not in the Linux microVM. Run the session on that machine with
`hostSessionProvider`:

```ts
import { hostSessionProvider } from "@sageox/attest/backends/host";

app.useSessionProvider(
  hostSessionProvider({
    name: "pixel-9 (this machine)",
    async prepare({ sessionId }) {
      const device = await bootDevice("pixel-9"); // give every external call a timeout
      return {
        env: { DEVICE_ID: device.id },
        diagnostics: [{ severity: "info", code: "phone.device", message: `ran on ${device.name}` }],
        release: () => device.reset(),
      };
    },
  }),
);
```

It loads the bundle and installed executor packages, queues sessions for the
one device, masks secrets in errors, and cleans up. You write `prepare`.

| Know this | Why |
|---|---|
| **It is no sandbox** | Scenario code runs as you, with your network. Use a machine or runner you can throw away. |
| **No allowlist, no browser** | It says so in `capabilities`, so Attest refuses a project that needs either. One project has one backend, so it cannot mix in Shuru web sessions. |
| **One session at a time** by default | One screen, one pointer. A scenario with two personas is refused, not left waiting. Raise `maxSessions` only if the device has room. |

An executor package can wrap it, and export a provider with the device's own options.

## Reaching a device or service outside the session

Executors run inside the session's Linux microVM. A phone on a USB cable, a
bench instrument or a simulator on the host is out of reach. Talk to it through
a service on the host instead, over HTTPS.

| Rule | Why |
|---|---|
| Serve the device over **HTTPS with a resolvable hostname**, and list it in `session.allowHosts` | The allowlist matches the TLS server name. Plain HTTP under an armed allowlist hangs silently. |
| Use a name **public DNS can resolve** (a DNS record or a Tailscale name), not `*.local` or an IP | The guest resolves names through public DNS, so mDNS names never resolve. An IP address sends no server name, which only `allowAllHosts` admits. |
| Pass the service's token as an **approved secret**, resolved with `{ fromEnv }` | It reaches the session as a placeholder the backend's proxy swaps for the real value on the wire. The value never enters the VM. |
| **Don't pin the certificate** of a host that receives an approved secret | The proxy terminates TLS for that host to swap the secret in, so the session sees the proxy's certificate and a pin never matches. |
| **Never auto-retry** an action whose effect is uncertain | A tap or a sent message that timed out may have landed. Fail with the device's own delivery state and let the scenario decide. |

Three pieces make the token work. Without the first two the session refuses
to start or the service gets an unresolved value; without the third the
factory never sees it.

```ts
// attest.server.ts (the adopter's project)
const app = createAttestApp({
  // ...project, compiler, personas...
  session: {
    env: { DEVICE_URL: "https://device-host.example.com/mcp" },
    secretNames: ["DEVICE_TOKEN"], // 1. declare the approved name
    allowHosts: ["device-host.example.com"],
  },
});
app.useSessionProvider(
  shuruProvider({
    // 2. bind it to the one host that may receive it
    secrets: { DEVICE_TOKEN: { env: "DEVICE_TOKEN", hosts: ["device-host.example.com"] } },
  }),
);
```

```ts
// 3. the package's session factory: a custom executor resolves `{ fromEnv }`
// itself, from the session's approved env, never the host's process.env.
const token = resources.env[config.token.fromEnv];
if (token === undefined) {
  // name both causes: not declared in secretNames, or declared but unset on the host
}
```

<details><summary>Images from a device</summary>

Attach the device's own picture with the evidence writer. It lands on the step
in the report, filed as a native screen:

```ts
const image = await device.screenshot(); // PNG bytes
const ref = await resources.evidence.write(`after-tap-${++shots}`, image, "png", {
  label: "After the tap",
  screen: { kind: "native", name: "home" },
});
```

- Return it in the outcome: `evidence: ref ? [ref] : []`. It is `undefined` when
  the run keeps no diagnostics.
- A name works once per session, hence the counter (`let shots = 0` in the
  factory).
- **Pixels are never masked.** Use a test account and a device with nothing
  personal on it.

</details>

<details><summary>Worked case: a real iPhone through iphone-control</summary>

- iphone-control runs on the Mac with the phone attached and serves MCP at
  `/mcp` over HTTPS, behind a bearer token, with a self-signed certificate.
- The executor package is a small MCP-over-HTTP client in the session: zod is
  its only runtime dependency, because every dependency is staged into every
  session.
- Its failures name both causes, for example "the Mac's viewer is not
  running" and "its host is missing from `session.allowHosts`".

</details>

## Testing an executor package

Prove the package from the inside out, cheapest first.

| Layer | What it proves |
|---|---|
| **Unit, with a fake service** in-process (`node:http`/`node:https`) | Request shape, auth header, response framing, errors. Cover every response format the real service uses. |
| **Red-first for each guarantee** | Break it, watch the test fail, restore it. A test nobody watched fail may not be able to. |
| **Packed tarball in a fresh project**, then `attest exec` | The package stages and binds in a real session. Without the device, expect the package's own "unreachable" diagnostic: it proves your code ran in the VM. |
| **Read-only smoke against the real device**, from the host | The real service and your client agree. Call only a status-style tool, and print pass or fail, never screen content. |

Guarantees worth a red-first test each:

- The token is sent on every request.
- The token never appears in any outcome, diagnostic or run file.
- A service error fails the step with a diagnostic.
- An uncertain action is not retried.
- An unreachable host names both causes.

<details><summary>Small traps</summary>

- **A payload key named `then`** can trigger a lint warning, but `await` treats
  the object as a thenable only if that value is callable. A JSON data field
  named `then` is safe.
- **Text the service localizes** (status lines, error text) breaks parsers in
  other locales. Prefer structured fields, and test every language you parse.
- **A personal device leaks personal data** into evidence. Test on a dedicated
  device, and keep real-device output out of anything you publish.

</details>

## Where to take it from here

- **[Executor catalog](runner-catalog.md)**: what ships with Attest, and where to list yours. A serial-instrument executor, a message-queue executor, a mobile-driver executor: if it's useful to you, it's probably useful to someone else.
- **[Web actions](web-actions.md)**: the built-in web executor's actions, as a model of a large action set and of what each result should and should not claim.
- Read a second built-in end to end once this one clicks. `rest.ts` in particular shows the "no shared resource" shape this guide's example didn't need, and `cli.ts` shows a resource that owns [processes across dispatch calls](live-cli-processes.md).
- Questions or a design that doesn't fit the pattern above? Open an issue; see [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Web actions

The reference for the built-in web executor's actions used to be the second half
of this page. It is now [Web actions](web-actions.md):

- <a id="wait-for-browser-readiness"></a>[Wait for browser readiness](web-actions.md#wait-for-browser-readiness)
- <a id="wait-for-a-live-url"></a>[Wait for a live URL](web-actions.md#wait-for-a-live-url)
- <a id="select-a-declared-file-in-the-browser"></a>[Select a declared file in the browser](web-actions.md#select-a-declared-file-in-the-browser)
- <a id="inspect-exact-browser-facts"></a>[Inspect exact browser facts](web-actions.md#inspect-exact-browser-facts)
- <a id="did-the-page-open-a-dialog"></a>[Did the page open a dialog?](web-actions.md#did-the-page-open-a-dialog)
- <a id="press-a-key"></a>[Press a key](web-actions.md#press-a-key)
- <a id="what-answered-a-navigation"></a>[What answered a navigation](web-actions.md#what-answered-a-navigation)
- <a id="what-a-click-sent"></a>[What a click sent](web-actions.md#what-a-click-sent)
- <a id="what-the-browser-refused"></a>[What the browser refused](web-actions.md#what-the-browser-refused)
- <a id="deterministic-click-and-fill"></a>[Deterministic click and fill](web-actions.md#deterministic-click-and-fill)
- <a id="the-status-of-the-response-a-click-caused"></a>[The status of the response a click caused](web-actions.md#the-status-of-the-response-a-click-caused)
