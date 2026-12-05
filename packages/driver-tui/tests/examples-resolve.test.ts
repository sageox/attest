// The examples' app files import this package by name, and `attest exec`
// resolves it again on the host before any session starts, by walking
// node_modules up from the directory holding attest.server.ts. Node's
// self-reference is not that walk, so an example only runs if the workspace
// installs this package into it.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// Not a public export of @sageox/attest, so read from this checkout's build:
// the same dist/ the workspace links every test here against.
import { resolveExecutorPackage } from "../../../dist/runtime/executor-packages.js";

const packageDir = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  name: string;
  version: string;
};

describe.each(["fake-deploy", "claude-code"])("examples/%s", (example) => {
  it("resolves this checkout's package from its app directory, as attest exec does", () => {
    const appDir = new URL(`../examples/${example}/`, import.meta.url);
    expect(resolveExecutorPackage("tui", manifest.name, appDir)).toEqual({
      name: manifest.name,
      version: manifest.version,
      dir: packageDir,
    });
  });
});
