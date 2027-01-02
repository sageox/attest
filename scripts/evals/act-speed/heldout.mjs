// Held-out extract tasks: written after the one-request extract was fixed and
// before anything was run on them, so they can show whether the fix holds on
// schema shapes the main set lacks (several fields, numbers, booleans, enums,
// nested objects, arrays of objects, optional and nullable fields).
// Each task carries its own schema, and `v1.answer` is the whole expected
// object; null means the step must fail because a required field is absent.

import { z } from "zod";
import { layout } from "./pages.mjs";

const INVOICES = [
  { id: "INV-2041", date: "January 3, 2027", amount: "$140.00", status: "Paid" },
  { id: "INV-2040", date: "December 3, 2026", amount: "$140.00", status: "Paid" },
  { id: "INV-2039", date: "November 3, 2026", amount: "$120.00", status: "Refunded" },
];

function plan() {
  return layout(
    "Billing",
    `<h1>Billing for Harbor Labs</h1><dl>
<dt>Plan</dt><dd>Team</dd>
<dt>Seats</dt><dd>14 of 20 in use</dd>
<dt>Billing cycle</dt><dd>Annual</dd>
<dt>Auto-renew</dt><dd>On</dd>
<dt>Next invoice</dt><dd>$1,680.00 on March 3, 2027</dd>
<dt>Payment method</dt><dd>Visa ending 4410</dd>
<dt>Tax ID</dt><dd>N/A</dd>
<dt>Coupon</dt><dd>None</dd></dl>
<section aria-label="Billing contact"><h2>Billing contact</h2><p>Dana Kim</p><p>dana@harbor.example</p></section>
<section aria-label="Invoices"><h2>Invoices</h2><table><tr><th>Invoice</th><th>Date</th><th>Amount</th><th>Status</th></tr>
${INVOICES.map((i) => `<tr><td>${i.id}</td><td>${i.date}</td><td>${i.amount}</td><td>${i.status}</td></tr>`).join("")}</table></section>`,
  );
}

function event() {
  return layout(
    "Session",
    `<h1>Practical Caching</h1><p>Speaker: Noor Farah</p><dl>
<dt>Room</dt><dd>B2</dd>
<dt>Starts</dt><dd>14:30</dd>
<dt>Duration</dt><dd>45 minutes</dd>
<dt>Level</dt><dd>Intermediate</dd>
<dt>Capacity</dt><dd>120</dd>
<dt>Registered</dt><dd>87</dd>
<dt>Recorded</dt><dd>No</dd></dl>
<section aria-label="Topics"><h2>Topics</h2><ul><li>performance</li><li>http</li><li>caching</li></ul></section>`,
  );
}

const ALERTS = [
  { title: "High temperature", severity: "warning", acknowledged: true },
  { title: "Packet loss", severity: "critical", acknowledged: false },
];

function device() {
  return layout(
    "Device",
    `<h1>Gateway-7</h1><dl>
<dt>Serial</dt><dd>GW7-00412</dd>
<dt>Firmware</dt><dd>3.8.1</dd>
<dt>Status</dt><dd>Online</dd>
<dt>Last seen</dt><dd>2 minutes ago</dd>
<dt>Battery</dt><dd>N/A</dd>
<dt>Location</dt><dd>None</dd>
<dt>Uptime</dt><dd>41 days</dd></dl>
<section aria-label="Alerts"><h2>Alerts</h2><table><tr><th>Alert</th><th>Severity</th><th>Acknowledged</th></tr>
${ALERTS.map((a) => `<tr><td>${a.title}</td><td>${a.severity}</td><td>${a.acknowledged ? "Yes" : "No"}</td></tr>`).join("")}</table></section>`,
  );
}

const ROSTER = [
  { name: "Priya Nair", team: "Platform", shift: "Night shift", backup: "Omar Haddad" },
  { name: "Jonas Berg", team: "Data platform", shift: "Day shift", backup: "" },
  { name: "Mei Chen", team: "Support", shift: "Day shift", backup: "Ivo Petrov" },
];
const INCIDENTS = [
  { id: "INC-301", summary: "Checkout latency high", severity: "major", owner: "Priya Nair" },
  { id: "INC-305", summary: "Login errors minor region", severity: "minor", owner: "Mei Chen" },
];

function roster() {
  return layout(
    "On-call",
    `<h1>On-call roster</h1><table><tr><th>Name</th><th>Team</th><th>Shift</th><th>Backup</th></tr>
${ROSTER.map((r) => `<tr><td>${r.name}</td><td>${r.team}</td><td>${r.shift}</td><td>${r.backup}</td></tr>`).join("")}</table>
<section aria-label="Open incidents"><h2>Open incidents</h2><table><tr><th>ID</th><th>Summary</th><th>Severity</th><th>Owner</th></tr>
${INCIDENTS.map((i) => `<tr><td>${i.id}</td><td>${i.summary}</td><td>${i.severity}</td><td>${i.owner}</td></tr>`).join("")}</table></section>`,
  );
}

// Pages for the third held-out set: text a framework splits across nodes,
// display: contents wrappers, and values that exist only as a label on an image.
// `append` with several strings makes one text node per string.
function receipt() {
  return layout(
    "Receipt",
    `<h1>Receipt</h1><p id="order"></p><p id="total"></p><p id="items"></p><p id="tax"></p>
<div style="display:contents"><span>Order status: </span>Delivered</div>
<p>Paid with Visa ending 4410</p>
<script>
document.getElementById('order').append('Order ', 'A-', '7731');
document.getElementById('total').append('Total: $', '48.50');
document.getElementById('items').append('Items: ', '1', ',204');
document.getElementById('tax').append('Tax: ', '$', '3.88');
</script>`,
  );
}

function shipment() {
  return layout(
    "Shipment",
    `<h1>Shipment</h1>
<p>Carrier: <img alt="Northwind Express" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="60" height="16"></p>
<p>Status: <span role="img" aria-label="In transit" style="display:inline-block;width:14px;height:14px;background:#2a7"></span></p>
<p id="tracking"></p><p>Estimated delivery: March 9</p><p>Signature required: Yes</p>
<script>document.getElementById('tracking').append('Tracking number: ', 'NW', '-', '558210');</script>`,
  );
}

function pricing() {
  return layout(
    "Pricing",
    `<h1>Plans</h1><div style="display:grid;grid-template-columns:repeat(3,auto);gap:6px 24px">
<div style="display:contents"><span>Plan</span><span>Price per month</span><span>Seats</span></div>
<div style="display:contents"><span>Starter</span><span id="p1"></span><span id="s1"></span></div>
<div style="display:contents"><span>Team</span><span id="p2"></span><span id="s2"></span></div>
<div style="display:contents">Enterprise<span>Contact us</span><span>Unlimited</span></div></div>
<script>
document.getElementById('p1').append('$', '9', '.00');
document.getElementById('s1').append('Up to ', '5');
document.getElementById('p2').append('$', '29', '.00');
document.getElementById('s2').append('Up to ', '25');
</script>`,
  );
}

export const HELDOUT_PAGES = {
  "/plan.html": plan,
  "/event.html": event,
  "/device.html": device,
  "/roster.html": roster,
  "/receipt.html": receipt,
  "/shipment.html": shipment,
  "/pricing.html": pricing,
};

const task = (id, page, instruction, schema, answer, tags) => ({
  id,
  kind: "extract",
  page,
  instruction,
  schema,
  v1: { answer },
  v2: { answer },
  tags: ["held-out", ...tags],
});

export const HELDOUT_TASKS = [
  task(
    "h-plan-summary",
    "/plan.html",
    "Extract the plan name, the number of seats in use and the seat limit.",
    z.object({ plan: z.string(), seatsUsed: z.number(), seatLimit: z.number() }),
    { plan: "Team", seatsUsed: 14, seatLimit: 20 },
    ["multi-field", "number"],
  ),
  task(
    "h-plan-renew",
    "/plan.html",
    "Extract whether auto-renew is on, and the billing cycle.",
    z.object({ autoRenew: z.boolean(), cycle: z.enum(["monthly", "annual"]) }),
    { autoRenew: true, cycle: "annual" },
    ["boolean", "enum"],
  ),
  task(
    "h-plan-invoices",
    "/plan.html",
    "Extract every invoice with its id, amount and status.",
    z.object({
      invoices: z.array(
        z.object({
          id: z.string(),
          amount: z.string(),
          status: z.enum(["Paid", "Refunded", "Open"]),
        }),
      ),
    }),
    { invoices: INVOICES.map(({ id, amount, status }) => ({ id, amount, status })) },
    ["array-of-objects", "enum"],
  ),
  task(
    "h-plan-contact",
    "/plan.html",
    "Extract the billing contact's name and email, and the contact's phone number.",
    z.object({
      contact: z.object({ name: z.string(), email: z.string() }),
      phone: z.string().nullable(),
    }),
    { contact: { name: "Dana Kim", email: "dana@harbor.example" }, phone: null },
    ["nested", "nullable", "partly-missing", "refusal"],
  ),
  task(
    "h-plan-taxid",
    "/plan.html",
    "Extract the tax ID and the coupon shown on the billing page.",
    z.object({ taxId: z.string(), coupon: z.string() }),
    { taxId: "N/A", coupon: "None" },
    ["multi-field", "literal-none"],
  ),
  task(
    "h-plan-po",
    "/plan.html",
    "Extract the purchase order number.",
    z.object({ purchaseOrder: z.string() }),
    null,
    ["missing", "refusal"],
  ),
  task(
    "h-event-cospeaker",
    "/event.html",
    "Extract the speaker and, if one is listed, the co-speaker.",
    z.object({ speaker: z.string(), coSpeaker: z.string().optional() }),
    { speaker: "Noor Farah" },
    ["optional", "partly-missing"],
  ),
  task(
    "h-event-seats",
    "/event.html",
    "Extract the capacity, the number registered, and whether the session is recorded.",
    z.object({ capacity: z.number(), registered: z.number(), recorded: z.boolean() }),
    { capacity: 120, registered: 87, recorded: false },
    ["multi-field", "number", "boolean"],
  ),
  task(
    "h-event-slides",
    "/event.html",
    "Extract the link to the slides and the level of the session.",
    z.object({
      slides: z.string().nullable(),
      level: z.enum(["Beginner", "Intermediate", "Advanced"]),
    }),
    { slides: null, level: "Intermediate" },
    ["nullable", "enum", "partly-missing", "refusal"],
  ),
  task(
    "h-device-state",
    "/device.html",
    "Extract the device status, the battery reading and the uptime in days.",
    z.object({
      status: z.enum(["Online", "Offline", "Degraded"]),
      battery: z.string(),
      uptimeDays: z.number(),
    }),
    { status: "Online", battery: "N/A", uptimeDays: 41 },
    ["enum", "number", "literal-none"],
  ),
  task(
    "h-device-alerts",
    "/device.html",
    "Extract every alert with its title, severity and whether it was acknowledged.",
    z.object({
      alerts: z.array(
        z.object({
          title: z.string(),
          severity: z.enum(["warning", "critical"]),
          acknowledged: z.boolean(),
        }),
      ),
    }),
    { alerts: ALERTS },
    ["array-of-objects", "boolean", "enum"],
  ),
  task(
    "h-device-warranty",
    "/device.html",
    "Extract the warranty expiry date and the owner of the device.",
    z.object({ warrantyExpires: z.string().nullable(), owner: z.string().nullable() }),
    { warrantyExpires: null, owner: null },
    ["nullable", "missing", "refusal"],
  ),
];

// A second held-out set, written after the first one found table cells run
// together in the page text, and before anything ran on these.
const severity = z.enum(["minor", "major", "critical"]);
export const HELDOUT2_TASKS = [
  task(
    "h2-roster-all",
    "/roster.html",
    "Extract every person on the roster with their team and shift.",
    z.object({
      people: z.array(
        z.object({
          name: z.string(),
          team: z.string(),
          shift: z.enum(["Day shift", "Night shift"]),
        }),
      ),
    }),
    { people: ROSTER.map(({ name, team, shift }) => ({ name, team, shift })) },
    ["table", "array-of-objects", "enum"],
  ),
  task(
    "h2-roster-backup-jonas",
    "/roster.html",
    "Extract the backup for Jonas Berg.",
    z.object({ backup: z.string().nullable() }),
    { backup: null },
    ["table", "nullable", "refusal"],
  ),
  task(
    "h2-roster-team-mei",
    "/roster.html",
    "Extract the team and the backup of Mei Chen.",
    z.object({ team: z.string(), backup: z.string() }),
    { team: "Support", backup: "Ivo Petrov" },
    ["table", "multi-field"],
  ),
  task(
    "h2-incidents",
    "/roster.html",
    "Extract every open incident with its id, summary, severity and owner.",
    z.object({
      incidents: z.array(
        z.object({ id: z.string(), summary: z.string(), severity, owner: z.string() }),
      ),
    }),
    { incidents: INCIDENTS },
    ["table", "array-of-objects", "enum"],
  ),
  task(
    "h2-incident-309",
    "/roster.html",
    "Extract the summary and the owner of incident INC-309.",
    z.object({ summary: z.string(), owner: z.string() }),
    null,
    ["table", "missing", "refusal"],
  ),
  task(
    "h2-incident-305",
    "/roster.html",
    "Extract the severity and the owner of incident INC-305.",
    z.object({ severity, owner: z.string() }),
    { severity: "minor", owner: "Mei Chen" },
    ["table", "enum", "multi-field"],
  ),
];

// A third held-out set, written after a review showed the page text joined
// split text nodes with a space, dropped display: contents text and never read
// image labels. Written and frozen before anything ran on these pages.
export const HELDOUT3_TASKS = [
  task(
    "h3-receipt-total",
    "/receipt.html",
    "Extract the total of the receipt.",
    z.object({ total: z.string() }),
    { total: "$48.50" },
    ["split-text"],
  ),
  task(
    "h3-receipt-items",
    "/receipt.html",
    "Extract the number of items and the tax.",
    z.object({ items: z.number(), tax: z.string() }),
    { items: 1204, tax: "$3.88" },
    ["split-text", "number", "multi-field"],
  ),
  task(
    "h3-receipt-status",
    "/receipt.html",
    "Extract the order id and the order status.",
    z.object({ orderId: z.string(), status: z.string() }),
    { orderId: "A-7731", status: "Delivered" },
    ["split-text", "display-contents", "multi-field"],
  ),
  task(
    "h3-receipt-coupon",
    "/receipt.html",
    "Extract the coupon code used on this receipt.",
    z.object({ coupon: z.string().nullable() }),
    { coupon: null },
    ["nullable", "missing", "refusal"],
  ),
  task(
    "h3-ship-carrier",
    "/shipment.html",
    "Extract the carrier and the shipment status.",
    z.object({ carrier: z.string(), status: z.string() }),
    { carrier: "Northwind Express", status: "In transit" },
    ["labelled-image", "multi-field"],
  ),
  task(
    "h3-ship-tracking",
    "/shipment.html",
    "Extract the tracking number and the estimated delivery date.",
    z.object({ tracking: z.string(), eta: z.string() }),
    { tracking: "NW-558210", eta: "March 9" },
    ["labelled-image", "split-text", "multi-field"],
  ),
  task(
    "h3-pricing-team",
    "/pricing.html",
    "Extract the monthly price and the seat limit of the Team plan.",
    z.object({ price: z.string(), seats: z.string() }),
    { price: "$29.00", seats: "Up to 25" },
    ["display-contents", "split-text", "multi-field"],
  ),
  task(
    "h3-pricing-enterprise",
    "/pricing.html",
    "Extract the price of the Enterprise plan and the length of its free trial in days.",
    z.object({ price: z.string(), trialDays: z.number().nullable() }),
    { price: "Contact us", trialDays: null },
    ["display-contents", "nullable", "partly-missing", "refusal"],
  ),
];
