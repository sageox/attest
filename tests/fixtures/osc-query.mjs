// Feature detection exactly as OSC 7501 rev 0.4 describes it: send the query,
// then primary device attributes (CSI c), which every terminal answers. If
// the device attributes reply comes first, the terminal does not speak 7501.
process.stdin.setRawMode(true);
const STATES = ["idle", "working", "done", "blocked", "error"];
const KINDS = ["permission", "question", "auth"];
let received = "";
const verdict = (text) => {
  process.stdout.write(`OSC7501 ${text}\r\n`);
  process.exit(0);
};
process.stdout.write("\x1b]7501;?\x1b\\\x1b[c");
process.stdin.on("data", (data) => {
  received += data.toString("latin1");
  const osc = received.indexOf("\x1b]7501;");
  const attributes = received.indexOf("\x1b[?");
  if (osc === -1 && attributes === -1) return;
  if (osc === -1 || (attributes !== -1 && attributes < osc)) return verdict("UNSUPPORTED");
  const rest = received.slice(osc + "\x1b]7501;".length);
  const terminators = [rest.indexOf("\x07"), rest.indexOf("\x1b\\")].filter((at) => at >= 0);
  if (terminators.length === 0) return;
  const end = Math.min(...terminators);
  const [head, ...pairs] = rest.slice(0, end).split(":");
  const fields = Object.fromEntries(pairs.map((pair) => pair.split("=")));
  // A reply without a list means the full rev 0.4 list.
  const states = (fields.states ?? STATES.join(",")).split(",");
  const kinds = (fields.kinds ?? KINDS.join(",")).split(",");
  const ok =
    head === "?" &&
    STATES.every((state) => states.includes(state)) &&
    KINDS.every((kind) => kinds.includes(kind));
  verdict(ok ? `OK states=${states.join(",")} kinds=${kinds.join(",")}` : "BAD reply");
});
