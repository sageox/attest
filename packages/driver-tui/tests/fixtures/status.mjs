// A deploy tool that reports OSC 7501 status: blocked on a permission
// question, then working, then done. "b" sends one burst: `done`, then more
// `working` reports than the status reader's log keeps, then `idle`.
process.stdin.setRawMode(true);
const report = (pairs) => `\x1b]7501;${pairs}\x07`;
const base64 = (text) => Buffer.from(text).toString("base64");
process.stdout.write(
  `Deploy to production? [y/N] ${report(`state=blocked:kind=permission:app=fake-deploy:msg=${base64("Approve the deploy")}`)}`,
);
process.stdin.on("data", (data) => {
  const key = data.toString();
  if (key === "y") {
    process.stdout.write(`y\r\nDeploying...\r\n${report("state=working:progress=50")}`);
    process.stdout.write(`Deployed.\r\n${report("state=done")}`);
  } else if (key === "b") {
    process.stdout.write(
      report("state=done") + report("state=working").repeat(300) + report("state=idle"),
    );
  } else if (key === "q") process.exit(0);
});
