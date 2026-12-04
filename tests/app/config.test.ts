import { describe, expect, it } from "vitest";
import { appConfigHash } from "../../src/compiler/index.js";
import { diagnosticSchema } from "../../src/contracts/index.js";
import { AttestError, createAttestApp, parseAttestConfig } from "../../src/index.js";
// The shared double: `createAttestApp` takes the provider as `unknown`, so a
// hand-rolled stub is never checked against SessionProvider.
import { FakeProvider } from "../runtime/orchestrator/fake-provider.js";

function validConfig(): Record<string, unknown> {
  return {
    project: {
      name: "demo",
      acceptanceRoot: new URL("file:///tmp/acceptance/"),
      features: "features/**/*.feature",
      businessActions: "business-actions/*.md",
      verifications: "verifications/*.md",
      compiledRoot: "compiled",
    },
    compiler: {
      excludedTags: ["@wip"],
      phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
      ambiguity: "fail",
      requireFreshBeforeExpand: true,
      runSpecVersion: 2,
    },
    personas: "personas.md",
    evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
  };
}

describe("parseAttestConfig", () => {
  it("accepts the amended plan-shaped config and returns it", () => {
    const config = parseAttestConfig(validConfig());
    expect(config.project.name).toBe("demo");
    expect(config.compiler.runSpecVersion).toBe(2);
    expect(config.personas).toBe("personas.md");
  });

  it("createAttestApp exposes the parsed config", () => {
    const app = createAttestApp(validConfig());
    expect(app.config.project.compiledRoot).toBe("compiled");
  });

  for (const flag of ["multiPersona", "gangScheduling", "callerAssertedOutcome"] as const) {
    it(`rejects the dropped runner flag "${flag}" pointing at ADR-003`, () => {
      const raw = { ...validConfig(), [flag]: true };
      try {
        parseAttestConfig(raw);
        throw new Error("expected parseAttestConfig to throw");
      } catch (err) {
        expect(err).toBeInstanceOf(AttestError);
        const diag = diagnosticSchema.parse((err as AttestError).diagnostics[0]);
        expect(diag.code).toBe("attest.config.dropped-runner-flag");
        expect(diag.detail?.offender).toBe(flag);
        expect(diag.message).toContain("ADR-003");
      }
    });
  }

  it("rejects an unknown top-level key via the strict schema", () => {
    expect(() => parseAttestConfig({ ...validConfig(), bogus: 1 })).toThrow(AttestError);
  });

  it("rejects a runSpecVersion this build cannot emit", () => {
    const raw = validConfig();
    (raw.compiler as Record<string, unknown>).runSpecVersion = 1;
    expect(() => parseAttestConfig(raw)).toThrow(AttestError);
  });

  it("rejects a string acceptanceRoot (must be a URL instance)", () => {
    const raw = validConfig();
    (raw.project as Record<string, unknown>).acceptanceRoot = "./acceptance/";
    expect(() => parseAttestConfig(raw)).toThrow(AttestError);
  });

  for (const escaping of ["../shared", "/abs/compiled", "a/../../b", "file:///etc"]) {
    it(`rejects an escaping compiledRoot ${JSON.stringify(escaping)}`, () => {
      const raw = validConfig();
      (raw.project as Record<string, unknown>).compiledRoot = escaping;
      expect(() => parseAttestConfig(raw)).toThrow(AttestError);
    });
  }

  it("accepts a relocated but contained compiledRoot", () => {
    const raw = validConfig();
    (raw.project as Record<string, unknown>).compiledRoot = "build/compiled";
    expect(parseAttestConfig(raw).project.compiledRoot).toBe("build/compiled");
  });

  for (const field of ["features", "businessActions", "verifications"] as const) {
    const ext = field === "features" ? ".feature" : ".md";
    for (const escaping of [
      `/Users/alice/project/${field}/**/*${ext}`,
      `../shared/${field}/**/*${ext}`,
    ]) {
      it(`rejects an escaping ${field} glob ${JSON.stringify(escaping)}`, () => {
        const raw = validConfig();
        (raw.project as Record<string, unknown>)[field] = escaping;
        expect(() => parseAttestConfig(raw)).toThrow(AttestError);
      });
    }
  }

  it("still accepts the ordinary relative corpus globs (glob segments untouched)", () => {
    const config = parseAttestConfig(validConfig());
    expect(config.project.features).toBe("features/**/*.feature");
    expect(config.project.businessActions).toBe("business-actions/*.md");
  });
});

describe("session config (ADR-004 D7)", () => {
  it("defaults to no network access, no secrets, and no plain env", () => {
    const config = parseAttestConfig(validConfig());
    expect(config.session.allowHosts).toEqual([]);
    expect(config.session.secretNames).toEqual([]);
    expect(config.session.env).toEqual({});
    expect(config.session.baseUrl).toBeUndefined();
    expect(config.provider).toBeUndefined();
  });

  it("treats an all-empty declaration as the omitted position", () => {
    for (const session of [{}, { env: {}, secretNames: [], allowHosts: [] }]) {
      const config = parseAttestConfig({ ...validConfig(), session });
      expect(config.session.allowHosts).toEqual([]);
      expect(config.session.secretNames).toEqual([]);
    }
  });

  it("preserves every declared portable channel verbatim", () => {
    const config = parseAttestConfig({
      ...validConfig(),
      session: {
        baseUrl: "https://staging.internal:8443",
        env: { NODE_ENV: "test" },
        secretNames: ["API_TOKEN"],
        allowHosts: ["api.example.com", "api.example.com:8443"],
      },
    });
    expect(config.session.baseUrl).toBe("https://staging.internal:8443");
    expect(config.session.env).toEqual({ NODE_ENV: "test" });
    expect(config.session.secretNames).toEqual(["API_TOKEN"]);
    expect(config.session.allowHosts).toEqual(["api.example.com", "api.example.com:8443"]);
  });

  it("reports a malformed entry as a shape fault naming the config", () => {
    try {
      parseAttestConfig({ ...validConfig(), session: { allowHosts: ["https://api.example.com"] } });
      throw new Error("expected parseAttestConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AttestError);
      const diag = diagnosticSchema.parse((err as AttestError).diagnostics[0]);
      expect(diag.code).toBe("attest.config.invalid");
    }
  });

  it("rejects a secret VALUE smuggled in as a name→value map", () => {
    const raw = { ...validConfig(), session: { secretNames: { API_TOKEN: "sk-live-abc" } } };
    expect(() => parseAttestConfig(raw)).toThrow(AttestError);
  });

  it("rejects a name declared as both a plain env value and an approved secret", () => {
    const raw = {
      ...validConfig(),
      session: { env: { API_TOKEN: "plain" }, secretNames: ["API_TOKEN"] },
    };
    expect(() => parseAttestConfig(raw)).toThrow(AttestError);
  });

  for (const name of ["API TOKEN", "1TOKEN", "API=TOKEN", ""]) {
    it(`rejects the unsettable env/secret name ${JSON.stringify(name)}`, () => {
      expect(() =>
        parseAttestConfig({ ...validConfig(), session: { secretNames: [name] } }),
      ).toThrow(AttestError);
      expect(() =>
        parseAttestConfig({ ...validConfig(), session: { env: { [name]: "v" } } }),
      ).toThrow(AttestError);
    });
  }

  for (const host of ["https://api.example.com", "api.example.com/v1", "api example.com"]) {
    it(`rejects the URL-shaped allowHosts entry ${JSON.stringify(host)}`, () => {
      expect(() =>
        parseAttestConfig({ ...validConfig(), session: { allowHosts: [host] } }),
      ).toThrow(AttestError);
    });
  }

  it("keeps a subdomain wildcard verbatim for the adapter to match", () => {
    const config = parseAttestConfig({
      ...validConfig(),
      session: { allowHosts: ["*.example.com", "*.example.com:8443"] },
    });
    expect(config.session.allowHosts).toEqual(["*.example.com", "*.example.com:8443"]);
  });

  for (const host of ["*", "**", "*.", "a*.example.com", "sub.*.example.com"]) {
    it(`rejects the wildcard allowHosts entry ${JSON.stringify(host)}`, () => {
      expect(() =>
        parseAttestConfig({ ...validConfig(), session: { allowHosts: [host] } }),
      ).toThrow(AttestError);
    });
  }

  it("accepts allowAllHosts: true beside an empty allowlist", () => {
    const config = parseAttestConfig({ ...validConfig(), session: { allowAllHosts: true } });
    expect(config.session.allowAllHosts).toBe(true);
    expect(config.session.allowHosts).toEqual([]);
  });

  it("rejects allowAllHosts combined with allowHosts entries, naming the TLS-SNI trap", () => {
    try {
      parseAttestConfig({
        ...validConfig(),
        session: { allowAllHosts: true, allowHosts: ["api.example.com"] },
      });
      throw new Error("expected parseAttestConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AttestError);
      const message = (err as AttestError).message;
      expect(message).toContain("allowAllHosts cannot be combined with allowHosts");
      expect(message).toContain("TLS SNI");
      expect(message).toContain("hangs silently");
    }
  });

  it("rejects allowAllHosts: false — presence encoding, one spelling per posture", () => {
    expect(() =>
      parseAttestConfig({ ...validConfig(), session: { allowAllHosts: false } }),
    ).toThrow(AttestError);
  });

  it("rejects an unknown session key (backend-specific config never lands here)", () => {
    for (const backendSpecific of [
      { checkpoint: "attest-base" },
      { memory: "4G" },
      { cpus: 2 },
      { secrets: { API_TOKEN: "HOST_VAR@api.example.com" } },
    ]) {
      expect(() =>
        parseAttestConfig({ ...validConfig(), session: { ...backendSpecific } }),
      ).toThrow(AttestError);
    }
  });

  it("rejects a prototype-pollution key in the session subtree", () => {
    // JSON.parse makes `__proto__` an own key; an object literal would set the prototype.
    const raw = JSON.parse('{"session":{"env":{"__proto__":"x"}}}') as { session: unknown };
    try {
      parseAttestConfig({ ...validConfig(), session: raw.session });
      throw new Error("expected parseAttestConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AttestError);
      const diag = diagnosticSchema.parse((err as AttestError).diagnostics[0]);
      expect(diag.code).toBe("attest.config.forbidden-key");
      expect(diag.detail?.offender).toBe("session.env.__proto__");
    }
  });
});

describe("provider slot (ADR-004 D1/D7)", () => {
  it("accepts a constructed adapter and hands it to finalize()", async () => {
    const provider = new FakeProvider();
    const app = createAttestApp({ ...validConfig(), provider });
    expect(app.config.provider).toBe(provider);
    const registry = await app.finalize();
    expect(registry.sessionProvider).toBe(provider);
  });

  it("lets useSessionProvider override the configured adapter", async () => {
    const configured = new FakeProvider();
    const overriding = new FakeProvider();
    const app = createAttestApp({ ...validConfig(), provider: configured });
    app.useSessionProvider(overriding);
    expect((await app.finalize()).sessionProvider).toBe(overriding);
  });

  it("rejects a value that does not implement the SessionProvider seam", () => {
    for (const notAProvider of [{}, { provision: "yes" }, "shuru", 42, null]) {
      expect(() => parseAttestConfig({ ...validConfig(), provider: notAProvider })).toThrow(
        AttestError,
      );
    }
  });
});

describe("warmup — the pre-dispatch warm-up declaration", () => {
  // Overrides spread last, so a test can blank a required field:
  // `{ assert: undefined }` keeps the key, unlike a defaulted parameter.
  function warmup(operation: Record<string, unknown> = {}) {
    return {
      scenario: "Warm the sign-in route",
      persona: "probe",
      steps: [
        {
          phase: "given",
          stepText: "the sign-in route is interactive",
          operations: [
            {
              call: { surface: "web", module: "session", verb: "open" },
              body: { path: "/sign-in" },
              assert: [{ expr: ".data.ready == true", check: "the route is interactive" }],
              ...operation,
            },
          ],
        },
      ],
    };
  }

  it("is absent by default — the undeclared position is no warm-up at all", () => {
    expect(parseAttestConfig(validConfig())).not.toHaveProperty("warmup");
  });

  it("accepts a RunPlan-shaped warm-up and preserves it verbatim", () => {
    expect(parseAttestConfig({ ...validConfig(), warmup: warmup() }).warmup).toEqual(warmup());
  });

  it("rejects an operation with no assertion — a warm-up must name what it proves", () => {
    for (const missing of [{ assert: undefined }, { assert: [] }]) {
      expect(() => parseAttestConfig({ ...validConfig(), warmup: warmup(missing) })).toThrow(
        AttestError,
      );
    }
  });

  it("rejects a placeholder call address and a non-segment persona, like any compiled step", () => {
    const placeholder = warmup({ call: { surface: "web", module: "session", verb: "$VERB" } });
    expect(() => parseAttestConfig({ ...validConfig(), warmup: placeholder })).toThrow(AttestError);
    expect(() =>
      parseAttestConfig({ ...validConfig(), warmup: { ...warmup(), persona: "a/b" } }),
    ).toThrow(AttestError);
  });

  it("stays out of the compile-relevant config hash — declaring it never stales the artifacts", () => {
    expect(appConfigHash(parseAttestConfig({ ...validConfig(), warmup: warmup() }))).toBe(
      appConfigHash(parseAttestConfig(validConfig())),
    );
  });
});

describe("screens — the run map's model opt-in", () => {
  it("is off when absent and accepts the explicit off position", () => {
    expect(parseAttestConfig(validConfig())).not.toHaveProperty("screens");
    expect(
      parseAttestConfig({ ...validConfig(), screens: { modelJudgments: false } }).screens,
    ).toEqual({ modelJudgments: false });
  });

  it("refuses to opt in to model judgments that do not exist yet, saying so", () => {
    try {
      parseAttestConfig({ ...validConfig(), screens: { modelJudgments: true } });
      expect.unreachable("an opt-in that silently did nothing must not parse");
    } catch (error) {
      expect(error).toBeInstanceOf(AttestError);
      const diagnostic = diagnosticSchema.parse((error as AttestError).diagnostics[0]);
      expect(diagnostic.code).toBe("attest.config.invalid");
      expect(diagnostic.message).toContain("screens.modelJudgments is not available yet");
    }
  });
});

describe("publication — what exec records at admission", () => {
  const SESSION_REFERENCES = /\/c\/(ses_[0-9a-f-]{36})/;

  it("records no references when absent and keeps a one-group pattern as given", () => {
    expect(parseAttestConfig(validConfig())).not.toHaveProperty("publication");
    expect(
      parseAttestConfig({
        ...validConfig(),
        publication: { firstParentReferences: SESSION_REFERENCES },
      }).publication?.firstParentReferences,
    ).toBe(SESSION_REFERENCES);
  });

  it.each([
    ["no capture group", /ses_[0-9a-f-]{36}/],
    ["two capture groups", /\/c\/(ses)_([0-9a-f-]{36})/],
    ["a string, not a pattern", "/c/(ses_[0-9a-f-]{36})"],
  ])("refuses a reference pattern with %s at load", (_name, firstParentReferences) => {
    try {
      parseAttestConfig({ ...validConfig(), publication: { firstParentReferences } });
      expect.unreachable("a pattern admission would refuse must not load");
    } catch (error) {
      expect(error).toBeInstanceOf(AttestError);
      const diagnostic = diagnosticSchema.parse((error as AttestError).diagnostics[0]);
      expect(diagnostic.code).toBe("attest.config.invalid");
      expect(diagnostic.message).toContain("publication.firstParentReferences");
    }
  });

  it("stays out of the compile-relevant config hash — declaring it never stales the artifacts", () => {
    expect(
      appConfigHash(
        parseAttestConfig({
          ...validConfig(),
          publication: { firstParentReferences: SESSION_REFERENCES },
        }),
      ),
    ).toBe(appConfigHash(parseAttestConfig(validConfig())));
  });
});
