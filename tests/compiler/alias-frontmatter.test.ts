import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { PlanArtifactSchema, serializePlanArtifact } from "../../src/compiler/index.js";
import { compileFeatureFile, loadAliases, matchStepTotal } from "../../src/index.js";

const template = "{persona} changes her registered email after confirming her current password";
const step = template.replace("{persona}", "Riley");
let root: string;
let file: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "attest-frontmatter-"));
  mkdirSync(join(root, "business-actions"));
  file = join(root, "business-actions", "change-email.md");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("YAML alias frontmatter", () => {
  it.each([
    [
      "wrapped double quotes",
      'aliases:\n  primary:\n    - "{persona} changes her registered email after confirming her current\n      password"',
    ],
    [
      "wrapped single quotes",
      "aliases:\n  primary:\n    - '{persona} changes her registered email after confirming her current\n      password'",
    ],
    [
      "folded block",
      "aliases:\n  primary:\n    - >-\n      {persona} changes her registered email after confirming her current\n      password",
    ],
    [
      "flat list",
      'aliases:\n  - "{persona} changes her registered email after confirming her current\n    password"',
    ],
    ["flow collection", `aliases: {primary: ["${template}"]}`],
    ["CRLF", `aliases:\r\n  primary:\r\n    - "${template}"`],
  ])("matches %s exactly like a single-line alias", (_name, yaml) => {
    writeFileSync(
      file,
      `---\n${stringify({ aliases: _name === "flat list" ? [template] : { primary: [template] } }, { lineWidth: 0 })}---\n`,
    );
    const singleLine = matchStepTotal(step, "primary", loadAliases(root));
    expect(singleLine).toMatchObject({ outcome: "match", params: { persona: "Riley" } });
    const newline = _name === "CRLF" ? "\r\n" : "\n";
    writeFileSync(file, `---${newline}${yaml}${newline}---${newline}`);
    expect(matchStepTotal(step, "primary", loadAliases(root))).toEqual(singleLine);
  });

  it("uses YAML escaping and retains unrelated metadata", () => {
    writeFileSync(
      file,
      `---
aliases:
  primary:
    - '{persona} changes her account''s email'
metadata:
  owner: account-team
---
`,
    );
    expect(
      matchStepTotal("Riley changes her account's email", "primary", loadAliases(root)),
    ).toMatchObject({
      outcome: "match",
      entry: { frontmatter: { metadata: { owner: "account-team" } } },
    });
  });

  const invalidAliases =
    "aliases: aliases must be a list of non-empty strings or a map of such lists";
  it.each([
    ["unterminated quote", 'aliases:\n  primary:\n    - "unterminated', 'Missing closing "quote'],
    ["duplicate keys", "aliases: []\naliases: []", "Map keys must be unique"],
    ["scalar root", "a scalar", "(root): Invalid input: expected object, received string"],
    ["array root", "- a list", "(root): Invalid input: expected object, received array"],
    ["null root", "null", "(root): Invalid input: expected object, received null"],
    ["null aliases", "aliases: null", invalidAliases],
    ["scalar aliases", "aliases: phrase", invalidAliases],
    ["scalar bucket", "aliases:\n  primary: phrase", invalidAliases],
    ["null bucket", "aliases:\n  primary:", invalidAliases],
    ["numeric template", "aliases:\n  primary: [42]", invalidAliases],
    ["boolean template", "aliases: [true]", invalidAliases],
    ["object template", "aliases: [{phrase: wrong}]", invalidAliases],
    ["null template", "aliases: [null]", invalidAliases],
    ["blank template", 'aliases: ["   "]', "aliases.0: alias templates must not be blank"],
  ])("rejects %s with its diagnostic and source filename", (_name, yaml, diagnostic) => {
    writeFileSync(file, `---\n${yaml}\n---\n`);
    expect(() => loadAliases(root)).toThrow(`${file}: invalid YAML frontmatter: ${diagnostic}`);
  });

  it("rejects an unclosed frontmatter delimiter", () => {
    writeFileSync(file, "---\naliases: []\n");
    expect(() => loadAliases(root)).toThrow(
      `${file}: YAML frontmatter is missing its closing --- delimiter`,
    );
  });

  it.each([
    "# No frontmatter",
    "---\n---\n",
    "---\n# Empty\n---\n",
    "---\nstatus: draft\n---\n",
    "---\naliases: []\n---\n",
    "---\naliases: {}\n---\n",
  ])("allows documents without aliases: %s", (raw) => {
    writeFileSync(file, raw);
    expect(loadAliases(root)).toEqual({ actions: [], verifications: [] });
  });
});

it("serializer wrapping selects the same six scenarios and excludes only the pending passkey scenario", () => {
  mkdirSync(join(root, "features"));
  writeFileSync(
    join(root, "personas.md"),
    readFileSync(new URL("../fixtures/compiler-corpus/personas.md", import.meta.url)),
  );
  const featureFile = join(root, "features", "email-address-change.feature");
  const scenarioNames = [
    "First change",
    "Second change",
    "Third change",
    "Fourth change",
    "Open settings",
    "Review settings",
  ];
  writeFileSync(
    featureFile,
    `Feature: Email address change\n${scenarioNames
      .map(
        (name, index) => `
  Scenario: ${name}
    When ${index < 4 ? step : "Riley opens email settings"}
`,
      )
      .join("")}
  @pending
  Scenario: Passkey confirmation
    When Riley confirms with a passkey
`,
  );
  const frontmatter = { aliases: { primary: [template, "{persona} opens email settings"] } };
  const wrapped = stringify(frontmatter);
  const singleLine = stringify(frontmatter, { lineWidth: 0 });
  // Uses the serializer's actual defaults, so the wrapped form cannot hide behind a
  // hand-written fixture that happens to stay on one line.
  expect(wrapped.split("\n").length).toBeGreaterThan(singleLine.split("\n").length);
  const body = `

\`\`\`yaml runspec=primary
version: 2
source:
  kind: action
  id: change-email
operations:
  - call:
      surface: web
      module: email
      verb: change
\`\`\`
`;
  const compile = (yaml: string) => {
    writeFileSync(file, `---\n${yaml}---\n${body}`);
    return PlanArtifactSchema.parse(
      JSON.parse(serializePlanArtifact(compileFeatureFile(featureFile, { acceptanceRoot: root }))),
    );
  };
  const expected = compile(singleLine);
  const actual = compile(wrapped);
  expect(actual.scenarios.map(({ name }) => name)).toEqual(scenarioNames);
  expect(actual.scenarios).toEqual(expected.scenarios);
  expect(actual.excluded).toEqual(expected.excluded);
  expect(actual.excluded).toEqual([
    { name: "Passkey confirmation", index: 6, tags: ["@pending"], reason: "tag" },
  ]);
});
