import { mkdtempSync, rmSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { evidenceRefSchema, parseRuntimeEnvelope } from "../../src/contracts/index.js";
import { WEB_DRYRUN_FAIL, WEB_DRYRUN_TIMEOUT } from "../../src/executors/index.js";
import {
  type AnyInteractionAction,
  AttestError,
  type CallAddress,
  type ExecutorOutcome,
  type JsonValue,
  type RawOf,
  type VerbFn,
  cliExecutor,
  createAttestApp,
  createCliExecutor,
  createDaemonSession,
  createRestApiExecutor,
  createWebExecutor,
  evaluateComparison,
  parseComparisonAssertion,
  restApiExecutor,
  webExecutor,
  webSurface,
} from "../../src/index.js";
import type { AnyExecutorFactory } from "../../src/runtime/bundle-modules.js";
import { asFactory, makeManifest, makeModules } from "../runtime/harness.js";

// Every test drives the real daemon session path. Web runs in dry-run stub
// mode, cli spawns a real node child, rest calls an in-test 127.0.0.1
// server: no external network.

const JOURNEY = (verb: string): CallAddress => ({ surface: "flow", module: "journey", verb });

const tmpDirs: string[] = [];
function artifactsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-contract-suite-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

// node -e, not a shell builtin, so the child is portable.
const CLI_HELLO = ["-e", "console.log('hello-from-cli')"];

const ladderEntrySchema = z
  .object({
    method: z.string(),
    url: z.string(),
    status: z.number(),
    statusText: z.string(),
    durationMs: z.number(),
    requestHeaders: z.record(z.string(), z.string()),
    responseHeaders: z.record(z.string(), z.string()),
    body: z.string(),
    truncated: z.boolean(),
  })
  .strict();

const checkoutDataSchema = z
  .object({
    web: z
      .object({
        status: z.literal("completed"),
        url: z.string(),
        evidence: z.array(evidenceRefSchema),
      })
      .strict(),
    cli: z
      .object({ status: z.literal("completed"), exitCode: z.number(), stdout: z.string() })
      .strict(),
    rest: z
      .object({
        status: z.literal("completed"),
        httpStatus: z.number(),
        body: z.unknown(),
        ladder: z.array(ladderEntrySchema),
      })
      .strict(),
  })
  .strict();

describe("executor contract suite (through the real daemon session)", () => {
  let server: Server;
  let handler: Handler;
  let baseUrl: string;

  beforeEach(async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    };
    server = createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function bootBuiltins(verbs: Record<string, VerbFn>) {
    return createDaemonSession({
      sessionId: "sess-contract-suite",
      manifest: makeManifest([
        { id: "web" },
        { id: "cli" },
        { id: "rest-api", config: { baseUrl } },
      ]),
      modules: makeModules(
        {
          // Widened, not behavior-cast: each factory keeps its own typed action
          // family; the bundle map stores factories at their widest shape.
          web: createWebExecutor as unknown as AnyExecutorFactory,
          cli: createCliExecutor as unknown as AnyExecutorFactory,
          "rest-api": createRestApiExecutor as unknown as AnyExecutorFactory,
        },
        { surface: "flow", module: "journey", verbs },
      ),
      artifactsDir: artifactsDir(),
    });
  }

  const checkoutVerb: VerbFn = async (ctx) => {
    const web = await ctx.dispatch(webExecutor.actions.goto("/login"));
    const cli = await ctx.dispatch(
      cliExecutor.actions.run({ command: process.execPath, args: CLI_HELLO }),
    );
    const rest = await ctx.dispatch(
      restApiExecutor.actions.call({ method: "GET", path: "/status" }),
    );
    const ladder =
      (rest.diagnostics ?? []).find((d) => d.code === "attest.rest.request-ladder")?.detail
        ?.entries ?? [];
    return {
      web: { status: web.status, url: web.raw.url, evidence: (web.evidence ?? []) as JsonValue },
      cli: { status: cli.status, exitCode: cli.raw.exitCode, stdout: cli.raw.stdout },
      rest: { status: rest.status, httpStatus: rest.raw.status, body: rest.raw.json, ladder },
    };
  };

  it("multiExecutorVerbDispatchesAllThree: one verb on one surface drives web (dry-run), cli (real child), and rest (local server) in a single envelope", async () => {
    const daemon = await bootBuiltins({ checkout: checkoutVerb });
    try {
      const envelope = await daemon.invoke(JOURNEY("checkout"));
      expect(envelope.status).toBe("completed");
      const data = checkoutDataSchema.parse(envelope.data);
      expect(data.web.url).toBe("/login");
      expect(data.web.evidence.length).toBeGreaterThan(0);
      expect(data.cli.exitCode).toBe(0);
      expect(data.cli.stdout).toContain("hello-from-cli");
      expect(data.rest.httpStatus).toBe(200);
      expect(data.rest.body).toEqual({ ok: true });
      expect(data.rest.ladder.map((e) => e.status)).toEqual([200]);
    } finally {
      await daemon.dispose();
    }
  });

  it("evidenceComposition: the composed envelope round-trips the wire and every evidence channel schema-parses strictly", async () => {
    const daemon = await bootBuiltins({ checkout: checkoutVerb });
    try {
      const envelope = await daemon.invoke(JOURNEY("checkout"));
      const overTheWire = parseRuntimeEnvelope(JSON.parse(JSON.stringify(envelope)));
      const data = checkoutDataSchema.parse(overTheWire.data);
      // The daemon aggregates the dispatched web action's refs onto the envelope
      // itself, independent of the verb echoing them into its own data.
      expect(overTheWire.evidence.length).toBeGreaterThan(0);
      for (const ref of overTheWire.evidence) {
        expect(evidenceRefSchema.parse(ref).path.startsWith("web/")).toBe(true);
      }
      for (const ref of data.web.evidence) {
        const parsed = evidenceRefSchema.parse(ref);
        expect(parsed.kind).toBe("screenshot");
        expect(parsed.path.startsWith("web/")).toBe(true);
      }
      expect(data.rest.ladder[0]?.method).toBe("GET");
      expect(data.cli.stdout).toContain("hello-from-cli");
    } finally {
      await daemon.dispose();
    }
  });

  it("diagnosticComposition: a dispatched executor's diagnostics reach the envelope's scrubbed channel without the verb copying them", async () => {
    // The rest ladder lives only in the executor's diagnostics (its evidence
    // policy is {}), so the framework must fold it onto the envelope. This verb
    // returns only the status.
    const daemon = await bootBuiltins({
      async justRest(ctx) {
        const rest = await ctx.dispatch(
          restApiExecutor.actions.call({ method: "GET", path: "/status" }),
        );
        return { httpStatus: rest.raw.status };
      },
    });
    try {
      const envelope = await daemon.invoke(JOURNEY("justRest"));
      expect(envelope.status).toBe("completed");
      expect(envelope.data).toEqual({ httpStatus: 200 });
      const ladder = envelope.diagnostics.find((d) => d.code === "attest.rest.request-ladder");
      expect(ladder).toBeDefined();
      const entries = z
        .object({ entries: z.array(ladderEntrySchema) })
        .strict()
        .parse(ladder?.detail).entries;
      expect(entries.map((e) => e.status)).toEqual([200]);
    } finally {
      await daemon.dispose();
    }
  });

  it("sessionSharedResourcesAcrossExecutors: two executor factories lease the IDENTICAL browser/subprocess pair", async () => {
    const leases: { browser: unknown; subprocess: unknown }[] = [];
    const probe = (id: string): AnyExecutorFactory =>
      asFactory((_config, resources) => {
        leases.push({
          browser: resources.require("browser"),
          subprocess: resources.require("subprocess"),
        });
        return {
          id,
          // Harness-pattern cast: TS cannot relate a concrete raw to RawOf<A>
          // through the generic signature; the shape itself is still checked.
          async execute<A extends AnyInteractionAction>(): Promise<ExecutorOutcome<RawOf<A>>> {
            return { status: "completed", raw: { probed: true } } as ExecutorOutcome<RawOf<A>>;
          },
        };
      });

    const daemon = await createDaemonSession({
      sessionId: "sess-shared-resources",
      manifest: makeManifest([{ id: "probe-a" }, { id: "probe-b" }]),
      modules: makeModules(
        { "probe-a": probe("probe-a"), "probe-b": probe("probe-b") },
        { surface: "flow", module: "journey", verbs: {} },
      ),
      artifactsDir: artifactsDir(),
    });
    try {
      expect(leases).toHaveLength(2);
      // Identity, not equality: one browser and one subprocess runner per session,
      // shared by every executor that leases it (ADR-002).
      expect(leases[0]?.browser).toBe(leases[1]?.browser);
      expect(leases[0]?.subprocess).toBe(leases[1]?.subprocess);
    } finally {
      await daemon.dispose();
    }
  });

  it("completedHttpErrorIsExecutorOk: a 404 flows as a completed envelope; the assertion layer judges pass/fail", async () => {
    handler = (_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    };
    const daemon = await bootBuiltins({
      async checkStatus(ctx) {
        const rest = await ctx.dispatch(
          restApiExecutor.actions.call({ method: "GET", path: "/missing" }),
        );
        return { executorStatus: rest.status, httpStatus: rest.raw.status, ok: rest.raw.ok };
      },
    });
    try {
      const envelope = await daemon.invoke(JOURNEY("checkStatus"));
      expect(envelope.status).toBe("completed");
      expect(envelope.data).toEqual({ executorStatus: "completed", httpStatus: 404, ok: false });
      const passes = evaluateComparison(
        envelope as unknown as JsonValue,
        parseComparisonAssertion(".data.httpStatus == 404"),
      );
      expect(passes.ok).toBe(true);
      const fails = evaluateComparison(
        envelope as unknown as JsonValue,
        parseComparisonAssertion(".data.httpStatus == 200"),
      );
      expect(fails.ok).toBe(false);
      expect(fails.reason).toContain(".data.httpStatus");
    } finally {
      await daemon.dispose();
    }
  });

  it("executorThrowBecomesFailedOutcome: an executor that throws yields a failed envelope with a structured diagnostic, not a crash", async () => {
    const brittle: AnyExecutorFactory = asFactory(() => ({
      id: "brittle",
      async execute(): Promise<never> {
        throw new Error("executor exploded mid-action");
      },
    }));
    const daemon = await createDaemonSession({
      sessionId: "sess-executor-throw",
      manifest: makeManifest([{ id: "brittle" }]),
      modules: makeModules(
        { brittle },
        {
          surface: "flow",
          module: "journey",
          verbs: {
            async detonate(ctx) {
              const outcome = await ctx.dispatch({
                executor: "brittle",
                kind: "explode",
                payload: {},
              });
              return outcome.raw;
            },
          },
        },
      ),
      artifactsDir: artifactsDir(),
    });
    try {
      const envelope = await daemon.invoke(JOURNEY("detonate"));
      expect(envelope.status).toBe("failed");
      expect(envelope.data).toBeNull();
      expect(envelope.diagnostics[0]?.code).toBe("attest.runtime.verb-threw");
      expect(envelope.diagnostics[0]?.message).toContain("executor exploded mid-action");
    } finally {
      await daemon.dispose();
    }
  });

  it("executorTimeoutOutcome: a timed-out executor action surfaces status timeout with failure-capture evidence", async () => {
    const daemon = await bootBuiltins({
      async slowAction(ctx) {
        // The dry-run timeout sentinel drives the timeout deterministically, with no
        // clock.
        const web = await ctx.dispatch(webExecutor.actions.act(WEB_DRYRUN_TIMEOUT));
        return {
          executorStatus: web.status,
          diagnosticCodes: (web.diagnostics ?? []).map((d) => d.code),
          evidence: (web.evidence ?? []) as JsonValue,
        };
      },
    });
    try {
      const envelope = await daemon.invoke(JOURNEY("slowAction"));
      // The VERB completed (it handled the outcome); the EXECUTOR timed out —
      // two different lifecycles, deliberately not conflated.
      expect(envelope.status).toBe("completed");
      const data = z
        .object({
          executorStatus: z.literal("timeout"),
          diagnosticCodes: z.array(z.string()),
          evidence: z.array(evidenceRefSchema),
        })
        .strict()
        .parse(envelope.data);
      expect(data.diagnosticCodes).toContain("attest.web.timeout");
      expect(data.evidence.map((e) => e.kind)).toEqual(["screenshot", "dom", "console"]);
    } finally {
      await daemon.dispose();
    }
  });

  it("captureOnAssertionFailure: a scenario the assertion fails still carries its captured evidence in the envelope", async () => {
    const daemon = await bootBuiltins({
      async attemptLogin(ctx) {
        const web = await ctx.dispatch(webExecutor.actions.act(WEB_DRYRUN_FAIL));
        return { ok: web.raw.success, evidence: (web.evidence ?? []) as JsonValue };
      },
    });
    try {
      const envelope = await daemon.invoke(JOURNEY("attemptLogin"));
      expect(envelope.status).toBe("completed");
      const verdict = evaluateComparison(
        envelope as unknown as JsonValue,
        parseComparisonAssertion(".data.ok == true"),
      );
      expect(verdict.ok).toBe(false);
      const data = z
        .object({ ok: z.literal(false), evidence: z.array(evidenceRefSchema) })
        .strict()
        .parse(envelope.data);
      expect(data.evidence.map((e) => e.kind)).toEqual(["screenshot", "dom", "console"]);
    } finally {
      await daemon.dispose();
    }
  });
});

describe("reverse disposal before shared-resource close", () => {
  const teardownExecutor = (id: string, log: string[]): AnyExecutorFactory =>
    asFactory((_config, resources) => {
      // Lease the pair so disposal ordering is exercised over executors that
      // genuinely borrowed the shared resources.
      resources.require("browser");
      resources.require("subprocess");
      return {
        id,
        async execute<A extends AnyInteractionAction>(): Promise<ExecutorOutcome<RawOf<A>>> {
          return { status: "completed", raw: {} } as ExecutorOutcome<RawOf<A>>;
        },
        dispose: () => {
          log.push(`dispose:${id}`);
        },
      };
    });

  it("reverseDisposalBeforeSharedClose: dispose() unwinds executors in reverse registration order, then closes the shared browser", async () => {
    const log: string[] = [];
    const daemon = await createDaemonSession({
      sessionId: "sess-disposal-order",
      manifest: makeManifest([{ id: "alpha" }, { id: "beta" }]),
      modules: makeModules(
        { alpha: teardownExecutor("alpha", log), beta: teardownExecutor("beta", log) },
        { surface: "flow", module: "journey", verbs: {} },
      ),
      artifactsDir: artifactsDir(),
      launchBrowser: async () => ({
        page: {},
        close: async () => {
          log.push("close:browser");
        },
      }),
    });

    expect(log).toEqual([]);
    await daemon.dispose();
    // beta registered last → disposed first; the shared browser closes only
    // after EVERY executor has released it.
    expect(log).toEqual(["dispose:beta", "dispose:alpha", "close:browser"]);
  });

  it("reverseDisposalOnBootFailure: a factory that throws mid-boot still unwinds the already-built executors in reverse order before the shared close", async () => {
    const log: string[] = [];
    const boom: AnyExecutorFactory = asFactory(() => {
      throw new Error("third factory refused to boot");
    });
    await expect(
      createDaemonSession({
        sessionId: "sess-boot-failure",
        manifest: makeManifest([{ id: "alpha" }, { id: "beta" }, { id: "boom" }]),
        modules: makeModules(
          {
            alpha: teardownExecutor("alpha", log),
            beta: teardownExecutor("beta", log),
            boom,
          },
          { surface: "flow", module: "journey", verbs: {} },
        ),
        artifactsDir: artifactsDir(),
        launchBrowser: async () => ({
          page: {},
          close: async () => {
            log.push("close:browser");
          },
        }),
      }),
    ).rejects.toThrow("third factory refused to boot");
    expect(log).toEqual(["dispose:beta", "dispose:alpha", "close:browser"]);
  });
});

describe("independent registration (C4 — surface != executor)", () => {
  function baseConfig(): Record<string, unknown> {
    return {
      project: {
        name: "demo",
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

  it("independentRegistration: the web EXECUTOR registers and finalizes with no web surface anywhere", async () => {
    const app = createAttestApp(baseConfig());
    app.registerExecutor(webExecutor);
    const registry = await app.finalize();
    expect(registry.executors.map((e) => e.id)).toEqual(["web"]);
    expect(registry.surfaces.size).toBe(0);
  });

  it("independentRegistration: the web SURFACE registers and finalizes with no web executor anywhere", async () => {
    const app = createAttestApp(baseConfig());
    app.registerSurface(webSurface);
    const registry = await app.finalize();
    expect([...registry.surfaces.keys()]).toEqual(["web"]);
    expect(registry.executors).toHaveLength(0);
  });

  it("dispatchIsRoutedByExecutorIdNotSurface: a driver on a non-web surface dispatches web actions; an UNREGISTERED executor id is a structured routing error", async () => {
    const daemon = await createDaemonSession({
      sessionId: "sess-independent-routing",
      manifest: makeManifest([{ id: "web" }]),
      modules: makeModules(
        { web: createWebExecutor as unknown as AnyExecutorFactory },
        {
          surface: "flow",
          module: "journey",
          verbs: {
            async browse(ctx) {
              const web = await ctx.dispatch(webExecutor.actions.goto("/home"));
              return { url: web.raw.url };
            },
            async wrongExecutor(ctx) {
              try {
                await ctx.dispatch(cliExecutor.actions.run({ command: "true" }));
                return { threw: false, code: null };
              } catch (e) {
                return {
                  threw: true,
                  code: e instanceof AttestError ? (e.diagnostics[0]?.code ?? null) : null,
                };
              }
            },
          },
        },
      ),
      artifactsDir: artifactsDir(),
    });
    try {
      const browsed = await daemon.invoke(JOURNEY("browse"));
      expect(browsed.status).toBe("completed");
      expect(browsed.data).toEqual({ url: "/home" });
      // The cli executor was never registered in this session.
      const missed = await daemon.invoke(JOURNEY("wrongExecutor"));
      expect(missed.status).toBe("completed");
      expect(missed.data).toEqual({ threw: true, code: "attest.dispatch.unknown-executor" });
    } finally {
      await daemon.dispose();
    }
  });
});
