import { describe, expect, it, vi } from "vitest";
import { createDialogRecorder } from "../../../src/backends/shuru/guest/browser-dialogs.js";

function fakeSession(enable: () => Promise<unknown> = async () => undefined) {
  const handlers = new Map<string, (params: unknown) => void>();
  const sent: { method: string; params?: object }[] = [];
  let subscriptions = 0;
  return {
    sent,
    subscriptions: () => subscriptions,
    open: (type: string, message = "page text") =>
      handlers.get("Page.javascriptDialogOpening")?.({ type, message }),
    on: <P>(event: string, handler: (params: P) => void) => {
      subscriptions += 1;
      handlers.set(event, handler as (params: unknown) => void);
    },
    send: async <R>(method: string, params?: object) => {
      sent.push({ method, ...(params ? { params } : {}) });
      if (method === "Page.enable") await enable();
      return undefined as R;
    },
  };
}

describe("createDialogRecorder", () => {
  it("reports undefined until armed, so never-watched cannot read as none-opened", async () => {
    const session = fakeSession();
    const recorder = createDialogRecorder(session);
    expect(recorder.read()).toBeUndefined();
    await recorder.arm();
    expect(recorder.read()).toEqual([]);
  });

  it("does not touch the session until armed", () => {
    const session = fakeSession();
    createDialogRecorder(session);
    expect(session.sent).toEqual([]);
  });

  it.each([
    ["alert", false],
    ["confirm", false],
    ["prompt", false],
    ["beforeunload", true],
  ])("records a %s by type and closes it with accept=%s", async (type, accept) => {
    const session = fakeSession();
    const recorder = createDialogRecorder(session);
    await recorder.arm();
    session.open(type);
    expect(recorder.read()).toEqual([{ type }]);
    expect(session.sent).toContainEqual({
      method: "Page.handleJavaScriptDialog",
      params: { accept },
    });
  });

  it("keeps no message: page text never enters the record", async () => {
    const session = fakeSession();
    const recorder = createDialogRecorder(session);
    await recorder.arm();
    session.open("alert", "person@test.example");
    expect(JSON.stringify(recorder.read())).toBe('[{"type":"alert"}]');
  });

  it("names a type it does not know instead of dropping the dialog", async () => {
    const session = fakeSession();
    const recorder = createDialogRecorder(session);
    await recorder.arm();
    session.open("future-kind");
    expect(recorder.read()).toEqual([{ type: "other" }]);
  });

  it("arming twice subscribes once and keeps the record", async () => {
    const session = fakeSession();
    const recorder = createDialogRecorder(session);
    await recorder.arm();
    session.open("alert");
    await recorder.arm();
    expect(recorder.read()).toEqual([{ type: "alert" }]);
    expect(session.sent.filter((s) => s.method === "Page.enable")).toHaveLength(1);
  });

  it("bounds an alert loop's record but still closes every dialog", async () => {
    const session = fakeSession();
    const recorder = createDialogRecorder(session);
    await recorder.arm();
    for (let i = 0; i < 1_000; i += 1) session.open("alert");
    expect(recorder.read()).toHaveLength(32);
    expect(session.sent.filter((s) => s.method === "Page.handleJavaScriptDialog")).toHaveLength(
      1_000,
    );
  });

  it("a refused Page.enable rejects and reads as never armed, not as none opened", async () => {
    const recorder = createDialogRecorder(
      fakeSession(async () => {
        throw new Error("refused");
      }),
    );
    await expect(recorder.arm()).rejects.toThrow("refused");
    expect(recorder.read()).toBeUndefined();
  });

  it("reads as never armed while Page.enable is still pending", async () => {
    let enabled!: () => void;
    const recorder = createDialogRecorder(
      fakeSession(
        () =>
          new Promise<void>((resolve) => {
            enabled = resolve;
          }),
      ),
    );
    const arming = recorder.arm();
    expect(recorder.read()).toBeUndefined();
    await vi.waitFor(() => expect(enabled).toBeDefined());
    enabled();
    await arming;
    expect(recorder.read()).toEqual([]);
  });

  it("retries a refused enable, without subscribing or closing a dialog twice", async () => {
    let refuse = true;
    const session = fakeSession(async () => {
      if (refuse) throw new Error("refused");
    });
    const recorder = createDialogRecorder(session);
    await expect(recorder.arm()).rejects.toThrow("refused");
    refuse = false;
    await recorder.arm();
    expect(recorder.read()).toEqual([]);
    session.open("alert");
    expect(recorder.read()).toEqual([{ type: "alert" }]);
    expect(session.sent.filter((s) => s.method === "Page.handleJavaScriptDialog")).toHaveLength(1);
    expect(session.subscriptions()).toBe(1);
  });
});
