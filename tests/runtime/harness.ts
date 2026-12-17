import { parseProjectBundleManifest } from "../../src/contracts/index.js";
import type {
  AnyInteractionAction,
  BundleModules,
  DriverVerb,
  ExecutorOutcome,
  InteractionExecutor,
  InteractionExecutorFactory,
  LlmUsage,
  MaybePromise,
  ProjectBundleManifest,
  RawOf,
  RuntimeScheduler,
  SessionResources,
} from "../../src/index.js";
import type { AnyExecutorFactory } from "../../src/runtime/bundle-modules.js";

export function makeManifest(
  executors: {
    id: string;
    config?: Record<string, unknown>;
    /** Defaults to a bundle-relative placeholder. */
    runtime?: { module: string; exportName: string };
    /** Executor-package provenance; `runtime.module` must then be `package.name`. */
    package?: { name: string; version: string };
  }[],
): ProjectBundleManifest {
  return parseProjectBundleManifest({
    version: 1,
    runtimeEntry: "./runtime-entry.js",
    drivers: [],
    executors: executors.map((e) => ({
      id: e.id,
      // Placeholder specifier: the in-memory daemon never loads it (modules are
      // injected), but it must satisfy the manifest grammar.
      runtime: e.runtime ?? { module: `./executors/${e.id}.js`, exportName: "create" },
      config: e.config ?? {},
      evidence: {},
      ...(e.package !== undefined ? { package: e.package } : {}),
    })),
    acceptanceRoot: "acceptance",
    envAllowlist: [],
    networkAllowlist: [],
  });
}

export function asFactory(
  factory: (
    config: never,
    resources: SessionResources,
  ) => MaybePromise<InteractionExecutor<AnyInteractionAction>>,
): AnyExecutorFactory {
  return factory as unknown as AnyExecutorFactory;
}

export function makeExecutor(
  id: string,
  run: (
    action: AnyInteractionAction,
    resources: SessionResources,
  ) => MaybePromise<Record<string, unknown>>,
  dispose?: () => MaybePromise<void>,
): AnyExecutorFactory {
  return asFactory((_config, resources) => ({
    id,
    async execute<A extends AnyInteractionAction>(action: A): Promise<ExecutorOutcome<RawOf<A>>> {
      return { status: "completed", raw: await run(action, resources) } as ExecutorOutcome<
        RawOf<A>
      >;
    },
    ...(dispose ? { dispose } : {}),
  }));
}

/**
 * An executor whose every action returns what `run` makes of the resources
 * its factory was handed. `onCreate` sees those resources too, so a test can
 * drive the daemon's own per-executor view without a dispatch.
 */
export function makeOutcomeExecutor(
  id: string,
  run: (
    action: AnyInteractionAction,
    resources: SessionResources,
  ) => MaybePromise<ExecutorOutcome<unknown>>,
  onCreate?: (resources: SessionResources) => void,
): AnyExecutorFactory {
  return asFactory((_config, resources) => {
    onCreate?.(resources);
    return {
      id,
      async execute<A extends AnyInteractionAction>(action: A): Promise<ExecutorOutcome<RawOf<A>>> {
        return (await run(action, resources)) as ExecutorOutcome<RawOf<A>>;
      },
    };
  });
}

/** `records[i]` is what its i-th dispatch spent; the last entry repeats once exhausted. */
export function makeUsageExecutor(
  id: string,
  records: LlmUsage[][],
  subAction?: ExecutorOutcome<unknown>["subAction"],
): AnyExecutorFactory {
  let call = 0;
  return asFactory(() => ({
    id,
    async execute<A extends AnyInteractionAction>(): Promise<ExecutorOutcome<RawOf<A>>> {
      const llm = records[Math.min(call++, records.length - 1)] ?? [];
      return {
        status: "completed",
        raw: { spent: llm.length },
        llm,
        ...(subAction === undefined ? {} : { subAction }),
      } as ExecutorOutcome<RawOf<A>>;
    },
  }));
}

export function makeModules(
  executorFactories: Record<string, AnyExecutorFactory>,
  driver: { surface: string; module: string; verbs: Record<string, DriverVerb> },
): BundleModules {
  return {
    executorFactories: new Map(Object.entries(executorFactories)),
    driverModules: [
      { surface: driver.surface, module: driver.module, exports: { verbs: driver.verbs } },
    ],
  };
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Drains the microtask and immediate queues so chained work settles up to its
 *  next real await. */
export function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function manualScheduler(): RuntimeScheduler & {
  fireAll(): void;
  fireLast(): void;
  pending(): number;
} {
  const pending: Array<{ fn: () => void; cancelled: boolean }> = [];
  return {
    schedule(_delayMs, fn) {
      const entry = { fn, cancelled: false };
      pending.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    fireAll() {
      for (const entry of pending) if (!entry.cancelled) entry.fn();
    },
    // Fires only the most recently scheduled pending timer, so a test can
    // trigger one cap without firing the others.
    fireLast() {
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        const entry = pending[i];
        if (entry && !entry.cancelled) {
          entry.fn();
          return;
        }
      }
    },
    pending() {
      return pending.filter((e) => !e.cancelled).length;
    },
  };
}
