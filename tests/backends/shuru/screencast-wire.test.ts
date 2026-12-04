/**
 * Unlike every other route, the screencast stream is read incrementally and a
 * malformed frame is dropped, not refused: it is one image nothing is derived
 * from, and raising would end a live view.
 */

import { describe, expect, it } from "vitest";

import {
  SCREENCAST_FRAME_EVENT,
  screencastFrameEvent,
} from "../../../src/backends/shuru/protocol.js";
import {
  MAX_FRAME_DATA_CHARS,
  MAX_SSE_EVENT_CHARS,
  createSseDecoder,
  readScreencastFrames,
} from "../../../src/backends/shuru/wire.js";
import type { ScreencastFrame } from "../../../src/runtime/daemon.js";

function frame(seq: number, data = `payload-${seq}`): ScreencastFrame {
  return { ts: "2026-08-26T00:00:00.000Z", seq, data, width: 1280, height: 720 };
}

function guestBody(chunks: string[]): AsyncIterable<Uint8Array> {
  const encoder = new TextEncoder();
  return {
    async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
      for (const chunk of chunks) yield encoder.encode(chunk);
    },
  };
}

async function collect(chunks: string[]): Promise<ScreencastFrame[]> {
  const out: ScreencastFrame[] = [];
  for await (const f of readScreencastFrames(guestBody(chunks))) out.push(f);
  return out;
}

describe("the guest's frame formatter and the host's frame reader are one contract", () => {
  it("roundTripsEveryFrameTheGuestWritesBackThroughTheHostsReader", async () => {
    // The guest's formatter feeds the host's parser directly, so the event name
    // and the frame shape cannot drift apart.
    const sent = [frame(0), frame(1), frame(2)];
    const wire = sent.map(screencastFrameEvent).join("");
    expect(wire).toContain(`event: ${SCREENCAST_FRAME_EVENT}\n`);
    await expect(collect([wire])).resolves.toEqual(sent);
  });

  it("keepsABase64BodyByteExactAcrossTheWire", async () => {
    const body = "R0lGODlhAQABAIAAAP+/AP///yH5BAEAAAEALAAAAAABAAEAAAICTAEAOw==";
    const [got] = await collect([screencastFrameEvent(frame(0, body))]);
    expect(got?.data).toBe(body);
  });
});

describe("the host reads the frame stream incrementally", () => {
  it("deliversAFrameSplitAcrossNetworkReadsOnceAndWhole", async () => {
    const text = screencastFrameEvent(frame(0, "split-me"));
    for (let cut = 1; cut < text.length; cut++) {
      const got = await collect([text.slice(0, cut), text.slice(cut)]);
      expect(got, `split at ${cut}`).toEqual([frame(0, "split-me")]);
    }
  });

  it("deliversAFrameDribbledOutOneByteAtATime", async () => {
    const text = screencastFrameEvent(frame(4, "dribble"));
    await expect(collect([...text])).resolves.toEqual([frame(4, "dribble")]);
  });

  it("neverEmitsAPartialTrailingEvent", async () => {
    const text = screencastFrameEvent(frame(0));
    await expect(collect([text, text.slice(0, text.length - 5)])).resolves.toEqual([frame(0)]);
  });

  it("doesNotCorruptAMultiByteCharacterSplitAcrossReads", async () => {
    // Relies on `stream: true` on the decoder; without it the half-character at
    // the chunk edge becomes U+FFFD and the JSON stops parsing.
    const text = screencastFrameEvent(frame(0, "café — ☕"));
    const bytes = new TextEncoder().encode(text);
    const mid = Math.floor(bytes.length / 2);
    const body: AsyncIterable<Uint8Array> = {
      async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
        yield bytes.slice(0, mid);
        yield bytes.slice(mid);
      },
    };
    const out: ScreencastFrame[] = [];
    for await (const f of readScreencastFrames(body)) out.push(f);
    expect(out).toEqual([frame(0, "café — ☕")]);
  });

  it("returnsWhenTheGuestsBodyEnds", async () => {
    await expect(collect([])).resolves.toEqual([]);
  });
});

describe("the host drops a bad frame instead of refusing the stream", () => {
  it("skipsMalformedJsonAndKeepsGoing", async () => {
    const got = await collect([
      screencastFrameEvent(frame(0)),
      `event: ${SCREENCAST_FRAME_EVENT}\ndata: {not json\n\n`,
      screencastFrameEvent(frame(1)),
    ]);
    expect(got.map((f) => f.seq)).toEqual([0, 1]);
  });

  it("skipsAFrameThatViolatesTheContractIncludingAnUnexpectedKey", async () => {
    const bad = [
      { ...frame(9), seq: "nine" }, // wrong type
      { ts: "2026-08-26T00:00:00.000Z", seq: 9 }, // missing data/width/height
      { ...frame(9), extra: true }, // strict: drift the version should announce
      { ...frame(9), seq: -1 }, // a sequence number cannot be negative
      "not an object",
      null,
    ];
    const got = await collect([
      screencastFrameEvent(frame(0)),
      ...bad.map((b) => `event: ${SCREENCAST_FRAME_EVENT}\ndata: ${JSON.stringify(b)}\n\n`),
      screencastFrameEvent(frame(1)),
    ]);
    expect(got.map((f) => f.seq)).toEqual([0, 1]);
  });

  it("ignoresHeartbeatsAndEventNamesItDoesNotServe", async () => {
    const got = await collect([
      ":heartbeat\n\n",
      `event: status\ndata: ${JSON.stringify({ state: "warming" })}\n\n`,
      `data: ${JSON.stringify(frame(99))}\n\n`,
      screencastFrameEvent(frame(0)),
    ]);
    expect(got).toEqual([frame(0)]);
  });
});

describe("the SSE decoder", () => {
  it("holdsThePartialTailAndReleasesEachEventExactlyOnce", () => {
    const decoder = createSseDecoder();
    expect(decoder.push('event: frame\ndata: {"a":1}')).toEqual([]);
    expect(decoder.push('\n\nevent: frame\ndata: {"a":2}\n')).toEqual([
      { event: "frame", data: '{"a":1}' },
    ]);
    expect(decoder.push("\n")).toEqual([{ event: "frame", data: '{"a":2}' }]);
    expect(decoder.push("")).toEqual([]);
  });

  it("toleratesCrlfSoAnIntermediaryRewritingLineEndingsDoesNotBlankThePane", () => {
    const decoder = createSseDecoder();
    expect(decoder.push('event: frame\r\ndata: {"a":1}\r\n\n')).toEqual([
      { event: "frame", data: '{"a":1}' },
    ]);
  });
});

describe("the host bounds what a misbehaving guest can make it hold", () => {
  it("dropsAnEventThatNeverTerminatesInsteadOfGrowingWithIt", () => {
    const decoder = createSseDecoder({ maxEventChars: 256 });
    const runOn = "x".repeat(1024);
    for (let i = 0; i < 64; i++) {
      expect(decoder.push(i === 0 ? `event: frame\ndata: ${runOn}` : runOn)).toEqual([]);
    }
    expect(decoder.push(`\n\n${screencastFrameEvent(frame(7))}`)).toEqual([
      { event: SCREENCAST_FRAME_EVENT, data: JSON.stringify(frame(7)) },
    ]);
  });

  it("resyncsOnAnEventBoundaryThatStraddlesTheDiscard", () => {
    // The blank line that ends the runaway arrives in two pieces, either side of
    // the buffer being thrown away. The decoder keeps the trailing newline so
    // the resync still sees that boundary.
    const decoder = createSseDecoder({ maxEventChars: 16 });
    expect(decoder.push(`event: frame\ndata: ${"y".repeat(64)}\n`)).toEqual([]);
    expect(decoder.push(`\n${screencastFrameEvent(frame(3))}`)).toEqual([
      { event: SCREENCAST_FRAME_EVENT, data: JSON.stringify(frame(3)) },
    ]);
  });

  it("scansAnEventDrippedOneByteAtATimeOnlyALinearNumberOfTimes", () => {
    // The guest chooses the read size, so a decoder that searches the whole
    // pending event on each read does quadratic work on a drip. Work is measured
    // as characters the separator searches examine, which is deterministic:
    // about n²/2 for a quadratic decoder, a small multiple of n for a linear one.
    const decoder = createSseDecoder();
    const payload = "z".repeat(64 * 1024);
    const input = `event: frame\ndata: ${payload}`;
    const scanned = countSearchedChars(() => {
      for (const ch of input) {
        if (decoder.push(ch).length > 0) throw new Error("emitted before the separator");
      }
    });
    expect(scanned).toBeLessThanOrEqual(4 * input.length);
    expect(decoder.push("\n\n")).toEqual([{ event: "frame", data: payload }]);
  });

  it("dropsAFrameWhoseImageIsLargerThanAnyBrowserWouldSend", async () => {
    expect(MAX_FRAME_DATA_CHARS).toBeLessThan(MAX_SSE_EVENT_CHARS);
    const oversized = { ...frame(9), data: "z".repeat(MAX_FRAME_DATA_CHARS + 1) };
    const got = await collect([
      screencastFrameEvent(frame(0)),
      `event: ${SCREENCAST_FRAME_EVENT}\ndata: ${JSON.stringify(oversized)}\n\n`,
      screencastFrameEvent(frame(1)),
    ]);
    expect(got.map((f) => f.seq)).toEqual([0, 1]);
  });

  it("stillCarriesAFrameAtTheCeilingSoNoRealBrowserIsRefused", async () => {
    // A 1280×720 JPEG at quality 60 is about 40 KB of base64, and the limit is
    // about 25× that. A frame exactly at the limit must survive.
    const big = { ...frame(2), data: "q".repeat(MAX_FRAME_DATA_CHARS) };
    await expect(collect([screencastFrameEvent(big)])).resolves.toEqual([big]);
  });
});

/**
 * Patched by hand rather than spied: a spy would also record the arguments of
 * hundreds of thousands of calls.
 */
function countSearchedChars(run: () => void): number {
  const { indexOf, includes } = String.prototype;
  let scanned = 0;
  String.prototype.indexOf = function (this: string, search: string, from?: number) {
    scanned += Math.max(0, this.length - (from ?? 0));
    return indexOf.call(this, search, from);
  };
  String.prototype.includes = function (this: string, search: string, from?: number) {
    scanned += Math.max(0, this.length - (from ?? 0));
    return includes.call(this, search, from);
  };
  try {
    run();
  } finally {
    String.prototype.indexOf = indexOf;
    String.prototype.includes = includes;
  }
  return scanned;
}
