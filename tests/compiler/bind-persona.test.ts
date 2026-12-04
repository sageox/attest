import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { PersonaBindError, type PersonaBindStep, bindPersonas } from "../../src/compiler/index.js";
import { loadPersonaKeysFromFile } from "../../src/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CORPUS_ROOT = resolve(HERE, "..", "fixtures", "compiler-corpus");

const KEYS = new Set(["gabe", "riley", "nova", "quinn"]);

interface Case {
  name: string;
  steps: PersonaBindStep[];
  actors: string[];
  primary: string;
}

const CASES: Case[] = [
  {
    name: "single persona named once, pronouns inherit",
    steps: [
      { capturedPersona: "Riley", stepText: "Riley is signed up for an account" },
      { capturedPersona: "she", stepText: "she creates a workspace" },
      { stepText: "a workspace should exist" }, // no capture, no name → inherit
    ],
    actors: ["riley", "riley", "riley"],
    primary: "riley",
  },
  {
    name: "two-persona invite — the INVITER acts, invitee is a parameter",
    steps: [
      { capturedPersona: "Gabe", stepText: 'Gabe is the owner of "Helix"' },
      { capturedPersona: "Riley", stepText: 'Riley is a registered user not on "Helix"' },
      {
        // Riley is the last name in the sentence, but Gabe is the actor.
        capturedPersona: "Gabe",
        stepText: "Gabe invites Riley to the workspace",
      },
      { capturedPersona: "Riley", stepText: "Riley opens the invite link" },
    ],
    actors: ["gabe", "riley", "gabe", "riley"],
    primary: "gabe",
  },
  {
    name: "a pronoun in the {persona} slot leaves the actor unchanged, ignoring object-position persona names",
    steps: [
      { capturedPersona: "Riley", stepText: "Riley registers" },
      { capturedPersona: "she", stepText: "she opens Nova's shared workspace" },
    ],
    actors: ["riley", "riley"],
    primary: "riley",
  },
  {
    name: "literal-persona alias (no capture) resolves by scan",
    steps: [
      { capturedPersona: "Nova", stepText: "Nova is authenticated" },
      { stepText: "she navigates to the Overview section" }, // pronoun, no name
    ],
    actors: ["nova", "nova"],
    primary: "nova",
  },
  {
    // `{persona}` compiles to (\w+), so a sentence-initial "She" is captured capitalized;
    // pronoun detection is case-insensitive.
    name: "a capitalized pronoun in the {persona} slot defers to the scan",
    steps: [
      { capturedPersona: "Nova", stepText: "Nova is authenticated" },
      { capturedPersona: "She", stepText: "She navigates to the Overview section" },
    ],
    actors: ["nova", "nova"],
    primary: "nova",
  },
];

describe("bindPersonas", () => {
  it.each(CASES)("$name", (c) => {
    const binding = bindPersonas(c.steps, KEYS);
    expect(binding.actors).toEqual(c.actors);
    expect(binding.primary).toBe(c.primary);
  });

  it("throws on an unknown capitalized persona in the actor slot", () => {
    expect(() =>
      bindPersonas([{ capturedPersona: "Xavier", stepText: "Xavier does a thing" }], KEYS),
    ).toThrow(PersonaBindError);
  });

  it("names the CONFIGURED persona corpus in the unknown-persona diagnostic, not a hardcoded personas.md", () => {
    expect(() =>
      bindPersonas(
        [{ capturedPersona: "Xavier", stepText: "Xavier does a thing" }],
        KEYS,
        "people.md",
      ),
    ).toThrow(/not one of people\.md's keys/);
  });

  it("phrases the unknown-persona diagnostic path-agnostically when no source is given", () => {
    let message = "";
    try {
      bindPersonas([{ capturedPersona: "Xavier", stepText: "Xavier does a thing" }], KEYS);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("the configured persona corpus's keys");
    expect(message).not.toContain("personas.md");
  });

  it("throws when a leading step names no actor", () => {
    expect(() => bindPersonas([{ stepText: "a workspace should exist" }], KEYS)).toThrow(
      /no actor resolvable/,
    );
  });
});

describe("loadPersonaKeysFromFile", () => {
  it("reads the machine-readable persona keys from personas.md frontmatter", () => {
    const keys = loadPersonaKeysFromFile(join(CORPUS_ROOT, "personas.md"));
    expect([...keys].sort()).toEqual(["gabe", "nova", "quinn", "riley"]);
  });

  it("refusesAUnicodeKeyThatWouldOnlyBecomePortableAfterLowercasing", () => {
    // U+212A KELVIN SIGN lowercases to ASCII "k": validating the lowercased
    // key would accept it and silently collapse it into a "k" persona's
    // evidence directory. The gate must judge the RAW authored key.
    const dir = mkdtempSync(join(tmpdir(), "attest-personas-"));
    const path = join(dir, "personas.md");
    writeFileSync(path, "---\npersonas:\n  - key: \u212A\n---\n");
    let message = "";
    try {
      loadPersonaKeysFromFile(path);
    } catch (err) {
      expect(err).toBeInstanceOf(PersonaBindError);
      message = (err as Error).message;
    }
    expect(message).toContain('persona key "\u212A"');
    expect(message).toContain(path);
  });

  it("stillLowercasesAValidAsciiKeyIntoItsIdentifier", () => {
    const dir = mkdtempSync(join(tmpdir(), "attest-personas-"));
    const path = join(dir, "personas.md");
    writeFileSync(path, "---\npersonas:\n  - key: Gabe\n---\n");
    expect([...loadPersonaKeysFromFile(path)]).toEqual(["gabe"]);
  });
});
