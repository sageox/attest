import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processSnapshotSchema } from "../../src/contracts/cli-process.js";
import { buildSubprocLogHtml } from "../../src/dashboard/view-model.js";
import { PROCESS_STREAM_BYTES, ProcessOutputHistory } from "../../src/runtime/process-output.js";
import { createSecretRedactor } from "../../src/runtime/redaction.js";
import { type SubprocRunner, createSubprocRunner } from "../../src/runtime/subproc.js";

const runners: SubprocRunner[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const runner of runners.splice(0)) await runner.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function setup(
  options: Parameters<typeof createSubprocRunner>[0] extends infer T
    ? Omit<T, "artifactsDir">
    : never = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "attest-live-"));
  dirs.push(dir);
  const runner = createSubprocRunner({ artifactsDir: dir, ...options });
  runners.push(runner);
  return { runner, dir };
}
const node = (script: string) => ({ command: process.execPath, args: ["-e", script] });
const echo = `process.stdin.setEncoding('utf8'); process.stdout.write('ready\\n'); process.stdin.on('data', data => process.stdout.write(data)); process.stdin.on('end', () => process.exit(0));`;
function handleOf(raw: { handle: string | null }): string {
  expect(raw.handle).toBeTypeOf("string");
  return raw.handle as string;
}

describe("live subprocess dispatch resource", () => {
  it("keeps a child and immutable start evidence across input, later waits and final exit", async () => {
    const { runner, dir } = await setup();
    const started = await runner.start({
      ...node(echo),
      stdin: "first\n",
      until: { pattern: { source: "first" } },
    });
    expect(started.status).toBe("completed");
    expect(started.raw.completion).toBeNull();
    const handle = handleOf(started.raw);
    const firstPath = started.evidence[0]?.path;
    expect(firstPath).toBeDefined();
    const firstBytes = await readFile(join(dir, firstPath as string), "utf8");
    const first = processSnapshotSchema.parse(JSON.parse(firstBytes));
    expect(first.completion).toBeNull();
    expect(first.stdinBytes).toBe(6);
    expect(buildSubprocLogHtml(firstBytes)).toContain("Awaiting completion");
    const written = await runner.write({ handle, text: "second\nthird\n" });
    expect(written.raw.bytesWritten).toBe(13);
    const second = await runner.waitFor({
      handle,
      after: started.raw.match?.cursor,
      pattern: { source: "(?<word>second)" },
    });
    expect(second.raw.match?.namedGroups).toEqual({ word: "second" });
    const third = await runner.waitFor({
      handle,
      after: second.raw.match?.cursor,
      pattern: { source: "third" },
    });
    expect(third.status).toBe("completed");
    expect(await readFile(join(dir, firstPath as string), "utf8")).toBe(firstBytes);
    await runner.write({ handle, text: "", end: true });
    const ended = await runner.waitForExit({ handle });
    expect(ended.status).toBe("completed");
    expect(ended.raw.completion?.exitCode).toBe(0);
    const final = processSnapshotSchema.parse(
      JSON.parse(await readFile(join(dir, ended.evidence[0]?.path as string), "utf8")),
    );
    expect(final.completion?.stdout).toBe("ready\nfirst\nsecond\nthird\n");
    expect((await runner.stop({ handle })).raw.completion).toEqual(ended.raw.completion);
    expect((await runner.write({ handle, text: "late" })).status).toBe("failed");
  });
  it("retains a child after a local deadline and removes the successful start's abort listener", async () => {
    const { runner } = await setup();
    const controller = new AbortController();
    const start = await runner.start({
      ...node(echo),
      signal: controller.signal,
      until: { pattern: { source: "ready" } },
    });
    const handle = handleOf(start.raw);
    controller.abort();
    const timed = await runner.waitFor({ handle, pattern: { source: "later" }, timeoutMs: 5 });
    expect(timed.status).toBe("timeout");
    expect(timed.raw.completion).toBeNull();
    await runner.write({ handle, text: "later\n" });
    expect((await runner.waitFor({ handle, pattern: { source: "later" } })).status).toBe(
      "completed",
    );
    expect((await runner.stop({ handle })).raw.completion?.signal).toBe("SIGTERM");
  });
  it("fails unmatched EOF but observes exit 1 as completed, including final unterminated output", async () => {
    const { runner } = await setup();
    const start = await runner.start(node("process.stdout.write('final');process.exitCode=1"));
    const handle = handleOf(start.raw);
    const match = await runner.waitFor({ handle, pattern: { source: "final" } });
    expect(match.raw.match?.text).toBe("final");
    const result = await runner.waitForExit({ handle });
    expect(result.status).toBe("completed");
    expect(result.raw.completion?.exitCode).toBe(1);
    const missing = await runner.waitFor({ handle, pattern: { source: "absent" } });
    expect(missing.status).toBe("failed");
    expect(missing.diagnostics[0]?.code).toBe("attest.cli.output-not-observed");
    expect(missing.raw.completion?.exitCode).toBe(1);
  });
  it("validates patterns before spawning and never offers a handle for startup failure", async () => {
    const { runner } = await setup();
    expect((await runner.start({ command: "/missing/command" })).raw.handle).toBeNull();
    expect(
      (await runner.start({ ...node(echo), until: { pattern: { source: "x", flags: "g" } } }))
        .status,
    ).toBe("failed");
    expect((await runner.start({ ...node(echo), signal: AbortSignal.abort() })).status).toBe(
      "timeout",
    );
    expect((await runner.waitForExit({ handle: "another-session" })).status).toBe("failed");
  });
  it("bounds live admission and evicts only terminal handles", async () => {
    const { runner } = await setup({ maxLiveProcesses: 1, maxRetainedProcesses: 1 });
    const first = handleOf(
      (await runner.start({ ...node(echo), until: { pattern: { source: "ready" } } })).raw,
    );
    expect((await runner.start(node(echo))).diagnostics[0]?.code).toBe("attest.cli.process-limit");
    await runner.stop({ handle: first });
    const next = handleOf((await runner.start(node(echo))).raw);
    await runner.stop({ handle: next });
    expect((await runner.stop({ handle: first })).status).toBe("failed");
    expect((await runner.stop({ handle: next })).status).toBe("completed");
  });
  it("kills a descendant holding inherited pipes after its parent exits", async () => {
    const { runner } = await setup();
    const child =
      "process.on('SIGTERM',()=>{});console.log('descendant-ready');setInterval(()=>{},1000)";
    const script = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:['ignore','inherit','inherit']}).unref()`;
    const start = await runner.start({
      ...node(script),
      until: { pattern: { source: "descendant-ready" } },
    });
    expect(start.raw.completion).toBeNull();
    const stopped = await runner.stop({ handle: handleOf(start.raw) });
    expect(stopped.status).toBe("completed");
    expect(stopped.raw.completion?.terminationReason).toBe("stopped");
  });
  it("cleans failed readiness, invocation abort, and lifetime expiry", async () => {
    const { runner } = await setup();
    const failed = await runner.start({
      ...node(echo),
      until: { pattern: { source: "absent" } },
      timeoutMs: 50,
    });
    expect(failed.status).toBe("timeout");
    expect(failed.raw.completion).not.toBeNull();
    const abort = new AbortController();
    const active = await runner.start({ ...node(echo), until: { pattern: { source: "ready" } } });
    const waiting = runner.waitForExit({ handle: handleOf(active.raw), signal: abort.signal });
    abort.abort();
    expect((await waiting).status).toBe("timeout");
    const limited = await runner.start({ ...node(echo), maxLifetimeMs: 50 });
    expect(
      (await runner.waitForExit({ handle: handleOf(limited.raw) })).raw.completion
        ?.terminationReason,
    ).toBe("lifetime-expired");
  });
  it("session close warns once and publishes terminal bytes before returning", async () => {
    const { runner, dir } = await setup();
    const started = await runner.start({ ...node(echo), until: { pattern: { source: "ready" } } });
    await Promise.all([runner.close(), runner.close()]);
    const warnings = runner
      .cleanupDiagnostics()
      .filter((d) => d.code === "attest.cli.unfinished-process-cleaned");
    expect(warnings).toHaveLength(1);
    const final = await runner.stop({ handle: handleOf(started.raw) });
    expect(
      processSnapshotSchema.parse(
        JSON.parse(await readFile(join(dir, final.evidence[0]?.path as string), "utf8")),
      ).completion,
    ).not.toBeNull();
    expect((await runner.start(node(echo))).status).toBe("failed");
  });
  it("keeps raw URL captures while redacting snapshots and withholding partial lines", async () => {
    const secret = "known-secret-value";
    const { runner, dir } = await setup({
      secrets: [secret],
      redact: createSecretRedactor([secret]),
    });
    const script = `process.stdout.write('https://example.test/auth?token=${secret}\\npartial-${secret}');process.stdin.resume();`;
    const start = await runner.start({
      ...node(script),
      until: { pattern: { source: "https://\\S+" } },
    });
    expect(start.raw.match?.text).toBe(`https://example.test/auth?token=${secret}`);
    const snapshot = processSnapshotSchema.parse(
      JSON.parse(await readFile(join(dir, start.evidence[0]?.path as string), "utf8")),
    );
    expect(snapshot.stdout).not.toContain(secret);
    expect(snapshot.stdout).toContain("incomplete line withheld");
    expect(snapshot.args.join(" ")).not.toContain(secret);
  });
});

describe("output history framing and retention", () => {
  const history = () => new ProcessOutputHistory((s) => s, []);
  it("decodes split UTF-8, complete CRLF lines, and independent match-end cursors", () => {
    const h = history();
    const bytes = Buffer.from("café\r\nnext\n");
    h.append(bytes.subarray(0, 4));
    expect(h.match("h", { pattern: { source: "caf" } }, /caf/)).toBeNull();
    h.append(bytes.subarray(4));
    const one = h.match("h", { pattern: { source: ".+" } }, /.+/);
    expect(one?.text).toBe("café");
    const two = h.match("h", { pattern: { source: ".+" }, after: one?.cursor }, /.+/);
    expect(two?.text).toBe("next");
    expect(h.match("h", { pattern: { source: "café" } }, /café/)?.text).toBe("café");
    expect(() => h.match("foreign", { pattern: { source: "." }, after: one?.cursor }, /./)).toThrow(
      "Cursor",
    );
  });
  it("supports text prompts without claiming they are complete lines", () => {
    const h = history();
    h.append(Buffer.from("Enter code: "));
    expect(h.match("h", { pattern: { source: "code" } }, /code/)).toBeNull();
    expect(h.match("h", { mode: "text", pattern: { source: "code: " } }, /code: /)?.text).toBe(
      "code: ",
    );
  });
  it("reports expired cursors and never matches a truncated line tail as a full line", () => {
    const h = history();
    h.append(Buffer.from("a"));
    const cursor = h.match("h", { mode: "text", pattern: { source: "a" } }, /a/)?.cursor;
    h.append(Buffer.from(`${"x".repeat(PROCESS_STREAM_BYTES)}tail\nvalid\n`));
    expect(() => h.match("h", { after: cursor, pattern: { source: "tail" } }, /tail/)).toThrow(
      "expired",
    );
    const atHead = Buffer.from(JSON.stringify(["h", "stdout", h.start])).toString("base64url");
    expect(h.match("h", { after: atHead, pattern: { source: "tail" } }, /tail/)).toBeNull();
    expect(h.match("h", { after: atHead, pattern: { source: "valid" } }, /valid/)?.text).toBe(
      "valid",
    );
  });
  it("withholds known secrets split across chunks and lines, and omits oversized unfinished lines", () => {
    const secret = "first\nsecond";
    const h = new ProcessOutputHistory(createSecretRedactor([secret]), [secret]);
    h.append(Buffer.from("first\nsec"));
    expect(h.evidenceText()).not.toContain("first");
    h.append(Buffer.from("ond\n"));
    expect(h.evidenceText()).not.toContain("second");
    h.append(Buffer.from("z".repeat(PROCESS_STREAM_BYTES + 1)));
    h.append(Buffer.from("tail\nclean\n"));
    expect(h.evidenceText()).not.toContain("tail");
    expect(h.evidenceText()).toContain("clean");
  });
  it("withholds a multi-line secret printed without the spaces it was registered with", () => {
    const secret = "  first-secret-line\nsecond-secret-line\n";
    const h = new ProcessOutputHistory(createSecretRedactor([secret]), [secret]);
    h.append(Buffer.from("first-secret-line\n"));
    h.append(Buffer.from("second-secret-line\nclean\n"));
    h.finish();
    expect(h.evidenceText()).toBe("<redacted-secret>\nclean\n");
  });
  it("masks a secret in wrapped base64 written one line at a time", () => {
    // Synthetic, long enough to cross the 76-column break of `base64`.
    const secret = `synthetic-b64-capability-7f3a-${"q7".repeat(20)}`;
    const encoded = Buffer.from(`id:${secret}`).toString("base64");
    const lines = encoded.match(/.{1,76}/g) as string[];
    expect(lines.length).toBeGreaterThan(1);
    const h = new ProcessOutputHistory(createSecretRedactor([secret]), [secret]);
    h.append(Buffer.from("$ base64 token\n"));
    for (const line of lines) {
      h.append(Buffer.from(`${line}\n`));
      // A full-width line is not published until its block ends.
      if (line.length === 76) expect(h.evidenceText()).not.toContain(line.slice(8, 40));
    }
    h.append(Buffer.from("done\n"));
    const text = h.evidenceText();
    expect(text).toContain("<redacted-secret>");
    expect(text.endsWith("done\n")).toBe(true);
    const joined = text.replace(/\n/g, "");
    for (let at = 8; at + 12 <= encoded.length - 8; at += 4)
      expect(joined).not.toContain(encoded.slice(at, at + 12));
    const plain = new ProcessOutputHistory(createSecretRedactor([secret]), [secret]);
    const other = (
      Buffer.from("p".repeat(150))
        .toString("base64")
        .match(/.{1,76}/g) as string[]
    )
      .map((line) => `${line}\n`)
      .join("");
    for (const line of other.match(/.*\n/g) as string[]) plain.append(Buffer.from(line));
    plain.append(Buffer.from("done\n"));
    expect(plain.evidenceText()).toBe(`${other}done\n`);
  });

  it("masks a private key block written one line at a time", () => {
    // Assembled so no line here reads as a key to a secret scanner.
    const begin = ["-----BEGIN RSA ", "PRIVATE KEY-----"].join("");
    const end = ["-----END RSA ", "PRIVATE KEY-----"].join("");
    // A last line shorter than a wrapped one, as a real block ends.
    const body = ["U3ludGgzdGljS2V5".repeat(4), "TWF0ZXJpYWwwMDAw".repeat(4), "U3ludGgzdGlj"];
    const h = new ProcessOutputHistory(createSecretRedactor([]), []);
    h.append(Buffer.from("$ cat key\n"));
    for (const line of [begin, ...body]) {
      h.append(Buffer.from(`${line}\n`));
      expect(h.evidenceText()).toBe("$ cat key\n\n[incomplete line withheld]");
    }
    h.append(Buffer.from(`${end}\ndone\n`));
    expect(h.evidenceText()).toBe("$ cat key\n<redacted>\ndone\n");
    // A block the stream ends inside is masked to its end.
    const cut = new ProcessOutputHistory(createSecretRedactor([]), []);
    for (const line of [begin, ...body]) cut.append(Buffer.from(`${line}\n`));
    cut.finish();
    expect(cut.evidenceText()).toBe("<redacted>");
    // The BEGIN and END lines are seen when a chunk boundary falls inside them.
    const split = new ProcessOutputHistory(createSecretRedactor([]), []);
    split.append(Buffer.from(`${begin.slice(0, 18)}`));
    split.append(Buffer.from(`${begin.slice(18)}\n${body[0]}\n${body[2]}\n`));
    expect(split.evidenceText()).toBe("\n[incomplete line withheld]");
    split.append(Buffer.from(end.slice(0, 16)));
    expect(split.evidenceText()).toBe("\n[incomplete line withheld]");
    split.append(Buffer.from(`${end.slice(16)}\ndone\n`));
    expect(split.evidenceText()).toBe("<redacted>\ndone\n");
  });

  it("holds a PGP private key block until its END line, and no public one", () => {
    const begin = ["-----BEGIN PGP ", "PRIVATE KEY BLOCK-----"].join("");
    const end = ["-----END PGP ", "PRIVATE KEY BLOCK-----"].join("");
    const body = ["", "lQOYBFSynth3tic".repeat(4), "TWF0ZXJpYWwwMDAw".repeat(4), "=AbCd"];
    const h = new ProcessOutputHistory(createSecretRedactor([]), []);
    h.append(Buffer.from("$ gpg --export-secret-keys -a\n"));
    for (const line of [begin, ...body]) {
      h.append(Buffer.from(`${line}\n`));
      expect(h.evidenceText()).toBe("$ gpg --export-secret-keys -a\n\n[incomplete line withheld]");
    }
    h.append(Buffer.from(`${end}\ndone\n`));
    expect(h.evidenceText()).toBe("$ gpg --export-secret-keys -a\n<redacted>\ndone\n");
    const pub = new ProcessOutputHistory(createSecretRedactor([]), []);
    pub.append(Buffer.from("-----BEGIN PGP PUBLIC KEY BLOCK-----\n"));
    expect(pub.evidenceText()).toBe("-----BEGIN PGP PUBLIC KEY BLOCK-----\n");
  });

  it("keeps a private key block whole when another secret holds back its last lines", () => {
    const begin = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const end = ["-----END ", "PRIVATE KEY-----"].join("");
    // A known multi-line value that opens the way the block ends.
    const secret = `=\n${end}\nnever-printed-0001`;
    const h = new ProcessOutputHistory(createSecretRedactor([secret]), [secret]);
    const body = ["U3ludGgzdGljS2V5".repeat(4), "TWF0ZXJpYWwwMDAw".repeat(4), "U3ludGgzdGljS2U="];
    for (const line of [begin, ...body, end]) h.append(Buffer.from(`${line}\n`));
    expect(h.evidenceText()).toBe("\n[incomplete line withheld]");
    h.append(Buffer.from("done\n"));
    expect(h.evidenceText()).toBe("<redacted>\ndone\n");
  });

  it("publishes a certificate block line by line, with no hold", () => {
    const h = new ProcessOutputHistory(createSecretRedactor([]), []);
    h.append(Buffer.from("-----BEGIN CERTIFICATE-----\n"));
    expect(h.evidenceText()).toBe("-----BEGIN CERTIFICATE-----\n");
    h.append(Buffer.from("U3ludGgzdGlj\n-----END CERTIFICATE-----\n"));
    expect(h.evidenceText()).toBe(
      "-----BEGIN CERTIFICATE-----\nU3ludGgzdGlj\n-----END CERTIFICATE-----\n",
    );
  });

  it("omits a private key block that outgrew the evidence buffer", () => {
    const begin = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const end = ["-----END ", "PRIVATE KEY-----"].join("");
    const line = `${"U3ludGgzdGljS2V5".repeat(4)}\n`;
    const h = new ProcessOutputHistory(createSecretRedactor([]), []);
    h.append(Buffer.from(`${begin}\n`));
    const lines = Math.ceil(PROCESS_STREAM_BYTES / line.length) + 2_000;
    for (let written = 0; written < lines; written += 1_000)
      h.append(Buffer.from(line.repeat(1_000)));
    h.append(Buffer.from(`U3ludGgzdGlj\n${end}\ndone\n`));
    h.finish();
    const text = h.evidenceText();
    expect(text).not.toContain("U3ludGgzdGlj");
    expect(text.endsWith("done\n")).toBe(true);
  });

  it("omits an outgrown private key block to its END line, past its short lines", () => {
    const begin = ["-----BEGIN RSA ", "PRIVATE KEY-----"].join("");
    const end = ["-----END RSA ", "PRIVATE KEY-----"].join("");
    const h = new ProcessOutputHistory(createSecretRedactor([]), []);
    // The buffer overflows on the BEGIN line, so the header lines come after.
    h.append(Buffer.from(`${"x".repeat(PROCESS_STREAM_BYTES)}\n${begin}\n`));
    h.append(Buffer.from("Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,0123SYNTH\n\n"));
    h.append(Buffer.from(`${"U3ludGgzdGljS2V5".repeat(4)}\nU3ludGgzdGlj\n`));
    h.append(Buffer.from(`${end}\ndone\n`));
    h.finish();
    expect(h.evidenceText()).toBe("[earlier output omitted]\ndone\n");
  });

  it("keeps a wrapped base64 block whole when another secret holds back its last line", () => {
    const secret = `synthetic-b64-capability-7f3a-${"q7".repeat(20)}`;
    const encoded = Buffer.from(`id:${secret}`).toString("base64");
    const lines = encoded.match(/.{1,76}/g) as string[];
    expect(lines.length).toBe(2);
    // A second known value opens with the block's last line, so that line is
    // held as an unfinished secret while the line before it could be flushed.
    const second = `${lines[1]}\nnever`;
    const secrets = [secret, second];
    const h = new ProcessOutputHistory(createSecretRedactor(secrets), secrets);
    for (const line of lines) h.append(Buffer.from(`${line}\n`));
    expect(h.evidenceText()).not.toContain((lines[0] as string).slice(8, 40));
    h.append(Buffer.from("done\n"));
    const text = h.evidenceText();
    expect(text).toContain("<redacted-secret>");
    expect(text.endsWith("done\n")).toBe(true);
    const joined = text.replace(/\n/g, "");
    for (let at = 8; at + 12 <= encoded.length - 8; at += 4)
      expect(joined).not.toContain(encoded.slice(at, at + 12));
  });

  it("omits the rest of a wrapped base64 block that outgrew the evidence buffer", () => {
    // The secret's encoding straddles the point where the held block is dropped.
    const secret = `synthetic-b64-capability-7f3a-${"q7".repeat(200)}`;
    const h = new ProcessOutputHistory(createSecretRedactor([secret]), [secret]);
    const fillerBytes = PROCESS_STREAM_BYTES - 150;
    const encoded = Buffer.from(
      `${"h".repeat(fillerBytes - (fillerBytes % 3))}${secret}tail`,
    ).toString("base64");
    const lines = encoded.match(/.{1,76}/g) as string[];
    h.append(Buffer.from("before\n"));
    for (const line of lines) h.append(Buffer.from(`${line}\n`));
    h.append(Buffer.from("clean\n"));
    const text = h.evidenceText();
    expect(text.endsWith("clean\n")).toBe(true);
    expect(text.startsWith("[earlier output omitted]\n")).toBe(true);
    expect(text).not.toMatch(/[A-Za-z0-9+/]{40}/);
  });

  it("omits a multi-line secret that starts in the line ending an oversized block", () => {
    // Synthetic, PEM-shaped: its first line is the one that ends the omission.
    const key = `-----BEGIN SYNTHETIC KEY-----\n${"k7Qp".repeat(12)}\n${"m3Zx".repeat(12)}\n-----END SYNTHETIC KEY-----`;
    const h = new ProcessOutputHistory(createSecretRedactor([key]), [key]);
    const line = `${"QUJD".repeat(19)}\n`;
    for (let size = 0; size <= PROCESS_STREAM_BYTES; size += line.length)
      h.append(Buffer.from(line));
    for (const part of `${key}\nclean\n`.match(/.*\n/g) as string[]) h.append(Buffer.from(part));
    const text = h.evidenceText();
    expect(text.endsWith("clean\n")).toBe(true);
    expect(text).not.toContain("k7Qp");
    expect(text).not.toContain("m3Zx");
    expect(text).not.toContain("SYNTHETIC");
    // A line that only resembles the secret's opening ends the omission as before.
    const other = new ProcessOutputHistory(createSecretRedactor([key]), [key]);
    for (let size = 0; size <= PROCESS_STREAM_BYTES; size += line.length)
      other.append(Buffer.from(line));
    for (const part of ["-----BEGIN SYNTHETIC KEY-----\n", "not the key\n", "clean\n"])
      other.append(Buffer.from(part));
    expect(other.evidenceText()).toBe("[earlier output omitted]\nclean\n");
  });

  it("omits a multi-line secret whose long first line is where the buffer overflowed", () => {
    // The first line is longer than a wrapped line's end, and unfinished at the overflow.
    const key = `opening-${"k7Qp ".repeat(30)}\n${"m3Zx".repeat(12)}\nlast-line-of-the-synthetic-value`;
    const h = new ProcessOutputHistory(createSecretRedactor([key]), [key]);
    h.append(Buffer.from("z".repeat(PROCESS_STREAM_BYTES)));
    h.append(Buffer.from(` ${key.slice(0, 100)}`));
    for (const part of `${key.slice(100)}\nclean\n`.match(/.*\n/g) as string[])
      h.append(Buffer.from(part));
    const text = h.evidenceText();
    expect(text.endsWith("clean\n")).toBe(true);
    expect(text).not.toContain("m3Zx");
    expect(text).not.toContain("last-line-of-the-synthetic-value");
  });

  it("ends an oversized line's omission without rereading a huge repetitive secret", () => {
    // One line, and many repeated lines: neither may cost its length squared.
    const secrets = ["A".repeat(200_000), "A\n".repeat(100_000)];
    const h = new ProcessOutputHistory((text) => text, secrets);
    h.append(Buffer.from("A".repeat(PROCESS_STREAM_BYTES + 1)));
    h.append(Buffer.from("\nclean\n"));
    h.append(Buffer.from("later\n"));
    // Past the work budget the omission goes on: nothing after it is published early.
    expect(h.evidenceText()).not.toContain("A");
  }, 2_000);

  it("publishes a wrapped base64 block the stream ends in", () => {
    const h = new ProcessOutputHistory(createSecretRedactor(["unrelated-secret"]), [
      "unrelated-secret",
    ]);
    const line = `${"QUJD".repeat(19)}\n`;
    h.append(Buffer.from(line));
    expect(h.evidenceText()).toBe("\n[incomplete line withheld]");
    h.finish();
    expect(h.evidenceText()).toBe(line);
  });

  it("rechecks earlier secrets when another multiline secret moves the evidence boundary", () => {
    const secrets = ["AA\nBB", "BB\nCC\nDD"];
    const h = new ProcessOutputHistory(createSecretRedactor(secrets), secrets);
    h.append(Buffer.from("safe\nAA\nBB\nCC\nDD"));
    expect(h.evidenceText()).toBe("safe\n\n[incomplete line withheld]");
  });
  it("keeps raw output and evidence on UTF-8 boundaries when the retained window rolls over", () => {
    const h = history();
    h.append(Buffer.from("é".repeat(PROCESS_STREAM_BYTES / 2)));
    h.append(Buffer.from("\n"));
    h.finish();
    const tail = `${"é".repeat(PROCESS_STREAM_BYTES / 2 - 1)}\n`;
    expect(h.text).toBe(tail);
    expect(h.range()).toEqual({ start: 1, end: PROCESS_STREAM_BYTES / 2 + 1, truncated: true });
    expect(h.evidenceText()).toBe(`[earlier output omitted]\n${tail}`);
  });
});

it("withholds an incomplete known secret when a killed writer reaches EOF", () => {
  const h = new ProcessOutputHistory(createSecretRedactor(["secret-value"]), ["secret-value"]);
  h.append(Buffer.from("prefix secret-va"));
  h.finish();
  expect(h.evidenceText()).toBe("prefix <redacted-fragment>");
});

// Synthetic values throughout. Each EOF case must read the original bytes:
// masking or cutting first publishes a remainder.
it("withholds a whole known value that runs into an env secret's prefix at EOF", () => {
  // A learned value that happens to END with the start of an env value.
  const known = ["test", "opaque-4f19c2b8t"];
  const h = new ProcessOutputHistory(createSecretRedactor(known), known);
  h.append(Buffer.from("token opaque-4f19c2b8t"));
  h.finish();
  expect(h.evidenceText()).toBe("token <redacted-fragment>");
});

it("withholds a truncated secret whole at EOF even when it contains another secret", () => {
  const known = ["test", "opaque-test-4f19c2b8Z"];
  const h = new ProcessOutputHistory(createSecretRedactor(known), known);
  h.append(Buffer.from("key opaque-test-4f19c2b8"));
  h.finish();
  expect(h.evidenceText()).toBe("key <redacted-fragment>");
});

it("withholds the start of a value learned while the process runs, at EOF", () => {
  const known: string[] = [];
  const h = new ProcessOutputHistory(
    (text) => createSecretRedactor(known)(text),
    () => [...known],
  );
  known.push("learned-value-9x");
  h.append(Buffer.from("x learned-val"));
  h.finish();
  expect(h.evidenceText()).toBe("x <redacted-fragment>");
});

it("frames against a value learned while the process runs, across lines", () => {
  const known: string[] = [];
  const h = new ProcessOutputHistory(
    (text) => createSecretRedactor(known)(text),
    () => [...known],
  );
  known.push("first-half\nsecond-half");
  h.append(Buffer.from("x first-half\n"));
  h.append(Buffer.from("second-half y\n"));
  h.finish();
  expect(h.evidenceText()).toBe("x <redacted-secret> y\n");
});

it("independent stdout and stderr waiters consume history without stealing each other's match", async () => {
  const { runner } = await setup();
  const started = await runner.start({
    ...node(
      "process.stdin.once('data',()=>{console.log('reply');console.error('reply')});process.stdin.resume();console.log('ready')",
    ),
    until: { pattern: { source: "ready" } },
  });
  const handle = handleOf(started.raw);
  const waits = [
    runner.waitFor({ handle, pattern: { source: "reply" } }),
    runner.waitFor({ handle, pattern: { source: "reply" } }),
    runner.waitFor({ handle, stream: "stderr", pattern: { source: "reply" } }),
  ];
  await runner.write({ handle, text: "go\n" });
  const results = await Promise.all(waits);
  expect(results.map((r) => r.raw.match?.text)).toEqual(["reply", "reply", "reply"]);
  expect(results[0]?.raw.match?.cursor).toBe(results[1]?.raw.match?.cursor);
  expect(results[2]?.raw.match?.stream).toBe("stderr");
});
it("a blocked stdin write reaches its action deadline and can still be stopped", async () => {
  const { runner } = await setup();
  const started = await runner.start({
    ...node("console.log('ready');setInterval(()=>{},1000)"),
    until: { pattern: { source: "ready" } },
  });
  const handle = handleOf(started.raw);
  // Larger than the OS pipe capacity: the child deliberately never reads stdin.
  const result = await runner.write({ handle, text: "x".repeat(4 * 1024 * 1024), timeoutMs: 10 });
  expect(result.status).toBe("timeout");
  expect(result.raw.completion).toBeNull();
  expect((await runner.stop({ handle })).status).toBe("completed");
});

// A separate HTTP handshake releases stdin without sleeps or sending control
// messages through the same backpressured pipe the tests are exercising.
const delayedStdin = `
let bytes=0, retry=false;
process.stdin.on('end',()=>console.log('received '+bytes+' retry '+retry));
const server=require('node:http').createServer((req,res)=>{
  process.stdin.on('data',chunk=>{bytes+=chunk.length;retry ||= chunk.includes(114)});
  res.setHeader('connection','close');res.end('reading');server.close();
});
server.listen(0,'127.0.0.1',()=>console.log('http://127.0.0.1:'+server.address().port));
`;

it("closes stdin after an in-flight timeout so queued writes and retries cannot duplicate input", async () => {
  const { runner } = await setup();
  const start = await runner.start({
    ...node(delayedStdin),
    until: { pattern: { source: "http://\\S+" } },
  });
  const handle = handleOf(start.raw);
  const text = "x".repeat(4 * 1024 * 1024);
  vi.useFakeTimers();
  try {
    const first = runner.write({ handle, text, timeoutMs: 1000 });
    const queued = runner.write({ handle, text: "r", timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(1000);
    const timeout = await first;
    expect(timeout.status).toBe("timeout");
    expect(timeout.diagnostics[0]?.message).toContain("partially delivered");
    vi.useRealTimers();
    const retry = runner.write({ handle, text: "r" });
    const end = runner.write({ handle, text: "", end: true });
    expect((await fetch(start.raw.match?.text as string)).ok).toBe(true);
    expect((await queued).status).toBe("failed");
    expect((await retry).diagnostics[0]?.code).toBe("attest.cli.stdin-closed");
    await end;
    const exit = await runner.waitForExit({ handle });
    expect(exit.raw.completion?.exitCode).toBe(0);
    expect(exit.raw.stdout).toMatch(/received \d+ retry false/);
    const received = Number(/received (\d+)/.exec(exit.raw.stdout)?.[1]);
    expect(received).toBeLessThan(text.length);
  } finally {
    vi.useRealTimers();
  }
});

it("cancels a timeout still in the write queue without closing another writer's stdin", async () => {
  const { runner } = await setup();
  const start = await runner.start({
    ...node(delayedStdin),
    until: { pattern: { source: "http://\\S+" } },
  });
  const handle = handleOf(start.raw);
  const text = "x".repeat(4 * 1024 * 1024);
  vi.useFakeTimers();
  try {
    const first = runner.write({ handle, text, timeoutMs: 10_000 });
    const queued = runner.write({ handle, text: "r", timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await queued).status).toBe("timeout");
    vi.useRealTimers();
    expect((await fetch(start.raw.match?.text as string)).ok).toBe(true);
    expect((await first).status).toBe("completed");
    expect((await runner.write({ handle, text: "kept", end: true })).status).toBe("completed");
    const exit = await runner.waitForExit({ handle });
    expect(exit.raw.completion?.exitCode).toBe(0);
    expect(exit.raw.stdout).toContain(`received ${text.length + 4} retry false`);
  } finally {
    vi.useRealTimers();
  }
});

it("refuses native Windows live actions before launching a child", async () => {
  const { runner } = await setup();
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    const result = await runner.start(node(echo));
    expect(result.status).toBe("failed");
    expect(result.diagnostics[0]?.code).toBe("attest.cli.unsupported-platform");
    expect(runner.totalCount()).toBe(0);
  } finally {
    if (descriptor) Object.defineProperty(process, "platform", descriptor);
  }
});

it("reports unconfirmed cleanup at the total bound instead of inventing a terminal result", async () => {
  const { runner } = await setup();
  const started = await runner.start({ ...node(echo), until: { pattern: { source: "ready" } } });
  const handle = handleOf(started.raw);
  let group = 0;
  // Model an OS that accepts signals but never confirms process termination.
  // The real child is killed explicitly in finally after restoring delivery.
  const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
    group = pid;
    return true;
  });
  vi.useFakeTimers();
  try {
    const stopping = runner.stop({ handle });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await stopping;
    expect(result.status).toBe("failed");
    expect(result.raw.completion).toBeNull();
    expect(result.diagnostics[0]?.code).toBe("attest.cli.cleanup-unconfirmed");
  } finally {
    kill.mockRestore();
    vi.useRealTimers();
    if (group) process.kill(group, "SIGKILL");
    await runner.waitForExit({ handle });
  }
});

it("escalates for a descendant that ignores TERM even after inherited pipes close", async () => {
  const { runner } = await setup();
  const descendant = "process.on('SIGTERM',()=>{});process.send('ready');setInterval(()=>{},1000)";
  const parent = `const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:['ignore','ignore','ignore','ipc']});child.once('message',()=>{console.log('descendant '+child.pid);});process.stdin.resume();`;
  const start = await runner.start({
    ...node(parent),
    until: { pattern: { source: "descendant (\\d+)" } },
  });
  const pid = Number(start.raw.match?.groups[0]);
  expect(pid).toBeGreaterThan(0);
  const stop = await runner.stop({ handle: handleOf(start.raw) });
  expect(stop.status).toBe("completed");
  expect(() => process.kill(pid, 0)).toThrow();
});
