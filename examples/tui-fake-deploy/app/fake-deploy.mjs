// A tiny deploy tool with a full-screen TUI: it shows a plan, asks for
// approval, then deploys. It reports its state over OSC 7501 the way a real
// agent CLI does, and answers nothing over the network.
const target = process.argv[2] ?? "staging";
const steps = ["Build image", "Push image", "Roll out", "Health check"];
const out = (text) => process.stdout.write(text);
const report = (pairs) => out(`\x1b]7501;${pairs}:app=fake-deploy\x07`);
const base64 = (text) => Buffer.from(text).toString("base64");

function frame(lines) {
  out("\x1b[2J\x1b[H");
  out(`\x1b[1mfake-deploy\x1b[0m  target: ${target}\r\n\r\n`);
  out(lines.join("\r\n"));
}

const plan = () =>
  frame([...steps.map((step) => `  [ ] ${step}`), "", `Deploy to ${target}? [y/N] `]);

process.stdin.setRawMode(true);
out("\x1b[?1049h\x1b]2;fake-deploy\x07");
plan();
report(`state=blocked:kind=permission:msg=${base64(`Approve the deploy to ${target}`)}`);

let deploying = false;
process.stdin.on("data", (data) => {
  const key = data.toString();
  if (key === "q" || key === "\x03") {
    out("\x1b[?1049l");
    process.exit(0);
  }
  if (deploying || key !== "y") return;
  deploying = true;
  let done = 0;
  const tick = () => {
    frame([
      ...steps.map(
        (step, index) => `  [${index < done ? "x" : index === done ? ">" : " "}] ${step}`,
      ),
      "",
      done < steps.length ? "Deploying..." : `Deployed to ${target}.`,
    ]);
    if (done < steps.length) {
      report(`state=working:progress=${Math.round((done / steps.length) * 100)}`);
      done += 1;
      // setImmediate, not a timer: the demo shows each step without waiting on a clock.
      setImmediate(tick);
    } else {
      report(`state=done:msg=${base64(`Deployed to ${target}`)}`);
    }
  };
  tick();
});
