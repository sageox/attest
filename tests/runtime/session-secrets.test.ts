import { expect, it } from "vitest";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import { createSecretValueRedactor } from "../../src/runtime/redaction.js";
import { sessionSecrets } from "../../src/runtime/session-secrets.js";

it("keeps learned credential masking isolated and preserves it after capacity refusal", () => {
  const first = sessionSecrets(createFixedSessionResources({}));
  const second = sessionSecrets(createFixedSessionResources({}));
  first.add(["opaque-issued-proof"]);
  expect(first.redact("opaque-issued-proof")).toBe("<redacted-secret>");
  expect(second.redact("opaque-issued-proof")).toBe("opaque-issued-proof");
  expect(() => first.add(["partial-addition", "x".repeat(4 * 1024 * 1024)])).toThrow("capacity");
  expect(first.redact("opaque-issued-proof")).toBe("<redacted-secret>");
  expect(first.redact("partial-addition")).toBe("partial-addition");
  first.add(["partial-addition"]);
  expect(first.redact("partial-addition")).toBe("<redacted-secret>");
});

it("masks base and learned values as one longest-first set, recompiling after an add", () => {
  const learned = sessionSecrets(createFixedSessionResources({}));
  const mask = learned.valueRedactorWith(["Zq7x"]);
  expect(mask("a-Zq7x-b")).toBe("a-<redacted-secret>-b");
  learned.add(["join-Zq7x-opaque"]);
  expect(mask("sent join-Zq7x-opaque")).toBe("sent <redacted-secret>");
  // Contrast: chaining the two redactors, base first, leaves the remainder.
  expect(learned.redact(createSecretValueRedactor(["Zq7x"])("join-Zq7x-opaque"))).toBe(
    "join-<redacted-secret>-opaque",
  );
  const reverse = sessionSecrets(createFixedSessionResources({}));
  const reverseMask = reverse.valueRedactorWith(["tOKen-9a1f"]);
  reverse.add(["OK"]);
  expect(reverseMask("key tOKen-9a1f")).toBe("key <redacted-secret>");
});

it("redacts evidence over base and learned values as one set, recompiling after an add", () => {
  const learned = sessionSecrets(createFixedSessionResources({}));
  const redact = learned.evidenceRedactorWith(["Zq7x"]);
  const url = "see http://h.example/x?t=abcOKdef";
  expect(redact(url)).toBe("see http://h.example/x?<redacted>");
  expect(redact("a Zq7x b")).toBe("a <redacted-secret> b");
  learned.add(["OK", "join-Zq7x-opaque"]);
  expect(redact(url)).toBe("see http://h.example/x?<redacted-secret>");
  expect(redact("sent join-Zq7x-opaque")).toBe("sent <redacted-secret>");
});
