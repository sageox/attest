import type { SessionResources } from "../executor/resources.js";
import { createSecretRedactor, createSecretValueRedactor } from "./redaction.js";

/** Ephemeral values learned during dispatch; never serialized into config. */
export class SessionSecrets {
  private readonly literals = new Set<string>();
  private bytes = 0;
  private generation = 0;
  private mask = createSecretValueRedactor([]);
  readonly redact = (text: string): string => this.mask(text);

  /**
   * Compiles `base` and every learned literal as one longest-first set.
   * Chaining two redactors would half-mask a learned value that contains a
   * base value: the first pass cuts it and the second no longer matches it.
   */
  valueRedactorWith(base: Iterable<string>): (text: string) => string {
    return this.compiledWith(base, createSecretValueRedactor);
  }

  evidenceRedactorWith(base: Iterable<string>): (text: string) => string {
    return this.compiledWith(base, createSecretRedactor);
  }

  private compiledWith(
    base: Iterable<string>,
    compile: (secrets: Iterable<string>) => (text: string) => string,
  ): (text: string) => string {
    const fixed = [...base];
    let compiledAt = -1;
    let compiled = this.mask;
    return (text) => {
      if (compiledAt !== this.generation) {
        compiled = compile([...fixed, ...this.literals]);
        compiledAt = this.generation;
      }
      return compiled(text);
    };
  }

  /**
   * Matches a JSON number only when its whole printed form is a known secret
   * and credential-length. Never a substring: masking the `12` inside `123`
   * would corrupt business values.
   */
  numberMatcherWith(base: Iterable<string>): (value: number) => boolean {
    const fixed = [...base];
    let compiledAt = -1;
    let known = new Set<string>();
    return (value) => {
      if (compiledAt !== this.generation) {
        known = new Set([...fixed, ...this.literals]);
        compiledAt = this.generation;
      }
      const printed = String(value);
      return isCredentialLengthNumber(printed) && known.has(printed);
    };
  }

  get values(): readonly string[] {
    return [...this.literals];
  }

  add(values: readonly string[]): void {
    const additions = [...new Set(values)].filter(
      (value) => value.trim() && !this.literals.has(value),
    );
    const bytes = additions.reduce((total, value) => total + Buffer.byteLength(value), 0);
    // Bound session memory without evicting old credentials that could still
    // occur in later evidence. Check atomically so a refused batch cannot leave
    // the stored literals and the compiled masking function out of sync.
    if (this.bytes + bytes > 4 * 1024 * 1024)
      throw new Error("session credential redaction capacity exceeded");
    if (additions.length === 0) return;
    for (const value of additions) this.literals.add(value);
    this.bytes += bytes;
    this.generation += 1;
    this.mask = createSecretValueRedactor(this.literals);
  }
}

// Resource identity provides isolation without widening the public facade or
// retaining a closed session through a process-global strong reference.
const registries = new WeakMap<SessionResources, SessionSecrets>();
export function sessionSecrets(resources: SessionResources): SessionSecrets {
  let registry = registries.get(resources);
  if (!registry) {
    registry = new SessionSecrets();
    registries.set(resources, registry);
  }
  return registry;
}
export function bindSessionSecrets(resources: SessionResources, registry: SessionSecrets): void {
  registries.set(resources, registry);
}

/**
 * Six or more significant digits (sign-in codes are six), so `3600` or a
 * status code never becomes a session-wide secret.
 */
export function isCredentialLengthNumber(spelling: string): boolean {
  return spelling.replace(/\D/g, "").replace(/^0+/, "").length >= 6;
}

export function privateResponseStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(privateResponseStrings);
  if (value && typeof value === "object")
    return Object.values(value).flatMap(privateResponseStrings);
  return [];
}
