import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AttestError } from "../../../src/app/errors.js";
import { pruneShuruInstances } from "../../../src/backends/shuru/prune.js";

/**
 * The CLI is a stand-in script: a real `shuru prune` reclaims instance data on
 * this machine, which a concurrent run may be using.
 */

/** `shuru --help` on a release that still ships `prune` (verbatim, 0.7.0). */
const HELP_WITH_PRUNE = `microVM sandbox for AI agents

Usage: shuru <COMMAND>

Commands:
  run         Boot a VM and run a command inside it
  init        Download or update OS image assets
  upgrade     Upgrade shuru to the latest release (CLI + OS image)
  checkpoint  Manage disk checkpoints
  prune       Remove leftover instance data from crashed VMs
  help        Print this message or the help of the given subcommand(s)

Options:
  -h, --help     Print help
  -V, --version  Print version
`;

/** `shuru --help` on a release that removed it (verbatim, 0.11.0). */
const HELP_WITHOUT_PRUNE = `microVM sandbox for AI agents

Usage: shuru <COMMAND>

Commands:
  run         Boot a VM and run a command inside it
  init        Download or update OS image assets
  upgrade     Upgrade shuru to the latest release (CLI + OS image)
  checkpoint  Manage disk checkpoints
  recipe      Browse and inspect recipes (RFC 0005)
  help        Print this message or the help of the given subcommand(s)

Options:
  -h, --help     Print help
  -V, --version  Print version
`;

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

interface FakeShuru {
  binary: string;
  invocations(): string[];
}

/**
 * The old generation reports on stderr and exits 0; the current one rejects
 * the subcommand with clap's own wording and exit code.
 */
function fakeShuru(options: {
  help: string;
  helpExit?: number;
  prune: { stderr: string; exit: number };
}): FakeShuru {
  const dir = mkdtempSync(join(tmpdir(), "shuru-prune-cli-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "invocations.log");
  writeFileSync(join(dir, "help.txt"), options.help);
  writeFileSync(join(dir, "prune.txt"), options.prune.stderr);
  const binary = join(dir, "shuru");
  writeFileSync(
    binary,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$1" >> '${log}'`,
      'case "$1" in',
      `  --help) cat '${join(dir, "help.txt")}'; exit ${options.helpExit ?? 0} ;;`,
      `  prune) cat '${join(dir, "prune.txt")}' >&2; exit ${options.prune.exit} ;;`,
      "esac",
      "exit 64",
      "",
    ].join("\n"),
  );
  chmodSync(binary, 0o755);
  return {
    binary,
    invocations: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

const CURRENT_SHURU_REJECTS_PRUNE = {
  stderr:
    "error: unrecognized subcommand 'prune'\n\nUsage: shuru <COMMAND>\n\nFor more information, try '--help'.\n",
  exit: 2,
};

function captureFailure(run: () => unknown): AttestError {
  try {
    run();
  } catch (err) {
    if (err instanceof AttestError) return err;
    throw err;
  }
  throw new Error("expected the prune to fail");
}

describe("the Shuru half of `attest prune` across supported Shuru versions", () => {
  it("aShuruWithNoPruneSubcommandIsSkippedWithOneLineInsteadOfFailingTheCleanup", () => {
    const shuru = fakeShuru({ help: HELP_WITHOUT_PRUNE, prune: CURRENT_SHURU_REJECTS_PRUNE });

    const result = pruneShuruInstances(() => shuru.binary);

    expect(result.output.split("\n")).toEqual([
      "attest: skipped `shuru prune`: this Shuru has no such command, because it frees a VM's instance data itself when the run ends.",
    ]);
    expect(shuru.invocations()).toEqual(["--help"]);
  });

  it("aShuruThatStillHasPruneIsAskedToPruneAndItsStderrReportIsPassedThrough", () => {
    const shuru = fakeShuru({
      help: HELP_WITH_PRUNE,
      prune: { stderr: "shuru: removed 3 orphaned instance(s)\n", exit: 0 },
    });

    const result = pruneShuruInstances(() => shuru.binary);

    expect(result.output).toBe("shuru: removed 3 orphaned instance(s)\n");
    expect(shuru.invocations()).toEqual(["--help", "prune"]);
  });

  it("aPruneThatFailsOnAShuruThatHasItStillFailsTheCleanup", () => {
    const shuru = fakeShuru({
      help: HELP_WITH_PRUNE,
      prune: { stderr: "shuru: cannot read the data directory\n", exit: 1 },
    });

    const failure = captureFailure(() => pruneShuruInstances(() => shuru.binary));

    expect(failure.diagnostics[0]?.code).toBe("attest.backend.shuru.prune-failed");
    expect(failure.message).toContain("prune` exited 1: shuru: cannot read the data directory");
  });

  it("aShuruWhoseCommandListCannotBeReadFailsRatherThanClaimingThereWasNothingToReclaim", () => {
    const shuru = fakeShuru({
      help: "shuru: cannot open its data directory\n",
      helpExit: 1,
      prune: CURRENT_SHURU_REJECTS_PRUNE,
    });

    const failure = captureFailure(() => pruneShuruInstances(() => shuru.binary));

    expect(failure.diagnostics[0]?.code).toBe("attest.backend.shuru.prune-failed");
    expect(failure.message).toContain("--help` exited 1");
    expect(shuru.invocations()).toEqual(["--help"]);
  });
});
