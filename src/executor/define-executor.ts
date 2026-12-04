import { z } from "zod";
import { type JsonObject, JsonSerializationError, findJsonViolation } from "../contracts/json.js";
import { executorManifestEntrySchema } from "../contracts/project-bundle-manifest.js";
import type { SessionResources } from "./resources.js";
import type {
  ActionConstructor,
  ActionConstructors,
  AnyInteractionAction,
  EvidencePolicy,
  ExecutorId,
  InteractionAction,
  InteractionExecutor,
  MaybePromise,
} from "./types.js";

export interface ExecutorType<
  E extends ExecutorId,
  Config extends JsonObject,
  Action extends InteractionAction<E, string, JsonObject, unknown>,
  // Constrained by executor id rather than by Action so defineExecutor can
  // compute Action from the inferred Actions record.
  Actions extends ActionConstructors<InteractionAction<E, string, JsonObject, unknown>>,
> {
  kind: "attest.executorType";
  id: E;
  defaults: Readonly<Config>;
  /**
   * Host-side only; never serialized into the bundle. Finalize validates the
   * merged defaults and overrides against it.
   */
  configSchema?: z.ZodType<Config>;
  evidence: EvidencePolicy;
  actions: Actions;
  runtime: {
    module: string;
    exportName: string;
  };
}

/** Overrides may change declared config values only. */
export type ConfigOverrides<Config extends JsonObject> = {
  [K in keyof Config]?: Config[K] extends JsonObject ? ConfigOverrides<Config[K]> : Config[K];
};

/**
 * Session factory (ADR-002): called once per session with the merged JSON
 * config and the session resources facade.
 */
export type InteractionExecutorFactory<
  Config extends JsonObject,
  Action extends AnyInteractionAction,
> = (config: Config, resources: SessionResources) => MaybePromise<InteractionExecutor<Action>>;

type ActionFromConstructors<
  E extends ExecutorId,
  Actions extends ActionConstructors<InteractionAction<E, string, JsonObject, unknown>>,
> = Actions[keyof Actions] extends ActionConstructor<
  infer A extends InteractionAction<E, string, JsonObject, unknown>
>
  ? A
  : never;

export interface ExecutorDefinition<
  E extends ExecutorId,
  Config extends JsonObject,
  Actions extends ActionConstructors<InteractionAction<E, string, JsonObject, unknown>>,
> {
  id: E;
  defaults: Config;
  /** See {@link ExecutorType.configSchema}. */
  configSchema?: z.ZodType<Config>;
  evidence?: EvidencePolicy;
  actions: Actions;
  runtime: {
    module: string;
    exportName: string;
  };
}

export function defineExecutor<
  E extends ExecutorId,
  Config extends JsonObject,
  // NoInfer pins the action constructors' executor ids to the id inferred from
  // `id`. Without it E widens to the union of both, and an action that routes
  // to an unregistered executor type-checks.
  Actions extends ActionConstructors<InteractionAction<NoInfer<E>, string, JsonObject, unknown>>,
>(
  definition: ExecutorDefinition<E, Config, Actions>,
): ExecutorType<E, Config, ActionFromConstructors<E, Actions>, Actions> {
  // JSON walk before the schema: Zod reads host objects (URL, Date) as {}, so
  // a schema-first check would let non-JSON defaults into the bundle.
  const violation = findJsonViolation(definition.defaults);
  if (violation) {
    throw new JsonSerializationError(`ExecutorType "${definition.id}" defaults`, violation);
  }
  // Checked against the bundle-entry schema registration emits, so a bad
  // definition fails here instead of at first registration.
  const manifestEntry = executorManifestEntrySchema.safeParse({
    id: definition.id,
    runtime: definition.runtime,
    config: definition.defaults,
    evidence: definition.evidence ?? {},
  });
  if (!manifestEntry.success) {
    throw new Error(
      `defineExecutor("${definition.id}"): definition cannot serialize to an executor ` +
        `manifest entry: ${z.prettifyError(manifestEntry.error)}`,
    );
  }
  // Otherwise every override-free registration would fail at finalize with an
  // error blaming the empty override.
  if (definition.configSchema) {
    const defaultsParse = definition.configSchema.safeParse(manifestEntry.data.config);
    if (!defaultsParse.success) {
      throw new Error(
        `defineExecutor("${definition.id}"): defaults do not satisfy the declared ` +
          `configSchema: ${z.prettifyError(defaultsParse.error)}`,
      );
    }
  }
  return {
    kind: "attest.executorType",
    id: definition.id,
    // The parsed output, so the returned defaults are the validated JSON.
    defaults: manifestEntry.data.config as Config,
    ...(definition.configSchema ? { configSchema: definition.configSchema } : {}),
    evidence: definition.evidence ?? {},
    actions: definition.actions,
    runtime: definition.runtime,
  };
}
