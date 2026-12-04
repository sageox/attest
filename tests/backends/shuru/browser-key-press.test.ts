import { describe, expect, it } from "vitest";
import { z } from "zod";
import { pressBrowserKey } from "../../../src/backends/shuru/guest/browser-key-press.js";

const keyEvent = z.strictObject({
  type: z.enum(["keyDown", "rawKeyDown", "keyUp"]),
  key: z.string(),
  code: z.string(),
  windowsVirtualKeyCode: z.number(),
  text: z.string().optional(),
  unmodifiedText: z.string().optional(),
});

function recordingSession(onSend: () => void = () => undefined) {
  const sent: z.infer<typeof keyEvent>[] = [];
  return {
    sent,
    send: async <R>(method: string, params?: object) => {
      expect(method).toBe("Input.dispatchKeyEvent");
      sent.push(keyEvent.parse(params));
      onSend();
      return undefined as R;
    },
  };
}
const live = () => new AbortController().signal;

describe("pressBrowserKey", () => {
  it.each([
    ["j", "KeyJ", 74],
    ["k", "KeyK", 75],
    ["7", "Digit7", 55],
    [" ", "Space", 32],
  ])("sends %j as a character key with its full identity", async (key, code, vk) => {
    const session = recordingSession();
    await pressBrowserKey(session, key, live());
    const identity = { key, code, windowsVirtualKeyCode: vk };
    expect(session.sent).toEqual([
      { type: "keyDown", ...identity, text: key, unmodifiedText: key },
      { type: "keyUp", ...identity },
    ]);
  });

  it("sends Enter with the carriage return a form submit needs", async () => {
    const session = recordingSession();
    await pressBrowserKey(session, "Enter", live());
    expect(session.sent[0]).toMatchObject({ type: "keyDown", text: "\r", code: "Enter" });
  });

  it.each([
    ["Tab", 9],
    ["Escape", 27],
    ["ArrowDown", 40],
  ])("sends %s as a raw key, which types nothing", async (key, vk) => {
    const session = recordingSession();
    await pressBrowserKey(session, key, live());
    expect(session.sent).toEqual([
      { type: "rawKeyDown", key, code: key, windowsVirtualKeyCode: vk },
      { type: "keyUp", key, code: key, windowsVirtualKeyCode: vk },
    ]);
  });

  it("sends nothing once the deadline has passed", async () => {
    const controller = new AbortController();
    controller.abort();
    const session = recordingSession();
    await expect(pressBrowserKey(session, "j", controller.signal)).rejects.toThrow();
    expect(session.sent).toEqual([]);
  });

  it("sends no release after an abort that lands during the keyDown", async () => {
    const controller = new AbortController();
    const session = recordingSession(() => controller.abort());
    await expect(pressBrowserKey(session, "j", controller.signal)).rejects.toThrow();
    expect(session.sent.map((e) => e.type)).toEqual(["keyDown"]);
  });

  it("refuses a key outside the table, and a session with no send, sending nothing", async () => {
    const session = recordingSession();
    await expect(pressBrowserKey(session, "J", live())).rejects.toThrow(/cannot send/);
    expect(session.sent).toEqual([]);
    await expect(pressBrowserKey({}, "j", live())).rejects.toThrow(/cannot send/);
  });
});
