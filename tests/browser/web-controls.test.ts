import { mkdtemp, rm } from "node:fs/promises";
import { type IncomingMessage, type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  driverHandleFor,
  initScenarioPage,
  stagehandOptionsFor,
} from "../../src/backends/shuru/guest/stagehand-launch.js";
import { type ControlCapture, controlCaptureSchema } from "../../src/contracts/inventory.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { createWebExecutor, webExecutor } from "../../src/executors/web.js";
import { createBrowserResource } from "../../src/runtime/resources.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

const LIST_ID = "7f3e4c2a-1b0d-4e6f-9a8b-0c1d2e3f4a5b";
const SECRET = "hunter2-SECRET";

const PAGES: Record<string, string> = {
  // Every field carries a secret value somewhere a naive collector would read it.
  [`/lists/${LIST_ID}`]: `<!doctype html><title>List</title><body>
    <header><nav aria-label="Primary"><a href="/home">Home</a></nav></header>
    <main>
      <form action="/lists/${LIST_ID}/delete" method="post">
        <label>Reason <input name="reason" required value="${SECRET}"></label>
        <label>Note <textarea name="note">${SECRET}</textarea></label>
        <label>Pick <select name="pick"><option>other</option><option selected>${SECRET}</option></select></label>
        <span id="cap">Caption</span><input name="cap" aria-labelledby="cap" value="${SECRET}">
        <div role="textbox" aria-label="Rich" contenteditable="true">${SECRET}</div>
        <button type="submit">Delete</button>
      </form>
      <button>Edit</button><button>Edit</button>
    </main></body>`,
  "/links": `<!doctype html><title>Links</title><body><main>
      <a href="/lists/${LIST_ID}">Open list</a>
      <input id="t" aria-label="Typed">
      <button id="forge">Forge</button>
      <script>
        document.getElementById("forge").addEventListener("click", function () {
          document.getElementById("t").dispatchEvent(new Event("input", { bubbles: true }));
        });
      </script>
    </main></body>`,
  "/nav-menu": `<!doctype html><title>Nav</title><body>
    <header><nav aria-label="Primary"><div role="menu" aria-label="Account">
      <button role="menuitem">Sign out</button>
    </div></nav></header><main><button>Body action</button></main></body>`,
  "/login": `<!doctype html><title>Login</title><body><main>
      <form action="/session" method="post">
        <label>Email <input name="email" type="email"></label>
        <label>Token <input name="token_${"a1".repeat(10)}"></label>
        <button type="submit">Sign in</button>
      </form></main></body>`,
};

function listen(
  posts: { path: string; body: string }[],
): Promise<{ server: Server; origin: string }> {
  const server = createServer((req: IncomingMessage, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        posts.push({ path, body: Buffer.concat(chunks).toString("utf8") });
        res.setHeader("content-type", "text/html");
        res.end("<!doctype html><title>Done</title><main><a href='/links'>Back</a></main>");
      });
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(PAGES[path] ?? "<!doctype html><title>x</title>");
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("server did not bind");
      resolve({ server, origin: `http://127.0.0.1:${address.port}` });
    }),
  );
}

function leaves(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(leaves);
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(leaves);
  return [];
}

describe.skipIf(!enabled)("control inventory — real Stagehand and Chromium", () => {
  let stagehand: Stagehand;
  let root: string;
  let app: { server: Server; origin: string };
  const posts: { path: string; body: string }[] = [];
  let withRunOn: Awaited<ReturnType<typeof createWebExecutor>>;
  let withoutRunOn: Awaited<ReturnType<typeof createWebExecutor>>;
  const ctx = () => ({ signal: new AbortController().signal });

  async function controlsOf(
    run: Promise<{ subAction?: { controls?: unknown } }>,
  ): Promise<ControlCapture> {
    const outcome = await run;
    // The strict contract parse: no extra key, no wrong shape.
    return controlCaptureSchema.parse(outcome.subAction?.controls);
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "attest-web-controls-"));
    app = await listen(posts);
    const config = { model: "openai/gpt-4.1", headless: true, device: "phone" as const };
    const options = stagehandOptionsFor(config);
    stagehand = new Stagehand({
      ...options,
      model: { modelName: "openai/gpt-4.1", apiKey: "synthetic-unused" },
      localBrowserLaunchOptions: {
        ...options.localBrowserLaunchOptions,
        executablePath: chromium.executablePath(),
      },
    });
    const page = await initScenarioPage(stagehand, config);
    const driver = driverHandleFor(stagehand, page, {
      device: "phone",
      inventory: true,
    });
    await driver.ready;
    const browser = await createBrowserResource(
      async () => ({ page: driver, filesystem: "shared", close: async () => stagehand.close() }),
      { artifactsDir: root },
    );
    const resources = createFixedSessionResources({ browser: browser.resource });
    withRunOn = await createWebExecutor(
      { ...webExecutor.defaults, browser: { runOn: ["phone"] } },
      resources,
    );
    withoutRunOn = await createWebExecutor(webExecutor.defaults, resources);
  }, 60_000);

  afterAll(async () => {
    await withRunOn?.dispose?.();
    await stagehand?.close();
    app?.server.closeAllConnections();
    if (app) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("offersTheFormFieldWithItsFactsAndNeverItsValue", async () => {
    const controls = await controlsOf(
      withRunOn.execute(webExecutor.actions.goto(`${app.origin}/lists/${LIST_ID}`), ctx()),
    );
    expect(controls.device).toBe("phone");
    expect(controls.offered).toContainEqual({
      page: "/lists/:id",
      container: "form /lists/:id/delete",
      role: "textbox",
      name: "Reason",
      field: { type: "text", required: true, key: "reason" },
    });
    // select, textarea, a field named by aria-labelledby, a contenteditable: none reads its content
    expect(controls.offered?.map((c) => `${c.role} ${c.name}`)).toEqual(
      expect.arrayContaining(["textbox Note", "combobox Pick", "textbox Caption", "textbox Rich"]),
    );
    for (const leaf of leaves(controls)) expect(leaf).not.toContain("SECRET");
    expect(leaves(controls)).not.toContain(SECRET);
  }, 30_000);

  it("marksTwoIdenticalControlsAsACountNotTwoEntries", async () => {
    const controls = await controlsOf(
      withRunOn.execute(webExecutor.actions.goto(`${app.origin}/lists/${LIST_ID}`), ctx()),
    );
    const edits = controls.offered?.filter((c) => c.role === "button" && c.name === "Edit");
    expect(edits).toEqual([
      { page: "/lists/:id", container: "main", role: "button", name: "Edit", count: 2 },
    ]);
  }, 30_000);

  it("treatsTheResponsiveNavAsChromeSharedAcrossPages", async () => {
    const controls = await controlsOf(
      withRunOn.execute(webExecutor.actions.goto(`${app.origin}/lists/${LIST_ID}`), ctx()),
    );
    expect(controls.offered).toContainEqual({
      page: "*",
      container: 'navigation "Primary"',
      role: "link",
      name: "Home",
    });
  }, 30_000);

  it("keepsAMenuNestedInNavAsChromeEvenThoughTheMenuIsItsContainer", async () => {
    const controls = await controlsOf(
      withRunOn.execute(webExecutor.actions.goto(`${app.origin}/nav-menu`), ctx()),
    );
    expect(controls.offered).toContainEqual({
      page: "*",
      container: 'menu "Account"',
      role: "menuitem",
      name: "Sign out",
    });
    expect(controls.offered).toContainEqual({
      page: "/nav-menu",
      container: "main",
      role: "button",
      name: "Body action",
    });
  }, 30_000);

  it("recordsAUseThatNavigatesAndIgnoresAPageScriptsOwnEvent", async () => {
    await withRunOn.execute(webExecutor.actions.goto(`${app.origin}/links`), ctx());
    // A script-dispatched `input` event is untrusted: it must not count as the driver typing.
    const forged = await controlsOf(withRunOn.execute(webExecutor.actions.click("#forge"), ctx()));
    expect(forged.used.map((u) => `${u.via} ${u.name}`)).toEqual(["click Forge"]);
    // A click that unloads the document still reaches the guest before it goes.
    const navigated = await controlsOf(withRunOn.execute(webExecutor.actions.click("a"), ctx()));
    expect(navigated.used).toEqual([
      { page: "/links", container: "main", role: "link", name: "Open list", via: "click" },
    ]);
    // The next page's offered controls are read in the same action.
    expect(navigated.offered?.some((c) => c.name === "Reason")).toBe(true);
  }, 30_000);

  it("sendsOnlyFieldNamesAndTemplatesIdLikeOnes", async () => {
    await withRunOn.execute(webExecutor.actions.goto(`${app.origin}/login`), ctx());
    await withRunOn.execute(
      webExecutor.actions.fill("input[name=email]", "someone@example.test"),
      ctx(),
    );
    const submitted = await controlsOf(
      withRunOn.execute(webExecutor.actions.click("button"), ctx()),
    );
    expect(submitted.sent).toContainEqual({
      kind: "form",
      method: "POST",
      path: "/session",
      keys: ["email", "token_:id"],
    });
    expect(submitted.used.map((u) => `${u.via} ${u.name}`)).toContain("submit Sign in");
    expect(posts.at(-1)?.path).toBe("/session");
    for (const leaf of leaves(submitted)) expect(leaf).not.toContain("someone@example.test");
  }, 30_000);

  it("attachesNothingWhenTheSuiteDoesNotRunPerDevice", async () => {
    const outcome = await withoutRunOn.execute(
      webExecutor.actions.goto(`${app.origin}/lists/${LIST_ID}`),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.subAction?.controls).toBeUndefined();
    expect(Object.keys(outcome.subAction ?? {})).not.toContain("controls");
  }, 30_000);
});
