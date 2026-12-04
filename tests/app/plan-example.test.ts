import { describe, expect, it } from "vitest";
import { z } from "zod";
import app from "../fixtures/plan-example-app/attest.server.js";

const sessionSchema = z.strictObject({
  baseUrl: z.string().optional(),
  env: z.record(z.string(), z.string()),
  secretNames: z.array(z.string()),
  allowHosts: z.array(z.string()),
  fixtures: z.array(z.never()),
});

describe("host-app example (fixture)", () => {
  it("finalizes into the declared surfaces, drivers, and executors", async () => {
    const registry = await app.finalize();

    expect([...registry.surfaces.keys()].sort()).toEqual([
      "cli",
      "harness",
      "rest-api",
      "tui",
      "web",
    ]);

    // The api/ root registers under rest-api, and api-curl.ts is excluded by the project `exclude`.
    const addresses = registry.drivers.map((d) => `${d.surface}/${d.moduleId}`).sort();
    expect(addresses).toEqual([
      "cli/build",
      "harness/setup",
      "rest-api/health",
      "tui/session",
      "web/registration",
      "web/welcome",
    ]);
    expect(addresses).not.toContain("rest-api/api-curl");

    expect(registry.executors.map((e) => e.id).sort()).toEqual(["cli", "rest-api", "tui", "web"]);
  });

  it("resolves each executor's declared config through finalize", async () => {
    const registry = await app.finalize();
    // Every override in the example equals its executor default, so this only
    // proves a round trip. finalize.test.ts proves the merge.
    const rest = registry.executors.find((e) => e.id === "rest-api");
    expect(rest?.config.baseUrl).toEqual({ fromEnv: "BDD_BASE_URL" });
    const web = registry.executors.find((e) => e.id === "web");
    expect(web?.config.cache).toEqual({ root: ".attest/cache/web" });
  });

  it("resolves the RunSpec verb addresses against the registry", async () => {
    const registry = await app.finalize();
    expect(
      typeof registry.resolveVerb({ surface: "web", module: "registration", verb: "submit" }),
    ).toBe("function");
    expect(
      typeof registry.resolveVerb({ surface: "web", module: "welcome", verb: "getSignedInState" }),
    ).toBe("function");
  });

  it("carriesPortableSettingsInSessionConfigNotOnAProviderHandle", async () => {
    const registry = await app.finalize();
    const session = sessionSchema.parse(registry.config.session);
    // Structural assertions only: the host strings live in the fixture's
    // attest.server.ts and are not repeated here.
    expect(session.allowHosts).toHaveLength(2);
    expect(session.allowHosts.every((h) => typeof h === "string")).toBe(true);
    expect(session.secretNames).toHaveLength(2);
    expect(session.env).toEqual({});
    expect(registry.sessionProvider).toBeUndefined();
  });
});
