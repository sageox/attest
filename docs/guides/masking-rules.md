# Masking rules

The exact rules behind [What Attest masks in evidence](redaction.md#shapes-masked-without-being-told):
which shapes Attest masks without being told, when a name and a value count as a
credential pair, the names and lines these rules get wrong, the spellings of a
known secret that are and are not masked, and how a recorded request body is
masked. Read that guide first: it says what Attest knows is secret, what each
kind of evidence masks, and what is never masked. For what to bind, what to
mark sensitive and what to check before you share a run, see the [top of that
guide](redaction.md).

## Shapes

| Shape | Masked |
|---|---|
| `Authorization` and `Proxy-Authorization` (also written `HTTP_AUTHORIZATION` and `HTTP_PROXY_AUTHORIZATION`, as a Rack or Django request environment prints them) with a recognised scheme: `Basic`, `Bearer`, `Digest`, `OAuth`, `Token`, `Key`, `ApiKey`, `AWS`, `AWS4-HMAC-SHA256`, `SharedKey`, `SharedKeyLite`, `Negotiate`, `NTLM`, `HOBA`, `Mutual` | ✅ the scheme and the whole credential, `\|` and `:` included (`Bearer 12\|…`, `Key id:…`, `AWS AKIA…:…`), and every `name=value` parameter after it, separated by commas or spaces (Digest, SigV4) |
| The same headers with another scheme (`Custom_scheme-v2 …`) or none | ✅ only when the value is one token, or a scheme and one token, up to its closing quote, the end of the line, or a `,` or `;`, and the token looks generated (see below). `authorization: role=admin, scope=read` and other prose stay |
| The same headers as a JSON array of strings (`"authorization":["Basic …","Basic …"]`) | ✅ the whole array, when any item is a credential by the two rows above |
| `Bearer <token>` in any text, where `Bearer` starts a word | ✅ not after a letter, a digit or `_` (`XBearer …` stays) |
| `Cookie` / `Set-Cookie` values, `session_id` pairs | ✅ |
| Tokens with an issuer prefix: GitHub `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`; GitLab `glpat-`; Slack `xoxa-`, `xoxb-`, `xoxc-`, `xoxd-` (the session cookie, raw or URL-encoded), `xoxe-`, `xoxp-`, `xoxr-`, `xoxs-`, `xapp-`; `sk-` followed by 20+ characters with a digit or an upper-case letter among them, and `sk-ant-`; npm `npm_`; AWS access key ids (`AKIA` or `ASIA` and 16 upper-case letters or digits); Stripe `sk_live_` and `rk_live_` | ✅ only where the prefix starts a token: not after a letter, a digit, `_` or `-` (`task-sk-…`, `x_ghp_…` stay). An `sk-` name made only of words, however long (a CSS class such as `sk-circle-fade-dot-…`), stays. Stripe `pk_` publishable keys are public and are not masked |
| A PEM private key block (`-----BEGIN … PRIVATE KEY-----` to its `END` line, or to the end of the text when it is cut), and a PGP one (`-----BEGIN PGP PRIVATE KEY BLOCK-----`) | ✅ certificates and public keys stay, PGP public key blocks included |
| Credential pairs whose value looks generated (see below) | ✅ |
| A JWT: three runs of letters, digits, `-` and `_` joined by dots, each 10+ characters, the first decoding to the start of a JSON object: `eyJ` (base64 for `{"`) in nearly every token, or `{`, whitespace and `"` (`eyAi…`, `ewog…`) where the signer did not compact the header. Not masked by shape: a header with whitespace before its `{`, or more than 16 whitespace characters after it | ✅ a Java package, a stack frame or a dotted file name (`org.springframework.security…`) stays |
| A compact JWE: the same header, then four more parts joined by dots: the encrypted key, which may be empty (`eyJ…..iv.ciphertext.tag`, the `alg: dir` session token Auth.js and NextAuth issue), and an IV, a ciphertext and a tag of 10+ characters each | ✅ the whole token |
| Email addresses, URL userinfo, URL queries and fragments | ✅ a query string is masked whole, ordinary parameters included (`/items?page=2` reads `/items?<redacted>`) |

## Credential pairs

A **credential pair** is a name, then `=`, `:` or `:=`, then a value. Names
are split into parts on `_`, `-` and camelCase (`authToken`, `APIKey`,
`DBPassword`). The value is masked when both
of these hold:

| | Rule |
|---|---|
| The name | Its last part is `password`, `passwd`, `pwd`, `token`, `secret`, `apikey`, `credential` or `credentials`; or its last two parts are `api key`, `secret key`, `private key` or `access key` (`X-Api-Key`, `privateKey`, `AWS_SECRET_ACCESS_KEY`). A name ending in `token` or `key` has no part `page`, `next`, `continuation`, `cursor`, `csrf`, `idempotency`, `cache`, `routing`, `public` or `publishable`; a name ending in `password` or `secret` is a credential's whatever else it holds (`REDIS_CACHE_PASSWORD`). A confirmation field is read as the field it repeats: after `password`, `passwd` or `pwd`, a last part `confirmation`, `confirm`, `repeat`, `again` or `verify`, or one digit joined to the word, is ignored (`password_confirmation`, `passwordConfirmation`, `password_confirm`, `passwordRepeat`, `password1`, `password2`). In text the suffix is read only in these spellings: after `_` or `-`, in lower case, upper case or capitalised (`PASSWORD_CONFIRMATION`, `Password-Confirm`), or joined and capitalised (`passwordConfirm`). In a recorded request body the parts are compared whatever their letter case (`passwordCONFIRM`). |
| The value | Has no spaces, is 8+ characters, and holds a digit or is 16+ characters. It is not a path (it does not start with `~`, `./`, `../`, a drive letter or `\\`, nor with `/` unless it holds a `+` or `=`, as base64 does) and not a URL (a URL's userinfo, query and fragment are masked by the URL rule). |

Under a name that is exactly `password`, `passwd`, `secret`, `token`, `client_secret`, `api_key`, `access_token`, `refresh_token`, `auth_token`, `private_key` or `secret_key` (any letter case, with or without `-` or `_`), a single value of any length is masked unless it is one of these. `password_confirmation`, `password2` and the other confirmation names of `password` and `passwd` count as that exact name:

| Under an exact name, not masked | Example |
|---|---|
| Empty, or with spaces, or followed on its line by another plain word (prose) | `password: must be at least 8 characters` |
| A flag word: `yes`, `no`, `true`, `false`, `on`, `off`, `enabled`, `disabled`, `none`, `null`, `sent`, `required`, `optional` | `token=yes` |
| A status word: lower-case letters and `_` only, 16 characters at most | `{"token":"expired"}`, `token=invalid`, `access_token: missing` |
| A path or URL | `password=./secrets/db.txt` |
| The name is a word of a sentence: it is followed by `:` (never `=` or `:=`, which assign: `info password=hunter2` is masked), and an ordinary word and a space come before it on its line (any word but `export`, `set`, `env`, `declare`, `local`, `readonly`). The value is then masked only if it looks generated | `No such token: 'tok_x'`, `Invalid token: abc` |

**A weak password made only of lower-case letters (`secret=changeme`,
`{"password":"letmein"}`) is therefore not masked under these names unless
it is bound as a secret**, and neither is a short one after a `name:` in a
sentence (`login password: hunter2`).

**On a command line the value is masked whatever follows it.** One of the
exact names written as a flag and joined to its value by `=`
(`mysql --password=hunter2 mydb`, `deploy --api-key=k1 now`), or written in
upper case at the start of a line ahead of a command
(`PASSWORD=opensesame npm test`), is masked when the value is not empty, not
a flag word and not a path or URL. Every assignment in a run of upper-case
`NAME=value` words that opens the line is read this way, not only the first
(`NODE_ENV=test API_KEY=k1abc npm test`, `FOO=bar PASSWORD=hunter2 npm test`),
up to 512 characters into the line. Status words and following words do not
exempt it. A longer flag name (`--db-password=…`) keeps the generated-value
test.

So `DB_PASSWORD=…`, `export GITHUB_TOKEN=…`, `auth_token: …`,
`--db-password=…`, `"client_secret": "…"` and `"refreshToken": "…"` are masked
when the value is a generated one, and these are not:

| Not masked | Why |
|---|---|
| `nextPageToken`, `page_token`, `continuation_token`, `csrf_token`, `Idempotency-Key`, `cache-key`, `routing_key`, `public_key`, `stripe_publishable_key` | the name is not a credential's |
| `STRIPE_KEY`, `signing_key`, `storage_key`, `media_s3_key`, `objectKey`, `data-key`, `key` | a name ending in `key` is a credential's only after `api`, `secret`, `private` or `access` |
| `TOKEN_COUNT=3`, `password_hint: …`, `MONKEY=…` | the credential word is not the last part |
| `has_token=yes`, `mfa_token: sent`, `REQUIRE_PASSWORD=true`, `pwd=build`, `imagePullSecret: regcred`, `credentials: same-origin` | the value is a word |
| `{"new_password":"must be at least 8 characters"}`, `confirm_password: does not match` | the value has spaces |
| `GOOGLE_APPLICATION_CREDENTIALS=/tmp/key.json`, `PWD=/srv/app` | the value is a path |
| `DB_PASSWORD=hunter2`, `new_password=correcthorse` | under 8 characters, or under 16 with no digit, and the name is not one of the exact names above: **a short or all-letter password under a longer name is published unless it is bound as a secret** |
| `password: must be at least 8 characters`, `password=hunter2 for the db`, `token=yes`, `token=expired`, `password=./secrets/db.txt` | under an exact name the value is still prose, a flag word, a status word or a path |
| `"retryToken": 3`, `"token": null` | under a quoted name only a string value, or an array of strings, is judged. An array goes whole when any of its strings looks generated |
| `client_secret=/k3JAbcDefGhiJklMnoPqrStu` | a value that starts with `/` and holds no `+` or `=` is read as a path: about one base64 secret in 64 starts with `/` |

A quoted value (`"…"` or `'…'`) is judged whole; an unquoted one runs to the
first space, quote, comma, `&`, `}`, `]`, `<` or `>`.

A name and its value are read on one line: only spaces and tabs may stand
round the `=` or `:`. `serviceAccountToken:` above `expirationSeconds: 3607`
is two lines, not a pair, and a `Cookie:` header ends at its line.

Not read as a pair: a name and value with no `=` or `:` between them
(`--password hunter2`, `curl -u user:pass`), `"password" => "…"`, a value on
the line after its name (a YAML block value such as `password:` above an
indented `Zx9Qw8Er7Ty6Ui5`, a `name:` / `value:` pair), a
value nested under a credential name (`"password": {"value": "…"}`), and an
upper-case name with no separator (`PGPASSWORD`).

## What the pair rule gets wrong

Names and lines the pair rule gets wrong, stated so nobody relies on them:

| Text | What happens |
|---|---|
| `SECRET_KEY_BASE=…`, `secret_key_base: …`, `tokenValue=…`, `authCode=…`, `password12=…` | not masked: the credential word is not the last part of the name, and what follows it is not a confirmation suffix |
| `RUN API_KEY=k1abc npm ci` (a Dockerfile step), `sh -c 'PASSWORD=hunter2 npm test'`, `+ PASSWORD=hunter2 npm test` (a shell trace), `env PASSWORD=hunter2 npm test`, `node_env=test PASSWORD=hunter2 npm test`, `Node_Env=test PASSWORD=hunter2 npm test` (a first name in lower or mixed case), `FOO="a b" PASSWORD=hunter2 npm test`, `FOO=$(cat f) PASSWORD=hunter2 npm test`, `FOO=a\ b PASSWORD=hunter2 npm test` (an earlier value with a space in it, however it is quoted or escaped) | the assignment does not open its line after plain upper-case assignments alone, so it is read as a sentence: a value followed by another word is not masked unless it looks generated |
| `secret: db-credentials`, `Secret: app-secrets` (a Kubernetes secret's name under `secret:`) | masked, though it is a name and not a credential: it has a hyphen, so it is not a status word |
| `password = getpass()`, `api_key = os.environ["API_KEY"]`, `token: {{ .Values.token }}`, `password: string;` (source and template lines) | the expression is masked up to its first space, quote or bracket, as if it were a value |
| `syncToken`, `resumeToken`, `uploadToken`, `ClientRequestToken` (compound cursor and request tokens) | masked when the value looks generated: only the listed parts (`page`, `next`, `cursor`…) mark a token name as not a credential |
| `PASSWORD=hun\ ter2 npm test`, `PASSWORD=$(pass show db) npm test` | an unquoted value ends at its first space: the rest of a backslash-escaped value (`ter2`) is published, and a `$(…)` command is masked to its first space |
| `/items?page=2&limit=50` | the query string is masked whole (the URL rule) |

## A known secret in other spellings

A known secret is also masked in these encodings:

| Encoding | Masked | Notes |
|---|---|---|
| JSON escapes (`\/`, `\u0026`) | ✅ | |
| HTML entities (`&amp;`) | ✅ | |
| Percent-encoding | ✅ | either hex case, and repeated (`%252F`) |
| Form encoding (`+` for a space) | ✅ | |
| Any of the above, nested in any order | ✅ | up to 4 rounds; deeper nesting masks the whole text |
| Base64, standard or URL-safe (`-`, `_`), padded or not | ✅ for a secret of 7+ bytes | alone, or at any offset inside a longer encoded payload (a config blob, a `user:secret` pair, a JSON body). Where the secret shares a base64 character with its neighbours, that character stays: it holds at most 4 bits of the secret. |
| Base64 wrapped across lines (`base64`, `openssl`, MIME: 64 or 76 columns) | ✅ | The lines are joined for matching where a break follows 60+ base64 characters. Subprocess logs hold such a block until it ends, so it appears all at once (a PEM or PGP private key block is held the same way, from its BEGIN line to its END line); a block over 2 MiB is omitted. Not joined: lines under 60 characters, and continuation lines that are indented. |
| Base64 of the secret as UTF-16 (PowerShell's `-EncodedCommand`, `[Convert]::ToBase64String` of a .NET string) | ❌ | |
| Base64 with spaces inside it (grouped every 4 characters, for example) | ❌ | |
| Base64 wrapped any other way: lines ending in a lone CR or a trailing space, a blank line between lines, a prefix on every line (a log timestamp), or a string concatenation (`"…" +`) | ❌ | Each line is matched on its own, so a secret that a break falls inside is published. |
| Base64 of an already encoded secret, base64 applied twice, base32, hex | ❌ | see "Derived values" in [What is not masked](redaction.md#what-is-not-masked) |

A secret cut short by a size cap (a body, a header, a network-log URL) is
masked by its first 8+ characters, in its base64 spellings too.

A secret registered with spaces or a line break at either end (a value read
from a file keeps its final newline) is also masked where it is printed
without them.

A secret registered with terminal colour codes in it is also masked where it
appears without them, as in a subprocess log. So is one registered with a piece
of a colour code at either end, as a test gets by cutting coloured output
(`stdout.split("[0m")[0]`): an unfinished code at its end (`ESC`, `ESC[`,
`ESC[0`) or the rest of one at its start (`[33m`). A secret that really
starts with `[` and a letter is therefore also masked where it is printed
without them (`[a]rest`, also where only `]rest` appears).

## Recorded request bodies

**A recorded request body is masked by field name as well.** A field whose
name is a credential's by the name rule above (`password`, `DB_PASSWORD`,
`apiKey`, `refreshToken`, `X-Api-Key`, and the confirmation fields
`password_confirmation`, `passwordConfirmation`, `password2`,
`user[password_confirmation]`), or has a part `authorization` or
`cookie`, or is `session_id`, `auth` or `bearer`, is recorded as
`<redacted>` whatever it holds: a short password, a number, an object. The
value is not judged, because a body is written by the test's author and a
fixture password is as often short as generated. Every other field stays
readable, `nextPageToken`, `pageToken`, `csrfToken`, `tokenCount`,
`authMethod` and `secretName` among them, and its string values take the
shape rules.
