import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { evidenceRefSchema } from "../../src/contracts/diagnostic.js";
import { subActionPageSchema } from "../../src/contracts/runtime-envelope.js";
import { createFixedSessionResources } from "../../src/executor/resources.js";
import type { ExecutorContext } from "../../src/executor/types.js";
import {
  EMAIL_COLLECT_EXPRESSION,
  EMAIL_MASK_MARKER,
  EMAIL_RENDER_WIDTH,
  SCREEN_INVALID_CAPTURE,
  SCREEN_RENDER_FAILED,
  type ScreenAction,
  createScreenExecutor,
  emailApplyExpression,
  emailSlug,
  maskDigitRuns,
  maskDrawnText,
  maskSeparatedText,
  maskWhitespaceSplitSecrets,
  neutralizeEmailHtml,
  screenExecutor,
  terminalLayoutHash,
  terminalText,
} from "../../src/executors/screen.js";
import { createBrowserResource } from "../../src/runtime/resources.js";
import { sessionSecrets } from "../../src/runtime/session-secrets.js";
import { grayPng } from "../publication/png-encode.js";

// Runs over a fake render seam; the real tab is exercised by the opt-in
// Chromium suite, tests/browser/screen-render.test.ts.

const PNG = grayPng(640, 900, (x) => x % 256);
const SECRET = "tok_live_9f8e7d6c5b4a";
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const dots = (count: number) => "•".repeat(count);
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function ctx(signal?: AbortSignal): ExecutorContext {
  return { signal: signal ?? new AbortController().signal };
}

type Prepare = (evaluate: (expression: string) => Promise<unknown>) => Promise<void>;

interface FakeTab {
  /** What the tab answers the collect step with; drawn text first, then attributes. */
  drawn?: string[];
  /** Offsets in the drawn text of the spaces put between containers. */
  separators?: number[];
  collectAnswer?: unknown;
  applyAnswer?: unknown;
  skipPrepare?: boolean;
  draw?: () => Promise<Uint8Array>;
}

// Runs the caller's prepare step against a scripted tab, the way the guest
// seam does. `null` builds a browser handle with no render seam.
async function screenSession(
  tab: FakeTab | null = {},
  opts: { diagnosticsEnabled?: boolean } = {},
) {
  const artifactsDir = mkdtempSync(join(tmpdir(), "attest-screen-"));
  directories.push(artifactsDir);
  const rendered: { html: string; width: number | undefined }[] = [];
  const applied: string[] = [];
  const page =
    tab === null
      ? {}
      : {
          renderHtml: async (html: string, width: number | undefined, prepare?: Prepare) => {
            rendered.push({ html, width });
            if (prepare !== undefined && tab.skipPrepare !== true)
              await prepare(async (expression) => {
                if (expression === EMAIL_COLLECT_EXPRESSION)
                  return (
                    tab.collectAnswer ??
                    JSON.stringify({
                      ok: true,
                      texts: tab.drawn ?? [""],
                      separators: tab.separators ?? [],
                    })
                  );
                expect(expression.startsWith(EMAIL_MASK_MARKER)).toBe(true);
                applied.push(expression);
                return tab.applyAnswer ?? "masked";
              });
            return tab.draw === undefined ? PNG : tab.draw();
          },
        };
  const { resource } = await createBrowserResource(
    async () => ({ page, close: async () => undefined }),
    {
      artifactsDir,
      ...(opts.diagnosticsEnabled === undefined
        ? {}
        : { diagnosticsEnabled: opts.diagnosticsEnabled }),
    },
  );
  const resources = createFixedSessionResources({ browser: resource }, { MAIL_API_TOKEN: SECRET });
  const exec = await createScreenExecutor({}, resources);
  return { exec, rendered, applied, artifactsDir, resources };
}

const SIGN_IN_HTML = `<!doctype html><html><head><title>Code 832491</title>
<meta http-equiv="refresh" content="0;url=https://app.example.test/away">
<style>.card{color:#111827;border:1px solid #e5e7eb}</style></head>
<body><table width="600"><tr><td class="card">
<p>Your sign-in code is <strong>832</strong>491.</p>
</td></tr></table></body></html>`;

describe("screen executor — email captures", () => {
  it("masksAnEmailWhereItIsDrawnAndPlacesItByItsTemplateKey", async () => {
    // What the tab reads off the drawn page: the code split across an inline
    // tag is one run, the boxed code is one digit per cell, then the attributes.
    const drawn = [
      `Your sign-in code is 832491. Boxed 8 3 2 4 9 1 for person.a@example.test, token ${SECRET}; expires in 10 minutes`,
      "Code 5550123",
      "7 7 7 7",
    ];
    const { exec, rendered, applied, artifactsDir } = await screenSession({ drawn });
    const outcome = await exec.execute(
      screenExecutor.actions.capture({
        surface: "email",
        key: "sign-in-code",
        subject: "Your Example App sign-in code: 832 491",
        html: SIGN_IN_HTML,
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.raw).toEqual({ captured: true });
    expect(subActionPageSchema.parse(outcome.subAction?.page)).toEqual({
      surface: "email",
      route: "/mail/sign-in-code",
      title: "Your Example App sign-in code: ••• •••",
      viewport: { width: 640, height: 900 },
      alert: false,
      structHash: "",
    });
    const [ref] = z.array(evidenceRefSchema).parse(outcome.evidence);
    expect(ref).toEqual({
      kind: "screenshot",
      path: "screen/001-email.png",
      label: "capture: Email: Your Example App sign-in code: ••• •••",
    });
    expect(readFileSync(join(artifactsDir, ref?.path ?? "missing")).equals(PNG)).toBe(true);

    // The tab is told to draw every code digit, the secret and the address as
    // bullets, each the same length, so every offset still lands on its node.
    expect(applied).toEqual([
      emailApplyExpression([
        `Your sign-in code is ••••••. Boxed • • • • • • for ${dots(21)}, token ${dots(21)}; expires in 10 minutes`,
        "Code •••••••",
        "• • • •",
      ]),
    ]);
    const html = rendered[0]?.html ?? "";
    expect(rendered[0]?.width).toBe(EMAIL_RENDER_WIDTH);
    expect(html).toContain('<meta id="attest-render" http-equiv="Content-Security-Policy"');
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).toContain("color:#111827");
  });

  it.each([
    { name: "an unreadable page", tab: { collectAnswer: JSON.stringify({ ok: false }) } },
    { name: "a malformed answer", tab: { collectAnswer: "<html>" } },
    { name: "a page that changed before the write", tab: { applyAnswer: "mismatch" } },
    { name: "incomplete text coverage", tab: { applyAnswer: "incomplete" } },
    { name: "a renderer that skipped the mask", tab: { skipPrepare: true } },
  ])("capturesNothingFrom $name", async ({ tab }) => {
    const { exec, artifactsDir } = await screenSession(tab);
    const outcome = await exec.execute(
      screenExecutor.actions.capture({
        surface: "email",
        subject: "Code 832491",
        html: "<p>x</p>",
      }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw).toEqual({ captured: false });
    expect(outcome.evidence).toBeUndefined();
    expect(outcome.subAction?.page).toBeUndefined();
    expect(() => readFileSync(join(artifactsDir, "screen/001-email.png"))).toThrow();
    expect(outcome.diagnostics?.map((d) => [d.severity, d.code])).toEqual([
      ["warning", SCREEN_RENDER_FAILED],
    ]);
  });

  it.each([
    '<div><template id=""shadowrootmode="closed"><p>832491</p></template></div>',
    '<div data-x=foo\'><template shadowrootmode="closed"><p>832491</p></template></div>',
    '<!-- --!><div><template shadowrootmode="closed"><p>832491</p></template></div>',
    '<!-- --!><div><template/SHADOWROOTMODE="open"><p>832491</p></template></div>',
    "<p>A literal shadowroot mention is conservatively refused too.</p>",
  ])("refusesResidualShadowRootNamesBeforeRendering: %s", async (html) => {
    const { exec, rendered, applied } = await screenSession();
    const outcome = await exec.execute(
      screenExecutor.actions.capture({ surface: "email", subject: "Code", html }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.raw).toEqual({ captured: false });
    expect(outcome.evidence).toBeUndefined();
    expect(outcome.diagnostics?.map((d) => d.code)).toEqual([SCREEN_RENDER_FAILED]);
    expect(rendered).toEqual([]);
    expect(applied).toEqual([]);
  });

  it("slugsTheSubjectWhenNoKeyIsGiven", async () => {
    const { exec } = await screenSession();
    const outcome = await exec.execute(
      screenExecutor.actions.capture({
        surface: "email",
        subject: "Order 42 is on its way — arrives by Nov 4, 2026",
        html: "<p>Join us</p>",
      }),
      ctx(),
    );
    expect(outcome.subAction?.page?.route).toBe("/mail/order-n-is-on-its-way-arrives-by-nov-n-n");
    expect(outcome.subAction?.page?.title).toBe("Order 42 is on its way — arrives by Nov 4, ••••");
  });

  it("masksASecretTheSessionLearnedBeforeTheCapture", async () => {
    const { exec, applied, resources } = await screenSession({
      drawn: ["Your invite: invite-abc-XYZ"],
    });
    sessionSecrets(resources).add(["invite-abc-XYZ"]);
    const outcome = await exec.execute(
      screenExecutor.actions.capture({
        surface: "email",
        subject: "Invite invite-abc-XYZ",
        html: "<p>Your invite: invite-abc-XYZ</p>",
      }),
      ctx(),
    );
    expect(outcome.subAction?.page?.title).toBe("Invite <redacted-secret>");
    expect(applied).toEqual([emailApplyExpression([`Your invite: ${dots(14)}`])]);
  });

  it("masksACustomLabelLikeTheSubjectAfterRedactingItsSecrets", async () => {
    const { exec, resources } = await screenSession();
    // A secret that holds digits: masking the digits first would cut it.
    sessionSecrets(resources).add(["rose/832491Quartz!x"]);
    const action = screenExecutor.actions.capture({
      surface: "email",
      subject: "Your code",
      html: "<p>x</p>",
      label: "Message for rose/832491Quartz!x, code 832491",
    });
    // The in-flight row shows a payload `label`; the custom one never rides there.
    expect("label" in action.payload).toBe(false);
    const outcome = await exec.execute(action, ctx());
    expect(outcome.subAction?.label).toBe("Message for <redacted-secret>, code ••••••");
    expect(outcome.evidence?.[0]?.label).toBe(
      "capture: Message for <redacted-secret>, code ••••••",
    );
  });

  it("refusesInputTheContractRejectsWhenTheActionIsBuilt", () => {
    for (const key of ["Sign-In", "sign_in", "", "x".repeat(65)])
      expect(() =>
        screenExecutor.actions.capture({ surface: "email", key, subject: "s", html: "" }),
      ).toThrow();
    // Blank as drawn: whitespace, a lone control, a complete escape. Each would
    // place the screen on an empty route, which the envelope refuses outright.
    for (const command of ["  ", BEL, `${ESC}[0m`, "\n"])
      expect(() =>
        screenExecutor.actions.capture({
          surface: "tui",
          command,
          text: "",
          columns: 80,
          rows: 24,
        }),
      ).toThrow();
  });

  it("normalizesEveryBoundedFieldBeforeRedactingIt", async () => {
    // A secret split by a control character is invisible to the redactor, and
    // bounding the field turns that character back into the space it hid.
    const { exec, resources } = await screenSession();
    sessionSecrets(resources).add(["copper violet"]);
    const email = await exec.execute(
      screenExecutor.actions.capture({
        surface: "email",
        subject: "Hi copper\tviolet",
        html: "<p>x</p>",
        label: "for copper\nviolet",
      }),
      ctx(),
    );
    expect(email.subAction?.page?.title).toBe("Hi <redacted-secret>");
    expect(email.subAction?.label).toBe("for <redacted-secret>");
    const terminal = await exec.execute(
      screenExecutor.actions.capture({
        surface: "tui",
        command: "acme login copper\tviolet",
        text: "user copper\tviolet\nok",
        columns: 80,
        rows: 4,
        label: "as copper\rviolet",
      }),
      ctx(),
    );
    // Split by whitespace in the text itself, the secret is bulleted before the
    // redactor runs, so the drawn body hides it too, not only the bounded fields.
    expect(terminal.subAction?.page?.route).toBe("acme login •••••• ••••••");
    expect(terminal.subAction?.page?.title).toBe("user •••••• ••••••");
    expect(terminal.subAction?.label).toBe("as <redacted-secret>");
  });
});

describe("screen executor — terminal captures", () => {
  it("placesATerminalByItsRedactedCommandAndFirstLine", async () => {
    const { exec, rendered } = await screenSession({
      draw: async () => grayPng(866, 564, () => 20),
    });
    const text = `${ESC}[1m${ESC}[32m✓ Signed in${ESC}[0m as person.a@example.test\r\n  team   Team 1234\r\n  token  ${SECRET}\n`;
    const outcome = await exec.execute(
      screenExecutor.actions.capture({
        surface: "tui",
        command: `acme login --token ${SECRET}`,
        text,
        columns: 100,
        rows: 30,
      }),
      ctx(),
    );
    expect(outcome.status).toBe("completed");
    const page = subActionPageSchema.parse(outcome.subAction?.page);
    expect(page).toEqual({
      surface: "tui",
      route: "acme login --token <redacted-secret>",
      // The title comes from the text redacted whole; with a session secret
      // in it, every credential shape (the address too) gets the same marker.
      title: "✓ Signed in as <redacted-secret>",
      // The tui contract sizes a terminal in cells, not in the image's pixels.
      viewport: { width: 100, height: 30 },
      alert: false,
      structHash: terminalLayoutHash([
        "✓ Signed in as <redacted-secret>",
        "  team   Team 1234",
        "  token  <redacted-secret>",
        "",
      ]),
    });
    expect(page.structHash).toMatch(/^[0-9a-f]{16}$/);
    expect(outcome.evidence?.[0]?.path).toBe("screen/001-tui.png");
    const html = rendered[0]?.html ?? "";
    expect(rendered[0]?.width).toBeUndefined();
    expect(html).not.toContain(SECRET);
    expect(html).not.toContain(ESC);
    expect(html).toContain("width:100ch");
    expect(html).toContain("height:540px");
    expect(html).toContain("✓ Signed in as &lt;redacted-secret&gt;");
  });

  it("redactsASecretAnEscapeSplitBecauseItNormalizesFirst", async () => {
    // Stripping the escapes rebuilds the secret; the redactor must see that text.
    const split = `tok_live_${ESC}[31m9f8e7d6c${ESC}[0m5b4a`;
    const { exec, rendered } = await screenSession();
    const outcome = await exec.execute(
      screenExecutor.actions.capture({
        surface: "tui",
        command: `acme login --token ${split}`,
        text: `token ${split}`,
        columns: 80,
        rows: 4,
      }),
      ctx(),
    );
    expect(rendered[0]?.html).not.toContain(SECRET);
    expect(rendered[0]?.html).toContain("<pre>token &lt;redacted-secret&gt;</pre>");
    expect(outcome.subAction?.page?.route).toBe("acme login --token <redacted-secret>");
  });

  it("masksASecretTheTerminalWrappedOrATabSplit", async () => {
    // A long token printed into a 16-column buffer arrives hard-wrapped; a tab
    // inside one survives normalization. Neither half matches the literal.
    const { exec, rendered } = await screenSession();
    const outcome = await exec.execute(
      screenExecutor.actions.capture({
        surface: "tui",
        command: "acme login --token tok_live_\t9f8e7d6c5b4a",
        text: "ok tok_live_9f8e\n7d6c5b4a\ndone",
        columns: 16,
        rows: 4,
      }),
      ctx(),
    );
    const html = rendered[0]?.html ?? "";
    for (const half of ["tok_live_", "9f8e", "7d6c5b4a"]) expect(html).not.toContain(half);
    expect(html).toContain(`<pre>ok ${"•".repeat(13)}\n${"•".repeat(8)}\ndone</pre>`);
    expect(outcome.subAction?.page?.route).toBe(
      `acme login --token ${"•".repeat(9)} ${"•".repeat(12)}`,
    );
  });

  it("leavesAWholeMatchToTheRedactorSoItsCredentialShapeStillMasks", async () => {
    // "copperviolet" is no split of the spaced secret; bulleting it first would
    // break the Bearer rule and publish the rest of the token.
    const { exec, rendered, resources } = await screenSession();
    sessionSecrets(resources).add(["copper violet"]);
    await exec.execute(
      screenExecutor.actions.capture({
        surface: "tui",
        command: "acme whoami",
        text: "Authorization: Bearer coppervioletSessionCredential",
        columns: 80,
        rows: 2,
      }),
      ctx(),
    );
    expect(rendered[0]?.html).not.toContain("SessionCredential");
  });

  it("titlesATerminalWithItsFirstVisibleLineRedactedAsAWhole", async () => {
    const { exec, resources } = await screenSession();
    // A secret that spans a line break is only found in the whole text.
    sessionSecrets(resources).add(["opaqueCredential\n"]);
    const spanning = await exec.execute(
      screenExecutor.actions.capture({
        surface: "tui",
        command: "acme status",
        text: "opaqueCredential\nnext line",
        columns: 80,
        rows: 4,
      }),
      ctx(),
    );
    expect(spanning.subAction?.page?.title).toBe("<redacted-secret>next line");
    const hidden = await exec.execute(
      screenExecutor.actions.capture({
        surface: "tui",
        command: "acme status",
        text: "\nPrivate message",
        columns: 80,
        rows: 1,
      }),
      ctx(),
    );
    expect(hidden.subAction?.page?.title).toBe("");
  });

  it("hashesOneLayoutForScreensThatDifferOnlyInNumbers", () => {
    expect(terminalLayoutHash(["Team 1234", "  12 members  "])).toBe(
      terminalLayoutHash(["Team 9876", "  40 members"]),
    );
    expect(terminalLayoutHash(["Team 1234"])).not.toBe(terminalLayoutHash(["Teams 1234"]));
    expect(terminalLayoutHash(["", "   "])).toBe("");
  });

  it("rendersOnlyTheRowsTheTerminalShows", async () => {
    const { exec, rendered } = await screenSession();
    await exec.execute(
      screenExecutor.actions.capture({
        surface: "tui",
        command: "acme status",
        text: "line one\nline two\nline three",
        columns: 40,
        rows: 2,
      }),
      ctx(),
    );
    expect(rendered[0]?.html).toContain("<pre>line one\nline two</pre>");
  });
});

describe("screen executor — a dispatched capture never throws", () => {
  const email = () =>
    screenExecutor.actions.capture({ surface: "email", subject: "Hi", html: "<p>Hi</p>" });

  it("recordsARenderFailureAsAFailedRowWithAWarning", async () => {
    const { exec } = await screenSession({
      draw: async () => {
        throw new Error("Target closed");
      },
    });
    const outcome = await exec.execute(email(), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.raw).toEqual({ captured: false });
    expect(outcome.evidence).toBeUndefined();
    expect(outcome.subAction?.page).toBeUndefined();
    expect(outcome.diagnostics?.map((d) => [d.severity, d.code])).toEqual([
      ["warning", SCREEN_RENDER_FAILED],
    ]);
  });

  it("keepsASecretInARenderErrorOutOfTheDiagnostic", async () => {
    const { exec } = await screenSession({
      draw: async () => {
        throw new Error(`renderer said ${SECRET}`);
      },
    });
    const outcome = await exec.execute(email(), ctx());
    const message = outcome.diagnostics?.[0]?.message ?? "";
    expect(message).toContain("renderer said <redacted-secret>");
    expect(message).not.toContain(SECRET);
  });

  it("refusesBytesThatAreNotAPng", async () => {
    const { exec } = await screenSession({ draw: async () => Buffer.from("not a png") });
    const outcome = await exec.execute(email(), ctx());
    expect(outcome.status).toBe("failed");
    expect(outcome.evidence).toBeUndefined();
  });

  it("abandonsARenderThatNeverSettlesAtItsDeadline", async () => {
    vi.useFakeTimers();
    try {
      const { exec } = await screenSession({
        draw: () => new Promise<Uint8Array>(() => undefined),
      });
      const pending = exec.execute(email(), ctx());
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const outcome = await pending;
      expect(outcome.status).toBe("failed");
      expect(outcome.diagnostics?.map((d) => d.code)).toEqual([SCREEN_RENDER_FAILED]);
      expect(outcome.diagnostics?.[0]?.message).toContain("timed out after 10000ms");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reportsATimeoutWithNoEvidenceWhenTheInvocationAbortsMidRender", async () => {
    const controller = new AbortController();
    const { exec, artifactsDir } = await screenSession({
      draw: async () => {
        controller.abort();
        return PNG;
      },
    });
    const outcome = await exec.execute(email(), ctx(controller.signal));
    expect(outcome.status).toBe("timeout");
    expect(outcome.raw).toEqual({ captured: false });
    expect(outcome.evidence).toBeUndefined();
    expect(() => readFileSync(join(artifactsDir, "screen/001-email.png"))).toThrow();
  });

  it("recordsNoCaptureWhenTheSessionWritesNoEvidence", async () => {
    const { exec, artifactsDir } = await screenSession({}, { diagnosticsEnabled: false });
    const outcome = await exec.execute(email(), ctx());
    expect(outcome).toMatchObject({ status: "completed", raw: { captured: false } });
    expect(outcome.evidence).toBeUndefined();
    expect(outcome.subAction?.page).toBeUndefined();
    expect(() => readFileSync(join(artifactsDir, "screen/001-email.png"))).toThrow();
  });

  it("refusesAnInvalidPayloadWithoutEchoingIt", async () => {
    const { exec, rendered } = await screenSession();
    const forged = {
      executor: "screen",
      kind: "capture",
      payload: { surface: "email", subject: `Code 832491 ${SECRET}`, html: 42 },
    } as unknown as ScreenAction;
    const outcome = await exec.execute(forged, ctx());
    expect(outcome.status).toBe("failed");
    expect(rendered).toEqual([]);
    const [diagnostic] = outcome.diagnostics ?? [];
    expect(diagnostic?.code).toBe(SCREEN_INVALID_CAPTURE);
    expect(diagnostic?.message).not.toMatch(/832491|tok_live/);
  });

  it("saysSoWhenTheBrowserHasNoRenderer", async () => {
    const { exec } = await screenSession(null);
    const outcome = await exec.execute(
      screenExecutor.actions.capture({
        surface: "tui",
        command: "acme status",
        text: "ok",
        columns: 80,
        rows: 24,
      }),
      ctx(),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.diagnostics?.[0]?.code).toBe(SCREEN_RENDER_FAILED);
  });

  it("capturesNothingUnderDryRun", async () => {
    const { resource } = await createBrowserResource();
    const exec = await createScreenExecutor({}, createFixedSessionResources({ browser: resource }));
    const outcome = await exec.execute(email(), ctx());
    expect(outcome).toMatchObject({ status: "completed", raw: { captured: false } });
    expect(outcome.evidence).toBeUndefined();
  });
});

describe("screen masking helpers", () => {
  it("masksASecretSplitAcrossTouchingContainers", () => {
    // "tok_live_" and the rest sit in two inline-blocks drawn edge to edge: the
    // collector's separator (offset 9) is a gap the reader never sees.
    const text = `tok_live_ ${SECRET.slice("tok_live_".length)} next`;
    expect(maskDrawnText(text, [SECRET])).toContain("9f8e7d6c5b4a");
    const masked = maskSeparatedText(text, [9, 22], [SECRET]);
    expect(masked).toBe(`${"•".repeat(9)} ${"•".repeat(12)} next`);
    expect(masked).toHaveLength(text.length);
  });

  it("masksASpacedSecretAcrossATouchingGapAndARealOne", () => {
    // "cop" and "per" touch; "violet" is its own block. Neither the separated
    // nor the joined text holds "copper violet".
    const secret = "copper violet";
    const masked = maskSeparatedText("cop per violet", [3, 7], [secret]);
    expect(masked).toBe("••• ••• ••••••");
  });

  it("masksASpacedSecretWhoseSpaceFallsElsewhere", () => {
    // "copper vi" is one box with a real space, "olet" touches it: the text has
    // a space where the secret has none and lacks the one it has.
    expect(maskSeparatedText("copper vi olet", [9], ["copper violet"])).toBe("•••••• •• ••••");
  });

  it("masksASecretSplitByFormattingWhitespaceInOneContainer", () => {
    // Whitespace a layout never draws (between flex items, a zero-size space)
    // sits in the text as a real character, with no separator to drop.
    expect(maskSeparatedText("tok_live_\n  9f8e7d6c5b4a", [], [SECRET])).toBe(
      `${"•".repeat(9)}\n  ${"•".repeat(12)}`,
    );
  });

  it("bulletsASpacedSecretTheTextHoldsWithoutItsSpace", () => {
    expect(maskWhitespaceSplitSecrets("id copperviolet ok", ["copper violet"])).toBe(
      "id •••••••••••• ok",
    );
  });

  it("bulletsTheWholeCredentialShapeAroundASplitSecret", () => {
    // Split by a newline, the secret is bulleted here, and the Bearer shape it
    // sits in goes with it; written whole, it is left to the redactor.
    const split = maskWhitespaceSplitSecrets(
      "Authorization: Bearer copper\nvioletSessionCredential",
      ["copper violet"],
    );
    // The Bearer shape ends at the newline, so the next line's text is not its.
    expect(split).toBe("Authorization: •••••• ••••••\n••••••SessionCredential");
  });

  it("leavesAWholeSpacedSecretInACredentialToTheRedactor", async () => {
    const { exec, rendered, resources } = await screenSession();
    sessionSecrets(resources).add(["Bearer copper"]);
    await exec.execute(
      screenExecutor.actions.capture({
        surface: "tui",
        command: "acme whoami",
        text: "Authorization: Bearer coppervioletSessionCredential",
        columns: 80,
        rows: 2,
      }),
      ctx(),
    );
    expect(rendered[0]?.html).not.toMatch(/copper|violet|SessionCredential/);
  });

  it("expandsEachCredentialShapeOnceHoweverManySplitMatchesItHolds", () => {
    // Every "cop per" is a split match inside one 64 KB Cookie shape; walking
    // the shape again for each match is half a billion steps.
    const text = `Cookie: ${"cop per;".repeat(8000)}`;
    const masked = maskWhitespaceSplitSecrets(text, ["copper"]);
    expect(masked).toBe(`Cookie: ${"••• ••••".repeat(8000)}`);
  }, 2_000);

  it("bulletsAnOverlappingEncodedSecretWithTheSplitOne", () => {
    expect(
      maskWhitespaceSplitSecrets("northstar%20quartz-sunset", ["north star", "star quartz-sunset"]),
    ).not.toMatch(/quartz|sunset/);
  });

  it("masksASplitSecretThatHoldsADigitRun", () => {
    // The digit mask runs first; the whitespace-free scan must still see "1234".
    expect(maskSeparatedText("cop per 1234 violet", [3, 12], ["copper 1234 violet"])).toBe(
      "••• ••• •••• ••••••",
    );
  });

  it("masksAWhitespaceSplitSecretInADrawnAttribute", async () => {
    // A text input's value drops the newline when drawn, joining the halves.
    const { exec, applied } = await screenSession({
      drawn: ["Code", "tok_live_\n9f8e7d6c5b4a"],
    });
    await exec.execute(
      screenExecutor.actions.capture({ surface: "email", subject: "Code", html: "<input>" }),
      ctx(),
    );
    // The apply step's argument: the masked body, then each attribute.
    const argument = /\}\)\((\[.*\])\)$/s.exec(applied[0] ?? "")?.[1] ?? "null";
    expect(z.tuple([z.string(), z.string()]).parse(JSON.parse(argument))).toEqual([
      "Code",
      `${"•".repeat(9)}\n${"•".repeat(12)}`,
    ]);
  });

  it("keepsSeparatedWordsApartWhenNoSecretSpansThem", () => {
    // Joined, "Team" + "42" is no credential shape; nothing new is masked.
    expect(maskSeparatedText("Team 42 Welcome", [4, 7], [SECRET])).toBe("Team 42 Welcome");
  });

  it.each(["script", "style", "template", "title"])(
    "hidesSkipped%sTextAndRefusesIncompleteCoverage",
    (tag) => {
      // Exercise the real expressions; CSS layout itself is covered by the
      // pixel comparisons in the opt-in Chromium suite.
      const style = {
        display: "block",
        setProperty: vi.fn((_name: string, value: string, _priority: string) => {
          style.display = value;
        }),
      };
      const skipped = { localName: tag, style };
      const paragraph = { localName: "p" };
      const nodes = [
        { parentElement: skipped, data: `832491 ${SECRET}` },
        { parentElement: paragraph, data: "Code 832491" },
      ];
      const document = {
        documentElement: {},
        getElementById: () => ({}),
        styleSheets: [],
        querySelectorAll: (selector: string) =>
          selector === "script, style, template, title" ? [skipped] : [],
        createTreeWalker: () => {
          const iterator = nodes.values();
          return { nextNode: () => iterator.next().value ?? null };
        },
      };
      const context = {
        document,
        window: {},
        NodeFilter: { SHOW_TEXT: 4 },
        getComputedStyle: (el: unknown) => ({ display: el === skipped ? style.display : "block" }),
      };
      const collected = z.union([
        z.strictObject({ ok: z.literal(false) }),
        z.strictObject({
          ok: z.literal(true),
          texts: z.array(z.string()),
          separators: z.array(z.number()),
        }),
      ]);
      const collect = () =>
        collected.parse(JSON.parse(runInNewContext(EMAIL_COLLECT_EXPRESSION, context)));
      const apply = () => runInNewContext(emailApplyExpression(["Code ••••••"]), context);

      expect(collect()).toEqual({ ok: true, texts: ["Code 832491"], separators: [] });
      expect(style.setProperty).toHaveBeenCalledWith("display", "none", "important");
      expect(apply()).toBe("masked");
      expect(nodes[1].data).toBe("Code ••••••");

      // A hiding rule that did not take effect must fail collection closed.
      style.setProperty.mockImplementation(() => {});
      style.display = "block";
      expect(collect()).toEqual({ ok: false });

      // Recheck omitted text after applying the mask, not only at collection.
      style.display = "none";
      expect(collect().ok).toBe(true);
      style.display = "contents";
      expect(apply()).toBe("incomplete");

      // Processing every planned node is not enough if an unplanned node appears.
      style.display = "none";
      expect(collect().ok).toBe(true);
      nodes.push({ parentElement: paragraph, data: "Unplanned 832491" });
      expect(apply()).toBe("incomplete");
    },
  );

  it("masksFourOrMoreDigitsEvenWhenGroupedButLeavesShortNumbers", () => {
    expect(maskDigitRuns("code 832 491, 832-491, 1234, 12 345, 10 minutes, 3 of 4")).toBe(
      "code ••• •••, •••-•••, ••••, •• •••, 10 minutes, 3 of 4",
    );
  });

  it("masksDrawnTextInPlaceKeepingEveryOffset", () => {
    // Digits one per cell arrive with a space, or indentation, between cells.
    expect(maskDrawnText("8 3 2 4 9 1 and 8\n      3 2 4", [])).toBe(
      "• • • • • • and •\n      • • •",
    );
    expect(maskDrawnText("token=abc12345 and Team 42", [])).toBe("token=•••••••• and Team 42");
    // A secret's every unit goes, whatever it holds; whitespace keeps the layout.
    const withEmoji = `pre ${SECRET} 😀 post`;
    const masked = maskDrawnText(withEmoji, [SECRET]);
    expect(masked).toBe(`pre ${dots(21)} 😀 post`);
    expect(masked).toHaveLength(withEmoji.length);
  });

  it("masksEverythingDrawnWhenTheSecretScanRunsOutOfBudget", () => {
    // Every position starts many overlapping literals: the redactor gives up
    // on spans and masks the whole text, and so does this.
    const literals = Array.from({ length: 64 }, (_, n) => "a".repeat(n + 1));
    const text = `${"a".repeat(16 * 1024)} b`;
    expect(maskDrawnText(text, literals)).toBe(`${dots(16 * 1024)} •`);
  });

  it("dropsOnlyWhatWouldEscapeTheMask", () => {
    expect(
      neutralizeEmailHtml(
        '<meta http-equiv="refresh" content="0;url=x"><meta http-equiv=refresh content=0><p alt="a&#34;b" value=1&#39;2>keep</p>',
      ),
    ).toBe('<p alt="a&#34;b" value=1&#39;2>keep</p>');
    // An empty comment ends where a browser ends it, so the refresh after it is seen.
    for (const empty of ["<!-->", "<!--->"])
      expect(neutralizeEmailHtml(`${empty}<meta http-equiv="refresh" content="0"> x -->`)).toBe(
        `${empty} x -->`,
      );
    expect(neutralizeEmailHtml('<template shadowrootmode="closed"><p>832491</p></template>')).toBe(
      "<template><p>832491</p></template>",
    );
    // A script's text is not markup: a tag in a string stays as written.
    expect(neutralizeEmailHtml('<script>"<meta http-equiv=refresh content=0>"</script>')).toBe(
      '<script>"<meta http-equiv=refresh content=0>"</script>',
    );
  });

  it.each([
    '/shadowrootmode="closed"',
    '/SHADOWROOTMODE="open"',
    "/shadowrootmode='closed'",
    "/shadowrootmode=closed",
    "/shadowroot=closed",
    '/shadowrootmode="closed"/shadowrootmode="open"',
  ])("neutralizesSlashDelimitedShadowRootAttributes: %s", (attributes) => {
    expect(neutralizeEmailHtml(`<div><template${attributes}><p>832491</p></template></div>`)).toBe(
      "<div><template><p>832491</p></template></div>",
    );
  });

  it("slugsLikeTheContractSays", () => {
    expect(emailSlug("  Your code: 832491!!  ")).toBe("your-code-n");
    expect(emailSlug("✉️")).toBe("message");
    expect(emailSlug("a".repeat(70))).toHaveLength(64);
  });

  it("readsTerminalTextWithoutEscapesOrStrayControls", () => {
    expect(
      terminalText(`${ESC}[1;32m✓ ok${ESC}[0m\r\nnext${BEL}\tcol${ESC}]0;window title${BEL} end`),
    ).toBe("✓ ok\nnext\tcol end");
  });
});
