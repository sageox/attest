/**
 * The contract suite's assertions are only meaningful against a bundle of a
 * known shape, so every provider suite shares this one. `prefix` is executor
 * config carried in `manifest.json` and `greeting` is bytes inside the driver
 * module, so a provider that keys a cached bundle on only one of the two is
 * still caught.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type SessionFile, generateBundle } from "../../src/index.js";
import { resolveBundleSessionFiles } from "../../src/runtime/index.js";

const fixtureRoot = new URL("../fixtures/runtime-bundle-app/", import.meta.url);

export interface ContractBundleShape {
  prefix?: string;
  greeting?: string;
}

export function expectedGreeting(name: string, shape: ContractBundleShape = {}): string {
  return `${shape.prefix ?? "echo:"}${shape.greeting ?? "hello"} ${name}`;
}

/** `sourceDir` is separate so the bundle dir holds only what the generator put there. */
export function generateContractBundleInto(
  bundleDir: string,
  sourceDir: string,
  shape: ContractBundleShape = {},
): void {
  generateBundle({
    bundleDir,
    acceptanceRoot: "acceptance",
    envAllowlist: ["FIXTURE_API_KEY"],
    networkAllowlist: [],
    drivers: [{ surface: "web", module: "greet", sourceUrl: driverSource(sourceDir, shape) }],
    executors: [
      {
        id: "fake",
        exportName: "createRuntimeFakeExecutor",
        config: { prefix: shape.prefix ?? "echo:" },
        evidence: {},
        sourceUrl: new URL("executors/runtime-fake.ts", fixtureRoot),
      },
    ],
  });
}

export function contractBundleFiles(
  bundleDir: string,
  sourceDir: string,
  shape: ContractBundleShape = {},
): SessionFile[] {
  generateContractBundleInto(bundleDir, sourceDir, shape);
  return resolveBundleSessionFiles(bundleDir);
}

// Rewritten rather than checked in as a second fixture, so the two bundles
// differ only in the word under test.
function driverSource(sourceDir: string, shape: ContractBundleShape): URL {
  const original = new URL("drivers/web/greet.ts", fixtureRoot);
  if (shape.greeting === undefined || shape.greeting === "hello") return original;
  const source = readFileSync(original, "utf8")
    // The type-only framework import is relative to the fixture tree; the
    // transpiler elides it anyway.
    .replace(/^import type .*$/m, "")
    .replace("`hello ${name}`", `\`${shape.greeting} \${name}\``);
  mkdirSync(sourceDir, { recursive: true });
  const rewritten = join(sourceDir, "greet.ts");
  writeFileSync(rewritten, source);
  return pathToFileURL(rewritten);
}
