/**
 * Two redaction layers for session output:
 *
 * 1. Value redaction ({@link createSecretRedactor}): exact secret values the
 *    session was handed or learned are masked wherever they appear. This is
 *    the layer to rely on.
 * 2. Shape redaction ({@link redactText}): defense in depth, limited to
 *    generic credential shapes. No product-specific rules (ADR-001).
 */

const REDACT_URL_DUMMY_HOST = "__attest-redact-url-base__";

/**
 * The synthetic `https:` used to parse a protocol-relative reference drops an
 * explicit `:443` as the default port; from an http page that is a different
 * port, so put back what the reference actually named.
 */
function keepExplicitPort(raw: string, host: string): string {
  const authority = /^\/\/(?:[^/?#]*@)?([^/?#]*)/.exec(raw)?.[1] ?? "";
  return authority.endsWith(":443") && !host.endsWith(":443") ? `${host}:443` : host;
}

/** For a URL the parser refused: an `@` ahead of its query may be userinfo. */
function mayHideUserinfo(raw: string): boolean {
  return (raw.split(/[?#]/, 1)[0] as string).includes("@");
}

/**
 * Strips the query and fragment, keeping scheme, host and path so a reader
 * still sees which endpoint a request hit.
 *
 * Idempotent on its own output, because some captures are redacted twice.
 * {@link scrubUrlsInText} stops a URL match at `<`, so `https://h/x?<redacted>`
 * arrives here as `https://h/x?` with an empty parsed query. A present but
 * empty `?` or `#` is therefore kept, or the marker would be rewritten to
 * `https://h/x<redacted>`.
 */
function redactUrl(raw: string): string {
  if (!raw) return raw;
  const protocolRelative = raw.startsWith("//");
  try {
    const u = new URL(protocolRelative ? `https:${raw}` : raw, `http://${REDACT_URL_DUMMY_HOST}/`);
    if (
      u.protocol !== "http:" &&
      u.protocol !== "https:" &&
      u.protocol !== "ws:" &&
      u.protocol !== "wss:"
    ) {
      return raw;
    }
    // `?` looked for only ahead of the fragment: a `#a?b` fragment has no query.
    const beforeHash = raw.split("#", 1)[0] ?? raw;
    const search = u.search !== "" ? "?<redacted>" : beforeHash.includes("?") ? "?" : "";
    // A `#` in `raw` with an empty parsed hash is a trailing empty fragment:
    // the tail of an already-redacted marker.
    const hash = u.hash !== "" ? "#<redacted>" : raw.includes("#") ? "#" : "";
    if (protocolRelative) return `//${keepExplicitPort(raw, u.host)}${u.pathname}${search}${hash}`;
    if (u.host === REDACT_URL_DUMMY_HOST) {
      // The input was relative: emit it as relative.
      return `${u.pathname}${search}${hash}`;
    }
    return `${u.protocol}//${u.host}${u.pathname}${search}${hash}`;
  } catch {
    // A protocol-relative reference has an authority: do not retain it when
    // parsing failed, since it may carry userinfo.
    if (protocolRelative) return "//<redacted>";
    // Nor when an `@` ahead of the query says it may: `https://u:p@h:99999/x` has
    // a bad port. With no `@` the endpoint stays, as an unparseable URL is often
    // the very failure the reader is debugging.
    if (mayHideUserinfo(raw)) return `${raw.slice(0, raw.indexOf("//") + 2)}<redacted>`;
    // Unparseable even with a base: cut the query and fragment off by hand.
    let out = raw;
    const hashIdx = out.indexOf("#");
    if (hashIdx !== -1) out = `${out.slice(0, hashIdx)}#<redacted>`;
    const qIdx = out.indexOf("?");
    if (qIdx !== -1) {
      const tail = hashIdx !== -1 ? "#<redacted>" : "";
      out = `${out.slice(0, qIdx)}?<redacted>${tail}`;
    }
    return out;
  }
}

type Redactor = {
  re: RegExp;
  // biome-ignore lint/suspicious/noExplicitAny: String.replace passes groups, then the offset (a number) and the whole text.
  replace: string | ((match: string, ...groups: any[]) => string);
  /** The match is `key <sep> value`, and only the value is the credential. */
  keyed?: true;
  /** The capture groups that hold the credential; the pattern carries the `d` flag. */
  valueGroups?: readonly number[];
  /** For a rule whose pattern alone cannot judge a match: `false` leaves it as written. */
  accept?: (match: RegExpExecArray) => boolean;
};

/**
 * What the shape layer masks, and where it stops.
 *
 * Evidence is read to debug a failing test, so a mask on ordinary text
 * (`nextPageToken`, a form error under `new_password`, `cache-key`) costs the
 * reader the value they came for. Guessing from a name can never be complete
 * either. So:
 *
 * 1. A known value is always masked (the value layer).
 * 2. An unmistakable shape is masked: an `Authorization` credential, a token
 *    with a well-known issuer prefix, a PEM private key, cookies, JWTs, emails,
 *    URL queries, and a `NAME=value` pair whose name says credential and whose
 *    value looks generated (under a name that is only ever a credential, any
 *    value that is not prose, a flag or a place).
 * 3. Nothing else is guessed. A new rule needs both a shape no ordinary text
 *    has and a real credential that has it.
 */

/** `fooBarBaz` / `foo-bar_baz` → ["foo","bar","baz"]; `DBPassword` → ["db","password"]. */
function keySegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((segment) => segment.length > 0);
}

/**
 * Credential names in free text: `DB_PASSWORD=…`, `export GITHUB_TOKEN=…`,
 * `X-Api-Key: …`, `"authToken": "…"`. The name's LAST segment decides: text
 * is full of `TOKEN_COUNT=3` and `password_hint: …`. A recorded body's keys
 * are read by the same rule ({@link isCredentialKey}).
 */
const PAIR_LAST_SEGMENTS = new Set([
  "password",
  "passwd",
  "pwd",
  "token",
  "secret",
  "apikey",
  "credentials",
  "credential",
]);
// `key` names a credential only after one of these (`api_key`, `X-Api-Key`,
// `privateKey`, `AWS_SECRET_ACCESS_KEY`). Any other `*_key` is a map, sort,
// cache or object key far more often than a credential, so it is not guessed.
const KEY_CONTEXT_SEGMENTS = new Set(["api", "secret", "private", "access"]);
// A `token` or `key` name holding one of these is not a credential:
// pagination cursors (`nextPageToken`, `continuation_token`), request
// plumbing (`csrf_token`, `Idempotency-Key`, `cache-key`, `routing_key`) and
// keys published on purpose (`public_key`, `stripe_publishable_key`). Tests
// read and assert on these. A name that ends in `password` or `secret` says
// credential outright, so `REDIS_CACHE_PASSWORD` is not let off by `cache`.
const NON_CREDENTIAL_SEGMENTS = new Set([
  "page",
  "next",
  "continuation",
  "cursor",
  "csrf",
  "idempotency",
  "cache",
  "routing",
  "public",
  "publishable",
]);
// A sign-up body sends the password twice. A password word followed only by
// one of these, or by a single digit (`password1`, `password2`), names the
// same credential, so the name is read as if the suffix were not there. Only
// a password word: `token2` and `secret_confirm` are not fields a form has.
const CONFIRMABLE_SEGMENTS = new Set(["password", "passwd", "pwd"]);
const CONFIRMATION_SUFFIXES = ["confirmation", "confirm", "repeat", "again", "verify"];
const NUMBERED_PASSWORD = /^(password|passwd|pwd)[0-9]$/;

/** A name's {@link keySegments}, with a confirmation suffix taken off. */
function credentialSegments(name: string): string[] {
  const segments = keySegments(name);
  const last = segments.at(-1) ?? "";
  if (CONFIRMATION_SUFFIXES.includes(last) && CONFIRMABLE_SEGMENTS.has(segments.at(-2) ?? ""))
    return segments.slice(0, -1);
  const numbered = NUMBERED_PASSWORD.exec(last);
  return numbered ? [...segments.slice(0, -1), numbered[1] as string] : segments;
}

const PAIR_WORDS = [...PAIR_LAST_SEGMENTS, "key"];
// lower, UPPER and Capitalized, spelled out: under an `i` flag the pattern
// could not see a camelCase boundary, and `monkey=` would read as `mon` + `key`.
const PAIR_WORD = PAIR_WORDS.flatMap((word) => [
  word,
  word.toUpperCase(),
  `${word[0]?.toUpperCase()}${word.slice(1)}`,
]).join("|");
// Segments up to the last, then the word as a segment of its own: after a
// separator, after a camelCase boundary (`authToken`, or an initialism's end
// as in `APIKey`, `DBPassword`), or as the whole name. A segment run and its
// separator share no character, so a name that fails is read once.
// A confirmation suffix may close a password name, in the spellings
// {@link credentialSegments} reads as a part of their own: after a separator,
// capitalised (`passwordConfirm`), or one digit. Nothing wider: a name matched
// here and then refused takes its value with it, and a credential inside that
// value (`token2="mysql --password=…"`) would never be looked at.
const cased = (word: string) => [
  word,
  word.toUpperCase(),
  `${word[0]?.toUpperCase()}${word.slice(1)}`,
];
const CONFIRMABLE_WORD = [...CONFIRMABLE_SEGMENTS].flatMap(cased).join("|");
const PAIR_SUFFIX = `(?:[_-]+(?:${CONFIRMATION_SUFFIXES.flatMap(cased).join("|")})|${CONFIRMATION_SUFFIXES.map(
  (word) => `${word[0]?.toUpperCase()}${word.slice(1)}`,
).join("|")}|[0-9])`;
const PAIR_NAME = `(?:[A-Za-z0-9]+[_-]+)*(?:[A-Za-z0-9]*(?:[a-z0-9](?=[A-Z])|[A-Z](?=[A-Z][a-z])))?(?:(?:${CONFIRMABLE_WORD})${PAIR_SUFFIX}|${PAIR_WORD})`;
// A whole quoted string, spaces included, on one line: a quote left open must
// not take the lines after it.
const PAIR_QUOTED_VALUE = String.raw`"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'`;
// A value quoted inside a JSON string (`"cmd":"X_TOKEN=\"a b\""`, or a JSON
// document logged as a string): its quotes arrive escaped.
const PAIR_ESCAPED_VALUE = String.raw`\\"[^"\r\n]*?\\"`;
// A further quoted piece of the same value (`"abc"'def'`).
const PAIR_JOINED_QUOTED = String.raw`"[^"\\\r\n,]*"|'[^'\\\r\n,]*'`;

function isCredentialName(name: string): boolean {
  const segments = credentialSegments(name);
  const last = segments.at(-1) ?? "";
  if (
    (last === "token" || last === "key") &&
    segments.some((segment) => NON_CREDENTIAL_SEGMENTS.has(segment))
  )
    return false;
  if (PAIR_LAST_SEGMENTS.has(last)) return true;
  return last === "key" && KEY_CONTEXT_SEGMENTS.has(segments.at(-2) ?? "");
}

/**
 * Whether a value under a credential name reads as a generated secret, not as
 * the words, flags and paths such names also hold (`mfa_token: sent`,
 * `has_token=yes`, `pwd=build`, `imagePullSecret: regcred`, a form error under
 * `new_password`, `GOOGLE_APPLICATION_CREDENTIALS=/tmp/key.json`).
 *
 * 8 is the shortest length password policies commonly allow, and a shorter
 * value is nearly always a word. Below 16 characters a digit is required:
 * that keeps every flag word out (`true`, `yes`, `disabled`, `none`,
 * `undefined`, `same-origin`) without listing them, and a digit-free value of
 * 16+ is too long to be one. A human-chosen password with no digit under 16
 * characters is therefore not masked by shape: bind it as a secret.
 */
function looksLikeSecret(value: string): boolean {
  if (value.length < 8 || /\s/.test(value) || isMarkerOrPlace(value)) return false;
  return /\d/.test(value) || value.length >= 16;
}

/** A value no credential name makes a secret: a mask marker, a path or a URL. */
function isMarkerOrPlace(value: string): boolean {
  // A marker is already masked: rewriting it would swap the known-secret
  // marker for this rule's. A whole marker only: text after one still counts.
  if (/^<redacted(?:-[a-z]+)?>$/.test(value)) return true;
  // A path (POSIX, home, relative, drive, UNC) names where a credential is, and
  // a URL's own credentials (userinfo, query) are masked by the URL rules.
  // `/` also starts one base64 value in 64, so a `+` or `=` reads as base64.
  if (/^(?:~|\.\.?[/\\]|[A-Za-z]:[/\\]|\\\\)/.test(value)) return true;
  if (value.startsWith("/") && !/[+=]/.test(value)) return true;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

// Names that are a credential and nothing else, with `-` and `_` taken out.
// Under one of these a human-chosen value (`password=hunter2`) is as likely as
// a generated one, and no ordinary field is called this, so the value test
// below is the loose one. A longer name (`new_password`, `has_token`,
// `DB_PASSWORD`) keeps {@link looksLikeSecret}: those hold flags, errors and
// counts. `pwd` is left out: it is the shell's working directory.
const BARE_NAME_PARTS = [
  ["password"],
  ["passwd"],
  ["secret"],
  ["token"],
  ["client", "secret"],
  ["api", "key"],
  ["access", "token"],
  ["refresh", "token"],
  ["auth", "token"],
  ["private", "key"],
  ["secret", "key"],
];
const BARE_CREDENTIAL_NAMES = new Set(BARE_NAME_PARTS.map((parts) => parts.join("")));
// The bare names in any letter case and run together (`PaSsWoRd`,
// `clientsecret`), which {@link PAIR_NAME} cannot read: it needs the
// credential word to start a segment. Each letter is spelled as a class, for
// the reason PAIR_WORD is: the rule's pattern carries no `i` flag.
const BARE_NAME = BARE_NAME_PARTS.map((parts) =>
  parts.map((part) => part.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`)).join("[_-]?"),
).join("|");
const PAIR_OR_BARE_NAME = `(?:${PAIR_NAME}|${BARE_NAME})`;
// What a form or a config says about a credential without being one.
const FLAG_WORDS = new Set([
  "yes",
  "no",
  "true",
  "false",
  "on",
  "off",
  "enabled",
  "disabled",
  "none",
  "null",
  "sent",
  "required",
  "optional",
]);

function isBareCredentialName(name: string): boolean {
  return (
    BARE_CREDENTIAL_NAMES.has(name.replace(/[-_]/g, "").toLowerCase()) ||
    BARE_CREDENTIAL_NAMES.has(credentialSegments(name).join(""))
  );
}

/** Any value at all, short or all letters, bar the ones that are plainly not
 *  a credential: prose (it has spaces), a flag word, a marker, a path or URL. */
function isBareCredentialValue(value: string): boolean {
  if (value.length === 0 || /\s/.test(value)) return false;
  return !FLAG_WORDS.has(value.toLowerCase()) && !isMarkerOrPlace(value);
}

// What an API says about a credential in place of one: `{"token":"expired"}`,
// `token=invalid`, `access_token: missing`, `code: token_not_valid`. Lower-case
// letters and `_` only, so no list of words is kept. 16 is the longest such
// word in common use (`invalid_password`). The cost is stated in the guide: a
// weak all-lower-case password under a bare name is not masked by shape.
const STATUS_WORD = /^[a-z_]{1,16}$/;

/**
 * A credential handed to a command: `--password=hunter2 mydb`, or
 * `PASSWORD=opensesame npm test` at the start of a line. The words after it
 * are the command's arguments, not a sentence, and nobody writes a status
 * word there, so the value takes the loose test alone. Bare names only: a
 * longer flag (`--db-password=`) keeps {@link looksLikeSecret}.
 */
function isCommandLineCredential(
  text: string,
  at: number,
  hit: string,
  name: string,
  rawValue: string,
): boolean {
  if (!isBareCredentialName(name) || !hit.startsWith(`${name}=`)) return false;
  // The value is joined to its `=`: `--password= mydb` passes nothing.
  if (hit.length - rawValue.length !== name.length + 1) return false;
  const [value] = pairValues(rawValue);
  if (value === undefined || value.trim().length === 0) return false;
  if (FLAG_WORDS.has(value.toLowerCase()) || isMarkerOrPlace(value)) return false;
  if (name.startsWith("-")) return true;
  // An environment assignment ahead of a command: an upper-case name that
  // opens its line, alone or after other such assignments (`NODE_ENV=test
  // API_KEY=… npm test`), with a further word after the value. A lower-case
  // one is left to the sentence test (`password=hunter2 for the db`).
  if (/[a-z]/.test(name)) return false;
  if (!opensItsCommand(text, at)) return false;
  WORD_AFTER.lastIndex = at + hit.length;
  return WORD_AFTER.test(text);
}

// Bounds the look-back per name, so a line made of assignments stays linear.
const MAX_COMMAND_PREFIX = 512;
const WORD_AFTER = /[ \t]+[^\s]/y;
// Indentation, then upper-case `NAME=value` words and nothing else.
const ASSIGNMENTS_ONLY = /^[ \t]*(?:[A-Z_][A-Z0-9_]*=[^\s]*[ \t]+)*$/;

function opensItsCommand(text: string, at: number): boolean {
  let start = at;
  while (start > 0 && at - start < MAX_COMMAND_PREFIX && !/[\r\n]/.test(text[start - 1] as string))
    start -= 1;
  if (start > 0 && !/[\r\n]/.test(text[start - 1] as string)) return false;
  return ASSIGNMENTS_ONLY.test(text.slice(start, at));
}

// Words that put a name after them without making a sentence of the line.
const SHELL_KEYWORDS = new Set(["export", "set", "env", "declare", "local", "readonly"]);
// The longest word looked back over; a longer run of letters is not a word.
const MAX_SENTENCE_WORD = 32;
const WORD_BEFORE = /(?:^|\s)([A-Za-z]?[a-z]+) $/;

/**
 * Whether a bare name is a word of a sentence and not a key: an ordinary word
 * and a space come before it on its line (`No such token: 'tok_x'`,
 * `Invalid token: abc`). Asked only of a name followed by `:`. A field's value
 * is not a word (`user=violet password=…`), nor is a shell keyword
 * (`export TOKEN=…`) or a level in capitals (`DEBUG`).
 */
function nameIsInSentence(text: string, at: number): boolean {
  const from = Math.max(0, at - MAX_SENTENCE_WORD - 2);
  const before = text.slice(from, at);
  const word = WORD_BEFORE.exec(before);
  if (word === null) return false;
  // A window that opens mid-line cannot tell where its first word starts.
  if (word.index === 0 && !/^\s/.test(word[0]) && from > 0 && !/\s/.test(text[from - 1] as string))
    return false;
  return !SHELL_KEYWORDS.has((word[1] as string).toLowerCase());
}

// The word after an unquoted value, on the same line: a letter first, and no
// `=` or `:` in it, so the next field of a log line (`user=…`) is not prose.
// Nor is a name with spaces before its separator (`user = …`).
const PROSE_WORD_AFTER = /[ \t]+[A-Za-z][^\s=:]*(?=\s|$)(?![ \t]*[=:])/y;

const QUOTE_AFTER = /[ \t]*["']/y;

/**
 * Whether an unquoted value is the first word of a sentence, or is the name of
 * a quoted value that follows it. An unquoted value ends at the first space,
 * so `password: must be at least 8 characters` is read as `must`; a further
 * word after the value is what tells a form error from `password=hunter2`.
 */
function unquotedValueIsProse(text: string, at: number, hit: string, value: string): boolean {
  if (/^(["']).*\1$/s.test(value)) return false;
  // A cookie-rule name before a quote (`secret=cookie="sid=…"`) is left:
  // masking it would take the name that rule needs to find the credential in
  // the quotes. Only its names: no later rule reads any other (`YWI= "x"`).
  QUOTE_AFTER.lastIndex = at + hit.length;
  if (/^(?:set-cookie|cookie|session_?id)[=:]$/i.test(value) && QUOTE_AFTER.test(text)) return true;
  PROSE_WORD_AFTER.lastIndex = at + hit.length;
  return PROSE_WORD_AFTER.test(text);
}

// A JSON array made only of strings. `\s*(?:,\s*)?` between items, never
// `\s*,?\s*`: with no comma, two `\s*` in a row can split the same spaces many
// ways, and an unterminated array then backtracks exponentially on text a
// server under test controls.
const STRING_ARRAY = String.raw`\[\s*(?:"(?:[^"\\]|\\.)*"\s*(?:,\s*)?)*\]`;

/** The strings of a {@link STRING_ARRAY}, or the one value with its quotes off. */
function pairValues(rawValue: string): string[] {
  // An unquoted value never ends in `]`, so `password=[abc…` is one value.
  if (!(rawValue.startsWith("[") && rawValue.endsWith("]")))
    return [rawValue.replace(/^\\?["']|\\?["']$/g, "")];
  return [...rawValue.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((item) => item[1] as string);
}

/**
 * An array is a credential when any of its strings is: the whole array then
 * goes. The loose test of a bare name is for a single value only, and never
 * for one that reads as prose: `{"token":["a","b"]}` is a list of words.
 */
function isCredentialPair(name: string, rawValue: string, prose = false): boolean {
  const bare = isBareCredentialName(name);
  if (!bare && !isCredentialName(name)) return false;
  const values = pairValues(rawValue);
  const isList = rawValue.startsWith("[") && rawValue.endsWith("]");
  // Ahead of the generated-value test: a 16-letter status word passes that one.
  if (bare && !isList && values.length === 1 && STATUS_WORD.test(values[0] as string)) return false;
  if (values.some(looksLikeSecret)) return true;
  if (prose || !bare) return false;
  const [only] = values;
  return !isList && only !== undefined && isBareCredentialValue(only);
}

/** {@link isCredentialPair} for a name with no quotes round it, where the text
 *  around the pair says how to read it: a command line, a sentence, or a field. */
function isUnquotedCredentialPair(
  text: string,
  at: number,
  hit: string,
  name: string,
  value: string,
): boolean {
  if (isCommandLineCredential(text, at, hit, name, value)) return true;
  // Only `name: value` can be a sentence (`Invalid token: abc`). `name=value`
  // and `name:=value` are assignments whatever word stands before them
  // (`info password=…`): a log level or a message word is not a sentence.
  const colon = /^[ \t]*:(?!=)/.test(hit.slice(name.length));
  const prose =
    unquotedValueIsProse(text, at, hit, value) ||
    (colon && isBareCredentialName(name) && !/^[_-]/.test(name) && nameIsInSentence(text, at));
  return isCredentialPair(name, value, prose);
}

/** The delimiter a quoted pair value opened with: `"`, `'` or an escaped `\"`.
 *  An array is replaced by one string, so it takes a plain quote. */
function pairValueQuote(value: string): string {
  return value.startsWith("[") && value.endsWith("]") ? '"' : (/^\\?["']/.exec(value)?.[0] ?? "");
}

// Schemes whose credential is masked whatever it looks like. The registered
// HTTP schemes that carry one, plus the vendor ones seen in the wild
// (`Token`, `Key`, `AWS`, SigV4, Azure's `SharedKey`).
const AUTH_SCHEMES =
  "Basic|Bearer|Digest|OAuth|Token|Key|ApiKey|AWS4-HMAC-SHA256|AWS|SharedKey(?:Lite)?|Negotiate|NTLM|HOBA|Mutual";
const KNOWN_AUTH_VALUE = new RegExp(String.raw`^(?:${AUTH_SCHEMES})[ \t]+\S`, "i");
/** Whether a whole header value is a credential: the test the two header rules make. */
function isAuthValue(value: string): boolean {
  if (KNOWN_AUTH_VALUE.test(value)) return true;
  return value.trim().split(/[ \t]+/).length <= 2 && looksLikeSecret(authToken(value.trim()));
}

// One credential token: everything up to a space, a comma or a quote. Not a
// base64 class: real tokens hold `|` (`12|…`, Laravel) and `:` (`id:secret`,
// `AKIA…:signature`), and stopping there publishes the secret half. A
// backslash is kept unless it escapes the quote that closes a JSON string
// (PHP writes `/` as `\/`). `<` and `>` are left out so a marker is not rewritten.
const AUTH_TOKEN = String.raw`(?:[^\s"',<>\\]|\\[^\s"'])+`;
// One `name=value` parameter of a Digest or SigV4 header. RFC 9110 allows
// spaces around the `=` and `\"` inside a quoted value; stopping at either
// would publish every parameter after it. So would RFC 7616's
// `username*=UTF-8''…`, hence the `*` and the apostrophes. The middle form is
// a quoted value inside a JSON string, where its quotes arrive escaped. A
// quoted value must end the parameter: a base64 token's `=` padding ahead of
// the `","` between two JSON fields is not a parameter, and reading it as one
// would take the next field's name and leave its value with nothing to name it.
// A closing bracket of the log line around the header ends one too.
const AUTH_PARAM = String.raw`[A-Za-z][A-Za-z0-9_*-]*[ \t]*=[ \t]*(?:"(?:[^"\\\r\n]|\\.)*"(?=[\s,;')\]}]|$)|\\"[^"\r\n]*?\\"|[^\s,"]*)`;
// The header name through the value's opening quote. `[` is a header dump that
// lists values (`"Authorization":["Bearer …"]`). `HTTP_AUTHORIZATION` is the
// same header in a Rack or Django request environment.
const AUTH_HEADER = "(?:HTTP_(?:PROXY_)?|proxy-)?authorization";
const AUTH_NAME = String.raw`\b(${AUTH_HEADER}\\?["']?\s*[:=]\s*(?:\[\s*)?(?:\\?["'])?)`;
const AUTH_BARE_NAME = String.raw`\b(${AUTH_HEADER}\\?["']?\s*[:=]\s*)`;
// A scheme this file does not list (`Custom_scheme-v2 …`).
const AUTH_ANY_SCHEME = String.raw`[A-Za-z][A-Za-z0-9_-]*[ \t]+`;

// Tokens whose issuer prefix says what they are, wherever they appear. The
// lengths are floors well under each issuer's real length, there to keep
// identifiers that merely start alike (`npm_config`, `sk-button-primary`) out.
// Stripe's `pk_` publishable keys are public by design and are not listed.
// The lookbehind makes a run of prefix-like text (`sk-sk-sk-…`) one attempt.
const TOKEN_PREFIXES = [
  "gh[pousr]_[A-Za-z0-9]{20,}", // GitHub personal, OAuth, user, server, refresh
  "github_pat_[A-Za-z0-9_]{20,}",
  "glpat-[A-Za-z0-9_-]{20,}", // GitLab
  "xox[abceprs]-[A-Za-z0-9-]{10,}", // Slack
  // Slack's session cookie: base64, copied raw (`+`, `/`, `=`) or URL-encoded
  // (`%2F`), so a run that stops at `%` would leave most of it published.
  "xoxd-[A-Za-z0-9%+/=_-]{10,}",
  "xapp-[A-Za-z0-9-]{10,}", // Slack app-level
  "sk-ant-[A-Za-z0-9_-]{8,}", // Anthropic
  // OpenAI style. A digit or a capital somewhere in it: a CSS class is all
  // lower-case words (`sk-circle-fade-dot-…`), and a generated key never is.
  "sk-(?=[a-z_-]*[0-9A-Z])[A-Za-z0-9_-]{20,}",
  "npm_[A-Za-z0-9]{20,}",
  "(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])", // AWS access key id
  "[sr]k_live_[A-Za-z0-9]{10,}", // Stripe secret and restricted
].join("|");
// A block cut before its END line (a size cap) is masked to the end of the text.
// ` BLOCK` is the OpenPGP armor form (`BEGIN PGP PRIVATE KEY BLOCK`).
const PEM_PRIVATE_KEY =
  /-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----|$)/g;

// As far into a JWT's first part as its header is read: 24 characters are 18
// bytes, room for `{`, a line break and a deep indent before the first name.
const JWT_HEADER_PEEK = 24;
// `{"` in a compact header (`eyJ…`, what nearly every signer writes); RFC 7519
// also allows whitespace between them (`{ "alg"` is `eyAi…`, `{\n  "alg"` is
// `ewog…`).
const JWT_HEADER_OPENING = /^\{[ \t\r\n]*"/;

function opensAsJwtHeader(token: string): boolean {
  const first = token.slice(0, Math.min(JWT_HEADER_PEEK, token.indexOf(".")));
  const opening = Buffer.from(first, "base64url").toString("latin1");
  return JWT_HEADER_OPENING.test(opening);
}

// Order matters: the Authorization rules run before the bare `Bearer` rule so
// a header collapses as one unit.
const TEXT_REDACTORS: Redactor[] = [
  {
    // A header dump that lists values (`"authorization":["Basic …","Basic …"]`):
    // every item goes when any is a credential.
    re: new RegExp(String.raw`"(${AUTH_HEADER})"\s*:\s*(${STRING_ARRAY})`, "gi"),
    replace: (m: string, name: string, array: string) =>
      pairValues(array).some(isAuthValue) ? `"${name}":"<redacted-auth>"` : m,
    accept: (m) => pairValues(m[2] as string).some(isAuthValue),
    keyed: true,
  },
  {
    // A JSON field with a recognised scheme: the whole string. Its end is
    // certain, where the rule below would have to follow a Digest header's
    // parameters through quotes that arrive escaped, some of them twice. One
    // separator only: a `+` would share its spaces with the string body, and
    // a string left open would then be read from each of them.
    re: new RegExp(
      String.raw`"(${AUTH_HEADER})"\s*:\s*"([ \t]*(?:${AUTH_SCHEMES})[ \t](?:[^"\\\r\n]|\\.)*)"`,
      "dgi",
    ),
    replace: (_m: string, name: string) => `"${name}":"<redacted-auth>"`,
    valueGroups: [2],
  },
  {
    // A recognised scheme: the whole credential. Every parameter of a Digest
    // (`username="…", response="…"`) or SigV4 header (`Credential=…,
    // Signature=…`, separated by commas or by spaces), not only the first
    // token. Parameters are followed only while they are `name=value`, so
    // prose after the header stays.
    re: new RegExp(
      String.raw`${AUTH_NAME}((?:${AUTH_SCHEMES})[ \t]+(?:${AUTH_PARAM}|"${AUTH_TOKEN}"|'${AUTH_TOKEN}'|${AUTH_TOKEN})(?:(?:\s*,\s*|[ \t]+)${AUTH_PARAM})*)`,
      "dgi",
    ),
    replace: (_m: string, name: string) => `${name}<redacted-auth>`,
    valueGroups: [2],
  },
  {
    // No recognised scheme: an opaque token, or an unlisted scheme and its
    // token, when that is the whole value (to its closing quote, the end of
    // the line, or a `,` or `;`) and the token looks generated. A value with
    // more words in it is prose (`authorization: role=admin, scope=read`).
    re: new RegExp(
      String.raw`${AUTH_BARE_NAME}(?:(\\?["'])((?:${AUTH_ANY_SCHEME})?${AUTH_TOKEN})(?=\2)|((?:${AUTH_ANY_SCHEME})?${AUTH_TOKEN})(?=[ \t]*(?:\r?$|[,;])))`,
      "dgim",
    ),
    replace: (m: string, name: string, quote: string | undefined, quoted: string, bare: string) =>
      looksLikeSecret(authToken(quoted ?? bare)) ? `${name}${quote ?? ""}<redacted-auth>` : m,
    accept: (m) => looksLikeSecret(authToken((m[3] ?? m[4]) as string)),
    valueGroups: [3, 4],
  },
  {
    re: new RegExp(String.raw`\bbearer\s+${AUTH_TOKEN}`, "gi"),
    replace: "<redacted-auth>",
  },
  { re: PEM_PRIVATE_KEY, replace: "<redacted>" },
  {
    // Spaces and tabs only round a separator, here and in the pair rules: a
    // name and its value share a line, and reading on through a line break
    // takes the next line's key as the value (`serviceAccountToken:` over
    // `expirationSeconds: 3607`).
    re: /\b(set-cookie|cookie)[ \t]*:[ \t]*[^\r\n]+/gi,
    replace: (_m: string, key: string) => `${key}: <redacted>`,
    keyed: true,
  },
  {
    re: new RegExp(
      String.raw`"(set-cookie|cookie|session_?id)"\s*:\s*(?:"(?:[^"\\]|\\.)*"|${STRING_ARRAY})`,
      "gi",
    ),
    replace: (_m: string, key: string) => `"${key}":"<redacted>"`,
    keyed: true,
  },
  {
    // A quoted name is a JSON or dict field: only a string value, or an array
    // of strings, is judged, so `"retryToken": 3` and `"token": null` stay.
    re: new RegExp(
      String.raw`(\\?["'])(${PAIR_OR_BARE_NAME})\1\s*:\s*(${PAIR_QUOTED_VALUE}|${PAIR_ESCAPED_VALUE}|${STRING_ARRAY})`,
      "g",
    ),
    replace: (m: string, quote: string, name: string, value: string) =>
      isCredentialPair(name, value)
        ? `${quote}${name}${quote}:${pairValueQuote(value)}<redacted>${pairValueQuote(value)}`
        : m,
    accept: (m) => isCredentialPair(m[2] as string, m[3] as string),
    keyed: true,
  },
  {
    // Starts only where a name starts (`export NAME=`, `--db-password=`), so a
    // long run of name characters is tried once, not from each of its letters.
    // A quoted value is read whole, so one with spaces in it is judged as a
    // phrase and not by its first word. Text joined to a closing quote
    // (`"abc"def`, `"abc"'def'`, a shell concatenation) is part of the value.
    // Only after a quoted start, and never across a comma, inside a joined
    // piece or between two: a value inside a JSON string must not run on
    // through `","` into the fields after it.
    re: new RegExp(
      String.raw`(?<![A-Za-z0-9_-])([_-]*${PAIR_OR_BARE_NAME})[ \t]*(?::=|[:=])[ \t]*((?:${PAIR_QUOTED_VALUE})(?:${PAIR_JOINED_QUOTED}|[A-Za-z0-9_$+/=.-]+)*|${PAIR_ESCAPED_VALUE}|["']?[^"',\s&}\]<>]+)`,
      "g",
    ),
    replace: (m: string, name: string, value: string, at: number, text: string) =>
      isUnquotedCredentialPair(text, at, m, name, value) ? `${name}=<redacted>` : m,
    accept: (m) => isUnquotedCredentialPair(m.input, m.index, m[0], m[1] as string, m[2] as string),
    keyed: true,
  },
  {
    // After the pair rules: a prefixed token under a credential name may be
    // only the start of the value (`password=ghp_….tail`), and masking it
    // first would leave the rest with no pair rule able to read it.
    re: new RegExp(`(?<![A-Za-z0-9_-])(?:${TOKEN_PREFIXES})`, "g"),
    replace: "<redacted>",
  },
  {
    re: /\b(set-cookie|cookie|session_?[Ii]d)[ \t]*[:=][ \t]*["']?[^"',\s&}\]<>]+["']?/gi,
    replace: (_m: string, key: string) => `${key}=<redacted>`,
    keyed: true,
  },
  // Both start only where a run of their characters starts: a match attempt at
  // every position inside a long run (`aaaa…`, `%25%25…`, text a page under test
  // controls) rescans the rest of it each time, which is quadratic.
  {
    // Three dotted runs alone are also a Java package, a stack frame and a
    // file name, so the first must decode as the start of a JSON object. `ey`
    // and `ew` are the two ways an encoded `{` can open (before `"` or a
    // space, and before a line break or tab).
    // A compact JWE has five parts, tried first so it goes whole: header,
    // encrypted key (empty under `alg: dir`, as in an Auth.js session token),
    // IV, ciphertext and tag.
    re: /(?<![A-Za-z0-9_-])e[yw][A-Za-z0-9_-]{8,}\.(?:[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
    replace: (m: string) => (opensAsJwtHeader(m) ? "<redacted-jwt>" : m),
    accept: (m) => opensAsJwtHeader(m[0]),
  },
  {
    re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}\b/g,
    replace: "<email>",
  },
];

/** The credential of a `scheme token` value: its last word. */
function authToken(value: string): string {
  // Not a `[^ \t]*$` search: that rescans a long word from each of its letters.
  return value.slice(Math.max(value.lastIndexOf(" "), value.lastIndexOf("\t")) + 1);
}

// Protocol-relative authorities can carry userinfo even without a query.
// Match them in the same pass so absolute URLs are not re-parsed without
// their scheme (which could change which port counts as the default).
// Userinfo may contain apostrophes, so it is matched before the tail is.
const URL_IN_TEXT = /(?:\b(?:https?|wss?):\/\/|(?<![\w/])\/\/)(?:[^\s"<>/@]*@)?[^\s'"<>]+/gi;
// Relative path with a query or a fragment only (a bare `/some/path` carries no
// credential and would false-positive on every path mentioned in prose). A
// fragment is where a capability link parks its token (`/keep#t=…`), and an
// absolute URL already loses its fragment, so a relative one does too.
// The path is any run of characters a path can hold short of the text's own
// delimiters: `@`, sub-delimiters and non-ASCII letters are all valid in one.
// Scanned by hand, not by a regex: `=`, `:` and `,` both open a candidate and
// continue a path, so a regex restarts at every one of them and text a page
// controls (`/=/=/=…`) costs quadratic time. A path run that ends without a `?`
// or `#` fails for every start inside it too, so the scan resumes past it.
const RELATIVE_URL_START = /[\s'"`,=:({[>]/;
const RELATIVE_PATH_STOP = /[\s'"`<>?#()[\]{}]/;
const RELATIVE_TAIL_STOP = /[\s'"`<>)\]}]/;

/** Each relative URL with a query or a fragment in `s`, as [start, end). */
function relativeUrlSpans(s: string): Span[] {
  const spans: Span[] = [];
  let index = 0;
  while (index < s.length) {
    const start = s.indexOf("/", index);
    if (start === -1) break;
    // `./` and `../` lead a relative path too; the span starts at the dots.
    let lead = start;
    while (lead > 0 && start - lead < 2 && s[lead - 1] === ".") lead--;
    if (lead > 0 && !RELATIVE_URL_START.test(s[lead - 1] as string)) {
      index = start + 1;
      continue;
    }
    let end = start + 1;
    while (end < s.length && !RELATIVE_PATH_STOP.test(s[end] as string)) end++;
    if (s[end] === "?" || s[end] === "#") {
      let tail = end + 1;
      while (tail < s.length && !RELATIVE_TAIL_STOP.test(s[tail] as string)) tail++;
      if (tail > end + 1) {
        spans.push([lead, tail]);
        index = tail;
        continue;
      }
    }
    index = Math.max(start + 1, end);
  }
  return spans;
}

function scrubUrlsInText(s: string): string {
  const out = s.replace(URL_IN_TEXT, (m) => redactUrl(m));
  let scrubbed = "";
  let written = 0;
  for (const [start, end] of relativeUrlSpans(out)) {
    // Leading dots stay as written: resolving `../x` against a base would rewrite the path.
    const path = out.indexOf("/", start);
    scrubbed += `${out.slice(written, path)}${redactUrl(out.slice(path, end))}`;
    written = end;
  }
  return `${scrubbed}${out.slice(written)}`;
}

/** Scrub generic credential shapes from a free-form string. */
export function redactText(s: string): string {
  if (!s) return s;
  // URL pass first so any URL-embedded `?key=value` has already collapsed to
  // `?<redacted>` before the credential rules run (avoids double-matching).
  let out = scrubUrlsInText(s);
  for (const r of TEXT_REDACTORS) {
    out = out.replace(r.re, r.replace as never);
  }
  return out;
}

/**
 * Redacts every string leaf of a parsed JSON value. Keys are left alone:
 * rewriting one would rename the field a machine reader looks for.
 */
export function redactJsonLeaves(value: unknown, redact: (s: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactJsonLeaves(v, redact));
  if (typeof value === "object" && value !== null) {
    // Null-prototype: on a plain object `out["__proto__"] = v` hits the
    // prototype setter instead of creating an own property, so a captured
    // record carrying that key would lose it. `JSON.stringify` serializes a
    // null-prototype object identically.
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactJsonLeaves(v, redact);
    }
    return out;
  }
  return value;
}

/**
 * Credential detection for a structured body's keys, where key and value
 * arrive separately and the free-text rules cannot fire.
 *
 * The name is read as the free-text rules read it. The value is not judged: a
 * body is host-authored, and a typed password is as often `hunter2` as a
 * generated one.
 *
 * Also covered: the header names (`authorization`, `cookie`, `session id`) as
 * any part of the key, and a field called exactly `auth` or `bearer`.
 */
const HEADER_KEY_SEGMENTS = new Set(["authorization", "cookie"]);
const WHOLE_CREDENTIAL_KEYS = new Set(["auth", "bearer"]);

export function isCredentialKey(key: string): boolean {
  if (isBareCredentialName(key) || isCredentialName(key)) return true;
  const segments = keySegments(key);
  if (segments.some((segment) => HEADER_KEY_SEGMENTS.has(segment))) return true;
  const joined = segments.join("");
  return joined === "sessionid" || WHOLE_CREDENTIAL_KEYS.has(joined);
}

/**
 * Key-aware redaction for a recorded operation body.
 *
 * Shape layer only: the body is host-authored and the host never holds
 * approved-secret values (ADR-004 decision 5). A value under a
 * credential-shaped key is dropped whole, whatever its type: walking into a
 * composite would keep the leaf, because {@link redactText} on `"hunter2"`
 * alone sees no `password`. Every other string leaf takes {@link redactText}.
 * Keys are never rewritten.
 */
export function redactRecordedBody(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((v) => redactRecordedBody(v));
  if (typeof value === "object" && value !== null) {
    // Null-prototype for the same `__proto__` reason redactJsonLeaves states.
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isCredentialKey(k) ? "<redacted>" : redactRecordedBody(v);
    }
    return out;
  }
  return value;
}

/**
 * Applies a text redactor to a JSONL capture without corrupting it.
 *
 * Several free-text rules run past a JSON string's closing quote, so applying
 * them to a serialized record can yield a line `JSON.parse` rejects. The
 * redactor is applied to each decoded string leaf and the record is
 * re-serialized. A line that is not JSON takes the free-text path.
 */
export function redactJsonlText(jsonl: string, redact: (s: string) => string): string {
  if (!jsonl) return jsonl;
  return jsonl
    .split("\n")
    .map((line) => {
      // Preserves the trailing newline: the final split element is "".
      if (line === "") return line;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return redact(line);
      }
      return JSON.stringify(redactJsonLeaves(parsed, redact));
    })
    .join("\n");
}

/**
 * Work budget for one masking call, in occurrence lookups: a real log line or
 * verb result needs about one per occurrence. A text where every position
 * starts many overlapping literals (64 nested literals over 16 KiB of one
 * repeated character) needs far more, and is masked whole instead.
 */
export const MASK_LOOKUPS_PER_CHAR = 4;
const MASK_LOOKUPS_BASE = 4096;
export const SECRET_MARKER = "<redacted-secret>";

// CSI sequences: colours and styles (`ESC[32m`), erase and cursor moves
// (`ESC[K`, `ESC[2J`). Built from a string so the control character lives in
// data, not in a regex literal. 64 characters at most, far longer than any
// real sequence: a longer run of its characters is text and stays, which also
// bounds what is compared at each one below.
const CSI_SEQUENCE = new RegExp(
  `${String.fromCharCode(0x1b)}\\[(?=[ -?]{0,61}[@-~])[0-?]*[ -/]*[@-~]`,
  "g",
);

/**
 * Process output as stored in evidence: without CSI sequences. A coloured tool
 * puts one between a credential's name, separator and value, or directly
 * before a token, where every shape rule reads it as part of a word and
 * misses. Nothing reads colour back out of a stored process log (the report
 * shows it as plain text), so the sequences are dropped ahead of masking
 * instead of teaching each rule to look through them. Other escapes (OSC
 * titles and hyperlinks, a lone ESC) stay as written.
 */
export function stripTerminalStyling(text: string, secrets: readonly string[] = []): string {
  return stripCsiSequences(text, secrets, 0).text;
}

/**
 * {@link stripTerminalStyling} for text that may go on. A sequence ends at
 * the first letter after its numbers, as a terminal reads it, so `ESC[` ahead
 * of a known secret would take the secret's first characters with it and
 * leave the rest matching nothing. A sequence that runs into a known secret
 * is therefore left as written, and the secret is masked whole. `secrets` are
 * {@link writtenSpellings} only: a spelling derived from a cut (`mk` from
 * `[amk`) is matched but keeps no sequence, which could split another secret.
 *
 * Where the text ends inside what may be such a secret, nothing is decided:
 * `heldFrom` is where that sequence starts, for the caller to read again with
 * what follows, when no more than `maxHeld` characters would be held. `-1`
 * when everything was decided.
 */
export function stripCsiSequences(
  text: string,
  secrets: readonly string[],
  maxHeld: number,
): { text: string; heldFrom: number } {
  if (secrets.length === 0) return { text: text.replace(CSI_SEQUENCE, ""), heldFrom: -1 };
  // By first character: a sequence is short, so few secrets are compared.
  const byFirst = new Map<string, string[]>();
  for (const secret of secrets) {
    const first = secret[0];
    if (first === undefined) continue;
    const group = byFirst.get(first);
    if (group) group.push(secret);
    else byFirst.set(first, [secret]);
  }
  let out = "";
  let written = 0;
  for (const match of text.matchAll(CSI_SEQUENCE)) {
    const end = match.index + match[0].length;
    let runsInto: "no" | "maybe" | "yes" = "no";
    for (let at = match.index + 2; at < end && runsInto !== "yes"; at += 1) {
      for (const secret of byFirst.get(text[at] as string) ?? []) {
        // Compared in place and left at the first difference: a megabyte
        // secret costs no more than a short one at each sequence.
        let same = 1;
        const most = Math.min(secret.length, text.length - at);
        while (same < most && text[at + same] === secret[same]) same += 1;
        if (same === secret.length) runsInto = "yes";
        else if (same === text.length - at) runsInto = "maybe";
        if (runsInto === "yes") break;
      }
    }
    if (runsInto === "maybe" && text.length - match.index <= maxHeld)
      return { text: `${out}${text.slice(written, match.index)}`, heldFrom: match.index };
    if (runsInto !== "no") continue;
    out += text.slice(written, match.index);
    written = end;
  }
  return { text: `${out}${text.slice(written)}`, heldFrom: -1 };
}

// A sequence a cut left unfinished: its opening at the end of a text (the
// final byte to come), and what follows the ESC at the start of one. Bounded
// like `CSI_SEQUENCE`, so a long run of these characters costs no more.
export const CSI_OPENING = new RegExp(`${String.fromCharCode(0x1b)}(?:\\[[ -?]{0,61})?$`);
const CSI_REMAINDER = /^\[(?=[ -?]{0,61}[@-~])[0-?]*[ -/]*[@-~]/;

/**
 * Each secret as registered, trimmed (a value read from a file or a command
 * keeps its final newline, and the program given it prints it without), and
 * as process evidence holds it, which is without CSI sequences.
 */
export function writtenSpellings(secrets: Iterable<string>): string[] {
  const spellings = new Set<string>();
  for (const secret of secrets)
    for (const spelling of [secret, secret.trim(), stripTerminalStyling(secret).trim()])
      spellings.add(spelling);
  return [...spellings];
}

/**
 * {@link writtenSpellings}, and each without a cut sequence at its ends. A
 * value cut out of coloured output at a piece of a sequence
 * (`.split("[0m")[0]`) keeps the rest of that sequence at its end or start;
 * evidence holds the value without it, so that spelling is matched too.
 */
export function plainSpellings(secrets: Iterable<string>): string[] {
  // Read once: a one-shot iterable would be empty on the second pass.
  const all = [...secrets];
  const spellings = new Set(writtenSpellings(all));
  for (const secret of all) {
    const stripped = stripTerminalStyling(secret).trim();
    // Each end alone as well: only one of them may be a cut sequence, and the
    // other end then has to stay for the whole value to be matched.
    const noOpening = stripped.replace(CSI_OPENING, "").trim();
    spellings.add(noOpening);
    spellings.add(stripped.replace(CSI_REMAINDER, "").trim());
    spellings.add(noOpening.replace(CSI_REMAINDER, "").trim());
  }
  return [...spellings];
}

function usableLiterals(secrets: Iterable<string>): string[] {
  const plain = plainSpellings(secrets).filter((s) => s.trim().length > 0);
  return [
    ...new Set([...plain, ...plain.flatMap(boundarySpellings), ...plain.flatMap(base64Spellings)]),
  ];
}

/**
 * Below this many bytes a secret has no base64 spelling: `cHJv` (`pro`) also
 * opens the base64 of `product`. From 7 bytes every alignment's core is 8+
 * characters, 48 bits of the secret and the floor a cut prefix needs. A 6-byte
 * secret reaches that only when it starts a group of 3, and one rule for all
 * three alignments is the one a reader can rely on.
 */
const MIN_BASE64_SECRET_BYTES = 7;

/**
 * The base64 spellings of a secret, in the standard and URL-safe alphabets.
 * Base64 writes 3 bytes as 4 characters, so the same bytes read as three
 * different texts depending on where they start in a group of 3. Each
 * alignment is encoded behind 0, 1 or 2 filler bytes and trimmed to the
 * characters the secret alone decides: the first and last may carry bits of
 * its neighbours. That core occurs in every encoding that holds the secret, at
 * any offset in a longer payload, padded or not, and in nothing else.
 *
 * These are literals, not a decoded view: decoding every base64-looking run of
 * a text at three alignments costs work on text that holds no secret, where a
 * literal costs one search.
 */
function base64Spellings(secret: string): string[] {
  const bytes = Buffer.from(secret, "utf8");
  if (bytes.length < MIN_BASE64_SECRET_BYTES) return [];
  const spellings: string[] = [];
  for (let lead = 0; lead < 3; lead += 1) {
    const encoded = Buffer.concat([Buffer.alloc(lead), bytes]).toString("base64");
    // Characters holding only filler or mixed bits come off the front; a last
    // character short of 6 secret bits (and any padding) comes off the end.
    spellings.push(
      encoded.slice(Math.ceil((lead * 8) / 6), Math.floor(((lead + bytes.length) * 8) / 6)),
    );
  }
  // Encoded alone, the last character holds the secret's final bits and zeros.
  spellings.push(bytes.toString("base64").replace(/=+$/, ""));
  return spellings.flatMap((spelling) => [
    spelling,
    spelling.replace(/\+/g, "-").replace(/\//g, "_"),
  ]);
}

/**
 * The commonest encoded spellings, matched in the raw text as well as through
 * the decoded views: decoding the whole text lets an escape just before a
 * secret take part of it (`\\` before `\\"harbor` decodes to a backslash and a
 * bare `"harbor`), and these literal spellings do not depend on what precedes.
 */
function boundarySpellings(secret: string): string[] {
  const spellings = [
    JSON.stringify(secret).slice(1, -1),
    secret.replace(
      /[&<>"']/g,
      (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "#39" }[c]};`,
    ),
  ];
  try {
    // Both URI encoders, in both hex cases: a secret that itself holds `&amp;`
    // or `%` reads differently once the decode chain has consumed those.
    const lower = (text: string) => text.replace(/%[0-9A-F]{2}/g, (t) => t.toLowerCase());
    for (const encoded of [encodeURIComponent(secret), encodeURI(secret)])
      spellings.push(encoded, lower(encoded));
  } catch {
    // A lone surrogate cannot be percent-encoded.
  }
  return spellings.filter((spelling) => spelling !== secret);
}

/**
 * Text as one decoding reads it, with `at[i]` the offset in the ORIGINAL text
 * where decoded unit `i` starts and `at[text.length]` its end. A match in the
 * view masks the original range it came from, so no secret is ever matched
 * only in a spelling list someone thought to write down: JSON escapes (`\/`,
 * `\u002f`), HTML entities, percent-encoding in either hex case, repeated
 * (`%252F`), and a form's `+` all decode to the same text.
 */
type View = { text: string; map: (index: number) => number };

type Decoded = { out: string; map: (index: number) => number };

function decodeWith(view: View, decode: (text: string) => Decoded | undefined): View | undefined {
  const decoded = decode(view.text);
  if (decoded === undefined) return undefined;
  const prev = view.map;
  const step = decoded.map;
  return { text: decoded.out, map: (index) => prev(step(index)) };
}

const JSON_ESCAPE: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

function jsonUnescape(text: string): Decoded | undefined {
  if (!text.includes("\\")) return undefined;
  let out = "";
  const from = new Int32Array(text.length + 1);
  let len = 0;
  for (let i = 0; i < text.length; ) {
    const next = text[i + 1];
    if (text[i] === "\\" && next !== undefined) {
      const hex = next === "u" ? text.slice(i + 2, i + 6) : "";
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        from[len++] = i;
        i += 6;
        continue;
      }
      const escaped = JSON_ESCAPE[next];
      if (escaped !== undefined) {
        out += escaped;
        from[len++] = i;
        i += 2;
        continue;
      }
    }
    out += text[i];
    from[len++] = i;
    i += 1;
  }
  from[len] = text.length;
  return { out, map: (index) => from[index] as number };
}

const NAMED_ENTITY: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

function htmlDecode(text: string): Decoded | undefined {
  if (!text.includes("&")) return undefined;
  let out = "";
  const from = new Int32Array(text.length + 1);
  let len = 0;
  const entity = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,4}));/y;
  for (let i = 0; i < text.length; ) {
    if (text[i] === "&") {
      entity.lastIndex = i;
      const match = entity.exec(text);
      const code =
        match?.[1] !== undefined
          ? Number(match[1])
          : match?.[2] !== undefined
            ? Number.parseInt(match[2], 16)
            : undefined;
      const named = match?.[3] !== undefined ? NAMED_ENTITY[match[3].toLowerCase()] : undefined;
      const char =
        named ?? (code !== undefined && code <= 0x10ffff ? String.fromCodePoint(code) : undefined);
      if (match !== null && char !== undefined) {
        // One offset per UTF-16 unit: matches are found in units, and an emoji
        // is two.
        out += char;
        for (let k = 0; k < char.length; k += 1) from[len++] = i;
        i += match[0].length;
        continue;
      }
    }
    out += text[i];
    from[len++] = i;
    i += 1;
  }
  from[len] = text.length;
  return { out, map: (index) => from[index] as number };
}

// `ignoreBOM`: each sequence is decoded alone, and a U+FEFF inside a secret
// must not be dropped as if it opened a stream.
const UTF8 = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

/** `%HH` sequences decoded as UTF-8 (either hex case); `+` as a space when `plus`. */
function percentDecode(text: string, plus: boolean): Decoded | undefined {
  if (!text.includes("%") && !(plus && text.includes("+"))) return undefined;
  const byteAt = (i: number): number | undefined =>
    text[i] === "%" && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))
      ? Number.parseInt(text.slice(i + 1, i + 3), 16)
      : undefined;
  let out = "";
  const from = new Int32Array(text.length + 1);
  let len = 0;
  for (let i = 0; i < text.length; ) {
    const lead = byteAt(i);
    if (lead !== undefined) {
      const length = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 0;
      const bytes = [lead];
      for (let k = 1; k < length; k++) {
        const byte = byteAt(i + 3 * k);
        if (byte === undefined || (byte & 0xc0) !== 0x80) break;
        bytes.push(byte);
      }
      if (length > 0 && bytes.length === length) {
        const char = length === 1 ? String.fromCharCode(lead) : UTF8.decode(new Uint8Array(bytes));
        out += char;
        for (let k = 0; k < char.length; k += 1) from[len++] = i;
        i += 3 * length;
        continue;
      }
    }
    out += plus && text[i] === "+" ? " " : text[i];
    from[len++] = i;
    i += 1;
  }
  from[len] = text.length;
  return { out, map: (index) => from[index] as number };
}

/**
 * A line break inside wrapped base64: `base64`, `openssl` and MIME writers break
 * the encoding every 64 or 76 characters, which splits a secret's spelling. Only
 * after a run of 60+ base64 characters, so ordinary multi-line text (a log, a
 * stack trace) has no such break and pays for no extra view.
 *
 * Scanned by jumping straight to `\n` via `indexOf` instead of a leading
 * `(?<=[...]{60})` lookbehind regex, which forces V8 to re-check 60 chars at
 * every byte of a multi-MiB stream (~250ms per pass vs ~1ms).
 */
const WRAPPED_BASE64_PREFIX = /^[A-Za-z0-9+/_-]{60}$/;
const WRAPPED_BASE64_NEXT = /^[A-Za-z0-9+/_=-]$/;

function nextWrappedBase64Break(
  text: string,
  from: number,
): { start: number; end: number } | undefined {
  for (let nl = text.indexOf("\n", from); nl !== -1; nl = text.indexOf("\n", nl + 1)) {
    const start = nl > 0 && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    if (start < 60 || nl + 1 >= text.length) continue;
    if (
      WRAPPED_BASE64_NEXT.test(text[nl + 1] as string) &&
      WRAPPED_BASE64_PREFIX.test(text.slice(start - 60, start))
    ) {
      return { start, end: nl + 1 };
    }
  }
  return undefined;
}

function unwrapBase64(text: string): Decoded | undefined {
  let hit = nextWrappedBase64Break(text, 0);
  if (hit === undefined) return undefined;
  const chunks: string[] = [];
  // Sparse break table: each removed break at output offset `outPos[k]` shifts
  // later indices by `cumRemoved[k]`, avoiding a per-character offset array on
  // multi-MiB streams with long base64-alphabet runs.
  const outPos: number[] = [];
  const cumRemoved: number[] = [];
  let kept = 0;
  let removed = 0;
  while (hit !== undefined) {
    chunks.push(text.slice(kept, hit.start));
    outPos.push(hit.start - removed);
    removed += hit.end - hit.start;
    cumRemoved.push(removed);
    kept = hit.end;
    hit = nextWrappedBase64Break(text, hit.end);
  }
  chunks.push(text.slice(kept));
  const map = (index: number): number => {
    let lo = 0;
    let hi = outPos.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((outPos[mid] as number) <= index) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? index : index + (cumRemoved[lo - 1] as number);
  };
  return { out: chunks.join(""), map };
}

/** Rounds of decoding per chain; text still changing after them is masked whole. */
const MAX_DECODE_ROUNDS = 4;

/**
 * Decoded views of `raw`, as two chains that each repeat one fixed round (JSON
 * escapes, then HTML entities, then percent-decoding) until the text stops
 * changing: one keeps `+`, one reads it as a space. Every intermediate text is
 * a view, so encodings nest in any order (`%5C%2F` decodes to `\\/`, then to
 * `/`) and a secret that itself holds an escape is still met on the way. A
 * chain is linear, never a tree, so ordinary text costs a round or two and the
 * views stay few. False when `visit` refuses, or when a chain has not settled
 * after {@link MAX_DECODE_ROUNDS} rounds: pathological nesting fails closed.
 *
 * Each view is also read with its wrapped base64 lines joined. That reading is
 * a branch, never the next link of a chain: joining removes line breaks, and a
 * multi-line secret (a PEM key) still to be decoded would lose its own.
 */
function eachDecodedView(raw: string, visit: (view: View) => boolean): boolean {
  const hasEscapes = /[\\&%+]/.test(raw);
  const original: View = { text: raw, map: (index) => index };
  const initialJoined = decodeWith(original, unwrapBase64);
  if (!hasEscapes && initialJoined === undefined) return true;
  const seen = new Set([raw]);
  const visitJoined = (view: View, precomputed?: View): boolean => {
    const joined = precomputed ?? decodeWith(view, unwrapBase64);
    if (joined === undefined || seen.has(joined.text)) return true;
    seen.add(joined.text);
    return visit(joined);
  };
  if (initialJoined !== undefined && !visitJoined(original, initialJoined)) return false;
  if (!hasEscapes) return true;
  for (const plus of [false, true]) {
    const steps: ((text: string) => Decoded | undefined)[] = [
      jsonUnescape,
      htmlDecode,
      (text) => percentDecode(text, plus),
    ];
    let current = original;
    let settled = false;
    for (let round = 0; round < MAX_DECODE_ROUNDS && !settled; round++) {
      settled = true;
      for (const step of steps) {
        const next = decodeWith(current, step);
        if (next === undefined || next.text === current.text) continue;
        settled = false;
        current = next;
        if (seen.has(next.text)) continue;
        seen.add(next.text);
        if (!visit(next) || !visitJoined(next)) return false;
      }
    }
    if (!settled) return false;
  }
  return true;
}

/** Below this many characters, a cut prefix of a secret is too short to call its. */
const MIN_CUT_PREFIX = 8;
// Groups this small compare each secret, last characters first: a run of one
// character against a secret of the same run fails that check at once, where a
// binary search reads the whole run at every place. Larger groups binary-search,
// where comparing each secret would cost the group's size at every place.
const SMALL_CUT_GROUP = 8;
// Where evidence cuts text and says so: `…`, `…[truncated to N bytes]`, `… [truncated]`.
// Only an ellipsis that marks a cut: before `[truncated…]` (bodies), `<truncated>`
// (captured network URLs), a closing quote, or the end.
const CUT_MARKER = /…(?= ?\[truncated|<truncated>|"|$)/g;

interface CutGroup {
  /** In code-unit order, so the secrets that start with any text sit together. */
  sorted: string[];
  /**
   * How many leading characters each secret shares with the low and the high
   * end of the range where the search below meets it. The search always starts
   * from the first and last secret and halves the same way, so each index is
   * the midpoint of one range only.
   */
  sharedWithLow: Int32Array;
  sharedWithHigh: Int32Array;
  longest: number;
}

function sharedLength(a: string, b: string): number {
  const upTo = Math.min(a.length, b.length);
  let k = 0;
  while (k < upTo && a.charCodeAt(k) === b.charCodeAt(k)) k += 1;
  return k;
}

/**
 * The secrets a cut can shorten, grouped by their first 8 characters. Secrets
 * that share an opening are searched together: a place in the text holds one
 * opening at most, so the places visited sum to the text's length however many
 * secrets there are. Kept per literal list, so a redactor builds it once and
 * not for every text it masks.
 */
const cutGroupsOf = new WeakMap<readonly string[], Map<string, CutGroup>>();
function cutGroups(literals: readonly string[]): Map<string, CutGroup> {
  let byHead = cutGroupsOf.get(literals);
  if (byHead) return byHead;
  byHead = new Map();
  for (const literal of literals) {
    if (literal.length <= MIN_CUT_PREFIX) continue;
    const head = literal.slice(0, MIN_CUT_PREFIX);
    const group = byHead.get(head);
    if (group) {
      group.sorted.push(literal);
      group.longest = Math.max(group.longest, literal.length);
    } else {
      const none = new Int32Array(0);
      byHead.set(head, {
        sorted: [literal],
        sharedWithLow: none,
        sharedWithHigh: none,
        longest: literal.length,
      });
    }
  }
  for (const group of byHead.values()) {
    // The default sort compares UTF-16 code units, as the search below does.
    const sorted = group.sorted.sort();
    const low = new Int32Array(sorted.length);
    const high = new Int32Array(sorted.length);
    // Two sorted secrets share what the least-sharing neighbours between them
    // share, so each range is answered from its halves.
    const fill = (lo: number, hi: number): number => {
      if (hi - lo === 1) return sharedLength(sorted[lo] as string, sorted[hi] as string);
      const mid = (lo + hi) >>> 1;
      const withLow = fill(lo, mid);
      const withHigh = fill(mid, hi);
      low[mid] = withLow;
      high[mid] = withHigh;
      return Math.min(withLow, withHigh);
    };
    if (sorted.length > 1) fill(0, sorted.length - 1);
    group.sharedWithLow = low;
    group.sharedWithHigh = high;
  }
  cutGroupsOf.set(literals, byHead);
  return byHead;
}

/**
 * The spans where a text ends a secret's prefix of 8+ characters: at its end,
 * or right before a truncation marker. A body or header capped mid-credential
 * no longer holds the whole literal, and its first part must not be published.
 *
 * The search runs from the text: each secret's first 8 characters are looked
 * up in it, and only where they occur is a prefix compared, so a short text
 * does not pay for every secret the session has learned.
 */
function cutSecretSpans(
  raw: string,
  literals: readonly string[],
  onSpan: (start: number, end: number) => void,
): void {
  if (raw.length < MIN_CUT_PREFIX) return;
  const byHead = cutGroups(literals);
  if (byHead.size === 0) return;
  // Where a prefix may end, and how far its mask runs: the cut itself, or the
  // start of an escape the cut left unfinished (`%2`, `%E2%82`, `\\u00`, `&am`),
  // which is masked with the prefix.
  const stops: { end: number; cut: number }[] = [];
  for (const cut of [raw.length, ...Array.from(raw.matchAll(CUT_MARKER), (m) => m.index)]) {
    stops.push({ end: cut, cut });
    const unfinished = unfinishedEscapeLength(raw.slice(Math.max(0, cut - 16), cut));
    if (unfinished > 0) stops.push({ end: cut - unfinished, cut });
  }
  stops.sort((x, y) => x.end - y.end);
  // Work is charged per comparison, and by how far it actually reads: text
  // with no secret's opening in it costs nothing, and a failed candidate costs
  // its common prefix, not its length, so tokens that share a header, or
  // decoys of a secret's opening, stay cheap.
  const budget = MASK_LOOKUPS_PER_CHAR * raw.length + MASK_LOOKUPS_BASE;
  let work = 0;
  // Whether a secret of the group starts with `raw.slice(at, end)` and runs on
  // past `end` (one that ends there is whole, and the literal pass's). Those
  // secrets sit together right after where the text would sort, so a binary
  // search decides it in about log2(group size) steps: comparing each secret
  // instead charged every one, and thousands that share an opening spent the
  // budget on a clean value and masked it unread. As in Manber and Myers'
  // suffix array search, what a midpoint shares with the end of its range that
  // agrees longer with the text settles most steps without reading the text,
  // and a step that has to read starts where that end stops agreeing. So the
  // text is read once, however long an opening the secrets share.
  const continuesPast = (group: CutGroup, at: number, end: number): boolean => {
    const { sorted, sharedWithLow, sharedWithHigh } = group;
    const length = end - at;
    if (sorted.length <= SMALL_CUT_GROUP) {
      const last = raw.slice(end - MIN_CUT_PREFIX, end);
      for (const literal of sorted) {
        if (literal.length <= length) continue;
        work += 1;
        if (!literal.startsWith(last, length - MIN_CUT_PREFIX)) continue;
        // The opening and the last characters agree; read what lies between.
        const upTo = length - MIN_CUT_PREFIX;
        let k = MIN_CUT_PREFIX;
        while (k < upTo && literal.charCodeAt(k) === raw.charCodeAt(at + k)) k += 1;
        work += k - MIN_CUT_PREFIX;
        if (k >= upTo) return true;
      }
      return false;
    }
    // How many characters the text shares with the secret last compared.
    let agrees = 0;
    // Whether sorted[i] sorts after the text: it differs upward, or runs on
    // past the text's end. They are known to agree before `from`.
    const sortsAfter = (i: number, from: number): boolean => {
      const literal = sorted[i] as string;
      const upTo = Math.min(length, literal.length);
      let k = from;
      while (k < upTo && literal.charCodeAt(k) === raw.charCodeAt(at + k)) k += 1;
      work += k - from + 1;
      agrees = k;
      return k === length
        ? literal.length > length
        : k < literal.length && literal.charCodeAt(k) > raw.charCodeAt(at + k);
    };
    // Every secret of the group agrees with the text on its opening.
    if (sortsAfter(0, MIN_CUT_PREFIX)) return agrees === length;
    let lo = 0;
    let loAgrees = agrees;
    let hi = sorted.length - 1;
    if (hi === 0 || !sortsAfter(hi, MIN_CUT_PREFIX)) return false;
    let hiAgrees = agrees;
    // sorted[lo] sorts at or before the text, sorted[hi] after it.
    while (hi - lo > 1) {
      const mid = (lo + hi) >>> 1;
      let after: boolean;
      if (loAgrees >= hiAgrees) {
        // sorted[lo] stops agreeing with the text at loAgrees, lower than it.
        const shared = sharedWithLow[mid] as number;
        work += 1;
        if (shared > loAgrees) {
          after = false;
          agrees = loAgrees;
        } else if (shared < loAgrees) {
          after = true;
          agrees = shared;
        } else after = sortsAfter(mid, loAgrees);
      } else {
        // sorted[hi] stops agreeing with the text at hiAgrees, higher than it
        // or running on past its end.
        const shared = sharedWithHigh[mid] as number;
        work += 1;
        if (shared > hiAgrees) {
          after = true;
          agrees = hiAgrees;
        } else if (shared < hiAgrees) {
          after = false;
          agrees = shared;
        } else after = sortsAfter(mid, hiAgrees);
      }
      if (after) {
        hi = mid;
        hiAgrees = agrees;
      } else {
        lo = mid;
        loAgrees = agrees;
      }
    }
    // The first secret after the text continues it, or none does.
    return hiAgrees === length;
  };
  for (const [head, group] of byHead) {
    const { longest } = group;
    // The last stop a span of this group reached. A later start's span to it,
    // or to any stop before it, lies inside one already emitted: the earlier
    // start's prefix to each of those stops continues the same secret.
    let reached = -1;
    let reachedUnread = -1;
    let first = 0;
    // Past the budget (text built for it: long runs of one character against a
    // secret of the same run) nothing more is compared. A secret's opening
    // followed by a cut within the longest such secret's length is masked
    // unread, one span per place. That never touches text with no secret's
    // opening in it, and never publishes a prefix the search did not reach.
    const maskUnread = (at: number): void => {
      let cut = -1;
      for (let i = Math.max(first, reachedUnread + 1); i < stops.length; i += 1) {
        const stop = stops[i] as { end: number; cut: number };
        if (stop.end - at >= longest) break;
        cut = Math.max(cut, stop.cut);
        reachedUnread = i;
      }
      if (cut >= 0) onSpan(at, cut);
    };
    for (let at = raw.indexOf(head); at !== -1; at = raw.indexOf(head, at + 1)) {
      while (first < stops.length && (stops[first] as { end: number }).end < at + MIN_CUT_PREFIX)
        first += 1;
      if (first === stops.length) break;
      for (let i = Math.max(first, reached + 1); i < stops.length && work <= budget; i += 1) {
        const { end, cut } = stops[i] as { end: number; cut: number };
        // A whole secret is the literal pass's; stops only get farther.
        if (end - at >= longest) break;
        // A prefix no secret continues here fails at every farther stop too.
        if (!continuesPast(group, at, end) || work > budget) break;
        onSpan(at, cut);
        reached = i;
      }
      if (work > budget) maskUnread(at);
    }
  }
}

/**
 * Length of an escape the text ends in without finishing: a lone `%` or `%H`,
 * percent-encoded UTF-8 short of its continuation bytes (`%E2%82`), a `\\`,
 * `\\u` and up to three hex digits, or an `&` entity with no `;`.
 */
function unfinishedEscapeLength(text: string): number {
  const simple = /(?:%[0-9A-Fa-f]?|\\u[0-9A-Fa-f]{0,3}|\\|&#?[0-9A-Za-z]{0,7})$/.exec(text);
  if (simple) return simple[0].length;
  // Trailing complete triplets that open a UTF-8 sequence they do not finish.
  const triplets = /(?:%[0-9A-Fa-f]{2}){1,3}$/.exec(text)?.[0] ?? "";
  for (let start = 0; start < triplets.length; start += 3) {
    const lead = Number.parseInt(triplets.slice(start + 1, start + 3), 16);
    const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    const have = (triplets.length - start) / 3;
    if (needed > 1 && have < needed) return triplets.length - start;
  }
  return 0;
}

/**
 * Every span of `raw` that holds a known secret: as written, in any decoded
 * view, or cut short at a truncation boundary. Merged and in order. False when
 * the whole-literal scan or the decoding passes its bound, where the caller
 * masks the whole text; the cut search never causes that.
 */
function eachSecretSpan(
  raw: string,
  literals: readonly string[],
  onSpan: (start: number, end: number) => void,
): boolean {
  if (literals.length === 0 || !raw) return true;
  const spans: Span[] = [];
  const push = (start: number, end: number) => spans.push([start, end]);
  if (!eachLiteralSpan(raw, literals, push)) return false;
  cutSecretSpans(raw, literals, push);
  const within = eachDecodedView(raw, (view) => {
    const mapped = (start: number, end: number) => push(view.map(start), view.map(end));
    if (!eachLiteralSpan(view.text, literals, mapped)) return false;
    // A cut secret can be encoded too (`Ab3%2BxY…[truncated]`).
    cutSecretSpans(view.text, literals, mapped);
    return true;
  });
  if (!within) return false;
  spans.sort((x, y) => x[0] - y[0]);
  let start = -1;
  let end = -1;
  for (const [s, e] of spans) {
    if (start >= 0 && s <= end) {
      end = Math.max(end, e);
      continue;
    }
    if (start >= 0) onSpan(start, end);
    start = s;
    end = e;
  }
  if (start >= 0) onSpan(start, end);
  return true;
}

/**
 * One pass over the original text, in position order: each literal keeps its
 * next occurrence, the earliest is taken, and overlapping occurrences merge
 * into one span. Replacing literal by literal, even longest-first, would cut a
 * value that partly overlaps another and publish the remainder.
 *
 * Returns false past the budget, and the caller masks the whole text rather
 * than emit a partial mask.
 */
function eachLiteralSpan(
  raw: string,
  literals: readonly string[],
  onSpan: (start: number, end: number) => void,
): boolean {
  const next = literals.map((literal) => raw.indexOf(literal));
  const budget = MASK_LOOKUPS_PER_CHAR * raw.length + MASK_LOOKUPS_BASE;
  // The first search per literal is not charged: otherwise a session that
  // knows more literals than the base budget would mask every short text whole.
  let lookups = 0;
  let start = -1;
  let end = -1;
  for (;;) {
    let best = -1;
    for (let i = 0; i < literals.length; i += 1) {
      const at = next[i] as number;
      if (at >= 0 && (best < 0 || at < (next[best] as number))) best = i;
    }
    if (best < 0) break;
    const literal = literals[best] as string;
    const at = next[best] as number;
    if (at < end) {
      end = Math.max(end, at + literal.length);
    } else {
      if (start >= 0) onSpan(start, end);
      start = at;
      end = at + literal.length;
    }
    next[best] = raw.indexOf(literal, Math.max(at + 1, end - literal.length + 1));
    lookups += 1;
    if (lookups > budget) return false;
  }
  if (start >= 0) onSpan(start, end);
  return true;
}

/**
 * A value-only redactor: masks the given secret values wherever they appear,
 * with no shape scrubbing. Blank secrets are ignored, and overlapping
 * occurrences collapse into one marker. Never throws.
 *
 * Use this for a RuntimeEnvelope's `data`: the runner asserts and exports on
 * it, and shape scrubbing would corrupt business values that look
 * credential-shaped (emails, URLs with queries, `key=value` fields).
 */
export function createSecretValueRedactor(secrets: Iterable<string>): (raw: string) => string {
  const literals = usableLiterals(secrets);
  return function redactValues(raw: string): string {
    if (!raw || literals.length === 0) return raw;
    let out = "";
    let written = 0;
    const within = eachSecretSpan(raw, literals, (start, end) => {
      out += `${raw.slice(written, start)}${SECRET_MARKER}`;
      written = end;
    });
    return within ? `${out}${raw.slice(written)}` : SECRET_MARKER;
  };
}

export type Span = readonly [start: number, end: number];

/** Whether `redactUrl` would drop userinfo here. This asks the same parser, as a
 *  pattern misses forms it accepts, such as extra slashes after the scheme. */
function urlCarriesUserinfo(raw: string): boolean {
  const protocolRelative = raw.startsWith("//");
  try {
    const url = new URL(
      protocolRelative ? `https:${raw}` : raw,
      `http://${REDACT_URL_DUMMY_HOST}/`,
    );
    return url.username !== "" || url.password !== "";
  } catch {
    return mayHideUserinfo(raw);
  }
}

/** The query and fragment. The rest of a URL is kept: which endpoint a call hit is
 *  what a reader of the evidence came for. A URL carrying userinfo goes whole, as
 *  the parser's view of it can't be mapped back to offsets in the text. */
function urlCredentialSpans(at: number, url: string): Span[] {
  if (urlCarriesUserinfo(url)) return [[at, at + url.length]];
  const tail = url.search(/[?#]/);
  return tail >= 0 && tail + 1 < url.length ? [[at + tail + 1, at + url.length]] : [];
}

/** A quoted value keeps its quotes, as does each string of a JSON pair's array: a
 *  JSON pair stays valid, and the shape pass then finds it by those quotes and
 *  writes its usual marker. */
function keyedValueSpans(at: number, hit: string): Span[] {
  const key = /^[^:=]*(?::=|[:=])\s*/.exec(hit)?.[0].length ?? 0;
  const value = hit.slice(key);
  if (hit.startsWith('"') && value.startsWith("[")) {
    return [...value.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m): Span => {
      const inside = at + key + m.index + 1;
      return [inside, inside + (m[1] as string).length];
    });
  }
  const quoted = /^(["']).*\1$/s.test(value) ? 1 : 0;
  return [[at + key + quoted, at + hit.length - quoted]];
}

/** Each rule run over the original text on its own, so one rule's match cannot
 *  hide another's. */
function credentialSpans(raw: string): Span[] {
  const spans: Span[] = [];
  for (const m of raw.matchAll(URL_IN_TEXT)) spans.push(...urlCredentialSpans(m.index, m[0]));
  for (const [start, end] of relativeUrlSpans(raw)) {
    spans.push(...urlCredentialSpans(start, raw.slice(start, end)));
  }
  for (const rule of TEXT_REDACTORS) {
    for (const m of raw.matchAll(rule.re)) {
      if (rule.accept && !rule.accept(m)) continue;
      if (rule.valueGroups) {
        for (const group of rule.valueGroups) {
          const span = m.indices?.[group];
          if (span) spans.push(span);
        }
      } else if (rule.keyed) spans.push(...keyedValueSpans(m.index, m[0]));
      else spans.push([m.index, m.index + m[0].length]);
    }
  }
  return spans;
}

function maskSpans(raw: string, spans: readonly Span[]): string {
  let out = "";
  let written = 0;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    // Overlapping spans make one marker, so nothing between them is published.
    if (start < written) {
      written = Math.max(written, end);
    } else {
      out += `${raw.slice(written, start)}${SECRET_MARKER}`;
      written = end;
    }
  }
  return `${out}${raw.slice(written)}`;
}

/** Only the known-secret spans of {@link evidenceSpans}; `null` past the scan budget. */
export function literalSpans(raw: string, secrets: Iterable<string>): Span[] | null {
  const spans: Span[] = [];
  if (!eachSecretSpan(raw, usableLiterals(secrets), (start, end) => spans.push([start, end])))
    return null;
  return spans;
}

/**
 * The spans {@link createSecretRedactor} would mask in `raw`, for a consumer that
 * masks in place rather than by rewriting the text: a rendered screen keeps its
 * layout when each masked character becomes a bullet. Same rules, read off the
 * same original text: every secret occurrence plus every credential shape.
 * `null` past the literal-scan budget, where the redactor masks the whole text.
 */
export function evidenceSpans(raw: string, secrets: Iterable<string>): Span[] | null {
  const spans: Span[] = [];
  if (!eachSecretSpan(raw, usableLiterals(secrets), (start, end) => spans.push([start, end])))
    return null;
  return [...spans, ...credentialSpans(raw)];
}

/**
 * Masks the given secret values and applies the shape scrubber. For captured
 * evidence only, not envelope `data` (see {@link createSecretValueRedactor}).
 * Never throws.
 *
 * Literals and credential shapes are both read off the original text, because
 * running one pass after the other leaks either way: a marker inside a JWT or
 * URL ends the shape rule's match there, and scrubbing shapes first rewrites a
 * value so the literal no longer matches.
 *
 * So a text with a literal in it has every credential masked with
 * `<redacted-secret>`, and the second shape pass only normalizes what is left.
 * A text with no literal keeps each rule's own marker.
 */
export function createSecretRedactor(secrets: Iterable<string>): (raw: string) => string {
  const literals = usableLiterals(secrets);
  return function redact(raw: string): string {
    if (!raw) return raw;
    const spans: Span[] = [];
    const within = eachSecretSpan(raw, literals, (start, end) => spans.push([start, end]));
    if (!within) return SECRET_MARKER;
    if (spans.length === 0) return redactText(raw);
    return redactText(maskSpans(raw, [...spans, ...credentialSpans(raw)]));
  };
}
