import { describe, expect, it } from "vitest";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import {
  type BrowserResource,
  MissingSessionResourceError,
  type SubprocessResource,
} from "../../src/index.js";

const browser: BrowserResource = { kind: "browser" };
const subprocess: SubprocessResource = { kind: "subprocess" };

describe("session resources facade (ADR-002 fixed pair)", () => {
  it("require returns the exact resource instance the session created", () => {
    const resources = createFixedSessionResources({ browser, subprocess });
    // Identity, not shape: executors must BORROW the shared instance, never
    // receive a copy the daemon cannot tear down.
    expect(resources.require("browser")).toBe(browser);
    expect(resources.require("subprocess")).toBe(subprocess);
  });

  it("require of a resource the session did not create fails naming the resource", () => {
    const resources = createFixedSessionResources({ subprocess });
    let caught: unknown;
    try {
      resources.require("browser");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MissingSessionResourceError);
    expect((caught as MissingSessionResourceError).resource).toBe("browser");
  });

  it("require of a missing subprocess fails the same way (both branches covered)", () => {
    const resources = createFixedSessionResources({ browser });
    let caught: unknown;
    try {
      resources.require("subprocess");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MissingSessionResourceError);
    expect((caught as MissingSessionResourceError).resource).toBe("subprocess");
  });
});
