// Shows, as hex, every byte it has read since the last "|", so a test can
// check exactly what a key sent however the bytes were chunked. "m" turns on
// application cursor mode (DECCKM), as full-screen programs do.
process.stdin.setRawMode(true);
let seen = "";
const draw = (note = "") => process.stdout.write(`\r\x1b[Kread: ${seen}${note}`);
draw();
process.stdin.on("data", (data) => {
  for (const byte of data) {
    if (byte === 0x6d /* m */) {
      process.stdout.write("\x1b[?1h");
      seen = "";
      draw(" (application cursor)");
      continue;
    }
    if (byte === 0x7c /* | */) seen = "";
    else seen += byte.toString(16).padStart(2, "0");
    draw();
  }
});
