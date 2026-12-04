/**
 * The threat model tells users a value typed into a password field is not in
 * the page description sent to the model. Nothing in Attest enforces it: it
 * is Chromium's and Stagehand's behavior, so only this suite notices an
 * upgrade of either that changes it.
 */
import { type CreateChatCompletionOptions, LLMClient, Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { stagehandOptionsFor } from "../../src/backends/shuru/guest/stagehand-launch.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

const TYPED_PASSWORD = "synthetic-typed-password-7f3a";
const TYPED_TEXT = "synthetic-typed-text-91c2";

class RecordingClient extends LLMClient {
  readonly messageText: string[] = [];
  /** Each whole request, so a value in any other field is seen too. */
  readonly requests: string[] = [];
  type = "recording";
  hasVision = false;
  clientOptions = {};

  constructor() {
    super("openai/gpt-4.1");
  }

  async createChatCompletion<T>(request: CreateChatCompletionOptions): Promise<T> {
    for (const { content } of request.options.messages) {
      if (typeof content === "string") this.messageText.push(content);
      else
        for (const part of content) if (part.text !== undefined) this.messageText.push(part.text);
    }
    this.requests.push(JSON.stringify(request.options));
    throw new Error("recording client: no model behind this suite");
  }
}

describe.skipIf(!enabled)("what the model is sent about typed fields — real Chromium", () => {
  let stagehand: Stagehand;
  const client = new RecordingClient();

  beforeAll(async () => {
    const production = stagehandOptionsFor({ model: "anthropic/claude-test", headless: true });
    stagehand = new Stagehand({
      ...production,
      llmClient: client,
      localBrowserLaunchOptions: {
        ...production.localBrowserLaunchOptions,
        // The guest path is /usr/bin/chromium; locally, Playwright's build.
        executablePath: chromium.executablePath(),
      },
    });
    await stagehand.init();
    const page = stagehand.context.pages()[0];
    await page.goto(
      `data:text/html,${encodeURIComponent(
        `<!doctype html><html><body><form>
          <label>Display name <input id="name" type="text"></label>
          <label>Password <input id="password" type="password"></label>
          <button type="button">Sign in</button>
        </form></body></html>`,
      )}`,
    );
    await page.locator("#name").fill(TYPED_TEXT);
    await page.locator("#password").fill(TYPED_PASSWORD);
  }, 60_000);

  afterAll(async () => {
    await stagehand?.close();
  });

  it.each([
    ["extract", () => stagehand.extract("the display name")],
    ["observe", () => stagehand.observe("find the sign in button")],
    ["act", () => stagehand.act("click the sign in button")],
  ])(
    "%s sends the text field's value and not the password field's",
    async (_name, call) => {
      client.messageText.length = 0;
      client.requests.length = 0;
      await call().catch(() => undefined);
      const snapshot = client.messageText.join("\n");
      // The control: without the text value in a message, an absent password
      // would prove nothing about the snapshot.
      expect(snapshot).toContain(TYPED_TEXT);
      // What stands in for the value: one bullet per character.
      expect(snapshot).toContain("\u2022".repeat(TYPED_PASSWORD.length));
      expect(snapshot).not.toContain("\u2022".repeat(TYPED_PASSWORD.length + 1));
      expect(client.requests.join("\n")).not.toContain(TYPED_PASSWORD);
    },
    60_000,
  );
});
