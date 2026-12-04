import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ForbiddenKeyError,
  JsonSerializationError,
  jsonValueSchema,
  parseVersioned,
} from "../../src/contracts/index.js";
import { ContractVersionError } from "../../src/index.js";

// Minimal stand-in contract so this suite tests the helper itself, not any
// specific schema.
const testSchema = z.strictObject({ version: z.literal(1), value: z.string() });

describe("parseVersioned — the shared trust-boundary version gate", () => {
  it("passes a matching version through to full schema validation", () => {
    expect(parseVersioned("TestContract", 1, testSchema, { version: 1, value: "ok" })).toEqual({
      version: 1,
      value: "ok",
    });
  });

  it("still applies the strict schema after the version gate", () => {
    expect(() =>
      parseVersioned("TestContract", 1, testSchema, { version: 1, value: "ok", extra: true }),
    ).toThrow(z.ZodError);
  });

  it("names the component and both versions on mismatch", () => {
    try {
      parseVersioned("TestContract", 1, testSchema, { version: 7, value: "ok" });
      expect.unreachable("mismatched versions must be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractVersionError);
      const { diagnostic, message } = err as ContractVersionError;
      expect(diagnostic).toEqual({
        code: "attest.contract.version-mismatch",
        component: "TestContract",
        supported: 1,
        received: 7,
        message,
      });
      expect(message).toContain("TestContract");
      expect(message).toContain("1");
      expect(message).toContain("7");
    }
  });

  it("treats a missing version field as a version error, not a shape error", () => {
    try {
      parseVersioned("TestContract", 1, testSchema, { value: "ok" });
      expect.unreachable("missing version must be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractVersionError);
      expect((err as ContractVersionError).diagnostic.received).toBeNull();
      expect((err as ContractVersionError).message).toContain("no numeric version field");
    }
  });

  it("rejects non-object and string-version documents with the version diagnostic", () => {
    for (const input of [null, "v1", 42, { version: "1", value: "ok" }]) {
      try {
        parseVersioned("TestContract", 1, testSchema, input);
        expect.unreachable("non-conforming version fields must be rejected");
      } catch (err) {
        expect(err).toBeInstanceOf(ContractVersionError);
        expect((err as ContractVersionError).diagnostic.component).toBe("TestContract");
      }
    }
  });

  // JSON.parse never produces an inherited property; this guards a hand-crafted
  // in-process object.
  it("does not accept a version inherited from the prototype chain", () => {
    const inherited = Object.assign(Object.create({ version: 1 }), { value: "ok" });
    expect(Object.getPrototypeOf(inherited).version).toBe(1); // sanity: inherited, not own
    try {
      parseVersioned("TestContract", 1, testSchema, inherited);
      expect.unreachable("an inherited version must not satisfy the gate");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractVersionError);
      expect((err as ContractVersionError).diagnostic.received).toBeNull();
    }
  });

  // z.record/z.strictObject silently drop an own `__proto__` anywhere in the tree,
  // so the sweep must reject it before any schema runs.
  it("rejects an own __proto__ key anywhere in the raw document", () => {
    const polluted = JSON.parse('{"version":1,"value":"ok","__proto__":{"polluted":true}}');
    expect(() => parseVersioned("TestContract", 1, testSchema, polluted)).toThrow(
      ForbiddenKeyError,
    );
  });

  it("rejects a nested own __proto__ key, not only a top-level one", () => {
    const nested = z.strictObject({
      version: z.literal(1),
      nested: z.record(z.string(), z.number()),
    });
    const polluted = JSON.parse('{"version":1,"nested":{"__proto__":{"x":1},"a":2}}');
    expect(() => parseVersioned("TestContract", 1, nested, polluted)).toThrow(ForbiddenKeyError);
  });

  it("rejectsCycleMaskedByAPrecedingNonCycleViolation: a circular reference behind a Date field is still caught", () => {
    // `data` is the lazy recursive JSON schema, which recurses forever on a cycle.
    const generic = z.strictObject({ version: z.literal(1), data: jsonValueSchema });
    // `a` (a Date) comes before `b` (the cycle) in own-key order, so a first-hit
    // walk would report the Date and skip the cycle.
    const cyclic: Record<string, unknown> = { a: new Date(0) };
    cyclic.b = cyclic;
    const input = { version: 1, data: cyclic };
    let caught: unknown;
    try {
      parseVersioned("TestContract", 1, generic, input);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(JsonSerializationError);
    expect((caught as JsonSerializationError).violation.reason).toBe("circular reference");
  });

  // z.record rebuilds from an object's own-enumerable keys regardless of its
  // prototype, so a cycle through a custom-prototype object overflows the lazy
  // JSON schema like a plain-object cycle.
  it("rejectsCycleThroughCustomPrototypeObject: a cycle via an Object.create(proto) node is still caught", () => {
    const generic = z.strictObject({ version: z.literal(1), data: jsonValueSchema });
    const node = Object.create({ inherited: "ignored" }) as Record<string, unknown>;
    node.self = node;
    const input = { version: 1, data: node };
    let caught: unknown;
    try {
      parseVersioned("TestContract", 1, generic, input);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(JsonSerializationError);
    expect((caught as JsonSerializationError).violation.reason).toBe("circular reference");
  });
});
