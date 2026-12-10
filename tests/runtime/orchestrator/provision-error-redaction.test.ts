// Nothing reachable from a redacted error may contain the secret: message,
// stack, or any link of the cause chain.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { offense } from "../../../src/app/index.js";
import { parseRuntimeEnvelope } from "../../../src/contracts/index.js";
import { runtimeEnvelopeSchema } from "../../../src/contracts/runtime-envelope.js";
import type { DaemonClient, Diagnostic } from "../../../src/index.js";
import { AttestError, redactAdapterError, withRedactedInvokeErrors } from "../../../src/index.js";
import {
  isRetryableBootFailure,
  retryableBootFailure,
} from "../../../src/runtime/orchestrator/provider.js";
import { FakeDaemonClient } from "./fake-provider.js";

// Opaque: matches no generic credential shape, so only VALUE masking removes it.
// A shape-matching token would let the scrubber pass these tests for free.
const SECRET = "OPAQUEADAPTERSECRET1122334455";

/** `name` is included because `String(error)` prints it first. */
function reachableStrings(error: unknown, depth = 0): string[] {
  if (depth > 12 || !(error instanceof Error)) {
    return error === undefined || error === null ? [] : [String(error)];
  }
  return [
    error.name,
    error.message,
    error.stack ?? "",
    String(error),
    ...reachableStrings((error as Error & { cause?: unknown }).cause, depth + 1),
  ];
}

describe("redactAdapterError leaves no unmasked secret anywhere on the error", () => {
  it("nestedCauseChainIsRedactedNotAttachedRaw: the secret survives in no link of the chain", () => {
    const root = new Error(`connect ECONNREFUSED using token ${SECRET}`);
    const middle = new Error(`session daemon failed to boot (token ${SECRET})`, { cause: root });
    const top = new Error("provision failed", { cause: middle });

    const redacted = redactAdapterError(top, [SECRET]);

    for (const text of reachableStrings(redacted)) {
      expect(text).not.toContain(SECRET);
    }
    // The chain is still there and still diagnostic: a fix that just dropped
    // `cause` would pass the leak assertion above and fail this one.
    const chain = reachableStrings(redacted).join("\n");
    expect(chain).toContain("ECONNREFUSED");
    expect(chain).toContain("<redacted-secret>");
  });

  it("causeChainCarriesNoUnknownPropertiesForwardEither: a leak parked on a custom field is not copied", () => {
    // A spawn failure carries the command line on `stderr`-style fields, so the
    // rebuilt chain carries name, message and stack and nothing else.
    class SpawnError extends Error {
      readonly stderr: string;
      constructor(message: string, stderr: string) {
        super(message);
        this.name = "SpawnError";
        this.stderr = stderr;
      }
    }
    const root = new SpawnError("shuru run failed", `--secret TOKEN=${SECRET}`);
    const redacted = redactAdapterError(new Error("provision failed", { cause: root }), [SECRET]);

    const cause = (redacted as Error & { cause?: unknown }).cause as Error & { stderr?: string };
    expect(cause).toBeInstanceOf(Error);
    expect(cause.stderr).toBeUndefined();
    expect(cause.name).toBe("SpawnError");
    expect(JSON.stringify({ ...cause, message: cause.message, stack: cause.stack })).not.toContain(
      SECRET,
    );
  });

  it("aSecretParkedOnTheCauseNameIsMaskedLikeEveryOtherReachableString", () => {
    // `name` is an ordinary writable string, and `String(error)` prints it first.
    const root = new Error("upstream rejected the request");
    root.name = `AuthError(${SECRET})`;

    const redacted = redactAdapterError(new Error("provision failed", { cause: root }), [SECRET]);

    const cause = (redacted as Error & { cause?: unknown }).cause as Error;
    expect(cause.name).not.toContain(SECRET);
    expect(cause.name).toContain("<redacted-secret>");
    for (const text of reachableStrings(redacted)) expect(text).not.toContain(SECRET);
  });

  it("aCyclicCauseChainTerminates: a self-referencing chain does not hang the redactor", () => {
    const a = new Error(`boot failed ${SECRET}`) as Error & { cause?: unknown };
    const b = new Error("wrapper", { cause: a });
    a.cause = b;

    const redacted = redactAdapterError(b, [SECRET]);
    for (const text of reachableStrings(redacted)) expect(text).not.toContain(SECRET);
  });
});

describe("redactAdapterError carries the boot-retry mark and nothing new", () => {
  it("aBootFailureStaysRetryableThroughRedaction_withItsMessageStillMasked", () => {
    // Every adapter throw passes through here, so a mark dropped here is a
    // retry the orchestrator never sees.
    const thrown = retryableBootFailure(new Error(`the session VM exited; token ${SECRET}`));

    const redacted = redactAdapterError(thrown, [SECRET]);

    expect(isRetryableBootFailure(redacted)).toBe(true);
    for (const text of reachableStrings(redacted)) expect(text).not.toContain(SECRET);
  });

  it("anUnmarkedThrowLeavesRedactionUnmarked_evenWithAnSdksBooleanRetryable", () => {
    const refusal = redactAdapterError(new Error("checkpoint is not built"), []);
    const sdk = redactAdapterError(
      Object.assign(new Error("ThrottlingException"), { retryable: true }),
      [],
    );

    expect(isRetryableBootFailure(refusal)).toBe(false);
    expect(isRetryableBootFailure(sdk)).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe("withRedactedInvokeErrors puts the client's rejections on the provision footing", () => {
  /** Every member other than invoke records that the wrapper delegates rather
   *  than reimplementing the session handle. */
  function stubClient(thrown: unknown): DaemonClient & { disposeCount: number } {
    return {
      sessionId: "sess-1",
      disposeCount: 0,
      health: () => ({
        sessionId: "sess-1",
        status: "ok",
        executorCount: 1,
        verbCount: 2,
        browser: { mode: "simulated" },
      }),
      inventory: () => [],
      artifacts: () => [],
      readArtifact: async () => new Uint8Array(),
      invoke: async () => {
        throw thrown;
      },
      async prepareForCollection() {
        return { diagnostics: [] };
      },
      async dispose() {
        this.disposeCount += 1;
      },
    };
  }

  function readFailingClient(thrown: unknown): DaemonClient {
    return {
      ...stubClient(new Error("unused")),
      readArtifact: async () => {
        throw thrown;
      },
    };
  }

  const ADDRESS = { surface: "web", module: "home", verb: "load" } as const;

  it("invokeRejectionIsMaskedWithoutLosingTheDiagnostic", async () => {
    const wrapped = withRedactedInvokeErrors(
      stubClient(new Error(`guest connection reset; last stderr: token ${SECRET}`)),
      [SECRET],
    );

    const rejection = await wrapped.invoke(ADDRESS).then(
      () => undefined,
      (e: unknown) => e,
    );

    for (const text of reachableStrings(rejection)) expect(text).not.toContain(SECRET);
    expect((rejection as Error).message).toContain("guest connection reset");
  });

  it("everyOtherMemberDelegatesToTheWrappedClient: the wrapper is not a second session handle", async () => {
    const inner = stubClient(new Error("unused"));
    const wrapped = withRedactedInvokeErrors(inner, []);

    expect(wrapped.sessionId).toBe("sess-1");
    expect(wrapped.health().executorCount).toBe(1);
    await wrapped.dispose();
    expect(inner.disposeCount).toBe(1);
  });

  it("aClientWithNoLiveViewIsNotGivenOneByBeingWrapped", async () => {
    // A wrapper that always defined `openScreencast` would make every backend
    // claim a live view, including one whose sessions have no browser.
    const wrapped = withRedactedInvokeErrors(stubClient(new Error("unused")), []);
    expect(wrapped.openScreencast).toBeUndefined();
    expect("openScreencast" in wrapped).toBe(false);
  });

  it("aClientWithALiveViewKeepsItAndCallsItOnItsOwnInstance", async () => {
    // Forwarded bound: the shipped adapter's implementation reads its own
    // instance state, and the wrapper has none of it.
    const inner = {
      ...stubClient(new Error("unused")),
      baseUrl: "http://session.invalid",
      opens: [] as string[],
      async openScreencast(signal: AbortSignal): Promise<AsyncIterable<never> | null> {
        this.opens.push(`${String(this.baseUrl)}|${signal.aborted ? "aborted" : "live"}`);
        return null;
      },
    };
    const wrapped = withRedactedInvokeErrors(inner, [SECRET]);

    expect(wrapped.openScreencast).toBeDefined();
    // `null` is the adapter's own "nothing to watch" answer, not an absence of
    // the capability.
    expect(await wrapped.openScreencast?.(new AbortController().signal)).toBeNull();
    expect(inner.opens).toEqual(["http://session.invalid|live"]);
  });

  // -------------------------------------------------------------------------

  it("artifactReadRejectionIsMaskedOnEveryReachableString", async () => {
    const wrapped = withRedactedInvokeErrors(
      readFailingClient(new Error(`the session could not serve "web/001.png": auth ${SECRET}`)),
      [SECRET],
    );

    const rejection = await wrapped.readArtifact("web/001.png").then(
      () => undefined,
      (e: unknown) => e,
    );

    for (const text of reachableStrings(rejection)) expect(text).not.toContain(SECRET);
    expect((rejection as Error).message).toContain("could not serve");
  });

  it("aStructuredArtifactFaultKeepsItsCodeSoTheSinkCanStillClassifyIt", async () => {
    // The evidence sink matches the last segment of each structured `code`
    // against its never-retry table, so redaction must keep the code. The
    // `detail` bag is masked along with the message.
    const fault = AttestError.of(
      offense("attest.backend.acme.unknown-artifact", `no artifact; tried ${SECRET}`, "sess-1", {
        guestResponse: `{"error":"denied for ${SECRET}"}`,
      }),
    );
    const wrapped = withRedactedInvokeErrors(readFailingClient(fault), [SECRET]);

    const rejection = (await wrapped.readArtifact("web/001.png").then(
      () => undefined,
      (e: unknown) => e,
    )) as Error & { diagnostics?: Diagnostic[] };

    expect(rejection.diagnostics?.[0]?.code).toBe("attest.backend.acme.unknown-artifact");
    expect(rejection.diagnostics?.[0]?.message).toContain("<redacted-secret>");
    for (const text of reachableStrings(rejection)) expect(text).not.toContain(SECRET);
    expect(JSON.stringify(rejection.diagnostics)).not.toContain(SECRET);
    // The offender holds no secret and survives masking.
    expect(rejection.diagnostics?.[0]?.detail?.offender).toBe("sess-1");
  });
});

describe("withRedactedInvokeErrors masks a secret used as a diagnostic detail key", () => {
  it("inAStructuredArtifactReadFault", async () => {
    const fault = AttestError.of(
      offense("attest.backend.acme.unknown-artifact", "no artifact", "sess-1", {
        [SECRET]: "echoed as a key",
      }),
    );
    const client = new FakeDaemonClient("sess-1");
    client.readArtifact = async () => {
      throw fault;
    };
    const rejection = (await withRedactedInvokeErrors(client, [SECRET])
      .readArtifact("x")
      .then(
        () => undefined,
        (e: unknown) => e,
      )) as Error & { diagnostics?: Diagnostic[] };
    expect(Object.keys(rejection.diagnostics?.[0]?.detail ?? {})).toContain("<redacted-secret>");
    expect(Object.keys(rejection.diagnostics?.[0]?.detail ?? {})).not.toContain(SECRET);
  });

  it("inCollectionDiagnostics", async () => {
    const client = new FakeDaemonClient("sess-2");
    client.prepareImpl = async () => ({
      diagnostics: [
        { severity: "warning", code: "x.collect", message: "kept", detail: { [SECRET]: "v" } },
      ],
    });
    const { diagnostics } = await withRedactedInvokeErrors(client, [SECRET]).prepareForCollection();
    expect(diagnostics).toEqual([
      {
        severity: "warning",
        code: "x.collect",
        message: "kept",
        detail: { "<redacted-secret>": "v" },
      },
    ]);
  });
});

describe("withRedactedInvokeErrors masks a bound host's echo of the real secret", () => {
  // The guest only ever held a placeholder; the backend sent the real value to
  // the bound host, which echoed it back into a successful result and evidence.
  const ADDRESS = { surface: "rest", module: "debug", verb: "echo" } as const;
  // A quote and a backslash: escaped wherever JSON carries it.
  const QUOTED = 'OPAQUE"QUOTED\\SECRET5566';
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);

  function echoingClient(): FakeDaemonClient {
    const client = new FakeDaemonClient("sess-echo", [
      { id: "log", kind: "subproc-log", name: "subproc/001.log", bytes: 1 },
      { id: "net", kind: "web-network", name: "web/network.jsonl", bytes: 1 },
      { id: "proc", kind: "subproc-process", name: "subproc/process-001.json", bytes: 1 },
      { id: "png", kind: "web-screenshot", name: "web/001.png", bytes: 1 },
    ]);
    client.setArtifactContent("log", `GET /debug -> Authorization: Token ${SECRET}\n`);
    client.setArtifactContent(
      "net",
      `${JSON.stringify({ url: "/debug", [SECRET]: `echo ${SECRET}` })}\n`,
    );
    client.setArtifactContent("proc", JSON.stringify({ stdout: `token ${QUOTED}\n` }, null, 2));
    client.setArtifactBytes("png", PNG);
    client.invokeImpl = async () =>
      parseRuntimeEnvelope({
        version: 1,
        status: "completed",
        data: { echoed: `Token ${SECRET}`, [SECRET]: [{ header: SECRET }] },
        diagnostics: [{ severity: "info", code: "x.echo", message: `saw ${SECRET}` }],
        evidence: [{ kind: "log", path: "subproc/001.log", label: `log of ${SECRET}` }],
        llm: [],
        timing: { startedAt: new Date(0).toISOString(), durationMs: 1 },
      });
    return client;
  }

  it("aSuccessfulEnvelopeCarriesNoResolvedSecretAndKeepsItsProtocolFields", async () => {
    // "complete" is a secret too: masking must not touch `status: "completed"`.
    const envelope = runtimeEnvelopeSchema.parse(
      JSON.parse(
        JSON.stringify(
          await withRedactedInvokeErrors(echoingClient(), [SECRET, "complete"]).invoke(ADDRESS),
        ),
      ),
    );
    expect(envelope).toEqual({
      version: 1,
      status: "completed",
      data: {
        echoed: "Token <redacted-secret>",
        "<redacted-secret>": [{ header: "<redacted-secret>" }],
      },
      diagnostics: [{ severity: "info", code: "x.echo", message: "saw <redacted-secret>" }],
      evidence: [{ kind: "log", path: "subproc/001.log", label: "log of <redacted-secret>" }],
      llm: [],
      subActions: [],
      timing: { startedAt: new Date(0).toISOString(), durationMs: 1 },
    });
  });

  it("anEscapedEchoInsideATextFieldOrMalformedJsonIsMasked", async () => {
    // A REST ladder body is JSON text kept as a string: the credential sits in it
    // escaped. So does a JSON artifact cut short, which no parser accepts.
    const client = new FakeDaemonClient("sess-esc", [
      { id: "cut", kind: "subproc-process", name: "subproc/process-002.json", bytes: 1 },
      { id: "cutl", kind: "web-network", name: "web/network.jsonl", bytes: 1 },
    ]);
    client.setArtifactContent("cut", JSON.stringify({ stdout: QUOTED }).slice(0, -1));
    client.setArtifactContent("cutl", `${JSON.stringify({ note: QUOTED }).slice(0, -2)}\n`);
    client.invokeImpl = async () =>
      parseRuntimeEnvelope({
        version: 1,
        status: "completed",
        data: { body: JSON.stringify({ echo: QUOTED }) },
        diagnostics: [],
        evidence: [],
        llm: [],
        timing: { startedAt: new Date(0).toISOString(), durationMs: 1 },
      });
    const wrapped = withRedactedInvokeErrors(client, [QUOTED]);
    const envelope = runtimeEnvelopeSchema.parse(
      JSON.parse(JSON.stringify(await wrapped.invoke(ADDRESS))),
    );
    const data = z.strictObject({ body: z.string() }).parse(envelope.data);
    expect(z.strictObject({ echo: z.string() }).parse(JSON.parse(data.body))).toEqual({
      echo: "<redacted-secret>",
    });
    for (const id of ["cut", "cutl"]) {
      const text = new TextDecoder().decode(await wrapped.readArtifact(id));
      expect(text).toContain("<redacted-secret>");
      expect(text).not.toMatch(/QUOTED|SECRET5566/);
    }
  });

  it("aTextArtifactThatIsNotValidUtf8IsStillMasked", async () => {
    const client = new FakeDaemonClient("sess-bad", [
      { id: "bad", kind: "subproc-log", name: "subproc/002.log", bytes: 1 },
    ]);
    const head = new TextEncoder().encode(`token ${SECRET} `);
    client.setArtifactBytes("bad", new Uint8Array([...head, 0xff]));
    const text = new TextDecoder().decode(
      await withRedactedInvokeErrors(client, [SECRET]).readArtifact("bad"),
    );
    expect(text).toBe("token <redacted-secret> \uFFFD");
  });

  it("anHtmlEchoWithAnApostropheIsMaskedAsTextAndAttributeSerializeIt", async () => {
    const secret = "OPAQUE&'VALUE\"5566";
    const client = new FakeDaemonClient("sess-apos", [
      { id: "dom", kind: "web-dom", name: "web/002.html", bytes: 1 },
    ]);
    client.setArtifactContent(
      "dom",
      `<p title="OPAQUE&amp;'VALUE&quot;5566">OPAQUE&amp;'VALUE"5566</p>`,
    );
    const text = new TextDecoder().decode(
      await withRedactedInvokeErrors(client, [secret]).readArtifact("dom"),
    );
    expect(text).toBe('<p title="<redacted-secret>"><redacted-secret></p>');
  });

  it("aSecretInsideABareNumberLeavesTheJsonArtifactValid", async () => {
    const client = new FakeDaemonClient("sess-num2", [
      { id: "j", kind: "subproc-process", name: "subproc/process-005.json", bytes: 1 },
    ]);
    client.setArtifactContent("j", '{"token":71234567,"n":3}');
    const text = new TextDecoder().decode(
      await withRedactedInvokeErrors(client, ["123456"]).readArtifact("j"),
    );
    expect(z.strictObject({ token: z.string(), n: z.number() }).parse(JSON.parse(text))).toEqual({
      token: "7<redacted-secret>7",
      n: 3,
    });
  });

  it("aMaskedJsonArtifactKeepsEveryOtherByte", async () => {
    // A large id survives exactly, and a duplicate member cannot hide a secret.
    const client = new FakeDaemonClient("sess-json", [
      { id: "j", kind: "subproc-process", name: "subproc/process-004.json", bytes: 1 },
    ]);
    client.setArtifactContent("j", `{"requestId":9007199254740993,"echo":"${SECRET}","echo":"ok"}`);
    const text = new TextDecoder().decode(
      await withRedactedInvokeErrors(client, [SECRET]).readArtifact("j"),
    );
    expect(text).toBe('{"requestId":9007199254740993,"echo":"<redacted-secret>","echo":"ok"}');
  });

  it("anHtmlEscapedEchoInADomSnapshotIsMasked", async () => {
    const amp = "OPAQUE&VALUE5566<x>";
    const client = new FakeDaemonClient("sess-html", [
      { id: "dom", kind: "web-dom", name: "web/001.html", bytes: 1 },
    ]);
    client.setArtifactContent(
      "dom",
      '<p title="OPAQUE&amp;VALUE5566&lt;x&gt;">OPAQUE&amp;VALUE5566&lt;x&gt;</p>',
    );
    const text = new TextDecoder().decode(
      await withRedactedInvokeErrors(client, [amp]).readArtifact("dom"),
    );
    expect(text).toBe('<p title="<redacted-secret>"><redacted-secret></p>');
  });

  it("aPageHostHoldingASecretIsReplacedWhole", async () => {
    const client = new FakeDaemonClient("sess-host");
    const page = (host: string) => ({
      route: "/",
      title: "t",
      viewport: { width: 1, height: 1 },
      alert: false,
      structHash: "",
      host,
    });
    const row = (seq: number, host: string) => ({
      seq,
      executor: "web",
      kind: "goto",
      label: "Open",
      status: "completed",
      durationMs: 1,
      failureMessage: null,
      cacheStatus: null,
      llm: null,
      evidence: [],
      page: page(host),
    });
    client.invokeImpl = async () =>
      parseRuntimeEnvelope({
        version: 1,
        status: "completed",
        data: {},
        diagnostics: [],
        evidence: [],
        llm: [],
        subActions: [row(1, `${SECRET.toLowerCase()}.example.com`), row(2, "app.example.com")],
        timing: { startedAt: new Date(0).toISOString(), durationMs: 1 },
      });
    const envelope = await withRedactedInvokeErrors(client, [SECRET.toLowerCase()]).invoke(ADDRESS);
    expect(envelope.subActions.map((r) => r.page?.host)).toEqual([
      "redacted.invalid",
      "app.example.com",
    ]);
  });

  it("aNumericEchoOfAResolvedSecretIsMaskedAndOtherNumbersKeepTheirType", async () => {
    // "000003" has a leading zero: it must not turn every 3 into a secret.
    const SECRETS = [
      "7766554433221100",
      "12345678901234567890",
      "1000000000000000000000",
      "000003",
    ];
    const client = new FakeDaemonClient("sess-num", [
      { id: "num", kind: "subproc-process", name: "subproc/process-003.json", bytes: 1 },
    ]);
    // 1e21 is what JavaScript prints for this 22-digit secret.
    client.setArtifactContent("num", '{"big":1000000000000000000000,"n":3}');
    client.invokeImpl = async () =>
      parseRuntimeEnvelope({
        version: 1,
        status: "completed",
        // The second is past 2^53: JSON.parse rounds it, so it is matched by value.
        data: {
          pin: 7766554433221100,
          account: Number("12345678901234567890"),
          big: 1e21,
          count: 3,
        },
        diagnostics: [],
        evidence: [],
        llm: [],
        timing: { startedAt: new Date(0).toISOString(), durationMs: 1 },
      });
    const envelope = runtimeEnvelopeSchema.parse(
      JSON.parse(JSON.stringify(await withRedactedInvokeErrors(client, SECRETS).invoke(ADDRESS))),
    );
    expect(envelope.data).toEqual({
      pin: "<redacted-secret>",
      account: "<redacted-secret>",
      big: "<redacted-secret>",
      count: 3,
    });
    const artifact = new TextDecoder().decode(
      await withRedactedInvokeErrors(client, SECRETS).readArtifact("num"),
    );
    expect(z.strictObject({ big: z.string(), n: z.number() }).parse(JSON.parse(artifact))).toEqual({
      big: "<redacted-secret>",
      n: 3,
    });
  });

  it("textArtifactsAreMaskedJsonIsParsedFirstAndImagesPassThrough", async () => {
    const wrapped = withRedactedInvokeErrors(echoingClient(), [SECRET, QUOTED]);
    const text = async (id: string) => new TextDecoder().decode(await wrapped.readArtifact(id));
    expect(await text("log")).toBe("GET /debug -> Authorization: Token <redacted-secret>\n");
    expect(
      z
        .strictObject({ url: z.string(), "<redacted-secret>": z.string() })
        .parse(JSON.parse((await text("net")).trim())),
    ).toEqual({ url: "/debug", "<redacted-secret>": "echo <redacted-secret>" });
    expect(z.strictObject({ stdout: z.string() }).parse(JSON.parse(await text("proc")))).toEqual({
      stdout: "token <redacted-secret>\n",
    });
    expect(await wrapped.readArtifact("png")).toEqual(PNG);
  });
});
