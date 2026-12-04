import * as childProcess from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { protectFixtureDirectories } from "../../../src/backends/shuru/guest/fixture-access.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
afterEach(() => vi.resetAllMocks());

describe("guest fixture access enforcement", () => {
  it("remounts each transferred fixture root without a shell", () => {
    const mount = vi.mocked(childProcess.execFileSync).mockReturnValue("");
    protectFixtureDirectories(["/fixtures/media", "/fixtures/space name"]);
    expect(mount.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ["mount", ["-o", "remount,bind,ro", "--", "/fixtures/media"]],
      ["mount", ["-o", "remount,bind,ro", "--", "/fixtures/space name"]],
    ]);
  });

  it("fails bootstrap if the substrate cannot enforce read-only access", () => {
    vi.mocked(childProcess.execFileSync).mockImplementation(() => {
      throw new Error("mount unsupported");
    });
    expect(() => protectFixtureDirectories(["/fixtures/media"])).toThrow(
      /read-only; session refused/,
    );
  });

  it("does nothing for an ordinary module-only or microphone session", () => {
    const mount = vi.mocked(childProcess.execFileSync);
    protectFixtureDirectories([]);
    expect(mount).not.toHaveBeenCalled();
  });
});
