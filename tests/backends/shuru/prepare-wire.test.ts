import { expect, it } from "vitest";
import { ROUTE, SESSION_PROTOCOL_VERSION } from "../../../src/backends/shuru/protocol.js";
import { prepareForCollectionResponseSchema } from "../../../src/backends/shuru/wire.js";
it("requires revision 7 and strictly validates the preparation response", () => {
  expect(SESSION_PROTOCOL_VERSION).toBe(7);
  expect(ROUTE.prepareForCollection).toBe("/prepare-for-collection");
  const result = prepareForCollectionResponseSchema.parse(
    JSON.parse(
      '{"diagnostics":[{"severity":"warning","code":"attest.cli.unfinished-process-cleaned","message":"Cleaned up"}]}',
    ),
  );
  expect(result.diagnostics[0]?.severity).toBe("warning");
  expect(
    prepareForCollectionResponseSchema.safeParse(JSON.parse('{"diagnostics":[],"disposed":true}'))
      .success,
  ).toBe(false);
  expect(
    prepareForCollectionResponseSchema.safeParse(
      JSON.parse('{"diagnostics":[{"severity":"success","code":"x","message":"x"}]}'),
    ).success,
  ).toBe(false);
});
