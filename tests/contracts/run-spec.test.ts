import { describe, expect, it } from "vitest";
import {
  MAX_OPERATION_BODY_BYTES,
  RESERVED_EXPORT_NAMES,
  parseRunSpecV2,
  runSpecV2Schema,
} from "../../src/contracts/index.js";
import { ContractVersionError } from "../../src/index.js";

// Built via JSON round-trip so every test sees what a reader of a compiled
// artifact would see.
function validRunSpec(): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify({
      version: 2,
      source: { kind: "action", id: "register-account" },
      operations: [
        {
          call: { surface: "web", module: "registration", verb: "submit" },
          body: { name: "$NAME", email: "$EMAIL", password: "$PASSWORD" },
          assert: [{ expr: ".data.submitted == true", check: "registration form submitted" }],
          exports: { ACCOUNT_EMAIL: ".data.email" },
        },
        {
          call: { surface: "web", module: "welcome", verb: "getSignedInState" },
          assert: [{ expr: ".data.signedIn == true", check: "new account is signed in" }],
        },
      ],
    }),
  );
}

function firstOp(spec: Record<string, unknown>): Record<string, unknown> {
  const op = (spec.operations as Record<string, unknown>[]).at(0);
  if (!op) throw new Error("fixture has no operations");
  return op;
}

describe("RunSpec v2 schema", () => {
  it("parses the plan-shaped fixture and preserves every field strictly", () => {
    const spec = parseRunSpecV2(validRunSpec());
    expect(spec.version).toBe(2);
    expect(spec.source).toEqual({ kind: "action", id: "register-account" });
    expect(spec.operations).toHaveLength(2);
    const [first, second] = spec.operations;
    expect(first?.call).toEqual({ surface: "web", module: "registration", verb: "submit" });
    expect(first?.body).toEqual({ name: "$NAME", email: "$EMAIL", password: "$PASSWORD" });
    expect(first?.assert?.[0]).toEqual({
      expr: ".data.submitted == true",
      check: "registration form submitted",
    });
    expect(first?.exports).toEqual({ ACCOUNT_EMAIL: ".data.email" });
    expect(second?.call.verb).toBe("getSignedInState");
  });

  it("rejects unknown top-level and operation-level keys (strict shape)", () => {
    const extraTop = { ...validRunSpec(), runner: { multiPersona: true } };
    expect(runSpecV2Schema.safeParse(extraTop).success).toBe(false);

    const spec = validRunSpec();
    firstOp(spec).timeoutMs = 5000;
    expect(runSpecV2Schema.safeParse(spec).success).toBe(false);
  });

  it("rejects an empty operations list", () => {
    const spec = { ...validRunSpec(), operations: [] };
    expect(runSpecV2Schema.safeParse(spec).success).toBe(false);
  });
});

describe("doctrine: literal verb addresses — dynamic addresses rejected", () => {
  const placeholderVariants = ["$IMPORT_VERB", "{{verb}}", "${verb}"];

  for (const field of ["surface", "module", "verb"] as const) {
    for (const placeholder of placeholderVariants) {
      it(`rejects ${JSON.stringify(placeholder)} in call.${field}`, () => {
        const spec = validRunSpec();
        const call = firstOp(spec).call as Record<string, string>;
        call[field] = placeholder;
        const result = runSpecV2Schema.safeParse(spec);
        expect(result.success).toBe(false);
        if (!result.success) {
          const paths = result.error.issues.map((i) => i.path.join("."));
          expect(paths).toContain(`operations.0.call.${field}`);
        }
      });
    }
  }

  it("rejects a placeholder embedded inside a module path segment", () => {
    const spec = validRunSpec();
    (firstOp(spec).call as Record<string, string>).module = "auth/$MODULE";
    expect(runSpecV2Schema.safeParse(spec).success).toBe(false);
  });

  it("accepts the full literal grammar: kebab surfaces, path modules, camelCase verbs", () => {
    const spec = validRunSpec();
    firstOp(spec).call = {
      surface: "rest-api",
      module: "auth/session-setup",
      verb: "readSignedInState",
    };
    expect(runSpecV2Schema.safeParse(spec).success).toBe(true);
  });

  it("keeps placeholders LEGAL in operation body string leaves", () => {
    const spec = parseRunSpecV2(validRunSpec());
    expect(spec.operations[0]?.body?.name).toBe("$NAME");
  });
});

describe("RunSpec v2 payload safety", () => {
  for (const key of ["__proto__", "constructor", "prototype"]) {
    it(`rejects prototype-pollution key "${key}" anywhere in the body`, () => {
      const spec = validRunSpec();
      // JSON.parse, not an object literal, so `__proto__` lands as an own key.
      firstOp(spec).body = JSON.parse(`{"profile": {"${key}": {"polluted": true}}}`);
      const result = runSpecV2Schema.safeParse(spec);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message.includes(key))).toBe(true);
      }
    });
  }

  it("rejectsCyclicOperationBody: a self-referential body fails cleanly instead of overflowing the stack", () => {
    // The only case that exercises the try/catch around JSON.stringify: the
    // prototype-pollution and oversize inputs stringify without throwing.
    const spec = validRunSpec();
    const body: Record<string, unknown> = { name: "$NAME" };
    body.self = body;
    firstOp(spec).body = body;
    const result = runSpecV2Schema.safeParse(spec);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.message.includes("body must be acyclic JSON"))).toBe(
        true,
      );
    }
  });

  it("rejects a body over the serialized size limit", () => {
    const spec = validRunSpec();
    firstOp(spec).body = {
      blob: "x".repeat(MAX_OPERATION_BODY_BYTES + 1),
    };
    expect(runSpecV2Schema.safeParse(spec).success).toBe(false);
  });
});

describe("RunSpec v2 bounded assertion grammar", () => {
  const valid = [
    ".data.submitted == true",
    ".data.count != 0",
    '.data.user.name == "person-a"',
    ".data.items[0].id == $ACCOUNT_ID",
    ".ok == true",
  ];
  const invalid = [
    "1 == 1", // no selector
    ".data.submitted === true", // JS operator, not in grammar
    ".data | length == 2", // jq pipes are out of scope
    ".data.submitted == submitted", // bare-word literal
    "data.submitted == true", // selector must start with '.'
  ];

  for (const expr of valid) {
    it(`accepts ${JSON.stringify(expr)}`, () => {
      const spec = validRunSpec();
      firstOp(spec).assert = [{ expr, check: "c" }];
      expect(runSpecV2Schema.safeParse(spec).success).toBe(true);
    });
  }

  for (const expr of invalid) {
    it(`rejects ${JSON.stringify(expr)}`, () => {
      const spec = validRunSpec();
      firstOp(spec).assert = [{ expr, check: "c" }];
      expect(runSpecV2Schema.safeParse(spec).success).toBe(false);
    });
  }
});

describe("RunSpec v2 exports grammar", () => {
  it("rejects non-UPPER_SNAKE export names", () => {
    const spec = validRunSpec();
    firstOp(spec).exports = { accountEmail: ".data.email" };
    expect(runSpecV2Schema.safeParse(spec).success).toBe(false);
  });

  for (const reserved of RESERVED_EXPORT_NAMES) {
    it(`rejects reserved runtime export name ${reserved}`, () => {
      const spec = validRunSpec();
      firstOp(spec).exports = { [reserved]: ".data.id" };
      expect(runSpecV2Schema.safeParse(spec).success).toBe(false);
    });
  }

  // z.record strips an own `__proto__` key before the name grammar can reject
  // it, so without the raw-input guard the export is silently dropped.
  for (const key of ["__proto__", "constructor", "prototype"]) {
    it(`rejects prototype-pollution key "${key}" as an export name`, () => {
      const spec = validRunSpec();
      // JSON.parse, not an object literal, so `__proto__` lands as an own key.
      firstOp(spec).exports = JSON.parse(`{"${key}": ".data.token"}`);
      const result = runSpecV2Schema.safeParse(spec);
      expect(result.success).toBe(false);
    });
  }

  it("rejects export values outside the bounded selector grammar", () => {
    const spec = validRunSpec();
    firstOp(spec).exports = { TOKEN: "process.env.SECRET" };
    expect(runSpecV2Schema.safeParse(spec).success).toBe(false);
  });
});

describe("RunSpec version gate", () => {
  it("rejects a v1 document with a diagnostic naming the component and both versions", () => {
    const v1 = { ...validRunSpec(), version: 1 };
    let caught: unknown;
    try {
      parseRunSpecV2(v1);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ContractVersionError);
    const diagnostic = (caught as ContractVersionError).diagnostic;
    expect(diagnostic.component).toBe("RunSpec");
    expect(diagnostic.supported).toBe(2);
    expect(diagnostic.received).toBe(1);
    expect(diagnostic.message).toContain("RunSpec");
    expect(diagnostic.message).toContain("2");
    expect(diagnostic.message).toContain("1");
  });
});
