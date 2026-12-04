// Types only: the daemon references this without importing `bundle.ts`, which
// pulls in the TypeScript transpiler. The daemon's import graph must stay free
// of generation tooling and the host app config-loading path.

import type { DriverModule } from "../app/drivers.js";
import type { SurfaceId } from "../app/surface.js";
import type { JsonObject } from "../contracts/json.js";
import type { InteractionExecutorFactory } from "../executor/define-executor.js";
import type { AnyInteractionAction } from "../executor/types.js";

export interface DriverBundleModule {
  surface: SurfaceId;
  module: string;
  exports: DriverModule;
}

export type AnyExecutorFactory = InteractionExecutorFactory<JsonObject, AnyInteractionAction>;

/** Everything the daemon needs to serve a session, produced by loading a bundle. */
export interface BundleModules {
  executorFactories: ReadonlyMap<string, AnyExecutorFactory>;
  driverModules: readonly DriverBundleModule[];
}
