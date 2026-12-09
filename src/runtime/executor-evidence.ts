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

// Keys are masked too, unlike the network log's records: an executor's JSON
// is evidence, not data a machine reads back by field name, and a secret used
// as a key would otherwise be published verbatim.
function maskJson(
  value: unknown,
  redact: (text: string) => string,
  isSecretNumber: (value: number) => boolean,
): unknown {
  if (typeof value === "string") return redact(value);
  if (typeof value === "number") return isSecretNumber(value) ? SECRET_MARKER : value;
  if (Array.isArray(value)) return value.map((v) => maskJson(v, redact, isSecretNumber));
  if (value !== null && typeof value === "object") {
    // Null-prototype, so a `__proto__` key stays a key instead of hitting the
    // prototype setter and vanishing.
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value))
      out[redact(k)] = maskJson(v, redact, isSecretNumber);
    return out;
  }
  return value;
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
      const masked = maskJson(JSON.parse(raw), opts.redact, opts.isSecretNumber);
      return JSON.stringify(masked, null, indent);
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
