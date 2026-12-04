import { keyEventFor } from "../../../executors/web-interaction.js";

export interface KeyPressSession {
  send?<R = unknown>(method: string, params?: object): Promise<R>;
}

/**
 * One trusted key press on whatever the page has focused. Stagehand's
 * `page.keyPress` is not used: for a printable key its keyDown carries only
 * `text`, so a `keydown` listener reads an empty `event.key` and a shortcut
 * bound to "j" never fires.
 */
export async function pressBrowserKey(
  session: KeyPressSession,
  key: string,
  signal: AbortSignal,
): Promise<void> {
  const event = keyEventFor(key);
  if (event === undefined || session.send === undefined)
    throw new Error("web.press cannot send this key in this session");
  const { text, ...identity } = event;
  signal.throwIfAborted();
  // keyDown (with text) is what makes Chromium fire keypress and insert the
  // character; rawKeyDown is the form for a key that produces none.
  await session.send(
    "Input.dispatchKeyEvent",
    text === undefined
      ? { type: "rawKeyDown", ...identity }
      : { type: "keyDown", ...identity, text, unmodifiedText: text },
  );
  signal.throwIfAborted();
  await session.send("Input.dispatchKeyEvent", { type: "keyUp", ...identity });
}
