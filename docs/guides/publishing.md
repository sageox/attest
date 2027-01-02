# Exporting a run

`attest exec` leaves a run directory on disk. To hand a finished run to another tool, such as a dashboard, an archive or a script of your own, export it as a self-contained directory with the `exportFrozenRun` SDK call.

**What exists today, and what does not.** Attest ships the export call and a versioned export format (version 1). It does not ship a hosted service, an upload command or a `publish` CLI command. Whatever reads the export is yours to write or choose.

## Export a finished run

```bash
node --input-type=module -e '
  import { exportFrozenRun } from "@sageox/attest";
  await exportFrozenRun({ runDir: process.argv[1], outDir: process.argv[2] });
' '.attest/runs/<run-id>' '.attest/exports/<run-id>'
```

- `outDir` must be new or empty.
- `attest exec` records the inputs an export needs. It does not write the export itself; that happens only when you call `exportFrozenRun`.
- Before writing anything, the call validates the recorded corpus, the run report and the record of the checkout the run started from. A run whose corpus or checkout information is inconsistent is rejected.
- Runs recorded by older versions, before the checkout was captured, still export. Their Git fields are marked unknown.

## What is in the export

```text
<outDir>/run.json                               the run, in the export format
<outDir>/screens.json                           the screen catalog, when the run captured screens
<outDir>/report/index.html                      the HTML run page
<outDir>/report/scenarios/<instance>.html       one HTML page per scenario
<outDir>/scenarios/<instance>/<persona>/…       the evidence files: screenshots, logs
```

**An export carries the run's evidence as it was captured.** Review its screenshots, logs and run metadata before you hand it to anyone. Web page screenshots capture the page as shown and are never masked, and text masking has limits; use synthetic data for anything public. [Before you share a run](redaction.md#before-you-share-a-run) has the checklist and [Masking rules](masking-rules.md) the full rules.

The HTML pages do not contain the screenshots. Each one is an `<img>` that loads the PNG from `scenarios/` by a relative path, so a screenshot that several steps show is in the export once. Screenshots with equal bytes also share one file, which may sit under another scenario's folder: follow the links or `screens.json`, not a guessed path. Upload or copy the directory whole: `report/` without `scenarios/` shows no screenshots.

The pages carry a content security policy that runs no script and loads images only from the page's own origin. That is the origin, not the export directory: every image link Attest writes points into the export, but the policy itself would admit any image the same host serves. The pages open from disk and from any static host that serves the directory.

## Export an interrupted run

A run that was killed before it finished can still be exported. First stop every process that was writing to the run and wait for it to exit. Then:

```ts
const result = await exportFrozenRun({ runDir, outDir, allowIncomplete: true });
// result.incomplete === true when the run never finished
```

What you get when `run-report.json` is missing:

| Scenario state | Exported as |
|---|---|
| Finished | Its real verdict |
| Started, never finished | `pending`, with a reason saying the run was interrupted |
| Never started | `not_run` |

The export also includes the partial HTML report and the evidence that had already been captured. Timing ends at the last recorded event, not at an assumed finish time. The original run directory is not changed, and no `run-report.json` is created for it.

Two limits:

- **`result.incomplete` exists only in the return value.** The export format has no field for it, so your own tool must remember it and tell an interrupted run apart from a successful one.
- **An interrupted run in which every recorded scenario passed is refused.** Without a run report, the export could not be told apart from a complete, passing run.

A `run-report.json` that exists but is corrupt is rejected; `allowIncomplete` does not bypass it.

## Name and tag a run

Label a run when you start it, or when you export it:

```bash
npx --no-install attest exec --run-title "Release 2.4 on Omarchy" --run-tag nightly --run-tag official \
  --run-device linux --run-device-name "Omarchy 4.6.0"
```

| Label | Published as | Rules |
|---|---|---|
| Title | `attest.title` | One line, at most 120 characters |
| Tags | `attest.tags` | Yours to choose, at most 20. Each is 1 to 40 of `a-z`, `0-9` and `. _ : / -`. Capitals and a leading `@` are folded: `@Nightly` is `nightly` |
| Device | `attest.device` | 1 to 32 of `a-z`, `0-9` and `-` |
| Device name | `attest.device_name` | One line, at most 128 characters |

- **Tags given to `export` add to the run's.** A title or device replaces the one from `exec`.
- **From the SDK:** `exportFrozenRun({ runDir, outDir, labels: { title, tags, device, deviceName } })`.
- **A published run is frozen.** To change its labels, export and publish a new run.

### One suite on several platforms

Publish **one run per platform**, each with its own `--run-device`: `macos`, `windows`, `linux`, `android`.

- **They line up by themselves.** A scenario's identity comes from its suite, feature and title, never from a label, so a viewer can show the platforms side by side.
- **Name the device on every platform.** SageOx follows one device's history at a time, so a run that names none drops out of the picture once another run names one.
- **Several browser sizes are different:** one run covers them, with [`runOn`](devices.md). Such a run names a device per outcome and refuses `--run-device`.

## Add your own fields

`exportFrozenRun` accepts `extensions: { your_key: "value" }`, merged into `run.json`.

- Values are strings of at most 1024 UTF-8 bytes. Nested values are rejected.
- At most 30 keys of your own. Each is non-empty, has no control characters and is at most 128 bytes.
- `attest.corpus_hash` and `attest.git.first_parent` are reserved; overwriting either is rejected.
- All extensions together must fit in 16 KiB when serialized.

## Commit history in the export

When `attest exec` starts from a clean checkout, it records the first-parent history of `HEAD`, up to 120 commits. The export publishes it as the `attest.git.first_parent` extension: newest first, starting at `source.git.commit_sha`, one `"<sha>"` string per commit. Older commits are dropped until all extensions fit in 16 KiB.

The key is absent for a checkout with uncommitted changes, an unknown checkout, a SHA-256 repository, or any history Git cannot report cleanly.

To also record the references each commit message names, such as ticket ids, give the app config a pattern with exactly one capture group:

```ts
createAttestApp({
  // ...project, compiler, personas, evidence
  publication: { firstParentReferences: /Refs: ([A-Z]+-\d+)/ },
});
```

Every match anywhere in the message counts, including the body of a squash merge. Each entry becomes `"<sha> <ref> <ref> …"`: distinct references in first-seen order, cut to whole references within 1024 bytes. A reference is 1 to 128 characters of `A-Z a-z 0-9 _ . : -`; any other capture is skipped. Without the option, entries are commit hashes only.

## The screen catalog: `screens.json`

The export also writes `screens.json`, a catalog of the screens the run captured, so a reader can show "every screenshot of the settings page" without parsing evidence paths.

- **Web screenshots** get one entry each, placed by facts the web executor records beside the screenshot: the URL path with ids replaced by `:id`, the title, the viewport, whether an alert was showing, and a hash of the page's structure (landmarks, headings and controls, with all text and attribute values removed).
- **Emails and terminal screens** captured with the `screen` executor are included too, placed by `/mail/<slug>` or by their command line. See [Screens a browser does not show](rendered-screens.md).
- **Screenshots from custom executors** appear under their step even without a screen name. They use an **Unidentified screen** group until the executor provides a stable name through its evidence writer.
- **Grouping is deterministic.** Two screenshots are the same screen when they share a route and have either an equal structure hash or nearly identical pixels.

What is left out:

- An export with no eligible screenshots leaves out `screens.json` and returns `screens.path` as `null`.
- The export counts missing or unsupported screenshots and invalid page metadata in `screens.diagnostics`.
- Screenshots from unfinished scenarios of an interrupted run stay in the partial HTML report only.

Grouping with the help of a model is reserved behind `screens: { modelJudgments: false }` in the app config. It is not available yet, so `false` is the only accepted value.

### Write the catalog yourself

A tool that captures screenshots outside Attest's executors can write the same catalog with `writeScreensDocument`. Write `run.json` and copy the PNG evidence into the export directory first. Use the scenario key and any outline ordinals from that run's outcome, and give each capture an increasing `seq` within its scenario.

```ts
import { writeScreensDocument } from "@sageox/attest";

const result = await writeScreensDocument({
  exportDir: ".attest/exports/example-run",
  sourceRunId: "example-run",
  captures: [{
    ...outcome.instance,
    persona: "viewer",
    seq: 0,
    step_ordinal: 0,
    step_keyword: "Then",
    step_text: "the home screen is visible",
    action_label: "capture",
    status: "ok",
    surface: "native",
    route: "/native",
    title: "Application",
    evidence_path: "evidence/home.png",
  }],
});
```

- `surface` here is the kind of screen: `web`, `native` or `tui`. It is not the driver namespace that `defineSurface` creates.
- A native `route` is a stable screen path that starts with a slash and has no query string, fragment or user data.
- The SDK computes hashes and reads the viewport from the PNG unless you supply them. `struct_hash` defaults to empty and `alert` to false.
- Invalid or missing screenshots are skipped and counted in `result.diagnostics`. If none qualify, a stale `screens.json` is removed.
- An invalid run identity rejects the call.
- If your tool builds a manifest of the export's files, build it **after** this call so it includes the catalog and its evidence.

## Limit: scenario names must be unique within a feature

`attest exec` can run two scenarios with the same name in one feature; it tells them apart by instance id. The export cannot: it identifies a scenario by its feature, rule and scenario names, and rejects duplicates so that two scenarios' outcomes are never merged. Support for duplicate names is tracked in [#1](https://github.com/sageox/attest/issues/1).
