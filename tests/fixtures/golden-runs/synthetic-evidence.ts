/**
 * Synthetic captures the golden-run generator writes into a session's storage
 * before the pull. The dry-run web path emits EvidenceRefs with no bytes behind
 * them, and a real browser capture is neither byte-stable nor free of whatever
 * the product under test displays.
 */

// Default for a caller with no clock. The generator passes each class's own
// pinned instant so a capture never claims a time outside its run.
export const SYNTHETIC_CAPTURE_ISO = "2026-08-26T09:00:00.000Z";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Buffer): number {
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function pngChunk(type: string, body: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

// One stored (uncompressed) deflate block, written by hand: a compressor's
// output can change with the Node version, and the committed bytes must not.
function zlibStored(raw: Buffer): Buffer {
  const header = Buffer.from([0x78, 0x01]); // CM=deflate, CINFO=7, FLEVEL=fastest
  const block = Buffer.alloc(5);
  block.writeUInt8(0x01, 0); // BFINAL=1, BTYPE=00 (stored)
  block.writeUInt16LE(raw.length, 1);
  block.writeUInt16LE(~raw.length & 0xffff, 3);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(adler32(raw));
  return Buffer.concat([header, block, raw, checksum]);
}

// Has to be a valid PNG: the report's inliner checks the signature before it
// embeds anything.
export function syntheticPng(): Buffer {
  const size = 8;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(0, 9); // color type: grayscale
  ihdr.writeUInt8(0, 10); // compression: deflate
  ihdr.writeUInt8(0, 11); // filter: adaptive
  ihdr.writeUInt8(0, 12); // interlace: none

  const rows: Buffer[] = [];
  for (let y = 0; y < size; y += 1) {
    const row = Buffer.alloc(size + 1);
    row.writeUInt8(0, 0); // filter type 0 (None) — no inter-row prediction
    for (let x = 0; x < size; x += 1) {
      row.writeUInt8((x + y) % 2 === 0 ? 0xf0 : 0x30, x + 1);
    }
    rows.push(row);
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlibStored(Buffer.concat(rows))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function syntheticDomHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <title>Placeholder Storefront — Cart</title>
  </head>
  <body>
    <header><h1>Placeholder Storefront</h1></header>
    <main>
      <section id="cart" data-item-count="1">
        <h2>Your cart</h2>
        <ul>
          <li data-sku="sku-1001">Widget · 1</li>
        </ul>
      </section>
      <!-- The checkout control the failing act went looking for is
           deliberately absent: this is the DOM of the failure. -->
      <section id="checkout" hidden></section>
    </main>
  </body>
</html>
`;
}

// Uses the guest's console line shape (`formatConsoleLine`,
// src/backends/shuru/guest/stagehand-launch.ts) so the report's console panel
// parses it like a real capture.
export function syntheticConsoleLog(at: string = SYNTHETIC_CAPTURE_ISO): string {
  return [
    "[attest: 4 earlier console line(s) dropped by the ring buffer]",
    `[${at}] log https://storefront.example/app.js:12: cart hydrated with 1 item`,
    `[${at}] warning https://storefront.example/app.js:48: checkout flag is off for this build`,
    `[${at}] error https://storefront.example/app.js:91: Uncaught TypeError: cannot read properties of null (reading 'click')`,
    "",
  ].join("\n");
}

// Has the shape `logFilePath` mints (src/runtime/subproc.ts) so the daemon lists
// it as a subprocess transcript. The instant in the name is the executor-error
// class's pinned clock; the generator refuses the decoration if they differ.
export const SYNTHETIC_SUBPROC_LOG_PATH =
  "subproc/2026-08-26T12-00-00-000Z-000001-orders-submit.log";

// `writeLogFile`'s on-disk shape (src/runtime/subproc.ts), which the report's
// subproc panel parses.
export function syntheticSubprocLog(): string {
  return [
    "# subproc invocation",
    "tag: orders-submit",
    "command: node ./tools/enqueue-order.mjs --sku sku-1001",
    "cwd: /workspace/attest-golden-runs",
    "env_keys: ATTEST_SESSION_ID, PATH",
    "exit_code: 3",
    "timed_out: false",
    "duration_ms: 1240",
    "",
    "--- stdout ---",
    "enqueue: reading order ord-1001 (sku-1001)",
    "enqueue: connecting to queue at amqp://queue.invalid:5672",
    "--- stderr ---",
    "warn: queue handshake retried once",
    "error: the queue connection is gone",
    "",
  ].join("\n");
}

// The guest's record shape (src/backends/shuru/guest/network-capture.ts): the
// coverage marker first, then one record per request.
export function syntheticNetworkJsonl(at: string = SYNTHETIC_CAPTURE_ISO): string {
  const records: unknown[] = [
    {
      kind: "coverage",
      mainEnable: "confirmed",
      mainSpansPresent: true,
      childTargetsSeen: 0,
      childTargetsSubscribed: 0,
      childTargetsWithSpans: 0,
      note: "synthetic capture written by the Attest golden-run fixture generator (no browser ran); the requests below are invented, and no third-party frame was observed because there was none",
    },
    {
      ts: at,
      requestId: "fixture-1",
      method: "GET",
      url: "https://storefront.example/",
      resourceType: "Document",
      status: 200,
      statusText: "OK",
      durationMs: 42,
      outcome: "complete",
    },
    {
      ts: at,
      requestId: "fixture-2",
      method: "GET",
      url: "https://storefront.example/api/cart",
      resourceType: "XHR",
      status: 200,
      statusText: "OK",
      durationMs: 17,
      outcome: "complete",
    },
    {
      ts: at,
      requestId: "fixture-3",
      method: "POST",
      url: "https://storefront.example/api/checkout",
      resourceType: "XHR",
      postDataLength: 84,
      status: 503,
      statusText: "Service Unavailable",
      durationMs: 61,
      outcome: "complete",
    },
    {
      ts: at,
      requestId: "fixture-4",
      method: "GET",
      url: "https://cdn.example/checkout-widget.js",
      resourceType: "Script",
      failed: true,
      errorText: "net::ERR_CONNECTION_REFUSED",
      durationMs: 8,
      outcome: "failed",
    },
  ];
  return `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
}
