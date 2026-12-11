# dsh-asr

dsh-asr gives your dsh agent a tool for turning audio into text: the agent
sends a local audio file to a speech-recognition service you configure, and
the service's answer is the transcription. The service only needs to speak
the OpenAI API, so you can point the plugin at whatever you already run or
subscribe to.

## What you can ask the agent to do

- Transcribe a local audio file into text.
- Write the transcription to a file instead of putting it in the reply.
- Produce subtitles (`srt`, `vtt`) or plain text instead of the default
  JSON.
- Use a specific model, or bias recognition with a language hint or a
  context prompt.
- Report which services are configured, whether they are reachable, and
  which entries of your configuration the plugin dropped (with the reason
  for each).

## What you get

The transcription comes back as text in the agent's reply, or as a file on
disk - ask the agent for either. When the result is a file and no location
is given, the plugin writes it to the `asr/` folder in the process working
directory (`<process.cwd()>/asr/`) with an automatic name; the agent tells
you the path.

A transcription call has no time limit by default. When a service is slow or
flaky, you can give it a request budget (`timeoutSec`, seconds) so the call
fails after a while instead of hanging.

## Installation

dsh-asr is an out-of-tree plugin for a dsh profile. Install it with the dsh
plugin command:

```sh
dsh plugin --profile <name> add dsh-asr
```

Configuration is layered: built-in defaults, the `ASR_*` environment
contract, a cordis patch file, a `dsh-asr` settings section (below). The
plugin creates no config or state files.

## Configuration

Name the speech-recognition service you want the agent to use. A service
entry has a `baseURL` - the OpenAI-API address of the service, including
the `/v1` prefix - and, when the service asks for a key, an `apiKeyEnv`
naming an environment variable that holds it. Name one service as the
default:

```yaml
dsh-asr:
  defaultProvider: local
  providers:
    local:
      baseURL: http://<host>:<port>/v1
    hosted:
      baseURL: https://api.example.com/v1
      apiKeyEnv: ASR_HOSTED_KEY
      displayName: Hosted ASR
      timeoutSec: 600
```

`timeoutSec` is a per-service request budget in seconds; 0 or leaving it
absent means no limit.

If you list a service's models in the settings, the plugin uses that list.
Without a list, it asks the service which models it has, and it shows only
the speech-recognition models, so a shared voice server does not offer its
text-to-speech models to the agent.

The `ASR_*` environment variables mirror the settings fields one to one:
`ASR_DEFAULT_PROVIDER`, and per service `<NAME>` the variables
`ASR_PROVIDER_<NAME>_BASEURL`, `ASR_PROVIDER_<NAME>_API`,
`ASR_PROVIDER_<NAME>_APIKEYENV`, `ASR_PROVIDER_<NAME>_HEADERS`,
`ASR_PROVIDER_<NAME>_MODELS`, `ASR_PROVIDER_<NAME>_DISPLAYNAME`, and
`ASR_PROVIDER_<NAME>_TIMEOUTSEC`. The `<NAME>` segment is the service name
uppercased, with `-` written as `_`. The `headers` value is a JSON object
string, the `models` value is a comma-separated list of model ids, and
`timeoutSec` is a number of seconds (0 means no limit). Env values are
static per process boot, so changing them requires a process recreate;
settings edits apply without a restart.

## Build

```sh
pnpm install
pnpm run build     # tsc -> lib/
pnpm run lint      # eslint src/ test/
pnpm run selftest  # in-process: HTTP stub + config matrix + delivery modes
```
