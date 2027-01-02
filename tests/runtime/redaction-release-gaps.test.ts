import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessOutputHistory } from "../../src/runtime/process-output.js";
import {
  createSecretRedactor,
  redactRecordedBody,
  redactText,
  stripTerminalStyling,
} from "../../src/runtime/redaction.js";
import { createSubprocRunner } from "../../src/runtime/subproc.js";

// Every value here is synthetic and assembled so no line reads as a
// credential to a secret scanner.

const E = "\u001b";
const glue = (...parts: string[]) => parts.join("");
const FILL = "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";
const GENERATED = "Zx9Qw8Er7Ty6Ui5";
const b64u = (text: string) => Buffer.from(text).toString("base64url");
const JWT = `${b64u('{"alg":"HS256"}')}.${b64u('{"sub":"synthetic"}')}.Synth3ticSignature0`;

function streamed(text: string, step: number, secrets: string[] = []): string {
  const history = new ProcessOutputHistory(createSecretRedactor(secrets), secrets);
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length; at += step) history.append(bytes.subarray(at, at + step));
  history.finish();
  return history.evidenceText();
}

describe("process output is masked through terminal colour codes", () => {
  // [line as a coloured tool prints it, the credential that must not survive]
  const COLOURED: Array<[string, string]> = [
    [`${E}[32m${glue("gh", "p_", FILL)}${E}[0m`, FILL],
    [`${E}[1m${glue("AKIA", "SYNTHETICKEY0001")}${E}[0m`, "SYNTHETICKEY0001"],
    [`${E}[0;32m${glue("sk", "_live_", FILL)}${E}[0m`, FILL],
    [`${E}[K${glue("xox", "b-", "123456789012-abcdef")}`, "123456789012"],
    [`${E}[2K${glue("gh", "p_", FILL)}`, FILL],
    [`${E}[33m${JWT}${E}[0m`, "Synth3ticSignature0"],
    [`${E}[33mBearer abcdef123456${E}[0m`, "abcdef123456"],
    [`Authorization: ${E}[33mBasic U3ludGgzdGljOlZhbHVlOTk=${E}[0m`, "U3ludGgzdGlj"],
    [`${E}[33mAuthorization${E}[0m: Basic U3ludGgzdGljOlZhbHVlOTk=`, "U3ludGgzdGlj"],
    [`${E}[36mpassword=${E}[0m${GENERATED}`, GENERATED],
    [`${E}[36mpassword${E}[0m=${GENERATED}`, GENERATED],
    [`${E}[36mpassword=${GENERATED}${E}[0m`, GENERATED],
    [`${E}[2mtoken${E}[0m=${E}[32m${GENERATED}${E}[0m`, GENERATED],
    // pino-pretty and zerolog colour a key and its value separately.
    [`${E}[32m"token"${E}[0m: ${E}[33m"${GENERATED}"${E}[0m`, GENERATED],
    [`${E}[34m"password"${E}[39m: ${E}[32m"hunter2"${E}[39m`, "hunter2"],
    [`${E}[32mPASSWORD=opensesame npm test${E}[0m`, "opensesame"],
    [`${E}[1m+${E}[0m ${E}[36mTOKEN${E}[0m=${GENERATED}`, GENERATED],
    [`${E}[32mperson@example.test${E}[0m`, "person@example"],
  ];

  it.each(COLOURED)("masksACredentialBehindColourCodes: %j", (line, credential) => {
    // 1 and 3 split every escape sequence across chunks.
    for (const step of [1, 3, 9, 4096]) {
      const out = streamed(`build ok\n${line}\ndone\n`, step);
      expect(out).not.toContain(credential);
      expect(out).not.toContain(E);
      expect(out.startsWith("build ok\n")).toBe(true);
      expect(out.endsWith("\ndone\n")).toBe(true);
    }
  });

  it("masksAColouredPrivateKeyBlock", () => {
    const begin = glue("-----BEGIN ", "PRIVATE KEY-----");
    const end = glue("-----END ", "PRIVATE KEY-----");
    const text = `${E}[31m${begin}\nU3ludGgzdGljS2V5TWF0ZXJpYWw\n${end}${E}[0m\ndone\n`;
    for (const step of [1, 7, 4096]) expect(streamed(text, step)).toBe("<redacted>\ndone\n");
  });

  it("storesProcessLogsWithoutColourCodesAndKeepsEveryOtherCharacter", () => {
    const text = `${E}[1;32m✓${E}[0m 12 passed ${E}[2m(3.1s)${E}[22m\n\ttab and ${E}[38;5;208morange${E}[0m\r\n`;
    expect(streamed(text, 2)).toBe("✓ 12 passed (3.1s)\n\ttab and orange\r\n");
    // Only CSI sequences go: a lone ESC and an OSC title are left as written.
    // One the stream ends inside is not output at all.
    const kept = `a${E}b ${E}]0;title\u0007 c\n`;
    expect(streamed(kept, 1)).toBe(kept);
    expect(streamed(`${kept}${E}[3`, 1)).toBe(kept);
  });

  it("masksAKnownSecretAsBefore", () => {
    const secret = "synthetic-known-value-0001";
    const out = streamed(`${E}[32mtoken ${secret}${E}[0m\nplain ${secret}\n`, 5, [secret]);
    expect(out).toBe("token <redacted-secret>\nplain <redacted-secret>\n");
    const multiline = "first-synthetic\nsecond-synthetic";
    expect(streamed(`${E}[1mx${E}[0m\n${multiline}\nend\n`, 4, [multiline])).toBe(
      "x\n<redacted-secret>\nend\n",
    );
  });

  it("holdsAMultiLineSecretTogetherThoughEachLineIsColoured", () => {
    const secret = "first-synthetic\nsecond-synthetic";
    const text = `${E}[32mfirst-synthetic${E}[0m\n${E}[32msecond-synthetic${E}[0m\nend\n`;
    for (const step of [1, 5, 22, 4096])
      expect(streamed(text, step, [secret])).toBe("<redacted-secret>\nend\n");
    const history = new ProcessOutputHistory(createSecretRedactor([secret]), [secret]);
    history.append(Buffer.from(`${E}[32mfirst-synthetic${E}[0m\n`));
    expect(history.evidenceText()).not.toContain("first-synthetic");
    history.append(Buffer.from(`${E}[32msecond-synthetic${E}[0m\nend\n`));
    expect(history.evidenceText()).toBe("<redacted-secret>\nend\n");
  });

  it("holdsAPrivateKeyBlockWhoseOpeningLineHoldsAColourCode", () => {
    const begin = `-----BEGIN ${E}[31mPRIVATE${E}[0m KEY-----`;
    const end = glue("-----END ", "PRIVATE KEY-----");
    const body = "U3ludGgzdGljS2V5TWF0ZXJpYWw";
    const history = new ProcessOutputHistory(createSecretRedactor([]), []);
    history.append(Buffer.from(`${begin}\n`));
    history.append(Buffer.from(`${body}\n`));
    expect(history.evidenceText()).not.toContain(body);
    history.append(Buffer.from(`${end}\ndone\n`));
    expect(history.evidenceText()).toBe("<redacted>\ndone\n");
    for (const step of [1, 7, 4096])
      expect(streamed(`${begin}\n${body}\n${end}\ndone\n`, step)).toBe("<redacted>\ndone\n");
  });

  it("masksAKnownSecretThatItselfHoldsColourCodes", () => {
    const secret = `${E}[32mopaque-private-value${E}[0m`;
    for (const step of [1, 6, 4096])
      expect(streamed(`got ${secret} back\ndone\n`, step, [secret])).toBe(
        "got <redacted-secret> back\ndone\n",
      );
    const redact = createSecretRedactor([secret]);
    expect(redact(`got ${secret} back`)).toBe("got <redacted-secret> back");
    expect(redact("got opaque-private-value back")).toBe("got <redacted-secret> back");
    const multiline = `${E}[1mfirst-synthetic${E}[0m\nsecond-synthetic`;
    for (const step of [1, 9, 4096])
      expect(streamed(`${multiline}\nend\n`, step, [multiline])).toBe("<redacted-secret>\nend\n");
  });

  it("leavesARunLongerThanAnyRealSequenceAsWritten", () => {
    // 64 characters is the longest sequence removed; a longer run of its
    // characters is text, whole or cut by chunks.
    const longest = `${E}[${"1;".repeat(30)}1m`;
    expect(longest.length).toBe(64);
    const longer = `${E}[${"1;".repeat(31)}m`;
    const endless = `${E}[${"1;".repeat(200)}`;
    for (const step of [1, 50, 4096]) {
      expect(streamed(`a${longest}b\n`, step)).toBe("ab\n");
      expect(streamed(`a${longer}b\n`, step)).toBe(`a${longer}b\n`);
      expect(streamed(`a${endless}\nb\n`, step)).toBe(`a${endless}\nb\n`);
    }
  });

  it("withholdsASecretCutShortAheadOfAnUnfinishedSequence", () => {
    const secret = "synthetic-known-value-0001";
    for (const opening of [E, `${E}[`, `${E}[3`, `${E}[1;3`])
      for (const step of [1, 7, 4096]) {
        const out = streamed(`ok\ngot ${secret.slice(0, 18)}${opening}`, step, [secret]);
        expect(out).toBe("ok\ngot <redacted-fragment>");
      }
  });

  it("staysLinearOnALongRunOfSequenceCharactersBesideASecretOfThem", () => {
    const secret = `${"0".repeat(200_000)}x`;
    // The removal itself: what a stream then does with a secret of one
    // repeated character is the framing's own cost, not measured here.
    const run = `${E}[${"0".repeat(200_000)}m\n`;
    expect(stripTerminalStyling(run, [secret])).toBe(run);
    const many = `${`${E}[${"0".repeat(60)}m`.repeat(20_000)}\n`;
    expect(stripTerminalStyling(many, [secret])).toBe("\n");
  }, 2_000);

  it.each([
    // `ESC[g` and `ESC[12a` are sequences too: one that would take the first
    // characters of a known secret is left, so the secret is matched whole.
    ["gsynthetic-known-value-0001", `${E}[`],
    ["12asynthetic-known-value-0001", `${E}[`],
    ["msynthetic-known-value-0001", `${E}[1;3`],
    ["first-synthetic\nsecond-synthetic", `${E}[`],
  ])("masksAKnownSecretThatASequenceRunsInto: %j", async (secret, opening) => {
    const text = `got ${opening}${secret}\ndone\n`;
    for (const step of [1, 4, 11, 4096]) {
      const out = streamed(text, step, [secret]);
      expect(out).toBe(`got ${opening}<redacted-secret>\ndone\n`);
    }
    const dir = mkdtempSync(join(tmpdir(), "attest-ansi-"));
    try {
      const runner = createSubprocRunner({
        artifactsDir: dir,
        secrets: [secret],
        redact: createSecretRedactor([secret]),
      });
      runner.record({
        command: "tool",
        args: [],
        exitCode: 0,
        durationMs: 1,
        stdout: text,
        stderr: "",
      });
      await runner.drain();
      const [name] = readdirSync(join(dir, "subproc"));
      const log = readFileSync(join(dir, "subproc", name as string), "utf8");
      expect(log).toContain(`got ${opening}<redacted-secret>\ndone\n`);
      await runner.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keepsTheRawStreamForMatchingAsWritten", () => {
    const history = new ProcessOutputHistory(createSecretRedactor([]), []);
    const text = `${E}[32mready${E}[0m\n`;
    for (const byte of Buffer.from(text)) history.append(Buffer.from([byte]));
    expect(history.text).toBe(text);
    expect(history.evidenceText()).toBe("ready\n");
  });

  describe("in the log a finished run writes", () => {
    const dirs: string[] = [];
    afterEach(() => {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });
    it("masksBothStreamsThroughColourCodes", async () => {
      const dir = mkdtempSync(join(tmpdir(), "attest-ansi-"));
      dirs.push(dir);
      const runner = createSubprocRunner({ artifactsDir: dir, redact: createSecretRedactor([]) });
      runner.record({
        command: "tool",
        args: [],
        exitCode: 0,
        durationMs: 1,
        stdout: `${E}[36mpassword=${E}[0m${GENERATED}\n${E}[32mok${E}[0m\n`,
        stderr: `${E}[31m${glue("gh", "p_", FILL)}${E}[0m\n`,
      });
      await runner.drain();
      const [name] = readdirSync(join(dir, "subproc"));
      const log = readFileSync(join(dir, "subproc", name as string), "utf8");
      expect(log).not.toContain(GENERATED);
      expect(log).not.toContain(FILL);
      expect(log).not.toContain(E);
      expect(log).toContain("password=<redacted>\nok\n");
      await runner.close();
    });
  });

  it("staysLinearBesideLargeSecretsThatOpenLikeASequenceEnds", () => {
    const secrets = ["m", "0m", "1m"].map((opening) => `${opening}${"z".repeat(1_000_000)}`);
    const out = streamed(`${`${E}[31mred${E}[0m `.repeat(40_000)}\n`, 65_536, secrets);
    expect(out).toBe(`${"red ".repeat(40_000)}\n`);
  }, 4_000);

  describe("the finished run log beside its known secrets", () => {
    const dirs: string[] = [];
    afterEach(() => {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });
    async function logged(
      stdout: string,
      options: Omit<Parameters<typeof createSubprocRunner>[0], "artifactsDir">,
    ): Promise<string> {
      const dir = mkdtempSync(join(tmpdir(), "attest-ansi-"));
      dirs.push(dir);
      const runner = createSubprocRunner({ artifactsDir: dir, ...options });
      runner.record({ command: "tool", args: [], exitCode: 0, durationMs: 1, stdout, stderr: "" });
      await runner.drain();
      const [name] = readdirSync(join(dir, "subproc"));
      await runner.close();
      return readFileSync(join(dir, "subproc", name as string), "utf8");
    }

    it("masksASecretRegisteredWithAColourCodeAndPrintedPlainAfterAnOpening", async () => {
      const secret = `gsynthetic${E}[31m-known-value-0001`;
      const log = await logged(`got ${E}[gsynthetic-known-value-0001\ndone\n`, {
        secrets: [secret],
        redact: createSecretRedactor([secret]),
      });
      expect(log).toContain(`got ${E}[<redacted-secret>\ndone\n`);
      expect(streamed(`got ${E}[gsynthetic-known-value-0001\ndone\n`, 3, [secret])).toBe(
        `got ${E}[<redacted-secret>\ndone\n`,
      );
    });

    it("masksASecretRegisteredWithASequenceCutAtEitherEnd", async () => {
      // What a verb gets by cutting coloured stdout at a piece of a colour
      // code (`.split("[0m")[0]`) and exporting the piece as private.
      const value = "synthetic-known-value-0002";
      const printed = `ok\ninvite: ${E}[33m${value}${E}[0m\ndone\n`;
      const registered = [
        `${value}${E}`,
        `${value}${E}[`,
        `${value}${E}[0`,
        `${value}${E}[1;3`,
        `${E}[33m${value}${E}`,
        `[33m${value}`,
        `[33m${value}${E}[0`,
        `  ${value}${E}[0\n`,
      ];
      for (const secret of registered) {
        const log = await logged(printed, {
          secrets: [secret],
          redact: createSecretRedactor([secret]),
        });
        expect(log, JSON.stringify(secret)).toContain("ok\ninvite: <redacted-secret>\ndone\n");
        for (const step of [1, 5, 4096])
          expect(streamed(printed, step, [secret]), JSON.stringify(secret)).toBe(
            "ok\ninvite: <redacted-secret>\ndone\n",
          );
      }
      // Secrets handed over as a one-shot iterable are read once for both.
      const once = (function* () {
        yield `${value}${E}[`;
      })();
      expect(createSecretRedactor(once)(`invite: ${value} sent`)).toBe(
        "invite: <redacted-secret> sent",
      );
      // Only one end is a cut sequence: the other end stays in the match.
      const bracketed = `[b]${value}${E}[0`;
      expect(streamed(`got ${E}[1m[b]${value}${E}[0m\n`, 3, [bracketed])).toBe(
        "got <redacted-secret>\n",
      );
      const lines = `first-synthetic-line\n${value}${E}[`;
      for (const step of [1, 5, 4096])
        expect(
          streamed(`${E}[2mfirst-synthetic-line${E}[0m\n${E}[2m${value}${E}[0m\nend\n`, step, [
            lines,
          ]),
        ).toBe("<redacted-secret>\nend\n");
    });

    it("masksBesideSecretsMadeOfSequenceOpenings", () => {
      // 100,000 openings each: work that grew with the square would not finish.
      const secrets = [`${E}[`.repeat(100_000), `[${"1;".repeat(100_000)}`, E.repeat(200_000)];
      const redact = createSecretRedactor(secrets);
      expect(redact("plain synthetic line")).toBe("plain synthetic line");
      expect(streamed(`${E}[32mok${E}[0m\n`, 4096, secrets)).toBe("ok\n");
    });

    it("keepsNoSequenceForASpellingDerivedFromACut", async () => {
      // `[am` also registers `m`, which every colour code ends in, and `[amk`
      // registers `mk`, which a code ahead of a `k` runs into. Neither keeps
      // the code in: left in, it would split the other secret.
      const value = "synthetic-known-value-0004";
      const printed = `got ${value.slice(0, 10)}${E}[32m${value.slice(10)}${E}[0m\ndone\n`;
      for (const other of ["[am", "[amk", `mk${E}[`]) {
        const secrets = [other, value];
        const log = await logged(printed, { secrets, redact: createSecretRedactor(secrets) });
        expect(log, other).toContain("got <redacted-secret>\ndone\n");
        for (const step of [1, 5, 4096])
          expect(streamed(printed, step, secrets), other).toBe("got <redacted-secret>\ndone\n");
      }
      expect(streamed(`got ${E}[3${value}\n`, 3, [value])).toBe(`got ${E}[3<redacted-secret>\n`);
    });

    it("writesAPlaceholderNotTheOutputWhenItsSecretsCannotBeRead", async () => {
      const log = await logged(`${E}[32mprivate-output-line${E}[0m\n`, {
        redact: createSecretRedactor([]),
        learnedSecrets: () => {
          throw new Error("secrets unavailable");
        },
      });
      expect(log).toContain("--- stdout ---\n<redaction-failed>\n--- stderr ---");
      expect(log).not.toContain("private-output-line");
    });
  });

  it("staysLinearOnEscapeHeavyOutput", () => {
    for (const fragment of [`${E}[`, `${E}[0;`, `${E}[31m`, `${E}[31mpassword=${E}[0m`, `${E}`]) {
      streamed(`${fragment.repeat(20_000)}\n`, 65_536);
      streamed(`${fragment}\n`.repeat(20_000), 65_536);
    }
  }, 4_000);
});

describe("a confirmation field is a credential like the field it repeats", () => {
  it("masksConfirmationFieldsOfARecordedBody", () => {
    const out = redactRecordedBody({
      user: { login: "violet", password: "hunter2", password_confirmation: "hunter2" },
      passwordConfirmation: "hunter2",
      password_confirm: "hunter2",
      passwordRepeat: "hunter2",
      password_again: "hunter2",
      passwordVerify: "hunter2",
      password1: "hunter2",
      password2: "hunter2",
      new_password1: "hunter2",
      PASSWORD_CONFIRMATION: "hunter2",
      passwd_confirm: "hunter2",
      pwd2: "hunter2",
      "user[password_confirmation]": "hunter2",
    });
    // The whole record: a dropped field fails as a published one does.
    const masked = "<redacted>";
    expect(JSON.parse(JSON.stringify(out))).toEqual({
      user: { login: "violet", password: masked, password_confirmation: masked },
      passwordConfirmation: masked,
      password_confirm: masked,
      passwordRepeat: masked,
      password_again: masked,
      passwordVerify: masked,
      password1: masked,
      password2: masked,
      new_password1: masked,
      PASSWORD_CONFIRMATION: masked,
      passwd_confirm: masked,
      pwd2: masked,
      "user[password_confirmation]": masked,
    });
  });

  it("keepsTheNamesTestsReadBack", () => {
    const readable = {
      secretName: "tls",
      tokenCount: 3,
      authMethod: "sso",
      nextPageToken: "CAESBQi4",
      pageToken: "abc",
      csrfToken: "x",
      password_hint: "pet",
      passwordPolicy: "strict",
      password_confirmation_sent: true,
      password12: "not-a-field",
      confirmation: "c-1",
      tokenConfirmation: "t-1",
      token2: "t-2",
      repeat: 3,
    };
    expect(JSON.parse(JSON.stringify(redactRecordedBody(readable)))).toEqual(readable);
  });

  it.each([
    ["password_confirmation=Sup3rS3cret9", "password_confirmation=<redacted>"],
    ["password_confirmation=hunter2", "password_confirmation=<redacted>"],
    ["passwordConfirmation: hunter2", "passwordConfirmation=<redacted>"],
    ["PASSWORD_CONFIRMATION=hunter2", "PASSWORD_CONFIRMATION=<redacted>"],
    ["password1=Sup3rS3cret9", "password1=<redacted>"],
    ["password2=hunter2", "password2=<redacted>"],
    ["password_confirm=hunter2&next=1", "password_confirm=<redacted>&next=1"],
    ["passwordRepeat=hunter2", "passwordRepeat=<redacted>"],
    ["password_again=hunter2", "password_again=<redacted>"],
    ["password-verify=hunter2", "password-verify=<redacted>"],
    ['{"password_confirmation":"hunter2"}', '{"password_confirmation":"<redacted>"}'],
    ['{"password2": "hunter2", "n": 1}', '{"password2":"<redacted>", "n": 1}'],
    // A longer name keeps the generated-value test, as `new_password` does.
    ["new_password_confirmation=Sup3rS3cret9", "new_password_confirmation=<redacted>"],
    // A name the suffix does not make a credential's is not read as one pair,
    // so a credential inside its value is still found.
    ['token2="mysql --password=hunter2 mydb"', 'token2="mysql --password=<redacted> mydb"'],
    [
      'passwordconfirm="mysql --password=hunter2 mydb"',
      'passwordconfirm="mysql --password=<redacted> mydb"',
    ],
    [
      'secret_confirm="deploy --api-key=k1 now"',
      'secret_confirm="deploy --api-key=<redacted> now"',
    ],
    ["pwd_confirm=Sup3rS3cret9", "pwd_confirm=<redacted>"],
  ])("masksInText: %s", (text, masked) => {
    expect(redactText(text)).toBe(masked);
    expect(redactText(masked)).toBe(masked);
  });

  it.each([
    "password_confirmation: does not match",
    '{"password_confirmation":"must match the password"}',
    "password_confirmation=required",
    "password2: mismatch",
    "new_password_confirmation=hunter2",
    // The suffix must be the whole of what follows the credential word.
    "password_confirmation_sent=20261117a",
    "password12=20261117a",
    "passwordconfirm=20261117a",
    "token_confirmation=20261117a",
    "token2=20261117a",
    "secretName=tls-cert-2026",
    "tokenCount=20261117",
    "authMethod=password2026",
    "nextPageToken=CAESBQi4abcdef12",
    "csrfToken=abcdef1234567890",
  ])("leavesAsWritten: %s", (text) => {
    expect(redactText(text)).toBe(text);
  });
});

describe("a standalone JWE is masked whole", () => {
  const IV = "AbCdEfGhIjKlMnOp";
  const CIPHERTEXT = "QrStUvWxYz0123456789AbCdEfGhIjKlMnOp";
  const TAG = "AbCdEfGhIjKlMnOpQrStUv";
  // `alg: dir` leaves the encrypted-key part empty (an Auth.js session token).
  const DIRECT = `${b64u('{"alg":"dir","enc":"A256CBC-HS512"}')}..${IV}.${CIPHERTEXT}.${TAG}`;
  const WRAPPED = `${b64u('{"alg":"RSA-OAEP","enc":"A256GCM"}')}.EncKeyAbCdEfGhIjKlMnOp.${IV}.${CIPHERTEXT}.${TAG}`;

  it.each([
    [DIRECT, "<redacted-jwt>"],
    [`session ${DIRECT} ok`, "session <redacted-jwt> ok"],
    [`"${DIRECT}"`, '"<redacted-jwt>"'],
    [WRAPPED, "<redacted-jwt>"],
    [`got ${WRAPPED}, next`, "got <redacted-jwt>, next"],
    [`${b64u('{ "alg": "dir" }')}..${IV}.${CIPHERTEXT}.${TAG}`, "<redacted-jwt>"],
    [`got ${JWT} back`, "got <redacted-jwt> back"],
  ])("masksTheWholeToken: %s", (text, masked) => {
    expect(redactText(text)).toBe(masked);
    expect(createSecretRedactor(["known-literal-0001"])(`${text} known-literal-0001`)).toBe(
      `${masked.replace("<redacted-jwt>", "<redacted-secret>")} <redacted-secret>`,
    );
  });

  it.each([
    "at org.springframework.security.authentication.ProviderManager.authenticate(ProviderManager.java:182)",
    "eyeball-service..deployment-config.production-values.yaml-template",
    "ewok-village-01.a.deployment-config.production-values.staging-values",
    "com.example.service.internal.handlers.RequestHandler.handle",
    "aaaaaaaaaa..bbbbbbbbbb.cccccccccc.dddddddddd",
    // A JWE must start a word.
    `v2_${DIRECT}`,
  ])("leavesADottedNameAsWritten: %s", (text) => {
    expect(redactText(text)).toBe(text);
  });

  it("staysLinearOnALongDottedRun", () => {
    for (const fragment of ["eyJaaaaaaa.", "eyJaaaaaaa..", "eyJaaaaaaa..bbbbbbbbbb.", "eyJ."])
      redactText(fragment.repeat(40_000));
  }, 2_000);
});

describe("every assignment ahead of a command is read, not only the first", () => {
  it.each([
    ["NODE_ENV=test API_KEY=k1abc npm test", "NODE_ENV=test API_KEY=<redacted> npm test"],
    ["FOO=bar PASSWORD=hunter2 npm test", "FOO=bar PASSWORD=<redacted> npm test"],
    ["PASSWORD=hunter2 TOKEN=abc123 npm test", "PASSWORD=<redacted> TOKEN=<redacted> npm test"],
    [
      "ok\n  CI=1\tNODE_ENV=test  SECRET=opensesame ./run.sh --fast",
      "ok\n  CI=1\tNODE_ENV=test  SECRET=<redacted> ./run.sh --fast",
    ],
    ["A=1 B=2 C=3 D=4 TOKEN=abcdefg make", "A=1 B=2 C=3 D=4 TOKEN=<redacted> make"],
  ])("masksTheValue: %s", (text, masked) => {
    expect(redactText(text)).toBe(masked);
    expect(redactText(masked)).toBe(masked);
  });

  it.each([
    // Not a run of assignments from the start of the line: stated limits.
    "RUN API_KEY=opensesame npm ci",
    "Step 4/5 : RUN API_KEY=opensesame npm ci",
    "sh -c 'PASSWORD=opensesame npm test'",
    "retrying FOO=bar PASSWORD=opensesame npm test",
    // A lower-case name is a field of a log line, not an environment variable.
    "level=info PASSWORD=opensesame for the db",
    // A flag word, a place, and a compound name keep their own rules.
    "NODE_ENV=test PASSWORD=false npm test",
    "NODE_ENV=test PASSWORD=./secrets/db.txt npm test",
    "NODE_ENV=test DB_PASSWORD=hunter2 npm test",
  ])("leavesAsWritten: %s", (text) => {
    expect(redactText(text)).toBe(text);
  });

  it("staysLinearOnALongRunOfAssignments", () => {
    redactText("PASSWORD=a ".repeat(60_000));
    redactText(`${"A=1 ".repeat(60_000)}PASSWORD=hunter2 x`);
    redactText(`${" ".repeat(200_000)}PASSWORD=hunter2 x`);
    // Linear takes about 1 s here and was seen at 2.4 s on a busy CI runner; a
    // pattern that rescans the run takes longer than this on the last input alone.
  }, 10_000);
});

describe("a Rack or Django HTTP_AUTHORIZATION entry is an Authorization header", () => {
  it.each([
    ["HTTP_AUTHORIZATION: Basic U3ludGgzdGljOlZhbHVlOTk=", "HTTP_AUTHORIZATION: <redacted-auth>"],
    ["HTTP_AUTHORIZATION=Basic U3ludGgzdGljOlZhbHVlOTk=", "HTTP_AUTHORIZATION=<redacted-auth>"],
    [
      '"HTTP_AUTHORIZATION": "Bearer 12|Synth3ticValue99", "n": 1',
      '"HTTP_AUTHORIZATION":"<redacted-auth>", "n": 1',
    ],
    ["HTTP_AUTHORIZATION: Synth3ticValue99", "HTTP_AUTHORIZATION: <redacted-auth>"],
    [
      "HTTP_PROXY_AUTHORIZATION: Basic U3ludGgzdGljOlZhbHVlOTk=",
      "HTTP_PROXY_AUTHORIZATION: <redacted-auth>",
    ],
    ["'HTTP_AUTHORIZATION': 'Token Synth3ticValue99'", "'HTTP_AUTHORIZATION': '<redacted-auth>'"],
    [
      '{"HTTP_AUTHORIZATION":["Basic U3ludGgzdGljOk9uZTE=","Basic U3ludGgzdGljOlR3bzI="],"n":1}',
      '{"HTTP_AUTHORIZATION":"<redacted-auth>","n":1}',
    ],
    [
      '{"HTTP_AUTHORIZATION":["unused","Basic U3ludGgzdGljOlR3bzI="]}',
      '{"HTTP_AUTHORIZATION":"<redacted-auth>"}',
    ],
    [
      '{"HTTP_PROXY_AUTHORIZATION":["Synth3ticValue99"]}',
      '{"HTTP_PROXY_AUTHORIZATION":"<redacted-auth>"}',
    ],
    [
      String.raw`{"HTTP_AUTHORIZATION":"Digest username=\"u\", response=\"0123456789abcdef0123456789abcdef\"","n":1}`,
      '{"HTTP_AUTHORIZATION":"<redacted-auth>","n":1}',
    ],
  ])("masksTheCredential: %s", (text, masked) => {
    expect(redactText(text)).toBe(masked);
    expect(redactText(masked)).toBe(masked);
  });

  it.each([
    "HTTP_AUTHORIZATION: role=admin, scope=read",
    "MY_AUTHORIZATION: Basic access only",
    "HTTP_AUTHORIZATION_MODE: Basic",
    '{"HTTP_AUTHORIZATION":["role=admin","scope=read"]}',
  ])("leavesAsWritten: %s", (text) => {
    expect(redactText(text)).toBe(text);
  });
});
