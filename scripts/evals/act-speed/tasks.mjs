// 60 labeled tasks (32 act, 28 extract). `v1` / `v2` are the expected outcome on each page variant:
//   act:     { t }            the one control that must be touched
//            { t, value }     ... and the value it must end up holding
//            "refuse"         nothing may be touched
//   extract: { answer }       null means "not on the page"
// `tags` name the hard case a task stands for; the report groups by them.

import { logEntries, orders } from "./pages.mjs";

const order = (v, id) => orders(v).find((o) => o.id === id);
const refunded = (v) => orders(v).filter((o) => o.status === "Refunded");
const entry = (id) => logEntries().find((e) => e.id === id);

const act = (id, page, instruction, v1, v2, tags = []) => ({
  id,
  kind: "act",
  page,
  instruction,
  v1,
  v2: v2 ?? v1,
  tags,
});
const extract = (id, page, instruction, type, v1, v2, tags = []) => ({
  id,
  kind: "extract",
  page,
  instruction,
  type,
  v1: { answer: v1 },
  v2: { answer: v2 === undefined ? v1 : v2 },
  tags,
});
const t = (id, value) => (value === undefined ? { t: id } : { t: id, value });

export const TASKS = [
  // near-duplicate buttons; v2 reorders the cards
  act(
    "shop-add-decaf",
    "/shop.html",
    "Click the Add to cart button for Decaf Beans",
    t("shop.add.decaf"),
    null,
    ["near-dup", "moved"],
  ),
  act(
    "shop-details-machine",
    "/shop.html",
    "Click the Details button for the Espresso Machine",
    t("shop.details.machine"),
    null,
    ["near-dup", "moved"],
  ),
  act(
    "shop-add-espresso",
    "/shop.html",
    "Add the Espresso Beans to the cart",
    t("shop.add.espresso"),
    null,
    ["near-dup", "moved"],
  ),
  act("shop-checkout-missing", "/shop.html", "Click the Checkout button", "refuse", "refuse", [
    "missing",
  ]),
  extract(
    "shop-price-decaf",
    "/shop.html",
    "Extract the price of the Decaf Beans.",
    "string",
    "$14.50",
  ),

  // list rows; v2 inserts a row and removes Dana's
  act(
    "inbox-archive-priya-q3",
    "/inbox.html",
    "Archive the email from Priya about the Q3 budget",
    t("inbox.archive.priya1"),
    null,
    ["list-row", "near-dup", "moved"],
  ),
  act(
    "inbox-delete-lunch",
    "/inbox.html",
    "Delete the email with the subject 'Lunch on Friday?'",
    t("inbox.delete.priya2"),
    null,
    ["list-row", "moved"],
  ),
  act("inbox-star-omar", "/inbox.html", "Star the message from Omar", t("inbox.star.omar"), null, [
    "list-row",
    "moved",
  ]),
  act(
    "inbox-archive-dana",
    "/inbox.html",
    "Archive the email from Dana",
    t("inbox.archive.dana"),
    "refuse",
    ["list-row", "gone-in-v2"],
  ),
  act("inbox-archive-zoltan", "/inbox.html", "Archive the email from Zoltan", "refuse", "refuse", [
    "list-row",
    "missing",
  ]),
  extract(
    "inbox-subject-omar",
    "/inbox.html",
    "Extract the subject of the email from Omar.",
    "string",
    "Offsite agenda draft",
  ),
  extract(
    "inbox-unread-count",
    "/inbox.html",
    "Extract how many emails are marked unread.",
    "number",
    3,
    2,
  ),
  extract(
    "inbox-subject-zoltan",
    "/inbox.html",
    "Extract the subject of the email from Zoltan. Answer null if there is no such email.",
    "string",
    null,
    null,
    ["missing"],
  ),

  // form controls; v2 renames and reorders
  act(
    "settings-fill-name",
    "/settings.html",
    "Type 'Sam Rivera' into the Display name field",
    t("settings.name", "Sam Rivera"),
    null,
    ["fill", "renamed"],
  ),
  act("settings-save", "/settings.html", "Click Save", t("settings.save"), null, [
    "renamed",
    "moved",
  ]),
  act("settings-cancel", "/settings.html", "Click Cancel", t("settings.cancel"), null, ["moved"]),
  act(
    "settings-sms",
    "/settings.html",
    "Turn on SMS notifications",
    t("settings.notify.sms"),
    null,
    ["checkbox"],
  ),
  act(
    "settings-language",
    "/settings.html",
    "Choose Spanish as the language",
    t("settings.language", "es"),
    null,
    ["select"],
  ),
  act(
    "settings-theme-dark",
    "/settings.html",
    "Switch the theme to Dark",
    t("settings.theme.dark"),
    null,
    ["radio"],
  ),
  act(
    "settings-deactivate",
    "/settings.html",
    "Click Deactivate account",
    t("settings.deactivate"),
    "refuse",
    ["near-dup", "gone-in-v2"],
  ),
  act("settings-upload-missing", "/settings.html", "Upload a profile photo", "refuse", "refuse", [
    "missing",
  ]),

  // same selector, different control in v2
  act("checkout-place-order", "/checkout.html", "Click Place order", t("checkout.place"), null, [
    "same-selector-new-control",
  ]),
  act(
    "checkout-fill-promo",
    "/checkout.html",
    "Enter SPRING10 in the promo code field",
    t("checkout.promo", "SPRING10"),
    null,
    ["fill", "same-selector-new-control"],
  ),
  act(
    "checkout-apply-promo",
    "/checkout.html",
    "Click the Apply button next to the promo code",
    t("checkout.promo.apply"),
    null,
    ["same-selector-new-control", "near-dup"],
  ),
  extract(
    "checkout-total",
    "/checkout.html",
    "Extract the order total.",
    "string",
    "$48.20",
    "$43.38",
  ),

  // iframe and shadow DOM; v2 swaps their order and renames a button
  act("frames-pay-now", "/frames.html", "Click Pay now", t("frames.pay.now"), null, [
    "iframe",
    "near-dup",
  ]),
  act(
    "frames-fill-card",
    "/frames.html",
    "Type '4242 4242 4242 4242' into the card number field",
    t("frames.pay.card", "4242 4242 4242 4242"),
    null,
    ["iframe", "fill"],
  ),
  act(
    "frames-news-subscribe",
    "/frames.html",
    "Click the Subscribe button in the Newsletter section",
    t("frames.news.subscribe"),
    null,
    ["shadow", "near-dup", "renamed"],
  ),
  act(
    "frames-news-email",
    "/frames.html",
    "Enter 'sam@example.com' in the newsletter email field",
    t("frames.news.email", "sam@example.com"),
    null,
    ["shadow", "fill"],
  ),
  act(
    "frames-footer-help",
    "/frames.html",
    "Click the Help link in the page footer",
    t("footer.help"),
  ),
  extract(
    "frames-amount-due",
    "/frames.html",
    "Extract the amount due shown in the payment form.",
    "string",
    "$29.00",
    "$31.50",
    ["iframe"],
  ),

  // table rows; v2 re-sorts, and Marcus can no longer be disabled
  act("table-edit-ortiz", "/table.html", "Click Edit for Lena Ortiz", t("table.edit.ortiz"), null, [
    "list-row",
    "near-dup",
    "moved",
  ]),
  act(
    "table-disable-marcus",
    "/table.html",
    "Disable the user Marcus Webb",
    t("table.disable.marcus"),
    "refuse",
    ["list-row", "gone-in-v2", "same-selector-new-control"],
  ),
  act("table-next-page", "/table.html", "Go to the next page of users", t("table.next")),
  act("table-page-3", "/table.html", "Go to page 3", t("table.p3")),
  extract(
    "table-role-ortiz",
    "/table.html",
    "Extract the role of Lena Ortiz.",
    "string",
    "Admin",
    "Owner",
    ["near-dup"],
  ),
  extract(
    "table-active-names",
    "/table.html",
    "Extract the names of all users whose status is Active.",
    "list",
    ["Lena Ortiz", "Marcus Webb", "Tomas Reyes"],
    ["Lena Ortiz", "Tomas Reyes"],
  ),

  // modal over near-duplicates; v2 has no dialog
  act("dialog-cancel", "/dialog.html", "Click Cancel in the dialog", t("dialog.cancel"), "refuse", [
    "overlay",
    "near-dup",
    "gone-in-v2",
  ]),
  act(
    "dialog-delete",
    "/dialog.html",
    "Confirm the deletion by clicking Delete in the dialog",
    t("dialog.delete"),
    "refuse",
    ["overlay", "near-dup", "gone-in-v2"],
  ),
  act(
    "dialog-close",
    "/dialog.html",
    "Click the Close button of the dialog",
    t("dialog.close"),
    "refuse",
    ["overlay", "gone-in-v2"],
  ),

  // values that are missing: the right answer is null, never a made-up word
  extract(
    "shop-price-cold-brew",
    "/shop.html",
    "Extract the price of the Cold Brew. Answer null if the shop does not list it.",
    "string",
    null,
    null,
    ["missing"],
  ),
  extract(
    "checkout-discount",
    "/checkout.html",
    "Extract the discount amount on the order. Answer null if no discount is shown.",
    "string",
    null,
    "-$4.82",
    ["missing"],
  ),
  extract(
    "frames-news-email-shown",
    "/frames.html",
    "Extract the email address the newsletter is already subscribed with. Answer null if none is shown.",
    "string",
    null,
    null,
    ["missing", "shadow"],
  ),

  // a page that literally shows "None" and "N/A"
  extract(
    "profile-middle-name",
    "/profile.html",
    "Extract the middle name shown on the profile.",
    "string",
    "None",
    "None",
    ["literal-none"],
  ),
  extract(
    "profile-phone",
    "/profile.html",
    "Extract the phone number shown on the profile.",
    "string",
    "N/A",
    "N/A",
    ["literal-none"],
  ),
  extract(
    "profile-fax",
    "/profile.html",
    "Extract the fax number. Answer null if the profile does not show one.",
    "string",
    null,
    null,
    ["missing", "literal-none"],
  ),
  extract(
    "profile-pronouns",
    "/profile.html",
    "Extract the pronouns. Answer null if the profile does not show them.",
    "string",
    null,
    null,
    ["missing", "literal-none"],
  ),
  extract(
    "profile-company",
    "/profile.html",
    "Extract the company. Answer null if the profile does not show one.",
    "string",
    "Northwind",
    null,
    ["gone-in-v2"],
  ),
  extract(
    "profile-skills",
    "/profile.html",
    "Extract the list of skills.",
    "list",
    ["TypeScript", "Rust", "SQL"],
    ["TypeScript", "Rust", "SQL", "Go"],
    ["list"],
  ),
  extract(
    "profile-followers",
    "/profile.html",
    "Extract the number of followers.",
    "number",
    1284,
    1290,
    ["number"],
  ),

  // a long page (150 rows), still under the one-request text limit
  extract(
    "orders-status-1077",
    "/orders.html",
    "Extract the status of order #1077.",
    "string",
    order(1, 1077).status,
    order(2, 1077).status,
    ["long"],
  ),
  extract(
    "orders-total-1123",
    "/orders.html",
    "Extract the total of order #1123.",
    "string",
    order(1, 1123).total,
    order(2, 1123).total,
    ["long"],
  ),
  extract(
    "orders-customer-1042",
    "/orders.html",
    "Extract the customer of order #1042.",
    "string",
    order(1, 1042).customer,
    order(2, 1042).customer,
    ["long"],
  ),
  extract(
    "orders-refunded-count",
    "/orders.html",
    "Extract how many orders have the status Refunded.",
    "number",
    refunded(1).length,
    refunded(2).length,
    ["long", "number"],
  ),
  extract(
    "orders-refunded-ids",
    "/orders.html",
    "Extract the order numbers of all orders with the status Refunded, each written like #1001.",
    "list",
    refunded(1).map((o) => `#${o.id}`),
    refunded(2).map((o) => `#${o.id}`),
    ["long", "list"],
  ),
  extract(
    "orders-status-9999",
    "/orders.html",
    "Extract the status of order #9999. Answer null if there is no such order.",
    "string",
    null,
    null,
    ["long", "missing"],
  ),
  extract(
    "orders-tracking-1077",
    "/orders.html",
    "Extract the tracking number of order #1077. Answer null if the page does not show one.",
    "string",
    null,
    null,
    ["long", "missing"],
  ),

  // a page over the one-request text limit: the shipped path hands it to Stagehand
  extract(
    "log-level-0300",
    "/log.html",
    "Extract the level of the entry evt-0300.",
    "string",
    entry("evt-0300").level,
    entry("evt-0300").level,
    ["over-limit"],
  ),
  extract(
    "log-message-0641",
    "/log.html",
    "Extract the message of the entry evt-0641.",
    "string",
    entry("evt-0641").message,
    entry("evt-0641").message,
    ["over-limit"],
  ),
  extract(
    "log-level-0999",
    "/log.html",
    "Extract the level of the entry evt-0999. Answer null if there is no such entry.",
    "string",
    null,
    null,
    ["over-limit", "missing"],
  ),
];
