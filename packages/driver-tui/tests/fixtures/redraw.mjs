// A full-screen program: alternate screen, absolute cursor moves, partial
// overwrites and an erase to end of line. It reports `idle` once drawn, so a
// test can wait for the finished frame instead of guessing when it is done.
process.stdin.setRawMode(true);
process.stdout.write(
  [
    "\x1b[?1049h\x1b[2J\x1b[H",
    "\x1b[2;3HStatus: pending",
    "\x1b[4;3H[ ] build",
    "\x1b[5;3H[ ] test suite",
    "\x1b[2;11Hrunning",
    "\x1b[4;4Hx",
    "\x1b[5;3H[x] tests\x1b[K",
    "\x1b[7;1HPress q to quit",
    "\x1b[7;16H",
    "\x1b]7501;state=idle\x07",
  ].join(""),
);
process.stdin.on("data", (data) => {
  if (data.toString() === "q") {
    process.stdout.write("\x1b[?1049lbye from the main screen\r\n");
    process.exit(0);
  }
});
