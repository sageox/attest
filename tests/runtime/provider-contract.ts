// The shared SessionProvider contract suite: every backend adapter runs these
// same cells, so a cell is never duplicated per adapter.
//
// The provider under test must be backed by the standard contract fixture
// bundle (tests/fixtures/runtime-bundle-app): a `greet` verb at `web/greet`
// dispatching through the `fake` executor (prefix `echo:`), plus an `envProbe`
// verb that spawns a child echoing one environment variable.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parseRuntimeEnvelope } from "../../src/contracts/index.js";
import type {
  BackendCapabilities,
  ProvisionedSession,
  SessionFile,
  SessionProvider,
  SessionSpec,
} from "../../src/index.js";
import { Orchestrator } from "../../src/runtime/index.js";

export type SecretSupport =
  | { supported: true; envName: string; value: string }
  | { supported: false; reason: string };

export type NetworkSupport =
  | {
      supported: true;
      /** A spec whose session carries a bundle with a verb performing a real
       *  outbound request, provisioned with exactly `allowHosts`. */
      makeSpec(sessionId: string, allowHosts: readonly string[]): SessionSpec;
      /** The verb that performs the request; takes `{ url }`, returns
       *  `{ reached: boolean; status: number | null }`. */
      probe: { surface: string; module: string; verb: string };
      allowedHost: string;
      allowedUrl: string;
      deniedUrl: string;
      /**
       * Whether this machine can reach a URL right now. An allowed probe that
       * comes back blocked is re-judged against it, because a blocked guest on
       * an offline laptop proves nothing about enforcement.
       */
      hostCanReach(url: string): boolean;
    }
  | { supported: false; reason: string };

export interface ProviderContractHarness {
  provider: SessionProvider;
  /** Asserted, so an adapter's declaration is a shared cell (ADR-004 D6). */
  expectedCapabilities: BackendCapabilities;
  makeSpec(sessionId: string, overrides?: Partial<SessionSpec>): SessionSpec;
  secrets: SecretSupport;
  network: NetworkSupport;
  dispose(): Promise<void>;
}

const GREET = { surface: "web", module: "greet", verb: "greet" } as const;
const ENV_PROBE = { surface: "web", module: "greet", verb: "envProbe" } as const;
const PLAIN_ENV = { name: "PLAIN_TIER", value: "professional" };

/**
 * `createHarness` is called once per suite; sessions are provisioned per test
 * through the same provider instance.
 */
export function describeSessionProviderContract(
  name: string,
  createHarness: () => Promise<ProviderContractHarness>,
  /**
   * Passed at registration because vitest fixes a case's timeout when the
   * case is collected.
   */
  timeoutMs?: number,
): void {
  describe(`SessionProvider contract: ${name}`, () => {
    let harness: ProviderContractHarness;
    const open: ProvisionedSession[] = [];

    beforeAll(async () => {
      harness = await createHarness();
    }, timeoutMs ?? 900_000);

    afterAll(async () => {
      // Best-effort: teardown is idempotent by contract, so re-tearing a
      // session a test already released must not fail the suite.
      for (const s of open) await s.teardown();
      await harness?.dispose();
    }, timeoutMs ?? 900_000);

    async function provision(
      sessionId: string,
      overrides?: Partial<SessionSpec>,
    ): Promise<ProvisionedSession> {
      const session = await harness.provider.provision(harness.makeSpec(sessionId, overrides));
      open.push(session);
      return session;
    }

    it(
      "preparationReleasesResourcesWithoutLosingArtifactTransport",
      async () => {
        const { client } = await provision("ct-prepare");
        await client.invoke(ENV_PROBE, { name: PLAIN_ENV.name });
        const before = await vi.waitFor(
          () => {
            const artifacts = client.artifacts();
            expect(artifacts.length).toBeGreaterThan(0);
            return artifacts;
          },
          { timeout: timeoutMs ?? 5_000, interval: 50 },
        );
        const [first, second] = await Promise.all([
          client.prepareForCollection(),
          client.prepareForCollection(),
        ]);
        expect(first).toEqual(second);
        expect(first.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
        await expect(client.invoke(GREET, { name: "late" })).rejects.toThrow();
        for (const artifact of before)
          expect((await client.readArtifact(artifact.id)).byteLength).toBeGreaterThan(0);
      },
      timeoutMs,
    );

    it("declaresItsSubstrateCapabilitiesExplicitly: silence is never credited as enforcement", () => {
      expect(harness.provider.capabilities).toEqual(harness.expectedCapabilities);
    });

    it(
      "provisionYieldsServingSessionWithBundleInventory: health ok, id echoed, fixture verb inventoried",
      async () => {
        const { client } = await provision("ct-provision");
        const health = client.health();
        expect(health.sessionId).toBe("ct-provision");
        expect(health.status).toBe("ok");
        expect(client.inventory()).toContainEqual({ ...GREET });
      },
      timeoutMs,
    );

    it(
      "invokeTransportsCompletedEnvelopeThroughExecutorDispatch: strict envelope with executor-shaped data",
      async () => {
        const { client } = await provision("ct-invoke");
        const envelope = parseRuntimeEnvelope(await client.invoke({ ...GREET }, { name: "Ada" }));
        expect(envelope.status).toBe("completed");
        // The `echo:` prefix proves the bundle's executor config reached the
        // factory and the verb dispatched through the executor.
        expect(envelope.data).toEqual({ greeting: "echo:hello Ada" });
        expect(envelope.timing.durationMs).toBeGreaterThanOrEqual(0);
        expect(Number.isNaN(Date.parse(envelope.timing.startedAt))).toBe(false);
      },
      timeoutMs,
    );

    it(
      "privateExportsCrossTheSessionBoundaryBesideTheEnvelope: inputs are masked, exports are handed over intact",
      async () => {
        // Synthetic and opaque: only value masking can hide it, so a passing
        // cell proves the session registered it rather than shape-scrubbed it.
        const VALUE = "ct-private-5d0e7a91";
        const { client } = await provision("ct-private");
        const consumed = parseRuntimeEnvelope(
          await client.invoke({ ...GREET }, { name: VALUE }, { privateInputs: [VALUE] }),
        );
        expect(consumed.data).toEqual({ greeting: "echo:hello <redacted-secret>" });
        let handed: Record<string, string> | undefined;
        const produced = parseRuntimeEnvelope(
          await client.invoke(
            { surface: "web", module: "greet", verb: "handOver" },
            { value: `${VALUE}-out` },
            {
              onPrivateExports: (exported) => {
                handed = { ...exported };
              },
            },
          ),
        );
        expect(handed).toEqual({ handed: `${VALUE}-out` });
        expect(produced.data).toEqual({ copy: "<redacted-secret>" });
        expect(JSON.stringify([consumed, produced]).includes(VALUE)).toBe(false);
      },
      timeoutMs,
    );

    it(
      "unknownVerbYieldsStructuredFailedEnvelopeNotThrow: a bad address is a failed envelope with a diagnostic",
      async () => {
        const { client } = await provision("ct-unknown-verb");
        const envelope = parseRuntimeEnvelope(
          await client.invoke({ surface: "web", module: "greet", verb: "nope" }),
        );
        expect(envelope.status).toBe("failed");
        expect(envelope.data).toBeNull();
        expect(envelope.diagnostics.map((d) => d.code)).toContain("attest.runtime.unknown-verb");
      },
      timeoutMs,
    );

    it(
      "plainEnvValuesReachSubprocessChildrenInsideTheSession: the D5 plain channel, name and value",
      async () => {
        const { client } = await provision("ct-plain-env", {
          env: { [PLAIN_ENV.name]: PLAIN_ENV.value },
        });
        const envelope = parseRuntimeEnvelope(
          await client.invoke({ ...ENV_PROBE }, { name: PLAIN_ENV.name }),
        );
        expect(envelope.status).toBe("completed");
        expect(envelope.data).toEqual({ echoed: PLAIN_ENV.value });
      },
      timeoutMs,
    );

    it(
      "evidenceIsRetrievableThroughTheClientWithoutAnyHostPath: artifacts come back over the daemon connection (ADR-004 d9)",
      async () => {
        const { client } = await provision("ct-artifacts", {
          env: { [PLAIN_ENV.name]: PLAIN_ENV.value },
        });
        // The env-probe verb spawns a child, so the session writes a subproc log.
        await client.invoke({ ...ENV_PROBE }, { name: PLAIN_ENV.name });
        // The explicit timeout matters: `vi.waitFor` defaults to 1s regardless of
        // the case's own `timeoutMs`, far under what a real backend's artifact
        // listing can take.
        await vi.waitFor(
          () => {
            expect(client.artifacts().length).toBeGreaterThan(0);
          },
          { timeout: timeoutMs ?? 5_000, interval: 50 },
        );
        const artifacts = client.artifacts();
        const first = artifacts[0] as (typeof artifacts)[number];
        // No descriptor field may be usable as a host path: a cloud sandbox has
        // no host path to give.
        expect(Object.keys(first).sort()).toEqual(["bytes", "id", "kind", "name"]);
        const bytes = await client.readArtifact(first.id);
        expect(new TextDecoder().decode(bytes)).toContain("subproc invocation");
        await expect(client.readArtifact("../../etc/passwd")).rejects.toThrow();
      },
      timeoutMs,
    );

    it(
      "teardownIsIdempotentAndTheSessionIsNeverReused: post-teardown invokes reject, health reports invalid",
      async () => {
        const session = await provision("ct-teardown");
        await session.teardown();
        await expect(session.teardown()).resolves.toBeUndefined();
        expect(session.client.health().status).toBe("invalid");
        await expect(session.client.invoke({ ...GREET }, { name: "Ada" })).rejects.toThrow(
          /disposed|invalid|torn down/,
        );
      },
      timeoutMs,
    );

    it(
      "teardownOfOneSessionLeavesSiblingsServing: sessions are isolated substrates",
      async () => {
        const a = await provision("ct-iso-a");
        const b = await provision("ct-iso-b");
        await a.teardown();
        expect(b.client.health().status).toBe("ok");
        const envelope = parseRuntimeEnvelope(await b.client.invoke({ ...GREET }, { name: "Bo" }));
        expect(envelope.status).toBe("completed");
        expect(envelope.data).toEqual({ greeting: "echo:hello Bo" });
      },
      timeoutMs,
    );

    gatedIt(
      () => harness.secrets,
      "approvedSecretValueNeverAppearsInEnvelopeBytes: redaction holds for a value the core never held",
      async (support) => {
        const { client } = await provision("ct-redaction");
        // The spec carried only the secret's name; the adapter resolved the value,
        // so its value redactor must mask it wherever it lands in the envelope.
        const envelope = parseRuntimeEnvelope(
          await client.invoke({ ...GREET }, { name: support.value }),
        );
        const bytes = JSON.stringify(envelope);
        expect(bytes).not.toContain(support.value);
        // The masked marker proves the value flowed and was scrubbed, not that it
        // never reached the session at all.
        expect(bytes).toContain("<redacted-secret>");
      },
      timeoutMs,
    );

    gatedIt(
      () => harness.secrets,
      "approvedSecretIsDeliveredToSubprocessChildren: the adapter-applied value reaches spawned children",
      async (support) => {
        const { client } = await provision("ct-env-delivery");
        // The child echoes only the bound env var. A delivered secret is masked by
        // the daemon's value redactor, so the marker appears only if the value
        // flowed through the child env; an undelivered one yields empty stdout and
        // no marker.
        const envelope = parseRuntimeEnvelope(
          await client.invoke({ ...ENV_PROBE }, { name: support.envName }),
        );
        expect(envelope.status).toBe("completed");
        expect(envelope.data).toEqual({ echoed: "<redacted-secret>" });
        expect(JSON.stringify(envelope)).not.toContain(support.value);
      },
      timeoutMs,
    );

    gatedIt(
      () => harness.network,
      "emptyAllowlistDeniesEvenAHostTheSameMachineCanReach: deny-all is the contract default",
      async (support) => {
        const session = await harness.provider.provision(support.makeSpec("ct-net-deny", []));
        open.push(session);
        const data = parseRuntimeEnvelope(
          await session.client.invoke({ ...support.probe }, { url: support.allowedUrl }),
        ).data as { reached: boolean };
        expect(data).toMatchObject({ reached: false });
      },
      timeoutMs,
    );

    gatedIt(
      () => harness.network,
      "declaredAllowlistPermitsExactlyTheDeclaredHost: the list NARROWS, it does not merely open",
      async (support, ctx) => {
        const session = await harness.provider.provision(
          support.makeSpec("ct-net-allow", [support.allowedHost]),
        );
        open.push(session);
        const allowed = parseRuntimeEnvelope(
          await session.client.invoke({ ...support.probe }, { url: support.allowedUrl }),
        ).data as { reached: boolean; status: number | null };
        const denied = parseRuntimeEnvelope(
          await session.client.invoke({ ...support.probe }, { url: support.deniedUrl }),
        ).data as { reached: boolean };
        // The allowed half is a statement about the NETWORK as much as about the
        // adapter, so a blocked result is re-judged against this machine's own
        // connectivity before it is called a failure.
        if (!allowed.reached && !support.hostCanReach(support.allowedUrl)) {
          console.warn(
            `SKIP: ${support.allowedUrl} is unreachable from this machine right now, so a blocked guest proves nothing`,
          );
          ctx.skip();
          return;
        }
        expect(allowed).toMatchObject({ reached: true, status: 200 });
        expect(denied).toMatchObject({ reached: false });
      },
      timeoutMs,
    );
  });
}

/**
 * An unsupported cell is still registered and reported as skipped, so a
 * short test list cannot look like a passing one. The reason is warned to the
 * console rather than put in the test name: `support()` reads a harness built
 * in `beforeAll`, and the name is fixed at collection time.
 */
function gatedIt<S extends { supported: boolean; reason?: string }>(
  support: () => S | undefined,
  name: string,
  body: (support: Extract<S, { supported: true }>, ctx: { skip: () => void }) => Promise<void>,
  timeoutMs?: number,
): void {
  it(
    name,
    async (ctx) => {
      const resolved = support();
      if (resolved === undefined) throw new Error("the harness was never created");
      if (!resolved.supported) {
        console.warn(`SKIP: ${name} — ${resolved.reason ?? "unsupported by this substrate"}`);
        ctx.skip();
        return;
      }
      await body(resolved as Extract<S, { supported: true }>, ctx);
    },
    timeoutMs,
  );
}

export interface FileListFreshnessHarness {
  provider: SessionProvider;
  makeSpec(sessionId: string, files: readonly SessionFile[]): SessionSpec;
  first: { files: readonly SessionFile[]; greeting: string };
  second: { files: readonly SessionFile[]; greeting: string };
  dispose(): Promise<void>;
}

/**
 * A session runs the file list the core resolved for it. Caching a loaded
 * bundle is legitimate, but a second run through a reused provider must not
 * execute the first run's modules (ADR-004 decision 3). No single-session
 * test can see that break.
 */
export function describeResolvedFileListFreshness(
  name: string,
  createHarness: () => Promise<FileListFreshnessHarness>,
  timeoutMs?: number,
): void {
  describe(`SessionProvider contract — resolved-file freshness: ${name}`, () => {
    let harness: FileListFreshnessHarness;
    const open: ProvisionedSession[] = [];

    beforeAll(async () => {
      harness = await createHarness();
    }, timeoutMs);
    afterAll(async () => {
      for (const s of open) await s.teardown();
      await harness.dispose();
    }, timeoutMs);

    it(
      "secondSessionRunsItsOwnResolvedFilesNotTheFirstSessionsModules",
      async () => {
        const first = await harness.provider.provision(
          harness.makeSpec("cf-files-first", harness.first.files),
        );
        open.push(first);
        const firstEnvelope = parseRuntimeEnvelope(
          await first.client.invoke({ ...GREET }, { name: "Ada" }),
        );
        expect(firstEnvelope.data).toEqual({ greeting: harness.first.greeting });

        // The same provider instance, a different resolved list: different driver
        // module bytes and different executor config, so a cache keyed on only one
        // of the two is caught as surely as one keyed on nothing.
        const second = await harness.provider.provision(
          harness.makeSpec("cf-files-second", harness.second.files),
        );
        open.push(second);
        const secondEnvelope = parseRuntimeEnvelope(
          await second.client.invoke({ ...GREET }, { name: "Ada" }),
        );
        expect(secondEnvelope.data).toEqual({ greeting: harness.second.greeting });

        // The first session keeps serving the bundle it was provisioned with, so
        // "always reload" does not pass either.
        const firstAgain = parseRuntimeEnvelope(
          await first.client.invoke({ ...GREET }, { name: "Bo" }),
        );
        expect(firstAgain.data).toEqual({
          greeting: harness.first.greeting.replace("Ada", "Bo"),
        });
      },
      timeoutMs,
    );
  });
}

export interface OrchestratorContractHarness {
  provider: SessionProvider;
  files: readonly SessionFile[];
  /**
   * Passed through verbatim (ADR-004 D4) and deliberately unreachable: a
   * session that had to reach it to boot would break D4.
   */
  baseUrl: string;
  expectedGreeting(name: string): string;
  /**
   * A resolved list this substrate cannot stand a session up from, and how to
   * recognize the resulting diagnostic. Per substrate because the fault
   * differs: an immediate throw in the host process, a guest that boots and
   * then dies on Shuru. `reason` names a diagnostic only that path can
   * produce, so no wall-clock assertion is needed.
   */
  provisionFault: {
    files: readonly SessionFile[];
    reason: RegExp;
  };
  dispose(): Promise<void>;
}

/**
 * Only the two orchestrator cells whose answer depends on substrate timing:
 * concurrent admission under real provision latency, and a slow provisioning
 * failure folding the way a fast one does.
 */
export function describeOrchestratorContract(
  name: string,
  createHarness: () => Promise<OrchestratorContractHarness>,
  timeoutMs?: number,
): void {
  describe(`Orchestrator contract: ${name}`, () => {
    let harness: OrchestratorContractHarness;

    beforeAll(async () => {
      harness = await createHarness();
    }, timeoutMs ?? 900_000);

    afterAll(async () => {
      await harness?.dispose();
    }, timeoutMs ?? 900_000);

    it(
      "gangOfTwoAdmitsInvokesAndFinalizesThroughTheRealControlPlane",
      async () => {
        const orch = new Orchestrator({ provider: harness.provider });
        const run = orch.createRun({ features: ["collab.feature"] });

        // Falsifies a gang of two that fails to assemble under real provision
        // latency: a member left queued, an admission that times out, a slot never
        // released. It does not falsify all-or-nothing, since a pool that admitted
        // the two independently would look identical from here; the pool's own
        // unit tests hold that.
        const [casey, drew] = await Promise.all([
          orch.requestSession({
            persona: "casey",
            baseUrl: harness.baseUrl,
            runId: run.runId,
            gangSize: 2,
            scenarioInstanceId: "collab-1",
            files: harness.files,
          }),
          orch.requestSession({
            persona: "drew",
            baseUrl: harness.baseUrl,
            runId: run.runId,
            gangSize: 2,
            scenarioInstanceId: "collab-1",
            files: harness.files,
          }),
        ]);
        // Report the reason rather than a bare `false`: on a real substrate a
        // boot failure is otherwise indistinguishable from an admission bug.
        if (!casey.ok) throw new Error(`casey was not admitted: ${casey.code} ${casey.reason}`);
        if (!drew.ok) throw new Error(`drew was not admitted: ${drew.code} ${drew.reason}`);

        const envelope = parseRuntimeEnvelope(
          await orch.invoke(casey.sessionId, { ...GREET }, { name: "Drew" }),
        );
        expect(envelope.status).toBe("completed");
        expect(envelope.data).toEqual({ greeting: harness.expectedGreeting("Drew") });

        // Empty because the fixture verb spawns no subprocess; the seam must
        // answer, not throw.
        expect(orch.sessionArtifacts(casey.sessionId)).toEqual([]);

        await orch.deleteSession(casey.sessionId, { outcome: "passed" });
        await orch.deleteSession(drew.sessionId, { outcome: "passed" });
        const finalized = orch.finalizeRun(run.runId);
        expect(finalized.ok).toBe(true);
        if (finalized.ok) expect(finalized.run.finalizeStatus).toBe("passed");

        await expect(orch.invoke(casey.sessionId, { ...GREET })).rejects.toThrow(
          /cannot accept invocations/,
        );
      },
      timeoutMs,
    );

    it(
      "provisionFaultFailsTheMemberThroughTheRealAdmissionPath",
      async () => {
        const orch = new Orchestrator({ provider: harness.provider });
        const outcome = await orch.requestSession({
          persona: "casey",
          baseUrl: harness.baseUrl,
          files: harness.provisionFault.files,
        });

        expect(outcome.ok).toBe(false);
        if (outcome.ok) return;
        expect(outcome.code).toBe("SESSION_PROVISION_FAILED");
        const view = orch.getSession(outcome.sessionId);
        expect(view?.status).toBe("failed");
        // The adapter's own diagnostic survives the fold. On a VM substrate this
        // string can only be produced after a real boot, so it also shows the
        // orchestrator folds a slow failure the same way.
        expect(view?.failureReason ?? "").toMatch(harness.provisionFault.reason);
        // Deliberately not asserting `substrateUnreaped === false`: the
        // orchestrator assigns `record.provisioned` only after `provision()`
        // resolves, so on a provision-fault path that flag is false by
        // construction and could never go red.
        expect(orch.snapshot().pool.active).toBe(0);
      },
      timeoutMs,
    );
  });
}
