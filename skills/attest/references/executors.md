# Writing and packaging executors

An executor is the plug-in a driver verb dispatches to. Write one when no
built-in (`web`, `cli`, `tui`, `rest-api`, `screen`, `judge`) can touch the system.
A Hyprland desktop has one too: `hyprland`, imported from
`@sageox/attest/executors/hyprland`.
The human guide is
[Writing custom executors](../../../docs/guides/writing-runners.md).

| Shape | `runtime.module` | Imports `@sageox/attest` at runtime? |
|---|---|---|
| Project factory | `./executors/<name>.js`, beside `attest.server.ts` | No: type-only |
| Executor package | the package's own name | Yes: it resolves to the session runtime |

## Checklist: any executor

- [ ] Registration (`defineExecutor`) and the session factory live in separate
      modules. The factory never imports `attest.server.ts`.
- [ ] `defaults` are plain JSON; a `configSchema` validates overrides at
      `finalize()`.
- [ ] The factory returns `{ id, execute, dispose? }`, with `id` equal to the
      registered id.
- [ ] `execute` threads `ctx.signal` into every await and returns
      `completed | failed | timeout` for infrastructure only. Business
      pass/fail is the RunSpec's `assert`.
- [ ] `dispose()` releases what the factory opened, never a borrowed session
      resource.
- [ ] Evidence the executor writes is masked: attach files it holds
      (screenshots, logs, JSON) with `resources.evidence.write`, and draw
      screens with `createScreenCapturer`; raw text you return is not masked.
- [ ] A screenshot of a native app passes `screen: { kind: "native", name }`
      with a stable screen name, so the run map groups it.
- [ ] Evidence stays small: screenshots are attached exactly as captured (no
      re-encoding, no timestamp drawn in), so Attest can store repeats once;
      large text is returned once, in `raw` or in `evidence`, not both.
- [ ] A failure with two possible causes names the harness-side cause first.

## Checklist: an executor package

- [ ] `runtime: { module: "<package name>", exportName: "<factory export>" }`,
      with no subpath, and the factory is a named export of the root entry.
- [ ] `@sageox/attest` is a `peerDependency`, never a `dependency`.
- [ ] `dependencies` are pure JavaScript: the Shuru backend runs sessions in a
      Linux guest.
- [ ] Native addons are `optionalDependencies` with a working fallback: they
      are never staged, even when `dependencies` names them too.
- [ ] `files` lists everything the factory loads at runtime. Sessions get only
      what npm would publish (a `!` entry removes, the last match wins), never
      `.env`, `.npmrc` or VCS files, and no symlink out of the package.
- [ ] `browser: "render"` only if the factory draws with
      `createScreenCapturer`. It costs every session a Chromium launch.
- [ ] `"type": "module"` and an `exports` map with an `import` condition.
- [ ] Named with the recommended prefix `@<scope>/attest-exec-<name>` (never
      `attest-driver-`), decided before the first publish: npm names are permanent.
- [ ] `keywords` includes `attest-executor`, so the catalog's npm search finds it.
- [ ] The README tells adopters: `npm install --save-dev <package>`, then
      `app.registerExecutor(<executor>)`.

<details><summary>What Attest does with a package, and the refusals you may see</summary>

- **Bundling** resolves the package from the project's `node_modules` (never
  the framework's) and records its installed version in the bundle manifest.
  Not installed: "could not build the session bundle … npm install
  --save-dev <package>".
- **Staging** copies the package and its `dependencies` closure into the
  session runtime, minus `.d.ts`, `.map` and `.md`, beside an `@sageox/attest`
  that is the runtime itself. From each package it copies only what npm would
  publish (`files`, `package.json`, README, LICENSE, `main` and `exports`
  targets, minus what a `!` entry removes), never credential or VCS files. A
  symlink out of a package, or a dangling one, is left out:
  `attest.executor-package.link-outside-package`.
- **Binding** imports the package only at the recorded version. Another
  version: `attest.runtime.executor-package-version-mismatch`. Not staged:
  `attest.runtime.executor-package-unavailable`. Wrong export:
  `attest.runtime.executor-package-export-missing`.
- **Backend** without `capabilities.supportsExecutorPackages`: `attest exec`
  refuses before any session and names the packages.
- **Render-only browser:** no navigation, no model, no new network channel.
  A `web` action against it fails: `attest.web.render-only-browser`.
  Without a browser (`--dry-run`, or a backend that cannot launch one)
  captures complete with `captured: false`.

</details>

## Verify before publishing

- [ ] Unit-test the factory by calling it directly with a stub `resources`.
- [ ] A device or host service is reached over HTTPS by a publicly resolvable
      hostname listed in `session.allowHosts`; its token is an approved secret;
      no certificate pin for that host. See
      [Reaching a device or service outside the session](../../../docs/guides/writing-runners.md#reaching-a-device-or-service-outside-the-session).
- [ ] Red-first tests: token sent, token never in outcomes or run files,
      service error fails the step, uncertain actions not retried, unreachable
      host names both causes.
- [ ] In a fresh project, `npm install` the packed tarball (`npm pack`),
      register the executor, and run `npx attest exec` against a scenario that
      dispatches to it. The session boots only if the package binds. Without
      the device, the package's own "unreachable" diagnostic proves it ran.
- [ ] Optional, from the host: a read-only smoke call against the real
      device that prints only pass or fail.
- [ ] List it in the catalog:
      [Community executor packages](../../../docs/guides/runner-catalog.md#community-executor-packages).
