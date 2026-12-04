import { describe, expect, it } from "vitest";
import { z } from "zod";
import { JsonSerializationError } from "../../src/contracts/index.js";
import { type InteractionAction, defineExecutor, findJsonViolation } from "../../src/index.js";
import { fakeExecutor } from "../helpers/fake-executor.js";

type NoopAction = InteractionAction<"noop", "noop", Record<string, never>, null>;

function noopDefinition() {
  return {
    id: "noop",
    defaults: { level: 1 },
    runtime: { module: "attest-fixture:noop", exportName: "createNoop" },
    actions: {
      noop: (): NoopAction => ({ executor: "noop", kind: "noop", payload: {} }),
    },
  } as const;
}

describe("defineExecutor", () => {
  it("returns the branded executor type with validated defaults and evidence default", () => {
    const type = defineExecutor(noopDefinition());
    expect(type.kind).toBe("attest.executorType");
    expect(type.id).toBe("noop");
    expect(type.defaults).toEqual({ level: 1 });
    expect(type.evidence).toEqual({});
    expect(type.runtime).toEqual({ module: "attest-fixture:noop", exportName: "createNoop" });
  });

  it("action constructors build plain JSON data only — no I/O, no hidden state", () => {
    const action = fakeExecutor.actions.echo("hi");
    expect(action).toEqual({ executor: "fake", kind: "echo", payload: { text: "hi" } });
    // The phantom result key is type-only: the action must round-trip as plain
    // JSON.
    expect(findJsonViolation(action)).toBeUndefined();
  });

  it("rejects an executor id that is not a kebab-case slug", () => {
    // actions: {} — the noop constructors carry executor id "noop", which is
    // (correctly) a compile error under a different id.
    expect(() => defineExecutor({ ...noopDefinition(), id: "Not A Slug", actions: {} })).toThrow(
      /defineExecutor\("Not A Slug"\).*manifest entry/s,
    );
  });

  it("rejects non-JSON defaults with a path diagnostic, before Zod can launder them to {}", () => {
    // jsonObjectSchema would parse a URL as {}, so the walk must fire first and
    // name the offending path.
    expect(() =>
      defineExecutor({
        id: "leaky",
        defaults: { endpoint: new URL("https://example.com/") as unknown as string },
        runtime: { module: "attest-fixture:leaky", exportName: "createLeaky" },
        actions: {},
      }),
    ).toThrow(JsonSerializationError);
  });

  it("rejects a runtime export name that is not a JS identifier", () => {
    expect(() =>
      defineExecutor({
        ...noopDefinition(),
        runtime: { module: "attest-fixture:noop", exportName: "create noop" },
      }),
    ).toThrow(/manifest entry/);
  });

  it("constrains action-constructor executor ids to the declared id at compile time", () => {
    // Without NoInfer<E>, E widens to the union of `id` and each action's executor
    // literal, so executor "other" under id "fake" would type-check. The
    // directive below is the assertion: `pnpm typecheck` reports it unused if
    // E widens.
    const build = () =>
      defineExecutor({
        id: "fake",
        defaults: {},
        runtime: { module: "attest-fixture:fake", exportName: "createFake" },
        actions: {
          stray: (): InteractionAction<"other", "go", Record<string, never>, null> => ({
            // @ts-expect-error executor "other" ≠ declared id "fake" (E must not widen)
            executor: "other",
            kind: "go",
            payload: {},
          }),
        },
      });
    expect(build).toBeTypeOf("function");
  });

  it("rejects a declared configSchema that does not accept its own defaults", () => {
    // The cast keeps Config = { prefix: string } so the schema type-matches; at
    // runtime the default is the number 42, which the string schema rejects.
    expect(() =>
      defineExecutor({
        id: "mismatch",
        defaults: { prefix: 42 as unknown as string },
        configSchema: z.strictObject({ prefix: z.string() }),
        runtime: { module: "attest-fixture:mismatch", exportName: "createMismatch" },
        actions: {},
      }),
    ).toThrow(/defaults do not satisfy the declared configSchema/);
  });

  it("rejects a runtime module specifier containing whitespace", () => {
    expect(() =>
      defineExecutor({
        ...noopDefinition(),
        runtime: { module: "attest fixture", exportName: "createNoop" },
      }),
    ).toThrow(/manifest entry/);
  });
});
