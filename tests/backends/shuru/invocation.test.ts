import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttestError } from "../../../src/app/errors.js";
import { DEFAULT_MEMORY_MB, resolveShuruConfig } from "../../../src/backends/shuru/config.js";
import type { ShuruProviderConfig } from "../../../src/backends/shuru/index.js";
import {
  BASE_URL_SECRET_BOUND_CODE,
  buildRunArgs,
  refuseLoopbackBaseUrlUnderRealMode,
  refuseSecretBoundBaseUrlUnderRealMode,
  resolveSecretFlags,
} from "../../../src/backends/shuru/invocation.js";

const config = (overrides: Partial<ShuruProviderConfig> = {}) =>
  resolveShuruConfig({ ...overrides });

const base = {
  mounts: [
    { source: "./runtime", location: "/attest/runtime" },
    { source: "./bundle", location: "/attest/bundle" },
  ],
  hostPort: 51234,
  descriptorPath: "/attest/session/session.json",
  entryPath: "/attest/runtime/backends/shuru/guest/daemon-entry.js",
  configPath: "./attest-shuru.json",
};

describe("shuru invocation construction (ADR-004 D8)", () => {
  it("bootsFromTheConfiguredCheckpointAndForwardsTheDaemonPort", () => {
    const args = buildRunArgs({
      ...base,
      spec: { allowHosts: [] },
      config: config({ checkpoint: "my-layer", cpus: 4, memoryMb: 4096, diskSizeMb: 8192 }),
    });
    expect(args.slice(0, 5)).toEqual(["run", "--config", base.configPath, "--from", "my-layer"]);
    expect(args).toContain("--cpus");
    expect(args[args.indexOf("--cpus") + 1]).toBe("4");
    expect(args[args.indexOf("--memory") + 1]).toBe("4096");
    // `run --from` ignores --disk-size yet echoes it back as though honoured, so
    // it is never emitted.
    expect(args).not.toContain("--disk-size");
    expect(args[args.indexOf("-p") + 1]).toBe("51234:8642");
  });

  it("defaultsGuestMemoryToTheBrowserBudget", () => {
    // ADR-006: without this default every session drops to shuru's 2048 MB.
    const args = buildRunArgs({ ...base, spec: { allowHosts: [] }, config: config() });
    expect(args[args.indexOf("--memory") + 1]).toBe(String(DEFAULT_MEMORY_MB));
    // build.sh hand-duplicates the number (SESSION_MEMORY_MB); nothing else keeps
    // the two from drifting.
    const buildSh = readFileSync(
      new URL("../../../scripts/attest-base/build.sh", import.meta.url),
      "utf8",
    );
    expect(buildSh).toMatch(new RegExp(`^SESSION_MEMORY_MB=${DEFAULT_MEMORY_MB}$`, "m"));
  });

  it("defaultsToTheBaseImageTheAdapterShips", () => {
    const args = buildRunArgs({ ...base, spec: { allowHosts: [] }, config: config() });
    expect(args[args.indexOf("--from") + 1]).toBe("attest-base");
  });

  it("mountsEveryResolvedFileReadOnlyAndNeverAsksForHostWrites", () => {
    const args = buildRunArgs({ ...base, spec: { allowHosts: [] }, config: config() });
    expect(args).toContain("./runtime:/attest/runtime:ro");
    expect(args).toContain("./bundle:/attest/bundle:ro");
    expect(args).not.toContain("--allow-host-writes");
    expect(args.filter((a) => a.endsWith(":rw"))).toEqual([]);
  });

  it("alwaysNamesTheAdaptersOwnConfigSoACwdShuruJsonCannotWidenTheSession", () => {
    // Without `--config`, `shuru run` merges `./shuru.json` from its CWD, which can
    // add `:rw` mounts, `allow_host_writes`, network, ports and a host command.
    for (const spec of [
      { allowHosts: [] },
      { allowHosts: ["api.example.com"] },
      { allowHosts: [], allowAllHosts: true as const },
    ]) {
      const args = buildRunArgs({ ...base, spec, config: config() });
      expect(args.filter((a) => a === "--config")).toHaveLength(1);
      expect(args[args.indexOf("--config") + 1]).toBe(base.configPath);
    }
  });

  it("emptyAllowlistPassesNoNetworkFlagAtAll", () => {
    const args = buildRunArgs({ ...base, spec: { allowHosts: [] }, config: config() });
    expect(args).not.toContain("--allow-net");
    expect(args).not.toContain("--allow-host");
  });

  it("declaredAllowlistOpensNetworkAndNarrowsItToExactlyThoseHosts", () => {
    const args = buildRunArgs({
      ...base,
      spec: { allowHosts: ["api.example.com", "cdn.example.com"] },
      config: config(),
    });
    // Shuru grants nothing without --allow-net; --allow-host then narrows it.
    expect(args).toContain("--allow-net");
    expect(args.filter((_, i) => args[i - 1] === "--allow-host")).toEqual([
      "api.example.com",
      "cdn.example.com",
    ]);
  });

  it("allowAllHostsMapsToBareAllowNetWithNoAllowHostFlags", () => {
    // Even one --allow-host beside --allow-net re-arms the TLS-SNI trap: a
    // plain-HTTP request to a listed host hangs silently.
    const args = buildRunArgs({
      ...base,
      spec: { allowHosts: [], allowAllHosts: true },
      config: config(),
    });
    expect(args).toContain("--allow-net");
    expect(args).not.toContain("--allow-host");
  });

  it("armedAllowlistArgvIsByteIdenticalWithTheAllowAllFieldAbsent", () => {
    // Full-argv equality, so ordering and adjacency regressions fail too.
    const args = buildRunArgs({
      ...base,
      spec: { allowHosts: ["api.example.com", "cdn.example.com"] },
      config: config(),
    });
    expect(args).toEqual([
      "run",
      "--config",
      base.configPath,
      "--from",
      "attest-base",
      "--memory",
      String(DEFAULT_MEMORY_MB),
      "-p",
      "51234:8642",
      "--mount",
      "./runtime:/attest/runtime:ro",
      "--mount",
      "./bundle:/attest/bundle:ro",
      "--allow-net",
      "--allow-host",
      "api.example.com",
      "--allow-host",
      "cdn.example.com",
      "--",
      "env",
      "NODE_EXTRA_CA_CERTS=/etc/ssl/certs/shuru-proxy.pem",
      "node",
      "/attest/runtime/backends/shuru/guest/daemon-entry.js",
      "/attest/session/session.json",
    ]);
  });

  it("refusesASpecCarryingBothPosturesRatherThanChoosingOne", () => {
    // The adapter must not pick one: keeping the list re-arms the SNI trap, and
    // dropping it widens a declared restriction.
    expect(() =>
      buildRunArgs({
        ...base,
        spec: { allowHosts: ["api.example.com"], allowAllHosts: true },
        config: config(),
      }),
    ).toThrow(/mutually exclusive/);
  });

  it("endsWithTheDaemonEntryAfterTheCommandSeparator", () => {
    // The `env NODE_EXTRA_CA_CERTS=…` wrapper is unconditional: Node ignores a
    // missing path, and a conditional wrapper would couple the argv tail to the
    // secret flags.
    const args = buildRunArgs({ ...base, spec: { allowHosts: [] }, config: config() });
    expect(args.slice(args.indexOf("--"))).toEqual([
      "--",
      "env",
      "NODE_EXTRA_CA_CERTS=/etc/ssl/certs/shuru-proxy.pem",
      "node",
      "/attest/runtime/backends/shuru/guest/daemon-entry.js",
      "/attest/session/session.json",
    ]);
  });

  it("carriesNoUserSuppliedFlags", () => {
    const args = buildRunArgs({
      ...base,
      spec: { allowHosts: ["api.example.com"], secretNames: ["TOKEN"] },
      config: config({
        cpus: 2,
        memoryMb: 2048,
        secrets: { TOKEN: { env: "HOST_TOKEN", hosts: ["api.example.com"] } },
      }),
    });
    const flags = args.slice(0, args.indexOf("--")).filter((a) => a.startsWith("--") || a === "-p");
    expect(new Set(flags)).toEqual(
      new Set([
        "--config",
        "--from",
        "--cpus",
        "--memory",
        "-p",
        "--mount",
        "--allow-net",
        "--allow-host",
        "--secret",
      ]),
    );
  });
});

describe("secret bindings map approved NAMES onto the substrate (ADR-004 D5)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("bindsEachApprovedNameToItsHostEnvVarAndHosts", () => {
    expect(
      resolveSecretFlags(
        ["TOKEN"],
        { TOKEN: { env: "HOST_TOKEN", hosts: ["api.example.com", "auth.example.com"] } },
        ["api.example.com"],
      ),
    ).toEqual(["--secret", "TOKEN=HOST_TOKEN@api.example.com,auth.example.com"]);
  });

  it("refusesAnApprovedNameWithNoBindingRatherThanBootingWithoutIt", () => {
    expect(() => resolveSecretFlags(["TOKEN"], {}, ["api.example.com"])).toThrow(
      /no binding for it/,
    );
  });

  it("refusesABindingWhoseSecretCouldNeverBeUsedBecauseTheAllowlistIsEmpty", () => {
    expect(() =>
      resolveSecretFlags(
        ["TOKEN"],
        { TOKEN: { env: "HOST_TOKEN", hosts: ["api.example.com"] } },
        [],
      ),
    ).toThrow(/allowHosts is empty/);
  });

  it("acceptsABindingUnderAllowAllHosts: interception is per-host, independent of the allowlist", () => {
    // Under bare --allow-net the proxy still intercepts the bound host
    // individually, so the secret is usable.
    expect(
      resolveSecretFlags(
        ["TOKEN"],
        { TOKEN: { env: "HOST_TOKEN", hosts: ["api.example.com"] } },
        [],
        true,
      ),
    ).toEqual(["--secret", "TOKEN=HOST_TOKEN@api.example.com"]);
  });

  it("refusesAHostlessBinding", () => {
    expect(() =>
      resolveSecretFlags(["TOKEN"], { TOKEN: { env: "HOST_TOKEN", hosts: [] } }, ["a.example.com"]),
    ).toThrow(/declares no hosts/);
  });

  it("buildsTheFullAllowAllPlusSecretArgv: bare --allow-net beside the binding", () => {
    const args = buildRunArgs({
      ...base,
      spec: { allowHosts: [], allowAllHosts: true, secretNames: ["TOKEN"] },
      config: config({
        secrets: { TOKEN: { env: "HOST_TOKEN", hosts: ["api.example.com"] } },
      }),
    });
    expect(args).toContain("--allow-net");
    expect(args).not.toContain("--allow-host");
    expect(args).toContain("TOKEN=HOST_TOKEN@api.example.com");
  });

  it("neverNamesASecretVALUEinAFlag", () => {
    const literal = "FAKE-ARGV-SECRET-not-a-real-credential-1029384756";
    // stubEnv rather than assignment: `delete process.env.X` is banned by lint and
    // `= undefined` leaves the string "undefined" behind for later tests.
    vi.stubEnv("SHURU_TEST_TOKEN", literal);
    const args = buildRunArgs({
      ...base,
      spec: { allowHosts: ["api.example.com"], secretNames: ["TOKEN"] },
      config: config({
        secrets: { TOKEN: { env: "SHURU_TEST_TOKEN", hosts: ["api.example.com"] } },
      }),
    });
    expect(args.join(" ")).not.toContain(literal);
    expect(args).toContain("TOKEN=SHURU_TEST_TOKEN@api.example.com");
  });
});

describe("loopback baseUrl under real mode is a provisioning refusal", () => {
  const REAL = { mode: "real" as const };

  it("refusesEveryLoopbackSpellingNamingTheLanIpRecipe", () => {
    for (const baseUrl of [
      "http://localhost:3000",
      "http://app.localhost:3000",
      "https://127.0.0.1",
      "http://127.10.20.30:8080",
      "http://[::1]:3000",
      "http://0.0.0.0:3000",
      // WHATWG keeps the root-label trailing dot on names ("localhost." stays "localhost.").
      "http://localhost.:3000",
      "http://app.localhost.:3000",
      // IPv4-mapped IPv6: the parser re-serializes these in hex ("::ffff:7f00:1"),
      // which dotted checks alone would miss.
      "http://[::ffff:127.0.0.1]:3000",
      "http://[::ffff:127.255.0.9]:3000",
      "http://[::ffff:0.0.0.0]:3000",
    ]) {
      let thrown: Error | undefined;
      try {
        refuseLoopbackBaseUrlUnderRealMode({ baseUrl, browser: REAL });
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown, baseUrl).toBeDefined();
      expect(thrown?.message, baseUrl).toContain("localhost is the VM itself");
      expect(thrown?.message, baseUrl).toContain("http://<lan-ip>:<port>");
      expect(thrown?.message, baseUrl).toContain("ipconfig getifaddr en0");
      expect(thrown?.message, baseUrl).toContain("0.0.0.0");
      expect(thrown?.message, baseUrl).toContain("allowAllHosts");
    }
  });

  it("passesRoutableAndExternalAddressesUntouched", () => {
    for (const baseUrl of [
      "http://192.168.1.20:3000",
      "http://10.0.0.7:8080",
      "https://sut.example.com",
      "http://sut.invalid:3000",
      "http://127geoff.example.com", // a HOSTNAME that merely starts with 127
      // An IPv4-mapped LAN address is routable, not loopback.
      "http://[::ffff:c0a8:114]:3000",
      "http://[::ffff:192.168.1.20]:3000",
    ]) {
      expect(
        () => refuseLoopbackBaseUrlUnderRealMode({ baseUrl, browser: REAL }),
        baseUrl,
      ).not.toThrow();
    }
  });

  it("neverJudgesASimulatedSessionOrAnUnparseableAddress", () => {
    // ADR-004 D4: baseUrl travels verbatim, and a dry-run stub navigates nowhere.
    expect(() =>
      refuseLoopbackBaseUrlUnderRealMode({ baseUrl: "http://localhost:3000", browser: undefined }),
    ).not.toThrow();
    expect(() =>
      refuseLoopbackBaseUrlUnderRealMode({ baseUrl: "not a url at all", browser: REAL }),
    ).not.toThrow();
  });
});

describe("a baseUrl on a secret-bound host under real mode is a provisioning refusal", () => {
  const REAL = { mode: "real" as const };
  const bindings = {
    API_KEY: { env: "HOST_API_KEY", hosts: ["api.example.com", "*.internal.example.net"] },
    UNAPPROVED: { env: "HOST_OTHER", hosts: ["other.example.org"] },
  };
  const refusal = (baseUrl: string, secretNames: readonly string[] = ["API_KEY"]) => {
    try {
      refuseSecretBoundBaseUrlUnderRealMode({ baseUrl, browser: REAL, secretNames }, bindings);
    } catch (err) {
      return err as AttestError;
    }
    return undefined;
  };

  it("refusesAnExactAndAWildcardMatchWithAStableCodeAndTheRemedy", () => {
    // Each spelling names the same host: case, port, path and the root-label
    // trailing dot do not matter.
    for (const [baseUrl, pattern] of [
      ["https://api.example.com", "api.example.com"],
      ["https://API.Example.COM:443/app?x=1", "api.example.com"],
      ["https://api.example.com./", "api.example.com"],
      ["https://app.internal.example.net/", "*.internal.example.net"],
      ["https://a.b.internal.example.net/", "*.internal.example.net"],
    ] as const) {
      const thrown = refusal(baseUrl);
      expect(thrown, baseUrl).toBeInstanceOf(AttestError);
      expect(thrown?.diagnostics, baseUrl).toHaveLength(1);
      const [diagnostic] = thrown?.diagnostics ?? [];
      expect(diagnostic?.code, baseUrl).toBe(BASE_URL_SECRET_BOUND_CODE);
      expect(BASE_URL_SECRET_BOUND_CODE).toBe("attest.backend.shuru.base-url-secret-bound");
      expect(diagnostic?.detail, baseUrl).toMatchObject({ offender: "API_KEY", pattern });
      expect(diagnostic?.message, baseUrl).toContain("cannot use a bound secret");
      expect(diagnostic?.message, baseUrl).toContain("remedy:");
    }
  });

  it("passesHostsNoApprovedSecretIsBoundTo", () => {
    for (const baseUrl of [
      "https://app.example.com",
      // A suffix match needs a label boundary, and `*.suffix` does not cover
      // the bare suffix: a wrong refusal would turn away a working session.
      "https://notapi.example.com",
      "https://api.example.com.evil.test",
      "https://internal.example.net",
      "https://xinternal.example.net",
      "http://192.168.1.20:3000",
      // Only TLS on the default port is intercepted: a plain-HTTP app on a
      // bound host still loads, and another port is left to the browser.
      "http://api.example.com",
      "http://api.example.com:3000/app",
      "https://api.example.com:8443",
      // Bound, but not approved by this session, so never handed to Shuru.
      "https://other.example.org",
    ]) {
      expect(refusal(baseUrl), baseUrl).toBeUndefined();
    }
    expect(refusal("https://api.example.com", [])).toBeUndefined();
  });

  it("refusesEveryHttpsHostUnderABareStarBinding", () => {
    const everywhere = { ANY: { env: "HOST_ANY", hosts: ["*"] } };
    const attempt = (baseUrl: string) => () =>
      refuseSecretBoundBaseUrlUnderRealMode(
        { baseUrl, browser: REAL, secretNames: ["ANY"] },
        everywhere,
      );
    expect(attempt("https://app.example.com")).toThrow(/secret "ANY" is bound to \(\*\)/);
    expect(attempt("http://192.168.1.20:3000")).not.toThrow();
  });

  it("neverJudgesASimulatedSessionAnUnparseableAddressOrAnUnboundAdapter", () => {
    expect(() =>
      refuseSecretBoundBaseUrlUnderRealMode(
        { baseUrl: "https://api.example.com", browser: undefined, secretNames: ["API_KEY"] },
        bindings,
      ),
    ).not.toThrow();
    expect(refusal("not a url at all")).toBeUndefined();
    expect(() =>
      refuseSecretBoundBaseUrlUnderRealMode(
        { baseUrl: "https://api.example.com", browser: REAL, secretNames: ["API_KEY"] },
        undefined,
      ),
    ).not.toThrow();
  });
});
