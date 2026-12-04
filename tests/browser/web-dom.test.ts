import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { driverHandleFor } from "../../src/backends/shuru/guest/stagehand-launch.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { createWebExecutor, webExecutor } from "../../src/executors/web.js";
import { createBrowserResource } from "../../src/runtime/resources.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";
describe.skipIf(!enabled)("web file selection and exact DOM — real Chromium", () => {
  let stagehand: Stagehand;
  let page: ReturnType<Stagehand["context"]["pages"]>[number];
  let executor: Awaited<ReturnType<typeof createWebExecutor>>;
  let root: string;
  let file: string;
  let server: ReturnType<typeof createServer>;
  let baseUrl: string;
  let received: Buffer | undefined;
  let receivedSha256: string | undefined;
  let receiveUpload = () => {};
  const uploadReceived = new Promise<void>((resolve) => {
    receiveUpload = resolve;
  });
  // 537 bytes is the size of a real upload that failed on this path.
  const bytes = Buffer.from(Array.from({ length: 537 }, (_, index) => index % 256));
  const expectedSha256 = createHash("sha256").update(bytes).digest("hex");
  const ctx = () => ({ signal: new AbortController().signal });
  const mediaSchema = z.strictObject({
    kind: z.string(),
    sourcePresent: z.boolean(),
    error: z.number().nullable(),
  });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "attest-web-dom-"));
    file = join(root, "synthetic.bin");
    await writeFile(file, bytes);
    // A valid silent PCM WAV proves decoded media facts, not audible playback.
    const wav = Buffer.alloc(44 + 16000);
    wav.write("RIFF");
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(16000, 40);
    server = createServer(async (req, res) => {
      if (req.url === "/upload" || req.url === "/delayed-upload") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const form = await new Request("http://local/upload", {
          method: "POST",
          headers: { "content-type": req.headers["content-type"] ?? "" },
          body: Buffer.concat(chunks),
        }).formData();
        received = Buffer.from(await (form.get("file") as File).arrayBuffer());
        receivedSha256 = createHash("sha256").update(received).digest("hex");
        receiveUpload();
        if (req.url === "/delayed-upload") {
          res.setHeader("content-type", "text/html");
          res.end(`<!doctype html><title>Upload acknowledged</title><main>
            <h1 id="ack" data-sha256="${receivedSha256}" data-bytes="${received.length}">Received ${received.length} bytes</h1>
          </main>`);
          return;
        }
        res.end("received");
        return;
      }
      if (req.url === "/valid.wav") {
        res.setHeader("content-type", "audio/wav");
        res.end(wav);
        return;
      }
      if (req.url === "/broken.wav") {
        res.setHeader("content-type", "audio/wav");
        res.end("invalid audio");
        return;
      }
      if (req.url === "/delayed-form") {
        res.setHeader("content-type", "text/html");
        // The in-page delay makes the selector observation active before an
        // ordinary form navigation replaces its document. It remains far below
        // the action's 15-second budget on loaded development machines.
        res.end(`<!doctype html><title>Delayed multipart upload</title><main>
          <form action="/delayed-upload" method="post" enctype="multipart/form-data">
            <input hidden id="delayed-file" type="file" name="file">
            <button id="delayed-submit">Submit delayed upload</button>
          </form>
        </main><script>
          const form = document.querySelector('form');
          form.addEventListener('submit', event => {
            event.preventDefault();
            setTimeout(() => form.submit(), 1500);
          }, { once: true });
        </script>`);
        return;
      }
      res.setHeader("content-type", "text/html");
      res.end(`<!doctype html><title>Synthetic browser evidence</title><main><h1>Exact summary</h1>
        <p id="summary" data-kind="summary">Rendered <b>summary</b><span hidden>hidden</span></p>
        <span data-speaker="speaker-1">Synthetic speaker</span><time datetime="PT12S">00:12</time>
        <form action="/upload" method="post" enctype="multipart/form-data"><input hidden id="file" type="file" name="file"><button>Submit selected file</button></form>
        <input id="text"><input class="ambiguous" type="file"><input class="ambiguous" type="file">
        <audio id="valid" src="/valid.wav" preload="auto"></audio><audio id="nested" preload="none"><source src="/valid.wav"></audio>
        <video id="empty"></video><audio id="broken" src="/broken.wav"></audio></main>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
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
    const driver = driverHandleFor(stagehand, page);
    const browser = await createBrowserResource(
      async () => ({ page: driver, filesystem: "shared", close: async () => stagehand.close() }),
      { artifactsDir: root },
    );
    executor = await createWebExecutor(
      webExecutor.defaults,
      createFixedSessionResources({ browser: browser.resource }),
    );
    await page.goto(baseUrl);
  }, 60_000);

  afterAll(async () => {
    await executor?.dispose?.();
    await stagehand?.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("keeps selected bytes alive through later browser submission and writes real action screenshots", async () => {
    const picked = await executor.execute(webExecutor.actions.setInputFiles("#file", file), ctx());
    expect(picked.status).toBe("completed");
    expect(z.strictObject({ selected: z.literal(true) }).parse(picked.raw).selected).toBe(true);
    const screenshot = picked.evidence?.find((ref) => ref.kind === "screenshot");
    expect(screenshot?.path).toMatch(/-setInputFiles.png$/);
    if (!screenshot) throw new Error("missing screenshot");
    const png = await readFile(join(root, screenshot.path));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    // A separate dispatched observation and event-loop turn precede submission;
    // no duration sleep can make a deleted backing file become readable again.
    const inspected = await executor.execute(
      webExecutor.actions.inspect("#file", {
        project: "el => ({count: el.files.length})",
        schema: z.toJSONSchema(z.strictObject({ count: z.number() })),
      }),
      ctx(),
    );
    expect(inspected.status).toBe("completed");
    await page.locator("button").click();
    // A body may still belong to the old document; the receiver acknowledgement
    // is the barrier that proves multipart bytes arrived under browser load.
    await uploadReceived;
    expect(received).toEqual(bytes);
    expect(await readFile(file)).toEqual(bytes);
    await executor.dispose?.();
    expect(existsSync(file)).toBe(true);
    expect(await page.evaluate("document.title")).toBeDefined();
    await page.goto(baseUrl);
  });

  it("continues a selector wait across delayed multipart form navigation", async () => {
    await page.goto(`${baseUrl}/delayed-form`);
    received = undefined;
    receivedSha256 = undefined;
    const picked = await executor.execute(
      webExecutor.actions.setInputFiles("#delayed-file", file),
      ctx(),
    );
    expect(picked.status).toBe("completed");

    const waiting = executor.execute(
      webExecutor.actions.waitFor({ selector: "#ack[data-sha256]", timeoutMs: 15_000 }),
      ctx(),
    );
    await page.locator("#delayed-submit").click();
    const waited = await waiting;

    expect(waited.status).toBe("completed");
    const waitRaw = z
      .strictObject({
        satisfied: z.literal(true),
        waitedMs: z.number(),
        selector: z.literal("#ack[data-sha256]"),
        textContains: z.null(),
        hydrated: z.null(),
        gone: z.null(),
      })
      .parse(waited.raw);
    expect(waitRaw.waitedMs).toBeLessThan(15_000);
    expect(received).toEqual(bytes);
    expect(receivedSha256).toBe(expectedSha256);

    const ackSchema = z.strictObject({
      sha256: z.string(),
      bytes: z.number().int(),
      text: z.string(),
    });
    const inspected = await executor.execute(
      webExecutor.actions.inspect("#ack", {
        project:
          "el => ({sha256: el.getAttribute('data-sha256'), bytes: Number(el.getAttribute('data-bytes')), text: el.innerText})",
        schema: z.toJSONSchema(ackSchema),
      }),
      ctx(),
    );
    expect(inspected.status).toBe("completed");
    expect(z.strictObject({ data: ackSchema }).parse(inspected.raw).data).toEqual({
      sha256: expectedSha256,
      bytes: bytes.length,
      text: `Received ${bytes.length} bytes`,
    });
    await page.goto(baseUrl);
  });

  it("fails missing, ambiguous and non-file targets and missing files with actual failure evidence", async () => {
    for (const [selector, path] of [
      ["#absent", file],
      [".ambiguous", file],
      ["#text", file],
      ["#file", `${file}.missing`],
      ["#file", root],
    ]) {
      const outcome = await executor.execute(
        webExecutor.actions.setInputFiles(selector, path),
        ctx(),
      );
      expect(outcome.status).toBe("failed");
      expect(z.strictObject({ selected: z.literal(false) }).parse(outcome.raw).selected).toBe(
        false,
      );
      expect(outcome.evidence?.some((ref) => ref.path.endsWith("-setInputFiles.png"))).toBe(true);
    }
  });

  it("rejects an unreadable input without deleting the fixture", async () => {
    await chmod(file, 0);
    try {
      const out = await executor.execute(webExecutor.actions.setInputFiles("#file", file), ctx());
      expect(out.status).toBe("failed");
      expect(out.subAction?.failureMessage).toMatch(/unreadable/);
      expect(existsSync(file)).toBe(true);
    } finally {
      await chmod(file, 0o600);
    }
  });

  it("observes media element kind, source fallback and actual decoder errors exactly", async () => {
    await page.evaluate(
      "Promise.all([new Promise(r => { const a=document.querySelector('#valid'); if(a.readyState)r();else a.addEventListener('loadeddata',r,{once:true}); }), new Promise(r => { const a=document.querySelector('#broken'); if(a.error)r();else a.addEventListener('error',r,{once:true}); })])",
    );
    for (const [selector, expected] of [
      ["#valid", { kind: "audio", sourcePresent: true, error: null }],
      ["#nested", { kind: "audio", sourcePresent: true, error: null }],
      ["#empty", { kind: "video", sourcePresent: false, error: null }],
      ["#broken", { kind: "audio", sourcePresent: true, error: 4 }],
    ] as const) {
      const out = await executor.execute(
        webExecutor.actions.inspect(selector, {
          project:
            "el => ({kind: el.localName, sourcePresent: Boolean(el.currentSrc || el.getAttribute('src')?.trim() || el.querySelector('source[src]')?.getAttribute('src')?.trim()), error: el.error ? el.error.code : null})",
          schema: z.toJSONSchema(mediaSchema),
        }),
        ctx(),
      );
      expect(out.status).toBe("completed");
      expect(z.strictObject({ data: mediaSchema }).parse(out.raw).data).toEqual(expected);
      expect(out.llm).toEqual([]);
    }
  });

  it("returns exact rendered text and attributes, with schema and non-JSON rejection", async () => {
    const schema = z.strictObject({
      text: z.string(),
      kind: z.string(),
      speakers: z.array(z.string()),
      timestamp: z.string(),
    });
    const out = await executor.execute(
      webExecutor.actions.inspect("main", {
        project:
          "el => ({text: el.querySelector('#summary').innerText, kind: el.querySelector('#summary').getAttribute('data-kind'), speakers: [...el.querySelectorAll('[data-speaker]')].map(s=>s.innerText), timestamp: el.querySelector('time').getAttribute('datetime')})",
        schema: z.toJSONSchema(schema),
      }),
      ctx(),
    );
    expect(out.status).toBe("completed");
    expect(z.strictObject({ data: schema }).parse(out.raw).data).toEqual({
      text: "Rendered summary",
      kind: "summary",
      speakers: ["Synthetic speaker"],
      timestamp: "PT12S",
    });
    for (const [selector, project] of [
      ["#missing", "el=>({})"],
      ["audio", "el=>({})"],
      ["main", "el=>({text:undefined})"],
      ["main", "el=>({text:NaN})"],
      ["main", "el=>({text:el})"],
      ["main", "el=>({text:3})"],
      ["main", "el=>{throw new Error('page-secret')}"],
      ["main", "el=>{const x={};x.x=x;return x}"],
    ]) {
      const failed = await executor.execute(
        webExecutor.actions.inspect(selector, {
          project,
          schema: z.toJSONSchema(z.strictObject({ text: z.string() })),
        }),
        ctx(),
      );
      expect(failed.status).toBe("failed");
      expect(z.strictObject({ data: z.null() }).parse(failed.raw).data).toBeNull();
      expect(failed.subAction?.failureMessage).not.toMatch(/page-secret/);
    }
  });

  it("fails a pending selector wait when the Chromium target closes permanently", async () => {
    const waiting = executor.execute(
      webExecutor.actions.waitFor({ selector: "#never-appears", timeoutMs: 15_000 }),
      ctx(),
    );
    await page.close();
    const waited = await waiting;

    expect(waited.status).toBe("failed");
    expect(
      z
        .strictObject({
          satisfied: z.literal(false),
          waitedMs: z.number(),
          selector: z.null(),
          textContains: z.null(),
          hydrated: z.null(),
          gone: z.null(),
        })
        .parse(waited.raw).satisfied,
    ).toBe(false);
    expect(waited.subAction?.failureMessage).toMatch(
      /Session with given id not found|target closed|Target page.*closed/i,
    );
  });
});
