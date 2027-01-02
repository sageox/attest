import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, isAbsolute, join, posix, relative, sep } from "node:path";

import { z } from "zod";

import { pathSegmentSchema } from "../contracts/json.js";

import { assertRunIdSegment } from "../events/run-dir.js";
import { writeRunFileAtomic } from "../events/run-file.js";
import { ATTEST_VERSION, ENGINE_NAME } from "../version.js";
import { type RunLabels, runLabelsSchema } from "./labels.js";

export const RUN_ADMISSION_FILENAME = "run-admission.json";
export const RUN_ADMISSION_VERSION = 1;

/**
 * Bounds the commit gap between published runs that a consumer can attribute.
 * 120 sha-only entries (~5 KiB) leave most of the 16 KiB extensions budget
 * for references and caller extensions.
 */
const FIRST_PARENT_MAX_COMMITS = 120;
/** The v1 contract's bound on one extension string. */
const FIRST_PARENT_ENTRY_MAX_BYTES = 1024;
// ASCII-only, so an entry's length is its byte count, and never a space,
// which separates an entry's fields.
const FIRST_PARENT_REFERENCE = /^[A-Za-z0-9_.:-]{1,128}$/;
const FIRST_PARENT_ENTRY = /^[0-9a-f]{40}(?: [A-Za-z0-9_.:-]{1,128})*$/;
const SHA1 = /^[0-9a-f]{40}$/;
/**
 * spawnSync's 1 MiB default is too small for first-parent history: 120
 * squash-merge messages from one busy repository measured 0.6 MiB. An overflow
 * fails the probe, which would silently drop attribution.
 */
const GIT_OUTPUT_MAX_BYTES = 32 * 1024 * 1024;

const producerShape = { name: z.string().min(1), version: z.string().min(1) };
const gitShape = {
  branch: z.string().min(1).nullable(),
  commitSha: z
    .string()
    .regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/)
    .nullable(),
  dirty: z.boolean().nullable(),
  /** Newest first from HEAD, each `<sha40>[ <reference>...]`. Absent when unknown. */
  firstParent: z
    .array(z.string().max(FIRST_PARENT_ENTRY_MAX_BYTES).regex(FIRST_PARENT_ENTRY))
    .min(1)
    .max(FIRST_PARENT_MAX_COMMITS)
    .optional(),
};
const admissionShape = {
  version: z.literal(RUN_ADMISSION_VERSION),
  runId: pathSegmentSchema,
  startedAt: z.iso.datetime(),
  corpusKey: z.string().min(1),
  /** What the person who started the run called it. Absent when they said nothing. */
  labels: runLabelsSchema.optional(),
};

// Consumers attribute a move by walking this list from the run's own commit,
// so a list that starts anywhere else, or describes a tree that differs from
// every commit in it, would credit the wrong people.
function firstParentStartsAtCleanHead({
  git,
}: {
  git: { commitSha: string | null; dirty: boolean | null; firstParent?: string[] };
}): boolean {
  return (
    git.firstParent === undefined ||
    // Zod still refines after a failed `.min(1)`, so the list may be empty here.
    (git.dirty === false && git.firstParent[0]?.slice(0, 40) === git.commitSha)
  );
}
const FIRST_PARENT_REFINEMENT = {
  message: "first-parent history must start at a clean admitted HEAD",
  path: ["git", "firstParent"],
};

const runAdmissionWriterSchema = z
  .strictObject({
    ...admissionShape,
    producer: z.strictObject(producerShape),
    git: z.strictObject(gitShape),
  })
  .refine(firstParentStartsAtCleanHead, FIRST_PARENT_REFINEMENT);

// Not strict: an admission another release wrote may carry fields added since.
const runAdmissionReaderSchema = z
  .object({
    ...admissionShape,
    producer: z.object(producerShape),
    git: z.object(gitShape),
  })
  .refine(firstParentStartsAtCleanHead, FIRST_PARENT_REFINEMENT);

export type RunAdmission = z.infer<typeof runAdmissionWriterSchema>;

/**
 * Consumers hash this into every scenario identity, so it must survive corpus
 * edits (a content hash would re-key every scenario on every commit) while
 * telling two corpora in one repository apart. `path` is the POSIX features
 * directory, relative to the checkout root when Git names one, else to the app directory.
 */
export function publicationCorpusKey(scope: { repository: string | null; path: string }): string {
  return scope.repository === null
    ? `attest:${scope.path}`
    : `attest:${scope.repository}:${scope.path}`;
}

export function appRelativeFeaturesPath(corpusRoot: string | null, featuresDir: string): string {
  return posix.join(corpusRoot ?? ".", featuresDir);
}

/**
 * `owner/repo` from a Git remote URL. Host and userinfo are dropped, so a CI
 * remote that embeds a token never reaches a published document. A local
 * remote keeps only its directory name, never a machine-specific path.
 */
export function repositoryNameFromRemote(remote: string): string | null {
  const helper = HELPER_TRANSPORT.exec(remote);
  if (helper !== null) return helperRepositoryName(helper[1], remote.slice(helper[0].length));
  // Nothing from a query or fragment is ever a repository name. An `@` in
  // there leaves no way to tell a doubled-scheme remote, whose userinfo is in
  // the path before it, from a plain URL: neither side is safe to record.
  const [head, tail] = splitAtQueryOrFragment(remote);
  if (USERINFO_DELIMITER.test(tail)) return null;
  // A drive letter first: `C://work/me/repo` is a path, not a URL whose
  // scheme is `c` and whose host would be dropped while `me` was kept.
  const scheme = WINDOWS_DRIVE.test(head) ? "" : (/^[a-z][a-z0-9+.-]*:\/\//i.exec(head)?.[0] ?? "");
  const rest = afterUserinfo(head.slice(scheme.length));
  let path: string;
  if (scheme !== "") {
    let url: URL;
    try {
      url = new URL(scheme + rest);
    } catch {
      return null;
    }
    path = url.protocol === "file:" ? basename(url.pathname) : url.pathname;
  } else if (WINDOWS_DRIVE.test(head) || rest.includes("\\")) {
    // Checked before scp-like: `C:\Users\me\repo` would otherwise read as
    // host `C` and publish the rest of the path. Any backslash marks a
    // Windows path (UNC, relative, drive-relative `C:Users\me\repo`); no
    // host's scp-like path holds one. `C:org/repo` stays scp-like: nothing
    // tells it from a one-letter host alias.
    path = localDirectoryName(rest);
  } else {
    // scp-like `host:path`; anything else is a local filesystem path.
    const scp = /^[^/:]+:(.+)$/.exec(rest);
    path = scp !== null ? scp[1] : localDirectoryName(rest);
  }
  const name = path.replace(/\.git\/?$/, "").replace(/^\/+|\/+$/g, "");
  return name.length > 0 ? name : null;
}

// Git's `<transport>::<address>` form, which hands the address to a remote
// helper. Git lets a helper's name start with a digit, unlike a URL scheme.
const HELPER_TRANSPORT = /^([a-z0-9][a-z0-9+.-]*)::/i;

// Whitespace or anything a shell reads as more than a literal: an address
// holding one is a command line, or may be passed to one.
const COMMAND_SYNTAX = /[\s"'`$;|&<>(){}[\]\\!*~^]/;

// What a hosted repository's name is made of (CodeCommit allows exactly
// this). A last segment with anything else, a `host:port` included, is
// dropped rather than guessed at.
const HELPER_REPOSITORY_NAME = /^[a-z0-9._-]+$/i;

/**
 * Only the last path segment of a helper's URL address: the helper decides what
 * the rest means (`codecommit::<region>://<repo>`). `ext::` always takes a command.
 */
function helperRepositoryName(transport: string, address: string): string | null {
  if (transport.toLowerCase() === "ext" || COMMAND_SYNTAX.test(address)) return null;
  const [head, tail] = splitAtQueryOrFragment(address);
  if (USERINFO_DELIMITER.test(tail)) return null;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(head)?.[0];
  if (scheme === undefined) return null;
  const name = localDirectoryName(afterUserinfo(head.slice(scheme.length))).replace(/\.git$/, "");
  return HELPER_REPOSITORY_NAME.test(name) ? name : null;
}

const WINDOWS_DRIVE = /^[a-z]:[\\/]/i;

// Both separators on every platform: the remote string may have been written
// on Windows whatever machine reads it, so `node:path`'s basename, which only
// knows the local separator, would keep a whole `..\me\repo`.
function localDirectoryName(path: string): string {
  return (
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ?? ""
  );
}

// `%40` counts as `@` because a consumer may decode it, and so does `%2540`
// at any depth of re-encoding.
const USERINFO_DELIMITER = /@|%(?:25)*40/i;

function splitAtQueryOrFragment(remote: string): [head: string, tail: string] {
  const at = remote.search(/[?#]/);
  return at < 0 ? [remote, ""] : [remote.slice(0, at), remote.slice(at)];
}

/**
 * Cuts the raw string at its last `@` before anything parses it: a malformed
 * remote (`u:token@host/o/r`, a doubled scheme) can put userinfo in what a
 * parser reads as the path, and cutting after the parse misses an `@` the parse
 * normalized away. A path that really contains `@` loses its head: a less
 * specific key, never a credential.
 */
function afterUserinfo(remote: string): string {
  const decoded = remote.replace(new RegExp(USERINFO_DELIMITER.source, "gi"), "@");
  return decoded.slice(decoded.lastIndexOf("@") + 1);
}

/** Export reads the key back from the admission and never re-probes Git. */
export function capturePublicationCorpusKey(opts: {
  appDir: string;
  /** POSIX acceptance root relative to `appDir` ("." when they coincide). */
  corpusRoot: string;
  /** POSIX features directory relative to the acceptance root. */
  featuresDir: string;
}): string {
  const appRelative = appRelativeFeaturesPath(opts.corpusRoot, opts.featuresDir);
  const toplevel = git(opts.appDir, "rev-parse", "--show-toplevel")?.output;
  if (!toplevel) return publicationCorpusKey({ repository: null, path: appRelative });
  // Git reports the physical toplevel, so resolve the app directory the same
  // way before relating them (macOS tmpdirs sit behind a /var symlink).
  const native = relative(
    realpathSync(toplevel),
    join(realpathSync(opts.appDir), ...appRelative.split("/")),
  );
  const fromRoot = native.split(sep).join("/");
  // An absolute result (another Windows drive) or an escape would publish a
  // machine-specific path; the app-relative spelling is the honest fallback.
  const inCheckout = fromRoot.length > 0 && !isAbsolute(native) && !fromRoot.startsWith("../");
  const remote = git(opts.appDir, "remote", "get-url", "origin")?.output;
  return publicationCorpusKey({
    repository: remote ? repositoryNameFromRemote(remote) : null,
    path: inCheckout ? fromRoot : appRelative,
  });
}

export function parseRunAdmission(input: unknown): RunAdmission {
  const result = runAdmissionReaderSchema.safeParse(input);
  if (!result.success) throw new Error(`invalid run admission: ${result.error.message}`);
  return result.data;
}

function git(cwd: string, ...args: string[]): { output: string } | null {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
  });
  if (result.status !== 0) return null;
  return { output: result.stdout.trim() };
}

export function captureGroupCount(pattern: RegExp): number {
  // An empty alternative matches any input, so the match's length counts the
  // groups without running the pattern against real text.
  const match = new RegExp(`${pattern.source}|`, pattern.flags.replace(/[gy]/g, "")).exec("");
  return (match?.length ?? 1) - 1;
}

// Global so every match in a message is found, and never sticky: a squash
// merge inlines its PR body, so references are not always trailers.
function referenceScanner(pattern: RegExp): RegExp {
  const groups = captureGroupCount(pattern);
  if (groups !== 1)
    throw new Error(
      `firstParentReferences must have exactly one capture group, the reference; ${String(pattern)} has ${groups}`,
    );
  return new RegExp(pattern.source, `${pattern.flags.replace(/[gy]/g, "")}g`);
}

/** `<sha>` plus each distinct reference its message names, first seen first, cut to whole references within the bound. */
function firstParentEntry(sha: string, message: string, references: RegExp | undefined): string {
  if (references === undefined) return sha;
  let entry = sha;
  const seen = new Set<string>();
  for (const [, reference] of message.matchAll(references)) {
    // A capture that is absent or not a plain token is not a reference this
    // contract can carry; skipping it keeps the commit's other references.
    if (reference === undefined || !FIRST_PARENT_REFERENCE.test(reference)) continue;
    if (seen.has(reference)) continue;
    seen.add(reference);
    if (entry.length + 1 + reference.length > FIRST_PARENT_ENTRY_MAX_BYTES) break;
    entry += ` ${reference}`;
  }
  return entry;
}

/** Null when any part cannot be read: a consumer must never receive a partial or garbled list. */
function captureFirstParent(
  cwd: string,
  head: string,
  references: RegExp | undefined,
): string[] | null {
  const depth = String(FIRST_PARENT_MAX_COMMITS);
  const log = git(
    cwd,
    // `log.showSignature` prints signature checks between records, and color
    // config can wrap fields in escapes; pin both so user config cannot
    // reshape what the parse reads.
    "-c",
    "log.showSignature=false",
    "log",
    "--no-show-signature",
    "--no-color",
    "--first-parent",
    "-n",
    depth,
    "--format=%H%x1f%B%x1e",
    "HEAD",
  );
  // Messages are author-controlled and may contain the separators, forging a
  // record. Git's own sha list is the authority the parse must reproduce.
  const revisions = git(cwd, "rev-list", "--first-parent", "-n", depth, "HEAD");
  if (log === null || revisions === null) return null;
  const records = log.output.split("\x1e");
  // Every record is terminated, so the final piece is empty.
  if (records.pop() !== "") return null;
  const commits: Array<{ sha: string; message: string }> = [];
  for (const record of records) {
    const separator = record.indexOf("\x1f");
    if (separator < 0) return null;
    commits.push({
      sha: record.slice(0, separator).trimStart(),
      message: record.slice(separator + 1),
    });
  }
  const shas = commits.map((commit) => commit.sha);
  // The contract carries SHA-1 ids; a SHA-256 repository publishes no history
  // rather than one every consumer rejects. HEAD moving between probes shows
  // up as a first sha that is not the admitted commit.
  if (
    shas.join("\n") !== revisions.output ||
    shas[0] !== head ||
    !shas.every((sha) => SHA1.test(sha))
  )
    return null;
  return commits.map((commit) => firstParentEntry(commit.sha, commit.message, references));
}

/** Captures Git before dispatch; export must never inspect a later checkout. */
export function captureRunAdmission(opts: {
  runId: string;
  cwd: string;
  startedAt: string;
  corpusKey: string;
  /**
   * Names the references each first-parent commit message carries, such as
   * ticket or session ids: every match's single capture group is one
   * reference. Absent, the history is shas only.
   */
  firstParentReferences?: RegExp;
  labels?: RunLabels;
}): RunAdmission {
  // Checked before Git is probed, so a bad pattern fails every run alike.
  const references =
    opts.firstParentReferences === undefined
      ? undefined
      : referenceScanner(opts.firstParentReferences);
  const branch = git(opts.cwd, "symbolic-ref", "--quiet", "--short", "HEAD")?.output || null;
  const commitSha = git(opts.cwd, "rev-parse", "HEAD")?.output || null;
  const dirtyOutput = git(opts.cwd, "status", "--porcelain");
  // An empty porcelain response is the affirmative clean-tree result; only a failed probe is unknown.
  const dirty = dirtyOutput === null ? null : dirtyOutput.output.length > 0;
  // A dirty tree ran code no commit describes, so its history would credit
  // HEAD's authors for changes they did not make.
  const firstParent =
    dirty === false && commitSha !== null
      ? captureFirstParent(opts.cwd, commitSha, references)
      : null;
  return {
    version: RUN_ADMISSION_VERSION,
    runId: opts.runId,
    producer: { name: ENGINE_NAME, version: ATTEST_VERSION },
    git: { branch, commitSha, dirty, ...(firstParent === null ? {} : { firstParent }) },
    startedAt: opts.startedAt,
    corpusKey: opts.corpusKey,
    ...(opts.labels === undefined ? {} : { labels: opts.labels }),
  };
}

export function runAdmissionPath(runsRoot: string, runId: string): string {
  return join(runsRoot, assertRunIdSegment(runId), RUN_ADMISSION_FILENAME);
}

export function writeRunAdmissionFile(runsRoot: string, admission: RunAdmission): string {
  const result = runAdmissionWriterSchema.safeParse(admission);
  if (!result.success) throw new Error(`invalid run admission: ${result.error.message}`);
  const dir = join(runsRoot, assertRunIdSegment(admission.runId));
  return writeRunFileAtomic(
    dir,
    RUN_ADMISSION_FILENAME,
    Buffer.from(`${JSON.stringify(admission, null, 2)}\n`),
  );
}
