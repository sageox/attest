import { randomUUID } from "node:crypto";
import { Frame } from "@browserbasehq/stagehand/lib/v3/understudy/frame.js";
import { Locator } from "@browserbasehq/stagehand/lib/v3/understudy/locator.js";
import { z } from "zod";

export interface InteractionPage {
  locator(selector: string): Locator;
  evaluate<R>(expression: string): Promise<R>;
}

import { WebInteractionError as InteractionError } from "../../../executors/web-interaction.js";

interface Evaluation {
  result: { value?: unknown; objectId?: string };
  exceptionDetails?: unknown;
}
const pressVerdictSchema = z.strictObject({
  hit: z.string().nullable(),
  replaced: z.boolean(),
  reached: z.boolean(),
  released: z.string().nullable(),
  unclicked: z.enum(["no click", "replaced"]).nullable(),
});
interface Point {
  x: number;
  y: number;
}
// Cap on mouse moves sent to follow a target that moved after the pointer
// reached it. A page that streams in a few rows needs several (6 rows 40 ms
// apart take about 6). A layout that never settles takes about 24 a second, so
// the cap fails it in under half a second instead of hovering until the action
// deadline.
const CORRECTIVE_HOVERS = 10;
const statusSchema = z.enum([
  "ready",
  "missing",
  "ambiguous",
  "invalid CSS",
  "replaced",
  "unsupported target",
  "not ready",
  // Ready, but the measured point lands on another element, or none.
  "not hit",
  "focus changed",
]);

// This runs on the resolved element, not on another first-match lookup. The
// same predicate checks uniqueness and identity in one renderer evaluation.
const guardFunction = `async function(selector, kind, stable, point, focused) {
  let nodes;
  try { nodes = document.querySelectorAll(selector); }
  catch { return 'invalid CSS'; }
  if (nodes.length > 1) return 'ambiguous';
  if (nodes.length === 0) return 'missing';
  if (nodes[0] !== this || !this.isConnected || this.ownerDocument !== document) return 'replaced';
  const el = this;
  if (kind === 'fill' && !(el instanceof HTMLTextAreaElement ||
    el instanceof HTMLInputElement && ['text','search','email','url','tel','password'].includes(el.type)))
    return 'unsupported target';
  function ready() {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility === 'visible' &&
      (kind !== 'fill' || document.hasFocus()) &&
      !el.matches(':disabled') && !el.closest('[aria-disabled="true" i]') &&
      !(kind === 'fill' && el.readOnly);
  }
  if (!ready()) return 'not ready';
  // A hit test is only meaningful on settled geometry, and it paces the
  // host's re-measure loop: never test a point without the two frames.
  if (stable || point) {
    await new Promise(requestAnimationFrame);
    const a = el.getBoundingClientRect();
    await new Promise(requestAnimationFrame);
    const b = el.getBoundingClientRect();
    if (a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height) return 'not ready';
    let live;
    try { live = document.querySelectorAll(selector); } catch { return 'invalid CSS'; }
    if (live.length > 1) return 'ambiguous';
    if (live.length !== 1 || live[0] !== el || !el.isConnected) return 'replaced';
    if (!ready()) return 'not ready';
  }
  if (point) {
    const hit = document.elementFromPoint(point.x, point.y);
    if (!hit || !(hit === el || el.contains(hit))) return 'not hit';
  }
  if (focused && document.activeElement !== el) return 'focus changed';
  return 'ready';
}`;

// The press watch reports an accepted press through this CDP binding, which
// reaches the host even when the page navigates before the watch can be read.
// It is added once per session and survives navigation. Each press carries a
// fresh token that exists only in the watch's closure, so calling the binding
// cannot forge a press. The watch runs in the page's world, though: a page that
// patches the globals it uses (window.addEventListener, Node.prototype.contains)
// can capture it and forge one.
const PRESS_BINDING = "__attestPressAccepted";
const pressBindingSessions = new WeakSet<object>();

// Installed on the resolved target for one press. The guard accepts a point one
// CDP round trip before Chromium handles the press, and a row can land in that
// window. This listener runs at window capture, ahead of any page listener.
// Until the target accepts the press, a trusted press event anywhere else is
// cancelled and recorded, and the host fails the action. A press that never
// reaches the target (a frame slid over the point, or a window-capture listener
// stopped it) also fails. Script-dispatched events are never watched.
//
// After the press the watch follows the release. A release on another control
// the page already showed at the press (a menu item that slid under the point
// and acts on pointerup) is cancelled with its click and fails the action. A
// control that was hidden, absent or taking no pointer events at the press, or a
// node added or changed (hidden, style, class, open) since, is the press's own.
//
// Then the click must reach the target. A missing click is excused only when the
// press handed the release on: the page held pointer capture at the release,
// took pointer events from the target, the release landed on what the press
// opened, or the target was removed. A same-selector node in its place is a
// re-render that dropped the click, and fails.
//
// Known limits: a window-capture page listener that stops click hides it from
// the watch, which then fails the click; a control that streams in under the
// point after the press counts as the press's own. The description is tag, id,
// role and data-testid only, never page text.
const pressWatchFunction = `function(binding, token, selector) {
  const el = this;
  const state = { hit: null, replaced: false, pressed: false, clicked: false,
    captured: false, released: null, up: null, handedOn: false };
  const types = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
  const controls = 'button,a[href],input,select,textarea,summary,[role=button],[role=link],' +
    '[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=tab],' +
    '[role=checkbox],[role=radio],[role=switch]';
  // Controls the page showed when the target took the press. One that was
  // hidden then (a menu the press opened, by any means) is the press's own.
  const shown = new WeakSet();
  const changed = new Set();
  function note(records) {
    for (const record of records) {
      if (record.type === 'childList') for (const n of record.addedNodes) changed.add(n);
      else if (record.target !== document.body && record.target !== document.documentElement)
        changed.add(record.target);
    }
  }
  const observer = new MutationObserver(note);
  // The target and its ancestors when the press landed. A release on one of
  // them (a wrapper the press restyled to move the target away) is never
  // something the press opened; one elsewhere under a changed node (a layer a
  // wrapper's class revealed) is.
  const enclosing = new Set();
  function byPress(t) {
    if (enclosing.has(t)) return false;
    note(observer.takeRecords());
    for (let n = t; n; n = n.parentNode) if (changed.has(n)) return true;
    return false;
  }
  function describe(t) {
    if (!(t instanceof Element)) return t && t.nodeName ? t.nodeName.toLowerCase() : 'nothing';
    let s = t.tagName.toLowerCase();
    if (t.id) s += '#' + t.id;
    const role = t.getAttribute('role');
    if (role) s += '[role=' + role + ']';
    const testid = t.getAttribute('data-testid');
    if (testid) s += '[data-testid=' + testid + ']';
    return s;
  }
  function stop() {
    for (const type of types) window.removeEventListener(type, watch, true);
    observer.disconnect();
  }
  function watch(e) {
    if (!e.isTrusted) return;
    const t = e.target;
    const inside = t instanceof Node && (t === el || el.contains(t));
    if (state.pressed) {
      if (inside) { if (e.type === 'click') state.clicked = true; }
      else if (e.type === 'pointerup' || e.type === 'mouseup') {
        const control = t instanceof Element ? t.closest(controls) : null;
        // Decided when the release is first seen, before the page's own release
        // handlers can change what it landed on.
        if (state.up === null) {
          state.up = t;
          // Capture the page still holds at the release sent it there; capture
          // taken and dropped during the press did not.
          state.captured = e.type === 'pointerup' && t instanceof Element &&
            t.hasPointerCapture(e.pointerId);
          state.handedOn = (control !== null && !shown.has(control)) || byPress(t);
        }
        if (state.released === null && !state.captured && control && shown.has(control) &&
            !control.contains(el))
          state.released = describe(control) + ' (' + e.type + ')';
      }
      if (state.released !== null && !inside) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
      return;
    }
    if (inside) {
      if (e.type === 'pointerdown' || e.type === 'mousedown') {
        state.pressed = true;
        for (let n = el; n; n = n.parentNode) enclosing.add(n);
        for (const c of document.querySelectorAll(controls))
          // Transparent controls still take pointer events, so opacity is no
          // excuse; pointer-events: none is (a menu animating in).
          if (c.checkVisibility({ visibilityProperty: true }) &&
              getComputedStyle(c).pointerEvents !== 'none') shown.add(c);
        observer.observe(document, { subtree: true, childList: true, attributes: true,
          attributeFilter: ['hidden', 'style', 'class', 'open'] });
        try { window[binding](token); } catch {}
      }
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    if (state.hit === null) {
      state.hit = describe(t) + ' (' + e.type + ')';
      state.replaced = !el.isConnected;
    }
  }
  for (const type of types) window.addEventListener(type, watch, true);
  function unclicked() {
    if (!state.pressed || state.clicked || state.captured || state.released !== null) return null;
    if (!el.isConnected) {
      let live = [];
      try { live = document.querySelectorAll(selector); } catch {}
      return live.length > 0 ? 'replaced' : null;
    }
    if (getComputedStyle(el).pointerEvents === 'none') return null;
    if (state.handedOn) return null;
    return 'no click';
  }
  state.verdict = function() {
    return { hit: state.hit, replaced: state.replaced, reached: state.pressed,
      released: state.released, unclicked: unclicked() };
  };
  state.stop = stop;
  return state;
}`;

// Installed on a fill's target before its input command. Input.insertText types
// into whatever has focus when the browser handles it, so a navigation in
// between would send the text to the new document. The fill counts only when the
// target saw the input: a trusted keydown, beforeinput or input event on it, or
// a change in its own value. A fill whose input navigates the page is confirmed
// by the binding, as a press is.
const typingWatchFunction = `function(binding, token) {
  const el = this;
  const state = { typed: false, before: el.value };
  const types = ['keydown', 'beforeinput', 'input'];
  function watch(e) {
    if (!e.isTrusted || state.typed) return;
    const t = e.target;
    if (!(t instanceof Node && (t === el || el.contains(t)))) return;
    state.typed = true;
    try { window[binding](token); } catch {}
  }
  for (const type of types) window.addEventListener(type, watch, true);
  state.stop = function() { for (const type of types) window.removeEventListener(type, watch, true); };
  state.reached = function() { return state.typed || el.value !== state.before; };
  return state;
}`;

/**
 * Stagehand 3.3's Locator lacks strictness, actionability and cancellation
 * (locator.js click/fill/resolveNode). A scoped Frame keeps its interaction
 * implementation while guarding every outgoing command. The shared session is
 * never patched: its capture subscribers are still live. Revisit when upgrading
 * Stagehand's locator implementation.
 */
export async function interactWithBrowser(
  page: InteractionPage,
  kind: "click" | "fill",
  selector: string,
  value: string | undefined,
  signal: AbortSignal,
  verifyValue = true,
): Promise<void> {
  const checkAbort = () => {
    if (signal.aborted) throw new InteractionError("browser interaction aborted or timed out");
  };
  checkAbort();
  const owner = page.locator(`css=${selector}`).getFrame();
  const session = owner.session;
  // Stagehand's headless page can start unfocused. Chromium then defers focus
  // handlers until Input.insertText, too late to guard their DOM changes.
  await session.send("Page.bringToFront");
  checkAbort();
  let commandTail = Promise.resolve();
  let failure: InteractionError | undefined;
  let targetId: number | undefined;
  let targetObject: string | undefined;
  let mutationStarted = false;
  // The point the guard hit-tests. Mouse events are dispatched only there.
  let point: Point | undefined;
  // Where this click's last mouse event went; its later events follow it, so
  // the press and release share the point the guard accepted for them.
  let pointer: Point | undefined;
  let correctiveHovers = 0;
  // Remote handle of the press watch while a press is in flight, or of a fill's
  // typing watch.
  let pressWatch: string | undefined;
  const pressToken = randomUUID();
  let pressAccepted = false;
  const onPressBinding = (event: { name?: string; payload?: string }) => {
    if (event.name === PRESS_BINDING && event.payload === pressToken) pressAccepted = true;
  };
  // Set when the target's frame asked to navigate while the watch waited for the
  // press. A navigation the page had already requested can replace the document
  // after the old target got the press but before its click, so a token that
  // arrives after it does not show the click happened.
  let navigatedFirst = false;
  const onNavigation = (event: { frameId?: string }) => {
    if (pressWatch && !pressAccepted && event.frameId === owner.frameId) navigatedFirst = true;
  };

  // A read that fails means the page went away during the click; only the
  // binding can then say whether the target got the press.
  const readPressWatch = async (): Promise<string | null> => {
    const objectId = pressWatch;
    if (!objectId) return null;
    const unread = () =>
      pressAccepted && !navigatedFirst
        ? null
        : "browser interaction page went away before the press was seen to reach the target";
    try {
      const read = await session.send<Evaluation>("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function() { return this.verdict(); }",
        returnByValue: true,
      });
      const verdict = pressVerdictSchema.safeParse(read.result.value);
      if (read.exceptionDetails || !verdict.success) return unread();
      const { hit, replaced, reached, released, unclicked } = verdict.data;
      if (replaced) return "browser interaction target was replaced before the press landed";
      if (hit !== null) return `browser interaction press landed on ${hit}, not the target`;
      if (!reached)
        return "browser interaction press never reached the target (a frame or a page listener on window capture took it)";
      if (released !== null)
        return `browser interaction release landed on ${released}, not the target`;
      if (unclicked === "replaced")
        return "browser interaction target was replaced during the press";
      if (unclicked === "no click") return "browser interaction click never reached the target";
      return null;
    } catch {
      return unread();
    }
  };

  // A read that fails means the page went away (the fill's own input can
  // navigate it); only the binding can then say.
  const readTypingWatch = async (): Promise<boolean> => {
    try {
      const read = await session.send<Evaluation>("Runtime.callFunctionOn", {
        objectId: pressWatch,
        functionDeclaration: "function() { return this.reached(); }",
        returnByValue: true,
      });
      if (read.exceptionDetails || typeof read.result.value !== "boolean") return pressAccepted;
      return read.result.value;
    } catch {
      return pressAccepted;
    }
  };

  // The watch listens until now so it can cancel a stray release and click.
  const finishPressWatch = async () => {
    const objectId = pressWatch;
    pressWatch = undefined;
    if (!objectId) return;
    await session
      .send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function() { this.stop(); }",
      })
      .catch(() => undefined);
    await session.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
  };

  const guard = async (objectId: string, stable = false, focused = false) => {
    checkAbort();
    const result = await session.send<Evaluation>("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: guardFunction,
      arguments: [selector, kind, stable, point ?? null, focused].map((value) => ({ value })),
      awaitPromise: true,
      returnByValue: true,
    });
    checkAbort();
    if (result.exceptionDetails)
      throw new InteractionError("browser target changed during readiness");
    return statusSchema.parse(result.result.value);
  };

  const measure = async (objectId: string): Promise<Point> => {
    checkAbort();
    await session.send("DOM.scrollIntoViewIfNeeded", { objectId });
    const box = await session.send<{ model: { content: number[] } }>("DOM.getBoxModel", {
      objectId,
    });
    checkAbort();
    const quad = box.model.content;
    return {
      x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4,
      y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4,
    };
  };

  // A layout shift between the library's box measurement and its mouse event
  // leaves that point over whatever slid into place. Measure the resolved target
  // afresh, as Playwright's actionability retry does. A covered target measures
  // to the same point and keeps waiting, so an overlay is never clicked through.
  const settle = async (objectId: string, stable: boolean, focused: boolean) => {
    while (true) {
      const status = await guard(objectId, stable, focused);
      if (status === "not hit") {
        try {
          point = await measure(objectId);
        } catch (error) {
          if (error instanceof InteractionError) throw error;
          // A target re-rendering can lose its box for a frame; the next guard
          // reports it as not ready, replaced or missing, as at any other time.
          await nextObservation();
        }
      } else if (status === "not ready") await nextObservation();
      else return status;
    }
  };

  const scopedSession = new Proxy(session, {
    get(target, property) {
      if (property !== "send") {
        const member = Reflect.get(target, property, target);
        return typeof member === "function" ? member.bind(target) : member;
      }
      const send = <R = unknown>(method: string, params?: object): Promise<R> => {
        const operation = commandTail.then(async () => {
          // After abort the target is being closed, and a cleanup send racing
          // socket closure can stay unresolved; start no new one.
          if (method === "Runtime.releaseObject" && signal.aborted) return undefined;
          let dispatched = params;
          if (method !== "Runtime.releaseObject") {
            checkAbort();
            if (failure) throw failure;
            const input = method.startsWith("Input.");
            const fillHelper = kind === "fill" && method === "Runtime.callFunctionOn";
            const mouse = kind === "click" && method === "Input.dispatchMouseEvent";
            if (input || fillHelper) {
              // A pointerdown handler can remove its button, so the guard does not
              // require the old target again for mouse-up. The press watch follows
              // the release.
              const release =
                method === "Input.dispatchMouseEvent" &&
                (params as { type?: string })?.type === "mouseReleased";
              if (!release) {
                if (mouse) {
                  const coordinates = params as Point;
                  point = pointer ?? { x: coordinates.x, y: coordinates.y };
                }
                if (!targetObject) throw new InteractionError("browser target was not resolved");
                // Install the watch before the final settle, so the guard's last check
                // stays the last round trip before the press. An extra round trip there
                // lets a release land on a control that slid in about 4x more often
                // (measured at 12x CPU throttle).
                const typing = kind === "fill" && input;
                if (
                  ((mouse && (params as { type?: string })?.type === "mousePressed") || typing) &&
                  !pressWatch
                ) {
                  const watch = await session.send<Evaluation>("Runtime.callFunctionOn", {
                    objectId: targetObject,
                    functionDeclaration: typing ? typingWatchFunction : pressWatchFunction,
                    arguments: [
                      { value: PRESS_BINDING },
                      { value: pressToken },
                      { value: selector },
                    ],
                    returnByValue: false,
                  });
                  if (watch.exceptionDetails || !watch.result.objectId)
                    throw new InteractionError("browser interaction could not watch the press");
                  pressWatch = watch.result.objectId;
                }
                // Chromium can defer focus handlers until the next renderer turn, so
                // recheck after animation frames before typing. Only observations and
                // measurements repeat here: the pending library command is not sent yet.
                let status = await settle(
                  targetObject,
                  kind === "click" || input,
                  input && kind === "fill",
                );
                // The target moved after this click's pointer reached it. Move the
                // pointer to it and check again before pressing.
                while (
                  status === "ready" &&
                  mouse &&
                  pointer &&
                  point &&
                  (point.x !== pointer.x || point.y !== pointer.y)
                ) {
                  if (++correctiveHovers > CORRECTIVE_HOVERS)
                    throw new InteractionError(
                      `browser interaction target moved more than ${CORRECTIVE_HOVERS} times while being followed`,
                    );
                  checkAbort();
                  mutationStarted = true;
                  pointer = point;
                  await session.send("Input.dispatchMouseEvent", {
                    type: "mouseMoved",
                    x: pointer.x,
                    y: pointer.y,
                    button: "none",
                  });
                  status = await settle(targetObject, true, false);
                }
                if (status !== "ready") throw new InteractionError(`browser interaction ${status}`);
                if (mouse) pointer = point;
              }
              if (mouse && pointer) dispatched = { ...params, x: pointer.x, y: pointer.y };
              checkAbort();
              mutationStarted = true;
              if (mouse && release && pressWatch) {
                // The release goes straight after the press; the verdict is read only
                // after it. A page that navigated may reject the release: the verdict
                // decides first, and otherwise the rejection is rethrown.
                let rejected: unknown;
                const result = await session.send(method, dispatched).catch((error: unknown) => {
                  rejected = error;
                });
                // After an abort the browser is being discarded and a cleanup send
                // can hang, so leave the watch with it.
                checkAbort();
                const missed = await readPressWatch();
                if (missed !== null) {
                  await finishPressWatch();
                  throw new InteractionError(missed);
                }
                if (rejected !== undefined) throw rejected;
                return result;
              }
            }
          }
          // Stagehand releases its handles after the click. A click that navigated
          // destroyed their context, and that rejection is not a failed click.
          if (method === "Runtime.releaseObject")
            return session.send(method, dispatched).catch(() => undefined);
          if (kind === "fill" && method.startsWith("Input.") && pressWatch) {
            const result = await session.send(method, dispatched);
            checkAbort();
            if (!(await readTypingWatch()))
              throw new InteractionError("browser fill text did not reach the target");
            return result;
          }
          return session.send(method, dispatched);
        });
        // Stagehand pipelines mouse events and can swallow preparation errors.
        // Serialize its commands and latch the first failure so no input starts
        // after a guard failed.
        commandTail = operation.then(
          () => undefined,
          (error) => {
            failure ??=
              error instanceof InteractionError
                ? error
                : new InteractionError("browser interaction failed");
          },
        );
        return operation as Promise<R>;
      };
      return send;
    },
  });
  const frame = new Frame(scopedSession, owner.frameId, owner.pageId, owner.isBrowserRemote());

  class GuardedLocator extends Locator {
    override async resolveNode() {
      while (true) {
        checkAbort();
        if (failure) throw failure;
        // Validate main-document CSS before Stagehand's resolver can fall back
        // to shadow piercing or rewrite its extended selector syntax.
        const count = await page.evaluate<number>(`(() => {
          try { return document.querySelectorAll(${JSON.stringify(selector)}).length; }
          catch { return -1; }
        })()`);
        if (count < 0) throw new InteractionError("browser interaction invalid CSS");
        if (count > 1) throw new InteractionError("browser interaction ambiguous");
        if (count === 0) {
          if (targetId !== undefined) throw new InteractionError("browser interaction replaced");
          await nextObservation();
          continue;
        }
        // Native querySelectorAll avoids Stagehand's `>>` rewriting and shadow
        // fallback.
        const resolved = await session.send<Evaluation>("Runtime.evaluate", {
          expression: `(() => { const nodes = document.querySelectorAll(${JSON.stringify(selector)}); return nodes.length === 1 ? nodes[0] : null; })()`,
          returnByValue: false,
        });
        if (!resolved.result.objectId)
          throw new InteractionError("browser target changed during resolution");
        const node = { objectId: resolved.result.objectId, nodeId: null };
        let keep = false;
        try {
          const identity = await session.send<{ node: { backendNodeId: number } }>(
            "DOM.describeNode",
            { objectId: node.objectId },
          );
          if (targetId !== undefined && targetId !== identity.node.backendNodeId)
            throw new InteractionError("browser interaction replaced");
          point = undefined;
          const initial = await guard(node.objectId);
          if (initial !== "ready") {
            if (initial !== "not ready" || mutationStarted)
              throw new InteractionError(`browser interaction ${initial}`);
            await nextObservation();
            continue;
          }
          if (kind === "click") {
            try {
              point = await measure(node.objectId);
            } catch (error) {
              if (error instanceof InteractionError) throw error;
              // As in settle: a re-rendering target can lose its box for a frame.
              await nextObservation();
              continue;
            }
          }
          const status = await guard(node.objectId, kind === "click");
          if (status === "ready") {
            targetId = identity.node.backendNodeId;
            // Retain an independent handle: Stagehand releases its own handle
            // between fill preparation and Input.insertText.
            if (!targetObject) {
              const retained = await session.send<{ object: { objectId?: string } }>(
                "DOM.resolveNode",
                { backendNodeId: targetId },
              );
              targetObject = retained.object.objectId;
            }
            checkAbort();
            keep = true;
            return node;
          }
          // A miss at the point just measured is resolved and measured anew.
          if ((status !== "not ready" && status !== "not hit") || mutationStarted)
            throw new InteractionError(`browser interaction ${status}`);
        } finally {
          if (!keep && !signal.aborted)
            await session
              .send("Runtime.releaseObject", { objectId: node.objectId })
              .catch(() => undefined);
        }
        await nextObservation();
      }
    }
  }
  async function nextObservation() {
    checkAbort();
    // Animation-frame polling follows renderer progress without a sleep. The
    // executor deadline bounds a backgrounded or stalled renderer.
    await page.evaluate("new Promise(resolve => requestAnimationFrame(() => resolve(null)))");
    checkAbort();
  }

  if (!pressBindingSessions.has(session)) {
    await session.send("Runtime.addBinding", { name: PRESS_BINDING });
    pressBindingSessions.add(session);
    checkAbort();
  }
  session.on("Runtime.bindingCalled", onPressBinding);
  if (kind === "click") {
    session.on("Page.frameRequestedNavigation", onNavigation);
    session.on("Page.frameStartedNavigating", onNavigation);
  }
  try {
    const locator = new GuardedLocator(frame, `css=${selector}`);
    if (kind === "click") await locator.click({ button: "left", clickCount: 1 });
    else await locator.fill(value as string);
    await commandTail;
    checkAbort();
    if (failure) throw failure;
    // Input handlers may consume the value or remove the control, so a caller
    // can opt out of confirmation.
    if (kind === "fill" && verifyValue) {
      if (!targetObject || (await guard(targetObject)) !== "ready")
        throw new InteractionError("browser fill target changed before confirmation");
      const confirmed = await session.send<Evaluation>("Runtime.callFunctionOn", {
        objectId: targetObject,
        // A detached old control that kept the text is not a successful fill of
        // the live selector.
        functionDeclaration:
          "function(selector, value) { const nodes = document.querySelectorAll(selector); return nodes.length === 1 && nodes[0] === this && this.isConnected && this.value === value; }",
        arguments: [{ value: selector }, { value }],
        returnByValue: true,
      });
      checkAbort();
      if (confirmed.exceptionDetails || confirmed.result.value !== true)
        throw new InteractionError("browser fill exact value was not confirmed");
    }
  } catch (error) {
    checkAbort();
    // Stagehand errors may contain fill text, DOM text or selector arguments.
    throw error instanceof InteractionError
      ? error
      : new InteractionError("browser interaction failed");
  } finally {
    await commandTail;
    session.off("Runtime.bindingCalled", onPressBinding);
    if (kind === "click") {
      session.off("Page.frameRequestedNavigation", onNavigation);
      session.off("Page.frameStartedNavigating", onNavigation);
    }
    // After an abort the browser is being discarded, and a send could hang.
    if (pressWatch && !signal.aborted) await finishPressWatch();
    if (targetObject && !signal.aborted)
      await session
        .send("Runtime.releaseObject", { objectId: targetObject })
        .catch(() => undefined);
  }
}
