import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stagehand } from "@browserbasehq/stagehand";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { driverHandleFor } from "../../src/backends/shuru/guest/stagehand-launch.js";
import { diagnosticSchema } from "../../src/contracts/diagnostic.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { createWebExecutor, webExecutor } from "../../src/executors/web.js";
import { createSecretRedactor } from "../../src/runtime/redaction.js";
import { createBrowserResource } from "../../src/runtime/resources.js";
import { headlessLauncher, launchChromium } from "../backends/shuru/chromium-gate.js";

const rawSchema = z.strictObject({
  satisfied: z.boolean(),
  url: z.string(),
  waitedMs: z.number().nonnegative(),
});
const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";
type TargetKind = "iframe" | "tab" | "popup";

// CDP and screenshot latency vary with concurrent browser suites. These are
// operation budgets, never assertions about how fast a healthy machine is.
const ACTION_BUDGET_MS = 10_000;
const NEGATIVE_BUDGET_MS = 500;
// Twice the slowest crash event seen where the fault works (about 5 s).
const CRASH_EVENT_BUDGET_MS = 10_000;
describe.skipIf(!enabled)(
  "waitForURL — live leased main frame in real Stagehand and Chromium",
  { timeout: 30_000 },
  () => {
    let server: ReturnType<typeof createServer>;
    let baseUrl: string;
    let stagehand: Stagehand;
    let page: ReturnType<Stagehand["context"]["pages"]>[number];
    let driver: ReturnType<typeof driverHandleFor>;
    let executor: Awaited<ReturnType<typeof createWebExecutor>>;
    let root: string;
    let skipReason: string | undefined;
    const otherPages: (typeof page)[] = [];
    const ctx = () => ({ signal: new AbortController().signal });
    const waitFor = (url: string, timeoutMs = ACTION_BUDGET_MS) =>
      executor.execute(webExecutor.actions.waitForURL(url, { timeoutMs }), ctx());

    // Observe the real browser read without substituting its answer. This
    // barrier puts navigation after a known nonmatch without duration sleeps.
    function nextObservation() {
      const evaluate = driver.page.evaluate;
      let resolve = (_value: unknown) => {};
      const observed = new Promise<unknown>((done) => {
        resolve = done;
      });
      driver.page.evaluate = async (expression) => {
        const value = await evaluate(expression);
        driver.page.evaluate = evaluate;
        resolve(value);
        return value;
      };
      return observed;
    }

    beforeAll(async () => {
      // Let the shared gate try both installed distributions and classify
      // missing binaries. Close its discovery browser before Stagehand owns
      // the actual session; an installed browser crash still fails the suite.
      // Chromium exposes its resolved executable only for automated launches.
      const available = await launchChromium(headlessLauncher(["--enable-automation"]));
      if ("skip" in available) {
        skipReason = available.skip;
        console.warn(skipReason);
        return;
      }
      let executablePath: string;
      try {
        const session = await available.browser.newBrowserCDPSession();
        const command = z
          .strictObject({ arguments: z.array(z.string()).min(1) })
          .parse(await session.send("Browser.getBrowserCommandLine"));
        executablePath = command.arguments[0];
      } finally {
        await available.browser.close();
      }
      server = createServer((req, res) => {
        if (req.url === "/redirect-one" || req.url === "/redirect-two") {
          res.writeHead(302, {
            location: req.url === "/redirect-one" ? "/redirect-two" : "/destination",
          });
          res.end();
          return;
        }
        if (req.url === "/no-content") {
          // A 204 navigation leaves the document alive at its OLD URL, while
          // Stagehand 3.3 caches the requested URL after Page.navigate returns.
          res.writeHead(204);
          res.end();
          return;
        }
        res.setHeader("content-type", "text/html");
        // An inline icon: full Chromium otherwise fetches /favicon.ico after
        // load, a request no case here is about.
        res.end(`<!doctype html><title>URL fixture</title><link rel="icon" href="data:,"><main>
          <h1>URL condition fixture</h1><p id="ready">not ready</p>
          <p>synthetic-declared-secret</p></main>
          <script>
            window.appReady = false;
            window.opener?.postMessage({urlReady: location.href}, location.origin);
          </script>`);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("URL fixture did not bind");
      baseUrl = `http://127.0.0.1:${address.port}`;
      stagehand = new Stagehand({
        env: "LOCAL",
        model: { modelName: "openai/gpt-4.1", apiKey: "synthetic-unused" },
        disableAPI: true,
        disablePino: true,
        verbose: 0,
        localBrowserLaunchOptions: { executablePath, headless: true },
      });
      await stagehand.init();
    }, 60_000);

    beforeEach(async (context) => {
      if (skipReason) context.skip();
      root = await mkdtemp(join(tmpdir(), "attest-web-url-"));
      page = await stagehand.context.newPage();
      driver = driverHandleFor(stagehand, page);
      await driver.ready;
      const leasedPage = page;
      const leasedDriver = driver;
      const browser = await createBrowserResource(
        async () => ({
          page: leasedDriver,
          close: async () => {
            leasedDriver.dispose();
            await leasedPage.close();
          },
        }),
        { artifactsDir: root, redactText: createSecretRedactor(["synthetic-declared-secret"]) },
      );
      executor = await createWebExecutor(
        { ...webExecutor.defaults, evidence: { dom: true } },
        createFixedSessionResources({ browser: browser.resource }),
      );
      await page.goto(`${baseUrl}/start`);
    });
    afterEach(async () => {
      await executor?.dispose?.();
      driver?.dispose();
      await page?.close();
      for (const other of otherPages.splice(0)) await other.close();
      if (root) await rm(root, { recursive: true, force: true });
    });
    afterAll(async () => {
      await stagehand?.close();
      server?.closeAllConnections();
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("accepts an already matching live URL while readiness remains false and later navigation proceeds", async () => {
      const target = `${baseUrl}/team/team_abc123?token=synthetic-query#synthetic-fragment`;
      await page.goto(target);
      const result = await waitFor(target);
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(rawSchema.parse(result.raw)).toMatchObject({
        satisfied: true,
        url: `${baseUrl}/team/team_abc123`,
      });
      expect(await page.evaluate("window.appReady")).toBe(false);
      expect(result.subAction?.cacheStatus).toBe("bypass");
      expect(result.subAction?.llm).toBeUndefined();
      expect(result.llm ?? []).toEqual([]);
      expect(result.subAction?.label).not.toMatch(/synthetic-query|synthetic-fragment/);
      const screenshot = result.evidence?.find((ref) => ref.kind === "screenshot");
      expect(screenshot?.path).toMatch(/-waitForURL.png$/);
      const png = await readFile(join(root, screenshot?.path ?? "missing"));
      expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

      await page.evaluate("history.replaceState({}, '', '/later')");
      expect(await page.evaluate("location.href")).toBe(`${baseUrl}/later`);
      expect(rawSchema.parse(result.raw).satisfied).toBe(true);
      const repeated = await waitFor(target, NEGATIVE_BUDGET_MS);
      expect(repeated.status).toBe("timeout");
      expect(rawSchema.parse(repeated.raw)).toMatchObject({
        satisfied: false,
        url: `${baseUrl}/later`,
      });
    });

    it("continues an active wait across a real server redirect chain", async () => {
      const observed = nextObservation();
      const waiting = waitFor(`${baseUrl}/destination`);
      expect(await observed).toBe(`${baseUrl}/start`);
      await page.goto(`${baseUrl}/redirect-one`);
      const result = await waiting;
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(rawSchema.parse(result.raw)).toMatchObject({
        satisfied: true,
        url: `${baseUrl}/destination`,
      });
      expect(await page.evaluate("location.href")).toBe(`${baseUrl}/destination`);
    });

    it("observes pushState, replaceState, hash changes, back and forward on the same document", async () => {
      const transitions = [
        ["/pushed", "history.pushState({}, '', '/pushed')"],
        ["/replaced", "history.replaceState({}, '', '/replaced')"],
        [
          "/replaced#destination",
          "new Promise(resolve => { addEventListener('hashchange', () => resolve(), {once:true}); location.hash='destination'; })",
        ],
        [
          "/replaced",
          "new Promise(resolve => { addEventListener('popstate', () => resolve(), {once:true}); history.back(); })",
        ],
        [
          "/replaced#destination",
          "new Promise(resolve => { addEventListener('popstate', () => resolve(), {once:true}); history.forward(); })",
        ],
      ] as const;
      for (const [path, expression] of transitions) {
        const before = await page.evaluate("location.href");
        const observed = nextObservation();
        const waiting = waitFor(`${baseUrl}${path}`);
        expect(await observed).toBe(before);
        await page.evaluate(expression);
        const result = await waiting;
        expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
        expect(rawSchema.parse(result.raw).satisfied).toBe(true);
        expect(await page.evaluate("location.href")).toBe(`${baseUrl}${path}`);
      }
    });

    const TARGET_TITLE = "ignores a matching %s while the leased main frame remains elsewhere";
    async function ignoresAMatchingTarget(kind: TargetKind) {
      const target = `${baseUrl}/destination`;
      if (kind === "iframe") {
        await page.evaluate(`new Promise(resolve => {
          const frame = document.createElement('iframe');
          frame.onload = () => resolve(); frame.src = ${JSON.stringify(target)};
          document.body.append(frame);
        })`);
        expect(
          await page.evaluate("document.querySelector('iframe').contentWindow.location.href"),
        ).toBe(target);
      } else if (kind === "tab") {
        const popup = await stagehand.context.newPage(target);
        otherPages.push(popup);
        expect(await popup.evaluate("location.href")).toBe(target);
      } else {
        await page.evaluate(`(() => {
          window.popupReady = new Promise(resolve => {
            const ready = event => {
              if (event.source === window.urlPopup && event.data?.urlReady === ${JSON.stringify(target)}) {
                removeEventListener('message', ready); resolve();
              }
            };
            addEventListener('message', ready);
          });
          const open = document.createElement('button');
          open.id = 'open-popup'; open.textContent = 'Open popup';
          open.onclick = () => { window.urlPopup = window.open(${JSON.stringify(target)}, '_blank', 'popup=yes'); };
          document.body.append(open);
        })()`);
        // Chromium requires a user gesture for an actual popup window.
        await page.locator("#open-popup").click();
        expect(await page.evaluate("Boolean(window.urlPopup)")).toBe(true);
        await page.evaluate("window.popupReady");
        expect(await page.evaluate("window.urlPopup.location.href")).toBe(target);
      }
      const result = await waitFor(target, NEGATIVE_BUDGET_MS);
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("timeout");
      expect(rawSchema.parse(result.raw)).toMatchObject({
        satisfied: false,
        url: `${baseUrl}/start`,
      });
      expect(await page.evaluate("location.href")).toBe(`${baseUrl}/start`);
      if (kind === "popup") await page.evaluate("window.urlPopup.close()");
    }

    // The tab case is the one that leaves the leased page in the background,
    // where Linux Chromium renders no frames: its evidence screenshot needs
    // the page brought back to the front first.
    it.each<TargetKind>(["iframe", "tab", "popup"])(TARGET_TITLE, ignoresAMatchingTarget);

    it("rejects a cached requested destination when HTTP 204 leaves the live document unchanged", async () => {
      const target = `${baseUrl}/no-content`;
      await page.goto(target);
      expect(page.url()).toBe(target);
      expect(await page.evaluate("location.href")).toBe(`${baseUrl}/start`);
      const result = await waitFor(target, NEGATIVE_BUDGET_MS);
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("timeout");
      expect(rawSchema.parse(result.raw)).toMatchObject({
        satisfied: false,
        url: `${baseUrl}/start`,
      });
      const dom = result.evidence?.find((ref) => ref.kind === "dom");
      const html = await readFile(join(root, dom?.path ?? "missing"), "utf8");
      expect(html).toContain("URL condition fixture");
      expect(html).not.toContain("synthetic-declared-secret");
      expect(html).toContain("<redacted-secret>");
      expect((await waitFor(`${baseUrl}/start`)).status).toBe("completed");
    });

    it("cancels after a real observation without starting post-abort browser work", async () => {
      const controller = new AbortController();
      let acknowledge = (_value: unknown) => {};
      const observed = new Promise<unknown>((resolve) => {
        acknowledge = resolve;
      });
      const nativeEvaluate = driver.page.evaluate;
      const evaluate = vi.spyOn(driver.page, "evaluate").mockImplementation(async (expression) => {
        const value = await nativeEvaluate(expression);
        acknowledge(value);
        return value;
      });
      const screenshot = vi.spyOn(driver.page, "screenshot");
      const waiting = executor.execute(
        webExecutor.actions.waitForURL(`${baseUrl}/destination`, { timeoutMs: ACTION_BUDGET_MS }),
        { signal: controller.signal },
      );
      expect(await observed).toBe(`${baseUrl}/start`);
      controller.abort();
      const result = await waiting;
      expect(result.status).toBe("timeout");
      expect(rawSchema.parse(result.raw).satisfied).toBe(false);
      expect(
        z
          .array(diagnosticSchema)
          .parse(result.diagnostics)
          .filter((d) => d.severity === "error")
          .map((d) => d.code),
      ).toEqual(["attest.web.aborted"]);
      expect(result.evidence).toEqual([]);
      // Drain promise continuations without a timing sleep. Cancellation may
      // close the leased page while the read wrapper is still settling.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(screenshot).not.toHaveBeenCalled();
    });

    it("fails a closed page even though Stagehand retains a matching cached URL", async () => {
      const target = `${baseUrl}/start`;
      await page.close();
      expect(page.url()).toBe(target);
      const result = await waitFor(target);
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(rawSchema.parse(result.raw)).toMatchObject({ satisfied: false, url: "" });
      expect(result.evidence?.some((ref) => ref.kind === "screenshot")).toBe(false);
      expect(result.diagnostics?.length).toBeGreaterThan(0);
    });

    it("fails when the leased target closes after a real nonmatching observation", async () => {
      const observed = nextObservation();
      const waiting = waitFor(`${baseUrl}/destination`);
      expect(await observed).toBe(`${baseUrl}/start`);
      await page.close();
      const result = await waiting;
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(rawSchema.parse(result.raw)).toMatchObject({
        satisfied: false,
        url: `${baseUrl}/start`,
      });
      expect(result.diagnostics?.length).toBeGreaterThan(0);
    });

    it("fails when the leased renderer actually crashes during an active wait", async (context) => {
      const session = driver.cdpSession;
      if (!session) throw new Error("real Stagehand did not expose its owned CDP session");
      let acknowledgeCrash = () => {};
      const crashed = new Promise<void>((resolve) => {
        acknowledgeCrash = resolve;
      });
      session.on("Inspector.targetCrashed", acknowledgeCrash);
      try {
        const observed = nextObservation();
        const waiting = waitFor(`${baseUrl}/destination`);
        expect(await observed).toBe(`${baseUrl}/start`);
        // The browser's crash event proves the fault fired. A rejected crash
        // command alone could instead mean an unsupported protocol method.
        const crashCommand = page.sendCDP("Page.crash").catch((error: unknown) => error);
        // Where Page.crash works the event arrives within a few seconds (Linux
        // VMs, Shuru guests, macOS). On GitHub's hosted Linux ARM64 runner it
        // never does, so there is no crash to observe: say so, never hang.
        const fired = await Promise.race([
          crashed.then(() => true),
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(false), CRASH_EVENT_BUDGET_MS),
          ),
        ]);
        if (!fired) {
          await page.close();
          await crashCommand;
          await waiting;
          context.skip(
            "Page.crash did not crash this host's renderer, so there is nothing to observe",
          );
        }
        const result = await waiting;
        // Chromium cannot reply normally to the command that killed its
        // renderer; closing the target drains that owned protocol request.
        await page.close();
        await crashCommand;
        expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
        expect(rawSchema.parse(result.raw)).toMatchObject({
          satisfied: false,
          url: `${baseUrl}/start`,
        });
        expect(result.evidence?.some((ref) => ref.kind === "screenshot")).toBe(false);
        expect(result.diagnostics?.length).toBeGreaterThan(0);
        const later = await waitFor(`${baseUrl}/start`);
        expect(later.status).toBe("failed");
        expect(later.subAction?.failureMessage).toMatch(/resource is invalid/);
        expect(later.evidence).toEqual([]);
      } finally {
        session.off?.("Inspector.targetCrashed", acknowledgeCrash);
      }
    });

    it("times out despite continuously observed wrong SPA destinations", async () => {
      const evaluate = driver.page.evaluate;
      let destination = 0;
      // Every observation triggers another real route change, so a loop that
      // incorrectly resets its deadline on navigation cannot settle. The change
      // rides in the read's own round trip: a second round trip per read keeps
      // a read in flight at the deadline often enough that the timeout
      // discards the page, and the checks below then find it gone.
      driver.page.evaluate = (expression) =>
        evaluate(
          `(() => { const value = (${expression}); history.replaceState({}, '', '/wrong-${++destination}'); return value; })()`,
        );
      const result = await waitFor(`${baseUrl}/destination`, NEGATIVE_BUDGET_MS);
      driver.page.evaluate = evaluate;
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("timeout");
      expect(rawSchema.parse(result.raw).satisfied).toBe(false);
      expect(await page.evaluate("location.pathname")).toMatch(/^\/wrong-\d+$/);
      expect((await waitFor(String(await page.evaluate("location.href")))).status).toBe(
        "completed",
      );
    });
  },
);
