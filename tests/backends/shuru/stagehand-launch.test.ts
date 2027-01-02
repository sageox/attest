import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import type { ExecutorManifestEntry } from "../../../src/contracts/project-bundle-manifest.js";
import { webExecutor } from "../../../src/executors/web.js";
import { createAttestApp } from "../../../src/index.js";

import {
  CONSOLE_RING_CAPACITY,
  MAX_CONSOLE_LINE_CHARS,
  type RuntimeExceptionThrownEvent,
  type StagehandConsoleMessage,
  applyDeviceEmulation,
  chromiumLaunchArgs,
  createConsoleRing,
  deviceProfileArgs,
  driverHandleFor,
  forbidCertificateOverride,
  formatConsoleLine,
  formatExceptionLine,
  hasTentativeIpv6Address,
  insecureOriginAsSecureArgs,
  resolveBrowserLaunchConfig,
  resolveSessionDevice,
  stagehandOptionsFor,
} from "../../../src/backends/shuru/guest/stagehand-launch.js";

/**
 * Every instance double supplies the counters because the seam's type requires
 * them: that requirement makes a Stagehand rename fail typecheck instead of
 * silently zeroing every usage record.
 */
function idleMetrics() {
  return {
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalReasoningTokens: 0,
    totalCachedInputTokens: 0,
    totalInferenceTimeMs: 0,
  };
}

describe("Chromium's certificate warning cannot be clicked through", () => {
  it("writesTheManagedPolicyThatMakesTheWarningFinal_andThrowsWhenItCannot", () => {
    const root = mkdtempSync(join(tmpdir(), "attest-chromium-policy-"));
    try {
      const dir = join(root, "policies", "managed");
      forbidCertificateOverride(dir);
      const files = readdirSync(dir);
      expect(files).toEqual(["attest-certificate-errors.json"]);
      const policy = z
        .strictObject({ SSLErrorOverrideAllowed: z.literal(false) })
        .parse(JSON.parse(readFileSync(join(dir, files[0] as string), "utf8")));
      expect(policy.SSLErrorOverrideAllowed).toBe(false);
      // A file where the directory should be makes the policy unwritable.
      const blocked = join(root, "blocked");
      writeFileSync(blocked, "");
      expect(() => forbidCertificateOverride(join(blocked, "managed"))).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Chromium launch args for a shuru guest", () => {
  it("alwaysCarriesTheGuestSurvivalArgs: no sandbox, and no /dev/shm dependence", () => {
    // --disable-dev-shm-usage is mandatory: shuru guests have no /dev/shm and
    // Chromium aborts without it.
    expect(chromiumLaunchArgs(undefined)).toEqual([
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
    ]);
  });

  it("neverRelaxesCertificateChecksOnAnyBranch", () => {
    // Chromium refusing the secret-carrying proxy's certificate is what keeps
    // pages off secret-bound hosts, so no argv the builder can produce may
    // carry a certificate flag.
    const wav = "/attest/fixtures/fake-mic.wav";
    for (const baseUrl of [undefined, "http://192.0.2.10:3000/", "https://app.example.test/"]) {
      for (const args of [chromiumLaunchArgs(baseUrl), chromiumLaunchArgs(baseUrl, wav)]) {
        expect(args.filter((a) => /certificate|spki/i.test(a))).toEqual([]);
      }
    }
  });

  it("carriesTheSecureContextPairOnlyForAPlainHttpAppOffLoopback", () => {
    const lan = "http://192.0.2.10:3000/";
    const args = chromiumLaunchArgs(lan);
    expect(args).toContain("--unsafely-treat-insecure-origin-as-secure=http://192.0.2.10:3000");
    expect(args).toContain("--user-data-dir=/tmp/attest-chromium-insecure-origin");
    expect(args).toEqual([...chromiumLaunchArgs(undefined), ...insecureOriginAsSecureArgs(lan)]);
    for (const url of [undefined, "https://192.0.2.10:3000/", "http://localhost:3000/"]) {
      const args = chromiumLaunchArgs(url);
      expect(args.some((a) => a.includes("insecure-origin"))).toBe(false);
      expect(args.some((a) => a.startsWith("--user-data-dir"))).toBe(false);
    }
  });

  it("neverEmitsTheProcessWideMixedContentOverrideForAnyApp", () => {
    // `--allow-running-insecure-content` is browser-wide: it would strip
    // mixed-content protection from every HTTPS page the session navigates to.
    for (const url of [
      undefined,
      "http://192.0.2.10:3000/",
      "http://sut.example.test:8080",
      "https://192.0.2.10:3000/",
      "http://localhost:3000/",
    ]) {
      expect(chromiumLaunchArgs(url)).not.toContain("--allow-running-insecure-content");
      expect(insecureOriginAsSecureArgs(url)).not.toContain("--allow-running-insecure-content");
    }
  });
});

/**
 * On an http:// origin off loopback Chromium exposes no `crypto.subtle` (nor
 * clipboard, service workers, camera). Two branches of the function emit
 * nothing, and the flag is silently ignored when its companion is missing.
 */
describe("a plain-HTTP app under test becomes a secure context", () => {
  const setFor = (origin: string) => [
    `--unsafely-treat-insecure-origin-as-secure=${origin}`,
    "--user-data-dir=/tmp/attest-chromium-insecure-origin",
  ];

  it("emitsTheExactOriginAndTheProfileDirChromiumRequiresBesideIt", () => {
    // The origin, not the URL: Chromium matches the allowlist on
    // scheme+host+port, and a port mismatch leaves the context insecure.
    expect(insecureOriginAsSecureArgs("http://192.0.2.10:3000/app/")).toEqual(
      setFor("http://192.0.2.10:3000"),
    );
    // A default port serializes without one — the form Chromium compares.
    expect(insecureOriginAsSecureArgs("http://192.0.2.10:80/")).toEqual(
      setFor("http://192.0.2.10"),
    );
    expect(insecureOriginAsSecureArgs("http://sut.example.test:8080")).toEqual(
      setFor("http://sut.example.test:8080"),
    );
  });

  it("leavesAnHttpsAppWithFullSecureContextSemantics", () => {
    expect(insecureOriginAsSecureArgs("https://192.0.2.10:3000/")).toEqual([]);
    expect(insecureOriginAsSecureArgs("https://app.example.test/")).toEqual([]);
  });

  it("skipsLoopbackWhichChromiumAlreadyTreatsAsSecure", () => {
    // The skipped set is Chromium's own trustworthy-loopback set: every
    // spelling below is a secure context without the flag.
    for (const url of [
      "http://localhost:3000/",
      "http://127.0.0.1:3000/",
      "http://[::1]:3000/",
      // All of 127/8, not just .0.0.1.
      "http://127.0.0.2:3000/",
      "http://127.255.255.254:3000/",
      // localhost's subdomains, and the root-label trailing dot WHATWG keeps on a name.
      "http://app.localhost:3000/",
      "http://localhost.:3000/",
    ]) {
      expect(insecureOriginAsSecureArgs(url), url).toEqual([]);
    }
    // An IP-literal check, not a prefix check: a name that merely starts with
    // "127." is an ordinary host.
    expect(insecureOriginAsSecureArgs("http://127.0.0.2.example.test:3000/")).toEqual(
      setFor("http://127.0.0.2.example.test:3000"),
    );
  });

  it("emitsNothingForAnAbsentOrMalformedBaseUrl: grammar is not the launcher's job", () => {
    expect(insecureOriginAsSecureArgs(undefined)).toEqual([]);
    expect(insecureOriginAsSecureArgs("")).toEqual([]);
    expect(insecureOriginAsSecureArgs("not a url at all")).toEqual([]);
    expect(insecureOriginAsSecureArgs("//192.0.2.10:3000")).toEqual([]);
  });
});

describe("IPv6 tentative-address detection (boot-race hardening)", () => {
  // /proc/net/if_inet6 line shape: addr ifindex prefixlen scope flags devname.
  const LOOPBACK = "00000000000000000000000000000001 01 80 10 80       lo";
  const SETTLED = "fe800000000000000216000000000002 02 40 20 80    eth0";

  it("flagsAnAddressStillInDuplicateAddressDetection", () => {
    // IFA_F_TENTATIVE is 0x40; 0xc0 = tentative + permanent-style flags.
    const tentative = "fe800000000000000216000000000001 02 40 20 c0    eth0";
    expect(hasTentativeIpv6Address(`${LOOPBACK}\n${tentative}\n`)).toBe(true);
    expect(hasTentativeIpv6Address(`${LOOPBACK}\n${SETTLED}\n`)).toBe(false);
  });

  it("treatsAnEmptyOrMalformedSnapshotAsSettled: nothing to wait for", () => {
    expect(hasTentativeIpv6Address("")).toBe(false);
    expect(hasTentativeIpv6Address("garbage line\n")).toBe(false);
  });
});

/**
 * Three branches degrade to the dry-run stub silently (ADR-002 amendment), so
 * each one is pinned as a choice.
 */
describe("the real-launch gate (ADR-002 amendment)", () => {
  const REAL = { browser: { mode: "real" } } as const;
  const SIMULATED = {} as const;
  const webManifestEntry = (config: ExecutorManifestEntry["config"]): ExecutorManifestEntry => ({
    id: "web",
    runtime: { module: "@sageox/attest", exportName: "createWebExecutor" },
    config,
    evidence: {},
  });
  const cliExecutor: ExecutorManifestEntry = {
    id: "cli",
    runtime: { module: "@sageox/attest", exportName: "createCliExecutor" },
    config: {},
    evidence: {},
  };

  it("resolvesNothingWhenTheDescriptorNeverAskedForABrowser", () => {
    const manifest = { executors: [webManifestEntry({ model: "anthropic/claude-x" })] };
    expect(resolveBrowserLaunchConfig(SIMULATED, manifest)).toBeUndefined();
  });

  it("resolvesNothingForASubprocessOnlyProject: no web executor, no launch", () => {
    expect(resolveBrowserLaunchConfig(REAL, { executors: [cliExecutor] })).toBeUndefined();
  });

  it("launchesARenderOnlyBrowserWithNoWebExecutorAndNothingThatOpensANetworkChannel", () => {
    const RENDER = { browser: { mode: "render" }, baseUrl: "http://192.0.2.10:3000/" } as const;
    expect(resolveBrowserLaunchConfig(RENDER, { executors: [cliExecutor] })).toEqual({
      headless: true,
      renderOnly: true,
    });
    // A web executor's model and the app's address are web-only: a render-only
    // browser takes neither, so it calls no model and marks no origin secure.
    expect(
      resolveBrowserLaunchConfig(RENDER, {
        executors: [webManifestEntry({ model: "anthropic/claude-x" })],
      }),
    ).toEqual({ headless: true, renderOnly: true });
  });

  it("resolvesAModelFreeLaunchWhenTheWebExecutorOmitsModel", () => {
    expect(resolveBrowserLaunchConfig(REAL, { executors: [webManifestEntry({})] })).toEqual({
      headless: true,
    });
  });

  it("degradesToTheStubWhenTheWebExecutorDeclaresAnInvalidModelValue", () => {
    // The degrade is deliberate: a daemon that boots beats one that dies mid-VM.
    // The hello reports what launched, and the host refuses a real-mode session
    // whose hello carries no real browser.
    expect(
      resolveBrowserLaunchConfig(REAL, { executors: [webManifestEntry({ model: "" })] }),
    ).toBeUndefined();
    expect(
      resolveBrowserLaunchConfig(REAL, { executors: [webManifestEntry({ model: 42 })] }),
    ).toBeUndefined();
  });

  it("resolvesAHeadlessLaunchByDefault", () => {
    expect(
      resolveBrowserLaunchConfig(REAL, {
        executors: [webManifestEntry({ model: "anthropic/claude-x" })],
      }),
    ).toEqual({ model: "anthropic/claude-x", headless: true });
  });

  it("carriesTheSessionsBaseUrlSoTheArgvIsBuiltFromTheRealOrigin", () => {
    const manifest = { executors: [webManifestEntry({ model: "anthropic/claude-x" })] };
    expect(
      resolveBrowserLaunchConfig({ ...REAL, baseUrl: "http://192.0.2.10:3000/" }, manifest),
    ).toEqual({ model: "anthropic/claude-x", headless: true, baseUrl: "http://192.0.2.10:3000/" });
    expect(resolveBrowserLaunchConfig(REAL, manifest)).not.toHaveProperty("baseUrl");
  });

  it("honoursAnExplicitHeadedOverrideAndNothingLess", () => {
    const config = (browser: unknown) =>
      resolveBrowserLaunchConfig(REAL, {
        executors: [webManifestEntry({ model: "anthropic/claude-x", browser: browser as never })],
      });
    expect(config({ headless: false })).toEqual({ model: "anthropic/claude-x", headless: false });
    expect(config({ headless: true })?.headless).toBe(true);
    expect(config(null)?.headless).toBe(true);
    expect(config([])?.headless).toBe(true);
    expect(config("headed")?.headless).toBe(true);
    expect(config({ headless: "false" })?.headless).toBe(true);
  });
});

describe("device profiles in the guest launch", () => {
  const manifest = (browser: unknown) => ({
    executors: [
      {
        id: "web",
        runtime: { module: "@sageox/attest", exportName: "createWebExecutor" },
        config: { model: "anthropic/claude-x", browser: browser as never },
        evidence: {},
      } satisfies ExecutorManifestEntry,
    ],
  });
  const REAL_AS = (persona: string | undefined) => ({
    browser: { mode: "real" as const },
    ...(persona !== undefined ? { persona } : {}),
  });

  it("resolvesTheProfileForTheSessionsPersona", () => {
    const browser = { device: "desktop", devices: { riley: "phone" } };
    expect(resolveBrowserLaunchConfig(REAL_AS("riley"), manifest(browser))?.device).toBe("phone");
    expect(resolveBrowserLaunchConfig(REAL_AS("sam"), manifest(browser))?.device).toBe("desktop");
    expect(resolveBrowserLaunchConfig(REAL_AS(undefined), manifest(browser))?.device).toBe(
      "desktop",
    );
  });

  it("launchesExactlyTheDeviceTheHostSentEvenForAPersonaPinnedElsewhere", () => {
    const browser = { runOn: ["desktop", "phone"], devices: { riley: "desktop" } };
    const sent = (persona: string, device: "desktop" | "phone") => ({
      ...REAL_AS(persona),
      device,
    });
    expect(resolveBrowserLaunchConfig(sent("riley", "phone"), manifest(browser))?.device).toBe(
      "phone",
    );
    expect(resolveSessionDevice(sent("riley", "phone"), manifest(browser))).toBe("phone");
    expect(resolveSessionDevice(sent("sam", "desktop"), manifest(browser))).toBe("desktop");
  });

  it("looksUpThePinOnlyWhenTheHostSentNoDevice", () => {
    const browser = { devices: { riley: "phone" }, device: "desktop" };
    expect(resolveBrowserLaunchConfig(REAL_AS("riley"), manifest(browser))?.device).toBe("phone");
    expect(resolveSessionDevice({ persona: "sam" }, manifest(browser))).toBe("desktop");
  });

  it("resolvesTheSessionDeviceWithNoBrowserSoACtxDeviceExistsInDryRuns", () => {
    // no web executor at all, and no browser requested: the instance's device stands
    expect(resolveSessionDevice({ device: "phone" }, { executors: [] })).toBe("phone");
    expect(resolveSessionDevice({}, { executors: [] })).toBeUndefined();
    expect(resolveSessionDevice({ persona: "sam" }, manifest({ device: "desktop" }))).toBe(
      "desktop",
    );
  });

  it("ignoresAnInstanceDeviceThatIsNotABuiltInProfile", () => {
    expect(resolveSessionDevice({ device: "tablet" as never }, { executors: [] })).toBeUndefined();
  });

  it("addsNoDeviceKeyWithoutAProfile_soTodaysConfigIsByteIdentical", () => {
    expect(resolveBrowserLaunchConfig(REAL_AS("sam"), manifest({ headless: true }))).toEqual({
      model: "anthropic/claude-x",
      headless: true,
    });
    expect(resolveBrowserLaunchConfig(REAL_AS("sam"), manifest(undefined))).not.toHaveProperty(
      "device",
    );
  });

  it("ignoresAnUnknownNameInAManifestTheHostNeverValidated", () => {
    const browser = { device: "tablet", devices: { sam: "Phone", riley: "phone" } };
    expect(resolveBrowserLaunchConfig(REAL_AS("sam"), manifest(browser))).not.toHaveProperty(
      "device",
    );
    expect(resolveBrowserLaunchConfig(REAL_AS("riley"), manifest(browser))?.device).toBe("phone");
  });

  it("keepsAPersonaNamedProtoAsAnOrdinaryKey", () => {
    const browser = JSON.parse('{"devices":{"__proto__":"phone"}}');
    expect(resolveBrowserLaunchConfig(REAL_AS("__proto__"), manifest(browser))?.device).toBe(
      "phone",
    );
    expect(resolveBrowserLaunchConfig(REAL_AS("sam"), manifest(browser))).not.toHaveProperty(
      "device",
    );
  });

  it("appendsTheProfileFlagsToTheLaunchArgsAndNothingWithoutOne", () => {
    expect(chromiumLaunchArgs(undefined, undefined, "phone")).toEqual([
      ...chromiumLaunchArgs(undefined),
      ...deviceProfileArgs("phone"),
    ]);
    expect(deviceProfileArgs("desktop")).toEqual([
      expect.stringMatching(/^--user-agent=.*Windows/),
      "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
    ]);
    expect(deviceProfileArgs("phone")).toEqual([
      expect.stringMatching(/^--user-agent=.*iPhone/),
      "--blink-settings=primaryHoverType=1,availableHoverTypes=1,primaryPointerType=2,availablePointerTypes=2",
      "--touch-events=enabled",
    ]);
  });

  it("sizesStagehandsPagesFromTheProfileAndFromDesktopWhenNoneIsChosen", () => {
    const base = { model: "anthropic/claude-x", headless: true };
    const unpinned = stagehandOptionsFor(base).localBrowserLaunchOptions;
    expect(unpinned).toMatchObject({
      viewport: { width: 1920, height: 960 },
      deviceScaleFactor: 1,
      hasTouch: false,
    });
    expect(unpinned.args).toEqual(chromiumLaunchArgs(undefined, undefined, "desktop"));
    const phone = stagehandOptionsFor({ ...base, device: "phone" }).localBrowserLaunchOptions;
    expect(phone).toMatchObject({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 1,
      hasTouch: true,
    });
    const desktop = stagehandOptionsFor({ ...base, device: "desktop" }).localBrowserLaunchOptions;
    expect(desktop).toEqual(unpinned);
  });

  it("emulatesMobileAndTouchOnAPhoneAndSendsNothingForDesktop", async () => {
    const sent: { method: string; params?: object }[] = [];
    const page = {
      sendCDP: async (method: string, params?: object) => {
        sent.push({ method, ...(params !== undefined ? { params } : {}) });
        return undefined as never;
      },
    };
    await applyDeviceEmulation(page, "desktop");
    expect(sent).toEqual([]);
    await applyDeviceEmulation(page, "phone");
    expect(sent).toEqual([
      {
        method: "Emulation.setDeviceMetricsOverride",
        params: { width: 390, height: 844, deviceScaleFactor: 1, mobile: true },
      },
      {
        method: "Emulation.setTouchEmulationEnabled",
        params: { enabled: true, maxTouchPoints: 5 },
      },
    ]);
  });
});

describe("webConfig.model reaches the launch gate through the bundle manifest", () => {
  function baseConfig(): Record<string, unknown> {
    return {
      project: {
        name: "launch-chain",
        acceptanceRoot: new URL("file:///tmp/acceptance/"),
        features: "f/**/*.feature",
        businessActions: "b/*.md",
        verifications: "v/*.md",
        compiledRoot: "compiled",
      },
      compiler: {
        excludedTags: [],
        phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
        ambiguity: "fail",
        requireFreshBeforeExpand: true,
        runSpecVersion: 2,
      },
      personas: "personas.md",
      evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
    };
  }

  it("resolvesTheDeclaredModelAndHeadedOverrideFromARealFinalizedRegistry", async () => {
    const app = createAttestApp(baseConfig());
    app.registerExecutor(webExecutor, {
      model: "anthropic/claude-sonnet-5",
      browser: { headless: false },
    });
    const registry = await app.finalize();
    const entry = registry.executors.find((e) => e.id === "web")?.manifestEntry;
    expect(entry?.config.model).toBe("anthropic/claude-sonnet-5");

    expect(
      resolveBrowserLaunchConfig({ browser: { mode: "real" } }, { executors: [entry as never] }),
    ).toEqual({ model: "anthropic/claude-sonnet-5", headless: false });
  });
});

describe("Stagehand constructor options", () => {
  it("pinsTheGuestConstantsAndNeverCarriesAKey", () => {
    const opts = stagehandOptionsFor({ model: "anthropic/claude-test", headless: true });
    expect(opts.env).toBe("LOCAL");
    // Inference must never route through Stagehand's hosted API: the key only
    // travels the shuru proxy path the user's allowlist declared.
    expect(opts.disableAPI).toBe(true);
    expect(opts.disablePino).toBe(true);
    expect("model" in opts ? opts.model : undefined).toBe("anthropic/claude-test");
    expect(opts.localBrowserLaunchOptions.executablePath).toBe("/usr/bin/chromium");
    expect(opts.localBrowserLaunchOptions.headless).toBe(true);
    expect(opts.localBrowserLaunchOptions.args).toEqual(
      chromiumLaunchArgs(undefined, undefined, "desktop"),
    );
    // No apiKey, no modelClientOptions, no llmClient override when a model is declared.
    expect("apiKey" in opts).toBe(false);
    expect("modelClientOptions" in opts).toBe(false);
    expect("llmClient" in opts).toBe(false);
  });

  it("passesARefusingLlmClientAndNoDefaultModelWhenModelIsOmitted", () => {
    const opts = stagehandOptionsFor({ headless: true });
    expect(opts.env).toBe("LOCAL");
    expect(opts.disableAPI).toBe(true);
    expect(opts.disablePino).toBe(true);
    expect("model" in opts).toBe(false);
    expect("llmClient" in opts).toBe(true);
    const client = "llmClient" in opts ? opts.llmClient : undefined;
    expect(() => client?.createChatCompletion({} as never)).toThrow(
      /requires a configured `model`/,
    );
  });

  it("dropsStagehandsAnyOriginDebuggerFlag", () => {
    // Stagehand launches Chromium with --remote-allow-origins=*, which lets a
    // web page open the browser's DevTools socket. Stagehand's own Node client
    // sends no Origin, so the flag protects nothing Attest needs.
    const opts = stagehandOptionsFor({ model: "anthropic/claude-test", headless: true });
    expect(opts.localBrowserLaunchOptions.ignoreDefaultArgs).toEqual(["--remote-allow-origins=*"]);
    expect(opts.localBrowserLaunchOptions.args).not.toContain("--remote-allow-origins=*");
  });

  it("forwardsHeadedModeAndTheUninterceptedArgSet", () => {
    const opts = stagehandOptionsFor({ model: "anthropic/claude-test", headless: false });
    expect(opts.localBrowserLaunchOptions.headless).toBe(false);
    expect(opts.localBrowserLaunchOptions.args).toEqual(
      chromiumLaunchArgs(undefined, undefined, "desktop"),
    );
  });

  it("threadsTheSessionsBaseUrlIntoTheArgvSoAPlainHttpAppIsASecureContext", () => {
    const optionsFor = (baseUrl: string) =>
      stagehandOptionsFor({ model: "anthropic/claude-test", headless: true, baseUrl })
        .localBrowserLaunchOptions.args;
    const http = optionsFor("http://192.0.2.10:3000/");
    expect(http).toEqual(chromiumLaunchArgs("http://192.0.2.10:3000/", undefined, "desktop"));
    expect(http).toContain("--unsafely-treat-insecure-origin-as-secure=http://192.0.2.10:3000");
    expect(optionsFor("https://app.example.test/").some((a) => a.includes("insecure-origin"))).toBe(
      false,
    );
  });
});

describe("the driver handle handed across the launch seam", () => {
  // Stagehand v3 splits the surface the executor drives: act/extract live on
  // the instance, navigation on the understudy page.
  function recordingHalves(options?: { modelConfigured?: boolean }) {
    const calls: unknown[][] = [];
    const stagehand = {
      act: async (...args: unknown[]) => {
        calls.push(["act", ...args]);
        return { success: true };
      },
      extract: async (...args: unknown[]) => {
        calls.push(["extract", ...args]);
        return { extraction: "x" };
      },
      stagehandMetrics: idleMetrics(),
    };
    const page = {
      goto: async (...args: unknown[]) => {
        calls.push(["goto", ...args]);
        return null;
      },
      url: () => "https://app.example/landed",
      screenshot: async (...args: unknown[]) => {
        calls.push(["screenshot", ...args]);
        return Buffer.from("");
      },
      evaluate: async <R>(expression: string): Promise<R> => {
        calls.push(["evaluate", expression]);
        return "<html></html>" as R;
      },
    };
    return { calls, page, driver: driverHandleFor(stagehand, page, options) };
  }

  it("refusesActAndExtractWhenNoModelWasConfiguredWhileKeepingDeterministicPageOps", async () => {
    const { calls, driver } = recordingHalves({ modelConfigured: false });
    await driver.page.goto("file:///fixtures/index.html");
    await expect(driver.act("click Save")).rejects.toThrow(
      /web\.act requires a configured `model`.*app\.registerExecutor\(webExecutor/,
    );
    await expect(driver.extract("the heading")).rejects.toThrow(
      /web\.extract requires a configured `model`.*app\.registerExecutor\(webExecutor/,
    );
    expect(calls).toEqual([["goto", "file:///fixtures/index.html", undefined]]);
  });

  it("pinsActAndExtractToTheScenarioPageNotWhicheverTabOpenedLast", async () => {
    // Stagehand resolves an act/extract without a `page` to the most recently
    // activated tab, and a popup becomes active when it attaches. Unpinned, the
    // next act would type the scenario's credential variables into that popup.
    const { calls, page, driver } = recordingHalves();
    await driver.act("fill the password with %pw%", { variables: { pw: "placeholder" } });
    await driver.extract("the heading");
    await driver.extract("the heading", { timeout: 7_000, schema: z.object({ h: z.string() }) });
    const targets = calls
      .filter(([kind]) => kind === "act" || kind === "extract")
      .map((call) => (call.at(-1) as { page?: unknown } | undefined)?.page);
    // Identity, not structure: a copy of the page would be a different tab.
    expect(targets).toHaveLength(3);
    for (const target of targets) expect(target).toBe(page);
  });

  it("routesActAndExtractToTheStagehandInstanceNotThePage", async () => {
    const { calls, driver } = recordingHalves();
    await driver.act("click Save", { variables: { user: "Person A" }, timeout: 5_000 });
    await driver.extract("the heading", { timeout: 7_000 });
    expect(calls).toEqual([
      [
        "act",
        "click Save",
        { variables: { user: "Person A" }, timeout: 5_000, page: expect.anything() },
      ],
      ["extract", "the heading", { timeout: 7_000, page: expect.anything() }],
    ]);
  });

  it("forwardsEvaluateBoundToTheUnderstudyPage: the hydrated/gone waits' poll seam", async () => {
    const { calls, driver } = recordingHalves();
    const value = await driver.page.evaluate("document.title");
    expect(value).toBe("<html></html>");
    expect(calls).toEqual([["evaluate", "document.title"]]);
  });

  it("neverForwardsUnknownOptionKeysToStagehand: only declared options cross the seam", async () => {
    // The handle forwards only the keys Stagehand declares, so an executor
    // option such as `signal` never leaks into the library.
    const { calls, driver } = recordingHalves();
    const signal = new AbortController().signal;
    await driver.act("click", { timeout: 1_000, ...({ signal } as object) });
    expect(calls).toEqual([["act", "click", { timeout: 1_000, page: expect.anything() }]]);
  });

  it("mapsTheExecutorTimeoutOntoTheUnderstudyGotoTimeoutMs", async () => {
    // The executor speaks `timeout`; the understudy page takes `timeoutMs` —
    // passing the former through unmapped silently loses the navigation cap.
    const { calls, driver } = recordingHalves();
    await driver.page.goto("https://example.com/", { timeout: 9_000 });
    await driver.page.goto("https://example.com/");
    expect(calls).toEqual([
      ["goto", "https://example.com/", { timeoutMs: 9_000 }],
      ["goto", "https://example.com/", undefined],
    ]);
  });

  it("derivesContentViaMainFrameEvaluate: the understudy page has no content()", async () => {
    const { calls, driver } = recordingHalves();
    await expect(driver.page.content()).resolves.toBe("<html></html>");
    expect(calls).toEqual([["evaluate", "document.documentElement.outerHTML"]]);
  });

  it("capturesWithoutStagehandsPerFrameCaretHiding: one frame without a main world cost 2 s per action", async () => {
    const { calls, driver } = recordingHalves();
    await driver.page.screenshot({ type: "png" });
    expect(calls).toEqual([["screenshot", { type: "png", caret: "initial" }]]);
  });

  function activationPage(activate: () => Promise<unknown>) {
    const order: string[] = [];
    const commands: unknown[] = [];
    const page = {
      goto: async () => null,
      url: () => "https://app.example/",
      screenshot: async () => {
        throw new Error("a page with a CDP session captures through it");
      },
      evaluate: async <R>(_expr: string): Promise<R> => "<html></html>" as R,
      mainFrameId: () => "frame-1",
      getSessionForFrame: (_frameId: string) => ({
        on: () => undefined,
        // Not async: a throw from `activate` stays synchronous, as a detached
        // session's send can be.
        send: <R>(method: string, params?: object): Promise<R> => {
          if (method === "Page.captureScreenshot") {
            order.push("screenshot");
            commands.push(params);
            return Promise.resolve({ data: Buffer.from("png").toString("base64") } as R);
          }
          if (method !== "Page.bringToFront") return Promise.resolve(undefined as R);
          order.push("activate");
          return activate() as Promise<R>;
        },
      }),
    };
    const driver = driverHandleFor(
      {
        act: async () => ({ success: true }),
        extract: async () => ({}),
        stagehandMetrics: idleMetrics(),
      },
      page,
    );
    return { driver, order, commands };
  }

  it("bringsTheScenarioPageToTheFrontBeforeEachCapture: a background tab never renders on Linux", async () => {
    let finish = () => {};
    const { driver, order } = activationPage(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const shot = driver.page.screenshot({ type: "png" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toEqual(["activate"]);
    finish();
    await expect(shot).resolves.toEqual(Buffer.from("png"));
    expect(order).toEqual(["activate", "screenshot"]);
  });

  it("capturesInChromiumsFastMode: the step waits for the capture, the runner recompresses later", async () => {
    const { driver, commands } = activationPage(async () => undefined);
    await driver.page.screenshot({ type: "png" });
    expect(commands).toEqual([{ format: "png", fromSurface: true, optimizeForSpeed: true }]);
  });

  it("stillCapturesWhenTheActivationFails: the screenshot is the evidence, activation only helps it", async () => {
    const { driver, order } = activationPage(async () => {
      throw new Error("-32000 Not attached to an active page");
    });
    await expect(driver.page.screenshot({ type: "png" })).resolves.toEqual(Buffer.from("png"));
    expect(order).toEqual(["activate", "screenshot"]);
  });

  it("stillCapturesWhenTheActivationThrowsSynchronously: a detached session throws before it sends", async () => {
    const { driver, order } = activationPage(() => {
      throw new Error("detached");
    });
    await expect(driver.page.screenshot({ type: "png" })).resolves.toEqual(Buffer.from("png"));
    expect(order).toEqual(["activate", "screenshot"]);
  });

  it("handsOutACopyOfTheSessionCounters: the executor's before/after reads must not alias", () => {
    // Stagehand mutates one metrics record in place. Handing out the live
    // reference would make the executor's before and after reads the same
    // object, so every delta would be zero.
    const live = {
      totalPromptTokens: 100,
      totalCompletionTokens: 10,
      totalReasoningTokens: 0,
      totalCachedInputTokens: 0,
      totalInferenceTimeMs: 50,
    };
    const driver = driverHandleFor(
      {
        act: async () => ({ success: true }),
        extract: async () => ({ extraction: "x" }),
        stagehandMetrics: live,
      },
      {
        goto: async () => null,
        url: () => "https://app.example/",
        screenshot: async () => Buffer.from(""),
        evaluate: async <R>(): Promise<R> => "" as R,
      },
    );
    const before = driver.metrics();
    live.totalPromptTokens += 250;
    const after = driver.metrics();
    expect(before?.totalPromptTokens).toBe(100);
    expect(after?.totalPromptTokens).toBe(350);
  });

  it("reportsNoCountersWhenTheInstanceCarriesNone: unmeasured, never invented", () => {
    // The seam's type requires `stagehandMetrics`, so the absence is built
    // through a cast. The handle must then report nothing measured, not an
    // all-zero snapshot, which downstream reads as a cache hit.
    const counterless = {
      act: async () => ({ success: true }),
      extract: async () => ({ extraction: "x" }),
    } as unknown as Parameters<typeof driverHandleFor>[0];
    const driver = driverHandleFor(counterless, {
      goto: async () => null,
      url: () => "https://app.example/",
      screenshot: async () => Buffer.from(""),
      evaluate: async <R>(): Promise<R> => "" as R,
    });
    expect(driver.metrics()).toBeUndefined();
  });
});

/** An understudy ConsoleMessage double (every accessor is a METHOD). */
function consoleMessage(overrides: {
  type?: string;
  text?: string;
  timestamp?: number | undefined;
  location?: { url?: string; lineNumber?: number };
}): StagehandConsoleMessage {
  return {
    type: () => overrides.type ?? "log",
    text: () => overrides.text ?? "hello",
    timestamp: () => overrides.timestamp,
    location: () => overrides.location ?? {},
  };
}

describe("console line formatting", () => {
  it("boundsConsoleAndExceptionTextIncludingLocations", () => {
    const huge = "界".repeat(MAX_CONSOLE_LINE_CHARS * 2);
    for (const line of [
      formatConsoleLine(consoleMessage({ text: huge })),
      formatConsoleLine(consoleMessage({ text: huge, type: huge, location: { url: huge } })),
      formatExceptionLine({ exceptionDetails: { exception: { description: huge } } }),
      formatExceptionLine({ exceptionDetails: { url: huge, text: huge } }),
    ]) {
      expect(line.length).toBeLessThanOrEqual(MAX_CONSOLE_LINE_CHARS);
      expect(line).toContain("[truncated]");
    }
    const ring = createConsoleRing(2);
    ring.push(huge);
    ring.pushException(huge);
    expect(ring.lines().map((line) => line.length)).toEqual([
      MAX_CONSOLE_LINE_CHARS,
      MAX_CONSOLE_LINE_CHARS,
    ]);
    expect(ring.exceptions()).toBe(1);
  });

  it("formatsTypeLocationAndTextWithAnIsoTimestamp", () => {
    const line = formatConsoleLine(
      consoleMessage({
        type: "error",
        text: "boom",
        timestamp: Date.UTC(2026, 0, 2, 3, 4, 5, 6),
        location: { url: "https://app.example/app.js", lineNumber: 42 },
      }),
    );
    expect(line).toBe("[2026-01-02T03:04:05.006Z] error https://app.example/app.js:42: boom");
  });

  it("degradesGracefullyWithoutTimestampOrLocation", () => {
    expect(formatConsoleLine(consoleMessage({ type: "log", text: "plain" }))).toBe(
      "[unknown-time] log: plain",
    );
  });

  it("formatsAnUncaughtExceptionInTheSameLineShape", () => {
    const event: RuntimeExceptionThrownEvent = {
      timestamp: Date.UTC(2026, 0, 2, 3, 4, 5, 6),
      exceptionDetails: {
        text: "Uncaught",
        url: "https://app.example/app.js",
        lineNumber: 7,
        exception: { description: "TypeError: x is not a function" },
      },
    };
    expect(formatExceptionLine(event)).toBe(
      "[2026-01-02T03:04:05.006Z] error https://app.example/app.js:7: TypeError: x is not a function",
    );
    expect(formatExceptionLine({ exceptionDetails: { text: "Uncaught" } })).toBe(
      "[unknown-time] error: Uncaught",
    );
    expect(formatExceptionLine({})).toBe("[unknown-time] error: uncaught exception");
  });
});

/** Let a `.catch` attached to an already-rejected `send()` run. */
function settleMicrotasks(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe("the console ring buffer", () => {
  it("dropsTheOldestLinesAtCapacityAndAnnouncesTheDrop", () => {
    const ring = createConsoleRing(3);
    for (const n of [1, 2, 3, 4, 5]) ring.push(`line ${n}`);
    expect(ring.lines()).toEqual([
      "[attest: 2 earlier console line(s) dropped by the ring buffer]",
      "line 3",
      "line 4",
      "line 5",
    ]);
  });

  it("snapshotsWithoutDrainingSoEveryFailingVerbSeesTheSessionTail", () => {
    const ring = createConsoleRing();
    ring.push("only line");
    expect(ring.lines()).toEqual(["only line"]);
    expect(ring.lines()).toEqual(["only line"]);
    expect(CONSOLE_RING_CAPACITY).toBeGreaterThan(0);
  });

  it("countsExceptionLinesApartFromConsoleLinesTheyAreIndistinguishableFrom", () => {
    const ring = createConsoleRing();
    ring.push("[t0] error: a page that merely logged an error");
    expect(ring.exceptions()).toBe(0);
    ring.pushException("[t1] error: Error: kaboom");
    expect(ring.exceptions()).toBe(1);
    expect(ring.lines()).toEqual([
      "[t0] error: a page that merely logged an error",
      "[t1] error: Error: kaboom",
    ]);
  });

  it("stopsCountingAnExceptionTheRingHasAlreadyEvicted", () => {
    // The count is the exceptions the ring still holds, not the exceptions the
    // session ever saw: a sticky flag would keep writing console artifacts that
    // no longer contain the exception.
    const ring = createConsoleRing(2);
    ring.pushException("[t0] error: Error: kaboom");
    expect(ring.exceptions()).toBe(1);
    ring.push("later 1");
    ring.push("later 2");
    expect(ring.exceptions()).toBe(0);
    expect(ring.lines()).toEqual([
      "[attest: 1 earlier console line(s) dropped by the ring buffer]",
      "later 1",
      "later 2",
    ]);
  });
});

describe("the handle's console capture attachment", () => {
  function consolePage() {
    const consoleListeners: ((message: StagehandConsoleMessage) => void)[] = [];
    const cdpHandlers = new Map<string, (params: unknown) => void>();
    const sent: string[] = [];
    const page = {
      goto: async () => null,
      url: () => "https://app.example/",
      screenshot: async () => Buffer.from(""),
      evaluate: async <R>(_expr: string): Promise<R> => "<html></html>" as R,
      on: (_event: "console", listener: (message: StagehandConsoleMessage) => void) => {
        consoleListeners.push(listener);
        return page;
      },
      mainFrameId: () => "frame-1",
      getSessionForFrame: (_frameId: string) => ({
        on: <P>(event: string, handler: (params: P) => void) => {
          cdpHandlers.set(event, handler as (params: unknown) => void);
        },
        send: async <R>(method: string): Promise<R> => {
          sent.push(method);
          return undefined as R;
        },
      }),
    };
    return { page, consoleListeners, cdpHandlers, sent };
  }

  const stagehandHalf = {
    act: async () => ({ success: true }),
    extract: async () => ({}),
    stagehandMetrics: idleMetrics(),
  };

  it("attachesOnceAtComposeTimeAndSnapshotsThroughConsoleLines", () => {
    const { page, consoleListeners, cdpHandlers } = consolePage();
    const driver = driverHandleFor(stagehandHalf, page);
    expect(consoleListeners).toHaveLength(1);
    expect([...cdpHandlers.keys()]).toEqual([
      "Runtime.exceptionThrown",
      "Network.requestWillBeSent",
      "Network.responseReceived",
      "Network.loadingFailed",
      "Network.loadingFinished",
      "Network.dataReceived",
      "Page.frameNavigated",
      "Target.attachedToTarget",
      "Inspector.targetCrashed",
    ]);
    expect(driver.consoleLines()).toEqual([]);
    consoleListeners[0]?.(
      consoleMessage({ type: "log", text: "booted", timestamp: 0, location: {} }),
    );
    expect(driver.consoleLines()).toEqual(["[1970-01-01T00:00:00.000Z] log: booted"]);
  });

  it("foldsUncaughtExceptionsIntoTheSameBufferInArrivalOrder", () => {
    const { page, consoleListeners, cdpHandlers } = consolePage();
    const driver = driverHandleFor(stagehandHalf, page);
    consoleListeners[0]?.(consoleMessage({ type: "log", text: "before", timestamp: 0 }));
    cdpHandlers.get("Runtime.exceptionThrown")?.({
      timestamp: 1,
      exceptionDetails: { exception: { description: "Error: kaboom" } },
    } satisfies RuntimeExceptionThrownEvent);
    expect(driver.consoleLines()).toEqual([
      "[1970-01-01T00:00:00.000Z] log: before",
      "[1970-01-01T00:00:00.001Z] error: Error: kaboom",
    ]);
    expect(driver.pageExceptionCount()).toBe(1);
  });

  it("aMalformedMessageNeverKillsTheListenerForLaterOnes", () => {
    const { page, consoleListeners } = consolePage();
    const driver = driverHandleFor(stagehandHalf, page);
    const broken = {
      type: () => {
        throw new Error("detached message");
      },
      text: () => "",
      timestamp: () => undefined,
      location: () => ({}),
    } as StagehandConsoleMessage;
    consoleListeners[0]?.(broken);
    consoleListeners[0]?.(consoleMessage({ type: "log", text: "still alive", timestamp: 0 }));
    expect(driver.consoleLines()).toEqual(["[1970-01-01T00:00:00.000Z] log: still alive"]);
  });

  it("stillCapturesUncaughtExceptionsWhenThePageHasNoConsoleSurfaceAtAll", () => {
    // `Runtime.exceptionThrown` must not depend on `page.on("console")` having
    // enabled the Runtime domain: a page with no working console surface is
    // where an uncaught exception is the last diagnostic left.
    const cdpHandlers = new Map<string, (params: unknown) => void>();
    const sent: string[] = [];
    const noConsole = {
      goto: async () => null,
      url: () => "https://app.example/",
      screenshot: async () => Buffer.from(""),
      evaluate: async <R>(_expr: string): Promise<R> => "" as R,
      // The console hook throws rather than being merely absent.
      on: () => {
        throw new Error("console surface unavailable");
      },
      mainFrameId: () => "frame-1",
      getSessionForFrame: (_frameId: string) => ({
        on: <P>(event: string, handler: (params: P) => void) => {
          cdpHandlers.set(event, handler as (params: unknown) => void);
        },
        send: async <R>(method: string): Promise<R> => {
          sent.push(method);
          return undefined as R;
        },
      }),
    };
    const driver = driverHandleFor(stagehandHalf, noConsole);
    expect(sent).toContain("Runtime.enable");
    cdpHandlers.get("Runtime.exceptionThrown")?.({
      timestamp: 1,
      exceptionDetails: { exception: { description: "Error: kaboom" } },
    } satisfies RuntimeExceptionThrownEvent);
    expect(driver.consoleLines()).toEqual(["[1970-01-01T00:00:00.001Z] error: Error: kaboom"]);
  });

  it("saysSoInTheConsoleLogWhenTheRuntimeDomainCouldNotBeEnabled", async () => {
    const hostile = {
      goto: async () => null,
      url: () => "https://app.example/",
      screenshot: async () => Buffer.from(""),
      evaluate: async <R>(_expr: string): Promise<R> => "" as R,
      mainFrameId: () => "frame-1",
      getSessionForFrame: (_frameId: string) => ({
        on: () => undefined,
        send: async <R>(method: string): Promise<R> => {
          if (method === "Runtime.enable") throw new Error("session detached");
          return undefined as R;
        },
      }),
    };
    const driver = driverHandleFor(stagehandHalf, hostile);
    await settleMicrotasks();
    expect(driver.consoleLines()).toEqual([
      "[attest: the CDP Runtime domain could not be enabled (session detached); uncaught page exceptions may be missing from this log]",
    ]);
  });

  it("degradesToAnEmptyBufferAgainstAPageWithoutTheConsoleSurface", () => {
    const bare = {
      goto: async () => null,
      url: () => "https://app.example/",
      screenshot: async () => Buffer.from(""),
      evaluate: async <R>(_expr: string): Promise<R> => "" as R,
    };
    const driver = driverHandleFor(stagehandHalf, bare);
    expect(driver.consoleLines()).toEqual([]);
  });
});

describe("the handle's ambient network capture", () => {
  /**
   * Duplicated from the console suite rather than hoisted: the two suites
   * assert different halves of the double.
   */
  function capturePage(reply?: (method: string) => Promise<unknown>) {
    const consoleListeners: ((message: StagehandConsoleMessage) => void)[] = [];
    const cdpHandlers = new Map<string, (params: unknown) => void>();
    const sent: string[] = [];
    const sessionsHandedOut: unknown[] = [];
    const session = {
      on: <P>(event: string, handler: (params: P) => void) => {
        cdpHandlers.set(event, handler as (params: unknown) => void);
      },
      off: <P>(event: string, handler: (params: P) => void) => {
        if (cdpHandlers.get(event) === handler) cdpHandlers.delete(event);
      },
      send: async <R>(method: string): Promise<R> => {
        sent.push(method);
        return (await reply?.(method)) as R;
      },
    };
    const page = {
      goto: async () => null,
      url: () => "https://app.example/",
      screenshot: async () => Buffer.from(""),
      evaluate: async <R>(_expr: string): Promise<R> => "<html></html>" as R,
      on: (_event: "console", listener: (message: StagehandConsoleMessage) => void) => {
        consoleListeners.push(listener);
        return page;
      },
      mainFrameId: () => "frame-1",
      getSessionForFrame: (_frameId: string) => {
        sessionsHandedOut.push(session);
        return session;
      },
    };
    return { page, cdpHandlers, sent, sessionsHandedOut };
  }

  const stagehandHalf = {
    act: async () => ({ success: true }),
    extract: async () => ({}),
    stagehandMetrics: idleMetrics(),
  };

  it("cancellation during input lookup never performs late file selection", async () => {
    const controller = new AbortController();
    const { page, sent } = capturePage(async (method) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelectorAll") {
        controller.abort();
        return { nodeIds: [2] };
      }
      if (method === "DOM.describeNode")
        return { node: { nodeName: "INPUT", attributes: ["type", "file"] } };
      return {};
    });
    const driver = driverHandleFor(stagehandHalf, page);
    await expect(
      driver.page.setInputFiles?.("#file", "/fixtures/input.bin", controller.signal),
    ).rejects.toThrow();
    expect(sent).toContain("DOM.querySelectorAll");
    expect(sent).not.toContain("DOM.setFileInputFiles");
  });

  it("reachesChromiumThroughTheOneStagehandSessionNeverASecondConnection", () => {
    const { page, sessionsHandedOut, sent } = capturePage();
    driverHandleFor(stagehandHalf, page);
    expect(sessionsHandedOut).toHaveLength(1);
    expect(sent).toEqual(["Runtime.enable", "Network.enable", "Inspector.enable"]);
  });

  it("signalsConfirmedRendererDeathAndDetachesItsTerminalObserver", async () => {
    const { page, cdpHandlers } = capturePage();
    const driver = driverHandleFor(stagehandHalf, page);
    await driver.ready;
    expect(driver.page.crashSignal?.aborted).toBe(false);
    const crashed = cdpHandlers.get("Inspector.targetCrashed");
    expect(crashed).toBeDefined();
    crashed?.({});
    expect(driver.page.crashSignal?.aborted).toBe(true);
    expect(cdpHandlers.has("Inspector.targetCrashed")).toBe(false);
  });

  it("refusesFailedLivenessSetupWithoutPublishingTheProtocolError", async () => {
    const { page } = capturePage(async (method) => {
      if (method === "Inspector.enable") throw new Error("synthetic-browser-secret");
      return {};
    });
    const driver = driverHandleFor(stagehandHalf, page);
    await driver.ready;
    expect(driver.page.crashSignal?.aborted).toBe(true);
    expect(String(driver.page.crashSignal?.reason)).toBe(
      "Error: leased browser page became unavailable",
    );
  });

  it("releasesThePageCrashListenerAtTeardownWithoutInventingACrash", async () => {
    const { page, cdpHandlers } = capturePage();
    const driver = driverHandleFor(stagehandHalf, page);
    await driver.ready;
    const lateCrash = cdpHandlers.get("Inspector.targetCrashed");
    driver.dispose();
    expect(cdpHandlers.has("Inspector.targetCrashed")).toBe(false);
    lateCrash?.({});
    expect(driver.page.crashSignal?.aborted).toBe(false);
  });

  it("handsTheLiveScreencastTheSameSessionRatherThanLeavingItWithNoBrowser", () => {
    // The published session must be the same one the diagnostics consumers got,
    // not a second lookup: `null` here means the screencast never attaches.
    const { page, sessionsHandedOut } = capturePage();
    const handle = driverHandleFor(stagehandHalf, page);
    expect(handle.cdpSession).toBe(sessionsHandedOut[0]);
    expect(sessionsHandedOut).toHaveLength(1);
  });

  it("publishesNoSessionForAPageThatExposesNoneSoTheScreencastSimplyNeverStarts", () => {
    const bare = {
      goto: async () => null,
      url: () => "https://app.example/",
      screenshot: async () => Buffer.from(""),
      evaluate: async <R>(_expr: string): Promise<R> => "" as R,
    };
    expect(driverHandleFor(stagehandHalf, bare).cdpSession).toBeNull();
  });

  it("mergesLiveCdpEventsIntoTheSessionNetworkLog", async () => {
    const { page, cdpHandlers } = capturePage();
    const driver = driverHandleFor(stagehandHalf, page);
    expect(driver.networkLog()).toBe("");
    // Let the defensive `Network.enable` settle, so the marker records the
    // enable's CONFIRMED outcome the way a real launch would.
    await settleMicrotasks();
    cdpHandlers.get("Network.requestWillBeSent")?.({
      requestId: "r1",
      request: { method: "GET", url: "https://app.example/api/items?token=SEEKRIT" },
      type: "XHR",
    });
    cdpHandlers.get("Network.responseReceived")?.({
      requestId: "r1",
      response: { url: "https://app.example/api/items", status: 200 },
    });
    const records = driver
      .networkLog()
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records.filter((r) => r.kind === undefined)).toHaveLength(1);
    expect(records[0]).toMatchObject({
      kind: "coverage",
      mainEnable: "confirmed",
      mainSpansPresent: true,
      childTargetsSeen: 0,
    });
    const record = records[1] ?? {};
    expect(record).toMatchObject({
      requestId: "r1",
      method: "GET",
      url: "https://app.example/api/items?<redacted>",
      status: 200,
      outcome: "complete",
    });
    expect(driver.networkLog()).not.toContain("SEEKRIT");
  });

  it("saysSoInTheLogWhenNoCdpSessionIsReachable", () => {
    const bare = {
      goto: async () => null,
      url: () => "https://app.example/",
      screenshot: async () => Buffer.from(""),
      evaluate: async <R>(_expr: string): Promise<R> => "" as R,
    };
    const driver = driverHandleFor(stagehandHalf, bare);
    const records = driver
      .networkLog()
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as { kind?: string; note?: string });
    expect(records).toHaveLength(1);
    expect(records[0]?.kind).toBe("unavailable");
    expect(records[0]?.note).toContain("no CDP session was reachable");
  });

  it("aSubscriptionFailureIsRecordedRatherThanSwallowed", () => {
    const hostile = {
      goto: async () => null,
      url: () => "https://app.example/",
      screenshot: async () => Buffer.from(""),
      evaluate: async <R>(_expr: string): Promise<R> => "" as R,
      mainFrameId: () => "frame-1",
      getSessionForFrame: (_frameId: string) => ({
        on: (event: string) => {
          if (event.startsWith("Network.")) throw new Error("session detached");
        },
      }),
    };
    const driver = driverHandleFor(stagehandHalf, hostile);
    expect(driver.networkLog()).toContain("session detached");
  });

  it("reportsTheNetworkReadyOnceTheDomainIsEnabled", async () => {
    let enable: () => void = () => undefined;
    const { page } = capturePage((method) =>
      method === "Network.enable"
        ? new Promise<void>((resolve) => {
            enable = resolve;
          })
        : Promise.resolve(undefined),
    );
    const driver = driverHandleFor(stagehandHalf, page);
    let ready = false;
    void driver.page.networkReady?.then(() => {
      ready = true;
    });
    await settleMicrotasks();
    expect(ready).toBe(false);
    enable();
    await settleMicrotasks();
    expect(ready).toBe(true);
  });

  it("aRejectedDomainEnableIsRecordedInsteadOfLeavingAnAbsentFile", async () => {
    const refusing = {
      goto: async () => null,
      url: () => "https://app.example/",
      screenshot: async () => Buffer.from(""),
      evaluate: async <R>(_expr: string): Promise<R> => "" as R,
      mainFrameId: () => "frame-1",
      getSessionForFrame: (_frameId: string) => ({
        on: () => undefined,
        send: async <R>(method: string): Promise<R> => {
          if (method === "Network.enable") throw new Error("target refused the domain");
          return undefined as R;
        },
      }),
    };
    const driver = driverHandleFor(stagehandHalf, refusing);
    await settleMicrotasks();
    await expect(driver.page.networkReady).rejects.toThrow("target refused the domain");
    const records = driver
      .networkLog()
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records).toHaveLength(2);
    expect(records[0]?.kind).toBe("unavailable");
    expect(records[0]?.note).toContain("target refused the domain");
    expect(records[1]).toMatchObject({
      kind: "coverage",
      mainEnable: "refused",
      mainSpansPresent: false,
      childTargetsSeen: 0,
    });
  });
});

/** An out-of-process iframe is its own CDP target with its own session. */
describe("the handle's network capture reaches out-of-process child targets", () => {
  const stagehandHalf = {
    act: async () => ({ success: true }),
    extract: async () => ({}),
    stagehandMetrics: idleMetrics(),
  };

  /**
   * `getSessionById` is the only route to a child session that opens no second
   * connection. `adopt()` models the round trip understudy needs before the
   * child session appears in that registry.
   */
  function iframePage(
    refuseNetworkEnable: { main?: string; child?: string } = {},
    { childSend = true }: { childSend?: boolean } = {},
  ) {
    const main = new Map<string, (params: unknown) => void>();
    const child = new Map<string, (params: unknown) => void>();
    const childSent: string[] = [];
    let adopted = false;
    const childSession: {
      on: <P>(event: string, handler: (params: P) => void) => void;
      send?: <R>(method: string) => Promise<R>;
    } = {
      on: <P>(event: string, handler: (params: P) => void) => {
        child.set(event, handler as (params: unknown) => void);
      },
    };
    // A session with no `send`: its enable can never be confirmed.
    if (childSend) {
      childSession.send = async <R>(method: string): Promise<R> => {
        childSent.push(method);
        if (method === "Network.enable" && refuseNetworkEnable.child !== undefined) {
          throw new Error(refuseNetworkEnable.child);
        }
        return undefined as R;
      };
    }
    const page = {
      goto: async () => null,
      url: () => "https://app.example/",
      screenshot: async () => Buffer.from(""),
      evaluate: async <R>(_expr: string): Promise<R> => "" as R,
      mainFrameId: () => "frame-1",
      getSessionForFrame: (_frameId: string) => ({
        on: <P>(event: string, handler: (params: P) => void) => {
          main.set(event, handler as (params: unknown) => void);
        },
        // Only the NETWORK enable is refusable here: `Runtime.enable` rides the
        // same session for console capture, and failing it too would change
        // which channel the assertion is really about.
        send: async <R>(method: string): Promise<R> => {
          if (method === "Network.enable" && refuseNetworkEnable.main !== undefined) {
            throw new Error(refuseNetworkEnable.main);
          }
          return undefined as R;
        },
      }),
      getSessionById: (sessionId: string) =>
        adopted && sessionId === "child-session" ? childSession : undefined,
    };
    const attachIframe = (targetId = "target-pay") =>
      main.get("Target.attachedToTarget")?.({
        sessionId: "child-session",
        targetInfo: { targetId, type: "iframe" },
      });
    return {
      page,
      main,
      child,
      childSent,
      attachIframe,
      adopt: () => {
        adopted = true;
      },
    };
  }

  function recordsOf(jsonl: string): Record<string, unknown>[] {
    return jsonl
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  it("subscribesTheIframesOwnSessionOnceThePageAdoptsItAndTagsItsRequests", async () => {
    const h = iframePage();
    const driver = driverHandleFor(stagehandHalf, h.page);
    h.main.get("Network.requestWillBeSent")?.({
      requestId: "1000.1",
      request: { method: "GET", url: "https://app.example/api/cart" },
      type: "XHR",
    });

    h.attachIframe();
    await settleMicrotasks();
    expect(recordsOf(driver.networkLog())[0]).toMatchObject({
      kind: "coverage",
      childTargetsSeen: 1,
      childTargetsSubscribed: 0,
      childTargetsWithSpans: 0,
    });

    h.adopt();
    await driver.page.goto("https://app.example/checkout");
    await settleMicrotasks();
    expect(h.childSent).toEqual(["Network.enable"]);
    h.child.get("Network.requestWillBeSent")?.({
      requestId: "1000.1",
      request: { method: "POST", url: "https://pay.example/charge" },
      type: "XHR",
    });

    const records = recordsOf(driver.networkLog());
    expect(records[0]).toMatchObject({
      kind: "coverage",
      mainEnable: "confirmed",
      mainSpansPresent: true,
      childTargetsSeen: 1,
      childTargetsSubscribed: 1,
      childTargetsWithSpans: 1,
    });
    const spans = records.filter((r) => r.kind === undefined);
    expect(spans).toHaveLength(2);
    expect(spans[0]).toMatchObject({ url: "https://app.example/api/cart" });
    expect(spans[1]).toMatchObject({
      target: "target-pay",
      method: "POST",
      url: "https://pay.example/charge",
    });
  });

  it("followsTheTreeDownSoANestedCrossOriginFrameIsWatchedToo", async () => {
    const h = iframePage();
    const driver = driverHandleFor(stagehandHalf, h.page);
    h.adopt();
    h.attachIframe();
    await settleMicrotasks();
    // A cross-origin frame INSIDE the cross-origin frame attaches to its
    // PARENT's session, so the watch has to ride down with the subscription.
    expect([...h.child.keys()]).toContain("Target.attachedToTarget");
    h.child.get("Target.attachedToTarget")?.({
      sessionId: "grandchild-session",
      targetInfo: { targetId: "target-nested", type: "iframe" },
    });
    h.main.get("Network.requestWillBeSent")?.({
      requestId: "r1",
      request: { method: "GET", url: "https://app.example/" },
      type: "XHR",
    });
    expect(recordsOf(driver.networkLog())[0]).toMatchObject({
      kind: "coverage",
      childTargetsSeen: 2,
      childTargetsSubscribed: 1,
    });
  });

  it("forgetsTheOldestNeverAdoptedChildTargetsSoAFrameCyclingPageCannotGrowTheMap", async () => {
    // `PENDING_CHILD_CAP` (256) bounds the pending map FIFO, because a frame
    // detached before adoption is never adoptable. `childTargetsSeen` still
    // counts every announcement, so the evicted ones read as not subscribed.
    const cap = 256;
    const h = iframePage();
    const driver = driverHandleFor(stagehandHalf, h.page);
    for (let i = 0; i < cap + 44; i++) h.attachIframe(`target-${i}`);
    await settleMicrotasks();
    expect(recordsOf(driver.networkLog())[0]).toMatchObject({
      kind: "coverage",
      childTargetsSeen: cap + 44,
      childTargetsSubscribed: 0,
    });

    h.adopt();
    await driver.page.goto("https://app.example/checkout");
    await settleMicrotasks();
    expect(h.childSent).toHaveLength(cap);
    expect(recordsOf(driver.networkLog())[0]).toMatchObject({
      kind: "coverage",
      childTargetsSeen: cap + 44,
      childTargetsSubscribed: cap,
    });

    // FIFO: the survivors are the newest announcements.
    h.child.get("Network.requestWillBeSent")?.({
      requestId: "r1",
      request: { method: "POST", url: "https://pay.example/charge" },
      type: "XHR",
    });
    const spans = recordsOf(driver.networkLog()).filter((r) => r.kind === undefined);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ target: `target-${cap + 43}` });
  });

  it("ignoresNonBrowsingContextTargetsSoTheCoverageCountMeansWhatItSays", async () => {
    // Workers and service workers attach on the same event and are not browsing
    // contexts.
    const h = iframePage();
    const driver = driverHandleFor(stagehandHalf, h.page);
    h.main.get("Target.attachedToTarget")?.({
      sessionId: "worker-session",
      targetInfo: { targetId: "target-sw", type: "service_worker" },
    });
    h.main.get("Network.requestWillBeSent")?.({
      requestId: "r1",
      request: { method: "GET", url: "https://app.example/" },
      type: "XHR",
    });
    await settleMicrotasks();
    expect(recordsOf(driver.networkLog())[0]).toMatchObject({
      kind: "coverage",
      mainSpansPresent: true,
      childTargetsSeen: 0,
    });
  });

  it("aChildTargetWhoseDomainEnableIsRefusedStaysCountedAsSeenButNotCaptured", async () => {
    // Attached listeners are not a subscription: the domain enable was refused,
    // so the stream never fires. Marking the target subscribed before the send
    // settles would claim coverage the log does not have.
    const h = iframePage({ child: "target refused the domain" });
    const driver = driverHandleFor(stagehandHalf, h.page);
    h.adopt();
    h.attachIframe();
    await settleMicrotasks();
    expect(h.childSent).toEqual(["Network.enable"]);
    h.main.get("Network.requestWillBeSent")?.({
      requestId: "r1",
      request: { method: "GET", url: "https://app.example/" },
      type: "XHR",
    });
    const coverage = recordsOf(driver.networkLog())[0] ?? {};
    expect(coverage).toMatchObject({
      kind: "coverage",
      mainEnable: "confirmed",
      mainSpansPresent: true,
      childTargetsSeen: 1,
      childTargetsSubscribed: 0,
      childTargetsWithSpans: 0,
    });
    expect(coverage.note).toContain(
      "1 out-of-process child target(s) (cross-origin iframes) announced, 0 subscribed",
    );
    expect(coverage.note).toContain("NOT in this log");
  });

  it("aChildSessionWithNoSendIsNeverCountedAsSubscribedOnListenersAlone", async () => {
    // With no `send` there is no confirmed enable, so the target is not counted
    // as subscribed even though its events arrive.
    const h = iframePage({}, { childSend: false });
    const driver = driverHandleFor(stagehandHalf, h.page);
    h.adopt();
    h.attachIframe();
    await settleMicrotasks();
    expect(h.childSent).toEqual([]);
    h.main.get("Network.requestWillBeSent")?.({
      requestId: "r1",
      request: { method: "GET", url: "https://app.example/" },
      type: "XHR",
    });
    h.child.get("Network.requestWillBeSent")?.({
      requestId: "r1",
      request: { method: "POST", url: "https://pay.example/charge" },
      type: "XHR",
    });
    const records = recordsOf(driver.networkLog());
    const coverage = records[0] ?? {};
    expect(coverage).toMatchObject({
      kind: "coverage",
      mainEnable: "confirmed",
      mainSpansPresent: true,
      childTargetsSeen: 1,
      childTargetsSubscribed: 0,
      childTargetsWithSpans: 1,
    });
    expect(records.some((r) => r.url === "https://pay.example/charge")).toBe(true);
    expect(coverage.note).not.toContain("NOT in this log");
    expect(coverage.note).toContain("subscription was never confirmed");
  });

  it("aRefusedMainDomainEnableIsAFactBesideTheCapturedIframesTraffic", async () => {
    const h = iframePage({ main: "target refused the domain" });
    const driver = driverHandleFor(stagehandHalf, h.page);
    h.adopt();
    h.attachIframe();
    await settleMicrotasks();
    h.child.get("Network.requestWillBeSent")?.({
      requestId: "1000.1",
      request: { method: "POST", url: "https://pay.example/charge" },
      type: "XHR",
    });
    const records = recordsOf(driver.networkLog());
    expect(records[0]).toMatchObject({ kind: "unavailable" });
    expect(records[0]?.note).toContain("target refused the domain");
    const coverage = records[1] ?? {};
    expect(coverage).toMatchObject({
      kind: "coverage",
      mainEnable: "refused",
      mainSpansPresent: false,
      childTargetsSeen: 1,
      childTargetsSubscribed: 1,
      childTargetsWithSpans: 1,
    });
    expect(coverage.note).toContain("no main-frame request was recorded");
    expect(coverage.note).toContain("may be missing from this log");
    expect(coverage.note).not.toContain("are missing from this log");
    expect(coverage.note).not.toContain("main-frame Network events reached this log");
    const spans = records.filter((r) => r.kind === undefined);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ target: "target-pay", url: "https://pay.example/charge" });
  });

  it("aRefusedMainEnableWhileMainEventsStillArriveKeepsThemClaimedInTheLog", async () => {
    // The enable is redundant (understudy already enabled the domain), so a
    // refusal can land while main-frame events keep arriving.
    const h = iframePage({ main: "transient protocol error" });
    const driver = driverHandleFor(stagehandHalf, h.page);
    await settleMicrotasks();
    h.main.get("Network.requestWillBeSent")?.({
      requestId: "r1",
      request: { method: "GET", url: "https://app.example/api/items" },
      type: "XHR",
    });
    const records = recordsOf(driver.networkLog());
    expect(records[0]).toMatchObject({ kind: "unavailable" });
    expect(records[0]?.note).toContain("may be missing");
    expect(records[1]).toMatchObject({
      kind: "coverage",
      mainEnable: "refused",
      mainSpansPresent: true,
    });
    expect(records[1]?.note).toContain("main-frame Network events reached this log");
    expect(records[1]?.note).not.toContain("missing from this log");
  });

  it("anAnnouncedIframeWithNoTrafficAnywhereStillWritesTheMarker", async () => {
    const h = iframePage();
    const driver = driverHandleFor(stagehandHalf, h.page);
    h.attachIframe();
    await settleMicrotasks();
    const records = recordsOf(driver.networkLog());
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      kind: "coverage",
      mainEnable: "confirmed",
      mainSpansPresent: false,
      childTargetsSeen: 1,
      childTargetsSubscribed: 0,
      childTargetsWithSpans: 0,
    });
  });

  it("readingTheLogNeverTouchesTheBrowserSoTheAbortPathStaysSafe", async () => {
    // The executor flushes this log on the abort path too, so `networkLog()`
    // must stay an in-memory snapshot: no CDP send into a browser that is
    // being torn down.
    const h = iframePage();
    const driver = driverHandleFor(stagehandHalf, h.page);
    h.adopt();
    h.attachIframe();
    await settleMicrotasks();
    expect(h.childSent).toEqual(["Network.enable"]);
    h.childSent.length = 0;
    driver.networkLog();
    driver.networkLog();
    expect(h.childSent).toEqual([]);
  });
});
