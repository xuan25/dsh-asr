---
name: dsh-asr
description: "Transcribes audio and queries ASR backends through OpenAI-compatible endpoints with the asr tool, which exposes the transcribe, providers, models, and status verbs. Providers are configured through the ASR_* env contract or a dsh-asr: settings section. The transcribe verb delivers its result per the required delivery argument (inline: transcription in the result; file: written to a file; both: both), never truncating it."
whenToUse: "Use this skill when the user asks to transcribe audio, convert speech to text, or to inspect the configured ASR providers, models, or the live backend status."
---

# dsh-asr

Transcribe audio through OpenAI-compatible ASR backends. A provider route is
an endpoint: a base URL including the /v1 prefix, plus an optional credential
reference, an optional declared model list, and optional headers. The tool
resolves the routes per the config layering below on every call. It makes one
request per call; a failing call is handled per Failure handling below
(repair, one targeted question, or a precise suggestion, never a relayed
error document).

## Quick reference

```
asr { verb: "transcribe", file: "meeting.wav", delivery: "both" }
asr { verb: "transcribe", file: "note.m4a", delivery: "file",
      response_format: "srt", out: "subs/" }
asr { verb: "transcribe", file: "voice.mp3", delivery: "inline",
      language: "zh", prompt: "company names: dsh, openviking" }
asr { verb: "providers" }
asr { verb: "models" }
asr { verb: "status" }
```

- The `transcribe` verb reads a local audio file, POSTs it as multipart to
  the backend, and delivers the result per the required `delivery` argument
  (`inline` / `file` / `both`). The base document is `{ provider, model,
  file, delivery, response_format, bytes, elapsed_s }`, where `bytes` is the
  backend response body size. The transcription part is `text` (the extracted
  transcription for the `json` and `text` response formats) or `result` (the
  parsed body for `verbose_json`, the raw text for `srt`/`vtt`); the file
  part is `{ out, out_bytes }` (the on-disk byte count, which differs from
  `bytes` for the JSON formats because the JSON body is re-serialized
  pretty). `delivery: "inline"` includes the transcription part and writes
  no file; `delivery: "file"` includes the file part and omits the
  transcription part (the result carries only the file info);
  `delivery: "both"` includes both. The transcription is never truncated by
  the plugin: for long audio, use `delivery: "file"` to keep it out of the
  model context. When the call fails, the document is
  `{ error, provider, model, file, response_format }` and no file is
  written.
- The `providers` verb lists the configured routes from the local
  configuration; for every field it reports the originating layer
  (`default` / `env` / `cordis` / `settings`) and the credential state
  (`ok` / `missing` / `not-configured`). The verb makes no network request,
  and it works unconfigured (it reports the dormant state). The result also
  carries a `warnings` list: every configuration entry the plugin dropped
  while resolving, each with its reason. A dropped route does not fail any
  call while other routes survive, so check the list on every result; when
  it is non-empty, tell the user which entries were dropped and why, and
  offer the fix the reason names.
- The `models` verb reports the model list of each route; it makes one
  network request only for a route that has no declared models. A route with
  declared models reports `{ provider, source: "config", models }`; a route
  without declared models reports `{ provider, source: "discovered", models }`
  from the live `GET {baseURL}/models` probe reduced to the ASR task-filtered
  set (entries carrying a `task` field other than
  `automatic-speech-recognition` are excluded, so a TTS model on a shared
  voice server never appears; entries without a `task` field are kept), or
  `{ provider, source: "unavailable", error }` when that probe fails.
- The `status` verb probes each route and reports
  `{ provider, reachable: true, models, health }` for a reachable route (the
  `models` value is the same ASR task-filtered listing as the `models` verb;
  `health` key is absent when the optional server-root `GET /health` probe
  fails; the health body is reported as-is: JSON payloads are parsed back to
  objects, plain-text payloads such as `OK` are reported as strings), or
  `{ provider, reachable: false, error }` when the model listing fails.
- When the tool targets several routes (no `provider` argument, and more than
  one route is configured), the `models` and `status` results are wrapped in a
  `{ providers: [...] }` envelope; a single target returns the bare object.

## Parameter set (transcribe)

| Parameter | Notes |
|---|---|
| `file` | The argument is required and must be a non-empty local audio file path (wav/mp3/m4a/aac/flac/ogg/opus/webm; any container the backend model understands). The file bytes are sent verbatim as the multipart `file` part (the part Content-Type is mapped from the extension, unknown extensions ride as `application/octet-stream`). A missing path, a directory, or an empty file fails before any network request. |
| `delivery` | The argument is required and takes no default: `inline` = the transcription goes into the result and no file is written; `file` = the response is written to a file and the result carries only the file info; `both` = the file plus the transcription. The plugin never truncates the transcription, so its size enters the model context as-is: long audio should use `file`. |
| `provider` | The argument names a route. When it is absent, the tool uses the configured default, or the sole route when exactly one is configured; otherwise the call fails and the error lists the configured names. |
| `model` | The argument names a model id and is sent verbatim (never filtered). When it is absent, the tool uses the route's single declared model, or the single ASR model from the live filtered `/models` probe; when the candidate list holds several ASR models, the call fails and lists them; when discovery succeeds but the filter leaves zero ASR models, the call fails and lists the pre-filter ids. |
| `response_format` | The tool always sends the value (default: `json`), and the backend validates it. The known values are `json`, `text`, `verbose_json`, `srt`, and `vtt`; unknown values surface the backend 4xx as-is. |
| `language` | Optional passthrough (verbatim): the backend may auto-detect the language when it is absent; some backends reject unknown codes and the backend error surfaces as-is. |
| `prompt` | Optional passthrough (verbatim): context that biases the recognition. |
| `temperature` | Optional passthrough (number, verbatim). |
| `translate` | Optional passthrough (boolean, verbatim): translate the speech to English. |
| `out` | Output location, valid with `delivery: file` or `both` only (passing it with `inline` fails the call). A file path, or a directory (a trailing separator marks it as one, and an existing directory counts) that receives the auto name `<unixts>_<source-main-name>.<ext>`; the extension follows the `response_format` value (`json`/`verbose_json` -> `.json`, `text` -> `.txt`, `srt` -> `.srt`, `vtt` -> `.vtt`, unknown formats -> `.txt`). When it is absent, the auto directory `<process.cwd()>/asr/` is used. The written content is the raw backend response body, except that the JSON formats are re-serialized pretty. |

The wire request is `POST {baseURL}/audio/transcriptions` as a multipart
form: the parts `file`, `model`, `response_format` (always) plus only the
set passthrough parts (`language`, `prompt`, `temperature`, `translate`). The
`models` and `status` verbs address `GET {baseURL}/models`; the `status`
health probe addresses the server-root endpoint `GET /health`, which the tool
derives by stripping a trailing `/v1` from the base URL (a base URL without
the `/v1` suffix is used as the root). The transcribe request is bounded by
the route's `timeoutSec` (a per-provider config value in seconds; absent or
0 means no bound), so the plugin ships no request budget of its own and no
code path is calibrated to any particular backend; the `models` and
`status` probes use a fixed 15 s reachability bound.

## Env contract

| Variable | Config field |
|---|---|
| `ASR_DEFAULT_PROVIDER` | `defaultProvider` |
| `ASR_PROVIDER_<NAME>_BASEURL` | `providers.<name>.baseURL` |
| `ASR_PROVIDER_<NAME>_API` | `providers.<name>.api`; the plugin implements only `openai-compatible` |
| `ASR_PROVIDER_<NAME>_APIKEYENV` | `providers.<name>.apiKeyEnv`; the field is the name of an environment variable, and it never carries the secret itself |
| `ASR_PROVIDER_<NAME>_HEADERS` | `providers.<name>.headers`; the value is a JSON object string |
| `ASR_PROVIDER_<NAME>_MODELS` | `providers.<name>.models`; the value is a comma-separated list of model ids |
| `ASR_PROVIDER_<NAME>_DISPLAYNAME` | `providers.<name>.displayName` |
| `ASR_PROVIDER_<NAME>_TIMEOUTSEC` | `providers.<name>.timeoutSec`; the value is a finite non-negative number of seconds (0 or absent = no bound for the transcribe call) |

The `<NAME>` segment is the route name uppercased with `-` written as `_`
(the route `my-backend` maps to `MY_BACKEND`). Route matching is
case-insensitive and treats `_` and `-` as the same separator. A route
without a base URL, or with an invalid name (`^[a-z][a-z0-9-]{0,63}$`), is
dropped with a warning that the `providers` result and the log output carry
with the reason; the remaining routes are unaffected. The `baseURL`
value is the OpenAI-compatible base URL **including the `/v1` prefix**, and
the plugin appends `/audio/transcriptions` and `/models` to it verbatim; the
server-root endpoint is addressed per the wire paragraph above.

## Config layering

The layers, from lowest to highest priority, are the built-in defaults
(`api: openai-compatible`); the `ASR_*` env contract; a cordis patch
entry with id `dsh-asr` (or profile-level patches); and the `dsh-asr:`
section in the user settings document (`$DSH_HOME/settings.yaml`). The tool
re-reads the settings document on every call, so settings edits apply without
a restart. An example:

```yaml
dsh-asr:
  defaultProvider: local
  providers:
    local:
      baseURL: http://<host>:<port>/v1
    hosted:
      baseURL: https://api.example.com/v1
      apiKeyEnv: ASR_HOSTED_KEY
      models: [whisper-large-v3]
      timeoutSec: 600
```

## Credentials

The `apiKeyEnv` field is a reference to an environment variable name, and it
never carries the secret in config. Per request the tool resolves the value
from the process environment, then from `$DSH_HOME/.credentials.yaml` (the
file is a flat `NAME: value` mapping). The tool adds a `Bearer` header only
when the reference resolves; an explicit `Authorization` entry in the profile
headers wins over the credential reference. An unresolved reference fails the
`transcribe` verb (the call is meaningless without the key), and the query
verbs degrade instead of failing (they send the profile headers only).

## Error shapes

Every failure reports a JSON document with an `error` message field; a
missing or unknown verb reports plain text instead. A request failure during
`transcribe` (a non-2xx backend answer, a network error, a missing credential)
additionally carries the `provider`, `model`, `file`, and `response_format`
keys. A provider-resolution failure (`ASR_NOT_CONFIGURED`, `unknown
provider`, the stale default, the multiple-routes-no-default case)
additionally carries a `warnings` key: the configuration entries dropped
during this resolution, each with its reason. The message text identifies
the shape:

| error text | meaning |
|---|---|
| `ASR_NOT_CONFIGURED` | No provider route is configured; the document carries a `hint` that points to the `ASR_*` env contract or the `dsh-asr:` settings section, and a `warnings` list (the dropped entries and their reasons, when the configuration declared any). |
| `unknown provider "x" (configured: ...)` | The provider argument names a route that is not configured; the message lists the configured names, and the document carries the `warnings` list (the named route is often one of the dropped entries). |
| `default provider "x" is not configured` | The configured default name matches no route. |
| `multiple providers configured (...) and no default is set; pass the provider argument explicitly` | More than one route is configured, no default is set, and the call passed no provider argument. |
| `transcribe: file is required (a non-empty local audio file path)` | The `file` argument is missing or empty. |
| `transcribe: file not found: <path>` / `transcribe: path is a directory: <path>` / `transcribe: file is empty: <path>` | The input file check failed before any network request. |
| `transcribe: delivery is required (inline/file/both)` | The `delivery` argument is missing; it is required and has no default. |
| `invalid arguments: "delivery" must be one of [...]` | The `delivery` value is not one of the three modes; the schema rejects the call before the tool runs. |
| `transcribe: out is not valid with delivery "inline" (...)` | `out` was passed with `delivery: inline`; the inline result goes into the result document and no file is written. |
| `provider "x" declares N models (...)` / `provider "x" exposes N ASR models (...)` | The `model` argument is absent and the declared (or filtered probed) list holds more than one model; the message lists the candidates. |
| `transcribe: provider "x" exposes 0 ASR models after task filtering (discovered: ...)` | Discovery succeeded but the ASR task filter left no model; pass `model` explicitly (an explicit id is sent verbatim, unfiltered). |
| `transcribe: backend: HTTP <status>: <body clip>` | The backend returned a non-2xx response; the status and a 400-character body clip are surfaced as-is. |
| `transcribe failed: <cause>` | The call failed outside the backend answer (a network error, the route's `timeoutSec` budget expiring, a missing credential, or a disk write error when the response could be obtained); the four request keys ride along. |
| `transcribe: backend response is not a JSON object (...)` / `transcribe: backend JSON response has no text field (...)` | The backend answered a body shape the requested `json` format cannot yield a transcription from; the message carries a body snippet. |

## Failure handling

The error tokens and documents above are your routing vocabulary, not a
report for the user. After a failure, work this ladder and stop at the
first rung that applies:

1. **Fix it inside the tool surface and retry.** A file error: re-check the
   path and look for the intended audio file before asking anything. An
   unknown provider: the message lists the configured names, so retry after
   normalizing the name (case, `_` versus `-`). A no-default multi-route
   error: do not guess a service - ask the user which one to use, or
   suggest setting a default. A backend answer that rejects the model: list
   the route's models and retry with one that exists. A `json` shape error:
   retry with `verbose_json` or `text`.
2. **Ask one targeted question** when the missing fact is only the user's
   (which file to transcribe, which service to use, whether a new service
   should be configured at all).
3. **Give a precise, actionable suggestion** in your own words when the
   fix is on the user's side: the configuration line to add
   (`ASR_PROVIDER_<NAME>_BASEURL=...` or a `dsh-asr:` section entry), the
   environment variable to set for a missing credential, or the service
   side to check (server running, address and port, network) when a route
   is unreachable. State the reason the report carries; do not state the
   error token.

Never relay raw error tokens, machine strings, or the JSON document to the
user. Quote the backend's own answer text only when it tells the user
something your suggestion does not.

## Troubleshooting

- When the error is `ASR_NOT_CONFIGURED`, set at least one route
  (`ASR_PROVIDER_<NAME>_BASEURL` or the settings section). When the document
  carries a non-empty `warnings` list, first report to the user which
  configuration entries were dropped and why (the reason usually names the
  fix): the configuration declared entries that did not survive.
- When the error message carries the text `credential missing: environment
  variable "X" is not set`, set `X` in the environment or add it to
  `$DSH_HOME/.credentials.yaml`.
- When the error carries `unknown provider "x"`, route names match
  case-insensitively and treat `_` and `-` as the same separator; the error
  lists the configured names, and the document's `warnings` key carries the
  dropped entries with their reasons (report them to the user when
  non-empty: the named route is often one that was dropped). Retry after
  normalizing the name; if none of the configured names is what the user
  meant, report them and ask which one was meant, or suggest configuring the
  missing service.
- When `status` reports `reachable: false`, the `error` field carries the
  cause; the probe uses a 15 s budget against `GET {baseURL}/models`.
- When `models` lists fewer ids than the backend's raw `/models` listing,
  the ASR task filter removed non-ASR entries (typically TTS models on a
  shared voice server); pass `model` explicitly to select one.
- When the transcribe document reports a backend shape error for the `json`
  format, you can retry with `response_format: "verbose_json"` (the result is
  the parsed body, which carries the segments) or `"text"` (the result
  carries the raw body).
- Slow services and long audio: a transcribe call is bounded only by the
  route's `timeoutSec` (absent or 0 = no bound). When a slow or flaky
  service must not hang a call forever, suggest a `timeoutSec` budget for
  that route in the configuration. When an audio file is too long for one
  call, transcribe the segments yourself if you can split the audio in
  your environment (the plugin makes one request per call); otherwise tell
  the user what you can do (transcribe part of it, or receive the parts
  they split).
- Choosing `delivery`: a short clip whose transcription you will quote in
  the reply uses `inline`; a long recording, or a result you must keep,
  uses `file` (the auto directory `<process.cwd()>/asr/` when `out` is
  absent); `both` when you want the text inline and an archive on disk. The
  plugin never truncates the transcription; the caller owns the context-cost
  decision.
- When the error says `delivery is required`, or the schema rejects a
  `delivery` value that is not one of the three modes, pass
  `delivery: "inline"`, `"file"`, or `"both"`; the argument is required and
  has no default.
- When the error is `default provider "x" is not configured`, the
  configured `defaultProvider` names a route that does not exist; tell the
  user to set it to one of the configured route names, or to configure the
  missing route.
- When the error is `transcribe: out is not valid with delivery "inline"`,
  the call passed `out` with `delivery: "inline"`, which writes no file;
  drop `out`, or use `delivery: "file"` or `"both"` if a file is wanted.
- When a call fails listing several candidate models, pass one explicitly
  (or ask the user which one); an explicit id is sent verbatim and is not
  filtered.
- When the error is `transcribe: backend: HTTP <status>`, the backend
  answered a non-2xx status and the message carries a body clip; act on the
  clip when it names the cause (a rejected model, a credential refusal),
  retry once when it looks transient, otherwise report the reason to the
  user.
