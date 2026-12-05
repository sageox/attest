// A program with a child in its process group. The child ignores SIGHUP, so
// only a signal to the whole group (not the terminal hanging up) ends it; the
// pids are printed only once the child has installed that handler. With
// "ignore-term" the program itself ignores SIGTERM too, to prove the
// escalation to SIGKILL.
import { spawn } from "node:child_process";
if (process.argv[2] === "ignore-term") process.on("SIGTERM", () => undefined);
const child = spawn(
  process.execPath,
  [
    "-e",
    "process.on('SIGHUP', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)",
  ],
  { stdio: ["ignore", "pipe", "ignore"] },
);
process.stdin.setRawMode(true);
child.stdout.once("data", () => process.stdout.write(`pids ${process.pid} ${child.pid}\r\n`));
process.stdin.resume();
