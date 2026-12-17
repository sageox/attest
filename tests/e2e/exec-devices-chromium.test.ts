import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  driverHandleFor,
  initScenarioPage,
  stagehandOptionsFor,
} from "../../src/backends/shuru/guest/stagehand-launch.js";
import { compileCommand, execCommand } from "../../src/cli/commands.js";
import { execSummarySchema } from "../../src/cli/exec-summary.js";
import type { DeviceProfileName } from "../../src/contracts/device-profile.js";
import { parseRunReport } from "../../src/contracts/report.js";

// The whole path with a real Chromium per device: browser.runOn expands the
// scenario, the web executor records each page's controls, exec compares the
// two instances and the uncovered-control gate fails the run (ADR-009 D5-D7).
// The only stand-in is the session provider, which launches Chromium on this
// host the way the Shuru guest does (the fixture backend cannot launch one).

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const webFixture = fileURLToPath(new URL("../fixtures/cli-web-app/", import.meta.url));

// Desktop shows Delete and no Reason field. Under 700px (the phone profile)
// Delete is gone, a Menu button appears and so does a Reason field.
const HOME = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Home</title><main><a href="/list">Lists</a></main>`;
const LIST = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>List</title>
<style>
  #menu, #reason-form { display: none; }
  @media (max-width: 700px) { #delete { display: none; } #menu, #reason-form { display: block; } }
</style>
<main>
  <button id="delete" type="button">Delete</button>
  <button id="menu" type="button">Menu</button>
  <form id="reason-form" action="/delete" method="post"><label>Reason <input name="reason"></label></form>
</main>`;

const NAV_DRIVER = `import type { VerbContext, WebClickAction, WebGotoAction } from "@sageox/attest";

async function goto(ctx: VerbContext, path: string): Promise<void> {
  const action: WebGotoAction = {
    executor: "web",
    kind: "goto",
    payload: { path: new URL(path, ctx.session.baseUrl).href, timeoutMs: null, label: path },
  };
  if ((await ctx.dispatch(action)).status !== "completed") throw new Error("goto " + path);
}

async function click(ctx: VerbContext, selector: string): Promise<void> {
  const action: WebClickAction = {
    executor: "web",
    kind: "click",
    payload: { selector, label: selector, timeoutMs: null },
  };
  if ((await ctx.dispatch(action)).status !== "completed") throw new Error("click " + selector);
}

export const verbs = {
  async home(ctx: VerbContext) {
    await goto(ctx, "/");
    return { opened: true };
  },
  // A path per device: the phone has no Delete to click, only the Menu.
  list: {
    async desktop(ctx: VerbContext) {
      await goto(ctx, "/list");
      await click(ctx, "#delete");
      return { opened: true };
    },
    async phone(ctx: VerbContext) {
      await goto(ctx, "/list");
      await click(ctx, "#menu");
      return { opened: true };
    },
  },
};
`;

const action = (id: string, phrase: string, verb: string): string => `---
doc-audience: human
status: validated
aliases:
  primary:
    - "{persona} ${phrase}"
---

# Business Action: ${id}

\`\`\`yaml runspec=primary
version: 2
source:
  kind: action
  id: ${id}
operations:
  - call:
      surface: web
      module: nav
      verb: ${verb}
    assert:
      - expr: ".data.opened == true"
        check: the page opened
\`\`\`
`;

const FEATURE = `Feature: Lists

  Scenario: Casey reviews the list
    When Casey opens the home page
    And Casey opens the list
`;

const APP = `import { createAttestApp, webExecutor, webSurface } from "@sageox/attest";
import { createTestBackend } from "./test-backend.js";

const app = createAttestApp({
  project: {
    name: "device-chromium-fixture",
    acceptanceRoot: new URL("./acceptance/", import.meta.url),
    features: "features/**/*.feature",
    businessActions: "business-actions/**/*.md",
    verifications: "verifications/**/*.md",
    compiledRoot: "compiled",
  },
  compiler: {
    excludedTags: [],
    phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
    ambiguity: "fail",
    requireFreshBeforeExpand: true,
    runSpecVersion: 2,
  },
  personas: "personas.md",
  evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
});
const web = app.registerSurface(webSurface);
app.registerDrivers({ surface: web, root: new URL("./acceptance/drivers/web/", import.meta.url) });
app.registerExecutor(webExecutor, { browser: { runOn: ["desktop", "phone"] } });
app.useSessionProvider(createTestBackend());
export default app;
`;

type LaunchedBrowser = {
  page: unknown;
  filesystem: "shared";
  close(): Promise<void>;
};

/** What the Shuru guest does at launch, on this machine's Chromium and with no model. */
async function launchOnHost(device: DeviceProfileName | undefined): Promise<LaunchedBrowser> {
  const config = { headless: true, ...(device !== undefined ? { device } : {}) };
  const options = stagehandOptionsFor(config);
  const stagehand = new Stagehand({
    ...options,
    localBrowserLaunchOptions: {
      ...options.localBrowserLaunchOptions,
      executablePath: chromium.executablePath(),
    },
  });
  const page = await initScenarioPage(stagehand, config);
  const handle = driverHandleFor(stagehand, page, {
    modelConfigured: false,
    ...(device !== undefined ? { device } : {}),
    inventory: true,
  });
  await handle.ready;
  return {
    page: handle,
    filesystem: "shared",
    close: async () => {
      handle.dispose();
      await stagehand.close();
    },
  };
}

/** The fixture backend with a real-browser launcher and the session's device wired in. */
function withHostBrowser(backend: string): string {
  const patched = backend
    .replace("supportsRealBrowser: false", "supportsRealBrowser: true")
    .replace(
      "      resolveSecret,\n    });",
      [
        "      resolveSecret,",
        "      baseUrl: spec.baseUrl,",
        "      ...(spec.device !== undefined ? { device: spec.device } : {}),",
        "      launchBrowser: () => (globalThis as any).__attestLaunchOnHost(spec.device),",
        "    });",
      ].join("\n"),
    );
  if (patched === backend || !patched.includes("__attestLaunchOnHost")) {
    throw new Error("the fixture backend changed: update withHostBrowser");
  }
  return patched;
}

describe.skipIf(!enabled)("exec on two devices: real Chromium end to end", () => {
  let server: ReturnType<typeof createServer>;
  let origin: string;
  let stageRoot: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      res.setHeader("content-type", "text/html");
      res.end(path === "/list" ? LIST : HOME);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    origin = `http://127.0.0.1:${address.port}/`;
    (globalThis as Record<string, unknown>).__attestLaunchOnHost = launchOnHost;
    stageRoot = mkdtempSync(join(tmpdir(), "attest-device-chromium-"));
  });

  afterAll(async () => {
    (globalThis as Record<string, unknown>).__attestLaunchOnHost = undefined;
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (stageRoot) rmSync(stageRoot, { recursive: true, force: true });
  });

  function stage(): string {
    const dir = join(stageRoot, "project");
    cpSync(webFixture, dir, { recursive: true });
    mkdirSync(join(dir, "node_modules", "@sageox"), { recursive: true });
    symlinkSync(repoRoot, join(dir, "node_modules", "@sageox", "attest"), "dir");
    rmSync(join(dir, "executors"), { recursive: true, force: true });
    const backend = join(dir, "test-backend.ts");
    writeFileSync(backend, withHostBrowser(readFileSync(backend, "utf8")));
    writeFileSync(join(dir, "attest.server.ts"), APP);
    const acceptance = join(dir, "acceptance");
    writeFileSync(join(acceptance, "drivers", "web", "nav.ts"), NAV_DRIVER);
    writeFileSync(
      join(acceptance, "business-actions", "open-home.md"),
      action("open-home", "opens the home page", "home"),
    );
    writeFileSync(
      join(acceptance, "business-actions", "open-list.md"),
      action("open-list", "opens the list", "list"),
    );
    writeFileSync(join(acceptance, "features", "browse.feature"), FEATURE);
    return dir;
  }

  it("splitsTheListStepAndFailsTheGateNamingThePhoneReasonField", async () => {
    const dir = stage();
    const compileErrors: string[] = [];
    const compiled = await compileCommand({
      cwd: dir,
      vars: {},
      dryRun: false,
      stdout: () => {},
      stderr: (text) => compileErrors.push(text),
    });
    expect(compileErrors.join("")).toBe("");
    expect(compiled).toBe(0);

    const out: string[] = [];
    const err: string[] = [];
    const code = await execCommand({
      cwd: dir,
      vars: {},
      baseUrl: origin,
      dryRun: false,
      json: true,
      quiet: true,
      serve: false,
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    });
    const last = out.join("").trim().split("\n").at(-1) ?? "";
    const summary = execSummarySchema.parse(JSON.parse(last));
    const reportPath = summary.reportPath;
    expect(reportPath !== undefined && existsSync(reportPath)).toBe(true);
    const report = parseRunReport(JSON.parse(readFileSync(reportPath ?? "", "utf8")));

    // both instances passed; the gate alone fails the run
    expect(summary.counts).toEqual({ passed: 2, failed: 0, unknown: 0, skipped: 0 });
    expect(code).toBe(4);
    expect(summary.exitCode).toBe(4);

    // D6: the home step is uniform so only the list step (ordinal 1) lists differences
    const [comparison] = report.devices?.comparisons ?? [];
    expect(report.devices?.comparisons).toHaveLength(1);
    expect(comparison).toMatchObject({
      verdict: "splits",
      splitAt: 1,
      devices: ["desktop", "phone"],
    });
    expect(comparison?.steps.map((step) => step.stepOrdinal)).toEqual([1]);
    const differences = comparison?.steps[0]?.controls.map(
      (d) => `${d.on.join("+")} ${d.control.role} ${d.control.name}`,
    );
    expect(differences).toEqual(
      expect.arrayContaining([
        "desktop button Delete",
        "phone button Menu",
        "phone textbox Reason",
      ]),
    );

    // D7: Delete and Menu are clicked on the device that shows them; Reason never is
    expect(report.devices?.gate).toMatchObject({
      status: "failed",
      uncovered: [
        { device: "phone", page: "/list", role: "textbox", name: "Reason", lackingOn: ["desktop"] },
      ],
    });
    expect(report.diagnostics.map((d) => [d.severity, d.code])).toEqual([
      ["error", "attest.device.uncovered-control"],
    ]);
    expect(err.join("")).toContain("device gate: failed");
  }, 180_000);
});
