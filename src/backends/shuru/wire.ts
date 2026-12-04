/**
 * Strict parsing of guest-controlled payloads at the host boundary. The
 * schemas live here, not beside the interfaces in `protocol.ts`, because that
 * module is mounted into the guest and must stay dependency-free.
 */

import { diagnosticSchema } from "../../contracts/diagnostic.js";

import { z } from "zod";

import { AttestError, offense } from "../../app/errors.js";
import { verbIdSchema } from "../../contracts/run-spec.js";
import { type RuntimeEnvelope, parseRuntimeEnvelope } from "../../contracts/runtime-envelope.js";
import type { DaemonArtifact, ScreencastFrame } from "../../runtime/daemon.js";
import { SCREENCAST_FRAME_EVENT, type SessionHello } from "./protocol.js";
import { MAX_ARTIFACT_BYTES } from "./transport.js";

export const MALFORMED_HELLO_CODE = "attest.backend.shuru.malformed-handshake";
export const MALFORMED_ARTIFACTS_CODE = "attest.backend.shuru.malformed-artifacts";
export const MALFORMED_INVOKE_CODE = "attest.backend.shuru.malformed-invoke";

const verbInventoryEntrySchema = z.strictObject({
  surface: z.string(),
  module: z.string(),
  verb: z.string(),
});

/**
 * Strict: the host stores this for the whole session, and an unexpected key
 * is drift the protocol version should have announced.
 */
export const sessionHelloSchema = z.strictObject({
  protocolVersion: z.number().int(),
  sessionId: z.string(),
  proof: z.string(),
  inventory: z.array(verbInventoryEntrySchema),
  executorCount: z.number().int().nonnegative(),
  verbCount: z.number().int().nonnegative(),
  baseRelease: z.string().nullable(),
  browser: z.strictObject({ mode: z.literal("real") }).optional(),
});

const artifactDescriptorSchema = z.strictObject({
  id: z.string(),
  kind: z.string(),
  name: z.string(),
  bytes: z.number().int().nonnegative().max(MAX_ARTIFACT_BYTES),
});

export const artifactsResponseSchema = z.strictObject({
  artifacts: z.array(artifactDescriptorSchema),
});

/** Compile-time check that the schemas and the `protocol.ts` interfaces agree. */
type MutuallyAssignable<A extends B, B extends C, C = A> = true;
type _HelloMatchesProtocol = MutuallyAssignable<z.infer<typeof sessionHelloSchema>, SessionHello>;
type _ArtifactMatchesDaemon = MutuallyAssignable<
  z.infer<typeof artifactDescriptorSchema>,
  DaemonArtifact
>;

/**
 * Read without judging the rest of the shape: a guest on another revision
 * answers with unknown fields, and a version mismatch is a more actionable
 * refusal than "malformed handshake". Run this before the strict parse.
 */
export function readProtocolVersion(payload: unknown): number | undefined {
  const parsed = z.object({ protocolVersion: z.number().int() }).safeParse(payload);
  return parsed.success ? parsed.data.protocolVersion : undefined;
}

export function parseSessionHello(payload: unknown, sessionId: string): SessionHello {
  const parsed = sessionHelloSchema.safeParse(payload);
  if (!parsed.success) {
    throw AttestError.of(
      offense(
        MALFORMED_HELLO_CODE,
        `the session daemon's handshake does not satisfy the wire contract: ${formatIssues(parsed.error)}. The session image carries an Attest runtime this build cannot speak to; rebuild your checkpoint on the attest-base this build ships.`,
        sessionId,
      ),
    );
  }
  return parsed.data;
}

export function parseArtifactsResponse(payload: unknown, sessionId: string): DaemonArtifact[] {
  const parsed = artifactsResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw AttestError.of(
      offense(
        MALFORMED_ARTIFACTS_CODE,
        `the session daemon's artifact listing does not satisfy the wire contract: ${formatIssues(parsed.error)}. Evidence from this session cannot be trusted; the run is refused rather than reported against a listing of unknown shape.`,
        sessionId,
      ),
    );
  }
  return parsed.data.artifacts;
}

/**
 * Judges only the frame around the envelope, so a private export cannot
 * arrive under a name that fails the export-key grammar.
 */
const invokeResponseSchema = z.strictObject({
  envelope: z.unknown(),
  privateExports: z.record(verbIdSchema, z.string().min(1)).optional(),
});

export function parseInvokeResponse(
  payload: unknown,
  sessionId: string,
): { envelope: RuntimeEnvelope; privateExports?: Record<string, string> } {
  const parsed = invokeResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw AttestError.of(
      offense(
        MALFORMED_INVOKE_CODE,
        `the session daemon's invoke answer does not satisfy the wire contract: ${formatIssues(parsed.error)}`,
        sessionId,
      ),
    );
  }
  return {
    envelope: parseRuntimeEnvelope(parsed.data.envelope),
    ...(parsed.data.privateExports !== undefined
      ? { privateExports: parsed.data.privateExports }
      : {}),
  };
}

/**
 * True for a malformed handshake or artifact listing. Callers that tolerate a
 * connection failure use it to avoid swallowing a contract violation.
 */
export function isWireContractError(thrown: unknown): boolean {
  return (
    thrown instanceof AttestError &&
    thrown.diagnostics.some(
      (d) => d.code === MALFORMED_HELLO_CODE || d.code === MALFORMED_ARTIFACTS_CODE,
    )
  );
}

/**
 * Cap on one frame's base64 payload, in characters. A real frame is about
 * 40 KB. The cap bounds host memory: the multiplexer's per-viewer backlog is
 * a frame count (`MAX_QUEUED_FRAMES`, `dashboard/screencast.ts`).
 */
export const MAX_FRAME_DATA_CHARS = 1024 * 1024;

/** `data` is the only field a misbehaving guest can grow; an oversized frame is dropped. */
export const screencastFrameSchema = z.strictObject({
  ts: z.string(),
  seq: z.number().int().nonnegative(),
  data: z.string().max(MAX_FRAME_DATA_CHARS),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
});

type _FrameMatchesDaemon = MutuallyAssignable<
  z.infer<typeof screencastFrameSchema>,
  ScreencastFrame
>;

interface ParsedSseBlock {
  event?: string;
  data: string;
}

/**
 * Cap on the decoder's pending buffer, in characters: the largest frame the
 * schema accepts plus room for the SSE envelope.
 */
export const MAX_SSE_EVENT_CHARS = MAX_FRAME_DATA_CHARS + 64 * 1024;

/** Test seam only — production callers take the default ceiling. */
export interface SseDecoderOptions {
  maxEventChars?: number;
}

/**
 * Incremental SSE decoder: `push` returns the complete events and retains the
 * partial tail. The tail is bounded because the guest controls the stream:
 * past the cap it is discarded and decoding resumes after the next blank line.
 */
export function createSseDecoder(options: SseDecoderOptions = {}): {
  push(chunk: string): ParsedSseBlock[];
} {
  const maxEventChars = options.maxEventChars ?? MAX_SSE_EVENT_CHARS;
  // Held as the pieces it arrived in. The guest picks the read size, and one
  // string grown and rescanned per read is quadratic work on one-byte reads.
  let pending: string[] = [];
  let pendingChars = 0;
  // The rest of an oversized event is still arriving and must not be parsed
  // as an event.
  let resyncing = false;
  return {
    push(chunk: string): ParsedSseBlock[] {
      const out: ParsedSseBlock[] = [];
      if (chunk === "") return out;
      // Only the new piece can complete a separator, or the boundary it shares
      // with the previous piece.
      const straddles = chunk.startsWith("\n") && (pending.at(-1)?.endsWith("\n") ?? false);
      if (!straddles && !chunk.includes("\n\n")) {
        pending.push(chunk);
        pendingChars += chunk.length;
        if (pendingChars > maxEventChars) discardPending();
        return out;
      }
      let buffer = pending.join("") + chunk;
      pending = [];
      pendingChars = 0;
      for (;;) {
        const sep = buffer.indexOf("\n\n");
        if (sep === -1) break;
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        if (resyncing) {
          // The tail of the oversized event: a fragment, not an event.
          resyncing = false;
          continue;
        }
        const parsed = parseSseBlock(block);
        if (parsed !== null) out.push(parsed);
      }
      if (buffer !== "") {
        pending.push(buffer);
        pendingChars = buffer.length;
      }
      if (pendingChars > maxEventChars) discardPending();
      return out;
    },
  };

  function discardPending(): void {
    resyncing = true;
    // A trailing newline is kept: the separator can straddle the discard, and
    // dropping it would swallow the very boundary the resync waits for.
    const keepNewline = pending.at(-1)?.endsWith("\n") ?? false;
    pending = keepNewline ? ["\n"] : [];
    pendingChars = pending.length;
  }
}

function parseSseBlock(block: string): ParsedSseBlock | null {
  let event: string | undefined;
  let data = "";
  for (const rawLine of block.split("\n")) {
    // Tolerate CRLF from an intermediary that rewrites line endings.
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith(":")) continue; // comment / heartbeat
    if (line.startsWith("event: ")) {
      event = line.slice(7);
    } else if (line.startsWith("data: ")) {
      // Per SSE, multi-line data joins with newlines. Our frames are one line.
      data += (data ? "\n" : "") + line.slice(6);
    }
  }
  if (data === "") return null;
  return event !== undefined ? { event, data } : { data };
}

/**
 * Malformed frames are dropped, not raised: nothing is derived from a frame,
 * and raising would take down the live view. Returns when the body ends; the
 * caller decides whether to reopen.
 */
export async function* readScreencastFrames(
  body: AsyncIterable<Uint8Array>,
): AsyncGenerator<ScreencastFrame> {
  const decoder = new TextDecoder();
  const sse = createSseDecoder();
  for await (const chunk of body) {
    // `stream: true` so a multi-byte character split across two reads is not
    // decoded into replacement characters mid-frame.
    for (const block of sse.push(decoder.decode(chunk, { stream: true }))) {
      if (block.event !== SCREENCAST_FRAME_EVENT) continue;
      let payload: unknown;
      try {
        payload = JSON.parse(block.data);
      } catch {
        continue;
      }
      const parsed = screencastFrameSchema.safeParse(payload);
      if (parsed.success) yield parsed.data;
    }
  }
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}

export const prepareForCollectionResponseSchema = z.strictObject({
  diagnostics: z.array(diagnosticSchema),
});
