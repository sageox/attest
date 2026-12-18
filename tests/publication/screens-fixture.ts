import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ZERO_LLM_ROLLUP } from "../../src/contracts/index.js";
import { RUN_REPORT_VERSION, SCENARIO_REPORT_VERSION, parseRunReport } from "../../src/index.js";
import { grayPng } from "./png-encode.js";

export const RUN_ID = "run_screens_export";
const CORPUS_HASH = `sha256:${"c".repeat(64)}`;
const STARTED_AT = "2026-10-20T00:00:00.000Z";
export const PLAIN = "features-onboarding-i0";
export const ROW0 = "features-onboarding-o1-r0";
export const ROW1 = "features-onboarding-o1-r1";
export const S1 = "1111111111111111";
export const S2 = "2222222222222222";

// dHashes ffff…, aaaa… and 0000… are 32+ bits apart from one another, so
// only an equal outline can put two of these images in one group.
export const BRIGHT = grayPng(90, 80, (x) => x * 2);
export const STRIPES = grayPng(18, 16, (x) => ((x >> 1) % 2 === 0 ? 10 : 200));
export const DARK = grayPng(90, 80, (x) => 250 - x * 2);
export const FLAT = grayPng(90, 80, () => 128);

interface Shot {
  path: string;
  bytes?: Buffer;
  landed?: boolean;
}

interface SubActionSpec {
  label: string;
  status?: "completed" | "failed" | "timeout";
  page?: {
    route: string;
    title: string;
    structHash: string;
    alert?: boolean;
    host?: string;
    scheme?: "file";
  };
  shot: Shot;
}

interface StepSpec {
  text: string;
  phase: "given" | "when" | "then";
  persona: string;
  subActions: SubActionSpec[];
  kind?: "action" | "verification";
  status?: "passed" | "failed" | "skipped";
  /** Surfaces of operations beyond the web one that carries the sub-actions. */
  surfaces?: string[];
}

function subActionRecord(spec: SubActionSpec, seq: number) {
  return {
    seq,
    executor: "web",
    kind: "act",
    label: spec.label,
    status: spec.status ?? "completed",
    durationMs: 0,
    failureMessage: spec.status === "failed" ? "could not find the field" : null,
    cacheStatus: "miss",
    llm: null,
    evidence: [{ kind: "screenshot", path: spec.shot.path, label: `after: ${spec.label}` }],
    ...(spec.page === undefined
      ? {}
      : {
          page: {
            route: spec.page.route,
            title: spec.page.title,
            viewport: { width: 1280, height: 800 },
            alert: spec.page.alert ?? false,
            structHash: spec.page.structHash,
            ...(spec.page.host === undefined ? {} : { host: spec.page.host }),
            ...(spec.page.scheme === undefined ? {} : { scheme: spec.page.scheme }),
          },
        }),
  };
}

function scenarioResult(instanceId: string, name: string, steps: StepSpec[]) {
  return {
    scenarioInstanceId: instanceId,
    feature: "features/onboarding.feature",
    report: {
      version: SCENARIO_REPORT_VERSION,
      scenario: name,
      rule: null,
      outcome: "passed",
      sessionStatus: "completed",
      startedAt: STARTED_AT,
      durationMs: 0,
      sessions: [...new Set(steps.map((step) => step.persona))].map((persona) => ({
        persona,
        sessionId: `sid_${persona}`,
        baseRelease: null,
      })),
      steps: steps.map((step) => ({
        stepText: step.text,
        phase: step.phase,
        persona: step.persona,
        source: { l2File: "business-actions/onboarding.md", kind: step.kind ?? "action" },
        status: step.status ?? "passed",
        startedAt: STARTED_AT,
        durationMs: 0,
        operations: [
          ...(step.surfaces ?? []).map((surface) => ({
            call: { surface, module: "onboarding", verb: "check" },
            status: "passed",
            durationMs: 0,
            diagnostics: [],
            evidence: [],
            checks: [],
          })),
          ...(step.subActions.length === 0
            ? []
            : [
                {
                  call: { surface: "web", module: "onboarding", verb: "act" },
                  status: "passed",
                  durationMs: 0,
                  diagnostics: [],
                  evidence: [],
                  envelope: {
                    version: 1,
                    status: "completed",
                    data: null,
                    diagnostics: [],
                    evidence: [],
                    llm: [],
                    subActions: step.subActions.map((spec, index) =>
                      subActionRecord(spec, index + 1),
                    ),
                    timing: { startedAt: STARTED_AT, durationMs: 0 },
                  },
                  checks: [],
                },
              ]),
        ],
      })),
      pulledEvidence: steps.flatMap((step) =>
        step.subActions
          .filter((spec) => spec.shot.landed !== false)
          .map((spec) => ({ persona: step.persona, path: spec.shot.path })),
      ),
      diagnostics: [],
      llm: ZERO_LLM_ROLLUP,
    },
  };
}

export interface FixtureOptions {
  facts: boolean;
  /**
   * `true` puts Tina's banner on a third party's host with the same outline and
   * pixels as Violet's app page, so only the site keeps them apart.
   */
  hosts?: boolean | "app-only";
  /** With `hosts: true`, also move the outline's first row to a second third party, with the banner's pixels. */
  secondThirdParty?: boolean;
  /**
   * `true` opens every page from a staged `file://` fixture (FILE_FIXTURES),
   * except ROW0's, which opens UNSTAGED_FILE_ROUTE: a path no fixture declares.
   * `"mixed"` instead puts ROW0 on APP_HOST over http, at the `/signup`
   * fixture's path with its outline and pixels, so only the scheme tells
   * the two apart.
   */
  files?: boolean | "mixed";
}

/** Staged fixture locations, by the http route they stand in for. */
export const FILE_FIXTURES: Record<string, string> = {
  "/signup": "/fixtures/signup app/index.html",
  "/signup/verify": "/fixtures/signup app/verify.html",
};
/** A file page outside every fixture, as a host's private path would be. */
export const UNSTAGED_FILE_ROUTE = "/Users/someone/private-repo/app/index.html";

export const APP_HOST = "app.example:3000";
export const THIRD_PARTY_HOST = "slack.example";
export const SECOND_THIRD_PARTY_HOST = "mail.example";

function scenarios(opts: FixtureOptions): Array<[string, string, StepSpec[]]> {
  const thirdParty = opts.hosts === true;
  const secondThirdParty = thirdParty && opts.secondThirdParty === true;
  const page = (route: string, title: string, structHash: string, alert = false, host?: string) =>
    opts.facts && opts.files === "mixed" && host === "unstaged"
      ? {
          page: {
            route: encodeURI(FILE_FIXTURES["/signup"]),
            title,
            structHash,
            alert,
            host: APP_HOST,
          },
        }
      : opts.facts && opts.files
        ? {
            page: {
              // The recorder keeps a file page's URL path, percent-encoded.
              route: encodeURI(host === "unstaged" ? UNSTAGED_FILE_ROUTE : FILE_FIXTURES[route]),
              title,
              structHash,
              alert,
              scheme: "file" as const,
            },
          }
        : opts.facts
          ? {
              page: {
                route,
                title,
                structHash,
                alert,
                ...(opts.hosts
                  ? { host: host ?? (alert && thirdParty ? THIRD_PARTY_HOST : APP_HOST) }
                  : {}),
              },
            }
          : {};
  return [
    [
      PLAIN,
      "Violet signs up",
      [
        {
          text: "Violet opens the signup page",
          phase: "given",
          persona: "violet",
          subActions: [
            {
              label: "Open signup",
              ...page("/signup", "Sign up", S1),
              shot: { path: "web/001-goto.png", bytes: FLAT },
            },
          ],
        },
        {
          text: "Violet enters the code\nfrom the email",
          phase: "when",
          persona: "violet",
          subActions: [
            {
              label: "Type the code",
              ...page("/signup/verify", "Verify email", S1),
              shot: { path: "web/002-act.png", bytes: BRIGHT },
            },
            // Recorded on the sub-action but never pulled: no bytes to publish.
            {
              label: "Submit",
              ...page("/signup/verify", "Verify email", S1),
              shot: { path: "web/003-act.png", landed: false },
            },
          ],
        },
        {
          text: "Tina sees the wrong-code banner",
          phase: "then",
          persona: "Tina",
          subActions: [
            {
              label: "Read the banner",
              status: "failed",
              ...page("/signup/verify", "Verify email", thirdParty ? S1 : S2, true),
              shot: { path: "web/001-act.png", bytes: thirdParty ? BRIGHT : DARK },
            },
          ],
        },
        // Runs through the API only: a step no screenshot shows.
        {
          text: "the code is accepted by the API",
          phase: "then",
          persona: "violet",
          subActions: [],
          kind: "verification",
          status: "failed",
          surfaces: ["api"],
        },
      ],
    ],
    [
      ROW0,
      "Codes are checked",
      [
        {
          text: "Violet enters 123456",
          phase: "when",
          persona: "violet",
          subActions: [
            {
              label: "Type the code",
              ...page(
                "/signup/verify",
                "Verify email",
                S1,
                false,
                opts.files ? "unstaged" : secondThirdParty ? SECOND_THIRD_PARTY_HOST : undefined,
              ),
              shot: {
                path: "web/001-act.png",
                bytes: opts.files === "mixed" ? FLAT : secondThirdParty ? BRIGHT : STRIPES,
              },
            },
          ],
        },
      ],
    ],
    [
      ROW1,
      "Codes are checked",
      [
        {
          text: "Violet enters 654321",
          phase: "when",
          persona: "violet",
          subActions: [
            {
              label: "Type the code",
              ...page("/signup/verify", "Verify email", S1),
              shot: { path: "web/001-act.png", bytes: Buffer.from("not a png at all") },
            },
          ],
        },
      ],
    ],
  ];
}

export function writeFrozenRun(root: string, opts: FixtureOptions): string {
  const runDir = join(root, RUN_ID);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "corpus-snapshot.json"),
    JSON.stringify({
      version: 1,
      runId: RUN_ID,
      corpusHash: CORPUS_HASH,
      compiler: {
        compilerVersion: "1",
        artifactSchemaVersion: 1,
        excludedTags: [],
        featuresDir: "features",
        compiledRoot: "compiled",
      },
      selection: { features: [], tags: [], scenarios: [] },
      features: [
        {
          path: "features/onboarding.feature",
          capability: "onboarding",
          title: "Onboarding",
          titleSource: "authored",
          tags: [],
          rules: [],
          plan: { status: "missing", path: "compiled/onboarding.plan.json" },
          scenarios: [
            {
              index: 0,
              name: "Violet signs up",
              kind: "scenario",
              rule: null,
              ruleIndex: null,
              tags: { own: [], merged: [] },
              stepCount: 3,
              status: { kind: "compiled" },
              scenarioInstanceId: PLAIN,
              examples: [],
              rows: [],
            },
            {
              index: 1,
              name: "Codes are checked",
              kind: "outline",
              rule: null,
              ruleIndex: null,
              tags: { own: [], merged: [] },
              stepCount: 1,
              status: { kind: "compiled" },
              scenarioInstanceId: null,
              examples: [{ index: 0, name: "", tags: [], header: ["code"], rowCount: 2 }],
              rows: [
                {
                  rowIndex: 0,
                  examplesIndex: 0,
                  scenarioInstanceId: ROW0,
                  name: "Codes are checked",
                  values: { code: "123456" },
                },
                {
                  rowIndex: 1,
                  examplesIndex: 0,
                  scenarioInstanceId: ROW1,
                  name: "Codes are checked",
                  values: { code: "654321" },
                },
              ],
            },
          ],
        },
      ],
      diagnostics: [],
    }),
  );
  const specs = scenarios(opts);
  // Parsed through the real trust boundary so the fixture cannot drift from
  // the report contract the runner writes.
  const report = parseRunReport({
    version: RUN_REPORT_VERSION,
    runId: RUN_ID,
    engine: {
      name: "@sageox/attest",
      version: "1.0.0",
      corpusHash: CORPUS_HASH,
      corpusRoot: "acceptance",
      ...(opts.files
        ? {
            fixtures: Object.values(FILE_FIXTURES).map((location) => ({
              location,
              size: 0,
              sha256: "0".repeat(64),
            })),
          }
        : {}),
    },
    createdAt: STARTED_AT,
    durationMs: 0,
    finalizeStatus: "passed",
    scenarios: specs.map(([id, name, steps]) => scenarioResult(id, name, steps)),
    network: { allowHosts: [], enforced: false, unrestricted: false },
    diagnostics: [],
    llmTotals: ZERO_LLM_ROLLUP,
  });
  writeFileSync(join(runDir, "run-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  for (const [id, , steps] of specs)
    for (const step of steps)
      for (const spec of step.subActions) {
        if (spec.shot.bytes === undefined) continue;
        const file = join(runDir, "scenarios", id, step.persona, spec.shot.path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, spec.shot.bytes);
      }
  return runDir;
}

/** The plain scenario re-recorded as one instance per device, beside the fixture's other scenarios. */
export function writePerDeviceRun(root: string, devices: readonly ("desktop" | "phone")[]): string {
  const runDir = writeFrozenRun(root, { facts: true });
  const reportPath = join(runDir, "run-report.json");
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
    scenarios: { scenarioInstanceId: string; report: Record<string, unknown> }[];
  };
  const plain = report.scenarios.find((item) => item.scenarioInstanceId === PLAIN);
  if (plain === undefined) throw new Error("fixture lost its plain scenario");
  const others = report.scenarios.filter((item) => item.scenarioInstanceId !== PLAIN);
  const variants = devices.map((device) => ({
    ...plain,
    scenarioInstanceId: `${PLAIN}-d-${device}`,
    report: { ...plain.report, device },
  }));
  report.scenarios = [...variants, ...others];
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  for (const device of devices)
    cpSync(join(runDir, "scenarios", PLAIN), join(runDir, "scenarios", `${PLAIN}-d-${device}`), {
      recursive: true,
    });
  return runDir;
}
