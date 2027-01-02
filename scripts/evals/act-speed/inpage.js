// Runs inside the page. One pass over the document, its open shadow roots and
// its same-origin iframes lists the visible controls; the list is the whole
// page description the System 1 arm sends to the model.
// Cross-origin iframes and closed shadow roots are NOT covered by this prototype.
(() => {
  const CONTROL =
    'a[href],button,input:not([type="hidden"]),select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"],[onclick],[contenteditable="true"]';
  const REGION = "dialog,[role=dialog],fieldset,section,form,nav,header,footer,aside,table,article";
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();

  const parentOf = (n) => {
    if (n.parentElement) return n.parentElement;
    const root = n.getRootNode();
    if (root instanceof ShadowRoot) return root.host;
    const frame = root.defaultView?.frameElement;
    return frame || null;
  };

  function walk(root, out) {
    for (const el of root.querySelectorAll("*")) {
      if (el.matches(CONTROL)) out.push(el);
      if (el.shadowRoot) walk(el.shadowRoot, out);
      if (el.tagName === "IFRAME") {
        try {
          if (el.contentDocument) walk(el.contentDocument, out);
        } catch {}
      }
    }
    return out;
  }

  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox" || type === "radio") return type;
      if (type === "submit" || type === "button" || type === "reset") return "button";
      return "textbox";
    }
    return "button";
  }

  function labelFor(el) {
    const root = el.getRootNode();
    if (el.id) {
      const l = root.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (l) return l;
    }
    return el.closest("label");
  }

  function nameOf(el) {
    const aria = el.getAttribute("aria-label");
    if (aria) return norm(aria);
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const root = el.getRootNode();
      const text = by
        .split(/\s+/)
        .map((id) => root.getElementById?.(id)?.textContent || "")
        .join(" ");
      if (norm(text)) return norm(text);
    }
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "select" || tag === "textarea") {
      const l = labelFor(el);
      if (l) return norm(l.textContent);
      if (tag === "input" && /^(submit|button|reset)$/i.test(el.type)) return norm(el.value);
      return norm(
        el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name"),
      );
    }
    return norm(
      el.innerText || el.textContent || el.getAttribute("title") || el.getAttribute("alt"),
    );
  }

  // Text of `node` that belongs to no other control: the row, card or field
  // that tells two same-named buttons apart.
  function ownText(node, self, selfLabel) {
    const doc = node.ownerDocument;
    const tw = doc.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const parts = [];
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      const p = n.parentElement;
      if (!p) continue;
      if (self.contains(p) || selfLabel?.contains(p)) continue;
      const owner = p.closest(CONTROL);
      if (owner && node.contains(owner)) continue;
      if (p.closest("script,style,option")) continue;
      parts.push(n.nodeValue);
    }
    return norm(parts.join(" "));
  }

  function contextOf(el) {
    const selfLabel = labelFor(el);
    let n = el.parentElement;
    // Stops at the enclosing region, whose label is reported separately. Past
    // it the text is the page, not the row, and would change on any edit.
    for (let depth = 0; n && depth < 5; depth += 1, n = n.parentElement) {
      if (n.matches(REGION) || n === n.ownerDocument.body) break;
      const text = ownText(n, el, selfLabel);
      if (text) return text.slice(0, 80);
    }
    return "";
  }

  function regionOf(el) {
    for (let n = parentOf(el); n; n = parentOf(n)) {
      if (n.tagName === "IFRAME") {
        const title = norm(n.getAttribute("title") || n.getAttribute("name"));
        if (title) return `frame "${title}"`;
        continue;
      }
      if (!n.matches?.(REGION)) continue;
      const kind = n.getAttribute("role") || n.tagName.toLowerCase();
      const label = norm(
        n.getAttribute("aria-label") ||
          n.querySelector(
            ":scope > legend, :scope > caption, :scope > h1, :scope > h2, :scope > h3, :scope > h4",
          )?.textContent,
      );
      if (label) return `${kind} "${label}"`;
      if (/^(nav|footer|header|dialog)$/.test(kind)) return kind;
    }
    return "";
  }

  function visible(el) {
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    // Hit-test in the element's own root, so a control under a modal overlay
    // is left out the same way a real click on it would be intercepted.
    const root = el.getRootNode();
    const hit = root.elementFromPoint?.(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit) return true; // outside the viewport: scrolled to before acting
    if (hit === el || el.contains(hit)) return true;
    const label = hit.closest?.("label");
    if (label && (label.contains(el) || label.control === el)) return true;
    return false;
  }

  // A checkbox or radio wrapped in its label is one control, not two.
  function fingerprint(el) {
    return {
      role: roleOf(el),
      type:
        el.tagName.toLowerCase() === "input"
          ? (el.getAttribute("type") || "text").toLowerCase()
          : "",
      name: nameOf(el),
      context: contextOf(el),
      region: regionOf(el),
    };
  }

  function selectorOf(el) {
    const segments = [];
    let cur = el;
    while (cur) {
      const root = cur.getRootNode();
      let css;
      if (cur.id && root.querySelectorAll(`#${CSS.escape(cur.id)}`).length === 1) {
        css = `#${CSS.escape(cur.id)}`;
      } else {
        const parts = [];
        for (let n = cur; n && n.nodeType === 1; n = n.parentElement) {
          const same = n.parentElement
            ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName)
            : [n];
          parts.unshift(`${n.tagName.toLowerCase()}:nth-of-type(${same.indexOf(n) + 1})`);
        }
        css = parts.join(" > ");
      }
      segments.unshift(css);
      if (root instanceof ShadowRoot) cur = root.host;
      else cur = root.defaultView?.frameElement || null;
    }
    return segments;
  }

  function resolve(segments) {
    let root = document;
    let el = null;
    for (const css of segments) {
      if (!root) return null;
      el = root.querySelector(css);
      if (!el) return null;
      root = el.tagName === "IFRAME" ? el.contentDocument : el.shadowRoot;
    }
    return el;
  }

  function describe(el, index) {
    const f = fingerprint(el);
    let line = `[${index}] ${f.role} "${f.name}"`;
    if (f.role === "checkbox" || f.role === "radio")
      line += el.checked ? " (checked)" : " (unchecked)";
    if (el.tagName === "SELECT") {
      line += ` options: ${[...el.options].map((o) => norm(o.textContent)).join(" | ")}`;
    }
    if (el.disabled) line += " (disabled)";
    if (f.context) line += ` — near: ${f.context}`;
    if (f.region) line += ` — in: ${f.region}`;
    return { line, fingerprint: f, selector: selectorOf(el) };
  }

  const api = {
    elements: [],
    snapshot() {
      api.elements = walk(document, []).filter(visible);
      return api.elements.map((el, i) => describe(el, i));
    },
    // Where to click, in top-level viewport coordinates.
    point(el) {
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      let x = r.left + r.width / 2;
      let y = r.top + r.height / 2;
      for (let w = el.ownerDocument.defaultView; w?.frameElement; w = w.parent) {
        const fr = w.frameElement.getBoundingClientRect();
        x += fr.left + w.frameElement.clientLeft;
        y += fr.top + w.frameElement.clientTop;
      }
      return { x, y };
    },
    pointAt(index) {
      return api.point(api.elements[index]);
    },
    setValue(el, value) {
      el.focus();
      const proto =
        el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      // The native setter, so a framework that patched `value` still sees the change.
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
    choose(el, value) {
      const want = norm(value).toLowerCase();
      const option = [...el.options].find(
        (o) => norm(o.textContent).toLowerCase() === want || o.value.toLowerCase() === want,
      );
      if (!option) return false;
      el.value = option.value;
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
    // What a recorded selector points at now, or null when it resolves to
    // nothing a user could act on.
    probe(segments) {
      const el = resolve(segments);
      if (!el || !visible(el)) return null;
      api.probed = el;
      return fingerprint(el);
    },
    pageText() {
      const parts = [];
      const visit = (root) => {
        const doc = root.ownerDocument || root;
        const tw = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        for (let n = tw.nextNode(); n; n = tw.nextNode()) {
          if (n.nodeType === 3) {
            const p = n.parentElement;
            if (p && !p.closest("script,style") && p.checkVisibility() && norm(n.nodeValue)) {
              parts.push(norm(n.nodeValue));
            }
          } else if (n.shadowRoot) {
            visit(n.shadowRoot);
          } else if (n.tagName === "IFRAME") {
            try {
              if (n.contentDocument?.body) visit(n.contentDocument.body);
            } catch {}
          } else if (/^(TR|LI|P|H1|H2|H3|H4|DIV|ARTICLE|SECTION|BR)$/.test(n.tagName)) {
            parts.push("\n");
          }
        }
      };
      visit(document.body);
      return parts
        .join(" ")
        .replace(/ ?\n ?/g, "\n")
        .replace(/\n+/g, "\n")
        .trim();
    },
  };
  window.__ev = api;
  return true;
})();
