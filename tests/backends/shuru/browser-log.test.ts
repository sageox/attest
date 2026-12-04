import { describe, expect, it } from "vitest";
import {
  BROWSER_LOG_CAPACITY,
  BROWSER_LOG_TEXT_MAX,
  createBrowserLog,
} from "../../../src/backends/shuru/guest/browser-log.js";

function fakeSession(enable: () => Promise<unknown> = async () => undefined) {
  let handler: ((params: unknown) => void) | undefined;
  let subscriptions = 0;
  const sent: string[] = [];
  return {
    sent,
    subscriptions: () => subscriptions,
    emit: (entry: object) => handler?.({ entry }),
    on: <P>(_event: string, h: (params: P) => void) => {
      subscriptions += 1;
      handler = h as (params: unknown) => void;
    },
    send: async <R>(method: string) => {
      sent.push(method);
      await enable();
      return undefined as R;
    },
  };
}
const refusal = (text = "Refused to connect") => ({ source: "security", level: "error", text });

describe("createBrowserLog", () => {
  it("does not touch the session until the first read", () => {
    const session = fakeSession();
    createBrowserLog(session);
    expect(session.sent).toEqual([]);
    expect(session.subscriptions()).toBe(0);
  });

  it("the first read starts the log and reports it empty", async () => {
    const session = fakeSession();
    await expect(createBrowserLog(session).read()).resolves.toEqual({
      entries: [],
      truncated: false,
    });
    expect(session.sent).toEqual(["Log.enable"]);
  });

  it("returns entries oldest first, and keeps them across reads", async () => {
    const session = fakeSession();
    const log = createBrowserLog(session);
    await log.read();
    session.emit(refusal("one"));
    session.emit(refusal("two"));
    expect((await log.read()).entries.map((e) => e.text)).toEqual(["one", "two"]);
    expect(session.sent).toEqual(["Log.enable"]);
    expect(session.subscriptions()).toBe(1);
  });

  it("fails when the log cannot start, and a later read retries", async () => {
    let refuse = true;
    const session = fakeSession(async () => {
      if (refuse) throw new Error("refused");
    });
    const log = createBrowserLog(session);
    await expect(log.read()).rejects.toThrow("refused");
    refuse = false;
    await expect(log.read()).resolves.toEqual({ entries: [], truncated: false });
    expect(session.subscriptions()).toBe(1);
  });

  it("fails on a session with no send", async () => {
    await expect(createBrowserLog({ on: () => undefined }).read()).rejects.toThrow(/no CDP send/);
  });

  it("redacts a presigned URL inside the text", async () => {
    const session = fakeSession();
    const log = createBrowserLog(session);
    await log.read();
    session.emit(
      refusal(
        "Refused to connect to 'https://bucket.test/o?X-Amz-Signature=secretsig&X-Amz-Credential=secretcred' because it violates the policy",
      ),
    );
    const { text } = (await log.read()).entries[0];
    expect(text).not.toContain("secretsig");
    expect(text).not.toContain("secretcred");
    expect(text).toContain("bucket.test");
    expect(text).toContain("violates the policy");
  });

  it("redacts a signed WebSocket URL inside the text", async () => {
    const session = fakeSession();
    const log = createBrowserLog(session);
    await log.read();
    session.emit(refusal("Refused to connect to 'wss://relay.test/socket?ticket=secretticket'"));
    const { text } = (await log.read()).entries[0];
    expect(text).not.toContain("secretticket");
    expect(text).toContain("relay.test");
  });

  it("redacts past an apostrophe in a path, and keeps the closing quote", async () => {
    const session = fakeSession();
    const log = createBrowserLog(session);
    await log.read();
    session.emit(
      refusal(
        "Refused to connect to 'https://bucket.test/o'neil?X-Amz-Signature=secretsig' because",
      ),
    );
    const { text } = (await log.read()).entries[0];
    expect(text).not.toContain("secretsig");
    expect(text).toMatch(/' because$/);
  });

  it("keeps a data URL's content out of the text", async () => {
    const session = fakeSession();
    const log = createBrowserLog(session);
    await log.read();
    session.emit(refusal("Refused to connect to 'data:text/plain,secretpayload' because"));
    const { text } = (await log.read()).entries[0];
    expect(text).not.toContain("secretpayload");
    expect(text).toContain("data:<redacted>' because");
  });

  it.each([
    ["an uppercase scheme", "Refused 'HTTPS://bucket.test/o?X-Amz-Signature=secretvalue' because"],
    ["an uppercase data scheme", "Refused 'DATA:text/plain,secretvalue' because"],
    ["an apostrophe in a data URL", "Refused 'data:text/plain,first'secretvalue' because"],
  ])("redacts %s", async (_name, text) => {
    const session = fakeSession();
    const log = createBrowserLog(session);
    await log.read();
    session.emit(refusal(text));
    expect((await log.read()).entries[0].text).not.toContain("secretvalue");
  });

  it("bounds an entry after redacting, so a URL near the cut still loses its query", async () => {
    const session = fakeSession();
    const log = createBrowserLog(session);
    await log.read();
    const pad = "x".repeat(BROWSER_LOG_TEXT_MAX - 40);
    session.emit(refusal(`${pad} https://bucket.test/o?sig=secretvalue and the rest`));
    const { text } = (await log.read()).entries[0];
    expect(text.length).toBeLessThanOrEqual(BROWSER_LOG_TEXT_MAX);
    expect(text).not.toContain("secretvalue");
  });

  it("bounds a long entry", async () => {
    const session = fakeSession();
    const log = createBrowserLog(session);
    await log.read();
    session.emit(refusal("x".repeat(BROWSER_LOG_TEXT_MAX + 500)));
    expect((await log.read()).entries[0].text).toHaveLength(BROWSER_LOG_TEXT_MAX);
  });

  it("a flood cannot roll an early refusal out, and says it stopped keeping", async () => {
    const session = fakeSession();
    const log = createBrowserLog(session);
    await log.read();
    session.emit(refusal("the refusal"));
    for (let i = 0; i < BROWSER_LOG_CAPACITY + 10; i += 1) session.emit(refusal("noise"));
    const read = await log.read();
    expect(read.entries).toHaveLength(BROWSER_LOG_CAPACITY);
    expect(read.entries[0].text).toBe("the refusal");
    expect(read.truncated).toBe(true);
  });

  it("names what it cannot read instead of dropping the entry", async () => {
    const session = fakeSession();
    const log = createBrowserLog(session);
    await log.read();
    session.emit({});
    expect((await log.read()).entries).toEqual([{ source: "other", level: "info", text: "" }]);
  });
});
