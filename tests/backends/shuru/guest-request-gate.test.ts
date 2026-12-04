// A form post or no-cors fetch from a page in the guest browser needs no
// preflight, so the gate is the only thing between that page and the session's verbs.

import { describe, expect, it } from "vitest";

import { gateRequest } from "../../../src/backends/shuru/guest/request-gate.js";
import { ROUTE, SESSION_TOKEN_HEADER } from "../../../src/backends/shuru/protocol.js";

const TOKEN = "a".repeat(64);
const withToken = (method: string, token: string = TOKEN) => ({
  method,
  headers: { [SESSION_TOKEN_HEADER]: token },
});

describe("the session daemon's request gate", () => {
  it.each(Object.values(ROUTE))("refusesAnUnauthenticatedRequestTo %s", (route) => {
    expect(gateRequest({ method: "POST", headers: {} }, route, TOKEN)).toEqual({
      status: 401,
      error: "missing or wrong session token",
    });
  });

  it("refusesAWrongTokenOfTheRightLength", () => {
    expect(gateRequest(withToken("GET", "b".repeat(64)), ROUTE.hello, TOKEN)?.status).toBe(401);
  });

  it("refusesATokenThatIsOnlyAPrefix", () => {
    expect(gateRequest(withToken("GET", TOKEN.slice(0, 63)), ROUTE.hello, TOKEN)?.status).toBe(401);
  });

  it("neverMatchesAnEmptyExpectedToken", () => {
    expect(gateRequest(withToken("GET", ""), ROUTE.hello, "")?.status).toBe(401);
  });

  it.each([ROUTE.invoke, ROUTE.prepareForCollection, ROUTE.shutdown])(
    "refusesAStateChangingRouteOverGet %s",
    (route) => {
      expect(gateRequest(withToken("GET"), route, TOKEN)).toEqual({
        status: 405,
        error: "POST required",
      });
    },
  );

  it.each([ROUTE.hello, ROUTE.artifacts, ROUTE.artifact, ROUTE.screencast])(
    "admitsAnAuthenticatedRead %s",
    (route) => {
      expect(gateRequest(withToken("GET"), route, TOKEN)).toBeNull();
    },
  );

  it("admitsAnAuthenticatedInvoke", () => {
    expect(gateRequest(withToken("POST"), ROUTE.invoke, TOKEN)).toBeNull();
  });
});
