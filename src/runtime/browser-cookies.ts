import { CookieJar } from "tough-cookie";

export interface NonSensitiveCookies {
  origin: string;
  names: readonly string[];
}

/** A protected cookie as the bridge reports it; the caller decides what to learn from it. */
export interface ProtectedCookie {
  name: string;
  value: string;
}

export interface BrowserCookies {
  header(
    url: string,
    signal: AbortSignal,
    protect: (cookies: ProtectedCookie[]) => void,
    nonSensitive?: NonSensitiveCookies,
  ): Promise<string>;
  store(
    url: string,
    headers: string[],
    signal: AbortSignal,
    protect: (cookies: ProtectedCookie[]) => void,
    nonSensitive?: NonSensitiveCookies,
  ): Promise<void>;
}

interface CookieSession {
  send?<R = unknown>(method: string, params?: object): Promise<R>;
}
interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  expires: number;
  partitionKey?: unknown;
}

function protectsCookie(
  url: URL,
  name: string,
  httpOnly: boolean | undefined,
  nonSensitive: NonSensitiveCookies | undefined,
): boolean {
  // Script accessibility alone never proves a cookie public. Require an exact
  // origin/name declaration, and fail closed on missing HttpOnly metadata.
  return (
    httpOnly !== false || nonSensitive?.origin !== url.origin || !nonSensitive.names.includes(name)
  );
}

export function createBrowserCookies(
  session: CookieSession,
  pageUrl: () => string,
): BrowserCookies {
  async function send<T>(method: string, params: object, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    if (!session.send) throw new Error("browser cookie bridge is unavailable");
    // CDP has no abort parameter. Bound the wait; a late read is discarded and
    // cannot start HTTP or schedule another cookie write after cancellation.
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(new Error("browser cookie operation cancelled"));
      signal.addEventListener("abort", abort, { once: true });
      session.send?.<T>(method, params).then(
        (value) => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        },
        () => {
          signal.removeEventListener("abort", abort);
          reject(new Error("browser cookie operation failed"));
        },
      );
    });
  }
  function scope(raw: string): URL {
    const url = new URL(raw);
    // Same-origin is deliberately stricter than same-site: native requests
    // have no navigation/initiator semantics. This makes Strict/Lax applicable
    // without claiming third-party, redirect-chain or partitioned-cookie support.
    if (
      !/^https?:$/.test(url.protocol) ||
      url.username ||
      url.password ||
      new URL(pageUrl()).origin !== url.origin
    )
      throw new Error("browser credentials require the current browser page's HTTP(S) origin");
    return url;
  }
  return {
    async header(raw, signal, protect, nonSensitive) {
      const url = scope(raw);
      const { cookies } = await send<{ cookies: BrowserCookie[] }>(
        "Network.getCookies",
        { urls: [raw] },
        signal,
      );
      signal.throwIfAborted();
      scope(raw);
      if (cookies.some((cookie) => cookie.partitionKey !== undefined))
        throw new Error("partitioned browser cookies are not supported by native REST");
      // Chromium performs URL applicability. Recheck expiry/Secure and path
      // ordering explicitly: CDP is a storage API, not an HTTP Cookie serializer.
      const applicable = cookies.filter(
        (c) =>
          (c.expires < 0 || c.expires > Date.now() / 1000) &&
          (!c.secure ||
            url.protocol === "https:" ||
            url.hostname === "localhost" ||
            url.hostname === "127.0.0.1"),
      );
      applicable.sort((a, b) => b.path.length - a.path.length);
      protect(
        applicable
          .filter((c) => protectsCookie(url, c.name, c.httpOnly, nonSensitive))
          .map((c) => ({ name: c.name, value: c.value })),
      );
      return applicable.map((c) => `${c.name}=${c.value}`).join("; ");
    },
    async store(raw, headers, signal, protect, nonSensitive) {
      const url = scope(raw);
      // A transient parser validates Set-Cookie against the response URL (PSL,
      // domain, default path, Max-Age precedence and prefixes). Chromium remains
      // the only persistent jar; no snapshot can overwrite concurrent updates.
      const parser = new CookieJar(undefined, { prefixSecurity: "silent" });
      for (const header of headers) {
        signal.throwIfAborted();
        if (/;\s*partitioned(?:;|$)/i.test(header))
          throw new Error("partitioned browser cookies are not supported by native REST");
        const c = parser.setCookieSync(header, raw, { ignoreError: true });
        if (!c) continue;
        if (c.sameSite === "none" && !c.secure) continue;
        if (
          c.secure &&
          url.protocol !== "https:" &&
          url.hostname !== "localhost" &&
          url.hostname !== "127.0.0.1"
        )
          continue;
        const secureSource =
          url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1";
        if (!secureSource) {
          // CDP writes simulate a secure source, bypassing HTTP's anti-overlay
          // check (NetworkHandler::SetCookie). A URL-scoped read cannot inspect
          // sibling hosts, so refuse Domain writes on insecure origins rather
          // than risk shadowing their Secure cookies.
          // https://chromium.googlesource.com/chromium/src/+/main/content/browser/devtools/protocol/network_handler.cc
          if (!c.hostOnly) throw new Error("Domain cookie updates require HTTPS for native REST");
          const probe = new URL(raw);
          probe.protocol = "https:";
          probe.pathname = c.path ?? "/";
          const { cookies: existing } = await send<{ cookies: BrowserCookie[] }>(
            "Network.getCookies",
            { urls: [probe.toString()] },
            signal,
          );
          if (existing.some((old) => old.secure && old.name === c.key)) continue;
        }
        if (protectsCookie(url, c.key, c.httpOnly, nonSensitive))
          protect([{ name: c.key, value: c.value }]);
        scope(raw);
        const expiry = c.expiryTime();
        const params = {
          name: c.key,
          value: c.value,
          path: c.path,
          // CDP infers Secure from an HTTPS url even without the attribute.
          // A bare domain preserves host-only scope; a leading dot means Domain.
          // Pass source metadata separately so a non-Secure HTTPS cookie stays so.
          domain: c.hostOnly ? c.domain : `.${c.domain}`,
          sourceScheme: secureSource ? "Secure" : "NonSecure",
          secure: c.secure,
          httpOnly: c.httpOnly,
          ...(c.sameSite
            ? {
                sameSite:
                  c.sameSite === "strict" ? "Strict" : c.sameSite === "lax" ? "Lax" : "None",
              }
            : {}),
          ...(expiry !== undefined && expiry !== Number.POSITIVE_INFINITY
            ? { expires: Math.max(1, expiry / 1000) }
            : {}),
        };
        const result = await send<{ success: boolean }>("Network.setCookie", params, signal);
        if (result.success === false) throw new Error("browser rejected a response cookie");
        signal.throwIfAborted();
      }
    },
  };
}
