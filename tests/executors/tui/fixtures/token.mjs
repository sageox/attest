// Prints the OSC 7577 token it was given and declares a resume command
// twice: once signed with that token, once with the token named in argv[2]
// (what a program could sign with if it had inherited the host's token).
import { createHash } from "node:crypto";
const token = process.env.OSC7577_TOKEN ?? "";
const declare = (key) => {
  const argv = [process.execPath, "token.mjs"].map((part) => Buffer.from(part).toString("base64"));
  const body = `pid=${process.pid}:time=${Math.floor(Date.now() / 1000)}:argv=${argv.join(",")}`;
  const mac = createHash("sha256").update(`${body}:${key}`).digest("hex");
  return `\x1b]7577;${body}:mac=${mac}\x07`;
};
process.stdin.setRawMode(true);
process.stdout.write(`token=${token}\r\n${declare(process.argv[2] ?? "none")}${declare(token)}`);
process.stdout.write("\x1b]7501;state=idle\x07");
process.stdin.resume();
