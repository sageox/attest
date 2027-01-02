# Example: a host-process backend

Runs sessions inside the `attest` process: no VM, no boot. For `cli` and `rest-api` scenarios against something you would run on this machine anyway.

```ts
import { hostProcessProvider } from "./host-process-backend.js";

app.useSessionProvider(
  process.env.ATTEST_BACKEND === "host"
    ? hostProcessProvider({ acknowledgeNoIsolation: true })
    : shuruProvider({}),
);
```

Copy [`host-process-backend.ts`](host-process-backend.ts) beside your `attest.server.ts`. Attest does not ship it (ADR-004 decision 11).

## What you give up

| With Shuru | With this adapter |
|---|---|
| Scenario code runs in a microVM | Runs as you, on your machine, with your files and environment |
| `allowHosts` is enforced | Not enforced. A project that declares hosts is refused |
| `session.fixtures` staged at their paths | Refused. Point drivers at host paths |
| Real or render-only browser | None. `web` steps are refused; `tui` and `screen` captures are skipped |
| Executor packages staged | Refused |
| Same Linux image on every machine | Your OS, your tool versions |
| A leaked child dies with the VM | Only the process supervisor stops it |

Keep the gating run on an isolating backend. The run report records `network.enforced: false` and a `no-isolation` diagnostic on every scenario.
