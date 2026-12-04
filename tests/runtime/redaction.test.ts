import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { processSnapshotSchema } from "../../src/contracts/cli-process.js";
import { parseRuntimeEnvelope } from "../../src/contracts/index.js";
import { cliExecutor, createCliExecutor } from "../../src/executors/cli.js";
import {
  type BundleModules,
  type CallAddress,
  type ProjectBundleManifest,
  createDaemonSession,
} from "../../src/index.js";
import type { AnyExecutorFactory } from "../../src/runtime/bundle-modules.js";
import { pullScenarioEvidence } from "../../src/runtime/index.js";
import type { SubprocessSessionResource } from "../../src/runtime/resources.js";
import { sessionSecrets } from "../../src/runtime/session-secrets.js";
import {
  asFactory,
  makeExecutor,
  makeManifest,
  makeModules,
  makeUsageExecutor,
} from "./harness.js";

// Opaque (no `key=`, no `@`, no 3-segment JWT), so only value redaction removes it.
const SECRET = "OPAQUEVALUE9182736455";
const LEAK: CallAddress = { surface: "cli", module: "shell", verb: "leak" };

const LEAK_CODE = `process.stdout.write("out ${SECRET} out\\n");process.stderr.write("err ${SECRET} err\\n");process.exit(1);`;

function shellModules(): BundleModules {
  const factory: AnyExecutorFactory = makeExecutor("shell", async (action, resources) => {
    const sub = resources.require("subprocess") as SubprocessSessionResource;
    const code = String((action.payload as { code: string }).code);
    const result = await sub.run({ command: process.execPath, args: ["-e", code], tag: "leak" });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
  });
  return makeModules(
    { shell: factory },
    {
      surface: "cli",
      module: "shell",
      verbs: {
        async leak(ctx) {
          const outcome = await ctx.dispatch({
            executor: "shell",
            kind: "exec",
            payload: { code: LEAK_CODE },
          });
          return outcome.raw;
        },
      },
    },
  );
}

const manifest: ProjectBundleManifest = makeManifest([{ id: "shell" }]);

const tmpDirs: string[] = [];
function artifactsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "attest-redact-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("both env channels are redacted from output", () => {
  it("redactsSecretFromEnvelopeStdoutStderrAndArtifactOnFailingCommand", async () => {
    const dir = artifactsDir();
    const daemon = await createDaemonSession({
      sessionId: "sess-redact",
      manifest,
      modules: shellModules(),
      artifactsDir: dir,
      // Name only: the value is read from the session environment, the way an
      // adapter would have populated it.
      secretNames: ["FIXTURE_API_KEY"],
      resolveSecret: (name) => (name === "FIXTURE_API_KEY" ? SECRET : undefined),
    });

    const envelope = parseRuntimeEnvelope(await daemon.invoke(LEAK));

    // Exit 1 is data; the envelope status is still the infrastructure `completed`.
    expect(envelope.status).toBe("completed");
    const data = envelope.data as { stdout: string; stderr: string; exitCode: number };
    expect(data.exitCode).toBe(1);

    expect(data.stdout).not.toContain(SECRET);
    expect(data.stdout).toContain("<redacted-secret>");
    expect(data.stderr).not.toContain(SECRET);
    expect(data.stderr).toContain("<redacted-secret>");

    // The write is fire-and-forget inside the runner, so wait on the condition.
    await vi.waitFor(() => {
      expect(daemon.artifacts().length).toBeGreaterThan(0);
    });
    // Read over the daemon connection: the host is never assumed to be able
    // to open the file itself (ADR-004 decision 9).
    const artifactBytes = (
      await Promise.all(
        daemon
          .artifacts()
          .map(async (a) => new TextDecoder().decode(await daemon.readArtifact(a.id))),
      )
    ).join("\n");
    expect(artifactBytes).not.toContain(SECRET);
    expect(artifactBytes).toContain("<redacted-secret>");

    await daemon.dispose();
  });

  it("redactsSecretFromBootFailureErrorMessage: a factory that throws a secret at boot does not leak it", async () => {
    // The daemon is the only layer holding the env bindings. A boot error
    // propagates verbatim into run-report.json and stderr with no redaction
    // downstream, so the scrub belongs at the daemon boot catch.
    const throwingFactory: AnyExecutorFactory = asFactory(() => {
      throw new Error(`invalid credential: ${SECRET}`);
    });
    let caught: unknown;
    try {
      await createDaemonSession({
        sessionId: "sess-boot-leak",
        manifest,
        modules: {
          executorFactories: new Map([["shell", throwingFactory]]),
          driverModules: [],
        },
        artifactsDir: artifactsDir(),
        secretNames: ["FIXTURE_API_KEY"],
        resolveSecret: () => SECRET,
      });
    } catch (e) {
      caught = e;
    }
    const message = (caught as Error).message;
    expect(message).not.toContain(SECRET);
    expect(message).toContain("<redacted-secret>");
  });

  it("valueOnlyMaskingLeavesCredentialShapedBusinessValuesIntact: envelope data is generic JSON", async () => {
    // Credential-shaped but legitimate business data the runner asserts and
    // exports on. No secret is declared, so envelope `data` must not be
    // shape-scrubbed.
    const business = {
      email: "ada@example.com",
      redirectUrl: "https://app.test/callback?code=xyz&next=/home",
      opaqueId: "aaaaaaaaaa.bbbbbbbbbb.cccccccccc",
      note: "token=hunter2 remains",
    };
    const modules: BundleModules = makeModules(
      { echo: makeExecutor("echo", async () => ({})) },
      {
        surface: "svc",
        module: "biz",
        verbs: {
          async emit() {
            return business;
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-biz",
      manifest: makeManifest([{ id: "echo" }]),
      modules,
      artifactsDir: artifactsDir(),
      env: {},
    });

    const envelope = parseRuntimeEnvelope(
      await daemon.invoke({ surface: "svc", module: "biz", verb: "emit" }),
    );
    expect(envelope.data).toEqual(business);

    await daemon.dispose();
  });

  it("plainEnvValueDoesNotRewriteCollidingVerbResults: only the SECRET channel masks envelope data", async () => {
    // ADR-004 decision 5 invites ordinary low-entropy configuration into the
    // plain channel. Value masking is unconditional substring replacement, so
    // routing that channel into the envelope-`data` redactor would rewrite any
    // business value sharing those characters.
    const business = { tier: "pro", note: "running in test mode" };
    const modules: BundleModules = makeModules(
      { echo: makeExecutor("echo", async () => ({})) },
      {
        surface: "svc",
        module: "biz",
        verbs: {
          async emit() {
            return business;
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-plain-collision",
      manifest: makeManifest([{ id: "echo" }]),
      modules,
      artifactsDir: artifactsDir(),
      env: { NODE_ENV: "test", TIER: "pro" },
    });

    const envelope = parseRuntimeEnvelope(
      await daemon.invoke({ surface: "svc", module: "biz", verb: "emit" }),
    );
    expect(envelope.data).toEqual(business);

    await daemon.dispose();
  });

  it("plainEnvValueIsStillMaskedFromCapturedEvidence: the evidence redactor spans both channels", async () => {
    // Exempting the plain channel from envelope `data` must not exempt it from
    // what gets persisted.
    const daemon = await createDaemonSession({
      sessionId: "sess-plain-evidence",
      manifest,
      modules: shellModules(),
      artifactsDir: artifactsDir(),
      env: { FIXTURE_PLAIN: SECRET },
    });

    const envelope = parseRuntimeEnvelope(await daemon.invoke(LEAK));
    const data = envelope.data as { stdout: string; exitCode: number };
    expect(data.exitCode).toBe(1);
    // Verb results are exempt by design; asserted so a change to that is a
    // deliberate one.
    expect(data.stdout).toContain(SECRET);

    await vi.waitFor(() => {
      expect(daemon.artifacts().length).toBeGreaterThan(0);
    });
    const artifactBytes = (
      await Promise.all(
        daemon
          .artifacts()
          .map(async (a) => new TextDecoder().decode(await daemon.readArtifact(a.id))),
      )
    ).join("\n");
    expect(artifactBytes).not.toContain(SECRET);
    expect(artifactBytes).toContain("<redacted-secret>");

    await daemon.dispose();
  });

  it("secretUsedAsObjectKeyIsMaskedInEnvelopeData: keys are redacted too", async () => {
    const KEY_SECRET = "OPAQUEKEY55446633221100";
    const modules: BundleModules = makeModules(
      { echo: makeExecutor("echo", async () => ({})) },
      {
        surface: "svc",
        module: "biz",
        verbs: {
          async emit() {
            return { [KEY_SECRET]: true, nested: { [KEY_SECRET]: "v" }, inValue: KEY_SECRET };
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-keysecret",
      manifest: makeManifest([{ id: "echo" }]),
      modules,
      artifactsDir: artifactsDir(),
      // The secret-name channel is the one that masks envelope data at all.
      secretNames: ["API_KEY"],
      resolveSecret: (name) => (name === "API_KEY" ? KEY_SECRET : undefined),
    });

    const envelope = parseRuntimeEnvelope(
      await daemon.invoke({ surface: "svc", module: "biz", verb: "emit" }),
    );
    const serialized = JSON.stringify(envelope.data);
    expect(serialized).not.toContain(KEY_SECRET);
    const data = envelope.data as Record<string, unknown>;
    expect(data["<redacted-secret>"]).toBe(true);
    expect((data.nested as Record<string, unknown>)["<redacted-secret>"]).toBe("v");
    expect(data.inValue).toBe("<redacted-secret>");

    await daemon.dispose();
  });

  it("negativeControlSecretLeaksWithoutBinding: redaction is load-bearing", async () => {
    // Negative control: the secret is not declared as an env binding, so nothing
    // masks the opaque value.
    const daemon = await createDaemonSession({
      sessionId: "sess-noredact",
      manifest,
      modules: shellModules(),
      artifactsDir: artifactsDir(),
      env: {},
      // This control only inspects envelope data; suppress on-disk logs so the
      // fire-and-forget write can't race afterEach cleanup with a benign ENOENT.
      diagnosticsEnabled: false,
    });

    const envelope = parseRuntimeEnvelope(await daemon.invoke(LEAK));
    const data = envelope.data as { stdout: string; stderr: string };
    expect(data.stdout).toContain(SECRET);
    expect(data.stderr).toContain(SECRET);

    await daemon.dispose();
  });
});

describe("credential-SHAPE scrubbing on captured evidence (redaction layer 2)", () => {
  // Not a declared env binding, so only the generic shape scrubber can remove it.
  const SHAPE_TOKEN = "AbCdEf1234567890xyz";
  const SHAPE_CODE = `process.stdout.write("Authorization: Bearer ${SHAPE_TOKEN}\\n");`;

  it.each(["run", "start"] as const)(
    "redacts JSON set-cookie headers from collected CLI %s evidence",
    async (kind) => {
      const headersSchema = z.strictObject({
        "set-cookie": z.string(),
        "SeT-CoOkIe": z.string(),
        "content-type": z.string(),
      });
      // Issued inside the child, so neither env bindings nor command arguments
      // can teach the daemon this value; only header-shape redaction protects it.
      const command = {
        command: process.execPath,
        args: [
          "-e",
          `const cookie = 'sid=opaqueSutSession' + require('node:crypto').randomBytes(8).toString('hex') + '; HttpOnly; Secure';
const headers = JSON.stringify({ 'set-cookie': cookie, 'SeT-CoOkIe': cookie, 'content-type': 'application/json' });
console.log(headers);
console.error(headers);`,
        ],
      };
      const daemon = await createDaemonSession({
        sessionId: "sess-cookie",
        manifest: makeManifest([{ id: "cli" }]),
        modules: makeModules(
          { cli: asFactory(createCliExecutor) },
          {
            surface: "cli",
            module: "shell",
            verbs: {
              async leak(ctx) {
                if (kind === "run") {
                  const result = await ctx.dispatch(cliExecutor.actions.run(command));
                  return { stdout: result.raw.stdout, stderr: result.raw.stderr };
                }
                const started = await ctx.dispatch(cliExecutor.actions.start(command));
                const result = await ctx.dispatch(
                  cliExecutor.actions.waitForExit({ handle: started.raw.handle as string }),
                );
                return { stdout: result.raw.stdout, stderr: result.raw.stderr };
              },
            },
          },
        ),
        artifactsDir: artifactsDir(),
        env: {},
        diagnosticsEnabled: true,
      });
      try {
        const envelope = parseRuntimeEnvelope(await daemon.invoke(LEAK));
        expect(envelope.status).toBe("completed");
        const data = z
          .strictObject({ stdout: z.string(), stderr: z.string() })
          .parse(envelope.data);
        const emitted = headersSchema.parse(JSON.parse(data.stdout));
        expect(emitted["set-cookie"]).toMatch(
          /^sid=opaqueSutSession[0-9a-f]{16}; HttpOnly; Secure$/,
        );
        expect(data.stderr).toBe(data.stdout);
        expect((await daemon.prepareForCollection()).diagnostics).toEqual([]);

        const runsRoot = artifactsDir();
        const collected = await pullScenarioEvidence({
          source: {
            sessionArtifacts: () => daemon.artifacts(),
            readSessionArtifact: (_sessionId, id) => daemon.readArtifact(id),
          },
          runsRoot,
          runId: "run-cookie",
          scenarioInstanceId: "scenario-cookie",
          sessions: new Map([["tester", "sess-cookie"]]),
        });
        expect(collected.diagnostics).toEqual([]);
        const artifacts = daemon.artifacts();
        expect(artifacts.length).toBeGreaterThan(0);
        expect(collected.landed.get("tester")).toEqual(new Set(artifacts.map((a) => a.id)));
        let capturedStreams = 0;
        for (const artifact of artifacts) {
          const content = readFileSync(
            join(runsRoot, "run-cookie", "scenarios", "scenario-cookie", "tester", artifact.id),
            "utf8",
          );
          let streams: string[];
          if (kind === "run") {
            expect(artifact.kind).toBe("subproc-log");
            expect(content).not.toContain(emitted["set-cookie"]);
            streams = content.split(/--- (?:stdout|stderr) ---\n/).slice(1);
            expect(streams).toHaveLength(2);
          } else {
            expect(artifact.kind).toBe("subproc");
            const snapshot = processSnapshotSchema.parse(JSON.parse(content));
            streams = [snapshot.stdout, snapshot.stderr];
            if (snapshot.completion) {
              expect(snapshot.completion.exitCode).toBe(0);
              streams.push(snapshot.completion.stdout, snapshot.completion.stderr);
            }
          }
          for (const stream of streams.filter((s) => s.trim())) {
            expect(headersSchema.parse(JSON.parse(stream))).toEqual({
              "set-cookie": "<redacted>",
              "SeT-CoOkIe": "<redacted>",
              "content-type": "application/json",
            });
            capturedStreams++;
          }
        }
        expect(capturedStreams).toBeGreaterThanOrEqual(2);
      } finally {
        await daemon.dispose();
      }
    },
  );

  it("bearerTokenIsShapeScrubbedFromArtifactButSurvivesInValueOnlyEnvelopeData", async () => {
    const modules: BundleModules = makeModules(
      {
        shell: makeExecutor("shell", async (action, resources) => {
          const sub = resources.require("subprocess") as SubprocessSessionResource;
          const code = String((action.payload as { code: string }).code);
          const result = await sub.run({
            command: process.execPath,
            args: ["-e", code],
            tag: "shape",
          });
          return { stdout: result.stdout };
        }),
      },
      {
        surface: "cli",
        module: "shell",
        verbs: {
          async leak(ctx) {
            const outcome = await ctx.dispatch({
              executor: "shell",
              kind: "exec",
              payload: { code: SHAPE_CODE },
            });
            return outcome.raw;
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-shape",
      manifest,
      modules,
      artifactsDir: artifactsDir(),
      env: {},
    });

    const envelope = parseRuntimeEnvelope(await daemon.invoke(LEAK));
    const data = envelope.data as { stdout: string };
    // Envelope data is value-only redacted: with no binding the shape
    // scrubber is not applied, so a credential-shaped business value survives.
    expect(data.stdout).toContain(SHAPE_TOKEN);

    await vi.waitFor(() => {
      expect(daemon.artifacts().length).toBeGreaterThan(0);
    });
    const bytes = (
      await Promise.all(
        daemon
          .artifacts()
          .map(async (a) => new TextDecoder().decode(await daemon.readArtifact(a.id))),
      )
    ).join("\n");
    expect(bytes).not.toContain(SHAPE_TOKEN);
    expect(bytes).toContain("<redacted-auth>");

    await daemon.dispose();
  });
});

describe("diagnostics kill switch suppresses on-disk artifacts (ADR-002, finding .5)", () => {
  it("diagnosticsDisabledWritesNoArtifactWhileDefaultDoes", async () => {
    // diagnosticsEnabled:false maps to the runner's suppressLogs, so
    // writeLogFile is never scheduled.
    const offDir = artifactsDir();
    const off = await createDaemonSession({
      sessionId: "sess-killswitch-off",
      manifest,
      modules: shellModules(),
      artifactsDir: offDir,
      secretNames: ["FIXTURE_API_KEY"],
      resolveSecret: () => SECRET,
      diagnosticsEnabled: false,
    });
    parseRuntimeEnvelope(await off.invoke(LEAK));
    // Assert emptiness only after dispose, the flush barrier. Artifact
    // registration is async, so an immediate off.artifacts() check would pass
    // vacuously.
    await off.dispose();
    expect(off.artifacts()).toEqual([]);
    expect(existsSync(join(offDir, "subproc"))).toBe(false);

    const on = await createDaemonSession({
      sessionId: "sess-killswitch-on",
      manifest,
      modules: shellModules(),
      artifactsDir: artifactsDir(),
      secretNames: ["FIXTURE_API_KEY"],
      resolveSecret: () => SECRET,
    });
    parseRuntimeEnvelope(await on.invoke(LEAK));
    await vi.waitFor(() => {
      expect(on.artifacts().length).toBeGreaterThan(0);
    });
    await on.dispose();
  });
});

describe("LLM usage records are redacted like every other envelope field", () => {
  it("masksASecretPastedIntoTheModelId", async () => {
    // The model id is the one free-text field a usage record carries, and it
    // comes from project config a human edits, where an API key gets pasted by
    // mistake.
    const MODEL_SECRET = "OPAQUEMODELSECRET99887766";
    const spent = {
      promptTokens: 10,
      completionTokens: 2,
      reasoningTokens: 0,
      cachedInputTokens: 0,
      inferenceTimeMs: 5,
      model: `anthropic/${MODEL_SECRET}`,
    };
    const modules: BundleModules = makeModules(
      {
        web: makeUsageExecutor("web", [[spent]], {
          llm: { prompt: "Read heading", provider: MODEL_SECRET, model: spent.model },
        }),
      },
      {
        surface: "svc",
        module: "biz",
        verbs: {
          async emit(ctx) {
            await ctx.dispatch({ executor: "web", kind: "act", payload: {} } as never);
            return { ok: true };
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-usage-secret",
      manifest: makeManifest([{ id: "web" }]),
      modules,
      artifactsDir: artifactsDir(),
      secretNames: ["API_KEY"],
      resolveSecret: (name) => (name === "API_KEY" ? MODEL_SECRET : undefined),
    });

    const envelope = parseRuntimeEnvelope(
      await daemon.invoke({ surface: "svc", module: "biz", verb: "emit" }),
    );
    expect(envelope.llm[0]?.model).toBe("anthropic/<redacted-secret>");
    expect(envelope.subActions[0]?.llm?.provider).toBe("<redacted-secret>");
    expect(envelope.subActions[0]?.llm?.model).toBe("anthropic/<redacted-secret>");
    expect(envelope.llm[0]?.promptTokens).toBe(10);

    await daemon.dispose();
  });
});

describe("run map page facts reach the envelope redacted", () => {
  it.each([
    ["/reset/rose%2FQuartz!x", "/reset/%3Credacted-secret%3E"],
    ["/reset/rose%2fQuartz!x", "/reset/%3Credacted-secret%3E"],
    ["/reset/rose%252FQuartz!x", "/reset/%3Credacted-secret%3E"],
    ["/reset/%72ose%2FQuartz!x", "/reset/%3Credacted-secret%3E"],
    ["/reset/%E0%A4%A", "/reset/%3Credacted%3E"],
    ["/public/hello%20world/:id", "/public/hello%20world/:id"],
  ])("scrubs encoded route secrets in %s", async (route, expectedRoute) => {
    const modules = makeModules(
      {
        web: makeUsageExecutor("web", [[]], {
          label: "Open page",
          page: {
            route,
            title: "Reset",
            viewport: { width: 1280, height: 800 },
            alert: false,
            structHash: "0123456789abcdef",
          },
        }),
      },
      {
        surface: "svc",
        module: "biz",
        verbs: {
          async open(ctx) {
            await ctx.dispatch({ executor: "web", kind: "goto", payload: {} } as never);
            return { ok: true };
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-encoded-route",
      manifest: makeManifest([{ id: "web" }]),
      modules,
      artifactsDir: artifactsDir(),
      secretNames: ["CODE"],
      resolveSecret: () => "rose/Quartz!x",
    });
    try {
      const envelope = parseRuntimeEnvelope(
        await daemon.invoke({ surface: "svc", module: "biz", verb: "open" }),
      );
      expect(envelope.subActions[0]?.page?.route).toBe(expectedRoute);
    } finally {
      await daemon.dispose();
    }
  });

  it("carriesPageFactsThroughDispatchWithTheTitleRedacted", async () => {
    // The title is page prose: a value the app echoes into document.title
    // (a token on a "your code is …" page) is a value like any label.
    const TITLE_SECRET = "OPAQUETITLESECRET55443322";
    const modules: BundleModules = makeModules(
      {
        web: makeUsageExecutor("web", [[]], {
          label: "Open the code page",
          page: {
            route: "/verify/:id",
            title: `Your code ${TITLE_SECRET}`,
            viewport: { width: 1280, height: 800 },
            alert: true,
            structHash: "0123456789abcdef",
          },
        }),
      },
      {
        surface: "svc",
        module: "biz",
        verbs: {
          async open(ctx) {
            await ctx.dispatch({ executor: "web", kind: "goto", payload: {} } as never);
            return { ok: true };
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-page-facts",
      manifest: makeManifest([{ id: "web" }]),
      modules,
      artifactsDir: artifactsDir(),
      secretNames: ["CODE"],
      resolveSecret: (name) => (name === "CODE" ? TITLE_SECRET : undefined),
    });

    const envelope = parseRuntimeEnvelope(
      await daemon.invoke({ surface: "svc", module: "biz", verb: "open" }),
    );
    expect(envelope.subActions[0]?.page).toEqual({
      route: "/verify/:id",
      title: "Your code <redacted-secret>",
      viewport: { width: 1280, height: 800 },
      alert: true,
      structHash: "0123456789abcdef",
    });

    await daemon.dispose();
  });

  it("carriesHighlightCountsThroughDispatchWithTheSelectorRedacted", async () => {
    // An attribute selector quotes its value verbatim, and a driver can build
    // one from a test value: `[data-code="…"]` is a value like any label.
    const CODE_SECRET = "OPAQUESELECTORSECRET11223344";
    // `CSS.escape` writes a leading digit as `\31 `; a plain match never sees it.
    const DIGIT_SECRET = "1OPAQUEDIGITSECRET55667788";
    // A secret holding a literal backslash: decoding rewrites it, so the
    // as-written form must be masked before any decoded form is kept.
    const SLASH_SECRET = "ALPHA\\qOMEGA99887766";
    const modules: BundleModules = makeModules(
      {
        web: makeUsageExecutor("web", [[]], {
          label: "Read the room",
          highlight: [
            { selector: `[data-code="${CODE_SECRET}"]`, matched: 1 },
            { selector: '[data-pin="\\31 OPAQUEDIGITSECRET55667788"]', matched: 1 },
            { selector: '[data-pin="\\4F PAQUESELECTORSECRET11223344"]', matched: 0 },
            { selector: `[data-a="${SLASH_SECRET}"][data-b="${CODE_SECRET}"]`, matched: 1 },
            { selector: '[data-a="\\31 x"]', matched: 0 },
            { selector: "#agents", matched: 0 },
          ],
        }),
      },
      {
        surface: "svc",
        module: "biz",
        verbs: {
          async read(ctx) {
            await ctx.dispatch({ executor: "web", kind: "inspect", payload: {} } as never);
            return { ok: true };
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-highlight",
      manifest: makeManifest([{ id: "web" }]),
      modules,
      artifactsDir: artifactsDir(),
      secretNames: ["CODE", "PIN", "SLASH"],
      resolveSecret: (name) =>
        ({ CODE: CODE_SECRET, PIN: DIGIT_SECRET, SLASH: SLASH_SECRET })[name],
    });
    try {
      const envelope = parseRuntimeEnvelope(
        await daemon.invoke({ surface: "svc", module: "biz", verb: "read" }),
      );
      expect(envelope.subActions[0]?.highlight).toEqual([
        { selector: '[data-code="<redacted-secret>"]', matched: 1 },
        { selector: '[data-pin="<redacted-secret>"]', matched: 1 },
        { selector: '[data-pin="<redacted-secret>"]', matched: 0 },
        { selector: '[data-a="<redacted-secret>"][data-b="<redacted-secret>"]', matched: 1 },
        // A selector holding no secret keeps the escapes it was written with.
        { selector: '[data-a="\\31 x"]', matched: 0 },
        { selector: "#agents", matched: 0 },
      ]);
    } finally {
      await daemon.dispose();
    }
  });

  it("masksATerminalRouteAsOneCommandLineNotAsPathSegments", async () => {
    // A terminal's route is its command line. Read as a URL path, a `%` that
    // is not an escape (a printf format) fails decoding and the whole segment
    // becomes a marker; read whole, the command stays as typed, secret masked.
    const modules: BundleModules = makeModules(
      {
        screen: makeUsageExecutor("screen", [[]], {
          label: "Terminal: acme login",
          page: {
            surface: "tui",
            route: "acme login --token rose/Quartz!x --format %s",
            title: "Signed in",
            viewport: { width: 100, height: 30 },
            alert: false,
            structHash: "0123456789abcdef",
          },
        }),
      },
      {
        surface: "cli",
        module: "acme",
        verbs: {
          async login(ctx) {
            await ctx.dispatch({ executor: "screen", kind: "capture", payload: {} } as never);
            return { ok: true };
          },
        },
      },
    );
    const daemon = await createDaemonSession({
      sessionId: "sess-tui-route",
      manifest: makeManifest([{ id: "screen" }]),
      modules,
      artifactsDir: artifactsDir(),
      secretNames: ["CODE"],
      resolveSecret: () => "rose/Quartz!x",
    });
    try {
      const envelope = parseRuntimeEnvelope(
        await daemon.invoke({ surface: "cli", module: "acme", verb: "login" }),
      );
      expect(envelope.subActions[0]?.page?.route).toBe(
        "acme login --token <redacted-secret> --format %s",
      );
    } finally {
      await daemon.dispose();
    }
  });
});

it("aVerbResultNumberEqualToALearnedSecretIsMaskedWhole", async () => {
  // A sensitive read taught the session a numeric credential; the verb returns it
  // as a JSON number. Only an exact match is masked: a business value holding
  // the same digits, or a short count, stays a number.
  const modules = makeModules(
    {
      pin: asFactory((_config, resources) => ({
        id: "pin",
        async execute() {
          // "1" too: a sensitive answer's short string must not mask a small reference.
          sessionSecrets(resources).add(["48291736", "1"]);
          return {
            status: "completed",
            raw: {},
            diagnostics: [
              { severity: "info", code: "x.pin", message: "read", detail: { pin: 48291736, n: 1 } },
            ],
          } as never;
        },
      })),
    },
    {
      surface: "svc",
      module: "acct",
      verbs: {
        async read(ctx) {
          await ctx.dispatch({ executor: "pin", kind: "learn", payload: {} });
          return { pin: 48291736, near: 482917360, count: 3, ref: 1, text: "pin 48291736" };
        },
      },
    },
  );
  const daemon = await createDaemonSession({
    sessionId: "sess-numeric-secret",
    manifest: makeManifest([{ id: "pin" }]),
    modules,
    artifactsDir: artifactsDir(),
  });
  try {
    const envelope = parseRuntimeEnvelope(
      await daemon.invoke({ surface: "svc", module: "acct", verb: "read" }),
    );
    expect(
      z
        .strictObject({
          pin: z.string(),
          near: z.number(),
          count: z.number(),
          ref: z.number(),
          text: z.string(),
        })
        .parse(envelope.data),
    ).toEqual({
      pin: "<redacted-secret>",
      near: 482917360,
      count: 3,
      ref: 1,
      text: "pin <redacted-secret>",
    });
    expect(envelope.diagnostics.find((d) => d.code === "x.pin")?.detail).toEqual({
      pin: "<redacted-secret>",
      n: 1,
    });
  } finally {
    await daemon.dispose();
  }
});
