import { createHash } from "node:crypto";
import { z } from "zod";
import { AttestError, offense } from "../app/errors.js";
import { defineSurface } from "../app/surface.js";
import type { SurfaceDefinition } from "../app/surface.js";
import type { Diagnostic } from "../contracts/diagnostic.js";
import type { JsonObject, JsonValue } from "../contracts/json.js";
import { findJsonViolation, jsonValueSchema } from "../contracts/json.js";
import { type SessionFilePath, sessionFilePathSchema } from "../contracts/session-fixture.js";
import { defineExecutor } from "../executor/define-executor.js";
import type { InteractionExecutorFactory } from "../executor/define-executor.js";
import type {
  ExecutorContext,
  ExecutorOutcome,
  InteractionAction,
  InteractionExecutor,
  RawOf,
} from "../executor/types.js";
import type { BrowserCookies, ProtectedCookie } from "../runtime/browser-cookies.js";
import { redactJsonLeaves } from "../runtime/redaction.js";
import type { BrowserSessionResource } from "../runtime/resources.js";
import {
  type SessionSecrets,
  isCredentialLengthNumber,
  privateResponseStrings,
  sessionSecrets,
} from "../runtime/session-secrets.js";
import { RestFileError, type RestFileReader, openRestFile } from "./rest-file.js";

/**
 * Built-in `rest-api` executor. It owns its HTTP client over global `fetch`
 * and is deliberately not a supervised session resource (ADR-002): `fetch`
 * holds no session-lived handle to tear down, and the request/response ladder
 * is the whole record.
 */

/** Resolved once at the session factory from the approved env, never from
 *  `process.env` during dispatch. */
export const restBaseUrlFromEnvSchema = z.strictObject({ fromEnv: z.string().min(1) });

const restTargetNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*$/)
  .refine(
    (name) => name !== "constructor" && name !== "prototype",
    "target names must not be reserved object keys",
  );

function isScopedBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    // Userinfo and signed query credentials belong to a call, never a reusable scope.
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

// Exact cookie names only, so a declaration cannot look like a wildcard.
const nonSensitiveCookieNamesSchema = z.array(
  z.string().regex(/^[!#$%&'+\-.^_`|~0-9A-Za-z]+$/, "expected an exact cookie name"),
);

const restTargetConfigSchema = z.strictObject({
  baseUrl: z.union([
    z
      .string()
      .refine(
        isScopedBaseUrl,
        "target baseUrl must be an absolute HTTP(S) URL without credentials, query or fragment",
      ),
    restBaseUrlFromEnvSchema,
  ]),
  defaultHeaders: z.record(z.string(), z.string()).optional(),
  nonSensitiveCookieNames: nonSensitiveCookieNamesSchema.optional(),
});

export const restApiConfigSchema = z.strictObject({
  baseUrl: z.union([z.string().min(1), restBaseUrlFromEnvSchema]),
  /** Explicitly selected scopes; never inferred from the request URL. */
  targets: z.record(restTargetNameSchema, restTargetConfigSchema).optional(),
  /** Defaults for calls that omit target; named targets have independent defaults. */
  defaultHeaders: z.record(z.string(), z.string()).default({}),
  /** Non-HttpOnly business cookies at this baseUrl's origin; never inherited by targets. */
  nonSensitiveCookieNames: nonSensitiveCookieNamesSchema.default([]),
  // Response and ladder bodies are truncated to this many bytes. 64 KiB fits a
  // JSON API response and bounds a huge body from bloating the envelope.
  bodyCapBytes: z
    .number()
    .int()
    .positive()
    .default(64 * 1024),
  // Bounds the ladder and breaks a redirect loop. Kept below a browser's ~20
  // because every hop is a captured ladder entry.
  maxRedirects: z.number().int().nonnegative().default(5),
  // Per-call fallback: long enough for test-endpoint latency, short enough
  // that one stuck call cannot consume a whole verb's budget.
  timeoutMs: z.number().int().positive().default(15_000),
  // Matches the portable fixture snapshot ceiling; streaming bounds memory
  // separately, while this cap catches accidentally selected large inputs.
  maxFileBodyBytes: z
    .number()
    .int()
    .positive()
    .safe()
    .default(64 * 1024 * 1024),
  // Ceiling for an inline `bytes` request body (decoded) and for a
  // `responseBody: "bytes"` read. Separate from `bodyCapBytes` because a
  // binary result is all-or-nothing; 16 MiB fits git packs and posters.
  binaryBodyCapBytes: z
    .number()
    .int()
    .positive()
    .safe()
    .default(16 * 1024 * 1024),
});

export type RestApiConfig = z.infer<typeof restApiConfigSchema>;

interface ResolvedRestConfig {
  baseUrl: string;
  defaultHeaders: Record<string, string>;
  nonSensitiveCookieNames: string[];
  bodyCapBytes: number;
  maxRedirects: number;
  defaultTimeoutMs: number;
  maxFileBodyBytes: number;
  binaryBodyCapBytes: number;
  /** The primary `baseUrl`'s origin and each target's. A redirect may cross
   *  origins only into one of these (ADR-005). */
  declaredOrigins: ReadonlySet<string>;
  targets: ReadonlyMap<
    string,
    {
      baseUrl: string;
      defaultHeaders: Record<string, string>;
      nonSensitiveCookieNames: string[];
    }
  >;
}

/**
 * `{ fromEnv }` is read from the supplied env here, once, so no dispatched
 * call touches `process.env`. Throws an AttestError for an invalid config or
 * an unresolved binding.
 */
export function resolveRestApiConfig(
  raw: unknown,
  env: Record<string, string | undefined>,
): ResolvedRestConfig {
  const parsed = restApiConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw AttestError.of(
      offense(
        "attest.rest.invalid-config",
        `rest-api executor config is invalid: ${z.prettifyError(parsed.error)}`,
        "rest-api",
      ),
    );
  }
  const cfg = parsed.data;
  const baseUrl = resolveBaseUrl(cfg.baseUrl, env);
  const targets = new Map<
    string,
    {
      baseUrl: string;
      defaultHeaders: Record<string, string>;
      nonSensitiveCookieNames: string[];
    }
  >();
  for (const [name, target] of Object.entries(cfg.targets ?? {})) {
    const url = resolveBaseUrl(target.baseUrl, env);
    if (!isScopedBaseUrl(url)) {
      throw AttestError.of(
        offense(
          "attest.rest.invalid-config",
          `rest-api target "${name}" baseUrl must be an absolute HTTP(S) URL without credentials, query or fragment`,
          "rest-api",
        ),
      );
    }
    targets.set(name, {
      baseUrl: url,
      defaultHeaders: target.defaultHeaders ?? {},
      nonSensitiveCookieNames: target.nonSensitiveCookieNames ?? [],
    });
  }
  const declaredOrigins = new Set<string>();
  for (const url of [baseUrl, ...[...targets.values()].map((t) => t.baseUrl)]) {
    // The primary base is validated only as a non-empty string; one that does
    // not parse declares no origin.
    try {
      declaredOrigins.add(new URL(url).origin);
    } catch {}
  }
  return {
    baseUrl,
    targets,
    declaredOrigins,
    defaultHeaders: cfg.defaultHeaders,
    nonSensitiveCookieNames: cfg.nonSensitiveCookieNames,
    bodyCapBytes: cfg.bodyCapBytes,
    maxRedirects: cfg.maxRedirects,
    defaultTimeoutMs: cfg.timeoutMs,
    maxFileBodyBytes: cfg.maxFileBodyBytes,
    binaryBodyCapBytes: cfg.binaryBodyCapBytes,
  };
}

function resolveBaseUrl(
  binding: string | { fromEnv: string },
  env: Record<string, string | undefined>,
): string {
  let baseUrl: string;
  if (typeof binding === "string") {
    baseUrl = binding;
  } else {
    const name = binding.fromEnv;
    const value = env[name];
    if (value === undefined || value.trim() === "") {
      // An undeclared name and a declared secret with no resolved value both
      // arrive as the same missing key, so the message names both.
      throw AttestError.of(
        offense(
          "attest.rest.unresolved-base-url",
          [
            `rest-api baseUrl references env binding "${name}", but the session's approved environment carries no value for it.`,
            "Either the name is not declared — add it to `session.env` (a plain value) or approve it in `session.secretNames` (the backend adapter resolves it);",
            "or it is approved as a secret name but the backend resolved no value for it (the host variable it is bound to is unset or empty).",
            "Exporting the variable on the host alone declares nothing: the executor reads the session's approved env, never the host process.env.",
          ].join(" "),
          "rest-api",
          { fromEnv: name },
        ),
      );
    }
    baseUrl = value;
  }
  return baseUrl;
}

interface RestCallOptions {
  /** Select the configured credential scope; omission uses the primary baseUrl. */
  target?: string;
  /** Explicitly borrow cookies from the session browser at the selected origin. */
  credentials?: "browser";
  /** Keep response text private while making it usable inside the driver. */
  sensitiveResponse?: boolean;
  method: string;
  /** Absolute URL or a path resolved against the configured baseUrl. */
  path: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  timeoutMs?: number;
  /** Defaults true for JSON/text; file calls require false and never replay. */
  followRedirects?: boolean;
  /** When set, a mismatch against the observed redirect count adds a warning. */
  expectRedirects?: number;
  /** Return the final response body as bytes (`raw.bytes`) instead of text. */
  responseBody?: "bytes";
}

/** File references and raw bytes occupy separate fields so existing JSON is never reinterpreted. */
export type RestCallInput = RestCallOptions &
  (
    | {
        /** Objects encode as JSON; strings are sent verbatim. */
        body?: JsonValue;
        file?: never;
        bytes?: never;
      }
    | {
        body?: never;
        /** A file inside the session, resolved at dispatch time. */
        file: SessionFilePath;
        bytes?: never;
      }
    | {
        body?: never;
        file?: never;
        /** Bytes built at run time (a git packfile, an image), sent verbatim. */
        bytes: Uint8Array;
      }
  );

// A type literal, not an interface, to satisfy JsonObject's index signature.
// Unset required fields are `null`; optional extensions are omitted so
// previously serialized actions stay valid.
type RestCallPayload = {
  target?: string;
  credentials?: "browser";
  sensitiveResponse?: boolean;
  method: string;
  path: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  /** `bytes` carries the request body as canonical base64 in `body`. */
  bodyKind: "none" | "text" | "json" | "file" | "bytes";
  body: JsonValue;
  timeoutMs: number | null;
  followRedirects: boolean;
  expectRedirects: number | null;
  responseBody?: "bytes";
};

/** A whole binary response body. Actions and results are JSON, so the bytes
 *  travel as base64; `sha256` (hex) and `sizeBytes` describe the bytes. */
export type RestBodyBytes = { base64: string; sha256: string; sizeBytes: number };

/** The result of one HTTP round-trip. A 404 is still a `completed` outcome;
 *  assertions on `.data.status` decide pass or fail. */
export type RestCallRaw = {
  status: number;
  ok: boolean;
  statusText: string;
  /** Final URL after redirects, query/fragment stripped for evidence safety. */
  url: string;
  redirects: number;
  durationMs: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
  /** Parsed JSON body, or null when the body was empty or not JSON. */
  json: JsonValue;
  /**
   * Only on a `responseBody: "bytes"` call, which leaves `body` empty and
   * `json` null: the whole final body, or null when it exceeded
   * `binaryBodyCapBytes` (`truncated` is then true) or no response arrived.
   * Never a partial body: a prefix would hash and parse as something it is not.
   */
  bytes?: RestBodyBytes | null;
};

export type RestCallAction = InteractionAction<"rest-api", "call", RestCallPayload, RestCallRaw>;

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// Canonical padded base64 only: `Buffer.from(s, "base64")` skips characters
// outside the alphabet and ignores stray low bits. Checked without decoding
// because validation runs before the size cap.
function isCanonicalBase64(value: string): boolean {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  // The last character before padding may only carry bits that decode.
  if (value.endsWith("==")) return BASE64_ALPHABET.indexOf(value.at(-3) ?? "") % 16 === 0;
  if (value.endsWith("=")) return BASE64_ALPHABET.indexOf(value.at(-2) ?? "") % 4 === 0;
  return true;
}

/** Decoded length of canonical base64, without decoding it. */
function base64DecodedLength(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

const restCallPayloadSchema = z
  .strictObject({
    target: restTargetNameSchema.optional(),
    credentials: z.literal("browser").optional(),
    sensitiveResponse: z.boolean().optional(),
    method: z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Z-]+$/),
    path: z.string().min(1),
    headers: z.record(z.string(), z.string()),
    query: z.record(z.string(), z.string()),
    bodyKind: z.enum(["none", "text", "json", "file", "bytes"]),
    body: jsonValueSchema,
    timeoutMs: z
      .number()
      .int()
      .positive()
      // AbortSignal.timeout's supported unsigned 32-bit millisecond range.
      .max(2 ** 32 - 1)
      .nullable(),
    followRedirects: z.boolean(),
    expectRedirects: z.number().int().nonnegative().nullable(),
    responseBody: z.literal("bytes").optional(),
  })
  .superRefine((p, ctx) => {
    const valid =
      p.bodyKind === "none"
        ? p.body === null
        : p.bodyKind === "text"
          ? typeof p.body === "string"
          : p.bodyKind === "file"
            ? sessionFilePathSchema.safeParse(p.body).success &&
              p.method !== "GET" &&
              p.method !== "HEAD" &&
              !p.followRedirects
            : p.bodyKind === "bytes"
              ? typeof p.body === "string" &&
                isCanonicalBase64(p.body) &&
                p.method !== "GET" &&
                p.method !== "HEAD"
              : true;
    if (!valid)
      ctx.addIssue({ code: "custom", message: "invalid body discriminant or file options" });
    // A file call's result is redacted as a whole and a private response is
    // never returned, so either would corrupt or contradict the bytes.
    if (p.responseBody === "bytes" && (p.bodyKind === "file" || p.sensitiveResponse === true))
      ctx.addIssue({ code: "custom", message: "invalid response body options" });
  });

class RestInputError extends Error {}

function validateCall(payload: unknown): RestCallPayload {
  // Guard before recursive Zod parsing: live buffers and cycles must never
  // become JSON objects or overflow the parser at a direct dispatch boundary.
  if (findJsonViolation(payload)) throw new RestInputError("REST call must contain only JSON data");
  const parsed = restCallPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    // Parser issue text can quote supplied keys/values (including signed URLs).
    throw new RestInputError("invalid REST call payload, body discriminant, or file options");
  }
  // Validation must not rewrite JSON object keys through Zod's record rebuild.
  return payload as RestCallPayload;
}

function normalizeCall(input: RestCallInput): RestCallPayload {
  const bodies = [input.body, input.file, input.bytes].filter((b) => b !== undefined);
  if (bodies.length > 1) {
    throw new RestInputError("REST call accepts one of body, file or bytes, never several");
  }
  let bodyKind: RestCallPayload["bodyKind"] = "none";
  let body: JsonValue = null;
  if (input.body !== undefined) {
    if (typeof input.body === "string") {
      bodyKind = "text";
      body = input.body;
    } else {
      bodyKind = "json";
      body = input.body;
    }
  }
  if (input.file !== undefined) {
    bodyKind = "file";
    body = input.file;
  }
  if (input.bytes !== undefined) {
    if (!(input.bytes instanceof Uint8Array))
      throw new RestInputError("REST call bytes must be a Uint8Array");
    bodyKind = "bytes";
    body = Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength).toString(
      "base64",
    );
  }
  return validateCall({
    ...(input.target !== undefined ? { target: input.target } : {}),
    ...(input.credentials !== undefined ? { credentials: input.credentials } : {}),
    ...(input.sensitiveResponse !== undefined
      ? { sensitiveResponse: input.sensitiveResponse }
      : {}),
    method: input.method.toUpperCase(),
    path: input.path,
    headers: input.headers ?? {},
    query: input.query ?? {},
    bodyKind,
    body,
    timeoutMs: input.timeoutMs ?? null,
    followRedirects: input.followRedirects ?? bodyKind !== "file",
    expectRedirects: input.expectRedirects ?? null,
    ...(input.responseBody !== undefined ? { responseBody: input.responseBody } : {}),
  });
}

// Redacted by name, so a secret header never reaches the ladder even when its
// value is not an approved env binding.
const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-api-token",
  "x-auth-token",
  "x-access-token",
  "x-amz-security-token",
]);

// Headers whose value is a URL that can carry credentials in its query or
// fragment (`302 Location: /callback?code=SECRET`).
const URL_VALUED_HEADER_NAMES = new Set(["location", "content-location"]);

// Response headers that hold no secret. Listing these rather than secret ones,
// because a list of secret names always misses one (`x-apikey`, `set-auth-jwt`): an
// unlisted header stays learned, which at worst masks a value that needn't be.
const ORDINARY_RESPONSE_HEADERS = new Set([
  "accept-patch",
  "accept-ranges",
  "age",
  "allow",
  "alt-svc",
  "cache-control",
  "cf-cache-status",
  "connection",
  "content-encoding",
  "content-language",
  "content-length",
  "content-range",
  "content-type",
  "date",
  "etag",
  "expires",
  "keep-alive",
  "last-modified",
  "permissions-policy",
  "pragma",
  "referrer-policy",
  "retry-after",
  "server",
  "server-timing",
  "strict-transport-security",
  "transfer-encoding",
  "vary",
  "via",
  "x-cache",
  "x-content-type-options",
  "x-frame-options",
  "x-powered-by",
  "x-request-id",
  "x-served-by",
  "x-xss-protection",
]);
const ORDINARY_RESPONSE_HEADER_PREFIXES = [
  "access-control-",
  "cross-origin-",
  "ratelimit-",
  "x-ratelimit-",
];
// A policy an app sends on every response. Learned whole it masks itself in
// every later ladder, and it grants nothing; a token can sit only in a URL it
// names (a report endpoint's key), and those are learned as parts.
const POLICY_RESPONSE_HEADERS = new Set([
  "content-security-policy",
  "content-security-policy-report-only",
]);
// Below this length a value is no credential, and learning one (`HIT`, `1`) masks
// its text everywhere for the rest of the session.
const MIN_LEARNED_HEADER_VALUE = 4;
// A redirect to a short path of plain lowercase words (`/`, `/login`) is navigation,
// and learning one shreds every later URL. Length alone can't decide this: `/123456`
// or `/aB3dE` is as short and may be a code, so those are learned.
const NAVIGATION_PATH = /^\/?[a-z/_-]{0,15}$/;
const URL_ORIGIN = /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#]*/i;

/** What a sensitive read's response header teaches the session, if anything. */
function learnedHeaderValue(name: string, value: string): string | undefined {
  if (ORDINARY_RESPONSE_HEADERS.has(name) || POLICY_RESPONSE_HEADERS.has(name)) return undefined;
  if (ORDINARY_RESPONSE_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))) return undefined;
  if (!URL_VALUED_HEADER_NAMES.has(name)) {
    return value.length >= MIN_LEARNED_HEADER_VALUE ? value : undefined;
  }
  // Userinfo in the origin is itself a credential, so that value is learned whole.
  if (URL_ORIGIN.exec(value)?.[0].includes("@")) return value;
  // Otherwise only what follows the origin: it is where every later call goes, so
  // learning it would mask all their URLs. A token sits in the path or query.
  const target = value.replace(URL_ORIGIN, "");
  return NAVIGATION_PATH.test(target) ? undefined : target;
}

// A part of a compound header shorter than this is learned only as part of the
// whole value: `Path=/`, `page=2` or `rel=next` would otherwise mask common text
// for the rest of the session. A part whose name says it is a credential (a
// `code=` query value, an `sid` cookie) is learned from the ordinary floor, as
// a six-character sign-in code is no shorter than that.
const MIN_LEARNED_HEADER_PART = 8;
const CREDENTIAL_PART_SEGMENTS = new Set([
  "auth",
  "code",
  "key",
  "otp",
  "pin",
  "secret",
  "session",
  "sid",
  "ticket",
  "token",
]);

/** Whether a whole segment of the name (split on `-`, `_`, `.` and camelCase) says credential. */
function isCredentialPartName(name: string): boolean {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[-_.]/)
    .some((segment) => CREDENTIAL_PART_SEGMENTS.has(segment));
}

type HeaderPart = { name: string; value: string };

/** The query values and the fragment of a URL-ish string: where a token sits. */
function urlTokenParts(url: string): HeaderPart[] {
  const hash = url.indexOf("#");
  const fragment = hash === -1 ? "" : url.slice(hash + 1);
  const beforeHash = hash === -1 ? url : url.slice(0, hash);
  const query = beforeHash.includes("?") ? beforeHash.slice(beforeHash.indexOf("?") + 1) : "";
  const pairs = (text: string) =>
    text.split("&").flatMap((pair) => {
      const at = pair.indexOf("=");
      return at === -1 ? [] : [{ name: pair.slice(0, at), value: pair.slice(at + 1) }];
    });
  return [...pairs(query), { name: "", value: fragment }, ...pairs(fragment)];
}

/** A part as written, URI-decoded, and form-decoded (`+` as a space): an echo may repeat any. */
function partSpellings(part: string): string[] {
  const spellings = [part];
  for (const raw of [part, part.replace(/\+/g, " ")]) {
    try {
      spellings.push(decodeURIComponent(raw));
    } catch {
      // A malformed escape is kept as written; that spelling is what an echo repeats.
    }
  }
  return [...new Set(spellings)];
}

/**
 * The secret parts of a sensitive read's compound header, each learned on its
 * own because a later body may echo it bare: a cookie's value (a session id a
 * `/me` answer repeats), and the query values and fragment of a redirect or a
 * `Link` target (a code, a cursor).
 */
function learnedHeaderParts(name: string, value: string): string[] {
  if (!POLICY_RESPONSE_HEADERS.has(name) && learnedHeaderValue(name, value) === undefined)
    return [];
  let parts: HeaderPart[] = [];
  if (name === "set-cookie") {
    const pair = value.split(";", 1)[0] as string;
    const at = pair.indexOf("=");
    parts =
      at === -1
        ? []
        : [{ name: pair.slice(0, at), value: pair.slice(at + 1).replace(/^"|"$/g, "") }];
  } else if (URL_VALUED_HEADER_NAMES.has(name)) {
    return [...flooredPartSpellings(urlTokenParts(value)), ...urlPathParts(value)];
  } else if (name === "link") {
    parts = [...value.matchAll(/<([^>]*)>/g)].flatMap((match) => urlTokenParts(match[1] as string));
  } else {
    // A URL inside any other value (`Refresh: 0; url=/cb?code=…`, a CSP report URI).
    const urls = [
      ...new Set([
        ...embeddedUrls(value),
        ...reportUriTargets(name, value),
        ...policySourceUrls(name, value),
      ]),
    ];
    return [...flooredPartSpellings(urls.flatMap(urlTokenParts)), ...urls.flatMap(urlPathParts)];
  }
  return flooredPartSpellings(parts);
}

/** The shortest value learned on its own for a part of this name. */
function partFloor(name: string): number {
  // The name as written or decoded: `access%5Ftoken` names a token too.
  return partSpellings(name).some(isCredentialPartName)
    ? MIN_LEARNED_HEADER_VALUE
    : MIN_LEARNED_HEADER_PART;
}

/** Each part's spellings that clear its floor: the ordinary one for a credential name, else the part one. */
function flooredPartSpellings(parts: readonly HeaderPart[]): string[] {
  return parts.flatMap((part) => {
    const floor = partFloor(part.name);
    // `token_type` names a credential's kind (`bearer`), which is vocabulary:
    // learning it would mask the word everywhere. Any other short value under a
    // credential name (`code=abcdef`) is learned.
    if (partSpellings(part.name).some((name) => /^token[_-]?type$/i.test(name))) return [];
    return partSpellings(part.value).filter((spelling) => spelling.trim().length >= floor);
  });
}

// A path segment of plain lowercase words (`password-reset`) is navigation. One
// lowercase run of 20+ letters with no separator is not a word: it is a token.
const PLAIN_SEGMENT = /^(?:[a-z]+(?:[_-][a-z]+)+|[a-z_-]{1,19})$/;

/**
 * A redirect target's path without its query and fragment, and its long
 * non-word segments: a followed hop's ladder URL and a later body can repeat
 * `/reset/<token>` or the bare token without the `?lang=en` the header held.
 */
function urlPathParts(url: string): string[] {
  const target = url.replace(URL_ORIGIN, "");
  const path = target.slice(0, target.search(/[?#]|$/));
  const segments = path
    .split("/")
    .filter((segment) => segment.length >= MIN_LEARNED_HEADER_PART && !PLAIN_SEGMENT.test(segment));
  return [...(NAVIGATION_PATH.test(path) ? [] : [path]), ...segments].flatMap((part) =>
    partSpellings(part).filter((spelling) => spelling.trim().length >= MIN_LEARNED_HEADER_PART),
  );
}

/**
 * The targets of a policy's `report-uri` directive. One may be relative with
 * no leading `/` (`reports?key=…`), which {@link embeddedUrls} does not read
 * as a URL, and the policy is not learned whole to cover it. A comma ends a
 * policy where a server sends several in one header.
 */
function reportUriTargets(name: string, value: string): string[] {
  if (!POLICY_RESPONSE_HEADERS.has(name)) return [];
  return [...value.matchAll(/(?:^|[;,])\s*report-uri\s+([^;,]*)/gi)].flatMap((match) =>
    (match[1] as string).split(/\s+/).filter((target) => target !== ""),
  );
}

/**
 * A policy's sources that {@link embeddedUrls} does not read as URLs: one on
 * another scheme (`wss://h/socket/<token>`) and one with no scheme at all
 * (`cdn.example.test/<token>/`). The latter is given its `//` so the host is
 * dropped as an origin and not learned as a path segment, which would mask
 * the host in every later URL.
 */
function policySourceUrls(name: string, value: string): string[] {
  if (!POLICY_RESPONSE_HEADERS.has(name)) return [];
  return value.split(/[\s;,]+/).flatMap((source) => {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) return [source];
    // A keyword (`'self'`, `'nonce-…'`) is quoted, and a path-only target starts with `/`.
    return /^[\w*.-]+(?::[\d*]+)?\//.test(source) ? [`//${source}`] : [];
  });
}

/** URLs written inside a header value: after `url=`, or a token starting `/` or `http(s)://`. */
function embeddedUrls(value: string): string[] {
  // A target introduced by `url=` at the start of a part (`0; url=cb?code=…`,
  // quoted or not) is one even when relative; one inside another URL's query
  // (`/r?url=/landing&code=…`) is not, and that URL is read whole below.
  // Quoted, the target runs to its closing quote, `;` included; unquoted, to a separator.
  const introduced = [
    ...value.matchAll(/(?:^|[\s;,])url\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;,<>"']+))/gi),
  ]
    .map((match) => match[1] ?? match[2] ?? match[3] ?? "")
    .filter((target) => target !== "");
  const standalone = value
    .split(/[\s;,<>"']+/)
    .filter((token) => token.startsWith("/") || /^https?:\/\//i.test(token));
  return [...new Set([...introduced, ...standalone])];
}

/**
 * The values of a form-encoded body (`access_token=…&scope=repo`), each floored
 * as a header part is: an OAuth token endpoint may answer in this form.
 */
const FORM_FIELD_NAME = /^[\w.%[\]-]+$/;
function formBodyValues(body: string, truncated: boolean): string[] {
  // A body cut by the cap keeps its complete pairs; the cut-off last one is
  // dropped rather than refusing the whole body.
  const kept = truncated ? body.slice(0, Math.max(0, body.lastIndexOf("&"))) : body;
  const pairs = kept.trim().split("&");
  const parts: HeaderPart[] = [];
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    // An empty pair (`a=1&` or `&&`) or one that is not a field is skipped; the
    // other pairs still teach their values.
    if (at < 1 || !FORM_FIELD_NAME.test(pair.slice(0, at))) continue;
    parts.push({ name: pair.slice(0, at), value: pair.slice(at + 1) });
  }
  return flooredPartSpellings(parts);
}

/**
 * The string and number values of JSON text that does not parse (a sensitive
 * body cut by the body cap), learned under the rules for parsed leaves. One
 * linear pass: a string is a value when it follows `:`, `[` or `,` and is not
 * a key (followed by `:`); an unterminated string or a number touching the end
 * of the text is a cut-off fragment and is skipped.
 */
function jsonFragmentValues(text: string): string[] {
  const values: string[] = [];
  let previous = "";
  let i = 0;
  const nextSignificant = (from: number): string => {
    let at = from;
    while (at < text.length && /\s/.test(text[at] as string)) at++;
    return text[at] ?? "";
  };
  while (i < text.length) {
    const char = text[i] as string;
    if (char === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (end >= text.length) break;
      const literal = text.slice(i, end + 1);
      if (
        (previous === ":" || previous === "[" || previous === ",") &&
        nextSignificant(end + 1) !== ":"
      ) {
        try {
          const value: unknown = JSON.parse(literal);
          if (typeof value === "string" && value.trim()) values.push(value);
        } catch {
          // An invalid escape is not a JSON string; nothing is learned from it.
        }
      }
      previous = '"';
      i = end + 1;
    } else if (
      (char === "-" || /\d/.test(char)) &&
      (previous === ":" || previous === "[" || previous === ",")
    ) {
      let end = i + 1;
      while (end < text.length && /[\d.eE+-]/.test(text[end] as string)) end++;
      const source = text.slice(i, end);
      if (end < text.length && /[\s,\]}]/.test(text[end] as string)) {
        values.push(...[source, String(Number(source))].filter(isCredentialLengthNumber));
      }
      previous = "0";
      i = end;
    } else {
      if (!/\s/.test(char)) previous = char;
      i++;
    }
  }
  return values;
}

// Keeps a huge header (a giant Set-Cookie) from bloating the ladder.
const HEADER_VALUE_CAP = 1024;

function boundHeaderValue(value: string): string {
  return value.length > HEADER_VALUE_CAP ? `${value.slice(0, HEADER_VALUE_CAP)}…` : value;
}

function sanitizeHeaders(entries: Iterable<readonly [string, string]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    const key = name.toLowerCase();
    if (SENSITIVE_HEADER_NAMES.has(key)) {
      out[key] = "<redacted>";
    } else if (URL_VALUED_HEADER_NAMES.has(key)) {
      out[key] = boundHeaderValue(safeEvidenceUrl(value));
    } else {
      out[key] = boundHeaderValue(value);
    }
  }
  return out;
}

interface BoundedBody {
  body: string;
  truncated: boolean;
  /** Set only by {@link readWholeBytes}: the whole body, or null past the cap. */
  bytes?: Buffer | null;
}

/** Size and digest of a binary body: what the ladder records in place of it. */
type BytesDigest = { sizeBytes: number; sha256: string };

function digestOf(bytes: Uint8Array): BytesDigest {
  return { sizeBytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/**
 * Reads a binary response whole or not at all. A prefix of a packfile or an
 * image parses and hashes as something it is not, so a body past `capBytes`
 * is dropped.
 */
async function readWholeBytes(res: Response, capBytes: number): Promise<BoundedBody> {
  const reader = res.body?.getReader();
  if (!reader) return { body: "", truncated: false, bytes: Buffer.alloc(0) };
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > capBytes) {
      await reader.cancel().catch(() => {
        // Best-effort: the body is discarded regardless of a cancel error.
      });
      return { body: "", truncated: true, bytes: null };
    }
    chunks.push(value);
  }
  return { body: "", truncated: false, bytes: Buffer.concat(chunks) };
}

/**
 * How much of a sensitive answer is read to learn its credentials: the session's
 * whole learned-secret capacity. Past it the call fails rather than learn part.
 */
const SENSITIVE_LEARN_CAP_BYTES = 4 * 1024 * 1024;

/** A whole body cut to `capBytes` the way {@link readBoundedBody} cuts a stream. */
function capBody(body: string, capBytes: number): BoundedBody {
  const bytes = Buffer.from(body, "utf8");
  if (bytes.byteLength <= capBytes) return { body, truncated: false };
  const head = bytes.subarray(0, capBytes).toString("utf8");
  return { body: `${head}…[truncated to ${capBytes} bytes]`, truncated: true };
}

/**
 * Reads incrementally and cancels the stream at `capBytes`: `Response.text()`
 * buffers the entire body, so a huge or unbounded one could exhaust memory.
 */
async function readBoundedBody(res: Response, capBytes: number): Promise<BoundedBody> {
  const reader = res.body?.getReader();
  if (!reader) return { body: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const prevTotal = total;
    total += value.byteLength;
    if (total > capBytes) {
      // Keep only this chunk's bytes up to the cap, then stop the stream.
      chunks.push(value.subarray(0, capBytes - prevTotal));
      await reader.cancel().catch(() => {
        // Best-effort: the body is discarded regardless of a cancel error.
      });
      const head = Buffer.concat(chunks).toString("utf8");
      return { body: `${head}…[truncated to ${capBytes} bytes]`, truncated: true };
    }
    chunks.push(value);
  }
  return { body: Buffer.concat(chunks).toString("utf8"), truncated: false };
}

/** Drops `user:pass@` from an evidence URL head. The parse-success path
 *  rebuilds from `u.host` and never carries userinfo; every parse-failure
 *  fallback must match that. `[^/@]*@` stops at the first `@` so a later
 *  `/a@b` path segment survives. */
function stripAuthorityUserinfo(head: string): string {
  return head.replace(/^([a-z][a-z0-9+.-]*:)?\/\/[^/@]*@/i, "$1//");
}

/** Strips query and fragment, the credential-bearing parts, and keeps
 *  scheme, host and path. */
function safeEvidenceUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    // Relative, protocol-relative or malformed values do not parse. Strip the
    // fragment as well as the query (an OAuth code lands in the fragment),
    // then the userinfo.
    const head = raw.split(/[?#]/)[0] ?? raw;
    return stripAuthorityUserinfo(head);
  }
}

/** Never throws: `baseUrl` is validated only as a non-empty string, and a
 *  throw on the error path would make `execute` reject. */
function safeJoinedEvidenceUrl(path: string, baseUrl: string): string {
  try {
    return safeEvidenceUrl(new URL(path, baseUrl).toString());
  } catch {
    // The plain concatenation gets the same query, fragment and userinfo strip.
    const joined = `${baseUrl}${path}`;
    return stripAuthorityUserinfo(joined.split(/[?#]/)[0] ?? joined);
  }
}

type LadderEntry = {
  method: string;
  url: string;
  status: number;
  statusText: string;
  durationMs: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  body: string;
  truncated: boolean;
  requestFile?: { path: string; sizeBytes: number };
  // The ladder is journaled with every run, so binary bodies appear here as
  // size and digest only, never as their bytes.
  requestBytes?: BytesDigest;
  responseBytes?: BytesDigest;
  credentialScope?: { source: "browser"; origin: string; cookieAttached: boolean };
  failure?: "refused" | "transport";
};

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

/**
 * Merges under lowercased names, last writer wins. A case-sensitive spread
 * would keep both `X-Session` and `x-session`: both go on the wire, the action
 * header fails to override the default, and the ladder records only one.
 */
function mergeRequestHeaders(
  defaults: Record<string, string>,
  actionHeaders: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(defaults)) out[k.toLowerCase()] = v;
  for (const [k, v] of Object.entries(actionHeaders)) out[k.toLowerCase()] = v;
  return out;
}

// The WHATWG fetch redirect rule, exactly (HTTP-redirect fetch, step 12): a
// 301/302 rewrites only a POST, and a 303 rewrites every method except GET and
// HEAD, to a bodyless GET. Every other redirect, including a 301/302 answering
// PUT, PATCH or DELETE, replays the method and the body, which is why a PUT
// that a storage API redirects still uploads.
function redirectDowngrades(status: number, method: string): boolean {
  if (status === 303) return method !== "GET" && method !== "HEAD";
  if (status === 301 || status === 302) return method === "POST";
  return false;
}

// The headers fetch removes with the body when it rewrites to GET (its
// "request-body-header names"), so the GET carries no stale entity header.
// Content-Length needs no entry: undici derives it from the body and sends
// none on a bodyless GET.
const REQUEST_BODY_HEADERS = new Set([
  "content-encoding",
  "content-language",
  "content-location",
  "content-type",
]);

function crossOrigin(from: string, to: URL): boolean {
  return new URL(from).origin !== to.origin;
}

// `baseUrl` may not parse (it is validated only as a non-empty string); then
// the target is treated as foreign and credentials are stripped.
function crossOriginTarget(baseUrl: string, target: URL): boolean {
  try {
    return new URL(baseUrl).origin !== target.origin;
  } catch {
    return true;
  }
}

// The credential headers the WHATWG fetch redirect algorithm removes on a
// cross-origin redirect.
const CREDENTIAL_HEADERS = new Set(["authorization", "cookie", "cookie2", "proxy-authorization"]);

// A cross-origin hop also drops the headers this executor treats as
// credentials (x-api-key and the like). Ladder redaction happens after
// transmission and cannot undo a header sent to a foreign origin.
const CROSS_ORIGIN_STRIP_HEADERS = new Set([...CREDENTIAL_HEADERS, ...SENSITIVE_HEADER_NAMES]);

// Selects the matching mode for the value-based header strip. Long values
// strip on any substring hit. Short ones ("8080", "pin7") would substring-match
// benign header values, so they strip on whole-token hits: `Bearer pin7`
// strips, `traceparent: ...-8080a1...` survives. A false positive drops a
// header on a rare cross-origin hop; a false negative forwards a credential.
const MIN_SUBSTRING_SECRET_LENGTH = 12;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Delimiters that present a credential in header grammar. Excludes '-', '_'
// and '.': `x-trace: req-8080` embeds a short binding as an id segment, not a
// credential.
const SHORT_SECRET_BOUNDARY = `(?:^|[\\s=:,;"'])`;
const SHORT_SECRET_BOUNDARY_END = `(?:[\\s=:,;"']|$)`;

function valueCarriesSecret(value: string, secret: string): boolean {
  if (secret.length >= MIN_SUBSTRING_SECRET_LENGTH) return value.includes(secret);
  return new RegExp(
    `${SHORT_SECRET_BOUNDARY}${escapeRegExp(secret)}${SHORT_SECRET_BOUNDARY_END}`,
  ).test(value);
}

/**
 * Drops credential headers before a cross-origin hop: by name, and any header
 * whose value carries an approved env-binding secret, since a name list cannot
 * cover a project's custom credential header. A hardcoded literal secret in a
 * non-standard header is not caught.
 */
function stripCredentialHeaders(
  headers: Record<string, string>,
  secretValues: readonly string[],
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([k, v]) =>
        !CROSS_ORIGIN_STRIP_HEADERS.has(k.toLowerCase()) &&
        !secretValues.some((secret) => valueCarriesSecret(v, secret)),
    ),
  );
}

interface RestClientResult {
  raw: RestCallRaw;
  ladder: LadderEntry[];
  redirectCount: number;
  cappedRedirects: boolean;
  /** A redirect that would have dropped a bytes body was returned, not followed. */
  heldRedirect: boolean;
}

async function runRestCall(
  resolved: ResolvedRestConfig,
  p: RestCallPayload,
  // Caller-owned so the hops recorded before a later hop's fetch rejection
  // are still available to the caller's catch.
  ladder: LadderEntry[],
  // Approved env-binding and learned secret values, for stripCredentialHeaders.
  secretValues: readonly string[],
  signal: AbortSignal,
  file?: RestFileReader,
  browser?: BrowserCookies,
  learned?: SessionSecrets,
): Promise<RestClientResult> {
  let mergedHeaders: Record<string, string> = mergeRequestHeaders(
    resolved.defaultHeaders,
    p.headers,
  );
  if (p.credentials === "browser" && hasHeader(mergedHeaders, "cookie"))
    throw new RestInputError(
      "browser credentials cannot be combined with an explicit Cookie header",
    );
  const protect = (values: string[]) => learned?.add(values);
  // A browser cookie is learned under the floor a `Set-Cookie` part has. Learned
  // at any length, a flag cookie (`cc=1`, `lang=en`) masks `1` or `en` in all
  // later evidence. The `Cookie` header itself is masked whole either way.
  const protectCookies = (cookies: ProtectedCookie[]) =>
    protect(
      cookies
        .filter((cookie) => cookie.value.trim().length >= partFloor(cookie.name))
        .map((cookie) => cookie.value),
    );
  // Anchor the exception to the configured origin, never to a redirect or an
  // absolute request URL. Skipping registration cannot unlearn another secret.
  const nonSensitive = {
    origin: new URL(resolved.baseUrl).origin,
    names: resolved.nonSensitiveCookieNames,
  };
  let bodyInit: RequestInit["body"] | undefined;
  if (p.bodyKind === "text") {
    bodyInit = p.body as string;
  } else if (p.bodyKind === "json") {
    bodyInit = JSON.stringify(p.body);
    if (!hasHeader(mergedHeaders, "content-type")) {
      mergedHeaders["content-type"] = "application/json";
    }
  }
  if (file) {
    if (!hasHeader(mergedHeaders, "content-type")) {
      throw new RestInputError("file calls require an explicit content-type header");
    }
    if (
      hasHeader(mergedHeaders, "transfer-encoding") ||
      (hasHeader(mergedHeaders, "content-length") &&
        mergedHeaders["content-length"] !== String(file.sizeBytes))
    ) {
      throw new RestInputError(
        "file content-length must match its size; transfer-encoding is forbidden",
      );
    }
    mergedHeaders["content-length"] = String(file.sizeBytes);
    // Node fetch accepts async iterables with duplex: half (Undici's extension).
    // Empty iterables are rejected by some Node versions with Content-Length: 0.
    bodyInit =
      file.sizeBytes === 0 ? new Uint8Array(0) : (file.body as unknown as RequestInit["body"]);
  }
  let requestBytes: BytesDigest | undefined;
  if (p.bodyKind === "bytes") {
    // Sized from the text first so an oversized call is refused undecoded.
    const size = base64DecodedLength(p.body as string);
    if (size > resolved.binaryBodyCapBytes) {
      throw new RestInputError(
        `bytes body is ${size} bytes, over binaryBodyCapBytes (${resolved.binaryBodyCapBytes})`,
      );
    }
    // Same header rules as a file body: the executor cannot guess a binary
    // media type, and a hand-set length that disagrees would corrupt framing.
    if (!hasHeader(mergedHeaders, "content-type")) {
      throw new RestInputError("bytes calls require a content-type header");
    }
    if (
      hasHeader(mergedHeaders, "transfer-encoding") ||
      (hasHeader(mergedHeaders, "content-length") &&
        mergedHeaders["content-length"] !== String(size))
    ) {
      throw new RestInputError(
        "bytes content-length must match its size; transfer-encoding is forbidden",
      );
    }
    // Set here, as for a file body, so the ladder shows the length on the wire.
    mergedHeaders["content-length"] = String(size);
    const bytes = Buffer.from(p.body as string, "base64");
    bodyInit = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    requestBytes = digestOf(bytes);
  }
  // A binary proof compares bytes and lengths as the server sent them, so ask
  // for no content coding unless the caller chose one: fetch would otherwise
  // offer gzip and hand back the decoded body, whose digest and size match
  // neither the stored object nor its Content-Length.
  if (p.responseBody === "bytes" && !hasHeader(mergedHeaders, "accept-encoding")) {
    mergedHeaders["accept-encoding"] = "identity";
  }

  const target = new URL(p.path, resolved.baseUrl);
  // A path that names no scheme stays on baseUrl. `//host/x` and `/\host/x`
  // (WHATWG reads `\` as `/`) look relative but resolve to another host, and
  // that is what a `/{{id}}` template filled from a response produces. A
  // driver that means another origin writes the full URL, scheme included.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(p.path) && crossOriginTarget(resolved.baseUrl, target)) {
    throw new RestInputError(
      `path "${safeEvidenceUrl(target.toString())}" resolves off baseUrl to ${target.origin}; a path without a scheme must stay on baseUrl. To call another origin, write its full URL`,
    );
  }
  // Mutating target.searchParams re-encodes EXISTING query bytes (e.g. %20
  // becomes +), invalidating presigned URLs. Encode only the appended fields.
  const extraQuery = new URLSearchParams(p.query).toString();
  if (extraQuery) target.search += `${target.search ? "&" : "?"}${extraQuery}`;

  // An absolute `p.path` resolves past baseUrl, so the first hop gets the same
  // cross-origin credential strip as a redirect.
  if (crossOriginTarget(resolved.baseUrl, target)) {
    mergedHeaders = stripCredentialHeaders(mergedHeaders, secretValues);
  }

  let currentUrl = target.toString();
  let currentMethod = p.method;
  let currentHeaders = mergedHeaders;
  let currentBody = bodyInit;
  let redirectCount = 0;
  let cappedRedirects = false;
  let heldRedirect = false;
  let finalStatus = 0;
  let finalStatusText = "";
  let finalOk = false;
  let finalBody: BoundedBody = { body: "", truncated: false };
  let finalDigest: BytesDigest | undefined;
  let finalHeaders: Record<string, string> = {};
  let finalUrl = currentUrl;
  let finalDuration = 0;

  while (true) {
    const startedAt = Date.now();
    // Push the hop before awaiting fetch and patch it once the response
    // arrives: a fetch rejection or a failed body read would otherwise drop
    // the hop's url and request headers from the ladder.
    const entry: LadderEntry = {
      method: currentMethod,
      url: safeEvidenceUrl(currentUrl),
      status: 0,
      statusText: "",
      durationMs: 0,
      requestHeaders: sanitizeHeaders(Object.entries(currentHeaders)),
      responseHeaders: {},
      body: "",
      truncated: false,
      ...(file ? { requestFile: { path: p.body as string, sizeBytes: file.sizeBytes } } : {}),
      // Absent once a 301/302/303 downgrade dropped the body.
      ...(requestBytes && currentBody !== undefined ? { requestBytes } : {}),
    };
    if (p.credentials === "browser") {
      entry.credentialScope = {
        source: "browser",
        origin: new URL(resolved.baseUrl).origin,
        cookieAttached: false,
      };
    }
    ladder.push(entry);
    let res: Response;
    try {
      if (p.credentials === "browser") {
        entry.failure = "refused";
        if (!browser)
          throw new RestInputError("browser credentials require an available real session browser");
        if (crossOriginTarget(resolved.baseUrl, new URL(currentUrl)))
          throw new RestInputError(
            "browser credentials refuse a foreign first hop or cross-origin redirect",
          );
        currentHeaders = Object.fromEntries(
          Object.entries(currentHeaders).filter(([key]) => key !== "cookie"),
        );
        const cookie = await browser.header(currentUrl, signal, protectCookies, nonSensitive);
        if (cookie) currentHeaders.cookie = cookie;
        if (entry.credentialScope) entry.credentialScope.cookieAttached = cookie.length > 0;
        entry.requestHeaders = sanitizeHeaders(Object.entries(currentHeaders));
        // Omit the field entirely: diagnostics must remain JSON, never undefined.
        // biome-ignore lint/performance/noDelete: optional wire field
        delete entry.failure;
      }
      signal.throwIfAborted();
      const init: RequestInit & { duplex?: "half" } = {
        method: currentMethod,
        headers: currentHeaders,
        ...(currentBody !== undefined ? { body: currentBody } : {}),
        redirect: "manual",
        signal,
        ...(file ? { duplex: "half" as const } : {}),
      };
      res = await fetch(currentUrl, init);
    } catch (err) {
      entry.durationMs = Date.now() - startedAt;
      if (p.credentials === "browser") entry.failure ??= "transport";
      throw err;
    }
    const responseHeaders = sanitizeHeaders(res.headers);
    entry.status = res.status;
    entry.statusText = p.sensitiveResponse ? "" : res.statusText;
    entry.responseHeaders = p.sensitiveResponse ? {} : responseHeaders;
    // Apply cookies before reading the body or following redirects, matching
    // HTTP semantics even when the response body later fails or times out.
    if (p.credentials === "browser") {
      try {
        await browser?.store(
          currentUrl,
          res.headers.getSetCookie(),
          signal,
          protectCookies,
          nonSensitive,
        );
      } catch (error) {
        await res.body?.cancel().catch(() => undefined);
        throw error;
      }
    }
    const isRedirect = res.status >= 300 && res.status < 400 && res.headers.has("location");
    // A redirect that fetch would turn into a bodyless GET (a POST answered by
    // 301/302, any upload answered by 303) is returned instead of followed when
    // the body is bytes: following it would report a completed call for an
    // upload that never happened.
    const dropsBytes =
      p.bodyKind === "bytes" &&
      currentBody !== undefined &&
      redirectDowngrades(res.status, currentMethod);
    if (p.followRedirects && isRedirect && dropsBytes) heldRedirect = true;
    // Bytes mode applies to the body the caller receives, so a hop that is
    // about to be followed keeps the ordinary text read for its ladder entry.
    const followed =
      p.followRedirects && isRedirect && !dropsBytes && redirectCount < resolved.maxRedirects;
    const bytesMode = p.responseBody === "bytes" && !followed;
    // A sensitive text answer is read whole (up to the learning cap) so every
    // credential in it is learned, wherever the evidence cap would cut; what
    // is returned and recorded is then capped as any other body.
    const whole =
      p.sensitiveResponse && !bytesMode
        ? await readBoundedBody(res, Math.max(resolved.bodyCapBytes, SENSITIVE_LEARN_CAP_BYTES))
        : undefined;
    if (whole?.truncated)
      throw new Error(
        `a sensitive response over ${SENSITIVE_LEARN_CAP_BYTES} bytes cannot be learned in full; nothing from it was returned`,
      );
    const bounded = bytesMode
      ? await readWholeBytes(res, resolved.binaryBodyCapBytes)
      : whole !== undefined
        ? capBody(whole.body, resolved.bodyCapBytes)
        : await readBoundedBody(res, resolved.bodyCapBytes);
    const learnedBody = whole?.body ?? bounded.body;
    const durationMs = Date.now() - startedAt;
    entry.durationMs = durationMs;
    if (p.sensitiveResponse) {
      let parsed: unknown;
      let unparsed = whole === undefined && bounded.truncated;
      const numbers: string[] = [];
      try {
        parsed = JSON.parse(learnedBody, (_key, value: unknown, context?: { source?: string }) => {
          // A numeric credential (a PIN, an account number) is learned as written
          // and as JavaScript prints it, which differ past 2^53. Short numbers
          // (`expires_in: 3600`, a count) are no credential, and learning one
          // would mask that text in every later record.
          const source = context?.source;
          if (typeof value === "number" && source !== undefined)
            numbers.push(...[source, String(value)].filter(isCredentialLengthNumber));
          return value;
        });
      } catch {
        parsed = learnedBody;
        unparsed = true;
      }
      // A body that did not parse (cut by the cap, or not JSON) still holds its
      // values: learn the JSON values it shows, or each value of a form body.
      protect([
        learnedBody,
        // The capped body too: it is what the call returns, and the cap marker
        // makes it a different string from the whole one.
        bounded.body,
        ...privateResponseStrings(parsed),
        ...numbers,
        ...(unparsed
          ? [
              ...jsonFragmentValues(learnedBody),
              ...formBodyValues(learnedBody, whole === undefined && bounded.truncated),
            ]
          : []),
        // Not the status text or ordinary headers: `OK`, a content length or
        // `application/json` is no secret, and masking it for the rest of the
        // session shreds every later record a reader has to debug from.
        ...[...res.headers].flatMap(([name, value]) => [
          ...[learnedHeaderValue(name, value) ?? []].flat(),
          ...learnedHeaderParts(name, value),
        ]),
      ]);
    }
    entry.body = p.sensitiveResponse ? "<private-response>" : bounded.body;
    entry.truncated = bounded.truncated;
    if (bounded.bytes) entry.responseBytes = digestOf(bounded.bytes);

    if (p.followRedirects && isRedirect && !dropsBytes) {
      if (redirectCount >= resolved.maxRedirects) {
        cappedRedirects = true;
      } else {
        redirectCount++;
        const location = res.headers.get("location") ?? "";
        const nextUrl = new URL(location, currentUrl);
        // The system under test chooses where a redirect goes, so only
        // same-origin hops and declared origins are followed. Browser-credential
        // calls refuse every cross-origin hop below and skip this check.
        if (
          p.credentials !== "browser" &&
          crossOrigin(currentUrl, nextUrl) &&
          !resolved.declaredOrigins.has(nextUrl.origin)
        ) {
          ladder.push({
            method: redirectDowngrades(res.status, currentMethod) ? "GET" : currentMethod,
            url: safeEvidenceUrl(nextUrl.toString()),
            status: 0,
            statusText: "",
            durationMs: 0,
            requestHeaders: {},
            responseHeaders: {},
            body: "",
            truncated: false,
            failure: "refused",
          });
          throw new RestInputError(
            `refused a redirect to ${nextUrl.origin}: it is not an origin this rest-api executor declares (${[...resolved.declaredOrigins].join(", ")}). To follow it, declare it as a target (config.targets.<name>.baseUrl); to read the redirect itself, set followRedirects: false`,
          );
        }
        if (p.credentials === "browser" && crossOrigin(currentUrl, nextUrl)) {
          ladder.push({
            method: redirectDowngrades(res.status, currentMethod) ? "GET" : currentMethod,
            url: safeEvidenceUrl(nextUrl.toString()),
            status: 0,
            statusText: "",
            durationMs: 0,
            requestHeaders: {},
            responseHeaders: {},
            body: "",
            truncated: false,
            credentialScope: {
              source: "browser",
              origin: new URL(resolved.baseUrl).origin,
              cookieAttached: false,
            },
            failure: "refused",
          });
          throw new RestInputError("browser credentials refuse cross-origin redirects");
        }
        // Ladder redaction happens after transmission, so credentials must be
        // stripped before a cross-origin hop is sent.
        if (crossOrigin(currentUrl, nextUrl)) {
          currentHeaders = stripCredentialHeaders(currentHeaders, secretValues);
        }
        currentUrl = nextUrl.toString();
        if (redirectDowngrades(res.status, currentMethod)) {
          currentMethod = "GET";
          currentBody = undefined;
          currentHeaders = Object.fromEntries(
            Object.entries(currentHeaders).filter(
              ([k]) => !REQUEST_BODY_HEADERS.has(k.toLowerCase()),
            ),
          );
        }
        continue;
      }
    }

    finalStatus = res.status;
    finalStatusText = res.statusText;
    finalOk = res.ok;
    finalBody = bounded;
    finalDigest = entry.responseBytes;
    finalHeaders = responseHeaders;
    finalUrl = currentUrl;
    finalDuration = durationMs;
    break;
  }

  let json: JsonValue = null;
  if (!finalBody.truncated && finalBody.body.length > 0) {
    try {
      json = JSON.parse(finalBody.body) as JsonValue;
    } catch {
      json = null; // non-JSON body (HTML error page, plain-text ack)
    }
  }

  return {
    raw: {
      status: finalStatus,
      ok: finalOk,
      statusText: finalStatusText,
      url: safeEvidenceUrl(finalUrl),
      redirects: redirectCount,
      durationMs: finalDuration,
      headers: finalHeaders,
      body: finalBody.body,
      truncated: finalBody.truncated,
      json,
      ...(p.responseBody === "bytes"
        ? {
            bytes:
              finalBody.bytes && finalDigest
                ? { base64: finalBody.bytes.toString("base64"), ...finalDigest }
                : null,
          }
        : {}),
    },
    ladder,
    redirectCount,
    cappedRedirects,
    heldRedirect,
  };
}

function isTimeoutError(err: unknown, ctx: ExecutorContext): boolean {
  // AbortSignal.timeout rejects with "TimeoutError"; the invocation abort
  // surfaces as an aborted signal or "AbortError".
  if (ctx.signal.aborted) return true;
  const name = err instanceof Error ? err.name : "";
  return name === "TimeoutError" || name === "AbortError";
}

interface TransportCause {
  code: string | undefined;
  message: string;
}

// undici wraps every transport fault in `TypeError: fetch failed` and puts the
// real error (`connect ECONNREFUSED …`) on `cause`. Any other error is not a
// transport fault.
function transportCauseOf(err: unknown): TransportCause | undefined {
  if (!(err instanceof Error) || err.message !== "fetch failed") return undefined;
  const cause = err.cause;
  if (!(cause instanceof Error)) return { code: undefined, message: "" };
  const code = (cause as NodeJS.ErrnoException).code;
  return { code: typeof code === "string" ? code : undefined, message: cause.message };
}

// A resolver failure is how a host absent from an armed `session.allowHosts`
// fails inside a session (deny-all is enforced at DNS resolution), which is
// what earns the allowlist first place below; ECONNREFUSED means the name
// resolved and nothing answered, so the address leads instead.
function isDnsShaped(cause: TransportCause): boolean {
  return (
    cause.code === "ENOTFOUND" ||
    cause.code?.startsWith("EAI_") === true ||
    cause.message.includes("getaddrinfo")
  );
}

/**
 * Names two causes, ordered by the cause's shape: nothing answers at
 * `baseUrl`, or the session may not reach the host. The session's allowlist is
 * not visible from here (ADR-004), so the message cannot settle which.
 */
function networkFailureMessage(method: string, url: string, err: unknown): string {
  const cause = transportCauseOf(err);
  if (cause === undefined) {
    return `${method} ${url}: request failed: ${err instanceof Error ? err.message : "unknown error"}`;
  }
  const detail = cause.message.length > 0 ? ` (${cause.message})` : "";
  const dnsShaped = isDnsShaped(cause);
  const allowlist =
    "the session may not reach that host — a host missing from an armed `session.allowHosts` fails at DNS resolution inside the session, so add it to the allowlist (or declare `session.allowAllHosts: true`)";
  const address = dnsShaped
    ? "the host in the rest-api executor's `baseUrl` is wrong or does not resolve from the session"
    : "nothing is listening at that address — the system under test is down, or the rest-api executor's `baseUrl` names the wrong host or port";
  const [first, second] = dnsShaped ? [allowlist, address] : [address, allowlist];
  return `${method} ${url}: request failed${detail}. Two causes, two fixes: ${first}; or ${second}.`;
}

/**
 * Mask what a diagnostic can carry from a call (`message`, `detail`), never its
 * `severity` or `code`: those are this executor's own identifiers, and a code
 * the redactor rewrote (a learned value can spell part of one) no longer
 * parses as a diagnostic, which fails the whole step.
 */
function redactDiagnostic(d: Diagnostic, redact: (text: string) => string): Diagnostic {
  return {
    severity: d.severity,
    code: d.code,
    message: redact(d.message),
    ...(d.detail ? { detail: redactJsonLeaves(d.detail, redact) as JsonObject } : {}),
  };
}

/**
 * A plain-HTTP target under an armed `session.allowHosts` hangs instead of
 * failing, because the allowlist is enforced against TLS SNI. The allowlist is
 * not visible from here, so for a plain-HTTP target that cause is named first.
 * The invocation abort is distinguishable (`ctx.signal`) and gets its own
 * message.
 */
function timeoutMessage(method: string, url: string, capMs: number, ctx: ExecutorContext): string {
  if (ctx.signal.aborted) {
    return `${method} ${url}: the verb's invocation budget ran out before this call's ${capMs}ms per-call cap — raising \`timeoutMs\` on the call will not help; raise \`perInvocationTimeoutMs\` on the backend adapter config or split the verb`;
  }
  const slow = `the endpoint did not answer within the ${capMs}ms per-call cap — raise \`timeoutMs\` on the call (or \`timeoutMs\` on the rest-api executor config), or fix the endpoint`;
  if (!url.startsWith("http:")) return `${method} ${url}: request timed out: ${slow}`;
  return [
    `${method} ${url}: request timed out. Two causes, two fixes: this target is plain HTTP, and under an armed \`session.allowHosts\` a plain-HTTP request hangs silently instead of failing (the allowlist matches TLS SNI) —`,
    "if this session declares an allowlist that is the cause, not the endpoint: serve the system under test over HTTPS or declare `session.allowAllHosts: true`;",
    `or ${slow}.`,
  ].join(" ");
}

/**
 * Resolves config once against `resources.env`, not `process.env`: reading the
 * host env would let an undeclared host var feed baseUrl past the session
 * secret set.
 */
export const createRestApiExecutor: InteractionExecutorFactory<RestApiConfig, RestCallAction> = (
  config,
  resources,
) => {
  const resolved = resolveRestApiConfig(config, resources.env);
  // Every approved env-binding value takes part in cross-origin credential
  // isolation; length only selects the matching mode in valueCarriesSecret.
  const secretValues = Object.values(resources.env).filter((v) => v.length > 0);
  const learned = sessionSecrets(resources);
  const instance: InteractionExecutor<RestCallAction> = {
    id: "rest-api",
    async execute<A extends RestCallAction>(
      action: A,
      ctx: ExecutorContext,
    ): Promise<ExecutorOutcome<RawOf<A>>> {
      // Use a safe placeholder until the untrusted action has passed validation.
      let p = normalizeCall({ method: "GET", path: "/" });
      // Call values and learned secrets are one set of literals, read off the
      // original text together with its credential shapes: as a chain, a literal's
      // marker would hide a shape from the scrubber (see createSecretRedactor).
      let redactCall = learned.evidenceRedactorWith(secretValues);
      const redact = (text: string) => redactCall(text);
      let file: RestFileReader | undefined;
      let signal = ctx.signal;
      let callConfig = resolved;
      const targetDiagnostics: Diagnostic[] = [];
      // Owned here so the catch can still emit hops recorded before a failure.
      const ladder: LadderEntry[] = [];
      try {
        p = validateCall(action.payload);
        if (p.target !== undefined) {
          const selected = resolved.targets.get(p.target);
          if (!selected)
            throw new RestInputError(
              `unknown REST target "${p.target}"; declare it in rest-api config.targets`,
            );
          // Replace the entire header bag: primary defaults must never become
          // credentials or content-type defaults for another named scope.
          callConfig = { ...resolved, ...selected };
          targetDiagnostics.push({
            severity: "info",
            code: "attest.rest.target",
            message: `REST credential scope: ${p.target}`,
            // This is the selected scope, not a claim about a redirect's destination.
            detail: { name: p.target, origin: new URL(selected.baseUrl).origin },
          });
        }
        const credentialValues: string[] = [...secretValues];
        const target = new URL(p.path, callConfig.baseUrl);
        for (const [key, value] of [...target.searchParams, ...Object.entries(p.query)]) {
          if (/token|signature|credential|secret|key|^sig$|^x-amz-|^x-goog-/i.test(key)) {
            credentialValues.push(value, encodeURIComponent(value));
          }
        }
        for (const [key, value] of Object.entries(
          mergeRequestHeaders(callConfig.defaultHeaders, p.headers),
        )) {
          if (SENSITIVE_HEADER_NAMES.has(key)) {
            credentialValues.push(value);
            if (key === "authorization") credentialValues.push(value.replace(/^\S+\s+/, ""));
          }
        }
        redactCall = learned.evidenceRedactorWith(credentialValues);
        // One deadline covers file preparation, transmission AND response read.
        signal = AbortSignal.any([
          ctx.signal,
          AbortSignal.timeout(p.timeoutMs ?? resolved.defaultTimeoutMs),
        ]);
        signal.throwIfAborted();
        if (p.bodyKind === "file") {
          file = await openRestFile(p.body as string, resolved.maxFileBodyBytes, signal);
        }
        let browser: BrowserCookies | undefined;
        if (p.credentials === "browser") {
          const resource = resources.require("browser") as BrowserSessionResource;
          if (!resource.dryRun) browser = resource.cookies;
        }
        const result = await runRestCall(
          callConfig,
          p,
          ladder,
          [...secretValues, ...learned.values],
          signal,
          file,
          browser,
          learned,
        );
        const diagnostics: Diagnostic[] = [
          ...targetDiagnostics,
          {
            severity: "info",
            code: "attest.rest.request-ladder",
            message: `${p.method} ${safeJoinedEvidenceUrl(p.path, callConfig.baseUrl)} → ${result.raw.status} (${result.ladder.length} hop${result.ladder.length === 1 ? "" : "s"})`,
            detail: { entries: result.ladder as unknown as JsonValue[] } as JsonObject,
          },
        ];
        if (result.cappedRedirects) {
          diagnostics.push(
            offense(
              "attest.rest.too-many-redirects",
              // The cap cannot tell a loop from a long chain; the ladder can
              // (a loop repeats a URL), so the message points the reader there.
              [
                `rest-api call followed the configured maximum of ${resolved.maxRedirects} redirects without reaching a terminal response.`,
                `Two causes, two fixes: \`maxRedirects\` (${resolved.maxRedirects}) is too small for a legitimately long chain — raise it on the rest-api executor config;`,
                "or the endpoint redirects in a loop (the request ladder repeats a URL), which is a fault in the system under test",
              ].join(" "),
              "rest-api",
              { maxRedirects: resolved.maxRedirects },
            ),
          );
        }
        if (p.expectRedirects !== null && p.expectRedirects !== result.redirectCount) {
          diagnostics.push({
            severity: "warning",
            code: "attest.rest.redirect-count-mismatch",
            message: `expected ${p.expectRedirects} redirect(s) but observed ${result.redirectCount}`,
            detail: { expected: p.expectRedirects, observed: result.redirectCount },
          });
        }
        if (result.heldRedirect) {
          diagnostics.push({
            severity: "warning",
            code: "attest.rest.redirect-not-followed",
            message: `the ${result.raw.status} redirect was returned, not followed: following it would resend the request as a GET without its bytes body`,
            detail: { status: result.raw.status },
          });
        }
        // Any HTTP response, 4xx/5xx included, is `completed`.
        return {
          status: "completed",
          // File-upload responses may echo signed credentials. Ordinary API
          // response DATA remains usable for initiate → signed PUT workflows.
          raw: (file ? redactJsonLeaves(result.raw, redact) : result.raw) as RawOf<A>,
          diagnostics: diagnostics.map((d) => redactDiagnostic(d, redact)),
        };
      } catch (err) {
        const timeout = signal.aborted || isTimeoutError(err, ctx);
        const empty: RestCallRaw = {
          status: 0,
          ok: false,
          statusText: timeout ? "timeout" : "network error",
          // Not `new URL(...)`: a malformed baseUrl may be what threw, and
          // throwing again here would reject execute().
          url: safeJoinedEvidenceUrl(p.path, callConfig.baseUrl),
          redirects: 0,
          durationMs: 0,
          headers: {},
          body: "",
          truncated: false,
          json: null,
          // Same result shape as success, so a driver's schema need not branch.
          // Read from the action as sent: a call refused by validation still
          // has the placeholder `p` here.
          ...((action.payload as { responseBody?: unknown } | null)?.responseBody === "bytes"
            ? { bytes: null }
            : {}),
        };
        const diagnostics: Diagnostic[] = [...targetDiagnostics];
        // Omitted when no hop was recorded, so a plain connection refusal
        // stays a single offense.
        if (ladder.length > 0) {
          diagnostics.push({
            severity: "info",
            code: "attest.rest.request-ladder",
            message: `${p.method} ${safeJoinedEvidenceUrl(p.path, callConfig.baseUrl)} → ${timeout ? "timeout" : "network error"} after ${ladder.length} hop${ladder.length === 1 ? "" : "s"}`,
            detail: { entries: ladder as unknown as JsonValue[] } as JsonObject,
          });
        }
        diagnostics.push(
          offense(
            timeout
              ? "attest.rest.timeout"
              : err instanceof RestInputError
                ? "attest.rest.invalid-call"
                : err instanceof RestFileError
                  ? "attest.rest.file-error"
                  : "attest.rest.network-error",
            timeout
              ? timeoutMessage(p.method, empty.url, p.timeoutMs ?? resolved.defaultTimeoutMs, ctx)
              : networkFailureMessage(p.method, empty.url, err),
            "rest-api",
            p.bodyKind === "file" ? { file: p.body } : undefined,
          ),
        );
        return {
          status: timeout ? "timeout" : "failed",
          raw: empty as RawOf<A>,
          diagnostics: diagnostics.map((d) => redactDiagnostic(d, redact)),
        };
      } finally {
        // fetch may respond early or reject before consuming the iterator.
        // Close explicitly on every path instead of relying on iterator return.
        await file?.close();
      }
    },
  };
  return instance;
};

export const restApiExecutor = defineExecutor({
  id: "rest-api",
  // Bounds derive from the schema defaults so the manifest and
  // resolveRestApiConfig cannot diverge. The ATTEST_ prefix is
  // framework-scoped (ADR-001); a project overrides it with its own binding.
  defaults: restApiConfigSchema.parse({ baseUrl: { fromEnv: "ATTEST_BASE_URL" } }),
  configSchema: restApiConfigSchema,
  // Empty: the request ladder is the record and rides in diagnostics.
  evidence: {},
  // The session daemon resolves the factory by this export name.
  runtime: { module: "@sageox/attest", exportName: "createRestApiExecutor" },
  actions: {
    call: (input: RestCallInput): RestCallAction => ({
      executor: "rest-api",
      kind: "call",
      payload: normalizeCall(input),
    }),
  },
});

/** Surface preset for the REST address space. Separate from the executor
 *  type: a driver on any surface may dispatch a rest-api action. */
export const restApiSurface: SurfaceDefinition<"rest-api"> = defineSurface({ id: "rest-api" });
