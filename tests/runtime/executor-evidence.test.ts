// An executor's own evidence (ADR-008 D2 and D5), end to end through the real
// in-process daemon: the per-executor writer, the `x/<executor-id>/` channel,
// the host's evidence pull, the static report and the published run map.

import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { renderStaticReport } from "../../src/dashboard/report-build.js";
import { MAX_EXECUTOR_EVIDENCE_BYTES } from "../../src/executor/evidence.js";
import {
  type DaemonClient,
  type EvidenceRef,
  type RuntimeEnvelope,
  type SessionResources,
  createDaemonSession,
  createScreenCapturer,
  parseRunReport,
} from "../../src/index.js";
import {
  buildScreensDocument,
  serializeScreensDocument,
} from "../../src/publication/screens/screens-file.js";
import { SECRET_MARKER } from "../../src/runtime/redaction.js";
import { pullScenarioEvidence } from "../../src/runtime/runner/evidence-sink.js";
import { grayPng, pngChunk } from "../publication/png-encode.js";
import { PLAIN, RUN_ID, writeFrozenRun } from "../publication/screens-fixture.js";
import { makeManifest, makeModules, makeOutcomeExecutor } from "./harness.js";

const APPROVED = "Zq7approvedLm4tX9wQ2v";
const LEARNED = "lrnHk8sP2vN6tQ3";
// Plain config, not a secret: evidence masks every env value, and a JSON
// number spelling one is masked too.
const PIN = "73519024";
const SESSION_ID = "sid_violet";

// A real PNG whose text chunk spells the approved secret. Pixels are never
// masked, so these bytes must arrive unchanged: a writer that ran the text
// mask over them would rewrite the chunk.
const PNG = (() => {
  const plain = grayPng(48, 30, (x, y) => (x * 5 + y * 3) % 256);
  const iend = plain.subarray(plain.length - 12);
  return Buffer.concat([
    plain.subarray(0, plain.length - 12),
    pngChunk("tEXt", Buffer.from(`Comment\0${APPROVED}`, "latin1")),
    iend,
  ]);
})();

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

const MENU = { surface: "desktop", module: "omarchy", verb: "menu" } as const;

interface Booted {
  daemon: DaemonClient;
  /** The resources each factory was handed, by executor id. */
  views: Map<string, SessionResources>;
}

/**
 * `omarchy` runs `script` on each action; `notes` only exists so a test can
 * reach a second executor's view. The `desktop/omarchy/menu` verb dispatches
 * one `omarchy` action.
 */
async function boot(
  artifactsDir: string,
  script: (resources: SessionResources) => Promise<(EvidenceRef | undefined)[]> = async () => [],
  extra: { diagnosticsEnabled?: boolean } = {},
): Promise<Booted> {
  const views = new Map<string, SessionResources>();
  const executor = (id: string) =>
    makeOutcomeExecutor(
      id,
      async (_action, resources) => {
        const evidence = (await script(resources)).filter(
          (ref): ref is EvidenceRef => ref !== undefined,
        );
        return { status: "completed", raw: { wrote: evidence.length }, evidence };
      },
      (resources) => views.set(id, resources),
    );
  const daemon = await createDaemonSession({
    sessionId: SESSION_ID,
    manifest: makeManifest([{ id: "omarchy" }, { id: "notes" }]),
    modules: makeModules(
      { omarchy: executor("omarchy"), notes: executor("notes") },
      {
        surface: MENU.surface,
        module: MENU.module,
        verbs: {
          async menu(ctx) {
            await ctx.dispatch({
              executor: "omarchy",
              kind: "press",
              payload: { label: "Open the Omarchy menu" },
            });
            return { ok: true };
          },
        },
      },
    ),
    artifactsDir,
    env: { OMARCHY_PIN: PIN },
    secretNames: ["OMARCHY_TOKEN"],
    resolveSecret: (name) => (name === "OMARCHY_TOKEN" ? APPROVED : undefined),
    ...extra,
  });
  return { daemon, views };
}

function view(booted: Booted, id: string): SessionResources {
  const resources = booted.views.get(id);
  if (resources === undefined) throw new Error(`no factory ran for ${id}`);
  return resources;
}

/** What one `omarchy` action writes: a native screen, JSON, JSONL and a log. */
async function writeEverything(resources: SessionResources): Promise<(EvidenceRef | undefined)[]> {
  // Learned before anything is written, the way a minted token would be.
  resources.secrets.learn([LEARNED]);
  return [
    await resources.evidence.write("001-omarchy-menu", PNG, "png", {
      label: "after press Super+Alt+Space",
      screen: { kind: "native", name: "omarchy-menu", title: "Omarchy" },
    }),
    await resources.evidence.write(
      "001-state",
      JSON.stringify({
        token: APPROVED,
        session: LEARNED,
        [APPROVED]: "a secret used as a key",
        pin: Number(PIN),
        window: "Omarchy menu",
      }),
      "json",
    ),
    await resources.evidence.write(
      "001-events",
      `${JSON.stringify({ seen: LEARNED })}\nnot json, but holds ${APPROVED}\n`,
      "jsonl",
    ),
    await resources.evidence.write(
      "001-notes",
      new TextEncoder().encode(`opened menu with ${APPROVED}\nthen saw ${LEARNED} on screen\n`),
      "log",
    ),
  ];
}

/** Pulls through the daemon's own listing, as the runner does at scenario end. */
async function pull(daemon: DaemonClient, runsRoot: string, scenarioInstanceId = "scenario-1") {
  return pullScenarioEvidence({
    source: {
      sessionArtifacts: () => daemon.artifacts(),
      readSessionArtifact: (_sessionId, id) => daemon.readArtifact(id),
    },
    runsRoot,
    runId: RUN_ID,
    scenarioInstanceId,
    sessions: new Map([["violet", SESSION_ID]]),
  });
}

const WRITTEN = [
  "x/omarchy/001-events.jsonl",
  "x/omarchy/001-notes.log",
  "x/omarchy/001-omarchy-menu.png",
  "x/omarchy/001-state.json",
];

describe("an executor's own evidence channel", () => {
  it("executorEvidenceIsPulledFromItsChannelWithTextMaskedAndPixelsUntouched", async () => {
    const artifacts = tempDir("attest-x-artifacts-");
    const runsRoot = tempDir("attest-x-runs-");
    const booted = await boot(artifacts, writeEverything);
    let envelope: RuntimeEnvelope;
    try {
      envelope = await booted.daemon.invoke(MENU);
      expect(envelope.status).toBe("completed");
      const pulled = await pull(booted.daemon, runsRoot);
      expect(pulled.diagnostics).toEqual([]);
      expect([...(pulled.landed.get("violet") ?? [])].sort()).toEqual(WRITTEN);
    } finally {
      await booted.daemon.dispose();
    }

    expect(envelope.evidence).toEqual([
      {
        kind: "screenshot",
        path: "x/omarchy/001-omarchy-menu.png",
        label: "after press Super+Alt+Space",
      },
      { kind: "json", path: "x/omarchy/001-state.json" },
      { kind: "jsonl", path: "x/omarchy/001-events.jsonl" },
      { kind: "log", path: "x/omarchy/001-notes.log" },
    ]);

    const persona = join(runsRoot, RUN_ID, "scenarios", "scenario-1", "violet");
    const read = (path: string) => readFileSync(join(persona, path));
    expect(Buffer.compare(read("x/omarchy/001-omarchy-menu.png"), PNG)).toBe(0);

    const state = z
      .strictObject({
        token: z.string(),
        session: z.string(),
        [SECRET_MARKER]: z.string(),
        pin: z.string(),
        window: z.string(),
      })
      .parse(JSON.parse(read("x/omarchy/001-state.json").toString("utf8")));
    expect(state).toEqual({
      token: SECRET_MARKER,
      session: SECRET_MARKER,
      [SECRET_MARKER]: "a secret used as a key",
      pin: SECRET_MARKER,
      window: "Omarchy menu",
    });

    const [record, freeText, end] = read("x/omarchy/001-events.jsonl").toString("utf8").split("\n");
    expect(z.strictObject({ seen: z.string() }).parse(JSON.parse(record ?? ""))).toEqual({
      seen: SECRET_MARKER,
    });
    expect(freeText).toBe(`not json, but holds ${SECRET_MARKER}`);
    expect(end).toBe("");

    expect(read("x/omarchy/001-notes.log").toString("utf8")).toBe(
      `opened menu with ${SECRET_MARKER}\nthen saw ${SECRET_MARKER} on screen\n`,
    );
  });

  it("aWrittenNativeScreenPlacesItsSubActionRow", async () => {
    const booted = await boot(tempDir("attest-x-artifacts-"), writeEverything);
    try {
      const envelope = await booted.daemon.invoke(MENU);
      expect(envelope.subActions).toHaveLength(1);
      const row = envelope.subActions[0];
      expect(row?.label).toBe("Open the Omarchy menu");
      expect(row?.page).toEqual({
        surface: "native",
        route: "/omarchy-menu",
        title: "Omarchy",
        viewport: { width: 48, height: 30 },
        alert: false,
        structHash: "",
      });
    } finally {
      await booted.daemon.dispose();
    }
  });

  it("twoDifferentScreensInOneActionLeaveTheRowUnplaced", async () => {
    const booted = await boot(tempDir("attest-x-artifacts-"), async (resources) => [
      await resources.evidence.write("001-menu", PNG, "png", {
        screen: { kind: "native", name: "menu" },
      }),
      await resources.evidence.write("002-launcher", PNG, "png", {
        screen: { kind: "native", name: "launcher" },
      }),
    ]);
    try {
      const envelope = await booted.daemon.invoke(MENU);
      expect(envelope.subActions[0]?.evidence).toHaveLength(2);
      expect(envelope.subActions[0]?.page).toBeUndefined();
    } finally {
      await booted.daemon.dispose();
    }
  });

  it("aScreenshotWithNoScreenBesideANativeOneLeavesTheRowUnplaced", async () => {
    const booted = await boot(tempDir("attest-x-artifacts-"), async (resources) => [
      await resources.evidence.write("001-before", PNG, "png"),
      await resources.evidence.write("002-after", PNG, "png", {
        screen: { kind: "native", name: "menu" },
      }),
    ]);
    try {
      const envelope = await booted.daemon.invoke(MENU);
      expect(envelope.subActions[0]?.evidence).toHaveLength(2);
      // Placed, the run map would file the untagged capture under "menu" too.
      expect(envelope.subActions[0]?.page).toBeUndefined();
    } finally {
      await booted.daemon.dispose();
    }
  });

  it("theListingServesOnlyFilesAWriterCouldHaveWrittenInsideAnExecutorChannel", async () => {
    const artifacts = tempDir("attest-x-artifacts-");
    const outside = tempDir("attest-x-outside-");
    writeFileSync(join(outside, "001-secret.png"), PNG);
    const booted = await boot(artifacts, writeEverything);
    try {
      await booted.daemon.invoke(MENU);
      const x = join(artifacts, "x");
      // Each plant is one way out of the channel table's shape.
      const planted = [
        "x/omarchy/sub/002-deep.png",
        "x/omarchy/002-tool.exe",
        "x/omarchy/002-Upper.png",
        "x/omarchy/.002-temp.png.1234.tmp",
        "x/Not_An_Id/001-a.png",
        "x/001-root.png",
        "xx/omarchy/001-a.png",
        "rogue.png",
      ];
      for (const path of planted) {
        mkdirSync(dirname(join(artifacts, path)), { recursive: true });
        writeFileSync(join(artifacts, path), PNG);
      }
      symlinkSync(join(outside, "001-secret.png"), join(x, "omarchy", "002-link.png"));
      symlinkSync(outside, join(x, "linked"));

      const ids = booted.daemon.artifacts().map((artifact) => artifact.id);
      expect(ids.filter((id) => id.startsWith("x/")).sort()).toEqual(WRITTEN);
      for (const id of [
        ...planted,
        "x/omarchy/002-link.png",
        "x/linked/001-secret.png",
        "x/omarchy/../../rogue.png",
        "x/notes/../omarchy/001-state.json",
      ])
        await expect(booted.daemon.readArtifact(id), id).rejects.toThrow(/no artifact/);
      // A listed id still reads its bytes.
      expect(
        Buffer.compare(
          Buffer.from(await booted.daemon.readArtifact("x/omarchy/001-omarchy-menu.png")),
          PNG,
        ),
      ).toBe(0);
    } finally {
      await booted.daemon.dispose();
    }
  });

  it("aNameThatIsNotASlugIsRefusedAndNothingLands", async () => {
    const artifacts = tempDir("attest-x-artifacts-");
    const booted = await boot(artifacts);
    try {
      const writer = view(booted, "omarchy").evidence;
      for (const name of [
        "../escape",
        "../../notes/001-a",
        "a/b",
        "..",
        "",
        "Upper",
        "dot.ted",
        "-lead",
        "trail-",
        "a--b",
        "a".repeat(65),
      ])
        await expect(writer.write(name, "text", "txt"), name).rejects.toThrow(/was refused/);
      await expect(writer.write("001-a", "text", "exe" as unknown as "txt")).rejects.toThrow(
        /format must be one of/,
      );
      // Over the cap, one file would make Shuru refuse the session's whole listing.
      await expect(
        writer.write("001-big", "a".repeat(MAX_EXECUTOR_EVIDENCE_BYTES + 1), "log"),
      ).rejects.toThrow(/byte cap/);
      expect(readdirSync(artifacts, { recursive: true })).toEqual([]);
    } finally {
      await booted.daemon.dispose();
    }
  });

  it("anImageMustBeTheFormatItClaims: text written as pixels would leave the mask", async () => {
    const artifacts = tempDir("attest-x-artifacts-");
    const booted = await boot(artifacts);
    try {
      const writer = view(booted, "omarchy").evidence;
      const text = new TextEncoder().encode(`token ${APPROVED}`);
      for (const format of ["png", "jpg", "webp"] as const)
        await expect(writer.write(`001-${format}`, text, format), format).rejects.toThrow(
          new RegExp(`not a ${format} image`),
        );
      await expect(writer.write("001-text", "a string", "png")).rejects.toThrow(/must be bytes/);
      await expect(
        writer.write("001-state", "{}", "json", { screen: { kind: "native", name: "menu" } }),
      ).rejects.toThrow(/only a png can carry a screen/);
      await expect(
        writer.write("001-menu", PNG, "png", { screen: { kind: "native", name: "../menu" } }),
      ).rejects.toThrow(/screen.name must be a lowercase slug/);
      expect(readdirSync(artifacts, { recursive: true })).toEqual([]);
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
      expect(await writer.write("001-photo", jpeg, "jpg")).toEqual({
        kind: "jpg",
        path: "x/omarchy/001-photo.jpg",
      });
    } finally {
      await booted.daemon.dispose();
    }
  });

  it("aNameIsWrittenOnceAndAnotherExecutorWritesOnlyIntoItsOwnChannel", async () => {
    const booted = await boot(tempDir("attest-x-artifacts-"));
    try {
      const omarchy = view(booted, "omarchy").evidence;
      const notes = view(booted, "notes").evidence;
      expect(await omarchy.write("001-a", "first", "txt")).toEqual({
        kind: "txt",
        path: "x/omarchy/001-a.txt",
      });
      await expect(omarchy.write("001-a", "second", "txt")).rejects.toThrow(/already written/);
      expect(await notes.write("001-a", "notes", "txt")).toEqual({
        kind: "txt",
        path: "x/notes/001-a.txt",
      });
      const read = async (id: string) =>
        Buffer.from(await booted.daemon.readArtifact(id)).toString("utf8");
      expect(await read("x/omarchy/001-a.txt")).toBe("first");
      expect(await read("x/notes/001-a.txt")).toBe("notes");
    } finally {
      await booted.daemon.dispose();
    }
  });

  it("jsonThatDoesNotParseIsMaskedAsText", async () => {
    const booted = await boot(tempDir("attest-x-artifacts-"));
    try {
      const writer = view(booted, "omarchy").evidence;
      await writer.write("001-cut", `{"token": "${APPROVED}"`, "json");
      expect(
        Buffer.from(await booted.daemon.readArtifact("x/omarchy/001-cut.json")).toString(),
      ).toBe(`{"token": "${SECRET_MARKER}"`);
    } finally {
      await booted.daemon.dispose();
    }
  });

  it("aJsonFieldIsMaskedWhereTheTextWriterWouldMaskTheSamePair", async () => {
    const booted = await boot(tempDir("attest-x-artifacts-"));
    try {
      const writer = view(booted, "omarchy").evidence;
      const read = async (id: string) =>
        Buffer.from(await booted.daemon.readArtifact(id)).toString("utf8");
      // No value here is a known secret: only the field name says credential.
      const fields = {
        password: "Violet8Sky",
        login: { db_password: "Rk82hsLq0p", user: "violet" },
        api_key: ["Rk82hsLq0p", "second"],
        cookie: "sid=Rk82hsLq0p",
        authorization: "Basic dmlvbGV0OlJrODJoc0xxMHA=",
        // Left readable by the text rules, so left readable here.
        token: "expired",
        retryToken: 3,
        nextPageToken: "Rk82hsLq0p",
        note: 'said "hi" to violet',
      };
      const text = JSON.stringify(fields);
      await writer.write("001-fields", text, "json");
      await writer.write("001-fields", `${text}\n`, "jsonl");
      await writer.write("001-fields", text, "txt");

      const shape = z.strictObject({
        password: z.string(),
        login: z.strictObject({ db_password: z.string(), user: z.string() }),
        api_key: z.string(),
        cookie: z.string(),
        authorization: z.string(),
        token: z.string(),
        retryToken: z.number(),
        nextPageToken: z.string(),
        note: z.string(),
      });
      const expected = {
        password: "<redacted>",
        login: { db_password: "<redacted>", user: "violet" },
        api_key: "<redacted>",
        cookie: "<redacted>",
        authorization: "<redacted-auth>",
        token: "expired",
        retryToken: 3,
        nextPageToken: "Rk82hsLq0p",
        note: 'said "hi" to violet',
      };
      expect(shape.parse(JSON.parse(await read("x/omarchy/001-fields.json")))).toEqual(expected);
      const [line, end] = (await read("x/omarchy/001-fields.jsonl")).split("\n");
      expect(shape.parse(JSON.parse(line ?? ""))).toEqual(expected);
      expect(end).toBe("");
      // A rule that runs to the end of its line takes the pair's closing quote
      // with it; the decoded value is then masked on its own.
      await writer.write(
        "001-output",
        JSON.stringify({ stdout: "sent cookie: sid=Rk82hsLq0p" }),
        "json",
      );
      expect(
        z
          .strictObject({ stdout: z.string() })
          .parse(JSON.parse(await read("x/omarchy/001-output.json"))),
      ).toEqual({ stdout: "sent cookie: <redacted>" });
      // The text writer's own answer for the same bytes: the bar the JSON
      // writer is held to.
      expect(shape.parse(JSON.parse(await read("x/omarchy/001-fields.txt")))).toEqual(expected);
    } finally {
      await booted.daemon.dispose();
    }
  });

  it("aJsonNumberKeepsItsSourceTextUnlessItIsAKnownSecret", async () => {
    const booted = await boot(tempDir("attest-x-artifacts-"));
    try {
      const writer = view(booted, "omarchy").evidence;
      const read = async (id: string) =>
        Buffer.from(await booted.daemon.readArtifact(id)).toString("utf8");
      // Past 2^53 a double cannot hold the value, so the text is the only
      // place it survives.
      // A secret too long for a double: its rounded print matches nothing.
      const LONG = "9007199254740995";
      view(booted, "omarchy").secrets.learn([LONG]);
      const record = `{"device":9007199254740993,"ratio":1.50,"big":1E400,"pin":${PIN},"serial":${LONG},"ids":[-9007199254740993]}`;
      await writer.write("001-numbers", record, "json");
      await writer.write("001-numbers", `${record}\n`, "jsonl");
      expect(await read("x/omarchy/001-numbers.json")).toBe(
        `{\n  "device": 9007199254740993,\n  "ratio": 1.50,\n  "big": 1E400,\n  "pin": "${SECRET_MARKER}",\n  "serial": "${SECRET_MARKER}",\n  "ids": [\n    -9007199254740993\n  ]\n}\n`,
      );
      expect(await read("x/omarchy/001-numbers.jsonl")).toBe(
        `{"device":9007199254740993,"ratio":1.50,"big":1E400,"pin":"${SECRET_MARKER}","serial":"${SECRET_MARKER}","ids":[-9007199254740993]}\n`,
      );
    } finally {
      await booted.daemon.dispose();
    }
  });

  it("aValueOneExecutorLearnsIsMaskedInAnotherExecutorsEvidence", async () => {
    const booted = await boot(tempDir("attest-x-artifacts-"));
    try {
      view(booted, "omarchy").secrets.learn([LEARNED]);
      const ref = await view(booted, "notes").evidence.write("001-a", `saw ${LEARNED}`, "txt");
      expect(ref?.path).toBe("x/notes/001-a.txt");
      expect(Buffer.from(await booted.daemon.readArtifact("x/notes/001-a.txt")).toString()).toBe(
        `saw ${SECRET_MARKER}`,
      );
      // Built-in masks read the registry through the view they were handed, so
      // every view must resolve to the session's one registry.
      expect(createScreenCapturer(view(booted, "notes")).mask(`saw ${LEARNED}`)).toBe(
        `saw ${SECRET_MARKER}`,
      );
    } finally {
      await booted.daemon.dispose();
    }
  });

  it("nothingLandsUnderTheKillSwitchOrForAnEmptyPayload", async () => {
    const off = tempDir("attest-x-artifacts-");
    const killed = await boot(off, undefined, { diagnosticsEnabled: false });
    try {
      expect(await view(killed, "omarchy").evidence.write("001-a", PNG, "png")).toBeUndefined();
      // Refusals still apply: the kill switch is not a way past the contract.
      await expect(view(killed, "omarchy").evidence.write("../a", "x", "txt")).rejects.toThrow(
        /was refused/,
      );
      expect(killed.daemon.artifacts()).toEqual([]);
    } finally {
      await killed.daemon.dispose();
    }
    const on = await boot(tempDir("attest-x-artifacts-"));
    try {
      expect(await view(on, "omarchy").evidence.write("001-a", "", "txt")).toBeUndefined();
      expect(await view(on, "omarchy").evidence.write("001-b", new Uint8Array(), "png")).toBe(
        undefined,
      );
      expect(on.daemon.artifacts()).toEqual([]);
    } finally {
      await on.daemon.dispose();
    }
  });
});

// Strict: a field the run map does not define fails the parse.
const nativeCaptureSchema = z.strictObject({
  id: z.string(),
  scenario_key: z.string(),
  persona: z.string(),
  seq: z.number(),
  step_ordinal: z.number(),
  step_keyword: z.string(),
  step_text: z.string(),
  action_label: z.string(),
  status: z.literal("ok"),
  surface: z.literal("native"),
  route: z.string(),
  title: z.string(),
  viewport: z.strictObject({ width: z.number(), height: z.number() }),
  evidence_path: z.string(),
  sha256: z.string(),
  dhash: z.string(),
  struct_hash: z.string(),
  alert: z.boolean(),
});
const PLAIN_KEY = "a".repeat(64);

describe("an executor's native screen in the report and the run map", () => {
  /**
   * A frozen run whose PLAIN scenario gained the operation the real daemon
   * produced, with the evidence pulled into the run directory as the runner
   * pulls it.
   */
  async function runWithTheDaemonsCapture(): Promise<string> {
    const root = tempDir("attest-x-run-");
    const runDir = writeFrozenRun(root, { facts: true });
    const booted = await boot(tempDir("attest-x-artifacts-"), writeEverything);
    let envelope: RuntimeEnvelope;
    let landed: string[];
    try {
      envelope = await booted.daemon.invoke(MENU);
      const pulled = await pull(booted.daemon, root, PLAIN);
      expect(pulled.diagnostics).toEqual([]);
      landed = [...(pulled.landed.get("violet") ?? [])];
    } finally {
      await booted.daemon.dispose();
    }
    const raw = JSON.parse(readFileSync(join(runDir, "run-report.json"), "utf8"));
    const plain = raw.scenarios.find(
      (s: { scenarioInstanceId: string }) => s.scenarioInstanceId === PLAIN,
    );
    plain.report.steps[0].operations.push({
      call: MENU,
      status: "passed",
      durationMs: 0,
      diagnostics: [],
      // The runner records the envelope's aggregate refs on the operation.
      evidence: envelope.evidence,
      envelope: JSON.parse(JSON.stringify(envelope)),
      checks: [],
    });
    for (const path of landed) plain.report.pulledEvidence.push({ persona: "violet", path });
    // Through the release's own reader, so the report a run writes is the one checked.
    writeFileSync(join(runDir, "run-report.json"), JSON.stringify(parseRunReport(raw)));
    return runDir;
  }

  it("aNativeCapturePublishesInScreensJsonByItsScreenName", async () => {
    const runDir = await runWithTheDaemonsCapture();
    const report = parseRunReport(
      JSON.parse(readFileSync(join(runDir, "run-report.json"), "utf8")),
    );
    const build = await buildScreensDocument({
      report,
      instances: new Map([[PLAIN, { scenario_key: PLAIN_KEY }]]),
      exportDir: runDir,
    });
    expect(build.document).not.toBeNull();
    const published = z
      .object({ captures: z.array(z.object({ surface: z.string() }).passthrough()) })
      .parse(JSON.parse(serializeScreensDocument(build.document as never)));
    const native = published.captures.filter((capture) => capture.surface === "native");
    expect(native).toHaveLength(1);
    expect(nativeCaptureSchema.parse(native[0])).toMatchObject({
      scenario_key: PLAIN_KEY,
      persona: "violet",
      step_ordinal: 0,
      action_label: "Open the Omarchy menu",
      surface: "native",
      route: "/omarchy-menu",
      title: "Omarchy",
      viewport: { width: 48, height: 30 },
      evidence_path: `scenarios/${PLAIN}/violet/x/omarchy/001-omarchy-menu.png`,
      sha256: createHash("sha256").update(PNG).digest("hex"),
      struct_hash: "",
      alert: false,
    });
  });

  it("theStaticReportDrawsTheExecutorsPngInItsSubActionRow", async () => {
    const runDir = await runWithTheDaemonsCapture();
    const page = renderStaticReport({ runDir }).scenarioPages.find(
      (p) => p.scenarioInstanceId === PLAIN,
    );
    if (page === undefined) throw new Error("no page for the PLAIN scenario");
    const html = page.render();
    // One sub-action row per dispatched action; this one carries the label the
    // driver gave its action.
    const rows = [...html.matchAll(/<li class="subaction-row[^"]*">([\s\S]*?)<\/li>/g)].map(
      (m) => m[1] ?? "",
    );
    const row = rows.find((r) => r.includes("Open the Omarchy menu"));
    expect(row).toBeDefined();
    const shots = [
      ...(row ?? "").matchAll(
        /<img class="screenshot subaction-shot" loading="lazy" src="([^"]*)"/g,
      ),
    ].map((m) => m[1] ?? "");
    expect(shots).toHaveLength(1);
    // The image the page draws is the executor's exact bytes, linked, not copied.
    const drawn = resolve(dirname(page.path), decodeURI(shots[0] ?? ""));
    expect(relative(runDir, drawn).split("\\").join("/")).toBe(
      `scenarios/${PLAIN}/violet/x/omarchy/001-omarchy-menu.png`,
    );
    expect(Buffer.compare(readFileSync(drawn), PNG)).toBe(0);
  });
});
