/**
 * The control inventory's collector (ADR-009 D5): what a page OFFERS (one
 * in-page walk after an action), what the driver USED (a recorder that reads a
 * control's identity at the moment it acts), and what a submit SENT.
 *
 * Nothing here reads a field's value. Every string that leaves the page is an
 * identity part (role, accessible name, container label), a closed value, or
 * a field NAME. The in-page code never touches `.value`, `.checked`,
 * `.selectedOptions`, an option's text or a contenteditable's content, and
 * accessible-name sources that would (a referenced textbox, a select inside a
 * label) are skipped rather than read.
 */
import { z } from "zod";

import type { DeviceProfileName } from "../contracts/device-profile.js";
import {
  CHROME_PAGE,
  type ControlCapture,
  type ControlRole,
  type ControlUse,
  INVENTORY_LIMITS,
  type OfferedControl,
  type Sent,
  controlRoleSchema,
} from "../contracts/inventory.js";
import { templateSegment } from "./id-segments.js";
import { templateRoute } from "./web-page-facts.js";

/**
 * Identity source shared by the offered walk and the use recorder, so a control
 * is named the same way whether it was merely shown or acted on (D7 compares
 * the two by exact key). Plain ES5-style functions in a raw string: it is
 * evaluated in the page, where no compiler helper exists.
 *
 * Container rule (S3): the nearest ancestor that is a form (`form <action>`),
 * a named dialog, a menu or listbox, or a landmark, in that precedence at one
 * element. A form that owns the control by its `form` attribute wins outright.
 */
const IDENTITY_SOURCE = String.raw`
  var CONTROL_ROLES = { button: 1, checkbox: 1, combobox: 1, link: 1, listbox: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, option: 1, radio: 1, searchbox: 1, slider: 1, spinbutton: 1, switch: 1, tab: 1, textbox: 1 };
  var INPUT_ROLES = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', image: 'button', range: 'slider', number: 'spinbutton', search: 'searchbox', file: 'button', color: 'button' };
  var CONTENT_NAMED = { button: 1, link: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, tab: 1, option: 1, switch: 1, checkbox: 1, radio: 1 };
  var SKIP_TAGS = { script: 1, style: 1, template: 1, noscript: 1 };
  var SCOPING = { article: 1, aside: 1, main: 1, nav: 1, section: 1 };
  var NAME_MAX = 128;
  function parentOf(el) {
    if (el.parentElement) return el.parentElement;
    var root = el.getRootNode && el.getRootNode();
    return root && root.host ? root.host : null;
  }
  function tidy(text) {
    // control characters too: the unit separator keys an identity (devices/inventory.ts controlKey)
    var out = String(text).replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
    try { out = out.normalize('NFC'); } catch (e) {}
    return out.slice(0, NAME_MAX);
  }
  function firstToken(value) {
    return (value || '').trim().toLowerCase().split(/\s+/)[0];
  }
  function isFieldLike(el) {
    var tag = el.localName;
    return tag === 'input' || tag === 'select' || tag === 'textarea' || el.isContentEditable === true;
  }
  function roleOf(el) {
    var tag = el.localName;
    var explicit = firstToken(el.getAttribute('role'));
    if (explicit && CONTROL_ROLES[explicit] === 1) return explicit;
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : null;
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'input') {
      var type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'hidden') return null;
      return INPUT_ROLES[type] || 'textbox';
    }
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    var editable = el.getAttribute('contenteditable');
    if (editable === '' || editable === 'true' || editable === 'plaintext-only') return 'textbox';
    return null;
  }
  function shown(el) {
    if (el.getClientRects().length === 0) return false;
    return window.getComputedStyle(el).visibility !== 'hidden';
  }
  function enabled(el) {
    if (el.getAttribute('aria-disabled') === 'true') return false;
    try { return !el.matches(':disabled'); } catch (e) { return true; }
  }
  // Text of a subtree, never a field's content: inputs, selects, textareas and
  // contenteditable regions are skipped, so a label that wraps its input
  // contributes only its own words.
  function textOf(node, depth) {
    var out = '';
    if (depth > 20) return out;
    for (var c = node.firstChild; c; c = c.nextSibling) {
      if (out.length > 600) break;
      if (c.nodeType === 3) { out += c.data; continue; }
      if (c.nodeType !== 1) continue;
      var tag = c.localName;
      if (SKIP_TAGS[tag] === 1) continue;
      if (c.hasAttribute('hidden') || c.getAttribute('aria-hidden') === 'true') continue;
      if (isFieldLike(c)) continue;
      if (tag === 'img') { out += ' ' + (c.getAttribute('alt') || '') + ' '; continue; }
      if (tag === 'br') { out += ' '; continue; }
      out += textOf(c, depth + 1);
    }
    return out;
  }
  function referencedText(el, attribute) {
    var ids = el.getAttribute(attribute);
    if (!ids) return '';
    var root = el.getRootNode();
    var parts = [];
    var list = ids.split(/\s+/);
    for (var i = 0; i < list.length && i < 8; i++) {
      var node = list[i] && root.getElementById ? root.getElementById(list[i]) : null;
      if (node && !isFieldLike(node)) parts.push(textOf(node, 0));
    }
    return tidy(parts.join(' '));
  }
  function nameOf(el, role) {
    var name = referencedText(el, 'aria-labelledby');
    if (name) return name;
    name = tidy(el.getAttribute('aria-label') || '');
    if (name) return name;
    var tag = el.localName;
    if (el.labels && el.labels.length > 0) {
      var parts = [];
      for (var i = 0; i < el.labels.length && i < 4; i++) parts.push(textOf(el.labels[i], 0));
      name = tidy(parts.join(' '));
      if (name) return name;
    }
    if (tag === 'input') {
      var type = (el.getAttribute('type') || 'text').toLowerCase();
      // author-written button text only: a text input's value attribute is its content
      if (type === 'submit' || type === 'reset' || type === 'button') name = tidy(el.getAttribute('value') || '');
      else if (type === 'image') name = tidy(el.getAttribute('alt') || '');
      if (name) return name;
    } else if (CONTENT_NAMED[role] === 1 && !isFieldLike(el)) {
      name = tidy(textOf(el, 0));
      if (name) return name;
    }
    name = tidy(el.getAttribute('title') || '');
    if (name) return name;
    return tidy(el.getAttribute('placeholder') || '');
  }
  function absolute(url) {
    try { return new URL(url || '', document.baseURI).href.slice(0, 1024); } catch (e) { return ''; }
  }
  function landmarkRole(a) {
    var tag = a.localName;
    var explicit = firstToken(a.getAttribute('role'));
    if (explicit) return explicit;
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'aside') return 'complementary';
    if (tag === 'search') return 'search';
    if (tag === 'dialog') return 'dialog';
    if (tag === 'section') return 'region';
    if (tag === 'header' || tag === 'footer') {
      for (var p = parentOf(a), n = 0; p && n < 64; p = parentOf(p), n++)
        if (SCOPING[p.localName] === 1) return null;
      return tag === 'header' ? 'banner' : 'contentinfo';
    }
    return null;
  }
  function labelOf(a) {
    var name = referencedText(a, 'aria-labelledby');
    return name || tidy(a.getAttribute('aria-label') || '');
  }
  // region, form and dialog are landmarks only with a name; the rest only need the role.
  function containerLabel(a) {
    var role = landmarkRole(a);
    if (!role) return null;
    var name = labelOf(a);
    if (role === 'region' || role === 'form' || role === 'dialog' || role === 'alertdialog')
      return name ? role + ' "' + name + '"' : null;
    if (role === 'menu' || role === 'menubar' || role === 'listbox')
      return name ? role + ' "' + name + '"' : role;
    if (role === 'banner' || role === 'complementary' || role === 'contentinfo' || role === 'main' || role === 'navigation' || role === 'search')
      return name ? role + ' "' + name + '"' : role;
    return null;
  }
  function containerOf(el) {
    if (el.form && !el.form.contains(el)) return { form: absolute(el.form.getAttribute('action')) };
    for (var a = parentOf(el), n = 0; a && n < 64; a = parentOf(a), n++) {
      if (a.localName === 'form') return { form: absolute(a.getAttribute('action')) };
      var label = containerLabel(a);
      if (label) return { label: label };
    }
    return null;
  }
  // Separate from containerOf: a menu or form inside a nav is the nearest container,
  // but the control is still chrome and must not be keyed by page.
  function inChrome(el) {
    for (var a = parentOf(el), n = 0; a && n < 64; a = parentOf(a), n++) {
      var role = landmarkRole(a);
      if (role === 'banner' || role === 'navigation' || role === 'contentinfo') return true;
    }
    return false;
  }
`;

/**
 * One in-page walk of the controls the page offers right now, as JSON text.
 * Same discipline as the page facts walk (light DOM plus open shadow roots,
 * hidden and inert subtrees skipped, one visit cap) so the two readings agree
 * about what is on the screen.
 */
export const CONTROLS_EXPRESSION = `(function () {
  var MAX_VISIT = 20000;
  var MAX_CONTROLS = 3000;
  var INPUT_MODES = ' none text decimal numeric tel search email url ';
  ${IDENTITY_SOURCE}
  var visited = 0;
  var capped = false;
  var found = [];
  function fieldOf(el) {
    var tag = el.localName;
    var type;
    if (tag === 'input') type = (el.getAttribute('type') || 'text').toLowerCase();
    else if (tag === 'select' || tag === 'textarea') type = tag;
    else if (el.isContentEditable === true) type = 'contenteditable';
    else return null;
    var mode = (el.getAttribute('inputmode') || '').trim().toLowerCase();
    var key = el.getAttribute('name');
    return {
      type: type,
      required: el.required === true || el.getAttribute('aria-required') === 'true',
      inputMode: mode && INPUT_MODES.indexOf(' ' + mode + ' ') >= 0 ? mode : undefined,
      key: key ? key : undefined
    };
  }
  function walk(node) {
    for (var el = node.firstElementChild; el; el = el.nextElementSibling) {
      if (capped) return;
      if (++visited > MAX_VISIT) { capped = true; return; }
      if (el.hasAttribute('hidden') || el.hasAttribute('inert') || el.getAttribute('aria-hidden') === 'true') continue;
      if (SKIP_TAGS[el.localName] === 1) continue;
      var role = roleOf(el);
      if (role && enabled(el) && shown(el)) {
        if (found.length >= MAX_CONTROLS) { capped = true; return; }
        found.push({ role: role, name: nameOf(el, role), container: containerOf(el), chrome: inChrome(el) ? true : undefined, field: fieldOf(el) });
      }
      walk(el);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  }
  walk(document.body || document.documentElement);
  return JSON.stringify({ href: String(location.href), capped: capped, controls: found });
})()`;

/**
 * The in-page recorder for what the driver USED. Installed on every new
 * document; it reads the target's identity when the event fires (the page may
 * be gone a moment later) and hands one JSON line to a CDP binding, which
 * crosses to the guest before a navigation unloads the document.
 *
 *  - Only `isTrusted` events count: a click or key the driver sends through
 *    CDP is trusted, a page script's own `dispatchEvent` is not. `act` fills
 *    through script events in places, so those are missed; that limit is the
 *    price of a page being unable to forge coverage for a control.
 *  - The binding is taken into a closure and deleted from `window`, so page
 *    script that runs later cannot find it. Its name is random per session as
 *    a second line, and a hostile page can still be faster than this script
 *    only by running before the document exists.
 *  - Top frame only: the offered walk reads the top document, and a control in
 *    an iframe would otherwise carry the iframe's page.
 */
export function useRecorderScript(bindingName: string): string {
  return `(function () {
  if (window.top !== window) return;
  var send = window[${JSON.stringify(bindingName)}];
  if (typeof send !== 'function') return;
  try { delete window[${JSON.stringify(bindingName)}]; } catch (e) {}
  var MAX_SAME_CHECK = 2000;
  ${IDENTITY_SOURCE}
  var typedInto = new WeakSet();
  function originOf(event) {
    var path = event.composedPath ? event.composedPath() : [];
    return path.length > 0 ? path[0] : event.target;
  }
  function controlOf(node) {
    if (node && node.nodeType !== 1) node = node.parentElement;
    for (var el = node, n = 0; el && n < 12; el = parentOf(el), n++) {
      if (el.localName === 'label' && el.control) return el.control;
      if (roleOf(el)) return el;
    }
    return null;
  }
  // More than one shown control with this identity: the use does not say which.
  function shareIdentity(role, name, containerKey) {
    var count = 0;
    var visited = 0;
    function walk(node) {
      for (var el = node.firstElementChild; el; el = el.nextElementSibling) {
        if (++visited > MAX_SAME_CHECK) return true;
        if (el.hasAttribute('hidden') || el.hasAttribute('inert') || el.getAttribute('aria-hidden') === 'true') continue;
        if (SKIP_TAGS[el.localName] === 1) continue;
        if (roleOf(el) === role && enabled(el) && shown(el) && nameOf(el, role) === name && JSON.stringify(containerOf(el)) === containerKey && ++count > 1) return true;
        if (walk(el)) return true;
        if (el.shadowRoot && walk(el.shadowRoot)) return true;
      }
      return false;
    }
    walk(document.body || document.documentElement);
    return count > 1;
  }
  function post(message) {
    try { send(JSON.stringify(message)); } catch (e) {}
  }
  function use(via, el) {
    try {
      var role = el && roleOf(el);
      if (!role) return;
      var name = nameOf(el, role);
      var container = containerOf(el);
      var message = { t: 'use', via: via, role: role, name: name, container: container, chrome: inChrome(el) ? true : undefined, href: String(location.href) };
      if (shareIdentity(role, name, JSON.stringify(container))) message.ambiguous = true;
      post(message);
    } catch (e) {}
  }
  function names(form) {
    var out = [];
    var elements = form.elements;
    for (var i = 0; i < elements.length && out.length < 64; i++) {
      var el = elements[i];
      var tag = el.localName;
      if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') continue;
      if (el.disabled || !el.name) continue;
      var type = (el.getAttribute('type') || '').toLowerCase();
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') continue;
      out.push(String(el.name).slice(0, 64));
    }
    return out;
  }
  window.addEventListener('click', function (e) {
    if (e.isTrusted) use('click', controlOf(originOf(e)));
  }, true);
  window.addEventListener('input', function (e) {
    if (!e.isTrusted) return;
    var el = controlOf(originOf(e));
    if (el && !typedInto.has(el)) { typedInto.add(el); use('input', el); }
  }, true);
  window.addEventListener('change', function (e) {
    if (e.isTrusted) use('change', controlOf(originOf(e)));
  }, true);
  window.addEventListener('keydown', function (e) {
    if (e.isTrusted && (e.key === 'Enter' || e.key === ' ')) use('key', controlOf(originOf(e)));
  }, true);
  window.addEventListener('submit', function (e) {
    if (!e.isTrusted) return;
    var form = e.target;
    if (!form || form.localName !== 'form') return;
    var submitter = e.submitter || null;
    var method = ((submitter && submitter.getAttribute('formmethod')) || form.getAttribute('method') || 'get').toUpperCase();
    if (method !== 'DIALOG') {
      var action = (submitter && submitter.getAttribute('formaction')) || form.getAttribute('action');
      post({ t: 'form', method: method, action: absolute(action), keys: names(form) });
    }
    if (submitter) use('submit', submitter);
  }, true);
})()`;
}

/** What the page's recorder sends: a use, or a form submission. Closed on both sides. */
const rawContainerSchema = z
  .union([
    z.strictObject({ form: z.string().max(2048) }),
    z.strictObject({ label: z.string().max(512) }),
  ])
  .nullable();

const rawUseSchema = z.strictObject({
  t: z.literal("use"),
  via: z.enum(["click", "input", "change", "submit", "key"]),
  role: controlRoleSchema,
  name: z.string().max(512),
  container: rawContainerSchema,
  chrome: z.literal(true).optional(),
  href: z.string().max(2048),
  ambiguous: z.literal(true).optional(),
});

const rawFormSchema = z.strictObject({
  t: z.literal("form"),
  method: z.string().regex(/^[A-Z]{1,16}$/),
  action: z.string().max(2048),
  keys: z.array(z.string().max(256)).max(64),
});

const recorderMessageSchema = z.discriminatedUnion("t", [rawUseSchema, rawFormSchema]);

export type RawUse = z.infer<typeof rawUseSchema>;
export type RawForm = z.infer<typeof rawFormSchema>;
export type RecorderMessage = z.infer<typeof recorderMessageSchema>;

/** A page can call a binding with anything; a payload past this is not ours. */
const MAX_RECORDER_PAYLOAD_CHARS = 16 * 1024;

/** Entries kept for the cursor window; one action rarely makes ten. */
export const USE_RING_CAPACITY = 512;

/** The slice of a CDP session the recorder needs; the guest's own session satisfies it. */
export interface RecorderSession {
  on<P = unknown>(event: string, handler: (params: P) => void): void;
  off?<P = unknown>(event: string, handler: (params: P) => void): void;
  send?<R = unknown>(method: string, params?: object): Promise<R>;
}

export interface UseRecorder {
  /** Settles once the binding and the document script are installed. */
  ready: Promise<void>;
  mark(): number;
  since(mark: number): { messages: RecorderMessage[]; lost: boolean };
  dispose(): void;
}

/**
 * Installs {@link useRecorderScript} for the session and keeps a ring of what
 * it reports. Failures to install leave the ring empty, never throw: the
 * inventory annotates a run and must not decide it.
 */
export function createUseRecorder(
  session: RecorderSession,
  bindingName = `__attestUse_${randomHex(16)}`,
): UseRecorder {
  const ring: RecorderMessage[] = [];
  let total = 0;
  const onBinding = (event: { name?: unknown; payload?: unknown }) => {
    if (event.name !== bindingName || typeof event.payload !== "string") return;
    if (event.payload.length > MAX_RECORDER_PAYLOAD_CHARS) return;
    try {
      const parsed = recorderMessageSchema.safeParse(JSON.parse(event.payload));
      if (!parsed.success) return;
      ring.push(parsed.data);
      total++;
      if (ring.length > USE_RING_CAPACITY) ring.shift();
    } catch {
      // not ours
    }
  };
  session.on("Runtime.bindingCalled", onBinding);
  const send = session.send?.bind(session);
  const ready =
    send === undefined
      ? Promise.resolve()
      : (async () => {
          await send("Runtime.enable");
          await send("Runtime.addBinding", { name: bindingName });
          await send("Page.addScriptToEvaluateOnNewDocument", {
            source: useRecorderScript(bindingName),
          });
        })().catch(() => undefined);
  return {
    ready,
    mark: () => total,
    since(mark) {
      const oldest = total - ring.length;
      return { messages: ring.slice(Math.max(mark, oldest) - oldest), lost: mark < oldest };
    },
    dispose: () => session.off?.("Runtime.bindingCalled", onBinding),
  };
}

function randomHex(chars: number): string {
  let out = "";
  while (out.length < chars) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}

// ---- host side: raw page output to the contract's shapes ----

const rawControlSchema = z.strictObject({
  role: controlRoleSchema,
  name: z.string(),
  container: rawContainerSchema,
  chrome: z.literal(true).optional(),
  field: z
    .strictObject({
      type: z.string(),
      required: z.boolean(),
      inputMode: z.string().optional(),
      key: z.string().optional(),
    })
    .nullable(),
});

const offeredAnswerSchema = z.strictObject({
  href: z.string(),
  capped: z.boolean(),
  controls: z.array(rawControlSchema),
});

const CHROME_LANDMARK = /^(banner|navigation|contentinfo)( |$)/;
const INPUT_MODES: ReadonlySet<string> = new Set([
  "none",
  "text",
  "decimal",
  "numeric",
  "tel",
  "search",
  "email",
  "url",
]);

/** Identity text is bounded again here: the page is the untrusted side. */
function tidy(text: string, max: number): string {
  return (
    text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is being removed
      .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
      .trim()
      .normalize("NFC")
      .slice(0, max)
  );
}

/** The path of an action URL, templated like a page route; `form` alone when unusable. */
function containerOf(raw: z.infer<typeof rawContainerSchema>): string {
  if (raw === null) return "";
  if ("label" in raw) return tidy(raw.label, INVENTORY_LIMITS.containerChars);
  const path = raw.form === "" ? null : templateRoute(raw.form);
  return tidy(path === null ? "form" : `form ${path}`, INVENTORY_LIMITS.containerChars);
}

/**
 * Chrome (S4) is shared across pages: a responsive menu is on every screen, so
 * keying it by the page it happened to be read on would make the same menu a
 * different control on each page.
 */
function pageOf(href: string, container: string, chrome: boolean): string | undefined {
  const route = templateRoute(href);
  if (route === null) return undefined;
  return chrome || CHROME_LANDMARK.test(container) ? CHROME_PAGE : route;
}

function identityOf(
  href: string,
  role: ControlRole,
  name: string,
  rawContainer: z.infer<typeof rawContainerSchema>,
  chrome: boolean,
) {
  const container = containerOf(rawContainer);
  const page = pageOf(href, container, chrome);
  if (page === undefined) return undefined;
  return { page, container, role, name: tidy(name, INVENTORY_LIMITS.nameChars) };
}

/** Field and form-field names are ids when they look like one: `item[3f2a…]` must not make a key per record. */
function keyName(raw: string): string | undefined {
  const key = tidy(raw, INVENTORY_LIMITS.keyChars);
  return key === "" ? undefined : templateSegment(key);
}

/**
 * Decodes the offered walk's answer. `undefined` for anything unusable (a
 * non-string, malformed JSON, a non-http page): the inventory is then absent
 * for this action, never an error.
 */
export function offeredFrom(
  answer: unknown,
): { offered: OfferedControl[]; truncated: boolean } | undefined {
  if (typeof answer !== "string") return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(answer);
  } catch {
    return undefined;
  }
  const parsed = offeredAnswerSchema.safeParse(decoded);
  if (!parsed.success) return undefined;
  const byIdentity = new Map<string, OfferedControl>();
  for (const raw of parsed.data.controls) {
    const identity = identityOf(
      parsed.data.href,
      raw.role,
      raw.name,
      raw.container,
      raw.chrome === true,
    );
    if (identity === undefined) return undefined;
    const id = JSON.stringify(identity);
    const seen = byIdentity.get(id);
    if (seen !== undefined) {
      seen.count = (seen.count ?? 1) + 1;
      continue;
    }
    const control: OfferedControl = { ...identity };
    if (raw.field !== null) {
      const key = raw.field.key === undefined ? undefined : keyName(raw.field.key);
      const mode = raw.field.inputMode;
      control.field = {
        type: /^[a-z-]{1,24}$/.test(raw.field.type) ? raw.field.type : "text",
        required: raw.field.required,
        ...(mode !== undefined && INPUT_MODES.has(mode)
          ? { inputMode: mode as NonNullable<OfferedControl["field"]>["inputMode"] }
          : {}),
        ...(key === undefined ? {} : { key }),
      };
    }
    byIdentity.set(id, control);
  }
  const all = [...byIdentity.values()];
  const cap = INVENTORY_LIMITS.capture.offered;
  return {
    offered: all.slice(0, cap),
    truncated: parsed.data.capped || all.length > cap,
  };
}

function sortedKeys(keys: readonly string[]): string[] {
  const out = new Set<string>();
  for (const key of keys) {
    const name = keyName(key);
    if (name !== undefined) out.add(name);
  }
  return [...out].sort().slice(0, INVENTORY_LIMITS.keys);
}

/** What the guest's rings held for one action: recorder messages and requests. */
export interface RawActivity {
  messages: readonly RecorderMessage[];
  requests: readonly { method: string; url: string; keys: readonly string[] }[];
  /** Whichever ring evicted entries before they were read. */
  lost: boolean;
}

/**
 * The use and sent lists of one capture from the guest's rings.
 *
 * A form submit is also a Document request to the same place; the form's
 * entry wins because its names are exactly what the submit carried, and a
 * second `request` row for the same (method, path) would only repeat it.
 * Requests are kept for the page's own host only: third-party beacons are not
 * the app's behavior and differ by device for reasons the suite cannot act on.
 */
export function activityFrom(
  activity: RawActivity,
  pageUrl: string | undefined,
): { used: ControlUse[]; sent: Sent[]; truncated: ("used" | "sent")[] } {
  const used = new Map<string, ControlUse>();
  const sent = new Map<string, Sent>();
  for (const message of activity.messages) {
    if (message.t === "use") {
      const identity = identityOf(
        message.href,
        message.role,
        message.name,
        message.container,
        message.chrome === true,
      );
      if (identity === undefined) continue;
      const id = JSON.stringify([identity, message.via]);
      const seen = used.get(id);
      if (seen !== undefined) {
        if (message.ambiguous === true) seen.ambiguous = true;
        continue;
      }
      used.set(id, {
        ...identity,
        via: message.via,
        ...(message.ambiguous === true ? { ambiguous: true as const } : {}),
      });
    } else {
      const path = message.action === "" ? null : templateRoute(message.action);
      if (path === null) continue;
      const id = JSON.stringify(["form", message.method, path]);
      const seen = sent.get(id);
      const keys = sortedKeys([...(seen?.keys ?? []), ...message.keys]);
      sent.set(id, { kind: "form", method: message.method, path, keys });
    }
  }
  let host: string | undefined;
  try {
    host = pageUrl === undefined ? undefined : new URL(pageUrl).host;
  } catch {
    host = undefined;
  }
  for (const request of activity.requests) {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      continue;
    }
    if (host !== undefined && url.host !== host) continue;
    const path = templateRoute(request.url);
    if (path === null) continue;
    if (sent.has(JSON.stringify(["form", request.method, path]))) continue;
    const id = JSON.stringify(["request", request.method, path]);
    const seen = sent.get(id);
    sent.set(id, {
      kind: "request",
      method: request.method,
      path,
      keys: sortedKeys([...(seen?.keys ?? []), ...request.keys]),
    });
  }
  const truncated: ("used" | "sent")[] = [];
  const usedList = [...used.values()];
  const sentList = [...sent.values()];
  if (usedList.length > INVENTORY_LIMITS.capture.used || activity.lost) truncated.push("used");
  if (sentList.length > INVENTORY_LIMITS.capture.sent || activity.lost) truncated.push("sent");
  return {
    used: usedList.slice(0, INVENTORY_LIMITS.capture.used),
    sent: sentList.slice(0, INVENTORY_LIMITS.capture.sent),
    truncated: [...new Set(truncated)],
  };
}

/** One action's `controls`: the pieces assembled, with `truncated` named only when something was cut. */
export function captureOf(
  device: DeviceProfileName,
  activity: ReturnType<typeof activityFrom>,
  offered?: { offered: OfferedControl[]; truncated: boolean },
): ControlCapture {
  const truncated = [
    ...(offered?.truncated === true ? (["offered"] as const) : []),
    ...activity.truncated,
  ];
  return {
    device,
    ...(offered === undefined ? {} : { offered: offered.offered }),
    used: activity.used,
    sent: activity.sent,
    ...(truncated.length === 0 ? {} : { truncated }),
  };
}
