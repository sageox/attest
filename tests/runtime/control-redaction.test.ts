// Control inventories (ADR-009 D5) through the real in-process daemon: the
// free-text leaves are masked on the way into the envelope.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ControlCapture } from "../../src/contracts/inventory.js";
import { createDaemonSession } from "../../src/index.js";
import { redactControls } from "../../src/runtime/daemon.js";
import { SECRET_MARKER } from "../../src/runtime/redaction.js";
import { makeManifest, makeModules, makeOutcomeExecutor } from "./harness.js";

const SECRET = "Zq7approvedLm4tX9wQ2v";

function capture(): ControlCapture {
  return {
    device: "phone",
    offered: [
      {
        page: `/join/${SECRET}`,
        container: `form /join/${SECRET}`,
        role: "textbox",
        name: `Code ${SECRET}`,
        field: { type: "text", required: true, key: `k_${SECRET}` },
      },
      { page: "*", container: "banner", role: "link", name: "Home" },
    ],
    used: [{ page: "/x", container: "", role: "button", name: SECRET, via: "click" }],
    sent: [
      {
        kind: "request",
        method: "POST",
        path: `/api/${SECRET}`,
        keys: ["b", `a_${SECRET}`, `a_${SECRET}`],
      },
    ],
  };
}

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("redactControls", () => {
  const redact = (s: string) => s.replaceAll(SECRET, SECRET_MARKER);

  it("dropsAKnownSecretFromEveryFreeTextLeaf", () => {
    const masked = redactControls(capture(), redact);
    expect(JSON.stringify(masked)).not.toContain(SECRET);
    expect(masked.offered?.[0]?.name).toBe(`Code ${SECRET_MARKER}`);
    expect(masked.offered?.[0]?.field?.key).toBe(`k_${SECRET_MARKER}`);
    expect(masked.used[0]?.name).toBe(SECRET_MARKER);
  });

  it("keepsTheChromeWildcardPageAndStructureUntouched", () => {
    const masked = redactControls(capture(), redact);
    expect(masked.offered?.[1]).toEqual(capture().offered?.[1]);
    expect(masked.device).toBe("phone");
  });

  it("resortsAndDedupesKeysThatMaskingMadeEqual", () => {
    const masked = redactControls(capture(), redact);
    const keys = masked.sent[0]?.keys ?? [];
    expect(keys).toEqual([...new Set(keys)].sort());
    expect(keys).toHaveLength(2);
  });
});

describe("a web action's controls through the daemon", () => {
  it("reachTheEnvelopeMaskedWhenTheSecretIsApproved", async () => {
    const root = mkdtempSync(join(tmpdir(), "attest-controls-"));
    roots.push(root);
    const daemon = await createDaemonSession({
      sessionId: "sid_controls",
      manifest: makeManifest([{ id: "web" }]),
      modules: makeModules(
        {
          web: makeOutcomeExecutor("web", async () => ({
            status: "completed",
            raw: {},
            subAction: { controls: capture() },
          })),
        },
        {
          surface: "web",
          module: "lists",
          verbs: {
            async open(ctx) {
              await ctx.dispatch({ executor: "web", kind: "act", payload: { label: "Open" } });
              return { ok: true };
            },
          },
        },
      ),
      artifactsDir: join(root, "artifacts"),
      secretNames: ["CODE"],
      resolveSecret: (name) => (name === "CODE" ? SECRET : undefined),
    });
    try {
      const envelope = await daemon.invoke({ surface: "web", module: "lists", verb: "open" });
      const controls = envelope.subActions[0]?.controls;
      expect(controls?.device).toBe("phone");
      expect(JSON.stringify(controls)).not.toContain(SECRET);
      expect(JSON.stringify(controls)).toContain(SECRET_MARKER);
    } finally {
      await daemon.dispose();
    }
  });
});
