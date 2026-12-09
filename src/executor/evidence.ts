/**
 * The evidence an executor writes itself (ADR-008 D2): files it attaches to
 * its actions, served from its own channel `x/<executor-id>/` and masked with
 * the session's whole secret set as they are written. Pure: the daemon's
 * writer (src/runtime/executor-evidence.ts) and the non-landing writer test
 * fakes get both refuse exactly what this module refuses.
 */

import type { EvidenceRef } from "../contracts/diagnostic.js";
import type { SubActionPage } from "../contracts/runtime-envelope.js";

/**
 * Core owns the media types, because it must pick a mask for each: pixels are
 * never masked, `txt`/`log` are masked as text, and `json`/`jsonl` per string
 * leaf, key and secret-valued number, so the result still parses.
 */
export const EXECUTOR_EVIDENCE_FORMATS = [
  "png",
  "jpg",
  "webp",
  "txt",
  "log",
  "json",
  "jsonl",
] as const;

export type ExecutorEvidenceFormat = (typeof EXECUTOR_EVIDENCE_FORMATS)[number];

const PIXEL_FORMATS: ReadonlySet<string> = new Set(["png", "jpg", "webp"]);

/** A screen of a native app or desktop, placed in `screens.json` by `name`. */
export interface NativeScreen {
  kind: "native";
  /**
   * A stable screen identifier (`omarchy-menu`), never user data: every
   * capture of one screen, across runs and personas, shares it. It becomes
   * the route `/<name>`.
   */
  name: string;
  /** The window or screen title; masked like a label. */
  title?: string;
}

export interface ExecutorEvidenceOptions {
  /** Shown beside the evidence in the report; masked on its way there. */
  label?: string;
  /** Places a `png` in the published run map. Only a `png` may carry one. */
  screen?: NativeScreen;
}

/**
 * Writes one file of the executor's own evidence and returns the ref to put
 * in `ExecutorOutcome.evidence`. Resolves `undefined` when nothing landed: the
 * diagnostics kill switch is on, the payload is empty, or the session has no
 * evidence directory. Throws for a write the contract refuses (a name that is
 * not a slug, a name already written, bytes that are not the declared image
 * format). The writer never hands out a path to write through.
 */
export interface ExecutorEvidenceWriter {
  write(
    /** Lowercase slug (`001-omarchy-menu`), unique within the session. */
    name: string,
    /** Bytes for an image; text or UTF-8 bytes for a text format. */
    payload: Uint8Array | string,
    /** Also the file's extension. */
    format: ExecutorEvidenceFormat,
    options?: ExecutorEvidenceOptions,
  ): Promise<EvidenceRef | undefined>;
}

/**
 * Adds values the executor minted (a session token, a one-time code) to the
 * session's mask, as the built-in executors do: from then on every masked
 * output of the session hides them, this executor's and every other's.
 * Learn only credentials: each value is masked wherever it appears. Throws
 * when the session's registry is full, before anything could echo the value.
 */
export interface SessionSecretMask {
  learn(values: readonly string[]): void;
}

// Digits may lead, so a sequence prefix (`001-…`) orders files in the channel.
const EVIDENCE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Long enough for a sequence and a description, short enough that a path
// segment never nears a filesystem limit.
const MAX_NAME_LENGTH = 64;

/**
 * The cap on one file. The Shuru wire refuses a whole listing that names a
 * file over 64 MiB, which would refuse the run's evidence; 32 MiB is also the
 * most the published run map reads of one image.
 */
export const MAX_EXECUTOR_EVIDENCE_BYTES = 32 * 1024 * 1024;

export function isExecutorEvidenceName(name: string): boolean {
  return name.length <= MAX_NAME_LENGTH && EVIDENCE_NAME.test(name);
}

/** What the writer may list: `<name>.<format>`, nothing else. */
export function isExecutorEvidenceFileName(fileName: string): boolean {
  const dot = fileName.lastIndexOf(".");
  return (
    dot > 0 &&
    isExecutorEvidenceName(fileName.slice(0, dot)) &&
    (EXECUTOR_EVIDENCE_FORMATS as readonly string[]).includes(fileName.slice(dot + 1))
  );
}

export function isPixelFormat(format: ExecutorEvidenceFormat): boolean {
  return PIXEL_FORMATS.has(format);
}

/** Width and height from a PNG's IHDR, or undefined for bytes that are not a PNG. */
function pngSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || PNG.some((byte, i) => bytes[i] !== byte)) return undefined;
  if (String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

function isImage(bytes: Uint8Array, format: ExecutorEvidenceFormat): boolean {
  if (format === "png") return pngSize(bytes) !== undefined;
  if (format === "jpg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return (
    String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP"
  );
}

/** A write the contract accepts, with what the ref and the run map need. */
export interface CheckedEvidenceWrite {
  fileName: string;
  ref: EvidenceRef;
  /** Present iff the write carries a native screen. */
  page?: SubActionPage;
}

/**
 * Throws, naming the rule, for a write the contract refuses. An image must be
 * the format it claims: a `.png` is never masked, so text written as one
 * would leave the session unmasked.
 */
export function checkExecutorEvidenceWrite(
  executorId: string,
  name: string,
  payload: Uint8Array | string,
  format: ExecutorEvidenceFormat,
  options: ExecutorEvidenceOptions = {},
): CheckedEvidenceWrite {
  const refuse = (why: string): never => {
    throw new Error(`evidence ${JSON.stringify(name)} was refused: ${why}`);
  };
  if (typeof name !== "string" || !isExecutorEvidenceName(name))
    refuse(
      `the name must be a lowercase slug of letters, digits and single dashes, at most ${MAX_NAME_LENGTH} characters`,
    );
  if (!(EXECUTOR_EVIDENCE_FORMATS as readonly string[]).includes(format))
    refuse(`format must be one of ${EXECUTOR_EVIDENCE_FORMATS.join(", ")}`);
  if (typeof payload !== "string" && !(payload instanceof Uint8Array))
    refuse("the payload must be a string or a Uint8Array");
  if (payload.length > MAX_EXECUTOR_EVIDENCE_BYTES)
    refuse(`the payload is over the ${MAX_EXECUTOR_EVIDENCE_BYTES}-byte cap`);
  if (isPixelFormat(format) && typeof payload === "string")
    refuse(`a ${format} payload must be bytes, not text`);
  if (isPixelFormat(format) && payload.length > 0 && !isImage(payload as Uint8Array, format))
    refuse(`the bytes are not a ${format} image`);
  const fileName = `${name}.${format}`;
  const ref: EvidenceRef = {
    // The report draws a `screenshot` as an image, and only a PNG.
    kind: format === "png" ? "screenshot" : format,
    path: `x/${executorId}/${fileName}`,
    ...(options.label !== undefined && options.label.length > 0 ? { label: options.label } : {}),
  };
  const screen = options.screen;
  if (screen === undefined) return { fileName, ref };
  if (screen.kind !== "native") refuse('screen.kind must be "native"');
  if (format !== "png") refuse("only a png can carry a screen: the run map hashes PNG pixels");
  if (typeof screen.name !== "string" || !isExecutorEvidenceName(screen.name))
    refuse("screen.name must be a lowercase slug, like a name");
  if (screen.title !== undefined && typeof screen.title !== "string")
    refuse("screen.title must be a string");
  const viewport = payload.length === 0 ? undefined : pngSize(payload as Uint8Array);
  return {
    fileName,
    ref,
    ...(viewport === undefined
      ? {}
      : {
          page: {
            surface: "native",
            route: `/${screen.name}`,
            title: screen.title ?? "",
            viewport,
            // Facts a native screen has no source for: an outline hash and an
            // alert region are web page facts.
            alert: false,
            structHash: "",
          },
        }),
  };
}

/**
 * For a session with no evidence directory (test fakes): refuses what the
 * daemon's writer refuses, and lands nothing.
 */
export function createUnlandedEvidenceWriter(): ExecutorEvidenceWriter {
  return {
    async write(name, payload, format, options) {
      checkExecutorEvidenceWrite("unlanded", name, payload, format, options);
      return undefined;
    },
  };
}
