import type { FinalizedRegistry } from "../index.js";

/**
 * Whether a registered executor draws screens with the session's browser
 * (`defineExecutor({ browser: "render" })`). Only the exact declared value
 * counts: a forged registration's `browser` field can hold anything.
 */
export function registryDrawsScreens(registry: Pick<FinalizedRegistry, "executors">): boolean {
  return registry.executors.some(
    (executor) => (executor.type as { browser?: unknown }).browser === "render",
  );
}

/**
 * The browser a run's sessions ask for. Web steps need a real one, which the
 * backend must support or the run is refused later. A drawing executor gets a
 * render-only one, and only where the backend can stand one up: without it the
 * captures complete with `captured: false`, as under `--dry-run`, rather than
 * refusing a run whose verdict does not depend on a picture. `--dry-run` asks
 * for none.
 */
export function sessionBrowserRequest(input: {
  dryRun: boolean;
  webPlans: boolean;
  drawsScreens: boolean;
  backendSupportsBrowser: boolean;
}): { mode: "real" | "render" } | undefined {
  if (input.dryRun) return undefined;
  if (input.webPlans) return { mode: "real" };
  if (input.drawsScreens && input.backendSupportsBrowser) return { mode: "render" };
  return undefined;
}
