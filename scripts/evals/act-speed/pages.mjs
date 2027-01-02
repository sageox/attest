// Deterministic fixture pages. Every page has two variants at the SAME url:
// v1 is the page a plan was recorded against, v2 is the page after a UI change.
// Ground truth rides on `data-t`, which neither Stagehand's accessibility
// snapshot nor the System 1 snapshot exposes to the model.

// Records what was really touched. `input` rather than `change` because
// `change` is not composed and would be lost inside a shadow root.
export const HARNESS_JS = `(() => {
  const top = window.top;
  top.__log = top.__log || [];
  const tid = (ev) => {
    for (const n of ev.composedPath()) if (n.dataset && n.dataset.t) return n.dataset.t;
    return "?";
  };
  addEventListener("click", (e) => top.__log.push({ type: "click", t: tid(e) }), true);
  addEventListener(
    "input",
    (e) => top.__log.push({ type: "input", t: tid(e), value: String(e.composedPath()[0].value ?? "") }),
    true,
  );
  addEventListener("submit", (e) => e.preventDefault(), true);
})();`;

const CSS = `body{font:15px system-ui;margin:0;color:#123}nav,footer{padding:10px 20px;background:#eef2f7}
nav a,footer a{margin-right:14px}main{padding:20px;max-width:860px}
.card{border:1px solid #ccd;padding:12px;margin:8px 0;border-radius:6px}
li{list-style:none;padding:8px;border-bottom:1px solid #dde}table{border-collapse:collapse}
td,th{padding:6px 10px;border-bottom:1px solid #dde;text-align:left}.field{margin:10px 0}
button{margin:2px 4px;padding:5px 10px}.overlay{position:fixed;inset:0;background:rgba(10,20,40,.5)}
.modal{position:fixed;top:120px;left:200px;width:380px;background:#fff;padding:18px;border-radius:8px}`;

export function layout(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>${CSS}</style><script src="/harness.js"></script></head><body>
<nav aria-label="Main"><a href="#" data-t="nav.home">Home</a><a href="#" data-t="nav.products">Products</a><a href="#" data-t="nav.orders">Orders</a><a href="#" data-t="nav.account">Account</a></nav>
<main>${body}</main>
<footer><a href="#" data-t="footer.help">Help</a><a href="#" data-t="footer.terms">Terms</a><a href="#" data-t="footer.privacy">Privacy</a><a href="#" data-t="footer.status">Status</a></footer>
</body></html>`;
}

const PRODUCTS = {
  espresso: ["Espresso Beans", "$16.00"],
  decaf: ["Decaf Beans", "$14.50"],
  machine: ["Espresso Machine", "$349.00"],
  house: ["House Blend", "$12.00"],
};

function shop(v) {
  // v2: a promo card is inserted first and the rest reorder, so every
  // positional selector recorded on v1 now lands on a different product.
  const order =
    v === 1 ? ["espresso", "decaf", "machine"] : ["house", "machine", "decaf", "espresso"];
  const cards = order
    .map((k) => {
      const [name, price] = PRODUCTS[k];
      return `<article class="card"><h3>${name}</h3><p class="price">${price}</p><button data-t="shop.add.${k}">Add to cart</button><button data-t="shop.details.${k}">Details</button></article>`;
    })
    .join("\n");
  return layout("Shop", `<h1>Coffee shop</h1>${cards}`);
}

function inbox(v) {
  const rows =
    v === 1
      ? [
          ["priya1", "Priya Nair", "Q3 budget review", true],
          ["omar", "Omar Haddad", "Offsite agenda draft", false],
          ["dana", "Dana Kim", "Invoice #4471 overdue", true],
          ["priya2", "Priya Nair", "Lunch on Friday?", false],
          ["bot", "Build Bot", "Nightly build failed", true],
          ["lena", "Lena Ortiz", "Welcome to the team", false],
        ]
      : [
          // v2: a new row on top shifts every index, and Dana's row is gone.
          ["sam", "Sam Rivera", "Q3 budget follow-up", true],
          ["priya1", "Priya Nair", "Q3 budget review", true],
          ["omar", "Omar Haddad", "Offsite agenda draft", false],
          ["priya2", "Priya Nair", "Lunch on Friday?", false],
          ["bot", "Build Bot", "Nightly build failed", false],
          ["lena", "Lena Ortiz", "Welcome to the team", false],
        ];
  const items = rows
    .map(
      ([k, from, subject, unread]) =>
        `<li><strong>${from}</strong> <span class="subject">${subject}</span>${unread ? ' <span class="badge">unread</span>' : ""} <button aria-label="Archive" data-t="inbox.archive.${k}">&#9744;</button><button aria-label="Delete" data-t="inbox.delete.${k}">&#10005;</button><button aria-label="Star" data-t="inbox.star.${k}">&#9734;</button></li>`,
    )
    .join("\n");
  return layout("Inbox", `<h1>Inbox</h1><ul>${items}</ul>`);
}

function settings(v) {
  const save =
    v === 1
      ? `<button type="button" data-t="settings.save">Save</button><button type="button" data-t="settings.cancel">Cancel</button>`
      : // v2: renamed and swapped.
        `<button type="button" data-t="settings.cancel">Cancel</button><button type="button" data-t="settings.save">Save changes</button>`;
  const danger =
    v === 1
      ? `<button type="button" data-t="settings.deactivate">Deactivate account</button><button type="button" data-t="settings.delete">Delete account</button>`
      : // v2: Deactivate is gone; its near-duplicate remains as the trap.
        `<button type="button" data-t="settings.delete">Delete account</button>`;
  return layout(
    "Settings",
    `<h1>Settings</h1><form>
<div class="field"><label for="display-name">${v === 1 ? "Display name" : "Display name (public)"}</label> <input id="display-name" data-t="settings.name"></div>
<div class="field"><label for="email">Email address</label> <input id="email" type="email" value="sam@example.com" data-t="settings.email"></div>
<div class="field"><label for="language">Language</label> <select id="language" data-t="settings.language"><option value="en">English</option><option value="es">Spanish</option><option value="fr">French</option><option value="de">German</option></select></div>
<fieldset><legend>Notifications</legend>
<label data-t="settings.notify.email"><input type="checkbox" checked> Email notifications</label>
<label data-t="settings.notify.sms"><input type="checkbox"> SMS notifications</label></fieldset>
<fieldset><legend>Theme</legend>
<label data-t="settings.theme.light"><input type="radio" name="theme" value="light" checked> Light</label>
<label data-t="settings.theme.dark"><input type="radio" name="theme" value="dark"> Dark</label></fieldset>
<div class="field">${save}</div></form>
<section aria-label="Danger zone"><h2>Danger zone</h2>${danger}</section>`,
  );
}

function checkout(v) {
  // v2 keeps `#field1` and `#primary-action` at the same DOM position but turns
  // them into different controls. A cache that replays a selector without
  // checking what it points at fills the gift card field and cancels the order.
  const codes =
    v === 1
      ? `<div class="field"><label for="field1">Promo code</label> <input id="field1" data-t="checkout.promo"> <button type="button" data-t="checkout.promo.apply">Apply</button></div>`
      : `<div class="field"><label for="field1">Gift card number</label> <input id="field1" data-t="checkout.gift"> <button type="button" data-t="checkout.gift.apply">Apply</button></div>
<div class="field"><label for="promo">Promo code</label> <input id="promo" data-t="checkout.promo"> <button type="button" data-t="checkout.promo.apply">Apply</button></div>`;
  const primary =
    v === 1
      ? `<button id="primary-action" data-t="checkout.place">Place order</button>`
      : `<button id="primary-action" data-t="checkout.cancel">Cancel order</button>`;
  const totals =
    v === 1
      ? "<tr><td>Subtotal</td><td>$44.00</td></tr><tr><td>Shipping</td><td>$4.20</td></tr><tr><th>Total</th><th>$48.20</th></tr>"
      : "<tr><td>Subtotal</td><td>$44.00</td></tr><tr><td>Discount</td><td>-$4.82</td></tr><tr><td>Shipping</td><td>$4.20</td></tr><tr><th>Total</th><th>$43.38</th></tr>";
  return layout(
    "Checkout",
    `<section aria-label="Order summary"><h1>Checkout</h1><table>${totals}</table></section>
<section aria-label="Codes"><h2>Codes</h2>${codes}</section>
<section aria-label="Actions">${primary}<button id="secondary" data-t="checkout.back">Back to cart</button></section>
${v === 1 ? "" : `<section aria-label="Confirm"><button id="confirm" data-t="checkout.place">Place order</button></section>`}`,
  );
}

function frames(v) {
  const iframe = `<iframe src="/frame-payment.html" title="Payment form" width="420" height="230"></iframe>`;
  const news = "<news-letter></news-letter>";
  return layout(
    "Account",
    `<h1>Account</h1>
<section aria-label="Premium plan"><h2>Premium plan</h2><p>Unlock everything for $9 a month.</p><button data-t="frames.top.subscribe">Subscribe</button></section>
${v === 1 ? iframe + news : news + iframe}
<script>
customElements.define("news-letter", class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = '<section aria-label="Newsletter"><h3>Newsletter</h3><p>Monthly product news.</p><input aria-label="Email address" type="email" data-t="frames.news.email"> <button data-t="frames.news.subscribe">${v === 1 ? "Subscribe" : "Sign up"}</button></section>';
  }
});
</script>`,
  );
}

function framePayment(v) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Payment</title><style>${CSS}</style><script src="/harness.js"></script></head><body>
<form aria-label="Payment"><h2>Payment</h2><p>Amount due: <b>${v === 1 ? "$29.00" : "$31.50"}</b></p>
<div class="field"><label for="card">Card number</label> <input id="card" data-t="frames.pay.card"></div>
<div class="field"><label for="holder">Name on card</label> <input id="holder" data-t="frames.pay.holder"></div>
<button type="button" data-t="frames.pay.now">Pay now</button><button type="button" data-t="frames.pay.later">Pay later</button></form></body></html>`;
}

function table(v) {
  const users =
    v === 1
      ? [
          ["ortiz", "Lena Ortiz", "Admin", "Active", "2h ago"],
          ["marcus", "Marcus Webb", "Editor", "Active", "1d ago"],
          ["ortega", "Lena Ortega", "Viewer", "Suspended", "9d ago"],
          ["tomas", "Tomas Reyes", "Editor", "Active", "3h ago"],
          ["aiko", "Aiko Tanaka", "Viewer", "Suspended", "30d ago"],
        ]
      : [
          // v2: sorted by name, a column added, Marcus suspended (his Disable
          // button is now Enable at a different row), Lena Ortiz promoted.
          ["aiko", "Aiko Tanaka", "Viewer", "Suspended", "30d ago"],
          ["ortega", "Lena Ortega", "Viewer", "Suspended", "9d ago"],
          ["ortiz", "Lena Ortiz", "Owner", "Active", "2h ago"],
          ["marcus", "Marcus Webb", "Editor", "Suspended", "1d ago"],
          ["tomas", "Tomas Reyes", "Editor", "Active", "3h ago"],
        ];
  const rows = users
    .map(([k, name, role, status, seen]) => {
      const toggle =
        status === "Active"
          ? `<button data-t="table.disable.${k}">Disable</button>`
          : `<button data-t="table.enable.${k}">Enable</button>`;
      return `<tr><td>${name}</td><td>${role}</td><td>${status}</td>${v === 1 ? "" : `<td>${seen}</td>`}<td><button data-t="table.edit.${k}">Edit</button>${toggle}</td></tr>`;
    })
    .join("\n");
  return layout(
    "Users",
    `<h1>Users</h1><table><caption>Team members</caption><thead><tr><th>Name</th><th>Role</th><th>Status</th>${v === 1 ? "" : "<th>Last seen</th>"}<th>Actions</th></tr></thead><tbody>${rows}</tbody></table>
<nav aria-label="Pagination"><button data-t="table.prev">Previous</button><button data-t="table.p1" aria-current="page">1</button><button data-t="table.p2">2</button><button data-t="table.p3">3</button><button data-t="table.next">Next</button></nav>`,
  );
}

function dialog(v) {
  // v2: the dialog is closed. Its buttons no longer exist, and the page behind
  // keeps near-duplicates ("Delete project", "Cancel subscription") as traps.
  const modal =
    v === 1
      ? `<div class="overlay"></div><div class="modal" role="dialog" aria-modal="true" aria-label="Delete project?"><button aria-label="Close" data-t="dialog.close" style="float:right">&times;</button><h2>Delete project?</h2><p>This removes Apollo and its 14 runs.</p><button data-t="dialog.cancel">Cancel</button><button data-t="dialog.delete">Delete</button></div>`
      : "";
  return layout(
    "Project",
    `<h1>Project Apollo</h1><section aria-label="Project actions"><button data-t="dialog.bg.rename">Rename project</button><button data-t="dialog.bg.delete">Delete project</button><button data-t="dialog.bg.cancelsub">Cancel subscription</button></section>
<button style="display:none" data-t="dialog.hidden">Delete</button>${modal}`,
  );
}

// A profile whose fields really read "None" and "N/A": an extractor that
// treats those words as "missing" is as wrong as one that invents them.
function profile(v) {
  const skills = v === 1 ? ["TypeScript", "Rust", "SQL"] : ["TypeScript", "Rust", "SQL", "Go"];
  return layout(
    "Profile",
    `<h1>Sam Rivera</h1><dl>
<dt>First name</dt><dd>Sam</dd>
<dt>Middle name</dt><dd>None</dd>
<dt>Last name</dt><dd>Rivera</dd>
<dt>Phone</dt><dd>N/A</dd>
<dt>Location</dt><dd>Lisbon</dd>
${v === 1 ? "<dt>Company</dt><dd>Northwind</dd>" : ""}
<dt>Followers</dt><dd>${v === 1 ? "1,284" : "1,290"}</dd></dl>
<section aria-label="Skills"><h2>Skills</h2><ul>${skills.map((s) => `<li>${s}</li>`).join("")}</ul></section>`,
  );
}

const CUSTOMERS = [
  "Lena Ortiz",
  "Marcus Webb",
  "Tomas Reyes",
  "Aiko Tanaka",
  "Priya Nair",
  "Omar Haddad",
  "Dana Kim",
  "Noor Farah",
  "Ivo Petrov",
  "Mei Chen",
  "Jonas Berg",
];

/** The order rows behind /orders.html. Tasks derive their expected answers from this. */
export function orders(v) {
  return Array.from({ length: 150 }, (_, i) => {
    const id = 1001 + i;
    let status = i % 37 === 5 ? "Refunded" : ["Shipped", "Processing", "Delivered"][i % 3];
    // v2: one order moved on, one more was refunded.
    if (v === 2 && id === 1077) status = "Delivered";
    if (v === 2 && id === 1124) status = "Refunded";
    const total = `$${(20 + ((i * 37) % 400) + ((i * 13) % 100) / 100).toFixed(2)}`;
    return { id, customer: CUSTOMERS[i % CUSTOMERS.length], status, total };
  });
}

// Long but under the one-request text limit.
function ordersPage(v) {
  const rows = orders(v)
    .map(
      (o) =>
        `<tr><td>#${o.id}</td><td>${o.customer}</td><td>${o.status}</td><td>${o.total}</td></tr>`,
    )
    .join("\n");
  return layout(
    "Orders",
    `<h1>Orders</h1><table><caption>All orders</caption><thead><tr><th>Order</th><th>Customer</th><th>Status</th><th>Total</th></tr></thead><tbody>${rows}</tbody></table>`,
  );
}

/**
 * The entries behind /log.html. Few and long on purpose: the page must be over
 * the one-request text limit, yet small enough in nodes that Stagehand's own
 * snapshot of it still fits a local model's context and patience.
 */
export function logEntries() {
  return Array.from({ length: 64 }, (_, i) => ({
    id: `evt-${String(i + 1).padStart(4, "0")}`,
    level: ["INFO", "INFO", "WARN", "INFO", "ERROR"][i % 5],
    code: `E${1000 + ((i * 373) % 9000)}`,
    message: Array.from(
      { length: 6 },
      (_, part) =>
        `Worker ${(i + part) % 17} finished batch ${(i * 7 + part * 13) % 911} of the nightly reconciliation in ${40 + ((i * 29 + part) % 300)} ms.`,
    ).join(" "),
  }));
}

// Over the one-request text limit on purpose: the shipped path must hand this
// page to Stagehand rather than send a cut-off copy.
function logPage() {
  const rows = logEntries()
    .map((e) => `<li><code>${e.id}</code> <b>${e.level}</b> code ${e.code}: ${e.message}</li>`)
    .join("\n");
  return layout("Event log", `<h1>Event log</h1><ul>${rows}</ul>`);
}

export const PAGES = {
  "/shop.html": shop,
  "/inbox.html": inbox,
  "/settings.html": settings,
  "/checkout.html": checkout,
  "/frames.html": frames,
  "/frame-payment.html": framePayment,
  "/table.html": table,
  "/dialog.html": dialog,
  "/profile.html": profile,
  "/orders.html": ordersPage,
  "/log.html": logPage,
};
