// Deterministic, so compare mode re-derives the same bindings.

import fs from "node:fs";

import { parse as parseYaml } from "yaml";

import { PERSONA_PATTERN } from "./schema.js";

export class PersonaBindError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PersonaBindError";
  }
}

export interface PersonaBindStep {
  /** The value the matched alias captured for a `{persona}` placeholder, if it had one. */
  capturedPersona?: string;
  /** The original Gherkin step text, scanned by the last-named rule. */
  stepText: string;
}

export interface PersonaBinding {
  /** Resolved actor key (lowercase) for each input step, positionally. */
  actors: string[];
  /** The first persona to act. */
  primary: string;
}

/**
 * The lowercase persona keys from the frontmatter of the personas file. The
 * path is always config-driven (ADR-003: personas live in the project corpus).
 * Every failure throws a PersonaBindError naming the file.
 */
export function loadPersonaKeysFromFile(personasPath: string): Set<string> {
  let raw: string;
  try {
    raw = fs.readFileSync(personasPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new PersonaBindError(
        `persona corpus not found at ${personasPath} — check config.personas points at the project's personas.md (ADR-003: personas live in the corpus, never a framework table)`,
      );
    }
    throw new PersonaBindError(
      `could not read persona corpus at ${personasPath}: ${(err as Error).message}`,
    );
  }
  const lines = raw.split(/\r?\n/);
  if (lines[0] !== "---") {
    throw new PersonaBindError(`${personasPath} must open with a "---" frontmatter fence`);
  }
  // First closing fence only — the prose body uses "---" as horizontal rules.
  const end = lines.indexOf("---", 1);
  if (end === -1) {
    throw new PersonaBindError(`${personasPath} frontmatter fence never closes`);
  }
  let fm: { personas?: { key?: string }[] };
  try {
    fm = parseYaml(lines.slice(1, end).join("\n")) as {
      personas?: { key?: string }[];
    };
  } catch (err) {
    throw new PersonaBindError(
      `${personasPath} frontmatter is not valid YAML: ${(err as Error).message}`,
    );
  }
  // An empty or comment-only body parses to null; treat it as declaring no personas.
  if (fm == null || typeof fm !== "object") {
    fm = {};
  }
  // A wrong-shaped `personas` (map, scalar, null entries) falls through to the
  // "declares no personas" error below.
  const personas = Array.isArray(fm.personas) ? fm.personas : [];
  const keys = new Set<string>();
  for (const p of personas) {
    if (p != null && typeof p === "object" && typeof p.key === "string") {
      // A persona key names its session's evidence directory verbatim, so it must
      // be a portable path segment. Refusing here names the key and the file.
      //
      // Validated against the raw key, before lowercasing: Unicode lowercasing can
      // collapse distinct keys into one (U+212A KELVIN SIGN lowercases to "k"),
      // merging two personas' evidence directories.
      if (!PERSONA_PATTERN.test(p.key)) {
        throw new PersonaBindError(
          `persona key "${p.key}" in ${personasPath} is not a portable identifier: persona keys must match [A-Za-z0-9_-]{1,64} because the persona names its session's evidence directory verbatim`,
        );
      }
      const key = p.key.toLowerCase();
      keys.add(key);
    }
  }
  if (keys.size === 0) {
    throw new PersonaBindError(
      `${personasPath} frontmatter declares no personas (expected a "personas:" list with "key:" entries)`,
    );
  }
  return keys;
}

// Pronouns a `{persona}` slot can capture; such a capture defers to the
// last-named scan. Matched case-insensitively because a sentence-initial "She"
// is captured capitalized.
const PRONOUN_TOKENS: ReadonlySet<string> = new Set([
  "he",
  "she",
  "they",
  "it",
  "i",
  "we",
  "you",
  "him",
  "her",
  "them",
  "us",
]);

function looksLikePronoun(token: string): boolean {
  return PRONOUN_TOKENS.has(token.toLowerCase());
}

/** The last whole-word mention of a known persona, as its lowercase key. */
function lastNamedPersona(stepText: string, validKeys: Set<string>): string | undefined {
  let found: string | undefined;
  for (const raw of stepText.split(/[^A-Za-z0-9']+/)) {
    const key = raw.toLowerCase();
    if (validKeys.has(key)) found = key;
  }
  return found;
}

/**
 * Throws PersonaBindError naming the offending step (unknown persona, or a
 * leading step with no resolvable actor).
 */
export function bindPersonas(
  steps: PersonaBindStep[],
  validKeys: Set<string>,
  // Names the source in the unknown-persona diagnostic; the filename is
  // config-driven, so it is not hardcoded.
  personaSource = "the configured persona corpus",
): PersonaBinding {
  // `primary` would be undefined for an empty list, violating its type.
  if (steps.length === 0) {
    throw new PersonaBindError("cannot bind personas for a scenario with no steps");
  }

  const actors: string[] = [];
  let currentActor: string | undefined;

  for (const step of steps) {
    let candidate: string | undefined;

    const captured = step.capturedPersona;
    if (captured !== undefined && captured.length > 0) {
      // A {persona} capture decides the actor, overriding the full-text scan.
      const key = captured.toLowerCase();
      if (validKeys.has(key)) {
        candidate = key;
      } else if (looksLikePronoun(captured)) {
        // A pronoun refers to whoever last acted. Do not re-scan this step's own
        // text: an object-position persona mention would hijack the actor and
        // route the step into the wrong session.
        candidate = undefined;
      } else {
        // Not a pronoun and not a known persona: fail rather than silently bind
        // to whoever last acted.
        throw new PersonaBindError(
          `unknown persona "${captured}" in the {persona} slot of step "${step.stepText}" — ` +
            `not one of ${personaSource}'s keys (${[...validKeys].sort().join(", ")})`,
        );
      }
    } else {
      candidate = lastNamedPersona(step.stepText, validKeys);
    }

    if (candidate !== undefined) currentActor = candidate;

    if (currentActor === undefined) {
      throw new PersonaBindError(
        `no actor resolvable for step "${step.stepText}" — no persona has been named yet in the scenario (a leading step must name its actor)`,
      );
    }
    actors.push(currentActor);
  }

  return { actors, primary: actors[0] };
}
