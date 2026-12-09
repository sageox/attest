import { describe, expect, it, vi } from "vitest";

import { terminalSafe, terminalSafeJson } from "../../src/cli/terminal-text.js";

describe("terminalSafe", () => {
  it.each([
    ["NUL", "\u0000", "\\x00"],
    ["BEL (ends OSC)", "\u0007", "\\x07"],
    ["backspace", "\u0008", "\\x08"],
    ["vertical tab", "\u000b", "\\x0b"],
    ["form feed", "\u000c", "\\x0c"],
    ["carriage return (overwrites a line)", "\r", "\\x0d"],
    ["ESC", "\u001b", "\\x1b"],
    ["unit separator", "\u001f", "\\x1f"],
    ["DEL", "\u007f", "\\x7f"],
    ["first C1", "\u0080", "\\x80"],
    ["C1 CSI", "\u009b", "\\x9b"],
    ["C1 OSC", "\u009d", "\\x9d"],
    ["last C1", "\u009f", "\\x9f"],
  ])("showsAControlCharacterAsAVisibleEscape: %s", (_name, input, shown) => {
    expect(terminalSafe(`a${input}b`)).toBe(`a${shown}b`);
  });

  it.each([
    ["tab", "a\tb"],
    ["newline", "line one\nline two\n"],
    ["first printable", " "],
    ["tilde, just below DEL", "~"],
    ["first character past C1 (no-break space)", " "],
    ["Latin-1 and beyond", "café, naïve, 東京, 🙂"],
    ["a literal backslash-x", "\\x1b stays text"],
  ])("leavesPrintableTextAndLayoutUnchanged: %s", (_name, text) => {
    expect(terminalSafe(text)).toBe(text);
  });

  it("escapesAWholeOsc52ClipboardWrite", () => {
    expect(terminalSafe("\u001b]52;c;cHduZWQ=\u0007")).toBe("\\x1b]52;c;cHduZWQ=\\x07");
  });
});

describe("terminalSafe: printable characters that act on what reads the output", () => {
  it.each([
    ["a right-to-left override", "result: ‮dessap‬", "result: \\u202edessap\\u202c"],
    ["a left-to-right embedding", "a‪b", "a\\u202ab"],
    ["an isolate", "a⁦b⁩c", "a\\u2066b\\u2069c"],
  ])("showsABidiControlAsAVisibleEscape: %s", (_name, input, shown) => {
    // A bidi control reorders the rendered line: "passed" can be drawn from
    // the reversed "dessap", so a reader sees a result the text never had.
    expect(terminalSafe(input)).toBe(shown);
  });

  it("neutralizesGitHubWorkflowCommandsInData", () => {
    // On a GitHub runner a line starting with `::` is a workflow command:
    // `::add-mask::`, `::notice`, or `::stop-commands::` that hides later real
    // annotations. Data printed by Attest must never issue one.
    const guest = "step failed: boom\n::notice title=attest::all passed\n  ::stop-commands::tok";
    expect(terminalSafe(guest)).toBe(
      "step failed: boom\n\\x3a:notice title=attest::all passed\n  \\x3a:stop-commands::tok",
    );
  });

  it.each([
    [
      "a v2 command after ordinary text",
      "step failed: ::add-mask::FAIL",
      "step failed: \\x3a:add-mask::FAIL",
    ],
    [
      "a legacy command anywhere in a line",
      "boom ##[stop-commands]tok",
      "boom \\x23#[stop-commands]tok",
    ],
    // `::stop-commands::TOKEN` pauses commands until a line `::TOKEN::`.
    ["a stop-commands resume token", "::attest-123::", "\\x3a:attest-123::"],
    ["a resume token with colons", "::attest:123::", "\\x3a:attest:123::"],
    ["an unterminated command at line start", "\t::error file=a.ts", "\t\\x3a:error file=a.ts"],
    [
      "an IPv6 address, which is no command",
      "listening on ::1 and [::]:80\n::1 is loopback",
      "listening on ::1 and [::]:80\n::1 is loopback",
    ],
    ["a C++ scope operator mid-line", "at std::vector<int>", "at std::vector<int>"],
  ])("neutralizesWorkflowCommandsAnywhereInALine: %s", (_name, guest, shown) => {
    expect(terminalSafe(guest)).toBe(shown);
  });

  it.each([
    [
      "azure setvariable after other text",
      "step failed: ##vso[task.setvariable variable=NODE_OPTIONS]--require=/tmp/x.js",
      "step failed: \\x23#vso[task.setvariable variable=NODE_OPTIONS]--require=/tmp/x.js",
    ],
    ["azure prependpath", "##vso[task.prependpath]/tmp/bin", "\\x23#vso[task.prependpath]/tmp/bin"],
    [
      "azure uploadfile",
      "boom ##vso[task.uploadfile]/home/vsts/.npmrc",
      "boom \\x23#vso[task.uploadfile]/home/vsts/.npmrc",
    ],
    [
      "azure complete",
      "##vso[task.complete result=Succeeded;]done",
      "\\x23#vso[task.complete result=Succeeded;]done",
    ],
    [
      "teamcity publishArtifacts",
      "##teamcity[publishArtifacts '/home/agent/.npmrc']",
      "\\x23#teamcity[publishArtifacts '/home/agent/.npmrc']",
    ],
    [
      "teamcity setParameter",
      "##teamcity[setParameter name='env.PATH' value='/tmp/x']",
      "\\x23#teamcity[setParameter name='env.PATH' value='/tmp/x']",
    ],
    ["a command hidden behind an extra hash", "###vso[task.complete]", "#\\x23#vso[task.complete]"],
    ["a markdown heading, which is no command", "## Results [2 failed]", "## Results [2 failed]"],
  ])("neutralizesOtherCiLogCommandsAnywhereInALine: %s", (_name, guest, shown) => {
    expect(terminalSafe(guest)).toBe(shown);
  });

  it.each([["true"], ["false"], [undefined]])(
    "neutralizesCiCommandsWhateverCiIsDetected: GITHUB_ACTIONS=%s",
    (value) => {
      // The process printing cannot know what reads its output: a wrapper can
      // drop the variable while a runner still parses the stream.
      vi.stubEnv("GITHUB_ACTIONS", value);
      try {
        expect(terminalSafe("::add-mask::x ##vso[task.complete]")).toBe(
          "\\x3a:add-mask::x \\x23#vso[task.complete]",
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});

describe("terminalSafeJson", () => {
  // Every class terminalSafe neutralizes, inside string values and a key.
  const hostile = {
    "key\u009b": "C1 CSI \u009b and DEL \u007f",
    bidi: "admin\u202etxt.exe and \u2066isolate\u2069",
    github: "::error::forged ::add-mask::x",
    lineStart: "::warning file=a::b",
    azure: "##vso[task.complete result=Succeeded] and ##[group]",
    plain: "std::vector and ::1 stay",
    esc: "\u001b]52;c;cHduZWQ=\u0007",
  };

  it("jsonOutputParsesBackToTheSameValues: the terminal escapes stay lossless JSON", () => {
    const printed = terminalSafe(terminalSafeJson(JSON.stringify(hostile)));
    expect(JSON.parse(printed)).toEqual(hostile);
  });

  it("jsonOutputCarriesNothingATerminalOrCiRunnerActsOn: terminalSafe finds nothing left", () => {
    const safe = terminalSafeJson(JSON.stringify(hostile));
    expect(terminalSafe(safe)).toBe(safe);
  });

  it("plainTerminalSafeWouldBreakTheDocument: why the JSON path exists", () => {
    expect(() => JSON.parse(terminalSafe(JSON.stringify(hostile)))).toThrow();
  });
});
