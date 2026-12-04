import { fileURLToPath } from "node:url";
import { createDaemonSession, generateBundle, loadBundle } from "@sageox/attest";
import { headlessLauncher, launchChromium } from "./chromium-gate.js";
const launched = await launchChromium(headlessLauncher([]));
if ("skip" in launched) {
  console.log(JSON.stringify({ skipped: launched.skip }));
} else {
  let daemon;
  try {
    const dir = fileURLToPath(new URL("./bundle/", import.meta.url));
    const { manifest } = generateBundle({
      bundleDir: dir,
      acceptanceRoot: "acceptance",
      envAllowlist: [],
      networkAllowlist: [],
      drivers: [
        {
          surface: "web",
          module: "approval",
          sourceUrl: new URL("./acceptance/drivers/web/approval.ts", import.meta.url),
        },
      ],
      executors: [
        {
          id: "cli",
          runtimeModule: "@sageox/attest",
          exportName: "createCliExecutor",
          config: {},
          evidence: {},
        },
        {
          id: "web",
          sourceUrl: new URL("./deterministic-web.ts", import.meta.url),
          exportName: "createDeterministicWebExecutor",
          config: {},
          evidence: {},
        },
      ],
    });
    const modules = await loadBundle(dir, manifest);
    daemon = await createDaemonSession({
      sessionId: "packed-approval",
      manifest,
      modules,
      artifactsDir: `${dir}/artifacts`,
      launchBrowser: async () => ({
        page: await launched.browser.newPage(),
        close: () => launched.browser.close(),
      }),
    });
    const call = (verb) => ({ surface: "web", module: "approval", verb });
    const start = await daemon.invoke(call("start"));
    const first = JSON.parse(
      new TextDecoder().decode(await daemon.readArtifact(start.evidence[0].path)),
    );
    const approve = await daemon.invoke(call("approve"), { url: start.data.url });
    const finish = await daemon.invoke(call("finish"));
    const preparation = await daemon.prepareForCollection();
    console.log(
      JSON.stringify({
        statuses: [start.status, approve.status, finish.status],
        pendingAtStart: first.completion === null,
        exitCode: finish.data.exitCode,
        confirmed: finish.data.confirmed,
        diagnostics: preparation.diagnostics,
      }),
    );
  } finally {
    try {
      await daemon?.dispose();
    } finally {
      await launched.browser.close();
    }
  }
}
