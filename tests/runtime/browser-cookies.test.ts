import { expect, it } from "vitest";
import { createBrowserCookies } from "../../src/runtime/browser-cookies.js";
import { SessionSecrets } from "../../src/runtime/session-secrets.js";
import { fakeCdpSession } from "../backends/shuru/fake-cdp.js";

const VALUE = "team_business_value";
const ORIGIN = "https://app.test";
const policy = { origin: ORIGIN, names: ["last_workspace"] };

it.each([
  { label: "declared business cookie", name: "last_workspace", httpOnly: false, masked: false },
  { label: "undeclared script-readable credential", name: "sid", httpOnly: false, masked: true },
  { label: "HttpOnly overrides declaration", name: "last_workspace", httpOnly: true, masked: true },
  { label: "case-sensitive name", name: "LAST_WORKSPACE", httpOnly: false, masked: true },
  {
    label: "missing metadata fails closed",
    name: "last_workspace",
    httpOnly: undefined,
    masked: true,
  },
])("cookie reads preserve transport and classify $label", async ({ name, httpOnly, masked }) => {
  const fake = fakeCdpSession({
    respond: async () => ({
      cookies: [
        { name, value: VALUE, domain: "app.test", path: "/", secure: true, expires: -1, httpOnly },
      ],
    }),
  });
  const bridge = createBrowserCookies(fake.session, () => ORIGIN);
  const secrets = new SessionSecrets();
  const header = await bridge.header(
    ORIGIN,
    new AbortController().signal,
    (cookies) => secrets.add(cookies.map((c) => c.value)),
    policy,
  );
  expect(header).toBe(`${name}=${VALUE}`);
  expect(secrets.redact(`/join/${VALUE}`)).toBe(`/join/${masked ? "<redacted-secret>" : VALUE}`);
});

it.each([ORIGIN, "https://other.test", "http://app.test", "https://app.test:8443"])(
  "cookie exceptions match the entire origin on reads and writes: %s",
  async (origin) => {
    const fake = fakeCdpSession({
      respond: async () => ({
        success: true,
        cookies: [
          {
            name: "last_workspace",
            value: VALUE,
            domain: "app.test",
            path: "/",
            secure: true,
            expires: -1,
            httpOnly: false,
          },
        ],
      }),
    });
    const bridge = createBrowserCookies(fake.session, () => ORIGIN);
    const configured = { ...policy, origin };
    for (const direction of ["read", "write"]) {
      const secrets = new SessionSecrets();
      const protect = (cookies: { value: string }[]) => secrets.add(cookies.map((c) => c.value));
      const signal = new AbortController().signal;
      if (direction === "read") await bridge.header(ORIGIN, signal, protect, configured);
      else
        await bridge.store(
          ORIGIN,
          [`last_workspace=${VALUE}; Secure; Path=/`],
          signal,
          protect,
          configured,
        );
      expect(secrets.redact(VALUE)).toBe(origin === ORIGIN ? VALUE : "<redacted-secret>");
    }
  },
);

it("response cookie classification preserves old credentials and protects rotations", async () => {
  const fake = fakeCdpSession();
  const bridge = createBrowserCookies(fake.session, () => ORIGIN);
  const secrets = new SessionSecrets();
  secrets.add([VALUE]);
  const signal = new AbortController().signal;
  await bridge.store(
    ORIGIN,
    [
      `last_workspace=${VALUE}; Secure`,
      "last_workspace=next_business_value; Secure",
      "last_workspace=rotated_credential; Secure; HttpOnly",
      "sid=script_readable_credential; Secure",
    ],
    signal,
    (cookies) => secrets.add(cookies.map((c) => c.value)),
    policy,
  );
  expect(secrets.redact(VALUE)).toBe("<redacted-secret>");
  expect(secrets.redact("next_business_value")).toBe("next_business_value");
  expect(secrets.redact("rotated_credential")).toBe("<redacted-secret>");
  expect(secrets.redact("script_readable_credential")).toBe("<redacted-secret>");
  expect(fake.sent).toEqual(Array(4).fill("Network.setCookie"));
});
