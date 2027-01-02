// ADR-003: personas come from the project's configured `personas` corpus; the
// framework embeds no persona table.
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { PersonaBindError, compileCorpus } from "../../src/compiler/index.js";
import { type AttestConfig, loadPersonaKeysFromFile, parseAttestConfig } from "../../src/index.js";
import { must } from "../helpers/must.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, "..", "fixtures");
const SRC = resolve(HERE, "..", "..", "src");

function configFor(corpusDir: string, personas = "personas.md"): AttestConfig {
  return parseAttestConfig({
    project: {
      name: "fixture",
      acceptanceRoot: pathToFileURL(`${resolve(FIXTURES, corpusDir)}/`),
      features: "features/**/*.feature",
      businessActions: "business-actions/**/*.md",
      verifications: "verifications/**/*.md",
      compiledRoot: "compiled",
    },
    compiler: {
      excludedTags: ["@pending"],
      phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
      ambiguity: "fail",
      requireFreshBeforeExpand: true,
      runSpecVersion: 2,
    },
    personas,
    evidence: { runsRoot: "runs", cacheRoot: "cache" },
  });
}

describe("personas load from the project corpus (ADR-003)", () => {
  it("binds an actor whose name appears in NO other fixture — proving the table is not hardcoded", () => {
    // soren/imani collide with no other fixture's personas, so a persona baked
    // into src could not resolve "soren".
    const corpus = compileCorpus(configFor("compiler-corpus-personas-alt"));
    const step = must(corpus.features[0]?.artifact.scenarios[0]?.steps[0]);
    expect(step.persona).toBe("soren");
    expect(step.stepText).toBe("Soren registers for an account");
  });

  it("compiles a corpus with the line endings Git gives a Windows checkout", () => {
    const dir = mkdtempSync(join(tmpdir(), "attest-crlf-"));
    try {
      cpSync(resolve(FIXTURES, "compiler-corpus-personas-alt"), dir, { recursive: true });
      for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const file = join(entry.parentPath, entry.name);
        writeFileSync(file, readFileSync(file, "utf8").replace(/\r?\n/g, "\r\n"));
      }
      const steps = (corpusDir: string) =>
        compileCorpus(configFor(corpusDir)).features.map((feature) =>
          feature.artifact.scenarios.map((scenario) => scenario.steps),
        );
      expect(steps(dir)).toEqual(steps("compiler-corpus-personas-alt"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a step naming a persona absent from the corpus, naming the step and valid keys", () => {
    // The alias `{persona} registers …` matches any word, so "Xavier" reaches the
    // actor slot and the binder rejects it as unregistered.
    let thrown: unknown;
    try {
      compileCorpus(configFor("compiler-corpus-unknown-persona"));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(PersonaBindError);
    const msg = (thrown as Error).message;
    expect(msg).toContain("Xavier");
    expect(msg).toContain("Xavier registers for an account");
    expect(msg).toContain("gabe");
  });
});

describe("loadPersonaKeysFromFile diagnostics (missing / malformed corpus)", () => {
  it("names the path when personas.md is missing (not a raw ENOENT)", () => {
    const missing = join(resolve(FIXTURES, "compiler-corpus"), "does-not-exist.md");
    let thrown: unknown;
    try {
      loadPersonaKeysFromFile(missing);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(PersonaBindError);
    const msg = (thrown as Error).message;
    expect(msg).toContain(missing);
    expect(msg).toContain("config.personas");
    expect(msg).not.toMatch(/^ENOENT/);
  });

  describe("malformed frontmatter", () => {
    const cases: Array<{ name: string; body: string; expect: RegExp }> = [
      {
        name: "no opening --- fence",
        body: "personas:\n  - key: gabe\n",
        expect: /must open with a "---" frontmatter fence/,
      },
      {
        name: "fence never closes",
        body: "---\npersonas:\n  - key: gabe\n",
        expect: /frontmatter fence never closes/,
      },
      {
        name: "declares no personas",
        body: "---\npersonas: []\n---\n",
        expect: /declares no personas/,
      },
      {
        // An empty body parses to null rather than throwing.
        name: "empty frontmatter body between fences",
        body: "---\n---\n",
        expect: /declares no personas/,
      },
      {
        // A comment-only body parses to undefined, not a mapping.
        name: "comment-only frontmatter body between fences",
        body: "---\n# personas go here later\n---\n",
        expect: /declares no personas/,
      },
      {
        name: "invalid YAML body between valid fences",
        body: "---\npersonas: [ { key: gabe\n---\n",
        expect: /frontmatter is not valid YAML/,
      },
      {
        name: "personas is a map, not a list",
        body: "---\npersonas:\n  key: gabe\n---\n",
        expect: /declares no personas/,
      },
      {
        name: "personas list with a null entry",
        body: "---\npersonas:\n  - null\n---\n",
        expect: /declares no personas/,
      },
      {
        name: "personas is a scalar number",
        body: "---\npersonas: 42\n---\n",
        expect: /declares no personas/,
      },
      {
        // The persona key names its session's evidence directory verbatim, so a
        // `/` in it would be a path traversal.
        name: "non-portable persona key (path separator)",
        body: '---\npersonas:\n  - key: "ops/alice"\n---\n',
        expect: /persona key "ops\/alice" in .* is not a portable identifier/,
      },
      {
        // 65 characters: one over the 64 cap.
        name: "non-portable persona key (65 characters)",
        body: `---\npersonas:\n  - key: "${"p".repeat(65)}"\n---\n`,
        expect: /persona key "p{65}" in .* is not a portable identifier/,
      },
    ];

    it.each(cases)("$name → PersonaBindError naming the file", (c) => {
      const dir = mkdtempSync(join(tmpdir(), "attest-personas-"));
      const file = join(dir, "personas.md");
      try {
        writeFileSync(file, c.body, "utf8");
        let thrown: unknown;
        try {
          loadPersonaKeysFromFile(file);
        } catch (e) {
          thrown = e;
        }
        expect(thrown).toBeInstanceOf(PersonaBindError);
        const msg = (thrown as Error).message;
        expect(msg).toMatch(c.expect);
        expect(msg).toContain(file);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

function listTs(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".ts"))
    .map((d) => join(d.parentPath, d.name));
}

// Strip comments so the persona-literal search sees code only: match.ts
// mentions "Gabe" in a comment.
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

// Only entries that declare a `key` are collected, which scopes this to the
// compiler corpora and avoids common English words.
function fixturePersonaIdentifiers(): Set<string> {
  const ids = new Set<string>();
  const mdFiles = readdirSync(FIXTURES, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile() && (d.name === "personas.md" || d.name === "people.md"))
    .map((d) => join(d.parentPath, d.name));
  for (const file of mdFiles) {
    const lines = readFileSync(file, "utf8").split("\n");
    if (lines[0] !== "---") continue;
    const end = lines.indexOf("---", 1);
    if (end === -1) continue;
    const fm = parseYaml(lines.slice(1, end).join("\n")) as {
      personas?: { key?: unknown; name?: unknown; defaults?: { EMAIL?: unknown } }[];
    };
    for (const p of fm.personas ?? []) {
      if (typeof p.key !== "string") continue;
      ids.add(p.key.toLowerCase());
      if (typeof p.name === "string") ids.add(p.name.toLowerCase());
      const email = p.defaults?.EMAIL;
      const local = typeof email === "string" ? email.split("@")[0] : undefined;
      if (local) ids.add(local.toLowerCase());
    }
  }
  return ids;
}

describe("no persona identifier is hardcoded in framework src (C3 grep proof)", () => {
  const srcFiles = listTs(SRC);
  const rawSrc = srcFiles.map((f) => readFileSync(f, "utf8")).join("\n");
  const codeOnly = stripComments(rawSrc).toLowerCase();
  const identifiers = [...fixturePersonaIdentifiers()].sort();

  it("collected a non-trivial identifier set from the fixtures", () => {
    // Guards against a silently empty search, which would pass vacuously.
    expect(identifiers).toEqual(
      expect.arrayContaining(["gabe", "imani", "nova", "quinn", "riley", "soren"]),
    );
  });

  it("self-check: the search finds literals, and the only src occurrence is a comment", () => {
    // "gabe" appears in raw src only inside a match.ts comment, so the raw
    // search must see it and the comment-stripped search must not.
    expect(rawSrc.toLowerCase()).toMatch(/\bgabe\b/);
    expect(codeOnly).not.toMatch(/\bgabe\b/);
  });

  it.each(identifiers)("persona %s appears in no framework code", (id) => {
    const re = new RegExp(`\\b${id}\\b`);
    expect(codeOnly).not.toMatch(re);
  });
});
