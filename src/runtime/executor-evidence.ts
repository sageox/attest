// The daemon's side of an executor's own evidence channel (ADR-008 D2): files
// land at `x/<executor-id>/<name>.<format>`, masked with the session's whole
// set as they are written. The listing that serves them back lives beside the
// other channels in daemon.ts and accepts only the names this writer can make.

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { SubActionPage } from "../contracts/runtime-envelope.js";
import {
  type ExecutorEvidenceWriter,
  MAX_EXECUTOR_EVIDENCE_BYTES,
  checkExecutorEvidenceWrite,
  isPixelFormat,
} from "../executor/evidence.js";
import { SECRET_MARKER } from "./redaction.js";
import { writeFileAtomically } from "./resources.js";

/** The folder every executor channel sits under, one per executor id. */
export const EXECUTOR_EVIDENCE_DIR = "x";

export interface ExecutorEvidenceWriterOptions {
  executorId: string;
  /** The session's artifacts directory; the channel is created under it. */
  artifactsDir: string;
  /** ADR-002 kill switch: false lands nothing. */
  diagnosticsEnabled?: boolean;
  /**
   * The session's evidence mask: every env value, every learned value and the
   * credential shapes, never one executor's own view of the env.
   */
  redact: (text: string) => string;
  /** True for a number whose whole printed form is a known secret. */
  isSecretNumber: (value: number) => boolean;
  /**
   * Session-wide, path to page facts. The dispatch router places a sub-action
   * row by the native screen its evidence was written as.
   */
  screens: Map<string, SubActionPage>;
}

// Lossless numbers (TC39 JSON.parse source text access, in every Node this
// package supports). The ES2022 lib does not type them.
interface RawJson {
  readonly rawJSON: string;
}
const lossless = JSON as unknown as {
  parse(
    text: string,
    reviver: (key: string, value: unknown, context: { source?: string }) => unknown,
  ): unknown;
  rawJSON(text: string): RawJson;
  isRawJSON(value: unknown): value is RawJson;
};

/**
 * A number stays the text it was written as: a double cannot hold a 64-bit id
 * or `1.50`, and printing one back would publish a different value.
 */
function parseKeepingNumberText(raw: string): unknown {
  return lossless.parse(raw, (_key, value, context) =>
    typeof value === "number" && context.source !== undefined
      ? lossless.rawJSON(context.source)
      : value,
  );
}

interface JsonMask {
  redact: (text: string) => string;
  isSecretNumber: (value: number) => boolean;
}

// Keys are masked too, unlike the network log's records: an executor's JSON
// is evidence, not data a machine reads back by field name, and a secret used
// as a key would otherwise be published verbatim.
function maskJson(value: unknown, mask: JsonMask): unknown {
  if (typeof value === "string") return mask.redact(value);
  if (lossless.isRawJSON(value)) {
    // Whole-number matches only (see numberMatcherWith). A number a double
    // cannot print back is asked by its source text: as a secret it would
    // never equal its own rounded print.
    const raw = value.rawJSON;
    const secret =
      mask.isSecretNumber(Number(raw)) ||
      (String(Number(raw)) !== raw && mask.redact(raw) === SECRET_MARKER);
    return secret ? SECRET_MARKER : value;
  }
  if (Array.isArray(value)) return value.map((v) => maskJson(v, mask));
  if (value !== null && typeof value === "object") {
    // Null-prototype, so a `__proto__` key stays a key instead of hitting the
    // prototype setter and vanishing.
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) out[mask.redact(k)] = maskField(k, v, mask);
    return out;
  }
  return value;
}

/**
 * The credential rules read a name and its value together (`"password":
 * "…"`), which a leaf alone never shows them. So a string field, or a list of
 * strings, is also put to the text mask as the pair it was written as, and
 * takes the value that comes back: the same answer a `txt` file gets.
 */
function maskField(key: string, value: unknown, mask: JsonMask): unknown {
  const judged =
    typeof value === "string" ||
    (Array.isArray(value) && value.every((item) => typeof item === "string"));
  if (!judged) return maskJson(value, mask);
  const pair = `${JSON.stringify(key)}:${JSON.stringify(value)}`;
  let asPair: unknown = value;
  try {
    const fields = Object.values(JSON.parse(`{${mask.redact(pair)}}`) as object);
    if (fields.length === 1) asPair = fields[0];
  } catch {
    // A free-text rule ran past the closing quote (`cookie: …` inside the
    // value). The leaf mask below applies the same rule to the decoded value.
  }
  return maskJson(asPair, mask);
}

/**
 * Text the free-text rules would corrupt is masked per decoded leaf and
 * re-serialized, so a masked file still parses. Text that is not JSON takes
 * the free-text mask: masked but unparseable beats parseable but leaking.
 */
function maskedText(
  text: string,
  format: "txt" | "log" | "json" | "jsonl",
  opts: ExecutorEvidenceWriterOptions,
): string {
  const asJson = (raw: string, indent?: number): string | undefined => {
    try {
      return JSON.stringify(maskJson(parseKeepingNumberText(raw), opts), null, indent);
    } catch {
      return undefined;
    }
  };
  if (format === "json") {
    const json = asJson(text, 2);
    return json === undefined ? opts.redact(text) : `${json}\n`;
  }
  if (format === "jsonl")
    return text
      .split("\n")
      .map((line) => (line === "" ? line : (asJson(line) ?? opts.redact(line))))
      .join("\n");
  return opts.redact(text);
}

export function createExecutorEvidenceWriter(
  opts: ExecutorEvidenceWriterOptions,
): ExecutorEvidenceWriter {
  const dir = join(opts.artifactsDir, EXECUTOR_EVIDENCE_DIR, opts.executorId);
  // Write-once: the host keeps the longer of two pulls of one path, so a
  // rewrite could publish stale bytes beside fresh page facts.
  const taken = new Set<string>();
  return {
    async write(name, payload, format, options) {
      const checked = checkExecutorEvidenceWrite(opts.executorId, name, payload, format, options);
      if (opts.diagnosticsEnabled === false) return undefined;
      // A zero-byte artifact reads as a failed pull on the host.
      if (payload.length === 0) return undefined;
      if (taken.has(checked.fileName))
        throw new Error(
          `evidence ${JSON.stringify(name)} was refused: ${checked.fileName} was already written in this session; give each file its own name`,
        );
      // Reserved before the first await, so two concurrent writes of one name
      // cannot both land.
      taken.add(checked.fileName);
      try {
        const bytes = isPixelFormat(format)
          ? payload
          : maskedText(
              typeof payload === "string" ? payload : new TextDecoder().decode(payload),
              format as "txt" | "log" | "json" | "jsonl",
              opts,
            );
        // Masking can lengthen text past the cap the payload met.
        if (Buffer.byteLength(bytes) > MAX_EXECUTOR_EVIDENCE_BYTES)
          throw new Error(
            `evidence ${JSON.stringify(name)} was refused: masked, it is over the ${MAX_EXECUTOR_EVIDENCE_BYTES}-byte cap`,
          );
        await mkdir(dir, { recursive: true });
        await writeFileAtomically(join(dir, checked.fileName), bytes);
      } catch (error) {
        taken.delete(checked.fileName);
        throw error;
      }
      if (checked.page !== undefined) opts.screens.set(checked.ref.path, checked.page);
      return checked.ref;
    },
  };
}
