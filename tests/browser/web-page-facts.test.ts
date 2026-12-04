import { type Browser, type Page, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { SubActionPage } from "../../src/contracts/runtime-envelope.js";
import { PAGE_FACTS_EXPRESSION, pageFactsFrom } from "../../src/executors/web-page-facts.js";

const enabled = process.env.ATTEST_TEST_CHROMIUM === "1";

function screen(opts: {
  name: string;
  email: string;
  projects: number;
  alert?: string;
  extra?: string;
  wrapperClass?: string;
}): string {
  const items = Array.from(
    { length: opts.projects },
    (_, index) => `<li class="row-${index}"><a href="/p/${index}">Project ${index}</a></li>`,
  ).join("");
  return `<!doctype html><html><head><title>Hello ${opts.name}</title></head><body>
    <header class="${opts.wrapperClass ?? "top"}"><nav><a href="/">Home</a><a href="/me">${opts.name}</a></nav></header>
    <main data-user="${opts.email}">
      <h1>Welcome, ${opts.name}</h1>
      <div aria-live="assertive">${opts.alert ?? ""}</div>
      <form><input type="email" value="${opts.email}"><button>Continue</button></form>
      <ul>${items}</ul>
      ${opts.extra ?? ""}
    </main></body></html>`;
}

describe.skipIf(!enabled)("page facts outline — real Chromium", () => {
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1024, height: 700 } });
    await page.route("http://sut.example/**", (route) => route.fulfill({ body: "<html></html>" }));
    await page.goto("http://sut.example/projects");
  });
  afterAll(async () => {
    await browser?.close();
  });

  async function facts(html: string): Promise<SubActionPage> {
    await page.setContent(html);
    const answer: unknown = await page.evaluate(PAGE_FACTS_EXPRESSION);
    const result = pageFactsFrom(answer);
    if (result === undefined) throw new Error("no page facts");
    return result;
  }

  const alice = () => screen({ name: "Alice", email: "alice@test.example", projects: 3 });

  it("reads the current route after client-side navigation in the same snapshot", async () => {
    await page.evaluate('history.pushState({}, "", "/teams/42?private=secret")');
    const result = await facts(alice());
    expect(result.route).toBe("/teams/:id");
    await page.evaluate('history.replaceState({}, "", "/projects")');
  });

  it("marks a populated assertive region independently of its explicit role", async () => {
    const empty = await facts('<main><div role="region" aria-live="assertive"></div></main>');
    const error = await facts(
      '<main><div role="region" aria-live="assertive">Wrong code</div></main>',
    );
    expect(empty.alert).toBe(false);
    expect(error.alert).toBe(true);
    expect(error.structHash).not.toBe(empty.structHash);
  });

  it("defers visible embedded documents to pixels even with an outer navigation", async () => {
    const embedded = await facts(
      '<nav><a href="/">Home</a></nav><iframe srcdoc="<button>Pay</button>"></iframe>',
    );
    expect(embedded.structHash).toBe("");
    const hidden = await facts('<nav><a href="/">Home</a></nav><iframe hidden></iframe>');
    expect(hidden.structHash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("hashes one screen equally across personas' names, emails, classes and list lengths", async () => {
    const a = await facts(alice());
    const b = await facts(
      screen({
        name: "Bob",
        email: "bob@test.example",
        projects: 5,
        wrapperClass: "masthead dark",
      }),
    );
    expect(a.structHash).toMatch(/^[0-9a-f]{16}$/);
    expect(b.structHash).toBe(a.structHash);
    expect(a.alert).toBe(false);
    expect(a.title).toBe("Hello Alice");
    expect(a.viewport).toEqual({ width: 1024, height: 700 });
  });

  it("splits a screen whose alert region now says something, and flags the alert", async () => {
    const entry = await facts(alice());
    const wrong = await facts(
      screen({
        name: "Alice",
        email: "alice@test.example",
        projects: 3,
        alert: "That code is wrong",
      }),
    );
    expect(wrong.alert).toBe(true);
    expect(wrong.structHash).not.toBe(entry.structHash);
  });

  it("ignores hidden, aria-hidden, display:none and visibility:hidden controls", async () => {
    const base = await facts(alice());
    const hidden = await facts(
      screen({
        name: "Alice",
        email: "alice@test.example",
        projects: 3,
        extra:
          '<div hidden><button>a</button></div><button style="display:none">b</button>' +
          '<button aria-hidden="true">c</button><nav style="visibility:hidden"><a href="/x">d</a></nav>' +
          '<input type="hidden" value="csrf">',
      }),
    );
    expect(hidden.structHash).toBe(base.structHash);
  });

  it("splits a screen with an open dialog from the same screen without it", async () => {
    const base = await facts(alice());
    const dialog = await facts(
      screen({
        name: "Alice",
        email: "alice@test.example",
        projects: 3,
        extra: '<div role="dialog"><h2>Delete project?</h2><button>Delete</button></div>',
      }),
    );
    expect(dialog.structHash).not.toBe(base.structHash);
    expect(dialog.alert).toBe(false);
  });
});
