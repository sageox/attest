import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { subActionPageSchema } from "../../src/contracts/runtime-envelope.js";
import { pageFactsFrom, templateRoute } from "../../src/executors/web-page-facts.js";

describe("templateRoute", () => {
  const cases: Array<[string, string, string | null]> = [
    ["keeps a plain path", "https://app.example/signup/verify", "/signup/verify"],
    ["roots an origin-only URL", "https://app.example", "/"],
    [
      "never reads the query or fragment, where apps park tokens",
      "https://app.example/invite?token=s3cr3t-T0KEN&email=a%40b.example#code=123456",
      "/invite",
    ],
    ["drops basic-auth userinfo", "https://admin:hunter2@app.example/admin", "/admin"],
    ["templates a numeric id", "https://app.example/teams/42/members", "/teams/:id/members"],
    [
      "templates a UUID in any case",
      "https://app.example/rec/0190F3A2-5B6C-7D8E-9F01-23456789ABCD/view",
      "/rec/:id/view",
    ],
    [
      "templates an email, encoded or not",
      "https://app.example/u/a%40b.example/x@y.example",
      "/u/:id/:id",
    ],
    [
      "templates long hex such as an ObjectId",
      "https://app.example/o/507f1f77bcf86cd799439011",
      "/o/:id",
    ],
    [
      "templates cuid, nanoid and prefixed-id tokens",
      "https://app.example/c/cjld2cjxh0000qzrmn831i7rn/n/V1StGXR8_Z5jdHi6B-myT/r/rec_01K4WX7B2C3D5F6G",
      "/c/:id/n/:id/r/:id",
    ],
    [
      "keeps words and slugs with no digits readable",
      "https://app.example/onboarding/violet-signs-up/abcdefabcdefabcd",
      "/onboarding/violet-signs-up/abcdefabcdefabcd",
    ],
    ["keeps a short versioned segment", "https://app.example/api/v2/docs", "/api/v2/docs"],
    [
      "keeps the type of a prefixed id so the server can recognize its digit-free siblings",
      "https://app.example/shop/shop_kxpm42rta9/orders/returns",
      "/shop/shop_:id/orders/returns",
    ],
    [
      "keeps a prefixed uuid's type",
      "https://app.example/plan/pln_01b3c9d2-4e7f-7a15-b2e6-6f2e8a1b4c07",
      "/plan/pln_:id",
    ],
    [
      "keeps underscore-joined words, which a single page cannot tell from a digit-free id",
      "https://app.example/oauth/v2_app/authorize/shop_qwvbnplkzx/access_tokens",
      "/oauth/v2_app/authorize/shop_qwvbnplkzx/access_tokens",
    ],
    ["keeps a trailing slash", "https://app.example/teams/", "/teams/"],
    ["refuses about:blank", "about:blank", null],
    ["refuses Chromium's synthetic error page", "chrome-error://chromewebdata/", null],
    ["refuses an unparseable URL", "not a url", null],
  ];
  for (const [name, url, want] of cases) {
    it(name, () => {
      expect(templateRoute(url)).toBe(want);
    });
  }

  it("cuts an over-long path on a segment boundary within 512 bytes", () => {
    const route = templateRoute(`https://app.example/${"segment/".repeat(80)}end`);
    expect(route).not.toBeNull();
    expect(Buffer.byteLength(route ?? "")).toBeLessThanOrEqual(512);
    expect(route?.startsWith("/segment/segment")).toBe(true);
    expect(route?.endsWith("segment")).toBe(true);
  });
});

describe("pageFactsFrom", () => {
  const outline = "header:banner(a:link),main:main(h1:heading,input:textbox)";
  const answer = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      href: "https://app.example/teams/7?x=1",
      title: "Verify email",
      width: 1280,
      height: 800,
      alert: true,
      outline,
      ...overrides,
    });

  it("combines the route with the in-page answer and hashes the outline host-side", () => {
    const page = pageFactsFrom(answer());
    expect(subActionPageSchema.parse(page)).toEqual({
      route: "/teams/:id",
      // Kept in the local report only; the export turns it into a site label.
      host: "app.example",
      title: "Verify email",
      viewport: { width: 1280, height: 800 },
      alert: true,
      structHash: createHash("sha256").update(outline).digest("hex").slice(0, 16),
    });
  });

  it("keeps a file:// page's path untemplated, marked as a file and with no host", () => {
    const page = pageFactsFrom(answer({ href: "file:///fixtures/app%201/7/index.html?t=1#x" }));
    expect(subActionPageSchema.parse(page)).toEqual({
      route: "/fixtures/app%201/7/index.html",
      scheme: "file",
      title: "Verify email",
      viewport: { width: 1280, height: 800 },
      alert: true,
      structHash: createHash("sha256").update(outline).digest("hex").slice(0, 16),
    });
  });

  it("states no structure for an empty outline instead of hashing nothing", () => {
    expect(pageFactsFrom(answer({ outline: "" }))?.structHash).toBe("");
  });

  const unusable: Array<[string, unknown]> = [
    ["a non-http page", answer({ href: "about:blank" })],
    ["a non-string answer", { title: "x" }],
    ["a file:// page on a remote host", answer({ href: "file://share.example/app/index.html" })],
    ["a file:// path past the route bound", answer({ href: `file:///${"d/".repeat(300)}x.html` })],
    ["malformed JSON", "{"],
    ["a zero viewport", answer({ width: 0 })],
    ["a fractional viewport", answer({ height: 800.5 })],
    ["an unknown key", answer({ extra: 1 })],
    ["a missing field", JSON.stringify({ title: "t", width: 1, height: 1, alert: false })],
  ];
  for (const [name, value] of unusable) {
    it(`records nothing for ${name}`, () => {
      expect(pageFactsFrom(value)).toBeUndefined();
    });
  }
});
