// Prints its terminal size at start and after every SIGWINCH.
process.stdin.setRawMode(true);
const show = () =>
  process.stdout.write(`\r\x1b[Ksize=${process.stdout.columns}x${process.stdout.rows}`);
process.stdout.on("resize", show);
show();
process.stdin.resume();
