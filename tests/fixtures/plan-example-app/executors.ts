import { type InteractionAction, defineExecutor } from "../../../src/index.js";

// Fixture executor types defined with the public `defineExecutor`. The runtime
// factory locations are placeholders: the fixture type-checks and finalizes but
// never provisions a session.

type WebGoto = InteractionAction<"web", "goto", { path: string }, { url: string }>;
type WebAct = InteractionAction<
  "web",
  "act",
  { action: string; args: JsonRecord },
  { done: boolean }
>;
type WebExtract = InteractionAction<
  "web",
  "extract",
  { role: string; name: string },
  { visible: boolean }
>;
type JsonRecord = { [key: string]: string | number | boolean };

/** The action union the tracer's fake web instance executes (tests/tracer.test.ts). */
export type WebAction = WebGoto | WebAct | WebExtract;

export const webExecutor = defineExecutor({
  id: "web",
  defaults: { cache: { root: ".attest/cache/web" } },
  evidence: { onFailure: ["screenshot", "dom"] },
  runtime: { module: "attest-fixture:web-executor", exportName: "createWebExecutor" },
  actions: {
    goto: (path: string): WebGoto => ({ executor: "web", kind: "goto", payload: { path } }),
    act: (action: string, args: JsonRecord): WebAct => ({
      executor: "web",
      kind: "act",
      payload: { action, args },
    }),
    extract: (target: { role: string; name: string }): WebExtract => ({
      executor: "web",
      kind: "extract",
      payload: target,
    }),
  },
});

type CliRun = InteractionAction<
  "cli",
  "run",
  { command: string; args: string[] },
  { code: number }
>;

export const cliExecutor = defineExecutor({
  id: "cli",
  defaults: {},
  evidence: { after: ["stdout"] },
  runtime: { module: "attest-fixture:cli-executor", exportName: "createCliExecutor" },
  actions: {
    run: (command: string, args: string[]): CliRun => ({
      executor: "cli",
      kind: "run",
      payload: { command, args },
    }),
  },
});

type RestCall = InteractionAction<
  "rest-api",
  "call",
  { method: string; path: string },
  { status: number }
>;

export const restApiExecutor = defineExecutor({
  id: "rest-api",
  defaults: { baseUrl: { fromEnv: "BDD_BASE_URL" } },
  evidence: {},
  runtime: { module: "attest-fixture:rest-executor", exportName: "createRestExecutor" },
  actions: {
    call: (method: string, path: string): RestCall => ({
      executor: "rest-api",
      kind: "call",
      payload: { method, path },
    }),
  },
});

type TuiType = InteractionAction<"tui", "type", { text: string }, { screen: string }>;
type TuiPress = InteractionAction<"tui", "press", { key: string }, { screen: string }>;
type TuiWait = InteractionAction<"tui", "waitForText", { text: string }, { matched: boolean }>;

export const claudeCodeTuiExecutor = defineExecutor({
  id: "tui",
  defaults: { command: "claude" },
  evidence: { after: ["terminal-screen"] },
  runtime: { module: "attest-fixture:tui-executor", exportName: "createTuiExecutor" },
  actions: {
    type: (text: string): TuiType => ({ executor: "tui", kind: "type", payload: { text } }),
    press: (key: string): TuiPress => ({ executor: "tui", kind: "press", payload: { key } }),
    waitForText: (text: string): TuiWait => ({
      executor: "tui",
      kind: "waitForText",
      payload: { text },
    }),
  },
});
