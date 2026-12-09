/**
 * Built-in executors declare `runtime: { module: "@sageox/attest" }`, which
 * does not resolve from a bundle directory. The daemon is that runtime
 * (ADR-004 decision 10), so the bundle carries only the declaration and this
 * table turns it back into the factory.
 *
 * An explicit table, not a dynamic `import()` of the specifier: the manifest
 * schema accepts any string, so importing what it names would let a forged
 * manifest load an arbitrary module inside the session.
 */

import { createCliExecutor } from "../executors/cli.js";
import { createHyprlandExecutor } from "../executors/hyprland/factory.js";
import { createJudgeExecutor } from "../executors/judge.js";
import { createRestApiExecutor } from "../executors/rest.js";
import { createScreenExecutor } from "../executors/screen.js";
import { createTuiExecutor } from "../executors/tui/executor.js";
import { createWebExecutor } from "../executors/web.js";
import type { AnyExecutorFactory } from "./bundle-modules.js";
import { FRAMEWORK_PACKAGE } from "./framework-package.js";

/** Shared with the bundle generator, which refuses this specifier as a runtime import. */
export const FRAMEWORK_RUNTIME_MODULE = FRAMEWORK_PACKAGE;

// Keyed by the exportName the definition declares.
const FRAMEWORK_FACTORIES = new Map<string, AnyExecutorFactory>([
  ["createWebExecutor", createWebExecutor as unknown as AnyExecutorFactory],
  ["createCliExecutor", createCliExecutor as unknown as AnyExecutorFactory],
  ["createJudgeExecutor", createJudgeExecutor as unknown as AnyExecutorFactory],
  ["createRestApiExecutor", createRestApiExecutor as unknown as AnyExecutorFactory],
  ["createScreenExecutor", createScreenExecutor as unknown as AnyExecutorFactory],
  ["createTuiExecutor", createTuiExecutor as unknown as AnyExecutorFactory],
  // Not exported from the package root; its definition ships at
  // `@sageox/attest/executors/hyprland` (ADR-008, revision of 2026-12-09).
  ["createHyprlandExecutor", createHyprlandExecutor as unknown as AnyExecutorFactory],
]);

/** Sub-path specifiers (`@sageox/attest/...`) count as the session runtime too. */
export function isFrameworkRuntimeModule(module: string): boolean {
  return module === FRAMEWORK_RUNTIME_MODULE || module.startsWith(`${FRAMEWORK_RUNTIME_MODULE}/`);
}

/** `undefined` when the runtime provides no such export; the daemon turns that into a boot failure. */
export function runtimeProvidedFactory(runtime: {
  module: string;
  exportName: string;
}): AnyExecutorFactory | undefined {
  if (!isFrameworkRuntimeModule(runtime.module)) return undefined;
  return FRAMEWORK_FACTORIES.get(runtime.exportName);
}
