// A one-line prompt in raw mode, as interactive CLIs draw them: it redraws
// its own line on every key, handles Backspace, and answers Enter.
process.stdin.setRawMode(true);
let name = "";
const draw = () => process.stdout.write(`\r\x1b[KProject name: ${name}`);
draw();
process.stdin.on("data", (data) => {
  for (const key of data.toString("utf8")) {
    if (key === "\r") {
      process.stdout.write(`\r\nCreated ${name}\r\n`);
      process.exit(0);
    } else if (key === "\x7f") name = name.slice(0, -1);
    else if (key >= " ") name += key;
  }
  draw();
});
