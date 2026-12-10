import { parseRuntimeEnvelope } from "../../../src/contracts/index.js";
import type {
  DaemonArtifact,
  DaemonClient,
  DaemonHealth,
  Diagnostic,
  EvidenceRef,
  InvokeOptions,
  LlmUsage,
  RuntimeEnvelope,
  SessionProvider,
  SessionSpec,
  VerbInventoryEntry,
} from "../../../src/index.js";
import { withRedactedInvokeErrors } from "../../../src/index.js";
import type { CallAddress, JsonObject } from "../../../src/index.js";
import type { ScreencastFrame } from "../../../src/runtime/daemon.js";
import { retryableBootFailure } from "../../../src/runtime/orchestrator/provider.js";

export function completedEnvelope(
  data: unknown = { ok: true },
  evidence: EvidenceRef[] = [],
  llm: LlmUsage[] = [],
): RuntimeEnvelope {
  return parseRuntimeEnvelope({
    version: 1,
    status: "completed",
    data,
    diagnostics: [],
    evidence,
    llm,
    timing: { startedAt: new Date(0).toISOString(), durationMs: 1 },
  });
}

export function timeoutEnvelope(): RuntimeEnvelope {
  return parseRuntimeEnvelope({
    version: 1,
    status: "timeout",
    data: null,
    diagnostics: [],
    timing: { startedAt: new Date(0).toISOString(), durationMs: 1 },
  });
}

export class FakeDaemonClient implements DaemonClient {
  readonly sessionId: string;
  private invalid = false;
  private artifactList: DaemonArtifact[];
  private readonly artifactBytes = new Map<string, Uint8Array>();
  private inventoryList: VerbInventoryEntry[] = [];
  /** `options` is what the orchestrator forwarded: private inputs to register,
   *  and the sink a verb's private exports are handed to. */
  invokeImpl?: (
    address: CallAddress,
    body?: JsonObject,
    options?: InvokeOptions,
  ) => Promise<RuntimeEnvelope>;
  /**
   * What this fake daemon claims its session stood up. `FakeProvider.provision`
   * defaults it from the spec; a test modeling a degrade overrides it in
   * `onProvision`.
   */
  browserMode: "real" | "simulated" = "simulated";
  disposeCount = 0;
  prepareCount = 0;
  prepareImpl?: () => Promise<{
    diagnostics: import("../../../src/contracts/diagnostic.js").Diagnostic[];
  }>;
  private preparation?: Promise<{
    diagnostics: import("../../../src/contracts/diagnostic.js").Diagnostic[];
  }>;
  /**
   * A field rather than a method on purpose: callers branch on the absence of
   * `openScreencast`, and a class method would always be defined. A test that
   * wants the capability assigns this in `onProvision`.
   */
  openScreencast?: (signal: AbortSignal) => Promise<AsyncIterable<ScreencastFrame> | null>;

  constructor(sessionId: string, artifacts: DaemonArtifact[] = []) {
    this.sessionId = sessionId;
    this.artifactList = artifacts;
  }

  markInvalid(): void {
    this.invalid = true;
  }

  setArtifacts(artifacts: DaemonArtifact[]): void {
    this.artifactList = [...artifacts];
  }

  setArtifactContent(id: string, content: string): void {
    this.artifactBytes.set(id, new TextEncoder().encode(content));
  }

  setArtifactBytes(id: string, bytes: Uint8Array): void {
    this.artifactBytes.set(id, bytes);
  }

  setInventory(entries: VerbInventoryEntry[]): void {
    this.inventoryList = [...entries];
  }

  health(): DaemonHealth {
    return {
      sessionId: this.sessionId,
      status: this.invalid || this.preparation ? "invalid" : "ok",
      executorCount: 0,
      verbCount: 0,
      browser: { mode: this.browserMode },
    };
  }

  inventory(): VerbInventoryEntry[] {
    return [...this.inventoryList];
  }

  async invoke(
    address: CallAddress,
    body?: JsonObject,
    options?: InvokeOptions,
  ): Promise<RuntimeEnvelope> {
    if (this.preparation) throw new Error("Session prepared for collection");
    if (this.invokeImpl) return this.invokeImpl(address, body, options);
    return completedEnvelope();
  }

  artifacts(): DaemonArtifact[] {
    return [...this.artifactList];
  }

  async readArtifact(id: string): Promise<Uint8Array> {
    const bytes = this.artifactBytes.get(id);
    if (bytes === undefined) throw new Error(`fake daemon has no artifact "${id}"`);
    return bytes;
  }

  prepareForCollection() {
    this.prepareCount++;
    if (!this.preparation) {
      this.preparation = this.prepareImpl?.() ?? Promise.resolve({ diagnostics: [] });
    }
    return this.preparation;
  }

  async dispose(): Promise<void> {
    this.disposeCount += 1;
  }
}

export class FakeProvider implements SessionProvider {
  /** A capability-refusal test asserts this name reaches the reason verbatim. */
  readonly name = "orchestrator-test-fake";
  readonly clients = new Map<string, FakeDaemonClient>();
  /** Every spec this provider successfully provisioned, in admission order. */
  readonly provisionedSpecs: SessionSpec[] = [];
  /**
   * Defaults to enforcing and browser-capable because this fake stands in for a
   * real backend; a test covering a gap flips a field to false.
   */
  capabilities: {
    enforcesNetworkAllowlist: boolean;
    supportsRealBrowser: boolean;
    supportsSessionFixtures?: boolean;
    supportsExecutorPackages?: boolean;
  } = { enforcesNetworkAllowlist: true, supportsRealBrowser: true };
  // Simulates uploads without reading any host path; copies separate remote storage
  // from the caller's buffers, and reads return copies to model read-only inputs.
  private uploadedFiles = new Map<string, Map<string, Uint8Array>>();
  readSessionFile(sessionId: string, location: string): Uint8Array | undefined {
    const bytes = this.uploadedFiles.get(sessionId)?.get(location);
    return bytes === undefined ? undefined : Buffer.from(bytes);
  }
  teardownCount = 0;
  /**
   * Session ids whose teardown completed. `teardownCount` counts attempts, so a
   * failed kill still increments it.
   */
  readonly reaped = new Set<string>();
  /** When set, the next `provision` throws with this message, then clears. */
  failNextProvision?: string;
  /**
   * Each `provision` shifts one and throws it marked as a boot that died
   * (`retryableBootFailure`), the only throw the orchestrator retries. Shifted
   * after `beforeProvision`, so a gate can arm the failure it then releases.
   */
  bootFailures: string[] = [];
  /** Every `provision` call, including those that threw. */
  provisionAttempts = 0;
  /** One-shot: the next `provision` awaits it, then clears, before resolving or
   *  failing. Captured before the fail check so a gated provision can be told
   *  to fail. */
  provisionGate?: Promise<void>;
  /** Per-spec gate, so concurrent scenarios do not depend on which provision
   *  consumes a one-shot fault first. A rejection models a provider failure
   *  before a client exists. */
  beforeProvision?: (spec: SessionSpec) => Promise<void>;
  /** Holds or fails a session's teardown before its substrate is reaped. */
  beforeTeardown?: (spec: SessionSpec) => Promise<void>;
  onProvision?: (client: FakeDaemonClient, spec: SessionSpec) => void;
  /** The next `teardown` throws with this message, then clears. */
  failNextTeardown?: string;
  /**
   * Every teardown throws with this message: a substrate that stays up however
   * often it is killed. `failNextTeardown` arms exactly one failure.
   */
  alwaysFailTeardown?: string;

  /**
   * Models an adapter's own secret resolution (ADR-004 D5): the adapter masks
   * the values it resolved out of the errors it throws.
   */
  resolveSecret?: (name: string) => string | undefined;
  /**
   * Hands the orchestrator the raw client instead of the redacting wrapper,
   * modeling a third-party provider that does not mask its own errors.
   */
  unwrappedClients = false;
  /** When set, every provision returns these as `ProvisionedSession.diagnostics`. */
  provisionDiagnostics?: Diagnostic[];
  /** When set, every provision reports this as `ProvisionedSession.baseRelease`. */
  baseRelease?: string | null;

  private resolvedSecretsOf(spec: SessionSpec): string[] {
    const resolve = this.resolveSecret;
    if (resolve === undefined) return [];
    return (spec.secretNames ?? [])
      .map((name) => resolve(name))
      .filter((value): value is string => value !== undefined);
  }

  async provision(spec: SessionSpec) {
    this.provisionAttempts += 1;
    const gate = this.provisionGate;
    this.provisionGate = undefined;
    const failMessage = this.failNextProvision;
    this.failNextProvision = undefined;
    if (gate) await gate;
    if (this.beforeProvision) await this.beforeProvision(spec);
    if (failMessage !== undefined) {
      throw new Error(failMessage);
    }
    const bootFailure = this.bootFailures.shift();
    if (bootFailure !== undefined) throw retryableBootFailure(new Error(bootFailure));
    if (spec.files.some((file) => file.role === "fixture")) {
      if (!this.capabilities.supportsSessionFixtures)
        throw new Error("session fixtures unsupported");
      const uploaded = new Map<string, Uint8Array>();
      for (const file of spec.files) {
        if (file.writable) throw new Error("writable session files unsupported");
        uploaded.set(
          file.location,
          file.content.kind === "bytes"
            ? Buffer.from(file.content.bytes)
            : new TextEncoder().encode(file.content.text),
        );
      }
      this.uploadedFiles.set(spec.sessionId, uploaded);
    }
    const client = new FakeDaemonClient(spec.sessionId);
    // Set before onProvision so a test modeling a degrade can override it.
    client.browserMode = spec.browser !== undefined ? "real" : "simulated";
    this.onProvision?.(client, spec);
    this.clients.set(spec.sessionId, client);
    this.provisionedSpecs.push(spec);
    return {
      client: this.unwrappedClients
        ? client
        : withRedactedInvokeErrors(client, this.resolvedSecretsOf(spec)),
      teardown: async () => {
        this.teardownCount += 1;
        if (this.beforeTeardown) await this.beforeTeardown(spec);
        if (this.alwaysFailTeardown !== undefined) throw new Error(this.alwaysFailTeardown);
        const teardownFailure = this.failNextTeardown;
        this.failNextTeardown = undefined;
        if (teardownFailure !== undefined) throw new Error(teardownFailure);
        this.reaped.add(spec.sessionId);
      },
      ...(this.baseRelease !== undefined ? { baseRelease: this.baseRelease } : {}),
      ...(this.provisionDiagnostics !== undefined
        ? { diagnostics: this.provisionDiagnostics }
        : {}),
    };
  }
}
