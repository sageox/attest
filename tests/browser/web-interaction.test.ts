import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stagehand } from "@browserbasehq/stagehand";
import { Frame } from "@browserbasehq/stagehand/lib/v3/understudy/frame.js";
import { Locator } from "@browserbasehq/stagehand/lib/v3/understudy/locator.js";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { interactWithBrowser } from "../../src/backends/shuru/guest/browser-interaction.js";
import { driverHandleFor } from "../../src/backends/shuru/guest/stagehand-launch.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { createWebExecutor, webExecutor } from "../../src/executors/web.js";
import { createSecretRedactor } from "../../src/runtime/redaction.js";
import { createBrowserResource } from "../../src/runtime/resources.js";

const receiptSchema = z.strictObject({
  value: z.string(),
  submits: z.number(),
  pointerdowns: z.number(),
});
const clicked = z.strictObject({ clicked: z.boolean() });
const filled = z.strictObject({ filled: z.boolean() });
const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

// Real browser startup, screenshots and receiver traffic share the machine
// with infrastructure suites; allow headroom without asserting wall time.
describe.skipIf(!enabled)(
  "native click/fill — real Stagehand and Chromium",
  { timeout: 30_000 },
  () => {
    let server: ReturnType<typeof createServer>;
    let url: string;
    let receipt: z.infer<typeof receiptSchema> | undefined;
    let acknowledge: () => void;
    // /slow answers when the test opens its gate, so a navigation to it commits
    // exactly when the test says, and every request is counted.
    let slowFetches = 0;
    let slowGate: Promise<void> = Promise.resolve();
    let openSlow: () => void = () => {};
    const holdSlow = () => {
      slowGate = new Promise<void>((resolve) => {
        openSlow = resolve;
      });
    };
    let received: Promise<void>;
    let stagehand: Stagehand;
    let page: ReturnType<Stagehand["context"]["pages"]>[number];
    let executor: Awaited<ReturnType<typeof createWebExecutor>>;
    let driver: ReturnType<typeof driverHandleFor>;
    let root: string;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const ctx = () => ({ signal: new AbortController().signal });
    const load = (html: string) => page.goto(`data:text/html,${encodeURIComponent(html)}`);

    beforeAll(async () => {
      server = createServer(async (req, res) => {
        if (req.url === "/receipt") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          receipt = receiptSchema.parse(JSON.parse(Buffer.concat(chunks).toString()));
          acknowledge();
          res.end("received");
          return;
        }
        // /slow is no-store and /host sets a cookie, so /slow is never restored from the
        // back-forward cache: full Chromium restores a no-store page unless cookies changed since.
        // A history.back() to it is then a real navigation, which the test asserts by count.
        if (req.url === "/slow") {
          slowFetches += 1;
          await slowGate;
          res.setHeader("cache-control", "no-store");
        }
        if (req.url === "/host") res.setHeader("set-cookie", `nav=${Date.now()}; Path=/`);
        res.setHeader("content-type", "text/html");
        res.end(`<!doctype html><button id="menu">Open form</button><main hidden>
        <p>synthetic-declared-secret</p><form><input id="name" value="old"><button id="submit">Submit</button></form>
        <output></output></main><script>
        let pointerdowns = 0, submits = 0, state = 'old';
        menu.addEventListener('pointerdown', () => { pointerdowns++; document.querySelector('main').hidden = false; });
        document.querySelector('input').addEventListener('input', e => {
          state = e.target.value; document.querySelector('output').textContent = state;
          e.target.value = state;
        });
        document.querySelector('form').addEventListener('submit', e => {
          e.preventDefault(); submits++;
          fetch('/receipt', {method:'POST', body:JSON.stringify({value:state,submits,pointerdowns})});
        });</script>`);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture did not bind");
      url = `http://127.0.0.1:${address.port}`;
    });
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "attest-interaction-"));
      receipt = undefined;
      openSlow();
      slowGate = Promise.resolve();
      slowFetches = 0;
      received = new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      stagehand = new Stagehand({
        env: "LOCAL",
        model: { modelName: "openai/gpt-4.1", apiKey: "synthetic-unused" },
        disableAPI: true,
        disablePino: true,
        verbose: 0,
        localBrowserLaunchOptions: { executablePath: chromium.executablePath(), headless: true },
      });
      await stagehand.init();
      page = stagehand.context.pages()[0];
      driver = driverHandleFor(stagehand, page);
      const browser = await createBrowserResource(
        async () => ({
          page: driver,
          close: () => stagehand.close(),
        }),
        { artifactsDir: root, redactText: createSecretRedactor(["synthetic-declared-secret"]) },
      );
      executor = await createWebExecutor(
        { ...webExecutor.defaults, evidence: { dom: true } },
        createFixedSessionResources({ browser: browser.resource }),
      );
      // Diagnostic for a rare CI-only stall: before the budget ends and the browser closes, name the
      // browser calls still waiting for an answer. Reads Stagehand's internal request table, so it
      // degrades to "unknown" if that moves.
      const inflight = (page as unknown as { conn?: { inflight?: Map<number, unknown> } }).conn
        ?.inflight;
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        const now = Date.now();
        const pending = inflight
          ? [...inflight.values()]
              .map((request) => request as { method?: string; ts?: number })
              .map((request) => `${request.method} (${now - (request.ts ?? now)} ms)`)
          : ["unknown"];
        console.error(
          `stalled test: CDP calls still waiting after 25 s: ${pending.join(", ") || "none"}`,
        );
      }, 25_000);
      watchdog.unref();
    }, 60_000);
    afterEach(async () => {
      clearTimeout(watchdog);
      watchdog = undefined;
      await executor?.dispose?.();
      await stagehand?.close();
      if (root) await rm(root, { recursive: true, force: true });
    });
    afterAll(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("opens a pointerdown menu, fills controlled state, and submits exactly once with real evidence", async () => {
      await page.goto(url);
      const opened = await executor.execute(webExecutor.actions.click("#menu"), ctx());
      expect(opened.status, JSON.stringify(opened.diagnostics)).toBe("completed");
      expect(clicked.parse(opened.raw).clicked).toBe(true);
      const entered = await executor.execute(
        webExecutor.actions.fill("#name", "  雪 🐈  ", { label: "Enter name" }),
        ctx(),
      );
      expect(entered.status, JSON.stringify(entered.diagnostics)).toBe("completed");
      expect(filled.parse(entered.raw).filled).toBe(true);
      const submitted = await executor.execute(webExecutor.actions.click("#submit"), ctx());
      expect(submitted.status, JSON.stringify(submitted.diagnostics)).toBe("completed");
      await received;
      expect(receipt).toEqual({ value: "  雪 🐈  ", submits: 1, pointerdowns: 1 });
      for (const outcome of [opened, entered, submitted]) {
        expect(outcome.subAction?.cacheStatus).toBe("bypass");
        expect(outcome.subAction?.llm).toBeUndefined();
        expect(outcome.llm ?? []).toEqual([]);
        const screenshot = outcome.evidence?.find((e) => e.kind === "screenshot");
        expect(screenshot).toBeDefined();
        const png = await readFile(join(root, screenshot?.path ?? "missing"));
        expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
        expect(outcome.evidence?.some((e) => e.kind === "dom")).toBe(false);
      }
      // DOM evidence is opt-in and captured only on failure, so a failing click is what reaches
      // declared-secret redaction.
      const failed = await executor.execute(webExecutor.actions.click("["), ctx());
      const dom = failed.evidence?.find((e) => e.kind === "dom");
      const html = await readFile(join(root, dom?.path ?? "missing"), "utf8");
      expect(html).not.toContain("synthetic-declared-secret");
      expect(html).toContain("<redacted-secret>");
    });

    it("replaces and clears supported controls while preserving exact Unicode, whitespace and textarea newlines", async () => {
      await load('<input id="input" value="old"><textarea id="area">old</textarea>');
      for (const type of ["text", "search", "email", "url", "tel", "password"]) {
        await page.evaluate(`document.querySelector('input').type = ${JSON.stringify(type)}`);
        const result = await executor.execute(
          webExecutor.actions.fill("#input", "雪@example.test"),
          ctx(),
        );
        expect(result.status, `${type}: ${JSON.stringify(result.diagnostics)}`).toBe("completed");
        expect(await page.locator("#input").inputValue()).toBe("雪@example.test");
      }
      for (const value of ["  α 🐈\n\nβ  ", "", "\t   "]) {
        const result = await executor.execute(webExecutor.actions.fill("#area", value), ctx());
        expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
        expect(await page.locator("#area").inputValue()).toBe(value);
      }
      const cleared = await executor.execute(webExecutor.actions.fill("#input", ""), ctx());
      expect(cleared.status).toBe("completed");
      expect(await page.locator("#input").inputValue()).toBe("");
    });

    it("fails exact confirmation when a browser transforms the value", async () => {
      await load('<input type="email">');
      const result = await executor.execute(
        webExecutor.actions.fill("input", " value@example.test "),
        ctx(),
      );
      expect(result.status).toBe("failed");
      expect(filled.parse(result.raw).filled).toBe(false);
      expect(result.subAction?.failureMessage).toBe("browser fill exact value was not confirmed");
    });

    it.each([
      [
        "distributes",
        "document.querySelector('#other').value = this.value.slice(1); this.value = this.value[0]",
        ["1", "234"],
      ],
      ["transforms", "this.value = this.value.split('').reverse().join('')", ["4321", ""]],
      ["disables", "this.disabled = true", ["1234", ""]],
      ["removes", "this.remove()", [""]],
    ])(
      "confirms only when requested after an input handler %s the value or target",
      async (_name, handler, values) => {
        for (const verifyValue of [undefined, true, false]) {
          await load(
            `<input id="field" oninput="document.body.dataset.inputs = String(Number(document.body.dataset.inputs || 0) + 1); ${handler}"><input id="other">`,
          );
          const result = await executor.execute(
            webExecutor.actions.fill("#field", "1234", { verifyValue }),
            ctx(),
          );
          expect(result.status, JSON.stringify(result.diagnostics)).toBe(
            verifyValue === false ? "completed" : "failed",
          );
          expect(filled.parse(result.raw).filled).toBe(verifyValue === false);
          expect(
            await page.evaluate("[...document.querySelectorAll('input')].map(e => e.value)"),
          ).toEqual(values);
          expect(await page.evaluate("document.body.dataset.inputs")).toBe("1");
        }
      },
    );

    it("does not suppress or retry a browser input command failure when verification is disabled", async () => {
      await load('<input id="field" oninput="document.body.dataset.received = this.value">');
      const native = page.locator("#field").getFrame();
      let inputCommands = 0;
      const session = new Proxy(native.session, {
        get(target, property) {
          if (property === "send")
            return async <R>(method: string, params?: object): Promise<R> => {
              if (method === "Input.insertText") {
                inputCommands++;
                // Make Chromium reject the actual input command after all real
                // readiness checks, instead of replacing the adapter with a stub.
                return target.send<R>(method, { text: 42 });
              }
              return target.send<R>(method, params);
            };
          const member = Reflect.get(target, property, target);
          return typeof member === "function" ? member.bind(target) : member;
        },
      });
      const frame = new Frame(session, native.frameId, native.pageId, native.isBrowserRemote());
      driver.page.interact = (kind, selector, value, signal, verifyValue) =>
        interactWithBrowser(
          {
            locator: (selector) => new Locator(frame, selector),
            evaluate: (expression) => page.evaluate(expression),
          },
          kind,
          selector,
          value,
          signal,
          verifyValue,
        );
      const result = await executor.execute(
        webExecutor.actions.fill("#field", "private", { verifyValue: false }),
        ctx(),
      );
      expect(result.status).toBe("failed");
      expect(filled.parse(result.raw).filled).toBe(false);
      expect(result.subAction?.failureMessage).toBe("browser interaction failed");
      expect(inputCommands).toBe(1);
      expect(await page.locator("#field").inputValue()).toBe("");
      expect(await page.evaluate("document.body.dataset.received ?? null")).toBeNull();
    });

    it("waits for appearance and transient readiness, scrolling the eventual target into view", async () => {
      await load(`<div style="height:2000px"></div><script>
      let frames=0; function tick() { if (++frames < 12) return requestAnimationFrame(tick);
      const button=document.createElement('button'); button.id='later'; button.textContent='Ready';
      button.disabled=true; document.body.append(button);
      requestAnimationFrame(() => { button.disabled=false; button.onclick=()=>button.dataset.clicked='yes'; }); }
      requestAnimationFrame(tick);</script>`);
      const result = await executor.execute(
        webExecutor.actions.click("#later", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(await page.evaluate("document.querySelector('#later').dataset.clicked")).toBe("yes");
    });

    // A form step that grows when its data arrives: a row inserted above
    // #skip slides #next under the point #skip was measured at.
    const shifting = `<style>body{margin:0}button{display:block;width:200px;height:40px;margin:0;padding:0;border:0}</style>
      <div id="field" style="height:40px"></div><button id="next">Next</button><button id="skip">Skip</button>
      <script>
      // Mirrored to the console, which outlives a timed-out click's browser.
      const log = [];
      const note = (entry) => {
        log.push(entry);
        document.body.dataset.log = JSON.stringify(log);
        console.log('page-event ' + entry);
      };
      note('loaded');
      for (const type of ['pointerdown', 'click'])
        document.addEventListener(type, (e) => note(type + ':' + (e.target.id || e.target.nodeName)), true);
      const row = (after) => {
        const r = document.createElement('div'); r.style.height = '44px';
        document.getElementById(after).after(r);
        return r;
      };
      window.shift = () => row('field');
      // Sideways: #skip slides right while #next is drawn over its old point.
      window.slide = () => {
        document.getElementById('skip').style.marginLeft = '220px';
        document.getElementById('next').style.transform = 'translateY(40px)';
      };
      // A list still streaming in while the pointer follows #skip: one more row
      // above it on each of the next n pointer moves, then no more.
      window.growForMoves = (n) => {
        let left = n;
        document.addEventListener('mousemove', () => { if (left > 0) { left -= 1; row('field'); } }, true);
      };
      // Hover flicker: every pointer move adds or removes a row above #skip.
      let flicker;
      window.flickerOnMove = false;
      document.addEventListener('mousemove', () => {
        if (!window.flickerOnMove) return;
        if (flicker) { flicker.remove(); flicker = undefined; } else flicker = row('field');
      }, true);
      // A row between #next and #skip, inserted by the page's own mousemove
      // handler on the given move: #next stays over the first point.
      let moves = 0;
      window.growAtMove = 0;
      document.addEventListener('mousemove', () => { if (++moves === window.growAtMove) row('next'); }, true);
      window.hideBriefly = () => {
        const skip = document.getElementById('skip'); skip.style.display = 'none';
        requestAnimationFrame(() => requestAnimationFrame(() => { skip.style.display = ''; }));
      };
      // A list streaming in: the first row now, then one every gapMs, n in all.
      window.streamRows = (n, gapMs) => {
        row('field');
        let added = 1;
        if (added >= n) return;
        const timer = setInterval(() => { row('field'); if (++added >= n) clearInterval(timer); }, gapMs);
      };
      window.shiftAfter = (ms) => setTimeout(() => row('field'), ms);
      // A press that removes its own button, as a pointerdown menu does.
      // A frame slid over #skip's point; resolves once the frame has loaded.
      window.frameOver = () => new Promise((resolve) => {
        const r = document.getElementById('skip').getBoundingClientRect();
        const f = document.createElement('iframe');
        f.srcdoc = '<button style="width:100%;height:100%;margin:0">framed</button>';
        Object.assign(f.style, { position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px', border: '0' });
        f.onload = () => resolve(null);
        document.body.append(f);
      });
      window.removeSkipOnPress = () =>
        document.getElementById('skip').addEventListener('pointerdown', (e) => e.currentTarget.remove());
      window.cover = () => {
        const r = document.getElementById('skip').getBoundingClientRect();
        const c = document.createElement('div'); c.id = 'cover';
        Object.assign(c.style, { position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
        document.body.append(c);
      };
      </script>`;
    const pointSchema = z.strictObject({ x: z.number(), y: z.number() });
    const mouseSchema = z.object({ type: z.string(), x: z.number(), y: z.number() });
    const center = (quad: number[]) => ({
      x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4,
      y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4,
    });
    // The page's event log as its console reported it: a click that times out
    // discards the browser, so the page itself cannot be read afterwards.
    const pageEvents = () => {
      const events: string[] = [];
      page.on("console", (message) => {
        const text = message.text();
        if (text.startsWith("page-event ")) events.push(text.slice("page-event ".length));
      });
      return events;
    };
    const skipCenter = async () =>
      pointSchema.parse(
        await page.evaluate(
          "(() => { const r = document.getElementById('skip').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()",
        ),
      );
    type Trigger = [method: string, nth: number, change: string];
    // Applies each trigger's `change` to the page once the browser has
    // answered the nth `method` ("pressWatch": the press watch's install;
    // "!method": once the browser has refused the nth `method`),
    // before the caller sees that answer, and
    // records every mouse event and box measurement that reached the browser.
    // `stale` is the point in play when the first change landed; `onMeasured`
    // sees each box measured after that.
    const changeAfter = (
      triggers: Trigger[],
      onMeasured?: (at: z.infer<typeof pointSchema>) => void,
      // Applied once, just before that mouse event reaches the browser: after the
      // guard accepted its point, inside the window the press watch covers.
      // A string runs in the page; a function runs here, for a navigation.
      before: Partial<
        Record<"mousePressed" | "mouseReleased", string | (() => Promise<unknown>)>
      > = {},
      // That mouse event fails in the browser instead of being delivered.
      fail?: "mousePressed" | "mouseReleased",
    ) => {
      const native = page.locator("body").getFrame();
      const mouse: z.infer<typeof mouseSchema>[] = [];
      const measured: z.infer<typeof pointSchema>[] = [];
      const refused: string[] = [];
      const order: string[] = [];
      const seen = new Map<string, number>();
      let stale: z.infer<typeof pointSchema> | undefined;
      const session = new Proxy(native.session, {
        get(target, property) {
          if (property === "send")
            return async <R>(sent: string, params?: object): Promise<R> => {
              // The install is the one call that passes the binding's name.
              const watchInstall =
                sent === "Runtime.callFunctionOn" &&
                (params as { arguments?: { value?: unknown }[] })?.arguments?.[0]?.value ===
                  "__attestPressAccepted";
              order.push(
                sent === "Input.dispatchMouseEvent"
                  ? mouseSchema.parse(params).type
                  : watchInstall
                    ? "pressWatch"
                    : sent,
              );
              if (sent === "Input.dispatchMouseEvent") {
                const type = mouseSchema.parse(params).type as keyof typeof before;
                const change = before[type];
                if (change) {
                  delete before[type];
                  if (typeof change === "function") await change();
                  else await page.evaluate(change);
                }
                if (type === fail) throw new Error("synthetic press failure");
              }
              const result = await target.send<R>(sent, params).catch(async (error: unknown) => {
                refused.push(sent);
                for (const [method, nth, change] of triggers)
                  if (method === `!${sent}` && refused.filter((m) => m === sent).length === nth)
                    await page.evaluate(change);
                throw error;
              });
              const landed = stale !== undefined;
              let at: z.infer<typeof pointSchema> | undefined;
              if (sent === "DOM.getBoxModel") {
                at = center((result as { model: { content: number[] } }).model.content);
                measured.push(at);
              }
              if (sent === "Input.dispatchMouseEvent") {
                const event = mouseSchema.parse(params);
                mouse.push({ type: event.type, x: event.x, y: event.y });
                at = { x: event.x, y: event.y };
              }
              const count = (seen.get(sent) ?? 0) + 1;
              seen.set(sent, count);
              for (const [method, nth, change] of triggers)
                if (
                  (sent === method && count === nth) ||
                  (watchInstall && method === "pressWatch")
                ) {
                  stale ??= at;
                  await page.evaluate(change);
                }
              if (landed && at && sent === "DOM.getBoxModel") onMeasured?.(at);
              return result;
            };
          const member = Reflect.get(target, property, target);
          return typeof member === "function" ? member.bind(target) : member;
        },
      });
      const frame = new Frame(session, native.frameId, native.pageId, native.isBrowserRemote());
      driver.page.interact = (kind, selector, value, signal, verifyValue) =>
        interactWithBrowser(
          {
            locator: (selector) => new Locator(frame, selector),
            evaluate: (expression) => page.evaluate(expression),
          },
          kind,
          selector,
          value,
          signal,
          verifyValue,
        );
      return { mouse, measured, refused, order, stale: () => stale };
    };

    // The resolver measures first, then Stagehand measures again itself; the
    // second answer is the box its mouse events are aimed from. Each later
    // re-measurement scrolls first, so the third scroll is the first re-measure.
    it.each<[string, Trigger[], number, string[]]>([
      ["after the resolver measured it", [["DOM.getBoxModel", 1, "shift()"]], 3, []],
      ["after the library measured it", [["DOM.getBoxModel", 2, "shift()"]], 3, []],
      ["after the pointer reached it", [["Input.dispatchMouseEvent", 1, "shift()"]], 4, []],
      [
        "sideways after the pointer reached it",
        [["Input.dispatchMouseEvent", 1, "slide()"]],
        4,
        [],
      ],
      [
        "after the pointer reached it, and again as the pointer followed it",
        [["Input.dispatchMouseEvent", 1, "shift(); growAtMove = 2"]],
        5,
        [],
      ],
      // The resolver's own first measure, right after its
      // first guard, finds no box; it waits a frame and resolves again.
      [
        "after the resolver's first check, losing its box while measured",
        // Hidden until the measure is refused, so the refusal never depends on
        // frame timing.
        [
          ["Runtime.callFunctionOn", 1, "document.getElementById('skip').style.display = 'none'"],
          ["!DOM.scrollIntoViewIfNeeded", 1, "document.getElementById('skip').style.display = ''"],
          ["DOM.getBoxModel", 2, "shift()"],
        ],
        3,
        ["DOM.scrollIntoViewIfNeeded"],
      ],
      [
        "after the library measured it, losing its box while measured again",
        [
          ["DOM.getBoxModel", 2, "shift()"],
          ["DOM.scrollIntoViewIfNeeded", 3, "hideBriefly()"],
        ],
        3,
        ["DOM.getBoxModel"],
      ],
    ])(
      "re-measures a target that moved %s and clicks it, never the control under the old point",
      async (_when, triggers, events, refused) => {
        await load(shifting);
        const route = changeAfter(triggers);
        const result = await executor.execute(
          webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
          ctx(),
        );
        expect(route.refused).toEqual(refused);
        expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
        expect(clicked.parse(result.raw).clicked).toBe(true);
        // The library's point really is over #next now, so a click there, or a
        // hit accepted there, would be a click on the wrong control.
        const stale = pointSchema.parse(route.stale());
        expect(await page.evaluate(`document.elementFromPoint(${stale.x}, ${stale.y})?.id`)).toBe(
          "next",
        );
        const moved = await skipCenter();
        expect(moved).not.toEqual(stale);
        expect(route.mouse).toHaveLength(events);
        expect(route.mouse.slice(-3)).toEqual(
          ["mouseMoved", "mousePressed", "mouseReleased"].map((type) => ({ type, ...moved })),
        );
        expect(
          z.array(z.string()).parse(JSON.parse(await page.evaluate("document.body.dataset.log"))),
        ).toEqual(["loaded", "pointerdown:skip", "click:skip"]);
      },
    );

    // #skip's center, from the layout: 40 px field, 44 px row when shifted,
    // 40 px #next, then #skip's 20 px half height.
    it.each<[string, Trigger, number, number]>([
      ["where it stands after the library measured it", ["DOM.getBoxModel", 2, "cover()"], 100, 0],
      [
        "where it moved to after the library measured it",
        ["DOM.getBoxModel", 2, "shift(); cover()"],
        144,
        0,
      ],
      [
        "where it moved to after the pointer reached it",
        ["Input.dispatchMouseEvent", 1, "shift(); cover()"],
        144,
        1,
      ],
    ])("never clicks through a target covered %s", async (_name, trigger, y, hovers) => {
      await load(shifting);
      const now = { x: 100, y };
      // Cancel once the guard has measured #skip under the cover three times:
      // it is waiting there, not pressing. The deadline is only a backstop.
      const cancel = new AbortController();
      let covered = 0;
      const route = changeAfter([trigger], (at) => {
        if (at.x === now.x && at.y === now.y && ++covered === 3) cancel.abort();
      });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 10_000 }),
        { signal: cancel.signal },
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("timeout");
      expect(covered).toBe(3);
      const stale = pointSchema.parse(route.stale());
      expect(route.mouse).toEqual(
        Array.from({ length: hovers }, () => ({ type: "mouseMoved", ...stale })),
      );
    });

    it("keeps waiting on a target covered where it moved to until the action deadline, pressing nothing", async () => {
      const events = pageEvents();
      await load(shifting);
      let covered = 0;
      const route = changeAfter([["Input.dispatchMouseEvent", 1, "shift(); cover()"]], (at) => {
        if (at.x === 100 && at.y === 144) covered += 1;
      });
      // Short, so the row stays quick; no assertion depends on its length.
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 2000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("timeout");
      expect(covered).toBeGreaterThanOrEqual(10);
      const stale = pointSchema.parse(route.stale());
      expect(route.mouse).toEqual([{ type: "mouseMoved", ...stale }]);
      expect(events).toEqual(["loaded"]);
    });

    it("fails fast, pressing nothing, on a target that never settles while followed", async () => {
      const events = pageEvents();
      await load(shifting);
      await page.evaluate("flickerOnMove = true");
      const route = changeAfter([]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction target moved more than 10 times while being followed",
      );
      // The library's hover, then the ten corrective hovers the engine allows.
      expect(route.mouse.map((event) => event.type)).toEqual(Array(11).fill("mouseMoved"));
      expect(events).toEqual(["loaded"]);
    });

    it("follows a target that moves six times while followed, then settles, and clicks it", async () => {
      const events = pageEvents();
      await load(shifting);
      const route = changeAfter([["Input.dispatchMouseEvent", 1, "shift(); growForMoves(5)"]]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      // 40 px field, six 44 px rows, 40 px #next, then #skip's 20 px half height.
      const settled = { x: 100, y: 364 };
      expect(await skipCenter()).toEqual(settled);
      // The library's hover, six corrective hovers, then the press and release.
      expect(route.mouse.map((event) => event.type)).toEqual([
        ...Array(7).fill("mouseMoved"),
        "mousePressed",
        "mouseReleased",
      ]);
      expect(route.mouse.slice(-3)).toEqual(
        ["mouseMoved", "mousePressed", "mouseReleased"].map((type) => ({ type, ...settled })),
      );
      expect(events).toEqual(["loaded", "pointerdown:skip", "click:skip"]);
    });

    const pageLog = async () =>
      z.array(z.string()).parse(JSON.parse(await page.evaluate("document.body.dataset.log")));
    const LOUD =
      /^browser interaction (press landed on .+, not the target|release landed on .+, not the target|click never reached the target|target was replaced before the press landed|target moved more than 10 times while being followed)$/;
    // One click of #skip while the page changes under it. "clicked" means #skip got the click;
    // a release that lands elsewhere fails loudly instead of completing.
    const pressOnce = async (change: string): Promise<"clicked" | "loud"> => {
      await load(shifting);
      changeAfter([["Input.dispatchMouseEvent", 1, change]]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).not.toBe("timeout");
      const log = await pageLog();
      // Another control activated = a press or click on any element with an id
      // but #skip. A release that lands elsewhere fires click on the common
      // ancestor (an element without an id, logged by its upper-case nodeName).
      expect(
        log.filter((e) => /^(pointerdown|click):[a-z]/.test(e) && !e.endsWith(":skip")),
        change,
      ).toEqual([]);
      if (result.status === "completed") {
        expect(log, change).toContain("click:skip");
        return "clicked";
      }
      expect(result.subAction?.failureMessage ?? "", change).toMatch(LOUD);
      return "loud";
    };

    it.each([34, 40, 45, 50, 55])(
      "never presses another control while rows stream in %i ms apart",
      { timeout: 60_000 },
      async (gapMs) => {
        const outcomes: string[] = [];
        for (let run = 0; run < 4; run += 1)
          outcomes.push(await pressOnce(`streamRows(6, ${gapMs})`));
        console.log(`press-watch stream ${gapMs} ms: ${outcomes.join(" ")}`);
      },
    );

    it(
      "never presses another control when one row lands 0 to 100 ms after the hover",
      { timeout: 90_000 },
      async () => {
        const outcomes: string[] = [];
        for (let delay = 0; delay <= 100; delay += 5)
          outcomes.push(await pressOnce(`shiftAfter(${delay})`));
        console.log(`press-watch single insert: ${outcomes.join(" ")}`);
      },
    );

    it("fails loudly, and lets nothing through, when the press would land on the control that slid in", async () => {
      await load(shifting);
      await page.evaluate(
        "for (const type of ['pointerup', 'mouseup']) document.addEventListener(type, (e) => { document.body.dataset.up = (document.body.dataset.up ?? '') + type + ':' + (e.target.id || e.target.nodeName) + ' '; }, true)",
      );
      changeAfter([], undefined, { mousePressed: "shift()" });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction press landed on button#next (pointerdown), not the target",
      );
      expect(await pageLog()).toEqual(["loaded"]);
      expect(await page.evaluate("document.body.dataset.up ?? ''")).toBe("");
      const next = await executor.execute(
        webExecutor.actions.click("#next", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(next.status, JSON.stringify(next.diagnostics)).toBe("completed");
      expect(await pageLog()).toEqual(["loaded", "pointerdown:next", "click:next"]);
    });

    it("reports the missed press when its release is rejected", async () => {
      await load(shifting);
      changeAfter([], undefined, { mousePressed: "shift()" }, "mouseReleased");
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction press landed on button#next (pointerdown), not the target",
      );
      expect(await pageLog()).toEqual(["loaded"]);
    });

    // Radix menu and select items act on pointerup, so a control that slides under the point
    // after the press must not get the release.
    it("fails loudly, and the control does not act, when the release lands on a pointerup-acting control that slid in", async () => {
      await load(shifting);
      await page.evaluate(`(() => {
        const next = document.getElementById('next');
        next.addEventListener('pointerup', () => { document.body.dataset.acted = 'next'; });
        next.addEventListener('mouseup', () => { document.body.dataset.acted = 'next'; });
      })()`);
      changeAfter([], undefined, { mouseReleased: "shift()" });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction release landed on button#next (pointerup), not the target",
      );
      expect(await page.evaluate("document.body.dataset.acted ?? null")).toBeNull();
      expect(await pageLog()).toEqual(["loaded", "pointerdown:skip"]);
    });

    it.each<[string, string, Partial<Record<"mousePressed" | "mouseReleased", string>>]>([
      [
        "its own pointerdown disables it",
        "document.getElementById('skip').addEventListener('pointerdown', (e) => { e.currentTarget.disabled = true; })",
        {},
      ],
      [
        "it slides away from under the release",
        "",
        { mouseReleased: "document.getElementById('skip').style.marginLeft = '220px'" },
      ],
      [
        "its icon child is swapped on mousedown",
        `(() => {
          const skip = document.getElementById('skip');
          skip.innerHTML = '<span id="icon" style="display:block;width:100%;height:100%">x</span>';
          skip.addEventListener('mousedown', () => { skip.firstChild.replaceWith(skip.firstChild.cloneNode(true)); });
        })()`,
        {},
      ],
    ])("fails loudly when %s, so its click never fires", async (_name, setup, before) => {
      await load(shifting);
      if (setup) await page.evaluate(setup);
      changeAfter([], undefined, before);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(await pageLog()).not.toContain("click:skip");
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction click never reached the target",
      );
    });

    it("fails loudly when a same-selector node replaces the target during its press", async () => {
      await load(shifting);
      await page.evaluate(
        "document.getElementById('skip').addEventListener('pointerdown', (e) => e.currentTarget.replaceWith(e.currentTarget.cloneNode(true)))",
      );
      changeAfter([]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction target was replaced during the press",
      );
    });

    it("completes when the press shows a pre-rendered menu over the point", async () => {
      await load(`<style>body{margin:0}</style>
        <button id="trigger" style="display:block;width:200px;height:40px;margin:40px 0 0 0;padding:0;border:0">Pick</button>
        <div id="menu" role="menu" hidden style="position:fixed;left:0;top:30px;width:200px;height:80px">
          <button id="item" role="menuitem" style="width:100%;height:100%">One</button></div>
        <script>
        document.getElementById('trigger').addEventListener('pointerdown', () => { document.getElementById('menu').hidden = false; });
        document.addEventListener('pointerup', (e) => { document.body.dataset.up = e.target.id; }, true);
        </script>`);
      changeAfter([]);
      const result = await executor.execute(webExecutor.actions.click("#trigger"), ctx());
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(await page.evaluate("document.body.dataset.up")).toBe("item");
    });

    it.each([
      [
        "aria-expanded",
        `<style>#menu{display:none}#trigger[aria-expanded="true"]+#menu{display:block}</style>`,
        "e.currentTarget.setAttribute('aria-expanded', 'true')",
        "",
      ],
      ["showPopover", "", "document.getElementById('menu').showPopover()", "popover"],
      [
        "visibility",
        `<style>#menu{visibility:hidden}#trigger[aria-expanded="true"]+#menu{visibility:visible}</style>`,
        "e.currentTarget.setAttribute('aria-expanded', 'true')",
        "",
      ],
      [
        "opacity",
        `<style>#menu{opacity:0;pointer-events:none}#trigger[aria-expanded="true"]+#menu{opacity:1;pointer-events:auto}</style>`,
        "e.currentTarget.setAttribute('aria-expanded', 'true')",
        "",
      ],
    ])(
      "completes when the press reveals a pre-rendered menu over the point through %s",
      async (_name, style, open, popover) => {
        await load(`<style>body{margin:0}</style>${style}
        <button id="trigger" aria-expanded="false" style="display:block;width:200px;height:40px;margin:40px 0 0 0;padding:0;border:0">Pick</button>
        <div id="menu" role="menu" ${popover} style="position:fixed;inset:auto;left:0;top:30px;width:200px;height:80px;margin:0;padding:0;border:0">
          <button id="item" role="menuitem" style="width:100%;height:100%">One</button></div>
        <script>
        document.getElementById('trigger').addEventListener('pointerdown', (e) => { ${open}; });
        document.addEventListener('pointerup', (e) => { document.body.dataset.up = e.target.id; }, true);
        </script>`);
        changeAfter([]);
        const result = await executor.execute(webExecutor.actions.click("#trigger"), ctx());
        expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
        expect(await page.evaluate("document.body.dataset.up")).toBe("item");
      },
    );

    // A transparent control still takes pointer events, so it is not something the press opened.
    it("fails loudly when the release lands on a transparent control behind the target", async () => {
      await load(`<style>body{margin:0}</style>
        <button id="ghost" style="position:absolute;left:0;top:40px;width:200px;height:40px;opacity:0;margin:0;padding:0;border:0">Ghost</button>
        <button id="skip" style="position:absolute;left:0;top:40px;width:200px;height:40px;z-index:1;margin:0;padding:0;border:0">Skip</button>
        <script>
        const skip = document.getElementById('skip');
        skip.addEventListener('pointerdown', () => { skip.style.left = '300px'; });
        document.getElementById('ghost').addEventListener('pointerup', () => { document.body.dataset.acted = 'ghost'; });
        </script>`);
      changeAfter([]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction release landed on button#ghost (pointerup), not the target",
      );
      expect(await page.evaluate("document.body.dataset.acted ?? null")).toBeNull();
    });

    it("fails loudly when the press restyles the target's wrapper and the release lands on it", async () => {
      await load(`<style>body{margin:0}#wrap.moved #skip{margin-left:200px !important}</style>
        <div id="wrap" style="width:400px;height:80px;padding-top:20px">
          <button id="skip" style="display:block;width:200px;height:40px;margin:0;padding:0;border:0">Skip</button></div>
        <script>
        document.getElementById('skip').addEventListener('pointerdown', () => document.getElementById('wrap').classList.add('moved'));
        </script>`);
      changeAfter([]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction click never reached the target",
      );
    });

    it("fails loudly when the press moves the target out of its wrapper and the release lands on the wrapper", async () => {
      await load(`<style>body{margin:0}</style>
        <div id="wrap" style="width:400px;height:80px;padding-top:20px">
          <button id="skip" style="display:block;width:200px;height:40px;margin:0;padding:0;border:0">Skip</button></div>
        <div id="away" style="margin-top:200px"></div>
        <script>
        document.getElementById('skip').addEventListener('pointerdown', (e) => {
          document.getElementById('away').append(e.currentTarget);
          document.getElementById('wrap').classList.add('emptied');
        });
        </script>`);
      changeAfter([]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction click never reached the target",
      );
    });

    it("completes when the press reveals a layer through its wrapper and the release lands on its background", async () => {
      await load(`<style>body{margin:0}#wrap:not(.open) #layer{display:none}</style>
        <div id="wrap" style="position:relative;width:400px;height:80px;padding-top:20px">
          <button id="skip" style="display:block;width:200px;height:40px;margin:0;padding:0;border:0">Skip</button>
          <div id="layer" style="position:absolute;left:0;top:0;width:400px;height:200px;background:#eee"><p style="margin:120px 0 0">menu</p></div></div>
        <script>
        document.getElementById('skip').addEventListener('pointerdown', () => document.getElementById('wrap').classList.add('open'));
        document.addEventListener('pointerup', (e) => { document.body.dataset.up = e.target.id; }, true);
        </script>`);
      changeAfter([]);
      const result = await executor.execute(webExecutor.actions.click("#skip"), ctx());
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(await page.evaluate("document.body.dataset.up")).toBe("layer");
    });

    it("fails loudly when the release lands on a wrapper that restyles itself on pointerup", async () => {
      await load(`<style>body{margin:0}</style>
        <div id="wrap" style="width:400px;height:80px;padding-top:20px">
          <button id="skip" style="display:block;width:200px;height:40px;margin:0;padding:0;border:0">Skip</button></div>
        <script>
        const skip = document.getElementById('skip');
        skip.addEventListener('pointerdown', () => { skip.style.marginLeft = '200px'; });
        document.getElementById('wrap').addEventListener('pointerup', (e) => e.currentTarget.classList.add('touched'));
        </script>`);
      changeAfter([]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction click never reached the target",
      );
    });

    // The guard's last check is the last round trip before the press (the watch is installed before
    // it), and nothing runs between the press and its release: each extra round trip in either place
    // lets a release land on a control that slid in more often.
    it("keeps the guard last before the press and nothing between the press and its release", async () => {
      await load(shifting);
      const { order } = changeAfter([]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      const watch = order.indexOf("pressWatch");
      const pressed = order.indexOf("mousePressed");
      const released = order.indexOf("mouseReleased");
      expect(watch).toBeGreaterThan(-1);
      expect(watch).toBeLessThan(pressed - 1);
      expect(order[pressed - 1]).toBe("Runtime.callFunctionOn");
      expect(released).toBe(pressed + 1);
      expect(order[released + 1]).toBe("Runtime.callFunctionOn");
    });

    it("fails before any press when the target is replaced after the watch is installed", async () => {
      await load(shifting);
      changeAfter([
        [
          "pressWatch",
          1,
          "document.getElementById('skip').replaceWith(document.getElementById('skip').cloneNode(true))",
        ],
      ]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe("browser interaction replaced");
      expect(await pageLog()).toEqual(["loaded"]);
      changeAfter([]);
      const again = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(again.status, JSON.stringify(again.diagnostics)).toBe("completed");
      expect(await pageLog()).toEqual(["loaded", "pointerdown:skip", "click:skip"]);
    });

    it("follows a target that moves after the watch is installed and presses it there", async () => {
      await load(shifting);
      const { mouse, order } = changeAfter([["pressWatch", 1, "shift()"]]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(await pageLog()).toEqual(["loaded", "pointerdown:skip", "click:skip"]);
      expect(order).toContain("pressWatch");
      const hover = mouse.find((m) => m.type === "mouseMoved");
      const press = mouse.find((m) => m.type === "mousePressed");
      expect(hover && press && hover.y !== press.y).toBe(true);
    });

    it("fails when the release of a press the target got is rejected", async () => {
      await load(shifting);
      changeAfter([], undefined, {}, "mouseReleased");
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction click never reached the target",
      );
      expect(await pageLog()).toEqual(["loaded", "pointerdown:skip"]);
    });

    // Radix sets body { pointer-events: none } for a modal menu, so the release lands on <html>.
    it("completes when the press opens a modal layer that takes pointer events from the body", async () => {
      await load(`<button id="trigger" style="display:block;width:200px;height:40px;margin:40px 0 0 0;padding:0;border:0">Menu</button>
        <script>
        document.getElementById('trigger').addEventListener('pointerdown', () => {
          const layer = document.createElement('div'); layer.id = 'menu';
          Object.assign(layer.style, { position: 'fixed', left: '300px', top: '0', width: '160px', height: '120px', pointerEvents: 'auto' });
          document.body.append(layer);
          document.body.style.pointerEvents = 'none';
        });
        document.addEventListener('pointerup', (e) => { document.body.dataset.up = e.target.nodeName; }, true);
        </script>`);
      changeAfter([]);
      const result = await executor.execute(webExecutor.actions.click("#trigger"), ctx());
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(await page.evaluate("document.getElementById('menu') !== null")).toBe(true);
      expect(await page.evaluate("document.body.dataset.up")).toBe("HTML");
    });

    it("completes when the press opens a layer over the point", async () => {
      await load(`<button id="trigger" style="display:block;width:200px;height:40px;margin:40px 0 0 0;padding:0;border:0">Pick</button>
        <script>
        document.getElementById('trigger').addEventListener('pointerdown', (e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const layer = document.createElement('div'); layer.id = 'options'; layer.setAttribute('role', 'listbox');
          Object.assign(layer.style, { position: 'fixed', left: r.left + 'px', top: (r.top - 20) + 'px', width: r.width + 'px', height: '120px' });
          layer.innerHTML = '<button id="option" role="option" style="width:100%;height:100%">One</button>';
          document.body.append(layer);
        });
        document.addEventListener('pointerup', (e) => { document.body.dataset.up = e.target.id; }, true);
        </script>`);
      changeAfter([]);
      const result = await executor.execute(webExecutor.actions.click("#trigger"), ctx());
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(await page.evaluate("document.body.dataset.up")).toBe("option");
    });

    it("fails loudly when a same-selector node replaces the target just before the press", async () => {
      await load(shifting);
      changeAfter([], undefined, {
        mousePressed:
          "document.getElementById('skip').replaceWith(document.getElementById('skip').cloneNode(true))",
      });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction target was replaced before the press landed",
      );
      expect(await pageLog()).toEqual(["loaded"]);
    });

    it("fails loudly when the press lands on the target's container after it slid off", async () => {
      await load(`<div id="row" style="width:400px;height:40px;margin-top:40px"><button id="skip" style="display:block;width:200px;height:40px;margin:0;padding:0;border:0">Skip</button></div>
        <script>
        const log = ['loaded'];
        for (const type of ['pointerdown', 'click'])
          document.addEventListener(type, (e) => { log.push(type + ':' + (e.target.id || e.target.nodeName)); document.body.dataset.log = JSON.stringify(log); }, true);
        document.body.dataset.log = JSON.stringify(log);
        </script>`);
      changeAfter([], undefined, {
        mousePressed: "document.getElementById('skip').style.marginLeft = '200px'",
      });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction press landed on div#row (pointerdown), not the target",
      );
      expect(await pageLog()).toEqual(["loaded"]);
    });

    // A documented limit: a page listener on window capture that stops both
    // pointerdown and mousedown hides the press from the watch, so every click
    // fails loudly, after its click has reached the target.
    it("fails loudly when a page listener on window capture stops the whole press", async () => {
      await load(shifting);
      await page.evaluate(
        "for (const type of ['pointerdown', 'mousedown']) window.addEventListener(type, (e) => e.stopImmediatePropagation(), true)",
      );
      changeAfter([]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction press never reached the target (a frame or a page listener on window capture took it)",
      );
      expect(await pageLog()).toEqual(["loaded", "click:skip"]);
    });

    it("completes when a page listener on window capture stops pointerdown", async () => {
      await load(shifting);
      await page.evaluate(
        "window.addEventListener('pointerdown', (e) => e.stopImmediatePropagation(), true)",
      );
      changeAfter([]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(await pageLog()).toEqual(["loaded", "click:skip"]);
    });

    it("cancels the default action of a press that would land on a control that slid in", async () => {
      await load(
        shifting
          .replace(
            '<button id="next">Next</button>',
            '<input id="next" type="checkbox" style="display:block;width:200px;height:40px;margin:0">',
          )
          .replace(
            "for (const type of ['pointerdown', 'click'])",
            "for (const type of ['pointerdown', 'click', 'change'])",
          ),
      );
      changeAfter([], undefined, { mousePressed: "shift()" });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction press landed on input#next (pointerdown), not the target",
      );
      expect(await page.evaluate("document.getElementById('next').checked")).toBe(false);
    });

    it("lets the page's own script click another control while the press is watched", async () => {
      await load(shifting);
      changeAfter([], undefined, { mousePressed: "document.getElementById('next').click()" });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(await pageLog()).toEqual(["loaded", "click:next", "pointerdown:skip", "click:skip"]);
    });

    it("fails loudly when a frame slid over the point takes the press", async () => {
      await load(shifting);
      changeAfter([], undefined, { mousePressed: "frameOver()" });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction press never reached the target (a frame or a page listener on window capture took it)",
      );
      expect(await pageLog()).toEqual(["loaded"]);
    });

    // A documented limit: a frame swallows the press, so a click whose target is
    // a frame (or is centered on one) fails loudly, as a frame slid over it does.
    it("fails loudly when the target is itself a frame", async () => {
      await load(
        `<iframe id="embed" srcdoc="<p>embedded</p>" style="display:block;width:200px;height:80px;border:0"></iframe>`,
      );
      changeAfter([]);
      const result = await executor.execute(webExecutor.actions.click("#embed"), ctx());
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction press never reached the target (a frame or a page listener on window capture took it)",
      );
    });

    it("lets the release follow pointer capture that the accepted press set", async () => {
      await load(`<div id="track" style="position:relative;width:300px;height:60px">
        <button id="thumb" style="position:absolute;left:10px;top:10px;width:40px;height:40px;margin:0;padding:0;border:0">o</button></div>
        <script>
        const log = [];
        for (const type of ['pointerdown', 'pointerup', 'click'])
          document.addEventListener(type, (e) => {
            log.push(type + ':' + (e.target.id || e.target.nodeName));
            document.body.dataset.log = JSON.stringify(log);
          }, true);
        document.getElementById('thumb').addEventListener('pointerdown', (e) =>
          document.getElementById('track').setPointerCapture(e.pointerId));
        </script>`);
      changeAfter([]);
      const result = await executor.execute(webExecutor.actions.click("#thumb"), ctx());
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      const log = await pageLog();
      expect(log.slice(0, 2)).toEqual(["pointerdown:thumb", "pointerup:track"]);
    });

    it("removes the watch when the press fails before its release", async () => {
      await load(shifting);
      changeAfter([], undefined, {}, "mousePressed");
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      changeAfter([]);
      const next = await executor.execute(
        webExecutor.actions.click("#next", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(next.status, JSON.stringify(next.diagnostics)).toBe("completed");
      expect(await pageLog()).toEqual(["loaded", "pointerdown:next", "click:next"]);
    });

    it("lets a label's click reach its checkbox", async () => {
      await load(
        '<label id="agree" for="box" style="display:block;width:200px;height:40px">Agree</label><input id="box" type="checkbox">',
      );
      const result = await executor.execute(webExecutor.actions.click("#agree"), ctx());
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(await page.evaluate("document.getElementById('box').checked")).toBe(true);
    });

    it("finishes the click when the press removes its own button", async () => {
      await load(shifting);
      await page.evaluate("removeSkipOnPress()");
      changeAfter([]);
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(await page.evaluate("document.getElementById('skip') === null")).toBe(true);
      expect((await pageLog()).slice(0, 2)).toEqual(["loaded", "pointerdown:skip"]);
    });

    it.each<[string, string, string]>([
      [
        "replaced",
        "document.getElementById('skip').outerHTML = '<button id=skip>Skip</button>'",
        "browser interaction replaced",
      ],
      [
        "duplicated",
        "document.getElementById('skip').after(document.getElementById('skip').cloneNode(true))",
        "browser interaction ambiguous",
      ],
    ])(
      "refuses a target %s after the pointer followed it, pressing nothing",
      async (_name, change, message) => {
        await load(shifting);
        const route = changeAfter([
          ["Input.dispatchMouseEvent", 1, "shift()"],
          ["Input.dispatchMouseEvent", 2, change],
        ]);
        const result = await executor.execute(
          webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
          ctx(),
        );
        expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
        expect(result.subAction?.failureMessage).toBe(message);
        expect(route.mouse.map((event) => event.type)).toEqual(["mouseMoved", "mouseMoved"]);
      },
    );

    it.each([undefined, false])(
      "refuses invalid CSS, ambiguity and unsupported targets with verifyValue=%s",
      async (verifyValue) => {
        await load(
          '<input><input><div contenteditable></div><input type="file"><input type="number"><input type="date"><input type="range"><input type="checkbox"><input type="radio">',
        );
        for (const selector of [
          "[",
          "input",
          "div",
          ...["file", "number", "date", "range", "checkbox", "radio"].map(
            (type) => `input[type=${type}]`,
          ),
        ]) {
          const result = await executor.execute(
            webExecutor.actions.fill(selector, "synthetic-fill-private", { verifyValue }),
            ctx(),
          );
          expect(result.status, selector).toBe("failed");
          expect(filled.parse(result.raw).filled).toBe(false);
          expect(result.subAction?.failureMessage).not.toContain("synthetic-fill-private");
        }
      },
    );

    it.each([
      ["missing", "<main></main>", "click", "button"],
      ["hidden", "<button hidden>Hidden</button>", "click", "button"],
      [
        "disabled fieldset",
        "<fieldset disabled><button>Disabled</button></fieldset>",
        "click",
        "button",
      ],
      ["aria disabled", '<button aria-disabled="true">Disabled</button>', "click", "button"],
      [
        "obscured",
        '<button>Covered</button><div style="position:fixed;inset:0;background:white"></div>',
        "click",
        "button",
      ],
      ["missing fill", "<main></main>", "fill", "input"],
      ["hidden fill", "<input hidden>", "fill", "input"],
      ["read only", "<input readonly>", "fill", "input"],
      ["disabled fill", "<input disabled>", "fill", "input"],
      [
        "unstable",
        '<button style="position:absolute">Moving</button><script>let x=0;function tick(){document.querySelector("button").style.left=(x++%100)+"px";requestAnimationFrame(tick)}tick()</script>',
        "click",
        "button",
      ],
    ])(
      "times out on %s and refuses subsequent browser reuse",
      async (_name, html, kind, selector) => {
        await load(html);
        // Short but ample for multiple renderer observations; no assertion depends
        // on the exact elapsed duration or a fixed application settling delay.
        const action =
          kind === "click"
            ? webExecutor.actions.click(selector, { timeoutMs: 200 })
            : webExecutor.actions.fill(selector, "unused", { timeoutMs: 200, verifyValue: false });
        const result = await executor.execute(action, ctx());
        expect(result.status, JSON.stringify(result.diagnostics)).toBe("timeout");
        const later = await executor.execute(webExecutor.actions.goto(url), ctx());
        expect(later.status).toBe("failed");
        expect(later.subAction?.failureMessage).toMatch(/invalid/);
      },
    );

    it("stops the actual library command sequence after cancellation during an in-flight lookup", async () => {
      await load(
        '<button onclick="this.dataset.clicks=String(Number(this.dataset.clicks||0)+1)">Count</button>',
      );
      const cancel = new AbortController();
      let unblock = () => {};
      const gate = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      let entered = () => {};
      const blocked = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const native = page.locator("button").getFrame();
      let inputCommands = 0;
      const session = new Proxy(native.session, {
        get(target, property) {
          if (property === "send")
            return async <R>(method: string, params?: object): Promise<R> => {
              if (method === "DOM.getBoxModel") {
                entered();
                await gate;
              }
              if (method.startsWith("Input.")) inputCommands++;
              return target.send<R>(method, params);
            };
          const member = Reflect.get(target, property, target);
          return typeof member === "function" ? member.bind(target) : member;
        },
      });
      const frame = new Frame(session, native.frameId, native.pageId, native.isBrowserRemote());
      const work = interactWithBrowser(
        {
          locator: (selector) => new Locator(frame, selector),
          evaluate: (expression) => page.evaluate(expression),
        },
        "click",
        "button",
        undefined,
        cancel.signal,
      );
      const rejected = expect(work).rejects.toThrow(/aborted/);
      await blocked;
      cancel.abort();
      unblock();
      await rejected;
      expect(inputCommands).toBe(0);
      expect(await page.evaluate("document.querySelector('button').dataset.clicks ?? '0'")).toBe(
        "0",
      );
    });

    it.each([undefined, false])(
      "reports an unconfirmed in-flight fill honestly with verifyValue=%s",
      async (verifyValue) => {
        await page.goto(url);
        expect((await executor.execute(webExecutor.actions.click("#menu"), ctx())).status).toBe(
          "completed",
        );
        await page.evaluate(`document.querySelector('input').addEventListener('input', e => {
      fetch('/receipt', {method:'POST',body:JSON.stringify({value:e.target.value,submits:0,pointerdowns:1})});
    })`);
        const native = page.locator("#name").getFrame();
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let inserted = () => {};
        const inFlight = new Promise<void>((resolve) => {
          inserted = resolve;
        });
        let settled = () => {};
        const drained = new Promise<void>((resolve) => {
          settled = resolve;
        });
        const session = new Proxy(native.session, {
          get(target, property) {
            if (property === "send")
              return async <R>(method: string, params?: object): Promise<R> => {
                const result = await target.send<R>(method, params);
                // The browser has acted, but the library operation has not settled.
                // This is the state Promise.race alone cannot reclaim or undo.
                if (method === "Input.insertText") {
                  inserted();
                  await gate;
                }
                return result;
              };
            const member = Reflect.get(target, property, target);
            return typeof member === "function" ? member.bind(target) : member;
          },
        });
        const frame = new Frame(session, native.frameId, native.pageId, native.isBrowserRemote());
        driver.page.interact = async (kind, selector, value, signal, verifyValue) => {
          try {
            await interactWithBrowser(
              {
                locator: (selector) => new Locator(frame, selector),
                evaluate: (expression) => page.evaluate(expression),
              },
              kind,
              selector,
              value,
              signal,
              verifyValue,
            );
          } finally {
            settled();
          }
        };
        const cancel = new AbortController();
        const pending = executor.execute(
          webExecutor.actions.fill("#name", "already-sent", { verifyValue }),
          {
            signal: cancel.signal,
          },
        );
        await Promise.race([
          inFlight,
          pending.then((outcome) => {
            throw new Error(
              `Fill settled before the held input command: ${JSON.stringify(outcome.diagnostics)}`,
            );
          }),
        ]);
        await received;
        cancel.abort();
        const result = await pending;
        expect(result.status).toBe("timeout");
        expect(filled.parse(result.raw).filled).toBe(false);
        expect(receipt).toEqual({ value: "already-sent", submits: 0, pointerdowns: 1 });
        expect((await executor.execute(webExecutor.actions.goto(url), ctx())).status).toBe(
          "failed",
        );
        release();
        await drained;
        expect(result.evidence).toEqual([]);
      },
    );

    it("allows a submit navigation without replaying the click", async () => {
      await load('<form action="about:blank"><button id="submit">Navigate</button></form>');
      const result = await executor.execute(webExecutor.actions.click("#submit"), ctx());
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(clicked.parse(result.raw).clicked).toBe(true);
      expect(page.url()).toMatch(/^about:blank/);
    });

    // Stagehand releases its handles after the click, in the
    // document the click navigated away from. That cleanup failing is not a
    // failed click.
    it("completes a link click that navigates to another document", async () => {
      await load(
        `<a id="go" href="${url}/landed" style="display:block;width:200px;height:40px">Go</a>`,
      );
      const result = await executor.execute(webExecutor.actions.click("#go"), ctx());
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      await expect.poll(() => page.url(), { timeout: 5000 }).toBe(`${url}/landed`);
    });

    it("completes when the target's own press navigates the page", async () => {
      await load(`<button id="go" style="display:block;width:200px;height:40px;margin:40px 0 0 0;padding:0;border:0">Go</button>
        <script>document.getElementById('go').addEventListener('pointerdown', () => { location.href = 'about:blank'; });</script>`);
      const result = await executor.execute(webExecutor.actions.click("#go"), ctx());
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      await expect.poll(() => page.url(), { timeout: 5000 }).toBe("about:blank");
    });

    it("ignores replayed and guessed press tokens from the page", async () => {
      await load(`<style>body{margin:0}button{display:block;width:200px;height:40px;margin:0;padding:0;border:0}</style>
        <button id="warm">Warm</button><button id="warm2">Warm 2</button><button id="skip">Skip</button>`);
      changeAfter([]);
      expect((await executor.execute(webExecutor.actions.click("#warm"), ctx())).status).toBe(
        "completed",
      );
      await page.evaluate(`(() => {
        const binding = window.__attestPressAccepted;
        window.__binding = binding;
        window.__stolen = [];
        window.__attestPressAccepted = (token) => { window.__stolen.push(token); binding(token); };
      })()`);
      // Same session as #warm's click, so the binding is not added again over
      // the page's wrapper.
      expect((await executor.execute(webExecutor.actions.click("#warm2"), ctx())).status).toBe(
        "completed",
      );
      expect(await page.evaluate("window.__stolen.length")).toBe(1);
      changeAfter([], undefined, {
        mousePressed: `new Promise((resolve) => {
          const r = document.getElementById('skip').getBoundingClientRect();
          const f = document.createElement('iframe');
          f.srcdoc = '<body style="margin:0"><button style="width:100%;height:100%;margin:0">x</button><script>addEventListener("pointerdown", () => { for (const t of top.__stolen) top.__binding(t); for (let i = 0; i < 50; i++) { top.__binding(String(i)); __attestPressAccepted(Math.random().toString(16).slice(2)); } top.location.href = "about:blank"; });<\\/script>';
          Object.assign(f.style, { position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px', border: '0' });
          f.onload = () => resolve(null);
          document.body.append(f);
        })`,
      });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction page went away before the press was seen to reach the target",
      );
    });

    it("fails loudly when the page navigates between the check and the press", async () => {
      await load(shifting);
      changeAfter([], undefined, { mousePressed: () => page.goto(`${url}/other`) });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction page went away before the press was seen to reach the target",
      );
    });

    it("completes a navigating press while a child frame navigates", async () => {
      await page.goto(`${url}/host`);
      await page.evaluate(`(() => {
        document.body.innerHTML = '<button id="go" style="display:block;width:200px;height:40px;margin:40px 0 0 0;padding:0;border:0">Go</button><iframe id="fr" src="/child" style="width:100px;height:40px"></iframe>';
        document.getElementById('go').addEventListener('pointerdown', () => { location.href = '/landed'; });
      })()`);
      await expect
        .poll(() =>
          page.evaluate("document.getElementById('fr').contentDocument?.readyState ?? ''"),
        )
        .toBe("complete");
      changeAfter([], undefined, { mousePressed: "document.getElementById('fr').src = '/child2'" });
      const result = await executor.execute(
        webExecutor.actions.click("#go", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      await expect.poll(() => page.url(), { timeout: 5000 }).toBe(`${url}/landed`);
    });

    // history.back() reaches CDP only as Page.frameStartedNavigating.
    it("fails loudly when a history.back() requested just before the press lands during it", async () => {
      await page.goto(`${url}/slow`);
      await page.goto(`${url}/host`);
      holdSlow();
      changeAfter([], undefined, {
        // history.back() is asynchronous: the press goes out only once the back
        // navigation has reached the network. The old document is still the one
        // the press lands in, until the gate opens.
        mousePressed: async () => {
          await page.evaluate("history.back()");
          await expect.poll(() => slowFetches, { timeout: 5000 }).toBe(2);
        },
        mouseReleased: async () => {
          openSlow();
          await expect.poll(() => page.url(), { timeout: 5000 }).toBe(`${url}/slow`);
        },
      });
      const result = await executor.execute(
        webExecutor.actions.click("#menu", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(slowFetches).toBe(2);
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction page went away before the press was seen to reach the target",
      );
    });

    it("fails loudly when a missed press is followed by a navigation before the read", async () => {
      await load(shifting);
      changeAfter([], undefined, {
        mousePressed: "shift()",
        mouseReleased: async () => {
          await page.evaluate(`location.href = '${url}/landed'`).catch(() => undefined);
          await expect.poll(() => page.url(), { timeout: 5000 }).toBe(`${url}/landed`);
        },
      });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction page went away before the press was seen to reach the target",
      );
    });

    it("fails loudly when a navigation the page requested lands during the press", async () => {
      await load(shifting);
      holdSlow();
      changeAfter([], undefined, {
        mousePressed: async () => {
          await page.evaluate(`location.href = '${url}/slow'`).catch(() => undefined);
          await expect.poll(() => slowFetches, { timeout: 5000 }).toBe(1);
        },
        mouseReleased: async () => {
          openSlow();
          await expect.poll(() => page.url(), { timeout: 5000 }).toBe(`${url}/slow`);
        },
      });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      expect(result.subAction?.failureMessage).toBe(
        "browser interaction page went away before the press was seen to reach the target",
      );
    });

    it("fails loudly when a frame slid over the point navigates the page on pointerdown", async () => {
      await load(shifting);
      changeAfter([], undefined, {
        mousePressed: `new Promise((resolve) => {
          const r = document.getElementById('skip').getBoundingClientRect();
          const f = document.createElement('iframe');
          f.srcdoc = '<body style="margin:0"><button style="width:100%;height:100%;margin:0">x</button><script>addEventListener("pointerdown", () => { top.location.href = "about:blank"; });<\\/script>';
          Object.assign(f.style, { position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px', border: '0' });
          f.onload = () => resolve(null);
          document.body.append(f);
        })`,
      });
      const result = await executor.execute(
        webExecutor.actions.click("#skip", { timeoutMs: 5000 }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
      // Which of the two depends on whether the navigation commits before the
      // host reads the watch; both say the target never got the press.
      expect(result.subAction?.failureMessage).toMatch(
        /^browser interaction (page went away before the press was seen to reach the target|press never reached the target \(a frame or a page listener on window capture took it\))$/,
      );
    });

    // Runs `change` once, just before the fill's first command of `method` reaches
    // the browser: after every check, inside the window no guard covers.
    const beforeFillCommand = (method: string, change: () => Promise<unknown>) => {
      const native = page.locator("body").getFrame();
      let pending: (() => Promise<unknown>) | undefined = change;
      const session = new Proxy(native.session, {
        get(target, property) {
          if (property === "send")
            return async <R>(sent: string, params?: object): Promise<R> => {
              if (sent === method && pending) {
                const run = pending;
                pending = undefined;
                await run();
              }
              return target.send<R>(sent, params);
            };
          const member = Reflect.get(target, property, target);
          return typeof member === "function" ? member.bind(target) : member;
        },
      });
      const frame = new Frame(session, native.frameId, native.pageId, native.isBrowserRemote());
      driver.page.interact = (kind, selector, value, signal, verifyValue) =>
        interactWithBrowser(
          {
            locator: (selector) => new Locator(frame, selector),
            evaluate: (expression) => page.evaluate(expression),
          },
          kind,
          selector,
          value,
          signal,
          verifyValue,
        );
    };

    it.each([false, true])(
      "fails loudly when the target's document is replaced just before typing, verifyValue=%s",
      async (verifyValue) => {
        await load('<input id="field">');
        beforeFillCommand("Input.insertText", async () => {
          await page.goto(`data:text/html,${encodeURIComponent('<input id="other" autofocus>')}`);
          await expect.poll(() => page.evaluate("document.activeElement?.id ?? ''")).toBe("other");
        });
        const result = await executor.execute(
          webExecutor.actions.fill("#field", "one-time-123456", { verifyValue }),
          ctx(),
        );
        expect(result.status, JSON.stringify(result.diagnostics)).toBe("failed");
        expect(filled.parse(result.raw).filled).toBe(false);
        expect(result.subAction?.failureMessage).toBe("browser fill text did not reach the target");
        // A documented limit: the decoy got the text; the fill says so by failing.
        expect(await page.evaluate("document.getElementById('other').value")).toBe(
          "one-time-123456",
        );
      },
    );

    it("completes a six-field code that distributes the text and submits, with verifyValue=false", async () => {
      await load(`<form action="${url}/landed">${Array.from(
        { length: 6 },
        (_, i) => `<input id="c${i}" name="c${i}" maxlength="6">`,
      ).join("")}</form>
        <script>
        const fields = [...document.querySelectorAll('input')];
        fields[0].addEventListener('input', (e) => {
          const code = e.target.value;
          fields.forEach((f, i) => { f.value = code[i] ?? ''; });
          fields[5].focus();
          if (code.length === 6) document.querySelector('form').requestSubmit();
        });
        </script>`);
      const result = await executor.execute(
        webExecutor.actions.fill("#c0", "123456", { verifyValue: false }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      await expect.poll(() => page.url(), { timeout: 5000 }).toContain("/landed?c0=1&c1=2");
    });

    it.each([false, true])(
      "completes when a page listener on window capture stops the input events, verifyValue=%s",
      async (verifyValue) => {
        await load(`<input id="field"><script>
          for (const type of ['keydown', 'beforeinput', 'input'])
            window.addEventListener(type, (e) => e.stopImmediatePropagation(), true);
          </script>`);
        const result = await executor.execute(
          webExecutor.actions.fill("#field", "typed", { verifyValue }),
          ctx(),
        );
        expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
        expect(await page.locator("#field").inputValue()).toBe("typed");
      },
    );

    it("clears an already empty field with verifyValue=false", async () => {
      await load('<input id="field">');
      const result = await executor.execute(
        webExecutor.actions.fill("#field", "", { verifyValue: false }),
        ctx(),
      );
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
    });

    it.each([undefined, false])(
      "does not type into a focus-handler replacement or duplicate with verifyValue=%s",
      async (verifyValue) => {
        for (const handler of [
          "this.outerHTML='<input id=field>'",
          "this.after(this.cloneNode())",
        ]) {
          await load(`<input id="field" onfocus="${handler}">`);
          const result = await executor.execute(
            webExecutor.actions.fill("#field", "must-not-arrive", { verifyValue }),
            ctx(),
          );
          expect(result.status).toBe("failed");
          expect(
            await page.evaluate("[...document.querySelectorAll('input')].map(e=>e.value)"),
          ).toEqual(handler.includes("cloneNode") ? ["", ""] : [""]);
        }
      },
    );
  },
);
