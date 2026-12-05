import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ProcessStream } from "../../src/runtime/process-types.js";
import {
  type ProgramEvent,
  type ProgramResumeEvent,
  type ProgramStatusEvent,
  ProgramStatusReader,
  type ProgramStatusReaderOptions,
  newProgramResumeToken,
  programResumeMac,
  readProgramEvents,
} from "../../src/runtime/program-status.js";

const ESC = "\x1b";
const BEL = "\x07";
const ST = `${ESC}\\`;
const TERMINATORS = [
  ["ESC \\", ST],
  ["BEL", BEL],
] as const;

// The token every 7577 spec example is signed with.
const SPEC_TOKEN = "dummy-token-replace-me";
const SPEC_TIME = 1795543200;

const osc = (body: string, terminator: string = ST): string => `${ESC}]${body}${terminator}`;
const status = (body: string, terminator: string = ST): string => osc(`7501;${body}`, terminator);
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const signed = (body: string, token = SPEC_TOKEN): string =>
  osc(`7577;${body}:mac=${programResumeMac(body, token)}`);

function ticking(): () => number {
  let now = 0;
  return () => {
    now += 1;
    return now;
  };
}

function reader(options: ProgramStatusReaderOptions = {}): ProgramStatusReader {
  return new ProgramStatusReader({ now: ticking(), ...options });
}

function feedAll(target: ProgramStatusReader, ...chunks: string[]): ProgramStatusReader {
  for (const chunk of chunks) target.feed("stdout", chunk);
  return target;
}

function statuses(target: ProgramStatusReader): ProgramStatusEvent[] {
  return target
    .events()
    .filter((event): event is ProgramStatusEvent => event.protocol === "program-status");
}

function resumes(target: ProgramStatusReader): ProgramResumeEvent[] {
  return target
    .events()
    .filter((event): event is ProgramResumeEvent => event.protocol === "program-resume");
}

function only(target: ProgramStatusReader, ...chunks: string[]): ProgramEvent | undefined {
  feedAll(target, ...chunks);
  const events = target.events();
  expect(events).toHaveLength(1);
  return events[0];
}

// Bodies copied verbatim from the 7501 spec; it spaces out "OSC 7501 ; … ST"
// for reading only, and the wire has no spaces.
const TERRAFORM =
  "state=blocked:kind=permission:app=terraform:msg=QXBwbHkgMyB0byBhZGQsIDEgdG8gY2hhbmdlLCAwIHRvIGRlc3Ryb3k/";
const ONE_PROGRAM = [
  ["state=working:app=brew:msg=SW5zdGFsbGluZyB1cGRhdGVz", "Installing updates"],
  [
    "state=blocked:kind=auth:app=brew:msg=UGFzc3dvcmQgcmVxdWlyZWQgdG8gaW5zdGFsbCB1cGRhdGVz",
    "Password required to install updates",
  ],
  ["state=working:app=brew:msg=SW5zdGFsbGluZyB1cGRhdGVz", "Installing updates"],
  ["state=done:app=brew:msg=VXBncmFkZWQgMTIgcGFja2FnZXM=", "Upgraded 12 packages"],
] as const;
const SEVERAL_RECORDS = [
  "state=working:app=deploy:msg=RGVwbG95aW5nIHYyLjQuMQ==",
  "state=working:id=us-east:title=VVMgRWFzdA==:progress=40:msg=UHVzaGluZyBpbWFnZQ==",
  "state=blocked:kind=permission:id=eu-west:title=RVUgV2VzdA==:msg=QXBwcm92ZSBkZXBsb3kgdG8gZXUtd2VzdCAocHJvZHVjdGlvbik/",
  "state=done:id=us-east:title=VVMgRWFzdA==:msg=SGVhbHRoeQ==",
  "state=clear:id=us-east",
  "state=clear:id=eu-west",
  "state=done:app=deploy:msg=RGVwbG95ZWQgdG8gMyByZWdpb25z",
] as const;

// Bodies copied verbatim from the 7577 spec; each mac is the real hash with SPEC_TOKEN.
const NEOVIM =
  "pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b";
const NEOVIM_CLEAR =
  "pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93";
const LAZYGIT =
  "pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1";
const RESUME_WRAP =
  "pid=90412:time=1795543200:argv=cmVzdW1lLXdyYXA=,c3No,ZGV2Ym94:mac=e76149d0ba54a83570ffab0583867dacdfa23928ba9d18604f0badea88b62b65";

describe("OSC 7501 spec examples", () => {
  it("decodes the terraform permission report", () => {
    expect(only(reader(), status(TERRAFORM))).toEqual({
      protocol: "program-status",
      stream: "stdout",
      offset: 0,
      atMs: 1,
      seq: 1,
      id: "",
      state: "blocked",
      kind: "permission",
      progress: null,
      app: "terraform",
      title: null,
      message: "Apply 3 to add, 1 to change, 0 to destroy?",
      revision: "0.4",
    });
  });

  it("one program: each report replaces the root record, ending done", () => {
    const target = feedAll(reader(), ...ONE_PROGRAM.map(([body]) => status(body)));
    expect(statuses(target).map((event) => [event.state, event.kind, event.message])).toEqual([
      ["working", null, ONE_PROGRAM[0][1]],
      ["blocked", "auth", ONE_PROGRAM[1][1]],
      ["working", null, ONE_PROGRAM[2][1]],
      ["done", null, ONE_PROGRAM[3][1]],
    ]);
    const records = target.records();
    expect([...records.keys()]).toEqual([""]);
    expect(records.get("")).toMatchObject({ state: "done", app: "brew" });
    expect(target.current()).toBe(records.get(""));
  });

  it("several records: replaced by id, cleared by id, root kept throughout", () => {
    const target = reader();
    const reports = SEVERAL_RECORDS.map((body) => status(body));
    feedAll(target, ...reports.slice(0, 3));
    let records = target.records();
    expect([...records.keys()]).toEqual(["", "us-east", "eu-west"]);
    expect(records.get("us-east")).toMatchObject({
      state: "working",
      progress: 40,
      title: "US East",
      message: "Pushing image",
      app: null,
    });
    expect(records.get("eu-west")).toMatchObject({
      state: "blocked",
      kind: "permission",
      title: "EU West",
      message: "Approve deploy to eu-west (production)?",
    });
    expect(records.get("")).toMatchObject({ state: "working", message: "Deploying v2.4.1" });

    feedAll(target, reports[3] as string);
    expect(target.records().get("us-east")).toMatchObject({
      state: "done",
      progress: null,
      message: "Healthy",
    });

    feedAll(target, ...reports.slice(4));
    records = target.records();
    expect([...records.keys()]).toEqual([""]);
    expect(records.get("")).toMatchObject({ state: "done", message: "Deployed to 3 regions" });
    expect(target.stats()).toEqual({ accepted: 7, rejected: 0, dropped: 0, queries: 0 });
  });

  it("reads what the spec's shell function prints", () => {
    // printf '\e]7501;state=%s:msg=%s\e\\' "$1" "$(printf '%s' "$2" | base64 | tr -d '\n')"
    const shell = (state: string, text: string): string =>
      `\x1b]7501;state=${state}:msg=${b64(text)}\x1b\\`;
    const target = feedAll(
      reader(),
      shell("working", "Syncing photos"),
      "sending incremental file list\n",
      shell("done", "Photos synced"),
    );
    expect(statuses(target).map((event) => [event.state, event.message])).toEqual([
      ["working", "Syncing photos"],
      ["done", "Photos synced"],
    ]);
  });

  it("counts a feature-detection query and produces no event", () => {
    const target = feedAll(reader(), status("?"), status("?", BEL));
    expect(target.events()).toEqual([]);
    expect(target.stats()).toEqual({ accepted: 0, rejected: 0, dropped: 0, queries: 2 });
  });

  it("does not count the terminal's reply shape as a query", () => {
    const reply = "? : states=idle,working,done,blocked,error : kinds=permission,question,auth";
    const target = feedAll(reader(), status(reply));
    expect(target.events()).toEqual([]);
    expect(target.stats()).toEqual({ accepted: 0, rejected: 1, dropped: 0, queries: 0 });
  });
});

describe("OSC 7577 spec examples", () => {
  it("every example mac is SHA-256 of the body before :mac=, a colon, and the token", () => {
    for (const report of [NEOVIM, NEOVIM_CLEAR, LAZYGIT, RESUME_WRAP]) {
      const at = report.lastIndexOf(":mac=");
      expect(programResumeMac(report.slice(0, at), SPEC_TOKEN)).toBe(report.slice(at + 5));
    }
    // The spec's worked example, hashed independently of the helper.
    const text = "pid=74877:time=1795543200:clear=1:dummy-token-replace-me";
    expect(createHash("sha256").update(text).digest("hex")).toBe(
      "c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93",
    );
  });

  it("neovim declares a resume command and clears it when the user quits", () => {
    const target = reader({ resumeToken: SPEC_TOKEN });
    target.feed("stdout", osc(`7577;${NEOVIM}`));
    expect(target.resume()).toEqual({
      protocol: "program-resume",
      seq: 1,
      stream: "stdout",
      offset: 0,
      atMs: 1,
      verified: true,
      pid: 74877,
      time: SPEC_TIME,
      argv: ["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"],
      cwd: null,
      clear: false,
      need: [],
      revision: "0.5",
    });
    target.feed("stdout", osc(`7577;${NEOVIM_CLEAR}`));
    expect(target.resume()).toBeNull();
    expect(resumes(target).map((event) => [event.clear, event.argv])).toEqual([
      [false, ["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"]],
      [true, null],
    ]);
  });

  it("lazygit declares its working directory", () => {
    const target = feedAll(reader({ resumeToken: SPEC_TOKEN }), osc(`7577;${LAZYGIT}`));
    expect(target.resume()).toMatchObject({
      verified: true,
      argv: ["lazygit"],
      cwd: "/home/user/src/project",
    });
  });

  it("the resume-wrap script's report names the wrapper first", () => {
    const target = feedAll(reader({ resumeToken: SPEC_TOKEN }), osc(`7577;${RESUME_WRAP}`, BEL));
    expect(target.resume()).toMatchObject({ pid: 90412, argv: ["resume-wrap", "ssh", "devbox"] });
  });

  // The spec's "Invalid reports" table, with T and M filled in for real.
  const T = String(SPEC_TIME);
  const sign = (body: string): string => `${body}:mac=${programResumeMac(body, SPEC_TOKEN)}`;
  it.each([
    ["the mac does not match", `pid=74877:time=${T}:argv=bnZpbQ==:mac=${"0".repeat(64)}`],
    ["there is no mac", `pid=74877:time=${T}:argv=bnZpbQ==`],
    [
      "the mac is not the last key",
      `mac=${programResumeMac("", SPEC_TOKEN)}:pid=74877:time=${T}:argv=bnZpbQ==`,
    ],
    ["there is no time", sign("pid=74877:argv=bnZpbQ==")],
    ["the first element is a relative path", sign(`pid=74877:time=${T}:argv=Li9ydW4uc2g=`)],
    ["argv and clear are both present", sign(`pid=74877:time=${T}:argv=bnZpbQ==:clear=1`)],
    ["cwd is a relative path", sign(`pid=74877:time=${T}:argv=bnZpbQ==:cwd=cHJvamVjdA==`)],
    ["need names a key this reader lacks", sign(`pid=74877:time=${T}:argv=bnZpbQ==:need=later`)],
  ])("refuses a report when %s", (_reason, body) => {
    const target = feedAll(reader({ resumeToken: SPEC_TOKEN }), osc(`7577;${body}`));
    expect(target.events()).toEqual([]);
    expect(target.resume()).toBeNull();
    expect(target.stats()).toEqual({ accepted: 0, rejected: 1, dropped: 0, queries: 0 });
  });

  it("does not judge time against a clock: Attest observes, it never resumes", () => {
    // The spec's "time too far from the terminal's clock" row needs a wall
    // clock; a terminal acting on the record applies it, a recorder does not.
    const target = feedAll(
      reader({ resumeToken: SPEC_TOKEN }),
      signed("pid=74877:time=1000000000:argv=bnZpbQ=="),
    );
    expect(target.resume()).toMatchObject({ time: 1000000000, verified: true });
  });
});

describe("chunk boundaries", () => {
  // Multi-byte text around and inside the reports: "é" is 2 bytes, the rocket 4.
  const PREFIX = "café ☕ ";
  const STATUS_BODY = `state=working:id=build/test:progress=7:title=${b64("Déploiement 🚀")}:msg=${b64("naïve ✓")}`;

  it.each(TERMINATORS)("every split of a 7501 report terminated by %s reads the same", (_n, st) => {
    const wire = Buffer.from(`${PREFIX}${status(STATUS_BODY, st)}tail`, "utf8");
    const whole = new ProgramStatusReader({ now: () => 0 });
    whole.feed("stdout", wire);
    expect(whole.events()).toHaveLength(1);
    expect(whole.events()[0]).toMatchObject({
      offset: Buffer.byteLength(PREFIX),
      title: "Déploiement 🚀",
      message: "naïve ✓",
    });
    for (let split = 0; split <= wire.length; split += 1) {
      const parts = new ProgramStatusReader({ now: () => 0 });
      parts.feed("stdout", wire.subarray(0, split));
      parts.feed("stdout", wire.subarray(split));
      expect(parts.events(), `split at byte ${split}`).toEqual(whole.events());
      expect(parts.stats()).toEqual(whole.stats());
    }
  });

  it.each(TERMINATORS)("every split of a 7577 report terminated by %s verifies", (_n, st) => {
    const wire = Buffer.from(`${PREFIX}${osc(`7577;${NEOVIM}`, st)}`, "utf8");
    for (let split = 0; split <= wire.length; split += 1) {
      const target = new ProgramStatusReader({ now: () => 0, resumeToken: SPEC_TOKEN });
      target.feed("stdout", wire.subarray(0, split));
      target.feed("stdout", wire.subarray(split));
      expect(target.resume(), `split at byte ${split}`).toMatchObject({
        verified: true,
        offset: Buffer.byteLength(PREFIX),
        argv: ["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"],
      });
    }
  });

  it("a string chunk split inside a UTF-8 character is counted in bytes", () => {
    const target = feedAll(reader(), "é", "€", "🚀", status("state=idle"));
    expect(target.events()[0]?.offset).toBe(2 + 3 + 4);
  });

  it("one byte at a time reads the same as one chunk", () => {
    const wire = Buffer.from(`${PREFIX}${status(STATUS_BODY)}${signed(NEOVIM.slice(0, -69))}`);
    const whole = new ProgramStatusReader({ now: () => 0, resumeToken: SPEC_TOKEN });
    whole.feed("stdout", wire);
    const bytewise = new ProgramStatusReader({ now: () => 0, resumeToken: SPEC_TOKEN });
    for (const byte of wire) bytewise.feed("stdout", Uint8Array.of(byte));
    expect(whole.events()).toHaveLength(2);
    expect(bytewise.events()).toEqual(whole.events());
  });

  it("keeps stdout and stderr apart, each with its own offsets", () => {
    const target = reader();
    target.feed("stdout", `ab${ESC}]7501;sta`);
    target.feed("stderr", `xyz${status("state=error:id=err")}`);
    target.feed("stdout", `te=idle${BEL}`);
    expect(
      target
        .events()
        .map((event) => [event.stream, event.offset, (event as ProgramStatusEvent).id]),
    ).toEqual([
      ["stderr", 3, "err"],
      ["stdout", 2, ""],
    ]);
  });

  it("stamps atMs when the terminator arrives, not when the report starts", () => {
    let now = 100;
    const target = new ProgramStatusReader({ now: () => now });
    target.feed("stdout", `${ESC}]7501;state=idle${ESC}`);
    now = 250;
    target.feed("stdout", "\\");
    expect(target.events()[0]?.atMs).toBe(250);
  });

  it("an ESC that is not ST cuts a report off and opens the next one", () => {
    const target = feedAll(reader(), `${ESC}]7501;state=idle${status("state=done")}`);
    expect(
      target.events().map((event) => [event.offset, (event as ProgramStatusEvent).state]),
    ).toEqual([[17, "done"]]);
    expect(target.stats().rejected).toBe(1);
  });

  it("leaves other escape sequences alone without counting them", () => {
    const target = feedAll(
      reader(),
      osc("0;window title"),
      osc("8;;https://example.invalid/", BEL),
      osc("75010;state=idle"),
      osc("7577"),
      `${ESC}[31mred${ESC}[0m`,
      `${ESC}${ESC}]7501;state=idle${BEL}`,
    );
    expect(target.events()).toHaveLength(1);
    expect(target.events()[0]?.offset).toBe(
      Buffer.byteLength(
        `${osc("0;window title")}${osc("8;;https://example.invalid/", BEL)}${osc("75010;state=idle")}${osc("7577")}${ESC}[31mred${ESC}[0m${ESC}`,
      ),
    );
    expect(target.stats()).toEqual({ accepted: 1, rejected: 0, dropped: 0, queries: 0 });
  });
});

describe("OSC 7501 pairs", () => {
  const read = (body: string): ProgramStatusEvent | undefined =>
    statuses(feedAll(reader(), status(body)))[0];

  it("skips malformed pairs and keeps the rest", () => {
    expect(read("state=working:noequals:=empty:Bad=x:msg=bad!char:progress=50")).toMatchObject({
      state: "working",
      progress: 50,
      message: null,
    });
  });

  it("removes whitespace around keys and values", () => {
    expect(read(" state = working : progress = 7 ")).toMatchObject({
      state: "working",
      progress: 7,
    });
  });

  it("ignores unknown keys", () => {
    expect(read("state=idle:future=1,2,3:x=")).toMatchObject({ state: "idle" });
  });

  it("lets the last well-formed duplicate win", () => {
    expect(read("state=idle:state=error")?.state).toBe("error");
    expect(read("state=done:state=bad!")?.state).toBe("done");
  });

  it.each(["", "state=", "state=paused", "state=IDLE", "kind=auth:msg=SGk="])(
    "rejects a report without a recognized state: %j",
    (body) => {
      const target = feedAll(reader(), status(body));
      expect(target.events()).toEqual([]);
      expect(target.stats().rejected).toBe(1);
    },
  );

  it("treats an unrecognized kind, or kind on another state, as absent", () => {
    expect(read("state=blocked:kind=sudo")).toMatchObject({ state: "blocked", kind: null });
    expect(read("state=working:kind=auth")).toMatchObject({ state: "working", kind: null });
    expect(read("state=blocked:kind=question")?.kind).toBe("question");
  });

  it.each([
    ["0", 0],
    ["100", 100],
    ["007", 7],
    ["101", null],
    ["-1", null],
    ["4.5", null],
    ["", null],
    ["1000", null],
  ])("progress=%j on working reads as %j", (value, expected) => {
    expect(read(`state=working:progress=${value}`)?.progress).toBe(expected);
  });

  it("keeps progress only for working and blocked", () => {
    expect(read("state=blocked:progress=30")?.progress).toBe(30);
    expect(read("state=done:progress=30")?.progress).toBeNull();
    expect(read("state=idle:progress=30")?.progress).toBeNull();
  });

  it("treats an app outside its alphabet as absent, but discards one over 32 bytes", () => {
    expect(read("state=idle:app=claude-code")?.app).toBe("claude-code");
    expect(read("state=idle:app=a/b")).toMatchObject({ state: "idle", app: null });
    expect(read(`state=idle:app=${"a".repeat(32)}`)?.app).toBe("a".repeat(32));
    expect(read(`state=idle:app=${"a".repeat(33)}`)).toBeUndefined();
  });

  it.each([
    ["build/test/unit", true],
    [`${"a".repeat(32)}/b`, true],
    [Array(8).fill("s").join("/"), true],
    ["", false],
    ["a//b", false],
    ["/a", false],
    ["a/", false],
    ["a,b", false],
    ["a=b", false],
    ["a".repeat(33), false],
    [Array(9).fill("s").join("/"), false],
    [Array(5).fill("a".repeat(26)).join("/"), false], // 134 bytes
  ])("id %j is accepted: %s", (id, accepted) => {
    const event = read(`state=idle:id=${id}`);
    expect(event?.id).toBe(accepted ? id : undefined);
  });

  it("discards a report whose key is longer than 16 bytes", () => {
    expect(read(`state=idle:${"k".repeat(16)}=1`)?.state).toBe("idle");
    expect(read(`state=idle:${"k".repeat(17)}=1`)).toBeUndefined();
  });

  it("applies the msg limits: 2732 encoded, 2048 decoded", () => {
    expect(read(`state=idle:msg=${b64("m".repeat(2048))}`)?.message).toHaveLength(2048);
    // 2049 bytes still encode to 2732 characters, so only the decoded check sees it.
    const over = b64("m".repeat(2049));
    expect(over).toHaveLength(2732);
    expect(read(`state=idle:msg=${over}`)).toBeUndefined();
    expect(read(`state=idle:msg=${b64("m".repeat(2050)).replace(/=+$/, "")}`)).toBeUndefined();
  });

  it("applies the title limits: 256 encoded, 192 decoded", () => {
    expect(read(`state=idle:title=${b64("t".repeat(192))}`)?.title).toHaveLength(192);
    expect(read(`state=idle:title=${b64("t".repeat(193))}`)).toBeUndefined();
  });

  it.each([
    ["newline", "line one\nline two"],
    ["tab", "a\tb"],
    ["NUL", "a\u0000b"],
    ["DEL", "a\u007fb"],
    ["C1 NEL", "a\u0085b"],
    ["ESC", "\u001b[31mred"],
  ])("discards a report whose decoded text holds a %s", (_name, text) => {
    for (const key of ["msg", "title"]) {
      const target = feedAll(reader(), status(`state=idle:${key}=${b64(text)}`));
      expect(target.events(), key).toEqual([]);
      expect(target.stats().rejected).toBe(1);
    }
  });

  it.each([
    ["wrong padding", "QQ="],
    ["a lone character", "Q"],
    ["padding in the middle", "QQ==QQ=="],
    ["the URL-safe alphabet", "-_-_"],
    ["invalid UTF-8", Buffer.from([0xc3]).toString("base64")],
  ])("discards a report whose base64 has %s", (_name, value) => {
    expect(read(`state=idle:msg=${value}`)).toBeUndefined();
  });

  it("accepts unpadded base64 and an empty message", () => {
    expect(read("state=idle:msg=SGk")?.message).toBe("Hi");
    expect(read("state=idle:msg=")?.message).toBe("");
  });
});

describe("OSC 7501 sequence limit", () => {
  // OSC (2) + "7501;" (5) + "state=idle:x=" (13) + filler + terminator.
  const sized = (total: number, terminator: string): string =>
    status(`state=idle:x=${"a".repeat(total - 2 - 5 - 13 - terminator.length)}`, terminator);

  it.each(TERMINATORS)("accepts exactly 4096 bytes and refuses 4097, with %s", (_n, st) => {
    const target = feedAll(reader(), sized(4096, st), sized(4097, st));
    expect(target.events()).toHaveLength(1);
    expect(target.stats()).toMatchObject({ accepted: 1, rejected: 1 });
  });

  it("gives up at the cap, before any terminator, and reads the next report", () => {
    const target = reader();
    target.feed("stdout", `${ESC}]7501;state=idle:x=`);
    for (let chunk = 0; chunk < 256; chunk += 1) target.feed("stdout", "a".repeat(4096));
    // Refused while still unterminated: nothing past the cap was held.
    expect(target.stats().rejected).toBe(1);
    target.feed("stdout", `${BEL}${status("state=done")}`);
    expect(statuses(target).map((event) => event.state)).toEqual(["done"]);
    expect(target.stats()).toMatchObject({ accepted: 1, rejected: 1 });
  });
});

describe("OSC 7501 records", () => {
  it("a report replaces its record whole: keys it omits are gone", () => {
    const target = feedAll(
      reader(),
      status(`state=working:id=job:app=cargo:title=${b64("Build")}`),
      status("state=done:id=job"),
    );
    expect(target.records().get("job")).toMatchObject({ state: "done", app: null, title: null });
  });

  it("clear removes the record and its subtree, not a sibling sharing the prefix", () => {
    const ids = ["build", "build/test", "build/test/unit", "buildx", "lint"];
    const target = feedAll(
      reader(),
      status("state=working"),
      ...ids.map((id) => status(`state=working:id=${id}`)),
      status("state=clear:id=build"),
    );
    expect([...target.records().keys()]).toEqual(["", "buildx", "lint"]);
    feedAll(target, status("state=clear"));
    expect(target.records().size).toBe(0);
  });

  it("current() is the latest non-clear report, whatever record it addressed", () => {
    const target = feedAll(
      reader(),
      status("state=working"),
      status("state=blocked:id=child:kind=question"),
      status("state=clear:id=child"),
    );
    expect(target.current()).toMatchObject({ id: "child", state: "blocked" });
    expect(target.records().has("child")).toBe(false);
    expect(target.events().at(-1)).toMatchObject({ state: "clear", kind: null });
  });

  it("past 256 records the least recently updated one is evicted", () => {
    const target = reader();
    for (let index = 0; index < 256; index += 1)
      target.feed("stdout", status(`state=idle:id=r${index}`));
    target.feed("stdout", status("state=working:id=r0"));
    target.feed("stdout", status("state=idle:id=r256"));
    const records = target.records();
    expect(records.size).toBe(256);
    expect(records.has("r0")).toBe(true);
    expect(records.has("r1")).toBe(false);
    expect(records.has("r256")).toBe(true);
  });
});

describe("OSC 7577 rules", () => {
  const T = String(SPEC_TIME);
  const read = (body: string, token: string | undefined = SPEC_TOKEN): ProgramStatusReader =>
    feedAll(
      reader({ resumeToken: token }),
      osc(`7577;${body}:mac=${programResumeMac(body, SPEC_TOKEN)}`),
    );

  it("without a token a well-formed report is kept but never becomes resume()", () => {
    const target = feedAll(reader(), osc(`7577;${NEOVIM}`));
    expect(resumes(target)).toMatchObject([{ verified: false, pid: 74877 }]);
    expect(target.resume()).toBeNull();
    expect(target.stats()).toMatchObject({ accepted: 1, rejected: 0 });
    expect(read(`pid=1:time=${T}:argv=bnZpbQ==`, "").resume()).toBeNull();
  });

  it("a wrong mac is dropped and leaves the verified declaration in place", () => {
    const target = reader({ resumeToken: "another-token-of-22-chars" });
    target.feed("stdout", signed(`pid=7:time=${T}:argv=bnZpbQ==`, "another-token-of-22-chars"));
    const before = target.resume();
    expect(before).toMatchObject({ verified: true, pid: 7 });
    target.feed("stdout", osc(`7577;${NEOVIM}`));
    target.feed("stdout", signed(`pid=7:time=${T}:clear=1`, SPEC_TOKEN));
    expect(target.resume()).toBe(before);
    expect(target.events()).toHaveLength(1);
    expect(target.stats()).toMatchObject({ accepted: 1, rejected: 2 });
  });

  it("a mac in upper-case hex is not a mac", () => {
    const body = `pid=1:time=${T}:argv=bnZpbQ==`;
    const target = feedAll(
      reader({ resumeToken: SPEC_TOKEN }),
      osc(`7577;${body}:mac=${programResumeMac(body, SPEC_TOKEN).toUpperCase()}`),
    );
    expect(target.stats()).toMatchObject({ accepted: 0, rejected: 1 });
  });

  it("ignores the reserved ? body without counting it", () => {
    const target = feedAll(reader({ resumeToken: SPEC_TOKEN }), osc("7577;?"), osc("7577;?", BEL));
    expect(target.events()).toEqual([]);
    expect(target.stats()).toEqual({ accepted: 0, rejected: 0, dropped: 0, queries: 0 });
  });

  it("clear resets only its own owner's declaration", () => {
    const target = feedAll(
      reader({ resumeToken: SPEC_TOKEN }),
      signed(`pid=10:time=${T}:argv=bnZpbQ==`),
      signed(`pid=11:time=${T}:clear=1`),
    );
    expect(target.resume()).toMatchObject({ pid: 10 });
    feedAll(target, signed(`pid=10:time=${T}:clear=1`));
    expect(target.resume()).toBeNull();
  });

  it("a verified report that fails validation removes its owner's declaration", () => {
    const target = feedAll(
      reader({ resumeToken: SPEC_TOKEN }),
      signed(`pid=10:time=${T}:argv=bnZpbQ==`),
      signed(`pid=11:time=${T}:argv=Li9ydW4uc2g=`),
    );
    expect(target.resume()).toMatchObject({ pid: 10 });
    feedAll(target, signed(`pid=10:time=${T}:argv=Li9ydW4uc2g=`));
    expect(target.resume()).toBeNull();
    expect(target.stats()).toMatchObject({ accepted: 1, rejected: 2 });
  });

  it("decodes argv elements, empty ones included after the first", () => {
    const argv = ["/usr/bin/env", "", "a b", "$(reboot)", "naïve"];
    const target = read(`pid=3:time=${T}:argv=${argv.map(b64).join(",")}:cwd=${b64("/tmp/ö")}`);
    expect(target.resume()).toMatchObject({ argv, cwd: "/tmp/ö", need: [] });
  });

  it("keeps the keys a report says it needs, when this reader has them", () => {
    expect(
      read(`pid=3:time=${T}:argv=bnZpbQ==:cwd=${b64("/w")}:need=cwd,argv`).resume(),
    ).toMatchObject({
      need: ["cwd", "argv"],
    });
  });

  it("ignores unknown keys", () => {
    expect(read(`pid=3:time=${T}:argv=bnZpbQ==:future=x`).resume()).toMatchObject({ pid: 3 });
  });

  it.each([
    ["argv=", `pid=3:time=${T}:argv=`],
    ["an option as the command", `pid=3:time=${T}:argv=${b64("-x")}`],
    ["a relative command", `pid=3:time=${T}:argv=${b64("bin/tool")}`],
    ["neither argv nor clear", `pid=3:time=${T}:cwd=${b64("/w")}`],
    ["clear=2", `pid=3:time=${T}:clear=2`],
    ["a repeated key", `pid=3:time=${T}:argv=bnZpbQ==:argv=bnZpbQ==`],
    ["a repeated mac", `pid=3:time=${T}:mac=${"a".repeat(64)}:argv=bnZpbQ==`],
    ["a malformed pair", `pid=3:time=${T}:argv=bnZpbQ==:oops`],
    ["whitespace", `pid=3: time=${T}:argv=bnZpbQ==`],
    ["no pid", `time=${T}:argv=bnZpbQ==`],
    ["pid=0", `pid=0:time=${T}:argv=bnZpbQ==`],
    ["a leading zero", `pid=03:time=${T}:argv=bnZpbQ==`],
    ["a pid too large to represent", `pid=9007199254740993:time=${T}:argv=bnZpbQ==`],
    ["a control character in argv", `pid=3:time=${T}:argv=bnZpbQ==,${b64("a\nb")}`],
    ["invalid UTF-8 in argv", `pid=3:time=${T}:argv=${Buffer.from([0xff]).toString("base64")}`],
    ["wrong padding in argv", `pid=3:time=${T}:argv=bnZpbQ=`],
    ["an empty cwd", `pid=3:time=${T}:argv=bnZpbQ==:cwd=`],
    ["an empty need", `pid=3:time=${T}:argv=bnZpbQ==:need=`],
    ["an empty body", ""],
  ])("rejects %s", (_name, body) => {
    const target = read(body);
    expect(target.events()).toEqual([]);
    expect(target.stats()).toMatchObject({ accepted: 0, rejected: 1 });
  });

  it("the mac covers the exact bytes received", () => {
    const body = `pid=3:time=${T}:argv=bnZpbQ==`;
    const mac = programResumeMac(body, SPEC_TOKEN);
    const tampered = feedAll(
      reader({ resumeToken: SPEC_TOKEN }),
      osc(`7577;${body.replace("pid=3", "pid=4")}:mac=${mac}`),
    );
    expect(tampered.stats()).toMatchObject({ accepted: 0, rejected: 1 });
  });

  it("a fresh token is in the spec's alphabet and verifies a report signed with it", () => {
    const token = newProgramResumeToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{22,64}$/);
    expect(newProgramResumeToken()).not.toBe(token);
    const target = feedAll(
      reader({ resumeToken: token }),
      signed(`pid=3:time=${T}:argv=bnZpbQ==`, token),
    );
    expect(target.resume()).toMatchObject({ verified: true });
  });
});

describe("events, stats and streams", () => {
  it("evicts the oldest events past maxEvents and counts them", () => {
    const target = reader({ maxEvents: 3 });
    for (const state of ["idle", "working", "done", "error", "idle"])
      target.feed("stdout", status(`state=${state}`));
    expect(statuses(target).map((event) => event.state)).toEqual(["done", "error", "idle"]);
    expect(target.stats()).toEqual({ accepted: 5, rejected: 0, dropped: 2, queries: 0 });
    expect(target.current()?.state).toBe("idle");
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses maxEvents %s", (maxEvents) => {
    expect(() => new ProgramStatusReader({ maxEvents })).toThrow(RangeError);
  });

  it("end() discards an unterminated report, counted, and the stream starts fresh", () => {
    const target = reader();
    target.feed("stdout", `${ESC}]7501;state=idle`);
    target.end("stdout");
    expect(target.stats()).toMatchObject({ accepted: 0, rejected: 1 });
    target.feed("stdout", `${BEL}${status("state=done")}`);
    expect(statuses(target).map((event) => event.state)).toEqual(["done"]);
  });

  it("end() inside the OSC number is not one of ours, so not counted", () => {
    const target = reader();
    target.feed("stdout", `${ESC}]75`);
    target.end("stdout");
    target.end("stderr");
    expect(target.stats()).toEqual({ accepted: 0, rejected: 0, dropped: 0, queries: 0 });
  });

  it("readProgramEvents reads stdout then stderr, and a cut-off stdout spares stderr", () => {
    const target = readProgramEvents(
      `${status("state=working")}${ESC}]7501;state=idle`,
      status("state=error:id=x"),
      { now: () => 0 },
    );
    expect(
      target.events().map((event) => [event.stream, (event as ProgramStatusEvent).state]),
    ).toEqual([
      ["stdout", "working"],
      ["stderr", "error"],
    ]);
    expect(target.stats()).toMatchObject({ accepted: 2, rejected: 1 });
  });
});

describe("arbitrary bytes", () => {
  // mulberry32: small, seeded, so a failure replays from its seed.
  function random(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Weighted toward the bytes the parser branches on, so random input reaches
  // the protocol states instead of staying in plain text.
  const ALPHABET = Buffer.from(
    "\x1b\x1b\x1b]]]\x07\\\\7501;7577;?=:=:,/state=idlemac=QQ==\n a",
    "latin1",
  );
  const REPORTS = [
    status("state=working:progress=5"),
    status("state=blocked:kind=auth:id=a/b", BEL),
    status("state=clear:id=a"),
    status("?"),
    osc(`7577;${NEOVIM}`),
    osc(`7577;${NEOVIM_CLEAR}`, BEL),
  ];

  function wire(next: () => number): Buffer {
    const parts: Buffer[] = [];
    const count = 1 + Math.floor(next() * 40);
    for (let part = 0; part < count; part += 1) {
      const pick = next();
      if (pick < 0.3)
        parts.push(Buffer.from(REPORTS[Math.floor(next() * REPORTS.length)] as string));
      else if (pick < 0.6) {
        const length = Math.floor(next() * 64);
        parts.push(
          Buffer.from(
            Array.from({ length }, () => ALPHABET[Math.floor(next() * ALPHABET.length)] as number),
          ),
        );
      } else {
        const length = Math.floor(next() * 64);
        parts.push(Buffer.from(Array.from({ length }, () => Math.floor(next() * 256))));
      }
    }
    return Buffer.concat(parts);
  }

  it("never throws, stays bounded, and reads any chunking the same as one chunk", () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const next = random(seed);
      const streams: ProcessStream[] = ["stdout", "stderr"];
      const options = { now: () => 0, resumeToken: SPEC_TOKEN, maxEvents: 16 };
      const whole = new ProgramStatusReader(options);
      const chunked = new ProgramStatusReader(options);
      const fed = { stdout: 0, stderr: 0 };
      for (const stream of streams) {
        const bytes = wire(next);
        whole.feed(stream, bytes);
        let at = 0;
        while (at < bytes.length) {
          const size = 1 + Math.floor(next() * 12);
          chunked.feed(stream, bytes.subarray(at, at + size));
          at += size;
        }
        fed[stream] = bytes.length;
        whole.end(stream);
        chunked.end(stream);
      }
      expect(chunked.events(), `seed ${seed}`).toEqual(whole.events());
      expect(chunked.stats(), `seed ${seed}`).toEqual(whole.stats());
      const stats = whole.stats();
      expect(whole.events().length).toBeLessThanOrEqual(16);
      expect(stats.accepted - stats.dropped).toBe(whole.events().length);
      expect(whole.records().size).toBeLessThanOrEqual(256);
      for (const event of whole.events()) expect(event.offset).toBeLessThan(fed[event.stream]);
    }
  });

  it("random bytes fed as strings never throw", () => {
    const next = random(7501);
    const target = reader();
    for (let round = 0; round < 200; round += 1) {
      const text = String.fromCharCode(
        ...Array.from({ length: Math.floor(next() * 80) }, () => Math.floor(next() * 0x10000)),
      );
      expect(() => target.feed(next() < 0.5 ? "stdout" : "stderr", text)).not.toThrow();
    }
    expect(() => target.end("stdout")).not.toThrow();
  });
});

describe("review fixes: malformed ids and report numbering", () => {
  it("ignores a clear whose id is malformed instead of clearing every record", () => {
    const reader = new ProgramStatusReader();
    reader.feed("stdout", status("state=working:id=a") + status("state=working:id=b"));
    reader.feed("stdout", status("state=clear:id=bad@id"));
    expect([...reader.records().keys()]).toEqual(["a", "b"]);
    expect(reader.stats().rejected).toBe(1);
  });

  it("numbers each report when accepted, and a live record keeps its number after eviction", () => {
    const reader = new ProgramStatusReader({ maxEvents: 2 });
    reader.feed("stdout", status("state=working:id=a") + status("state=working:id=b"));
    for (let index = 0; index < 5; index += 1) reader.feed("stdout", status("state=working:id=c"));
    expect(reader.events().map((event) => event.seq)).toEqual([6, 7]);
    expect(reader.records().get("a")?.seq).toBe(1);
    expect(reader.records().get("b")?.seq).toBe(2);
  });

  it("hands every accepted report to onAccept in order, rejected ones never", () => {
    const seen: number[] = [];
    const reader = new ProgramStatusReader({
      maxEvents: 1,
      onAccept: (event) => seen.push(event.seq),
    });
    reader.feed(
      "stdout",
      status("state=done") + status("state=nonsense") + status("state=working").repeat(3),
    );
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(reader.stats()).toMatchObject({ accepted: 4, rejected: 1, dropped: 3 });
  });
});
