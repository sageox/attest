import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { type Browser, type BrowserType, chromium, firefox, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildStaticReport } from "../../src/dashboard/report-build.js";
import { GOLDEN_RUNS_DIR } from "../fixtures/golden-runs/generate.js";

// Whether `img-src 'self'` admits a sibling file is the browser's decision, and for a page
// opened from `file://` (an opaque origin) no string assertion on the policy can settle it.
// So this opens a real report both ways, in each engine.
const ENGINES: Array<[name: string, type: BrowserType, enabled: boolean]> = [
  ["Chromium", chromium, process.env.ATTEST_TEST_CHROMIUM === "1"],
  ["Firefox", firefox, process.env.ATTEST_TEST_FIREFOX === "1"],
  ["WebKit", webkit, process.env.ATTEST_TEST_WEBKIT === "1"],
];

// Injected over the DevTools protocol, so it runs before the page's markup and outside its policy.
const RECORD_VIOLATIONS = `
  window.__violations = [];
  document.addEventListener("securitypolicyviolation", (e) => {
    window.__violations.push(e.effectiveDirective);
  });
`;

// Evaluated in the page as text: this project compiles without the DOM types.
// Resolves to each image's decoded width; 0 is a broken image.
const DRAW_EVERY_IMAGE = `(async () => {
  for (const d of document.querySelectorAll("details")) d.open = true;
  const images = [...document.querySelectorAll("img")];
  for (const img of images) {
    img.scrollIntoView();
    if (!img.complete) {
      await new Promise((done) => {
        img.addEventListener("load", done, { once: true });
        img.addEventListener("error", done, { once: true });
      });
    }
  }
  return images.map((img) => img.naturalWidth);
})()`;

interface Seen {
  widths: number[];
  violations: string[];
  scriptRan: boolean;
}

describe.each(ENGINES)("the static report's screenshots — real %s", (_name, engine, enabled) => {
  const it = test.skipIf(!enabled);
  let browser: Browser;
  let root: string;
  let runDir: string;
  let pagePath: string;
  let server: Server;
  let origin: string;
  const elsewhereHits: string[] = [];
  let elsewhere: Server;
  let elsewhereOrigin: string;

  const listen = async (s: Server): Promise<string> => {
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", () => resolve()));
    const address = s.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    return `http://127.0.0.1:${address.port}`;
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "attest-report-images-"));
    runDir = join(root, "run_browser_diagnostics");
    cpSync(join(GOLDEN_RUNS_DIR, "run_browser_diagnostics"), runDir, { recursive: true });
    pagePath = buildStaticReport({ runDir }).scenarioPages[0]?.path ?? "";

    server = createServer((req, res) => {
      const file = normalize(
        join(runDir, decodeURIComponent((req.url ?? "/").split("?")[0] ?? "")),
      );
      if (relative(runDir, file).startsWith("..")) {
        res.writeHead(403).end();
        return;
      }
      try {
        const body = readFileSync(file);
        const type = { ".html": "text/html", ".png": "image/png" }[extname(file)];
        res.writeHead(200, { "content-type": type ?? "application/octet-stream" }).end(body);
      } catch {
        res.writeHead(404).end();
      }
    });
    origin = await listen(server);
    elsewhere = createServer((req, res) => {
      elsewhereHits.push(req.url ?? "/");
      res.writeHead(404).end();
    });
    elsewhereOrigin = await listen(elsewhere);
    browser = await engine.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    for (const s of [server, elsewhere]) {
      s?.closeAllConnections();
      if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function open(url: string): Promise<Seen> {
    const page = await browser.newPage();
    try {
      await page.addInitScript(RECORD_VIOLATIONS);
      await page.goto(url, { waitUntil: "load" });
      const widths = await page.evaluate<number[]>(DRAW_EVERY_IMAGE);
      return {
        widths,
        violations: await page.evaluate<string[]>("window.__violations"),
        scriptRan: await page.evaluate<boolean>("window.__ran === true"),
      };
    } finally {
      await page.close();
    }
  }

  const fileUrl = (path: string): string => pathToFileURL(path).href;
  const httpUrl = (path: string): string =>
    `${origin}/${relative(runDir, path).split(sep).map(encodeURIComponent).join("/")}`;

  it.each([
    ["opened from disk", fileUrl],
    ["served by a static host", httpUrl],
  ])(
    "drawsEveryScreenshotWithNoPolicyViolation: %s",
    async (_name, urlOf) => {
      const html = readFileSync(pagePath, "utf8");
      const linked = [...html.matchAll(/<img [^>]*src="(\.\.\/\.\.\/scenarios\/[^"]*)"/g)];
      // Guard the guard: a page with no screenshots would pass vacuously.
      expect(linked.length).toBeGreaterThanOrEqual(2);

      const seen = await open(urlOf(pagePath));
      expect(seen.widths).toHaveLength(linked.length);
      for (const width of seen.widths) expect(width).toBeGreaterThan(0);
      expect(seen.violations).toEqual([]);
    },
    60_000,
  );

  it.each([
    ["opened from disk", fileUrl],
    ["served by a static host", httpUrl],
  ])(
    "stillRefusesScriptAndImagesFromAnywhereElse: %s",
    async (_name, urlOf) => {
      // What an escaping slip would look like: captured text that became markup.
      const tampered = join(dirname(pagePath), "tampered.html");
      writeFileSync(
        tampered,
        readFileSync(pagePath, "utf8").replace(
          "</body>",
          `<script>window.__ran = true</script>
<img src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==">
<img src="${elsewhereOrigin}/pixel.png"></body>`,
        ),
      );
      elsewhereHits.length = 0;

      const seen = await open(urlOf(tampered));
      expect(seen.scriptRan).toBe(false);
      expect(seen.widths.slice(-2)).toEqual([0, 0]);
      for (const width of seen.widths.slice(0, -2)) expect(width).toBeGreaterThan(0);
      expect(seen.violations.sort()).toEqual(["img-src", "img-src", "script-src-elem"]);
      expect(elsewhereHits).toEqual([]);
    },
    60_000,
  );
});
