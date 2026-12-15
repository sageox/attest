/**
 * Host-side preflight for a real web run. When the `web` executor declares a
 * `model`, this checks network reach to the model's provider API and the
 * provider's API-key name in `session.secretNames` before a VM boots. Omitting
 * `model` is allowed for deterministic-only web runs (`goto`, `click`, `fill`,
 * `press`, `waitFor`, `waitForURL`, `setInputFiles`, `inspect`); only the key
 * name is checked here, while value binding stays with the adapter (ADR-004).
 *
 * Kept apart from web.ts so the preflight's imports stay out of the module
 * that runs inside the VM.
 */

import type { SessionConfig } from "../app/config.js";
import type { JsonObject, JsonValue } from "../contracts/json.js";

/**
 * The API host each Stagehand provider prefix talks to, for providers with one
 * fixed host. The prefixes follow Stagehand's `providerEnvVarMap`; the hosts
 * are each provider's documented default endpoint.
 *
 * Static, not derived: importing Stagehand on the host would pull its large
 * dependency closure into every `attest` invocation, dry runs included.
 */
export const PROVIDER_API_HOSTS: Readonly<Record<string, string>> = {
  anthropic: "api.anthropic.com",
  openai: "api.openai.com",
  google: "generativelanguage.googleapis.com",
  google_legacy: "generativelanguage.googleapis.com",
  groq: "api.groq.com",
  cerebras: "api.cerebras.ai",
  togetherai: "api.together.xyz",
  mistral: "api.mistral.ai",
  deepseek: "api.deepseek.com",
  perplexity: "api.perplexity.ai",
  xai: "api.x.ai",
};

/**
 * Stagehand providers whose endpoint is deployment-specific (Azure, Vertex,
 * Bedrock) or local (Ollama). There is no host to check against the
 * allowlist, so a model on one of these prefixes skips the network check.
 */
export const PROVIDERS_WITHOUT_ONE_API_HOST: ReadonlySet<string> = new Set([
  "azure",
  "vertex",
  "bedrock",
  "ollama",
]);

/**
 * The API-key environment variables each Stagehand provider prefix reads,
 * copied from Stagehand's `providerEnvVarMap`. `google` is any-of: Stagehand
 * takes the first of its names that carries a value. `bedrock` and `ollama`
 * read no key.
 */
export const PROVIDER_API_KEY_ENV_VARS: Readonly<Record<string, readonly string[]>> = {
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_API_KEY"],
  google_legacy: ["GOOGLE_API_KEY"],
  vertex: ["GOOGLE_VERTEX_AI_API_KEY"],
  azure: ["AZURE_API_KEY"],
  groq: ["GROQ_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  togetherai: ["TOGETHER_AI_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  perplexity: ["PERPLEXITY_API_KEY"],
  xai: ["XAI_API_KEY"],
};

/** The provider prefix of a model id, or `undefined` when it carries none.
 *  As in Stagehand's `splitModelName`, the prefix is everything before the
 *  first `/`. Lowercased, though Stagehand's own lookup is case-sensitive:
 *  that only widens what gets checked. */
export function modelProviderOf(model: string): string | undefined {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return undefined;
  return model.slice(0, slash).toLowerCase();
}

/**
 * The API host a model's provider is contacted at, or `undefined` for an
 * unprefixed id, a deployment-specific provider, or a prefix missing from the
 * table. `undefined` means skip the check, never refuse: a provider Stagehand
 * supports but the table lacks must still run, and a wrong host fails fast at
 * DNS anyway.
 */
export function providerApiHostOf(model: string): string | undefined {
  const provider = modelProviderOf(model);
  if (provider === undefined) return undefined;
  if (PROVIDERS_WITHOUT_ONE_API_HOST.has(provider)) return undefined;
  return PROVIDER_API_HOSTS[provider];
}

/**
 * The API-key env var names a model's provider reads, or `undefined` for an
 * unprefixed id, a prefix missing from the table, or a deployment-specific
 * provider: `azure` and `vertex` can authenticate through credentials not
 * visible here, so a missing env-var declaration proves nothing.
 */
export function providerApiKeyEnvVarsOf(model: string): readonly string[] | undefined {
  const provider = modelProviderOf(model);
  if (provider === undefined) return undefined;
  if (PROVIDERS_WITHOUT_ONE_API_HOST.has(provider)) return undefined;
  return PROVIDER_API_KEY_ENV_VARS[provider];
}

/** Entries are bare hosts, optionally `:port`, with a leading `*.` as the
 *  only wildcard. */
function allowHostEntryGrants(entry: string, host: string): boolean {
  const [entryHost, entryPort] = splitHostPort(entry.toLowerCase());
  // Provider APIs are HTTPS; an entry pinned to any other port cannot grant one.
  if (entryPort !== undefined && entryPort !== "443") return false;
  if (entryHost === host) return true;
  return entryHost.startsWith("*.") && host.endsWith(entryHost.slice(1));
}

function splitHostPort(entry: string): [string, string | undefined] {
  const colon = entry.lastIndexOf(":");
  if (colon === -1) return [entry, undefined];
  return [entry.slice(0, colon), entry.slice(colon + 1)];
}

/** Whether the session's declared network posture lets the guest reach
 *  `host`. `allowAllHosts` reaches every host (ADR-005). */
export function sessionReachesHost(session: SessionConfig, host: string): boolean {
  if (session.allowAllHosts === true) return true;
  const target = host.toLowerCase();
  return session.allowHosts.some((entry) => allowHostEntryGrants(entry, target));
}

/** The config is plain JSON of any shape: a project may register its own
 *  `web`-id executor. An empty string counts as undeclared. */
function stringField(config: JsonObject | undefined, key: string): string | undefined {
  const value: JsonValue | undefined = config?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export interface WebRealModePreflight {
  /** The merged config of the registered `web` executor, or `undefined` when
   *  the project registers none. */
  webConfig: JsonObject | undefined;
  /** The portable session config the run will use (ADR-004 D7). */
  session: SessionConfig;
}

/**
 * The refusal a real-browser web run earns from its host-visible
 * configuration, or `undefined` when the run may proceed. Call it only for a
 * run that asked for a real browser; a dry run needs no model, key or network.
 */
export function webRealModeRefusal(input: WebRealModePreflight): string | undefined {
  const rawModel = input.webConfig?.model;
  // Omitting `model` is valid for deterministic web actions; only a declared
  // model needs provider allowlisting and API-key approval.
  if (rawModel === undefined) return undefined;

  const model = stringField(input.webConfig, "model");
  if (model === undefined) {
    return [
      "this run drives web scenarios with a real browser, and the `web` executor declares an invalid `model` (expected a non-empty provider-prefixed string).",
      'remedy: declare a provider-prefixed Stagehand model — `app.registerExecutor(webExecutor, { model: "anthropic/claude-sonnet-5" })` —',
      "with that provider's API host in `session.allowHosts` and key name in `session.secretNames`,",
      "or omit `model` for deterministic web actions (`goto`, `click`, `fill`, `press`, `waitFor`, `waitForURL`, `inspect`),",
      "or pass --dry-run to run the web scenarios through the deterministic simulator instead.",
    ].join(" ");
  }

  const host = providerApiHostOf(model);
  if (host !== undefined && !sessionReachesHost(input.session, host)) {
    const declared =
      input.session.allowHosts.length > 0 ? input.session.allowHosts.join(", ") : "none";
    return [
      `this run's \`web\` executor declares model "${model}", whose provider API host \`${host}\` is not in \`session.allowHosts\` (declared: ${declared}).`,
      "The session would boot with that host unreachable and the first act/extract would fail at DNS resolution, one VM boundary away from this config.",
      `remedy: add the host to the portable session config — \`session: { allowHosts: ["${host}"] }\` —`,
      "and declare the provider's key name in `session.secretNames`, bound to that host by the backend adapter;",
      "or pass --dry-run to run the web scenarios through the deterministic simulator instead.",
    ].join(" ");
  }

  const keyNames = providerApiKeyEnvVarsOf(model);
  if (keyNames !== undefined && !keyNames.some((n) => input.session.secretNames.includes(n))) {
    // Names only: an approved secret name is public config, and the value
    // never reaches core (ADR-004).
    const declared =
      input.session.secretNames.length > 0 ? input.session.secretNames.join(", ") : "none";
    const alternatives = keyNames.length > 1 ? ` (or any of ${keyNames.slice(1).join(", ")})` : "";
    return [
      `this run's \`web\` executor declares model "${model}", but its provider's API-key name \`${keyNames[0]}\`${alternatives} is not in \`session.secretNames\` (declared: ${declared}).`,
      "Stagehand reads that variable when it constructs the LLM client, so the session would boot and then fail at init, one VM boundary away from this config.",
      `remedy: approve the key name in the portable session config — \`session: { secretNames: ["${keyNames[0]}"] }\` —`,
      "and bind that name to a value and the provider host in your backend adapter (the adapter owns the binding; core never sees the value);",
      "or pass --dry-run to run the web scenarios through the deterministic simulator instead.",
    ].join(" ");
  }

  return undefined;
}

/** The compiled-plan slice this preflight reads. Structural, so this module
 *  does not import the compiler. */
export interface WebPreflightPlan {
  plan: {
    steps: ReadonlyArray<{
      call: { surface: string };
      body?: JsonObject | undefined;
    }>;
  };
}

export interface WebPlainHttpPreflight {
  /** The portable session config the run will use (ADR-004 D7). */
  session: SessionConfig;
  /** The resolved SUT address the run's sessions are created against. */
  baseUrl: string;
  /** The compiled plans this run selected. */
  plans: readonly WebPreflightPlan[];
}

/** Judged by the WHATWG URL parser, never by prefix: parsing strips leading
 *  whitespace and internal tab/LF/CR before reading the scheme, so " http://…"
 *  and "http\t://…" navigate as plain HTTP but fail a `startsWith` check. */
function isPlainHttpTarget(value: string): boolean {
  try {
    return new URL(value).protocol === "http:";
  } catch {
    return false;
  }
}

/** Collects every absolute `http://` URL in one JSON subtree. */
function plainHttpUrlsIn(value: JsonValue | undefined, found: Set<string>): void {
  if (typeof value === "string") {
    if (isPlainHttpTarget(value)) found.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) plainHttpUrlsIn(item, found);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) plainHttpUrlsIn(item, found);
  }
}

/** Loopback and unspecified hosts resolve to the session itself, so deny-all
 *  does not block them; the backend judges whether they are reachable. */
function isLocalTarget(value: string): boolean {
  const host = new URL(value).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "::" ||
    host === "0.0.0.0" ||
    host.startsWith("127.")
  );
}

/**
 * The refusal a real web run earns for plain-HTTP traffic it cannot deliver,
 * or `undefined`. Under an armed allowlist (`allowHosts` non-empty) the list
 * matches TLS SNI, so a plain-HTTP request to an allowlisted host hangs
 * instead of failing. Under deny-all (empty list, no `allowAllHosts`) a
 * non-local target is unreachable by contract (ADR-004 D6) and would fail at
 * DNS inside the VM; this is the default for a model-free scaffold whose app
 * is a plain-HTTP dev server.
 *
 * Inspects the run's `baseUrl` and, under an armed allowlist, absolute
 * `http://` values in the compiled plans' web-surface step data. A runtime redirect or a dynamically built
 * target is not visible here; `webConfig.timeoutMs` turns that hang into a
 * timeout.
 */
export function webPlainHttpRefusal(input: WebPlainHttpPreflight): string | undefined {
  if (input.session.allowAllHosts === true) return undefined;
  const denyAll = input.session.allowHosts.length === 0;

  const found = new Set<string>();
  plainHttpUrlsIn(input.baseUrl, found);
  // Under deny-all only `baseUrl` is judged: a step body can carry an http URL
  // as data, such as text typed into a form on an offline `file://` page, and
  // a navigation there fails fast at DNS rather than hanging.
  if (!denyAll) {
    for (const plan of input.plans) {
      for (const step of plan.plan.steps) {
        if (step.call.surface !== "web") continue;
        plainHttpUrlsIn(step.body ?? null, found);
      }
    }
  }
  const targets = denyAll ? [...found].filter((t) => !isLocalTarget(t)) : [...found];
  if (targets.length === 0) return undefined;

  return [
    denyAll
      ? `this run drives web scenarios with a real browser, but its session declares no network access (\`session.allowHosts\` is empty) and it targets plain HTTP: ${targets.join(", ")}.`
      : `this run drives web scenarios with a real browser under a declared network allowlist (${input.session.allowHosts.join(", ")}), but it targets plain HTTP: ${targets.join(", ")}.`,
    denyAll
      ? "A session with no network cannot reach that host, so the first navigation would fail at DNS inside a booted VM."
      : "The allowlist is enforced against TLS SNI, so it governs HTTPS only — a plain-HTTP request to an allowlisted host hangs silently instead of failing, and the run would die as an opaque timeout inside a booted VM.",
    "remedy: serve the app under test over HTTPS and keep the allowlist armed (the recommended posture);",
    "or declare `session: { allowAllHosts: true }` and remove the `allowHosts` entries (unrestricted egress, recorded honestly as `network.unrestricted` in the run report);",
    "or pass --dry-run to run the web scenarios through the deterministic simulator instead.",
  ].join(" ");
}
