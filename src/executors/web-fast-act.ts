import { createHash } from "node:crypto";
import { z } from "zod";

/**
 * The opt-in fast path for `web.act` (`act.resolver: "compact"`).
 *
 * One in-page pass lists the visible controls. A recorded plan replays with no
 * model call while its selector still points at the control it was recorded
 * on. Otherwise the model gets one closed-choice request: an action and an
 * index into the list, or a refusal. Whatever this path cannot address (a
 * control inside an iframe or shadow root, a dropdown option, a drag) is
 * handed back to Stagehand's `act` unchanged.
 */

/** One visible control, as the page reports it. */
export const actControlSchema = z.strictObject({
  role: z.string(),
  /** The `type` attribute of an `<input>`, `textarea` for a `<textarea>`, empty otherwise. */
  type: z.string(),
  name: z.string(),
  /** Text beside the control that belongs to no other control: its row or field. */
  context: z.string(),
  /** The labeled region the control sits in, e.g. `dialog "Delete project?"`. */
  region: z.string(),
  /**
   * What the control currently holds, such as `checked`, `not pressed`,
   * `collapsed` or `disabled`; empty for a control with no state. Shown to the
   * model and never fingerprinted. A control with a state is never recorded or
   * replayed: the same click that ticks a box on one run unticks it on the next.
   */
  state: z.string(),
  /**
   * A CSS selector that matches only this control in the main document, or
   * null when there is none (iframe, shadow root). The deterministic click
   * path takes main-document selectors only.
   */
  selector: z.string().nullable(),
});
export type ActControl = z.infer<typeof actControlSchema>;

/**
 * The input types the deterministic fill accepts; a number, date or range
 * field, or a rich-text editor (an element with only a textbox role), makes it
 * throw.
 */
const FILLABLE_TYPES = new Set(["textarea", "text", "search", "email", "url", "tel", "password"]);

/**
 * The only selector shape a snapshot produces and a plan may hold: tag names
 * and sibling positions. Anything else could carry page data.
 */
const PLAN_SELECTOR =
  /^[a-z][a-z0-9-]*:nth-of-type\(\d+\)( > [a-z][a-z0-9-]*:nth-of-type\(\d+\))*$/;

/**
 * The shared page walk; leaves `listed` (element and description) in scope.
 * Self-contained: evaluated in the page's main frame. Walks open shadow roots
 * and same-origin iframes so the model sees every control a user could reach,
 * including the ones this path then hands to Stagehand.
 *
 * A control whose center is covered by another element is left out: a click
 * there would be intercepted, which is also what a modal overlay does to the
 * page behind it.
 */
const SNAPSHOT_BODY = `
  const CONTROL = 'a[href],button,input:not([type="hidden"]),select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"],[contenteditable="true"]';
  const REGION = 'dialog,[role=dialog],fieldset,section,form,nav,header,footer,aside,table,article';
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const parentOf = (n) => {
    if (n.parentElement) return n.parentElement;
    const root = n.getRootNode();
    if (root instanceof ShadowRoot) return root.host;
    return (root.defaultView && root.defaultView.frameElement) || null;
  };
  // Set when the list cannot be shown to hold everything a person could click
  // or type into: a frame that could not be read, or an element that is not a
  // listed kind yet may take input. Such a control is missing from the list,
  // not from the page.
  let unseen = false;
  // Roles that only describe structure. Named so that a role this code has
  // never heard of counts as a possible control, not as nothing.
  const STRUCTURE = new Set('alert alertdialog article banner blockquote caption cell code complementary contentinfo definition deletion dialog directory document emphasis feed figure form generic group heading image img insertion list listitem log main marquee math menu menubar meter navigation none note paragraph presentation progressbar radiogroup region rowgroup search status strong subscript superscript table tablist tabpanel term time timer toolbar tooltip'.split(' '));
  const rendered = (el) => el.checkVisibility({ checkVisibilityCSS: true });
  const mayTakeInput = (el) => {
    const tag = el.tagName;
    // Frames are walked, or reported unseen, below.
    if (tag === 'IFRAME' || tag === 'FRAME') return false;
    const role = (el.getAttribute('role') || '').trim().toLowerCase().split(/\\s+/)[0];
    const view = el.ownerDocument.defaultView;
    const label = el.closest('label');
    return (
      (role !== '' && !STRUCTURE.has(role)) ||
      (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) ||
      el.tabIndex >= 0 ||
      // Pixels and plugins can draw controls no element stands for.
      tag === 'CANVAS' || tag === 'OBJECT' || tag === 'EMBED' ||
      // The browser draws this one's toggle itself.
      (tag === 'DETAILS' && !el.querySelector(':scope > summary')) ||
      // A defined custom element may hold a closed shadow root, which a page
      // script cannot tell from none.
      (tag.includes('-') && !el.shadowRoot && !!(view && view.customElements.get(el.localName))) ||
      el.getAttributeNames().some((n) => /^on(?!load|error|unload|beforeunload|resize|scroll|animation|transition)/.test(n)) ||
      // Listeners added from script are invisible here; a pointer cursor is
      // how a page shows one. Inherited, so text inside a listed control or
      // its label does not count.
      (!!view && view.getComputedStyle(el).cursor === 'pointer' && !el.closest(CONTROL) && !(label && label.control))
    ) && rendered(el);
  };
  const walk = (root, out) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.matches(CONTROL)) out.push(el);
      else if (!unseen && mayTakeInput(el)) unseen = true;
      if (el.shadowRoot) walk(el.shadowRoot, out);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let doc = null;
        try { doc = el.contentDocument; } catch {}
        if (doc) walk(doc, out); else unseen = true;
      }
    }
    return out;
  };
  const roleOf = (el) => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox' || type === 'radio') return type;
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
      return 'textbox';
    }
    return 'button';
  };
  const labelFor = (el) => {
    const root = el.getRootNode();
    if (el.id) {
      const l = root.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (l) return l;
    }
    return el.closest('label');
  };
  const nameOf = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return norm(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const root = el.getRootNode();
      const text = norm(by.split(/\\s+/).map((id) => (root.getElementById && root.getElementById(id) || {}).textContent || '').join(' '));
      if (text) return text;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const l = labelFor(el);
      if (l) return norm(l.textContent);
      if (tag === 'input' && /^(submit|button|reset)$/i.test(el.type)) return norm(el.value);
      return norm(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name'));
    }
    return norm(el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('alt'));
  };
  const ownText = (node, self, selfLabel) => {
    const tw = node.ownerDocument.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const parts = [];
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      const p = n.parentElement;
      if (!p || self.contains(p) || (selfLabel && selfLabel.contains(p))) continue;
      const owner = p.closest(CONTROL);
      if (owner && node.contains(owner)) continue;
      if (p.closest('script,style,option')) continue;
      parts.push(n.nodeValue);
    }
    return norm(parts.join(' '));
  };
  const contextOf = (el) => {
    const selfLabel = labelFor(el);
    let n = el.parentElement;
    for (let depth = 0; n && depth < 5; depth += 1, n = n.parentElement) {
      if (n.matches(REGION) || n === n.ownerDocument.body) break;
      const text = ownText(n, el, selfLabel);
      if (text) return text;
    }
    return '';
  };
  const regionOf = (el) => {
    for (let n = parentOf(el); n; n = parentOf(n)) {
      if (n.tagName === 'IFRAME') {
        const title = norm(n.getAttribute('title') || n.getAttribute('name'));
        if (title) return 'frame "' + title + '"';
        continue;
      }
      if (!n.matches || !n.matches(REGION)) continue;
      const kind = n.getAttribute('role') || n.tagName.toLowerCase();
      const head = n.querySelector(':scope > legend, :scope > caption, :scope > h1, :scope > h2, :scope > h3, :scope > h4');
      const label = norm(n.getAttribute('aria-label') || (head && head.textContent));
      if (label) return kind + ' "' + label + '"';
      if (/^(nav|footer|header|dialog)$/.test(kind)) return kind;
    }
    return '';
  };
  const stateOf = (el) => {
    const out = [];
    const aria = (name) => el.getAttribute('aria-' + name);
    if (el.disabled || aria('disabled') === 'true') out.push('disabled');
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) out.push(el.indeterminate ? 'mixed' : el.checked ? 'checked' : 'unchecked');
    else if (aria('checked') !== null) out.push(aria('checked') === 'true' ? 'checked' : aria('checked') === 'mixed' ? 'mixed' : 'unchecked');
    else if (/^(checkbox|radio|switch)$/.test(el.getAttribute('role') || '')) out.push('state unknown');
    if (aria('pressed') !== null) out.push(aria('pressed') === 'true' ? 'pressed' : 'not pressed');
    if (aria('expanded') !== null) out.push(aria('expanded') === 'true' ? 'expanded' : 'collapsed');
    else if (el.tagName === 'SUMMARY' && el.parentElement && el.parentElement.tagName === 'DETAILS') out.push(el.parentElement.open ? 'expanded' : 'collapsed');
    if (aria('selected') !== null) out.push(aria('selected') === 'true' ? 'selected' : 'not selected');
    return out.join(', ');
  };
  const visible = (el) => {
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const root = el.getRootNode();
    const hit = root.elementFromPoint && root.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit) return true;
    if (hit === el || el.contains(hit)) return true;
    const label = hit.closest && hit.closest('label');
    return !!(label && (label.contains(el) || label.control === el));
  };
  const selectorOf = (el) => {
    if (el.getRootNode() !== document) return null;
    // Tag names and positions only, never an id, class or attribute value: the
    // selector is written to a committed plans file, and an id can hold user
    // data (an account number, an email) that no redactor would recognize once
    // CSS-escaped.
    const parts = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const same = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [n];
      parts.unshift(n.tagName.toLowerCase() + ':nth-of-type(' + (same.indexOf(n) + 1) + ')');
    }
    const css = parts.join(' > ');
    return document.querySelectorAll(css).length === 1 ? css : null;
  };
  // A control that is on the page but transparent, empty or covered is left
  // out, yet a person may still reach it through whatever is drawn over it.
  const shown = (el) => {
    if (visible(el)) return true;
    if (rendered(el)) unseen = true;
    return false;
  };
  const listed = walk(document, []).filter(shown).map((el) => ({ el, control: {
    role: roleOf(el),
    type: el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : el.tagName === 'TEXTAREA' ? 'textarea' : '',
    name: nameOf(el),
    context: contextOf(el),
    region: regionOf(el),
    state: stateOf(el),
    selector: selectorOf(el),
  } }));
`;

/**
 * Names and neighboring text come back whole. They are what a plan's
 * fingerprint is hashed from, and two controls that differ only late in a long
 * name must not share one; only the line shown to the model is shortened.
 */
export const ACT_SNAPSHOT_EXPRESSION = `(() => {${SNAPSHOT_BODY}  return { controls: listed.map((l) => l.control), unseen };
})()`;

/** What {@link ACT_SNAPSHOT_EXPRESSION} returns. */
export const actSnapshotSchema = z.strictObject({
  controls: z.array(actControlSchema),
  /**
   * True when a control may exist that is not listed: a frame could not be
   * read, or the page holds something that may take input and is not a listed
   * kind, or a listed kind that is transparent or covered.
   */
  unseen: z.boolean(),
});

/** Marks the one element an interaction may touch; removed right after it. */
export const ACT_CLAIM_ATTRIBUTE = "data-attest-act";

/**
 * Closes the gap between reading the page and acting on it. In one renderer
 * turn it lists the controls again and marks `expected`'s element with
 * `nonce`, but only if that element is still at its selector with the same
 * role, type, name, neighboring text, region and state (and, for a replay, is still
 * the only control with that identity). The interaction then targets the
 * mark, so it can only land on the element that was just checked. Returns
 * false, having changed nothing, when the page no longer matches.
 */
export function actClaimExpression(expected: ActControl, unique: boolean, nonce: string): string {
  return `(() => {${SNAPSHOT_BODY}  const want = ${JSON.stringify(expected)};
  const same = listed.filter((l) => ['role', 'type', 'name', 'context', 'region', 'state'].every((k) => l.control[k] === want[k]));
  const here = same.filter((l) => l.control.selector === want.selector);
  if (here.length !== 1 || (${unique ? "true" : "false"} && same.length !== 1)) return false;
  here[0].el.setAttribute(${JSON.stringify(ACT_CLAIM_ATTRIBUTE)}, ${JSON.stringify(nonce)});
  return true;
})()`;
}

/**
 * What a recorded plan is checked against before it is replayed. A digest,
 * not the text: a control's name or the row beside it can hold user data, and
 * a plan file is meant to be committed.
 */
export function fingerprintOf(control: ActControl): string {
  return createHash("sha256")
    .update([control.role, control.type, control.name, control.context, control.region].join("\0"))
    .digest("hex");
}

/**
 * A replayable step. It holds no page text, no instruction text and no typed
 * value: `valueSpan` is where the value sits inside the instruction, so a
 * credential passed as a `%variable%` is stored as two offsets into a string
 * the plan does not contain.
 */
export const actPlanSchema = z.strictObject({
  /** {@link planKey} of the instruction and page path. */
  key: z.string().regex(/^[0-9a-f]{64}$/),
  action: z.enum(["click", "fill"]),
  selector: z.string().regex(PLAN_SELECTOR),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  valueSpan: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).nullable(),
});
export type ActPlan = z.infer<typeof actPlanSchema>;

export function planKey(instruction: string, pathname: string): string {
  return createHash("sha256").update(`${pathname}\0${instruction}`).digest("hex");
}

export const actChoiceSchema = z.object({
  action: z.enum(["click", "fill", "already", "other", "none"]),
  index: z.number().int(),
  value: z.string(),
});
export type ActChoice = z.infer<typeof actChoiceSchema>;

const CHOICE_SYSTEM = `You choose the one control on a web page that carries out an instruction.
Each line is a visible control: [index] role "name", its current state in (parentheses) when it has one, then "near:" the text beside it and "in:" the page region it sits in.
- action "click": press, open, toggle or check that control.
- action "already": that control is the target and its state is already what the instruction asks for, such as a checked box that is to be checked. Nothing is clicked.
- action "fill": type "value" into that textbox. Copy the value exactly as the instruction gives it, including any %name% placeholder.
- action "other": that control is the target but needs something else, such as picking a dropdown option, dragging or scrolling.
- action "none": no listed control is exactly what the instruction asks for. A control that is merely similar, or the right control for a different item, is NOT a match. Prefer "none" to a guess.`;

/** A control as the model reads it, without its index. */
function describe(control: ActControl): string {
  // Shortened for the model only, to bound the prompt; see ACT_SNAPSHOT_EXPRESSION.
  let line = `${control.role} "${control.name.slice(0, 120)}"`;
  if (control.state !== "") line += ` (${control.state})`;
  if (control.context !== "") line += ` — near: ${control.context.slice(0, 80)}`;
  if (control.region !== "") line += ` — in: ${control.region.slice(0, 120)}`;
  return line;
}

const controlLine = (control: ActControl, index: number): string =>
  `[${index}] ${describe(control)}`;

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Whether the instruction's own words single out `target` among `controls`.
 *
 * A plan replays by identity, so it is only safe for a step that asks for the
 * control by identity. "Remove the first item" asks by position: the row that
 * was first when the plan was recorded is still the same row after another is
 * inserted above it, and no longer the one asked for. Rather than list such
 * words, the rule asks for positive proof: every word of the control's name is
 * in the instruction, and among the controls that is true of, `target` alone
 * has the most instruction words in its neighboring text and region. A step
 * that picks by position, count or order cannot meet that, and goes to the
 * model every time.
 */
export function namedByInstruction(
  instruction: string,
  controls: readonly ActControl[],
  target: ActControl,
): boolean {
  const said = new Set(wordsOf(instruction));
  const named = (c: ActControl): boolean => {
    const name = wordsOf(c.name);
    return name.length > 0 && name.every((word) => said.has(word));
  };
  if (!named(target)) return false;
  const rivals = controls.filter((c) => c !== target && named(c));
  if (rivals.length === 0) return true;
  const support = (c: ActControl): number => {
    const own = new Set(wordsOf(c.name));
    const near = new Set(wordsOf(`${c.context} ${c.region}`));
    return [...said].filter((word) => !own.has(word) && near.has(word)).length;
  };
  const mine = support(target);
  return mine > 0 && rivals.every((rival) => support(rival) < mine);
}

export function choiceMessages(
  instruction: string,
  controls: readonly ActControl[],
): { role: "system" | "user"; content: string }[] {
  return [
    { role: "system", content: CHOICE_SYSTEM },
    {
      role: "user",
      content: `Instruction: ${instruction}\nControls:\n${controls.map(controlLine).join("\n")}`,
    },
  ];
}

export interface FastActDeps {
  /** Evaluates {@link ACT_SNAPSHOT_EXPRESSION} in the main frame. */
  snapshot(): Promise<unknown>;
  /** One closed-choice model request; the caller accounts for its tokens. */
  choose(messages: ReturnType<typeof choiceMessages>): Promise<unknown>;
  /**
   * Re-checks `expected` against the live page and reserves its element (see
   * {@link actClaimExpression}). Null, with the page untouched, when the
   * control is no longer what the snapshot saw. `unique` also requires that no
   * other control shares its identity.
   */
  claim(
    expected: ActControl,
    unique: boolean,
  ): Promise<{ selector: string; release(): Promise<void> } | null>;
  /** The executor's deterministic click/fill on a selector matching one element. */
  interact(kind: "click" | "fill", selector: string, value: string | undefined): Promise<void>;
}

export type FastActOutcome =
  /** Acted. `plan` is set when the step can be replayed next time. */
  | {
      kind: "done";
      via: "replay" | "relocated" | "model";
      action: "click" | "fill";
      selector: string;
      plan?: ActPlan;
    }
  /** The control already holds the state the step asks for. Nothing was touched. */
  | { kind: "done"; via: "already"; selector: string; plan?: undefined }
  /**
   * The model, shown every listed control, found none that is the target, or
   * the page changed under the step. Nothing was touched. Only these fail the
   * step: anything this path merely cannot do is a handoff.
   */
  | { kind: "refused"; message: string }
  /** Not a step this path can take. Nothing was touched; Stagehand should run it. */
  | { kind: "handoff"; reason: string };

function substitute(value: string, variables: Record<string, string> | undefined): string {
  if (variables === undefined) return value;
  let out = value;
  for (const [key, v] of Object.entries(variables)) out = out.split(`%${key}%`).join(v);
  return out;
}

const PAGE_CHANGED = "the page changed while the step was being resolved";

/**
 * Touches the page at most once, and only through `deps.interact` on an
 * element `deps.claim` has just re-checked.
 *
 * A recorded plan is replayed only when exactly one control on the page has
 * the recorded fingerprint, it shows no state, and the instruction still names
 * it and nothing else (see {@link namedByInstruction}). Whether it sits at the recorded selector or has
 * moved, it is that control. Two controls with the same identity (identical
 * rows) are a guess between near-duplicates, and a selector that now points
 * at something else is a different control: both go back to the model.
 */
export async function runFastAct(
  deps: FastActDeps,
  input: {
    instruction: string;
    pathname: string;
    variables?: Record<string, string>;
    plans: ReadonlyMap<string, ActPlan>;
  },
): Promise<FastActOutcome> {
  const parsed = actSnapshotSchema.safeParse(await deps.snapshot());
  if (!parsed.success) return { kind: "handoff", reason: "the page snapshot was not readable" };
  const { controls, unseen } = parsed.data;
  const key = planKey(input.instruction, input.pathname);
  const sharing = (fingerprint: string): ActControl[] =>
    controls.filter((c) => fingerprintOf(c) === fingerprint);
  const act = async (
    control: ActControl,
    unique: boolean,
    action: "click" | "fill",
    value: string | undefined,
  ): Promise<boolean> => {
    const claimed = await deps.claim(control, unique);
    if (claimed === null) return false;
    try {
      await deps.interact(action, claimed.selector, value);
    } finally {
      // Clearing the mark is tidying up: its failure must not replace the
      // interaction's own result or error.
      await claimed.release().catch(() => undefined);
    }
    return true;
  };

  const plan = input.plans.get(key);
  if (plan !== undefined) {
    const [target, ...others] = sharing(plan.fingerprint);
    // A control that now shows a state is not replayed even from an older
    // plan: the recorded click may be the one that undoes the step.
    if (
      target !== undefined &&
      others.length === 0 &&
      target.selector !== null &&
      target.state === "" &&
      // Checked against the page as it is now: a rival added since the
      // recording makes the instruction ambiguous again.
      namedByInstruction(input.instruction, controls, target)
    ) {
      const value =
        plan.valueSpan === null
          ? undefined
          : substitute(
              input.instruction.slice(plan.valueSpan[0], plan.valueSpan[1]),
              input.variables,
            );
      if (!(await act(target, true, plan.action, value))) {
        return { kind: "refused", message: PAGE_CHANGED };
      }
      return target.selector === plan.selector
        ? { kind: "done", via: "replay", action: plan.action, selector: target.selector }
        : {
            kind: "done",
            via: "relocated",
            action: plan.action,
            selector: target.selector,
            plan: { ...plan, selector: target.selector },
          };
    }
  }

  // An empty list does not prove the page has no control: one inside a closed
  // shadow root or a cross-origin frame is not listed.
  if (controls.length === 0) {
    return { kind: "handoff", reason: "the page lists no control this path can see" };
  }
  const choice = actChoiceSchema.safeParse(
    await deps.choose(choiceMessages(input.instruction, controls)),
  );
  if (!choice.success) return { kind: "handoff", reason: "the model's choice was not readable" };
  const { action, index, value } = choice.data;
  if (action === "none") {
    // "None of these" is only "not on the page" when the list is the page.
    if (unseen) {
      return { kind: "handoff", reason: "the page may hold a control the list does not show" };
    }
    return { kind: "refused", message: "no control on the page matches the instruction" };
  }
  const control = controls[index];
  // An index outside the list is the model's mistake, not a fact about the page.
  if (control === undefined) {
    return { kind: "handoff", reason: "the model named a control that is not in the list" };
  }
  // Two lines the model saw as the same text (true twins, or long names cut
  // at the same place) leave it only the index to pick by. That is a guess.
  const shown = describe(control);
  if (controls.some((other) => other !== control && describe(other) === shown)) {
    return { kind: "handoff", reason: "the model could not tell the control from another" };
  }
  if (action === "other") return { kind: "handoff", reason: "the step needs more than click/fill" };
  if (control.selector === null) {
    return { kind: "handoff", reason: "the control is inside a frame or shadow root" };
  }
  // A combobox or searchbox input, or an editable region without a role, is
  // not listed as a textbox yet takes text. Stagehand knows how to type there.
  if (action === "fill" && (control.role !== "textbox" || !FILLABLE_TYPES.has(control.type))) {
    return { kind: "handoff", reason: "the control to type into is not a plain textbox" };
  }
  if (action === "already") {
    // Only a control that shows a state can already be in one. Being disabled
    // is not such a state: a click asked of a disabled button was not done.
    if (control.state.split(", ").every((s) => /^(|disabled|state unknown)$/.test(s))) {
      return { kind: "handoff", reason: "the model reported a state the control does not show" };
    }
    // Asked of the page again, state included: the app may have changed the
    // control while the model was answering.
    const held = await deps.claim(control, false);
    if (held === null) return { kind: "refused", message: PAGE_CHANGED };
    await held.release().catch(() => undefined);
    return { kind: "done", via: "already", selector: control.selector };
  }

  // A plan is kept only for a control nothing else on the page can be mistaken
  // for: a replay could not tell its twin apart either.
  let recordable =
    control.state === "" &&
    PLAN_SELECTOR.test(control.selector) &&
    sharing(fingerprintOf(control)).length === 1 &&
    namedByInstruction(input.instruction, controls, control);
  let valueSpan: ActPlan["valueSpan"] = null;
  if (action === "fill") {
    // Only a value found verbatim in the instruction is replayable, and it is
    // recorded as its position, never as text.
    const at = value === "" ? -1 : input.instruction.indexOf(value);
    if (at === -1) recordable = false;
    else valueSpan = [at, at + value.length];
  }
  const typed = action === "fill" ? substitute(value, input.variables) : undefined;
  if (!(await act(control, false, action, typed))) {
    return { kind: "refused", message: PAGE_CHANGED };
  }
  return {
    kind: "done",
    via: "model",
    action,
    selector: control.selector,
    ...(recordable
      ? {
          plan: {
            key,
            action,
            selector: control.selector,
            fingerprint: fingerprintOf(control),
            valueSpan,
          },
        }
      : {}),
  };
}
