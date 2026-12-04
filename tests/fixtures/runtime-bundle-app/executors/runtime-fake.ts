// Type-only framework imports so the transpiled module is dependency-free.
import type {
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutorFactory,
  RawOf,
} from "../../../../src/index.js";
import type { SubprocessSessionResource } from "../../../../src/runtime/resources.js";

type EchoAction = InteractionAction<"fake", "echo", { text: string }, { echoed: string }>;
type EnvProbeAction = InteractionAction<"fake", "env-probe", { name: string }, { echoed: string }>;
type FakeAction = EchoAction | EnvProbeAction;

export const createRuntimeFakeExecutor: InteractionExecutorFactory<
  { prefix: string },
  FakeAction
> = (config, resources) => {
  const subprocess = resources.require("subprocess") as SubprocessSessionResource;
  return {
    id: "fake",
    async execute<A extends FakeAction>(action: A): Promise<ExecutorOutcome<RawOf<A>>> {
      if (action.kind === "env-probe") {
        const name = (action.payload as { name: string }).name;
        // Echoes only the named env var: stdout is empty unless the binding
        // reached the child.
        const result = await subprocess.run({
          command: process.execPath,
          args: ["-e", `process.stdout.write(process.env[${JSON.stringify(name)}] ?? "")`],
          tag: "env-probe",
        });
        return { status: "completed", raw: { echoed: result.stdout } } as ExecutorOutcome<RawOf<A>>;
      }
      return {
        status: "completed",
        raw: { echoed: `${config.prefix}${(action.payload as { text: string }).text}` },
      } as ExecutorOutcome<RawOf<A>>;
    },
  };
};
