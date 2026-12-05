// Redraws a counter as fast as the terminal takes it, then settles on a
// final frame. A screen that is "stable" must be the final frame.
let frame = 0;
const next = () => {
  frame += 1;
  if (frame > 3000) {
    process.stdout.write("\r\x1b[KDONE\r\n");
    process.stdin.setRawMode(true);
    process.stdin.resume();
    return;
  }
  process.stdout.write(`\r\x1b[Kframe ${frame}`, next);
};
next();
