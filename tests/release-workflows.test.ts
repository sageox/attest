import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const workflowsDir = join(repoRoot, ".github", "workflows");

const step = z.object({
  name: z.string().optional(),
  uses: z.string().optional(),
  run: z.string().optional(),
  env: z.record(z.string(), z.unknown()).optional(),
  with: z.record(z.string(), z.unknown()).optional(),
});
const job = z.object({
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  if: z.string().optional(),
  environment: z.string().optional(),
  permissions: z.record(z.string(), z.string()),
  steps: z.array(step),
});
type Job = z.infer<typeof job>;
const workflow = z.object({
  on: z.record(z.string(), z.unknown()),
  // queue: max keeps every pending release; the default single pending slot
  // lets a third release cancel the second one waiting.
  concurrency: z.strictObject({
    group: z.string(),
    "cancel-in-progress": z.literal(false),
    queue: z.literal("max"),
  }),
  permissions: z.strictObject({}),
  jobs: z.record(z.string(), job),
});

function load(file: string) {
  return workflow.parse(parse(readFileSync(join(workflowsDir, file), "utf8")));
}
function jobOf(wf: z.infer<typeof workflow>, id: string): Job {
  const found = wf.jobs[id];
  if (!found) throw new Error(`no job ${id}`);
  return found;
}

const PUBLIC_REPO_GUARD = "github.repository == 'sageox/attest'";

const release = load("release.yml");
// The internal GitHub Packages workflow is private tooling: the publication
// manifest leaves it out of the public tree, where its cases skip.
const internalFile = join(workflowsDir, "release-internal.yml");
const internal = existsSync(internalFile) ? load("release-internal.yml") : undefined;
const noInternal = internal === undefined;

const shapes = [
  {
    file: "release.yml",
    wf: release,
    verify: jobOf(release, "verify"),
    publish: jobOf(release, "publish-npm"),
    publishRight: "id-token",
  },
  ...(internal
    ? [
        {
          file: "release-internal.yml",
          wf: internal,
          verify: jobOf(internal, "verify"),
          publish: jobOf(internal, "publish"),
          publishRight: "packages",
        },
      ]
    : []),
];

describe.each(shapes)(
  "release workflow $file",
  ({ wf, verify: verifyJob, publish: publishJob, publishRight }) => {
    it("serializes every release in one group, whatever the tag or ref", () => {
      // A group keyed on github.ref is per-tag: two releases cut back to back
      // would publish concurrently.
      expect(wf.concurrency.group).not.toContain("${{");
    });

    it("grants the publish right only to the job that runs no repository code", () => {
      expect(verifyJob.permissions).toEqual({ contents: "read" });
      expect(publishJob.permissions).toEqual({ [publishRight]: "write" });
      expect([publishJob.needs].flat()).toContain("verify");
      const uses = publishJob.steps.flatMap((s) => (s.uses ? [s.uses.split("@")[0]] : []));
      expect(uses.sort()).toEqual(["actions/download-artifact", "actions/setup-node"]);
      const runs = publishJob.steps.flatMap((s) => (s.run ? [s.run] : []));
      for (const run of runs) expect(run).not.toMatch(/\bpnpm\b|\bnpx\b|npm (run|test|ci)\b/);
      const publish = runs.filter((run) => run.includes("npm publish"));
      expect(publish).toHaveLength(1);
      expect(publish[0]).toContain("--ignore-scripts");
    });

    it("builds from a fresh dependency store, not a cache other runs wrote", () => {
      // Both doors to a restored store: setup-node's `cache:` input and an
      // explicit actions/cache step.
      const caches = verifyJob.steps.flatMap((s) => (s.with?.cache ? [s.with.cache] : []));
      expect(caches).toEqual([]);
      const cacheSteps = verifyJob.steps.filter((s) => s.uses?.startsWith("actions/cache"));
      expect(cacheSteps).toEqual([]);
    });

    it("checks the packed manifest before handing it to npm", () => {
      const steps = publishJob.steps;
      const check = steps.findIndex((s) => s.name === "Check the packed manifest");
      const publish = steps.findIndex((s) => s.run?.includes("npm publish"));
      expect(check).toBeGreaterThanOrEqual(0);
      expect(check).toBeLessThan(publish);
    });

    it("runs the full quality gate before packing", () => {
      const runs = verifyJob.steps.map((s) => s.run ?? "").join("\n");
      for (const gate of [
        "pnpm install --frozen-lockfile",
        "pnpm typecheck",
        "pnpm lint",
        "pnpm test",
      ]) {
        expect(runs).toContain(gate);
      }
    });
  },
);

const verifyDraft = jobOf(release, "verify-draft");
const releaseVerify = jobOf(release, "verify");
const publishRelease = jobOf(release, "publish-release");
const publishNpm = jobOf(release, "publish-npm");

describe("public release gates (sageox/ox's shape)", () => {
  it("runs only from a dispatch naming a tag, never from a release event", () => {
    // A `release: published` trigger would let anyone who can publish a
    // release reach npm; the dispatch only proceeds over a reviewed draft.
    expect(Object.keys(release.on)).toEqual(["workflow_dispatch"]);
    const dispatch = z
      .strictObject({ inputs: z.strictObject({ tag: z.object({ required: z.literal(true) }) }) })
      .parse(release.on.workflow_dispatch);
    expect(dispatch.inputs.tag.required).toBe(true);
  });

  it("is inert outside the public repository: every job carries the same guard", () => {
    for (const [id, each] of Object.entries(release.jobs)) {
      expect(each.if, `release.yml job ${id}`).toBe(PUBLIC_REPO_GUARD);
    }
  });

  it("orders the jobs draft check → verify → publish release → publish npm", () => {
    expect(releaseVerify.needs).toBe("verify-draft");
    expect([publishRelease.needs].flat().sort()).toEqual(["verify", "verify-draft"]);
    expect([publishNpm.needs].flat().sort()).toEqual(["publish-release", "verify"]);
  });

  it("never lets a write-capable token meet repository code", () => {
    for (const [id, each] of Object.entries(release.jobs)) {
      const checksOut = each.steps.some((s) => s.uses?.startsWith("actions/checkout"));
      expect(checksOut, `release.yml job ${id}`).toBe(id === "verify");
    }
    expect(verifyDraft.permissions).toEqual({ actions: "read", contents: "write" });
    expect(publishRelease.permissions).toEqual({ contents: "write" });
  });

  it("publishes to npm from the protected npm environment, with provenance", () => {
    expect(publishNpm.environment).toBe("npm");
    const publish = publishNpm.steps.find((s) => s.run?.includes("npm publish"));
    expect(publish?.run).toContain("--provenance");
  });

  it("reads the dispatch tag through env, never pasted into a script", () => {
    for (const each of Object.values(release.jobs)) {
      for (const s of each.steps) expect(s.run ?? "").not.toMatch(/\$\{\{\s*inputs\./);
    }
  });

  it("checks tag ancestry and version before installing anything", () => {
    const steps = releaseVerify.steps;
    const guard = steps.findIndex((s) => s.run?.includes("merge-base --is-ancestor"));
    const install = steps.findIndex((s) => s.run?.includes("pnpm install"));
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(guard).toBeLessThan(install);
    // Fully qualified: a tag named origin/main would win the short name.
    expect(steps[guard]?.run).toContain("--is-ancestor HEAD refs/remotes/origin/main;");
  });
});

describe.skipIf(noInternal)(
  "internal release identity (skipped: release-internal.yml is not in this tree)",
  () => {
    it("publishes only the exact reviewed main commit at the requested version", () => {
      expect(internal && jobOf(internal, "verify").if).toContain("github.ref == 'refs/heads/main'");
      const runs =
        internal &&
        jobOf(internal, "verify")
          .steps.map((s) => s.run ?? "")
          .join("\n");
      expect(runs).toContain('test "$(git rev-parse HEAD)" = "$EXPECTED_COMMIT"');
      expect(runs).toContain("process.env.EXPECTED_VERSION");
      const checkout =
        internal && jobOf(internal, "verify").steps.find((s) => s.with?.ref !== undefined);
      expect(checkout?.with?.ref).toBe("refs/heads/main");
    });
  },
);

// The scratch repository carries a tag named `origin/main` that points off
// main: the shadowing attempt.
describe("the guard steps, executed", () => {
  let repo: string;
  let onMain: string;
  let offMain: string;

  const git = (...args: string[]) => {
    const out = spawnSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
        ...args,
      ],
      { cwd: repo, encoding: "utf8" },
    );
    if (out.status !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
    return out.stdout.trim();
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "attest-release-guard-"));
    git("init", "-q", "-b", "main");
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({
        version: "1.2.3",
        repository: { type: "git", url: "git+https://github.com/sageox/attest.git" },
      }),
    );
    git("add", "package.json");
    git("commit", "-q", "-m", "on main");
    onMain = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "side");
    git("commit", "-q", "--allow-empty", "-m", "off main");
    offMain = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", onMain);
    git("tag", "origin/main", offMain);
    git("checkout", "-q", "main");
  });
  const scratch: string[] = [];
  afterAll(() => {
    for (const dir of [repo, ...scratch]) rmSync(dir, { recursive: true, force: true });
  });

  function exec(
    script: string | undefined,
    env: Record<string, string>,
    head = onMain,
    prepare: () => void = () => {},
  ) {
    git("checkout", "-q", "-f", "--detach", head);
    git("clean", "-q", "-f", "-d");
    prepare();
    const sha = git("rev-parse", "HEAD");
    const out = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", script ?? "exit 99"],
      {
        cwd: repo,
        env: {
          PATH: process.env.PATH ?? "",
          GITHUB_OUTPUT: join(repo, ".git", "github-output"),
          GITHUB_SHA: sha,
          GITHUB_REPOSITORY: "sageox/attest",
          ...env,
        },
        encoding: "utf8",
      },
    );
    return out.status;
  }

  const tagGuard = () =>
    releaseVerify.steps.find((s) => s.run?.includes("merge-base --is-ancestor"))?.run;

  it("releaseGuardAcceptsTheMatchingTagOnAMainCommit", () => {
    expect(exec(tagGuard(), { RELEASE_TAG: "v1.2.3" })).toBe(0);
  });

  it("releaseGuardRefusesAPackageWhoseRepositoryIsNotThePublishingOne", () => {
    // npm trusted publishing rejects a repository.url naming another repo;
    // fail before building rather than after the GitHub release is public.
    expect(exec(tagGuard(), { RELEASE_TAG: "v1.2.3", GITHUB_REPOSITORY: "sageox/other" })).not.toBe(
      0,
    );
  });

  it("releaseGuardRefusesATagThatIsNotTheVersion", () => {
    expect(exec(tagGuard(), { RELEASE_TAG: "v1.2.4" })).not.toBe(0);
    expect(exec(tagGuard(), { RELEASE_TAG: "1.2.3" })).not.toBe(0);
  });

  it("releaseGuardNeverRunsCodeFromTheCheckoutToReadTheVersion", () => {
    // `require('./package.json')` would resolve to package.json.js when the
    // JSON file is missing, running checkout code before the verdict.
    const marker = join(repo, "ran");
    const status = exec(tagGuard(), { RELEASE_TAG: "v1.2.3" }, onMain, () => {
      rmSync(join(repo, "package.json"));
      writeFileSync(
        join(repo, "package.json.js"),
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");module.exports={version:"1.2.3"};`,
      );
    });
    expect(status).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("releaseGuardRefusesAnOffMainCommitEvenWhenATagShadowsOriginMain", () => {
    expect(exec(tagGuard(), { RELEASE_TAG: "v1.2.3" }, offMain)).not.toBe(0);
  });

  /** `extra` adds files beside package.json, as paths relative to the
   *  archive root (`other/package.json` lands outside package/). */
  function packed(
    manifest: object,
    name = "sageox-attest-1.2.3.tgz",
    extra: Record<string, object> = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "attest-release-pack-"));
    scratch.push(dir);
    mkdirSync(join(dir, "package"));
    writeFileSync(join(dir, "package", "package.json"), JSON.stringify(manifest));
    const roots = new Set(["package"]);
    for (const [path, content] of Object.entries(extra)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), JSON.stringify(content));
      roots.add(path.split("/")[0] ?? path);
    }
    mkdirSync(join(dir, "pack"));
    const tar = spawnSync("tar", ["-czf", join(dir, "pack", name), "-C", dir, ...roots]);
    if (tar.status !== 0) throw new Error("tar failed");
    return { RUNNER_TEMP: dir, TARBALL: name };
  }
  const good = {
    name: "@sageox/attest",
    version: "1.2.3",
    publishConfig: { access: "public" },
    repository: { type: "git", url: "git+https://github.com/sageox/attest.git" },
  };
  const manifestCheck = (wf: typeof release) =>
    jobOf(wf, wf === release ? "publish-npm" : "publish").steps.find(
      (s) => s.name === "Check the packed manifest",
    )?.run;

  it("manifestCheckAcceptsTheExpectedPackage", () => {
    expect(exec(manifestCheck(release), { ...packed(good), RELEASE_TAG: "v1.2.3" })).toBe(0);
  });

  it("manifestCheckRefusesPublishConfigThatCouldRedirectTheCredentialedRequest", () => {
    const poisoned = {
      ...good,
      publishConfig: { access: "public", "https-proxy": "http://127.0.0.1:9" },
    };
    expect(exec(manifestCheck(release), { ...packed(poisoned), RELEASE_TAG: "v1.2.3" })).not.toBe(
      0,
    );
  });

  it("manifestCheckRefusesAnArchiveWhoseExtractionCouldSwapTheManifest", () => {
    // npm strips the leading directory on extraction, so a second manifest in
    // another top-level directory would replace the one this step checked.
    const proxy = {
      ...good,
      publishConfig: { access: "public", "https-proxy": "http://127.0.0.1:9" },
    };
    const check = manifestCheck(release);
    expect(
      exec(check, {
        ...packed(good, undefined, { "other/package.json": proxy }),
        RELEASE_TAG: "v1.2.3",
      }),
    ).not.toBe(0);
    expect(
      exec(check, {
        ...packed(good, undefined, { "package/sub/package.json": proxy }),
        RELEASE_TAG: "v1.2.3",
      }),
    ).toBe(0);
  });

  it("manifestCheckRefusesAStrayManifestHiddenInALargeListing", () => {
    // Enough members that the listing outgrows a pipe buffer: a `grep -q`
    // pipeline under pipefail could SIGPIPE its writer and accept this.
    const filler: Record<string, object> = {};
    for (let n = 0; n < 4000; n++)
      filler[`other/filler-${String(n).padStart(5, "0")}-${"x".repeat(40)}`] = {};
    const proxy = {
      ...good,
      publishConfig: { access: "public", "https-proxy": "http://127.0.0.1:9" },
    };
    const archive = packed(good, undefined, { "other/package.json": proxy, ...filler });
    expect(exec(manifestCheck(release), { ...archive, RELEASE_TAG: "v1.2.3" })).not.toBe(0);
    if (internal) {
      expect(exec(manifestCheck(internal), { ...archive, EXPECTED_VERSION: "1.2.3" })).not.toBe(0);
    }
  }, 30_000);

  /** A gzipped ustar archive with exactly these member names; system tar
   *  normalizes names like `package//package.json`, so it can't build one. */
  function rawArchive(members: Record<string, object>, name = "sageox-attest-1.2.3.tgz") {
    const dir = mkdtempSync(join(tmpdir(), "attest-release-raw-"));
    scratch.push(dir);
    const blocks: Buffer[] = [];
    for (const [path, content] of Object.entries(members)) {
      const body = Buffer.from(JSON.stringify(content));
      const header = Buffer.alloc(512);
      const field = (offset: number, value: string) => header.write(value, offset, "latin1");
      field(0, path);
      field(100, "0000644\0");
      field(108, "0000000\0");
      field(116, "0000000\0");
      field(124, `${body.length.toString(8).padStart(11, "0")}\0`);
      field(136, "00000000000\0");
      field(148, "        ");
      field(156, "0");
      field(257, "ustar\0");
      field(263, "00");
      const sum = header.reduce((total, byte) => total + byte, 0);
      field(148, `${sum.toString(8).padStart(6, "0")}\0 `);
      blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
    }
    blocks.push(Buffer.alloc(1024));
    mkdirSync(join(dir, "pack"));
    writeFileSync(join(dir, "pack", name), gzipSync(Buffer.concat(blocks)));
    return { RUNNER_TEMP: dir, TARBALL: name };
  }

  it("manifestCheckRefusesASecondManifestSpelledWithAnEmptyPathComponent", () => {
    const decoy = { ...good, version: "9.9.9" };
    const check = manifestCheck(release);
    const clean = rawArchive({ "package/package.json": good });
    expect(exec(check, { ...clean, RELEASE_TAG: "v1.2.3" })).toBe(0);
    const doubled = rawArchive({ "package/package.json": good, "package//package.json": decoy });
    expect(exec(check, { ...doubled, RELEASE_TAG: "v1.2.3" })).not.toBe(0);
    if (internal) {
      expect(exec(manifestCheck(internal), { ...doubled, EXPECTED_VERSION: "1.2.3" })).not.toBe(0);
    }
  });

  it("manifestCheckRefusesAPackageNamingAnotherRepository", () => {
    const elsewhere = {
      ...good,
      repository: { type: "git", url: "git+https://github.com/example/attest.git" },
    };
    expect(exec(manifestCheck(release), { ...packed(elsewhere), RELEASE_TAG: "v1.2.3" })).not.toBe(
      0,
    );
  });

  it("manifestCheckRefusesAnotherNameVersionOrTarballPath", () => {
    const check = manifestCheck(release);
    expect(
      exec(check, { ...packed({ ...good, name: "@sageox/other" }), RELEASE_TAG: "v1.2.3" }),
    ).not.toBe(0);
    expect(exec(check, { ...packed(good), RELEASE_TAG: "v1.2.4" })).not.toBe(0);
    expect(exec(check, { ...packed(good, "other-1.2.3.tgz"), RELEASE_TAG: "v1.2.3" })).not.toBe(0);
  });

  const internalStep = (needle: string) =>
    internal && jobOf(internal, "verify").steps.find((s) => s.run?.includes(needle))?.run;

  it.skipIf(noInternal)("internalManifestCheckAcceptsTheRequestedPackageAndRefusesAProxy", () => {
    const check = internal && manifestCheck(internal);
    expect(exec(check, { ...packed(good), EXPECTED_VERSION: "1.2.3" })).toBe(0);
    const poisoned = {
      ...good,
      publishConfig: { access: "public", "https-proxy": "http://127.0.0.1:9" },
    };
    expect(exec(check, { ...packed(poisoned), EXPECTED_VERSION: "1.2.3" })).not.toBe(0);
    expect(exec(check, { ...packed(good), EXPECTED_VERSION: "1.2.4" })).not.toBe(0);
  });

  it.skipIf(noInternal)("internalGuardAcceptsOnlyTheCheckedOutCommitAndVersion", () => {
    const commit = internalStep("EXPECTED_COMMIT");
    expect(exec(commit, { EXPECTED_COMMIT: onMain })).toBe(0);
    expect(exec(commit, { EXPECTED_COMMIT: offMain })).not.toBe(0);
    expect(exec(commit, { EXPECTED_COMMIT: "main" })).not.toBe(0);
    const version = internalStep("EXPECTED_VERSION");
    expect(exec(version, { EXPECTED_VERSION: "1.2.3" })).toBe(0);
    expect(exec(version, { EXPECTED_VERSION: "1.2.4" })).not.toBe(0);
  });
});

describe("every workflow", () => {
  const files = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f));

  it.each(files)("%s pins every action to a full commit SHA", (file) => {
    // A tag or branch ref can be moved by whoever controls the action's repo.
    const text = readFileSync(join(workflowsDir, file), "utf8");
    const refs = [...text.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map((m) => m[1]);
    for (const ref of refs) expect(ref).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
  });
});

describe("the release API gates, executed against fake gh and npm", () => {
  const scratch: string[] = [];
  afterAll(() => {
    for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  });

  /** `responses` maps a gh argument string (after `gh `) to its JSON answer;
   *  an unmapped call fails like a 404. `npmHas` lists versions npm "has". */
  function run(
    script: string | undefined,
    env: Record<string, string>,
    responses: Record<string, unknown>,
    npmHas: string[] = [],
  ) {
    const dir = mkdtempSync(join(tmpdir(), "attest-release-api-"));
    scratch.push(dir);
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "answers"));
    const keys = Object.keys(responses);
    keys.forEach((key, n) => {
      writeFileSync(join(dir, "answers", `${n}.key`), key);
      writeFileSync(join(dir, "answers", `${n}.json`), JSON.stringify(responses[key]));
    });
    const gh = `#!/usr/bin/env bash
echo "gh $*" >> "${dir}/calls"
for key in "${dir}"/answers/*.key; do
  [ -e "$key" ] || break
  if [ "$(cat "$key")" = "$*" ]; then
    out=$(cat "\${key%.key}.json")
    if [[ "$out" == '{"__fail":'* ]]; then
      echo "gh: $(jq -r .__fail <<<"$out")" >&2
      exit 1
    fi
    if [ "$1" = api ] && [ "$2" != --method ] && [[ "$*" == *" --jq "* ]]; then
      jq -r "\${@: -1}" <<<"$out"
    else
      echo "$out"
    fi
    exit 0
  fi
done
echo "gh: Not Found (HTTP 404): $*" >&2
exit 1
`;
    const npm = `#!/usr/bin/env bash
echo "npm $*" >> "${dir}/calls"
if [ "$1" = view ]; then
  # Like the real registry: a listed version is echoed back; an unlisted
  # version of the existing package prints nothing and exits 0; E404 is a
  # package npm has never seen; anything else is an outage.
  [ -n "\${FAKE_NPM_VIEW_OUTAGE:-}" ] && { echo "npm error code ECONNRESET" >&2; exit 1; }
  [ -n "\${FAKE_NPM_NO_PACKAGE:-}" ] && { echo "npm error code E404" >&2; exit 1; }
  for have in ${npmHas.map((v) => `"${v}"`).join(" ")}; do
    [ "$2" = "@sageox/attest@$have" ] && { echo "$have"; exit 0; }
  done
  exit 0
fi
[ "$1" = publish ] && [ -n "\${FAKE_NPM_PUBLISH_FAILS:-}" ] && exit 1
exit 0
`;
    writeFileSync(join(dir, "bin", "gh"), gh, { mode: 0o755 });
    writeFileSync(join(dir, "bin", "npm"), npm, { mode: 0o755 });
    const out = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", script ?? "exit 99"],
      {
        cwd: dir,
        env: {
          PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
          GITHUB_OUTPUT: join(dir, "output"),
          GITHUB_STEP_SUMMARY: join(dir, "summary"),
          RUNNER_TEMP: dir,
          GITHUB_REPOSITORY: "sageox/attest",
          ...env,
        },
        encoding: "utf8",
      },
    );
    const calls = existsSync(join(dir, "calls"))
      ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n")
      : [];
    const output = existsSync(join(dir, "output")) ? readFileSync(join(dir, "output"), "utf8") : "";
    return { status: out.status, calls, output, dir };
  }

  const stepOf = (each: Job, name: string) => each.steps.find((s) => s.name === name)?.run;
  const R = "repos/sageox/attest";

  describe("immutable release-tag ruleset", () => {
    const script = stepOf(verifyDraft, "Require immutable release tags");
    const ruleset = {
      target: "tag",
      enforcement: "active",
      current_user_can_bypass: "never",
      conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } },
      rules: [{ type: "update" }, { type: "deletion" }],
    };
    const answers = (detail: object) => ({
      [`api ${R}/rulesets`]: [{ id: 7, name: "Immutable release tags", enforcement: "active" }],
      [`api ${R}/rulesets/7`]: detail,
    });

    it("rulesetGateAcceptsTheActiveNoBypassTagRuleset", () => {
      expect(
        run(script, { RELEASE_TAG: "v1.2.3", GITHUB_REF: "refs/heads/main" }, answers(ruleset))
          .status,
      ).toBe(0);
    });

    it("rulesetGateRefusesAMissingWeakenedOrBypassableRuleset", () => {
      const env = { RELEASE_TAG: "v1.2.3", GITHUB_REF: "refs/heads/main" };
      expect(run(script, env, { [`api ${R}/rulesets`]: [] }).status).not.toBe(0);
      expect(
        run(script, env, answers({ ...ruleset, current_user_can_bypass: "always" })).status,
      ).not.toBe(0);
      expect(
        run(script, env, answers({ ...ruleset, rules: [{ type: "deletion" }] })).status,
      ).not.toBe(0);
      expect(
        run(
          script,
          env,
          answers({
            ...ruleset,
            conditions: { ref_name: { include: ["refs/tags/v*"], exclude: ["refs/tags/v0*"] } },
          }),
        ).status,
      ).not.toBe(0);
    });

    it("tagGateRefusesTagsThatAreNotPlainVersions", () => {
      // The version becomes an npm argument: a git spec there would be fetched.
      for (const tag of ["vattacker/payload#abc", "v1.2", "v1.2.3 ", "v1.2.3+build"]) {
        expect(
          run(script, { RELEASE_TAG: tag, GITHUB_REF: "refs/heads/main" }, answers(ruleset)).status,
        ).not.toBe(0);
      }
      expect(
        run(script, { RELEASE_TAG: "v1.2.3-rc.1", GITHUB_REF: "refs/heads/main" }, answers(ruleset))
          .status,
      ).toBe(0);
    });

    it("rulesetGateRefusesATagTheRulesetCannotCover", () => {
      expect(
        run(script, { RELEASE_TAG: "1.2.3", GITHUB_REF: "refs/heads/main" }, answers(ruleset))
          .status,
      ).not.toBe(0);
    });

    it("dispatchGateRunsOnlyMainsReviewedCopyOfTheWorkflow", () => {
      // A tag or branch as the dispatch ref would run that ref's own
      // release.yml; anyone able to create a v* tag could supply one.
      for (const ref of ["refs/tags/v1.2.3", "refs/heads/feature"]) {
        expect(
          run(script, { RELEASE_TAG: "v1.2.3", GITHUB_REF: ref }, answers(ruleset)).status,
        ).not.toBe(0);
      }
    });
  });

  describe("npm environment", () => {
    const script = stepOf(verifyDraft, "Require a main-only npm environment");
    const env = (policy: object, branches: object[]) => ({
      [`api ${R}/environments/npm`]: { deployment_branch_policy: policy },
      [`api ${R}/environments/npm/deployment-branch-policies`]: { branch_policies: branches },
    });
    const custom = { custom_branch_policies: true, protected_branches: false };

    it("environmentGateAcceptsDeploymentsFromMainOnly", () => {
      expect(run(script, {}, env(custom, [{ type: "branch", name: "main" }])).status).toBe(0);
    });

    it("environmentGateRefusesAMissingOpenOrTagAdmittingEnvironment", () => {
      expect(run(script, {}, {}).status).not.toBe(0);
      expect(run(script, {}, env(custom, [])).status).not.toBe(0);
      expect(
        run(
          script,
          {},
          env(custom, [
            { type: "branch", name: "main" },
            { type: "tag", name: "v*" },
          ]),
        ).status,
      ).not.toBe(0);
      expect(
        run(script, {}, env({ custom_branch_policies: false, protected_branches: true }, []))
          .status,
      ).not.toBe(0);
    });
  });

  describe("reviewed draft", () => {
    const script = stepOf(verifyDraft, "Require an existing human-reviewed draft");
    const view = "release view v1.2.3 --repo sageox/attest --json databaseId,isDraft,name,tagName";
    const draft = { databaseId: 42, isDraft: true, name: "v1.2.3", tagName: "v1.2.3" };

    it("draftGateHandsOnTheIdOfAMatchingDraft", () => {
      const result = run(script, { RELEASE_TAG: "v1.2.3" }, { [view]: draft });
      expect(result.status).toBe(0);
      expect(result.output).toContain("release_id=42");
    });

    it("draftGateLetsAFullRerunThroughOnceTheReleaseIsImmutable", () => {
      const env = { RELEASE_TAG: "v1.2.3" };
      const live = { [view]: { ...draft, isDraft: false } };
      const immutable = run(script, env, {
        ...live,
        [`api ${R}/releases/42`]: { draft: false, immutable: true },
      });
      expect(immutable.status).toBe(0);
      expect(immutable.output).toContain("release_id=42");
      expect(
        run(script, env, { ...live, [`api ${R}/releases/42`]: { draft: false, immutable: false } })
          .status,
      ).not.toBe(0);
    });

    it("draftGateRefusesAMissingOrMisnamedRelease", () => {
      const env = { RELEASE_TAG: "v1.2.3" };
      expect(run(script, env, { [view]: { ...draft, name: "Release 1.2.3" } }).status).not.toBe(0);
      expect(run(script, env, {}).status).not.toBe(0);
    });
  });

  describe("publishing the release", () => {
    const script = stepOf(publishRelease, "Publish the approved draft");
    const sha = "a".repeat(40);
    const env = { RELEASE_TAG: "v1.2.3", APPROVED_RELEASE_ID: "42", PLANNED_SHA: sha };
    const draft = { id: 42, tag_name: "v1.2.3", name: "v1.2.3", draft: true, immutable: false };
    const published = { ...draft, draft: false, immutable: true };
    const tagRef = { [`api ${R}/git/ref/tags/v1.2.3`]: { object: { sha, type: "commit" } } };
    const patch = `api --method PATCH ${R}/releases/42 -F draft=false`;

    it("publishGateFlipsTheTestedDraftAndRequiresImmutability", () => {
      const result = run(script, env, {
        [`api ${R}/releases/42`]: draft,
        ...tagRef,
        [patch]: published,
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain(`gh ${patch}`);
      const mutable = run(script, env, {
        [`api ${R}/releases/42`]: draft,
        ...tagRef,
        [patch]: { ...published, immutable: false },
      });
      expect(mutable.status).not.toBe(0);
    });

    it("publishGateRerunAcceptsTheAlreadyImmutableReleaseWithoutChangingIt", () => {
      const result = run(script, env, { [`api ${R}/releases/42`]: published, ...tagRef });
      expect(result.status).toBe(0);
      expect(result.calls.some((call) => call.includes("PATCH"))).toBe(false);
    });

    it("publishGateRefusesAMovedTagOrAMutablePublishedRelease", () => {
      const moved = {
        [`api ${R}/git/ref/tags/v1.2.3`]: { object: { sha: "b".repeat(40), type: "commit" } },
      };
      const movedRun = run(script, env, {
        [`api ${R}/releases/42`]: draft,
        ...moved,
        [patch]: published,
      });
      expect(movedRun.status).not.toBe(0);
      expect(movedRun.calls.some((call) => call.includes("PATCH"))).toBe(false);
      expect(
        run(script, env, {
          [`api ${R}/releases/42`]: { ...published, immutable: false },
          ...tagRef,
        }).status,
      ).not.toBe(0);
      expect(run(script, { ...env, APPROVED_RELEASE_ID: "42; true" }, {}).status).not.toBe(0);
    });

    it("publishGatePeelsAnAnnotatedTagToItsCommit", () => {
      const annotated = {
        [`api ${R}/git/ref/tags/v1.2.3`]: { object: { sha: "c".repeat(40), type: "tag" } },
        [`api ${R}/git/tags/${"c".repeat(40)} --jq .object.sha`]: { object: { sha } },
      };
      const result = run(script, env, { [`api ${R}/releases/42`]: published, ...annotated });
      expect(result.status).toBe(0);
    });
  });

  describe("release drift", () => {
    const drift = z
      .object({ jobs: z.record(z.string(), job) })
      .parse(parse(readFileSync(join(workflowsDir, "release-drift.yml"), "utf8")));
    const script = stepOf(jobOf(drift as typeof release, "check-drift"), "Check for release drift");
    const main = (version: string) => ({
      [`api ${R}/contents/package.json?ref=main --jq .content`]: {
        content: Buffer.from(JSON.stringify({ version })).toString("base64"),
      },
    });
    const releaseOf = (version: string, draft = false) => ({
      [`api ${R}/releases/tags/v${version}`]: { tag_name: `v${version}`, draft },
    });

    it("driftCheckIsInertOutsideThePublicRepository", () => {
      for (const each of Object.values(drift.jobs)) expect(each.if).toBe(PUBLIC_REPO_GUARD);
    });

    it("driftCheckIsQuietWhenMainsVersionIsReleasedOnGitHubAndNpm", () => {
      const result = run(script, {}, { ...main("1.2.3"), ...releaseOf("1.2.3") }, ["1.2.3"]);
      expect(result.status).toBe(0);
      expect(result.output).toContain("drift=false");
    });

    it("driftCheckFlagsAnUnreleasedBumpOrAReleaseMissingFromNpm", () => {
      const bumped = run(script, {}, { ...main("1.2.4"), ...releaseOf("1.2.3") }, ["1.2.3"]);
      expect(bumped.output).toContain("drift=true");
      const drafted = run(script, {}, { ...main("1.2.4"), ...releaseOf("1.2.4", true) }, []);
      expect(drafted.output).toContain("drift=true");
      const unpublished = run(script, {}, { ...main("1.2.3"), ...releaseOf("1.2.3") }, []);
      expect(unpublished.output).toContain("drift=true");
    });

    it("driftCheckFlagsALatestStableReleaseMissingFromNpmBehindAPrerelease", () => {
      const result = run(
        script,
        {},
        {
          ...main("1.3.0-rc.1"),
          ...releaseOf("1.3.0-rc.1"),
          [`api ${R}/releases/latest --jq .tag_name`]: { tag_name: "v1.2.2" },
        },
        ["1.3.0-rc.1"],
      );
      expect(result.output).toContain("drift=true");
    });

    it("driftCheckNeverHandsNpmANonVersionLatestTag", () => {
      const hostile = run(
        script,
        {},
        {
          ...main("1.2.3"),
          ...releaseOf("1.2.3"),
          [`api ${R}/releases/latest --jq .tag_name`]: {
            tag_name: `vattacker/payload#${"a".repeat(40)}`,
          },
        },
        ["1.2.3"],
      );
      expect(hostile.status).not.toBe(0);
      expect(hostile.calls.some((call) => call.includes("attacker"))).toBe(false);
    });

    it("driftCheckStopsOnAnNpmOutageInsteadOfReportingDrift", () => {
      const outage = run(
        script,
        { FAKE_NPM_VIEW_OUTAGE: "1" },
        { ...main("1.2.3"), ...releaseOf("1.2.3") },
      );
      expect(outage.status).not.toBe(0);
      expect(outage.output).not.toContain("drift=");
    });

    it("driftCheckStopsOnALookupOutageInsteadOfReportingDrift", () => {
      const outage = run(
        script,
        {},
        {
          ...main("1.2.3"),
          [`api ${R}/releases/tags/v1.2.3`]: { __fail: "HTTP 503: Service Unavailable" },
        },
      );
      expect(outage.status).not.toBe(0);
      expect(outage.output).not.toContain("drift=");
    });

    it("driftCheckCountsAPublishedPrereleaseAsReleased", () => {
      // `releases/latest` skips prereleases; the check looks the version up by tag.
      const rc = run(script, {}, { ...main("1.2.3-rc.1"), ...releaseOf("1.2.3-rc.1") }, [
        "1.2.3-rc.1",
      ]);
      expect(rc.output).toContain("drift=false");
    });
  });

  describe("recovering after the release went public", () => {
    it("fullRerunPassesTheDraftGateThenThePublishGateWithoutChangingTheRelease", () => {
      const sha = "a".repeat(40);
      const view =
        "release view v1.2.3 --repo sageox/attest --json databaseId,isDraft,name,tagName";
      const live = { id: 42, tag_name: "v1.2.3", name: "v1.2.3", draft: false, immutable: true };
      const answers = {
        [view]: { databaseId: 42, isDraft: false, name: "v1.2.3", tagName: "v1.2.3" },
        [`api ${R}/releases/42`]: live,
        [`api ${R}/git/ref/tags/v1.2.3`]: { object: { sha, type: "commit" } },
      };
      const draftGate = run(
        stepOf(verifyDraft, "Require an existing human-reviewed draft"),
        { RELEASE_TAG: "v1.2.3" },
        answers,
      );
      expect(draftGate.status).toBe(0);
      const id = /release_id=(\d+)/.exec(draftGate.output)?.[1] ?? "";
      expect(id).toBe("42");
      const publishGate = run(
        stepOf(publishRelease, "Publish the approved draft"),
        { RELEASE_TAG: "v1.2.3", APPROVED_RELEASE_ID: id, PLANNED_SHA: sha },
        answers,
      );
      expect(publishGate.status).toBe(0);
      expect(publishGate.calls.some((call) => call.includes("PATCH"))).toBe(false);
    });
  });

  describe("publishing to npm", () => {
    const script = publishNpm.steps.find((s) => s.run?.includes("npm publish"))?.run;
    const env = { TARBALL: "sageox-attest-1.2.3.tgz" };

    it("npmPublishRerunSkipsAVersionNpmAlreadyHas", () => {
      const result = run(script, { ...env, RELEASE_TAG: "v1.2.3" }, {}, ["1.2.3"]);
      expect(result.status).toBe(0);
      expect(result.calls.some((call) => call.startsWith("npm publish"))).toBe(false);
    });

    it("npmPublishTreatsAnEmptyAnswerAsMissingAndPublishes", () => {
      // An existing package answers nothing (exit 0) for a version it lacks;
      // trusting the exit status would skip this publish forever.
      const result = run(script, { ...env, RELEASE_TAG: "v1.2.3" }, {}, ["1.2.2"]);
      expect(result.status).toBe(0);
      expect(result.calls.some((call) => call.startsWith("npm publish"))).toBe(true);
      const first = run(script, { ...env, RELEASE_TAG: "v1.2.3", FAKE_NPM_NO_PACKAGE: "1" }, {});
      expect(first.calls.some((call) => call.startsWith("npm publish"))).toBe(true);
    });

    it("npmPublishStopsOnARegistryOutageWithoutPublishing", () => {
      const outage = run(script, { ...env, RELEASE_TAG: "v1.2.3", FAKE_NPM_VIEW_OUTAGE: "1" }, {});
      expect(outage.status).not.toBe(0);
      expect(outage.calls.some((call) => call.startsWith("npm publish"))).toBe(false);
    });

    it("npmPublishFailureFailsTheStepAndClaimsNothing", () => {
      const failed = run(
        script,
        { ...env, RELEASE_TAG: "v1.2.3", FAKE_NPM_PUBLISH_FAILS: "1" },
        {},
      );
      expect(failed.status).not.toBe(0);
      expect(existsSync(join(failed.dir, "summary"))).toBe(false);
    });

    it("npmPublishSendsStableVersionsToLatestAndPrereleasesToNext", () => {
      const stable = run(script, { ...env, RELEASE_TAG: "v1.2.3" }, {});
      expect(stable.calls.filter((call) => call.startsWith("npm publish"))).toEqual([
        `npm publish ${stable.dir}/pack/sageox-attest-1.2.3.tgz --provenance --access public --tag latest --ignore-scripts`,
      ]);
      const rc = run(
        script,
        { TARBALL: "sageox-attest-1.2.3-rc.1.tgz", RELEASE_TAG: "v1.2.3-rc.1" },
        {},
      );
      expect(rc.calls.find((call) => call.startsWith("npm publish"))).toContain("--tag next");
    });
  });
});
