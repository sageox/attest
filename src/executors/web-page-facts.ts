/**
 * Page facts for the publication run map. The browser half is one
 * self-contained expression, because the driver's `evaluate` takes source
 * text; hashing happens host-side, because `crypto.subtle` is unavailable on
 * the plain-http origins a system under test commonly serves.
 */
import { createHash } from "node:crypto";
import { z } from "zod";

import type { SubActionPage } from "../contracts/runtime-envelope.js";

/** Bound route metadata so a long browser URL cannot overwhelm the manifest. */
const MAX_ROUTE_BYTES = 512;

/**
 * Collected in the page as one bounded walk:
 *  - outline nodes are landmarks, headings, controls, lists, tables and the
 *    ARIA roles in `ROLES`; each is `tag:role`, nested under its nearest
 *    outline ancestor, with no text and no attribute value, so two personas'
 *    data on one screen produce one outline;
 *  - consecutive identical siblings collapse to one, so a list of 3 projects
 *    and a list of 5 are the same screen;
 *  - alert-like regions append `+` when they hold text, so an empty live
 *    region and one showing a message differ;
 *  - hidden, aria-hidden and unrendered nodes are left out; the walk stops
 *    after `MAX_VISIT` elements, so the same DOM truncates the same way.
 */
export const PAGE_FACTS_EXPRESSION = `(function () {
  var MAX_VISIT = 20000;
  var ROLES = " alert alertdialog banner button checkbox combobox complementary contentinfo dialog form grid heading link list listbox main menu menubar menuitem menuitemcheckbox menuitemradio navigation option progressbar radio radiogroup region search searchbox slider spinbutton status switch tab table tablist tabpanel textbox toolbar tree treegrid treeitem ";
  var TAGS = { header: "banner", footer: "contentinfo", nav: "navigation", main: "main", aside: "complementary", form: "form", dialog: "dialog", h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading", button: "button", textarea: "textbox", summary: "button", ul: "list", ol: "list", table: "table" };
  var INPUTS = { checkbox: "checkbox", radio: "radio", button: "button", submit: "button", reset: "button", image: "button", range: "slider", number: "spinbutton", search: "searchbox", file: "button", color: "button" };
  var visited = 0;
  var alert = false;
  var embedded = false;
  function roleOf(el, tag) {
    var explicit = (el.getAttribute("role") || "").trim().toLowerCase().split(/\\s+/)[0];
    if (explicit && ROLES.indexOf(" " + explicit + " ") >= 0) return explicit;
    if ((el.getAttribute("aria-live") || "").trim().toLowerCase() === "assertive") return "alert";
    if (tag === "a") return el.hasAttribute("href") ? "link" : null;
    if (tag === "input") {
      var type = (el.getAttribute("type") || "text").toLowerCase();
      return type === "hidden" ? null : INPUTS[type] || "textbox";
    }
    if (tag === "select") return el.multiple || el.size > 1 ? "listbox" : "combobox";
    var editable = el.getAttribute("contenteditable");
    if (editable === "" || editable === "true") return "textbox";
    return TAGS[tag] || null;
  }
  function shown(el) {
    if (el.getClientRects().length === 0) return false;
    return window.getComputedStyle(el).visibility !== "hidden";
  }
  function collapse(list) {
    var out = [];
    for (var i = 0; i < list.length; i++) if (i === 0 || list[i] !== list[i - 1]) out.push(list[i]);
    return out;
  }
  function walk(node, out) {
    for (var el = node.firstElementChild; el; el = el.nextElementSibling) {
      if (++visited > MAX_VISIT) return;
      if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") continue;
      var tag = el.localName;
      if (tag === "script" || tag === "style" || tag === "template" || tag === "noscript") continue;
      // embedded documents are not in this walk; let pixels decide their screen.
      if ((tag === "iframe" || tag === "object" || tag === "embed") && shown(el)) embedded = true;
      var kids = [];
      walk(el, kids);
      if (el.shadowRoot) walk(el.shadowRoot, kids);
      var role = roleOf(el, tag);
      if (role && shown(el)) {
        var token = tag + ":" + role;
        var assertive = (el.getAttribute("aria-live") || "").trim().toLowerCase() === "assertive";
        if (assertive || role === "alert" || role === "alertdialog" || role === "status") {
          var said = (el.textContent || "").trim() !== "";
          if (said) token += "+";
          if (said && (assertive || role !== "status")) alert = true;
        }
        kids = collapse(kids);
        out.push(kids.length ? token + "(" + kids.join(",") + ")" : token);
      } else {
        for (var i = 0; i < kids.length; i++) out.push(kids[i]);
      }
    }
  }
  var root = [];
  walk(document.body || document.documentElement, root);
  return JSON.stringify({
    href: String(location.href),
    title: String(document.title || "").slice(0, 1024),
    width: window.innerWidth,
    height: window.innerHeight,
    alert: alert,
    outline: embedded ? "" : collapse(root).join(",")
  });
})()`;

const answerSchema = z.strictObject({
  href: z.string(),
  title: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  alert: z.boolean(),
  outline: z.string(),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX = /^[0-9a-f]{12,}$/i;
const TOKEN = /^[A-Za-z0-9_-]{16,}$/;

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Whether a path segment names one record rather than one screen. Digits are
 * required for the hex and token shapes so that long words and slugs
 * (`violet-signs-up`, `onboarding`) keep the route readable.
 */
function idLike(segment: string): boolean {
  const value = decodeSegment(segment);
  if (value === "") return false;
  if (/^\d+$/.test(value) || UUID.test(value) || value.includes("@")) return true;
  if (!/\d/.test(value)) return false;
  return LONG_HEX.test(value) || (TOKEN.test(value) && /[A-Za-z]/.test(value));
}

// Type-prefixed ids (team_<id>, pln_<uuid>). The body floor of 6 keeps
// word pairs like v2_app out; requiring a digit keeps access_tokens out.
const PREFIXED = /^([a-z][a-z0-9]{0,11})_([a-z0-9][a-z0-9-]{5,})$/;

/**
 * The segment as the map stores it. A type-prefixed id keeps its type
 * (`team_:id`), which lets a consumer of the map recognize the same type's
 * ids that have no digit.
 */
export function templateSegment(segment: string): string {
  const prefixed = PREFIXED.exec(decodeSegment(segment));
  if (prefixed !== null && /\d/.test(prefixed[2])) return `${prefixed[1]}_:id`;
  return idLike(segment) ? ":id" : segment;
}

/**
 * The map route for a page URL: the path only (query, fragment and userinfo
 * are where apps park tokens), id-like segments templated to `:id`, cut on a
 * segment boundary within `MAX_ROUTE_BYTES`. `null` for a non-http(s) page
 * (`about:blank`, `chrome-error://`).
 */
export function templateRoute(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // An http(s) pathname always starts with "/" and is percent-encoded ASCII.
  let route = url.pathname.split("/").map(templateSegment).join("/");
  if (Buffer.byteLength(route) > MAX_ROUTE_BYTES) {
    route = route.slice(0, MAX_ROUTE_BYTES);
    route = route.slice(0, Math.max(1, route.lastIndexOf("/")));
  }
  return route;
}

/**
 * The route for a `file://` page: its path as-is. Not templated, because the
 * export matches it against declared fixture locations, which are authored
 * paths, not record ids. `null` past `MAX_ROUTE_BYTES`: a cut path names no
 * fixture.
 */
function fileRoute(url: URL): string | null {
  if (url.host !== "") return null;
  return Buffer.byteLength(url.pathname) > MAX_ROUTE_BYTES ? null : url.pathname;
}

/** Decodes one document snapshot, or `undefined` if its facts or URL are unusable. */
export function pageFactsFrom(answer: unknown): SubActionPage | undefined {
  if (typeof answer !== "string") return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(answer);
  } catch {
    return undefined;
  }
  const parsed = answerSchema.safeParse(decoded);
  if (!parsed.success) return undefined;
  const { href, title, width, height, alert, outline } = parsed.data;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  const isFile = url.protocol === "file:";
  const route = isFile ? fileRoute(url) : templateRoute(href);
  if (route === null) return undefined;
  return {
    route,
    // A file page has no host, and a `host` would only be a site label anyway.
    ...(isFile ? { scheme: "file" as const } : { host: url.host.toLowerCase() }),
    title,
    viewport: { width, height },
    alert,
    // An empty outline (a canvas app, a blank page) says nothing about which
    // screen this is; "" lets the dHash decide instead of merging every blank.
    structHash:
      outline === "" ? "" : createHash("sha256").update(outline).digest("hex").slice(0, 16),
  };
}
