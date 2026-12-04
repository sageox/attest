// Secrets are drawn from a tiny uppercase alphabet (Q W X Y Z, plus newline), so
// they overlap, nest and abut constantly. Filler is digits and spaces, and neither
// alphabet occurs in a marker, so any Q/W/X/Y/Z left in an output is a piece of a
// secret that escaped.

import { describe, expect, it } from "vitest";
import { ProcessOutputHistory } from "../../src/runtime/process-output.js";
import {
  createSecretRedactor,
  createSecretValueRedactor,
  redactText,
} from "../../src/runtime/redaction.js";

// mulberry32
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(next: () => number, items: readonly T[]): T {
  return items[Math.floor(next() * items.length)] as T;
}

function secretOf(next: () => number, multiline: boolean): string {
  const alphabet = multiline ? ["Q", "W", "X", "Y", "Z", "\n"] : ["Q", "W", "X", "Y", "Z"];
  const length = 2 + Math.floor(next() * 6);
  let out = "";
  for (let i = 0; i < length; i += 1) out += pick(next, alphabet);
  // A value starting or ending in a line break is not a meaningful credential.
  return out.replace(/^\n+|\n+$/g, "Q");
}

function filler(next: () => number): string {
  const length = Math.floor(next() * 4);
  let out = "";
  for (let i = 0; i < length; i += 1) out += pick(next, ["0", "1", "2", " ", " ", "\n"]);
  return out;
}

const SECRET_CHAR = /[QWXYZ]/;
const MARKERS =
  /<redacted-secret>|<redacted-fragment>|\[incomplete line withheld\]|\[earlier output omitted\]/g;

function escaped(output: string): boolean {
  return SECRET_CHAR.test(output.replace(MARKERS, ""));
}

const CASES = 400;

describe("value masking never leaves a piece of a secret", () => {
  it("over a longer secret that partly overlaps a shorter one", () => {
    // Masking literal by literal, longest first, would replace WXYZQ and leave the
    // leading Q of QW behind.
    expect(createSecretValueRedactor(["WXYZQ", "QW"])("QWXYZQ")).toBe("<redacted-secret>");
  });

  it("over whole occurrences that overlap, nest and abut", () => {
    for (let seed = 1; seed <= CASES * 10; seed += 1) {
      const next = rng(seed);
      const secrets = Array.from({ length: 2 + Math.floor(next() * 4) }, () =>
        secretOf(next, false),
      );
      let text = filler(next);
      const parts = 1 + Math.floor(next() * 6);
      for (let i = 0; i < parts; i += 1) text += pick(next, secrets) + filler(next);
      const masked = createSecretValueRedactor(secrets)(text);
      if (escaped(masked)) throw new Error(`seed ${seed}: a secret piece escaped value masking`);
    }
  });
});

function credential(next: () => number): string {
  const run = (min: number) => {
    const length = min + Math.floor(next() * 8);
    let out = "";
    for (let i = 0; i < length; i += 1) out += pick(next, ["Q", "W", "X", "Y", "Z"]);
    return out;
  };
  // `eyJ` opens a real JWT header; it is outside the secret alphabet.
  const jwt = () => `eyJ${run(7)}.${run(10)}.${run(10)}`;
  return pick(next, [
    jwt,
    () => `http://192-0-2-1.sslip.io:9473/p/12?t=${run(4)}`,
    () => `http://10.0.0.2:9473/p/12?t=${jwt()}`,
    () => `https://h.example/p#${run(4)}`,
    () => `https://${run(4)}:${run(4)}@h.example/p`,
    () => `//${run(4)}:${run(4)}@h.example/p`,
    () => `https:///${run(4)}@e.example:${run(4)}@h.example/p`,
    () => `https://${run(4)}:${run(4)}@h.example:99999/p`,
    () => `/p/12?code=${run(4)}`,
    () => `bearer ${run(4)}`,
    () => `Authorization: Basic ${run(4)}`,
    () => `Cookie: a=${run(4)}`,
    () => `set-cookie: a=${run(4)}; Path=/`,
    () => `{"token":"${run(16)}"}`,
    () => `{"set-cookie":["${run(4)}", "${run(4)}"]}`,
    () => `password=${run(16)}`,
    () => `${run(4)}@h.example`,
  ])();
}

function shapeCase(seed: number): { text: string; literals: string[] } {
  const next = rng(seed);
  let text = filler(next);
  const parts = 1 + Math.floor(next() * 3);
  // Spaces around each shape: a digit from the filler would stop some rules'
  // word boundary from matching at all, which is not the case under test.
  for (let i = 0; i < parts; i += 1) text += ` ${credential(next)} ${filler(next)}`;
  // Pieces of this very text, so they land inside a shape, on its boundary,
  // across two shapes, and on its non-secret parts alike.
  const literals = Array.from({ length: 1 + Math.floor(next() * 4) }, () => {
    const from = Math.floor(next() * text.length);
    return text.slice(from, from + 1 + Math.floor(next() * 12));
  });
  return { text, literals };
}

describe("a literal never exposes a credential shape", () => {
  it("over shapes cut, spilled past and contained by literals", () => {
    for (let seed = 1; seed <= CASES * 10; seed += 1) {
      const { text, literals } = shapeCase(seed);
      if (SECRET_CHAR.test(createSecretRedactor(literals)(text))) {
        throw new Error(`seed ${seed}: a credential piece escaped`);
      }
    }
  });

  it("is not vacuous: the shapes scrub alone, and masking literals first exposes them", () => {
    let cut = 0;
    for (let seed = 1; seed <= CASES; seed += 1) {
      const { text, literals } = shapeCase(seed);
      expect(SECRET_CHAR.test(text)).toBe(true);
      expect(SECRET_CHAR.test(redactText(text))).toBe(false);
      if (SECRET_CHAR.test(redactText(createSecretValueRedactor(literals)(text)))) cut += 1;
    }
    expect(cut).toBeGreaterThan(CASES / 10);
  });
});

describe("live process evidence never leaves a piece of a secret", () => {
  it("chunked, multi-line, learned live, cut off at end of stream", () => {
    for (let seed = 1; seed <= CASES; seed += 1) {
      const next = rng(seed);
      const env = Array.from({ length: 1 + Math.floor(next() * 3) }, () =>
        secretOf(next, next() < 0.3),
      );
      const learnedPool = Array.from({ length: 1 + Math.floor(next() * 3) }, () =>
        secretOf(next, next() < 0.3),
      );
      const learned: string[] = [];
      const known = () => [...env, ...learned];
      const history = new ProcessOutputHistory(
        (text) => createSecretRedactor(known())(text),
        known,
      );
      // Learned before anything is written: a value the session did not know
      // yet when it was printed is out of scope by definition.
      learned.push(...learnedPool);
      const all = known();
      let text = filler(next);
      const parts = 1 + Math.floor(next() * 6);
      for (let i = 0; i < parts; i += 1) text += pick(next, all) + filler(next);
      if (next() < 0.5) {
        const victim = pick(next, all);
        text += victim.slice(0, 1 + Math.floor(next() * (victim.length - 1)));
      }
      for (let at = 0; at < text.length; ) {
        const size = 1 + Math.floor(next() * 5);
        history.append(Buffer.from(text.slice(at, at + size)));
        at += size;
      }
      history.finish();
      if (escaped(history.evidenceText()))
        throw new Error(`seed ${seed}: a secret piece escaped live process evidence`);
    }
  });
});

describe("value masking is bounded on hostile input", () => {
  // 64 nested literals (x … x*64) over 16 KiB of x: every position starts all
  // 64 of them. Collecting every occurrence would hold ~1M spans (~90 MiB).
  const nested = Array.from({ length: 64 }, (_, i) => "x".repeat(i + 1));

  it("masks the whole text, fail-closed, without building an occurrence list", () => {
    const before = process.memoryUsage().heapUsed;
    const masked = createSecretValueRedactor(nested)(`${"x".repeat(16 * 1024)} tail`);
    const grownMiB = (process.memoryUsage().heapUsed - before) / 1_048_576;
    // The public tail is masked too: past the work budget nothing is partial.
    expect(masked).toBe("<redacted-secret>");
    // Generous against GC noise; an occurrence list grows ~90 MiB here.
    expect(grownMiB).toBeLessThan(32);
  });

  it("masks precisely while under the budget", () => {
    expect(createSecretValueRedactor(nested)(`${"x".repeat(512)} tail`)).toBe(
      "<redacted-secret> tail",
    );
  });
});

it("the property is not vacuous: unmasked text escapes", () => {
  expect(escaped("12 QW 0")).toBe(true);
  expect(escaped("12 <redacted-secret> 0")).toBe(false);
});
