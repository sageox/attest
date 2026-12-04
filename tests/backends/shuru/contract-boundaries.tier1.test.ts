import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { shuruProvider } from "../../../src/backends/shuru/index.js";
import { parseRuntimeEnvelope } from "../../../src/contracts/index.js";
import {
  type ProvisionedSession,
  type SessionFile,
  type SessionProvider,
  type SessionSpec,
  generateBundle,
} from "../../../src/index.js";
import { Orchestrator, resolveBundleSessionFiles } from "../../../src/runtime/index.js";
import { SECRET_MARKER } from "../../../src/runtime/redaction.js";
import { probeBundleFiles, skipWhenHostLostTheNetwork, useTier1Substrate } from "./tier1.js";

// Claims about the inside of a session that only a real microVM can falsify.
// Skips when shuru, `attest-base` or a built `dist/` is absent.

const PROBE_LIST = { surface: "web", module: "probe", verb: "listFiles" } as const;
const PROBE_ENV = { surface: "web", module: "probe", verb: "envSearch" } as const;
const PROBE_SECRET = { surface: "web", module: "probe", verb: "secretShape" } as const;

// Availability is probed under the tier-1 substrate lock, not at module
// evaluation: `checkpoint list` is the operation the lock serializes.
const substrate = useTier1Substrate("contract-boundaries.tier1", { dist: true });
const reason = substrate.staticReason;

const tempDirs: string[] = [];
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function probeBundleDir(): string {
  const bundleDir = freshDir("shuru-probe-bundle-");
  probeBundleFiles(bundleDir);
  return bundleDir;
}

function spec(
  sessionId: string,
  files: readonly SessionFile[],
  overrides: Partial<SessionSpec> = {},
): SessionSpec {
  return {
    sessionId,
    persona: "shopper",
    baseUrl: "http://sut.invalid:3000",
    allowHosts: [],
    files,
    ...overrides,
  };
}

const listingSchema = z.object({ entries: z.array(z.string()) }).strict();
const envSearchSchema = z.object({ names: z.array(z.string()) }).strict();
const secretShapeSchema = z
  .object({ present: z.boolean(), placeholder: z.boolean(), length: z.number() })
  .strict();

describe.runIf(reason !== null)("shuru contract boundaries (tier 1) are not runnable here", () => {
  it(`skipped: ${reason}`, () => {
    expect(reason).toBeTruthy();
  });
});

describe.skipIf(reason !== null)("what crosses into a session, against a real VM (tier 1)", () => {
  const provider = shuruProvider({});
  const open: ProvisionedSession[] = [];

  afterAll(async () => {
    for (const session of open) await session.teardown();
  });

  async function provision(sessionId: string, files: readonly SessionFile[]) {
    const session = await provider.provision(spec(sessionId, files));
    open.push(session);
    return session;
  }

  it("anAttestServerFileSittingInTheBundleDirectoryNeverReachesTheVM", async () => {
    // `generateBundle` leaves whatever else is in its output directory, so a
    // directory-walk transfer would carry this file into the VM.
    const bundleDir = probeBundleDir();
    writeFileSync(
      join(bundleDir, "attest.server.ts"),
      "export default { hostSecret: 'never-in-a-session' };\n",
    );
    writeFileSync(join(bundleDir, "attest.server.js"), "export default {};\n");
    writeFileSync(join(bundleDir, "stale-generation.js"), "export const gone = true;\n");

    const files = resolveBundleSessionFiles(bundleDir);
    expect(files.map((f) => f.location).sort()).toEqual([
      "/attest/bundle/manifest.json",
      "/attest/bundle/modules/drivers/web/probe.js",
      "/attest/bundle/package.json",
      "/attest/bundle/runtime-entry.js",
    ]);

    const { client } = await provision("t1-boundary-server-file", files);
    const listing = listingSchema.parse(
      parseRuntimeEnvelope(await client.invoke({ ...PROBE_LIST }, { dir: "/attest" })).data,
    );
    const bundleEntries = listing.entries.filter((e) => e.startsWith("/attest/bundle/")).sort();
    expect(bundleEntries).toEqual([
      "/attest/bundle/manifest.json",
      "/attest/bundle/modules/drivers/web/probe.js",
      "/attest/bundle/package.json",
      "/attest/bundle/runtime-entry.js",
    ]);
    expect(listing.entries.filter((e) => e.includes("attest.server"))).toEqual([]);
  }, 240_000);

  it("theGuestRefusesAManifestNamingAModuleOutsideTheBundleInsteadOfImportingIt", async () => {
    // Hand-built rather than core-resolved: the guest loader must hold the boundary
    // on its own against a stale or forged manifest.
    const forged: SessionFile[] = [
      {
        location: "/attest/bundle/manifest.json",
        content: {
          kind: "text",
          text: JSON.stringify({
            version: 1,
            runtimeEntry: "../../attest.server.js",
            drivers: [],
            executors: [],
            acceptanceRoot: "acceptance",
            envAllowlist: [],
            networkAllowlist: [],
          }),
        },
      },
      {
        location: "/attest/bundle/package.json",
        content: { kind: "text", text: '{"type":"module"}' },
      },
    ];

    const failure = await provider
      .provision(spec("t1-boundary-forged-entry", forged))
      .catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    // The message names the rule, which shows the check ran before the import: a
    // missing file would fail with module-not-found.
    expect((failure as Error).message).toContain("resolves outside the bundle directory");
  }, 240_000);
});

// Driven through the orchestrator so the spec the adapter receives is one the
// core built (ADR-004 D4).
describe.skipIf(reason !== null)("the SUT address passes through untranslated (tier 1)", () => {
  // Exotic and unreachable: a port, path, query and fragment are what an
  // address-rewriting core would normalize away.
  const DECLARED = "http://sut-9f3c2d.invalid:31337/base/path?tenant=acme#frag";
  const MARKER = "sut-9f3c2d";
  const CONTROL = "control-4b81ae";

  it("reachesTheAdapterByteIdenticalAndEntersTheSessionNowhere", async () => {
    const files = resolveBundleSessionFiles(probeBundleDir());
    const real = shuruProvider({});
    const seenByAdapter: string[] = [];
    const recording: SessionProvider = {
      capabilities: real.capabilities,
      provision: (received) => {
        seenByAdapter.push(received.baseUrl);
        return real.provision(received);
      },
    };
    const orchestrator = new Orchestrator({ provider: recording });
    try {
      const outcome = await orchestrator.requestSession({
        persona: "shopper",
        baseUrl: DECLARED,
        files,
        // A value the probe must find. Without it the marker assertion below also
        // passes for an envSearch that always returns nothing.
        env: { ATTEST_PROBE_CONTROL: CONTROL },
      });
      expect(outcome.ok).toBe(true);
      const sessionId = outcome.sessionId;

      expect(seenByAdapter).toEqual([DECLARED]);
      expect(orchestrator.getSession(sessionId)?.baseUrl).toBe(DECLARED);

      const found = envSearchSchema.parse(
        parseRuntimeEnvelope(
          await orchestrator.invoke(sessionId, { ...PROBE_ENV }, { needle: MARKER }),
        ).data,
      );
      expect(found.names).toEqual([]);

      const control = envSearchSchema.parse(
        parseRuntimeEnvelope(
          await orchestrator.invoke(sessionId, { ...PROBE_ENV }, { needle: CONTROL }),
        ).data,
      );
      expect(control.names).toEqual(["ATTEST_PROBE_CONTROL"]);

      await orchestrator.deleteSession(sessionId);
    } finally {
      orchestrator.dispose();
    }
  }, 240_000);
});

describe.skipIf(reason !== null)("the secret channel carries names, not values (tier 1)", () => {
  const SECRET_ENV = "ATTEST_TIER1_SECRET";
  // Synthetic, with a distinctive length so the shape probe can tell it from
  // Shuru's proxy placeholder.
  const SECRET_VALUE = "synthetic-tier1-credential-1234567890";
  // Shuru substitutes a secret only into requests for named hosts, so a binding
  // needs at least one. Nothing in this case makes a request.
  const HOST = "api.example.com";

  it("theBindingStaysLiveUnderAllowAllHostsAndTheProxySubstitutesOnTlsToTheBoundHost", async (ctx) => {
    // Only an echoing endpoint can falsify the substitution, so this needs the
    // public echo service and skips when the network is what failed.
    const ECHO_URL = "https://httpbin.org/headers";
    const ECHO_HOST = "httpbin.org";
    const HOST_VALUE = "synthetic-allowall-credential-8c1d24e9";

    const bundleDir = freshDir("shuru-allowall-echo-bundle-");
    const probeFixture = new URL("fixtures/session-probe/", import.meta.url);
    const netFixture = new URL("fixtures/net-probe/", import.meta.url);
    generateBundle({
      bundleDir,
      acceptanceRoot: "acceptance",
      envAllowlist: [],
      networkAllowlist: [],
      allowAllHosts: true,
      drivers: [
        {
          surface: "web",
          module: "probe",
          sourceUrl: new URL("drivers/web/probe.ts", probeFixture),
        },
        { surface: "web", module: "net", sourceUrl: new URL("drivers/web/net.ts", netFixture) },
      ],
      executors: [
        {
          id: "cli",
          exportName: "createCliExecutor",
          runtimeModule: "@sageox/attest",
          config: {},
          evidence: {},
        },
        {
          id: "net",
          exportName: "createNetProbeExecutor",
          config: { timeoutMs: 20_000 },
          evidence: {},
          sourceUrl: new URL("executors/net.ts", netFixture),
        },
      ],
    });
    const files = resolveBundleSessionFiles(bundleDir);

    const ECHO_SECRET_ENV = "ATTEST_TIER1_ECHO_SECRET";
    process.env[ECHO_SECRET_ENV] = HOST_VALUE;
    let session: ProvisionedSession | undefined;
    try {
      session = await shuruProvider({
        secrets: { ECHO_TOKEN: { env: ECHO_SECRET_ENV, hosts: [ECHO_HOST] } },
      }).provision(
        spec("t1-allowall-substitution", files, {
          secretNames: ["ECHO_TOKEN"],
          allowHosts: [],
          allowAllHosts: true,
        }),
      );

      const shape = secretShapeSchema.parse(
        parseRuntimeEnvelope(
          await session.client.invoke({ ...PROBE_SECRET }, { name: "ECHO_TOKEN" }),
        ).data,
      );
      expect(shape.present).toBe(true);
      expect(shape.placeholder).toBe(true);
      expect(shape.length).not.toBe(HOST_VALUE.length);

      const echoSchema = z
        .object({
          reached: z.boolean(),
          status: z.number().nullable(),
          error: z.string().nullable(),
          body: z.string().nullable(),
          echoedHeaderSha256: z.string().nullable(),
        })
        .strict();
      const echoed = echoSchema.parse(
        parseRuntimeEnvelope(
          await session.client.invoke(
            { surface: "web", module: "net", verb: "fetchUrl" },
            { url: ECHO_URL, headerName: "Authorization", headerFromEnv: "ECHO_TOKEN" },
          ),
        ).data,
      );
      if (!echoed.reached) {
        // Skip only when the host has no route either; an echo that only the guest
        // cannot reach is an egress bug and must fail below.
        skipWhenHostLostTheNetwork(ctx, ECHO_URL, "the substitution probe's unreached echo");
      }
      expect(echoed.reached).toBe(true);
      // A 5xx is the shared echo endpoint degrading. Not skipWhenHostLostTheNetwork:
      // its curl probe has no -f, so a 5xx reads as reachable. A 4xx stays a failure.
      if (echoed.status !== null && echoed.status >= 500) {
        console.warn(
          `the substitution probe's echo endpoint answered ${echoed.status}: shared infra degraded, skipping`,
        );
        ctx.skip();
      }
      expect(echoed.status).toBe(200);
      // Read from the guest's digest of the echoed Authorization header: the host
      // masks a bound secret's value out of every result it hands back.
      expect(echoed.echoedHeaderSha256).toBe(createHash("sha256").update(HOST_VALUE).digest("hex"));
      const seen = z
        .object({ headers: z.record(z.string(), z.string()) })
        .strict()
        .parse(JSON.parse(echoed.body ?? "{}"));
      expect(seen.headers.Authorization).toBe(SECRET_MARKER);
      // Decoded values, not the serialized body: a JSON-escaped spelling there would
      // hide the value.
      const echoedValues = Object.values(seen.headers);
      expect(echoedValues.filter((value) => value.includes(HOST_VALUE))).toEqual([]);
      expect(echoedValues.filter((value) => value.includes("shuru_tok_"))).toEqual([]);
    } finally {
      delete process.env[ECHO_SECRET_ENV];
      await session?.teardown();
    }
  }, 240_000);

  it("theCoreHoldsOnlyTheNameAndTheSessionGetsShurusPlaceholderNotTheCredential", async () => {
    const files = resolveBundleSessionFiles(probeBundleDir());
    const sessionSpec = spec("t1-secret-channel", files, {
      secretNames: ["API_TOKEN"],
      allowHosts: [HOST],
    });

    // Input precondition only: the spec is built here, so this cannot go red. The
    // guard is the guest-side shape probe below.
    expect(sessionSpec.secretNames).toEqual(["API_TOKEN"]);

    process.env[SECRET_ENV] = SECRET_VALUE;
    let session: ProvisionedSession | undefined;
    try {
      session = await shuruProvider({
        secrets: { API_TOKEN: { env: SECRET_ENV, hosts: [HOST] } },
      }).provision(sessionSpec);

      const shape = secretShapeSchema.parse(
        parseRuntimeEnvelope(
          await session.client.invoke({ ...PROBE_SECRET }, { name: "API_TOKEN" }),
        ).data,
      );
      expect(shape.present).toBe(true);
      expect(shape.placeholder).toBe(true);
      expect(shape.length).not.toBe(SECRET_VALUE.length);
    } finally {
      delete process.env[SECRET_ENV];
      await session?.teardown();
    }
  }, 240_000);
});
