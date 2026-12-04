/**
 * (step text, phase, corpus) → match | unmatched | ambiguous, over the
 * `aliases:` frontmatter of the business-action and verification files.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

/**
 * The three standard alias buckets, which the tier-1 phase filter keys on. The
 * bucket on a resolved alias is an open string (see `AliasEntry.bucket`).
 */
export type DriverVariant = "primary" | "fast" | "verification";

export interface AliasEntry {
  file: string;
  /** business-action / verification name (filename minus .md) — also the verb module name. */
  name: string;
  /**
   * Normally primary | fast | verification, but open: authors may declare
   * bespoke buckets whose name doubles as the runspec variant. No phase maps to
   * them, so they only match via tier 2.
   */
  bucket: string;
  /** which corpus directory the file lives in — drives the tier-2 fallback. */
  kind: "action" | "verification";
  /** original alias template, e.g. "{persona} opens the app". */
  template: string;
  /** compiled regex anchored ^...$, case-insensitive. */
  regex: RegExp;
  /** ordered placeholder names extracted from the template. */
  placeholders: string[];
  /** full parsed frontmatter (for variant lookup, status, etc.). */
  frontmatter: Record<string, unknown>;
}

export interface AliasCorpus {
  actions: AliasEntry[];
  verifications: AliasEntry[];
}

/**
 * Ambiguous is distinct from unmatched so callers route each to its own
 * remedy: unmatched needs an alias authored; ambiguous needs a human to
 * disambiguate the aliases, and is never resolved by ranking.
 */
export type MatchOutcome =
  | {
      outcome: "match";
      entry: AliasEntry;
      params: Record<string, string>;
      /** true when the tier-2 corpus-directory fallback (not the phase bucket) produced the match. */
      viaFallback: boolean;
    }
  | { outcome: "unmatched" }
  | {
      outcome: "ambiguous";
      /** every surviving candidate, across all claiming files. */
      claimants: AliasEntry[];
    };

export function loadAliases(
  acceptanceRoot: string,
  // Relative to acceptanceRoot. compileCorpus overrides them from the config globs.
  actionsDir = "business-actions",
  verificationsDir = "verifications",
): AliasCorpus {
  const actions = walkDir(join(acceptanceRoot, actionsDir)).flatMap((file) =>
    parseAliasFile(file, "action"),
  );
  const verifications = walkDir(join(acceptanceRoot, verificationsDir)).flatMap((file) =>
    parseAliasFile(file, "verification"),
  );
  return { actions, verifications };
}

/**
 * Tier 1 trusts the author-declared bucket regardless of directory; tier 2 is
 * the only place `kind` (corpus directory) is consulted.
 */
export function matchStepTotal(
  stepText: string,
  phase: DriverVariant,
  corpus: AliasCorpus,
): MatchOutcome {
  const text = stepText.trim();
  const matching = [...corpus.actions, ...corpus.verifications].filter((e) => e.regex.test(text));
  const tier1 = matching.filter((e) => e.bucket === phase);
  const phaseKind: AliasEntry["kind"] = phase === "verification" ? "verification" : "action";
  const surviving = tier1.length > 0 ? tier1 : matching.filter((e) => e.kind === phaseKind);
  if (surviving.length === 0) return { outcome: "unmatched" };

  const files = new Set(surviving.map((e) => e.file));
  if (files.size > 1) return { outcome: "ambiguous", claimants: surviving };

  // Single file: rungs pick among its aliases. A residual tie is benign —
  // duplicate phrasings for one behavior; any pick yields the same selection.
  const ordered = [...surviving].sort((a, b) => {
    // More placeholders = more specific. Without this, "X reports Y {state}"
    // greedily absorbs the rest of "X reports Y {state} with {a} of {b}
    // chunks" because the lazy placeholder match is anchored ^...$.
    if (a.placeholders.length !== b.placeholders.length) {
      return b.placeholders.length - a.placeholders.length;
    }
    // Tie-break by template length (longer = more literal text = more specific).
    return b.template.length - a.template.length;
  });
  const winner = ordered[0];
  const m = winner.regex.exec(text);
  const params: Record<string, string> = {};
  winner.placeholders.forEach((name, i) => {
    params[name] = m?.[i + 1] ?? "";
  });
  return {
    outcome: "match",
    entry: winner,
    params,
    viaFallback: tier1.length === 0,
  };
}

function walkDir(root: string): string[] {
  let results: string[] = [];
  let entries: string[];
  try {
    // readdirSync order is filesystem-dependent, and this order seeds matcher
    // candidate and ambiguity claimant order.
    entries = readdirSync(root).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return results;
  }
  for (const name of entries) {
    const full = join(root, name);
    if (statSync(full).isDirectory()) {
      results = results.concat(walkDir(full));
    } else if (name.endsWith(".md") && !name.startsWith("README")) {
      results.push(full);
    }
  }
  return results;
}

function parseAliasFile(file: string, kind: "action" | "verification"): AliasEntry[] {
  const raw = readFileSync(file, "utf8");
  const fm = parseFrontmatter(raw, file);
  const aliases = fm.aliases;
  if (aliases === undefined) return [];
  const name = basename(file, ".md");
  const entries: AliasEntry[] = [];

  // A flat list defaults its bucket by corpus directory.
  if (Array.isArray(aliases)) {
    const bucket = kind === "verification" ? "verification" : "primary";
    for (const template of aliases) {
      entries.push(buildEntry(file, name, bucket, kind, template, fm));
    }
  } else {
    for (const [bucketKey, list] of Object.entries(aliases)) {
      // Non-standard buckets load and match only via the tier-2 fallback (see
      // AliasEntry.bucket).
      for (const template of list) {
        entries.push(buildEntry(file, name, bucketKey, kind, template, fm));
      }
    }
  }
  return entries;
}

function buildEntry(
  file: string,
  name: string,
  bucket: string,
  kind: "action" | "verification",
  template: string,
  frontmatter: Record<string, unknown>,
): AliasEntry {
  const placeholders: string[] = [];
  const pattern = escapeRegex(template).replace(/\\\{(\w+)\\\}/g, (_m, n) => {
    placeholders.push(n);
    // {persona} is exactly one word token, a name ("Gabe") or a pronoun.
    // Resolving a pronoun to an actor is the compiler's job, not the regex's.
    // tests/compiler/persona-corpus.test.ts uses the name above as its self-check.
    if (n === "persona") return "(\\w+)";
    return '"?([^"]+?)"?';
  });
  return {
    file,
    name,
    bucket,
    kind,
    template,
    regex: new RegExp(`^${pattern}$`, "i"),
    placeholders,
    frontmatter,
  };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Metadata outside aliases belongs to the document author; validate aliases
// without stripping fields used by downstream corpus tooling.
const aliasListSchema = z.array(
  z.string().refine((value) => value.trim().length > 0, {
    message: "alias templates must not be blank",
  }),
);
const frontmatterSchema = z.looseObject({
  aliases: z
    .union([aliasListSchema, z.record(z.string().min(1), aliasListSchema)], {
      error: "aliases must be a list of non-empty strings or a map of such lists",
    })
    .optional(),
});

function parseFrontmatter(raw: string, file: string): z.infer<typeof frontmatterSchema> {
  const opening = /^(?:\uFEFF)?---[ \t]*\r?\n/.exec(raw);
  if (!opening) return {};
  const rest = raw.slice(opening[0].length);
  // Require a delimiter line, so a scalar containing '---' is never truncated.
  const closing = /^---[ \t]*\r?$/m.exec(rest);
  if (!closing) throw new Error(`${file}: YAML frontmatter is missing its closing --- delimiter`);
  try {
    const yaml = rest.slice(0, closing.index);
    const parsed: unknown = parse(yaml);
    // Empty/comment-only frontmatter is legal and declares no aliases. Explicit
    // null/scalar roots still fail validation instead of hiding a corpus defect.
    if (parsed === null && yaml.split("\n").every((line) => /^\s*(?:#.*)?$/.test(line))) {
      return {};
    }
    const result = frontmatterSchema.safeParse(parsed);
    if (!result.success) {
      throw new Error(
        result.error.issues
          .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
          .join("; "),
      );
    }
    return result.data;
  } catch (err) {
    throw new Error(`${file}: invalid YAML frontmatter: ${(err as Error).message}`, { cause: err });
  }
}
