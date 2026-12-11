// dsh-asr tool: one asr tool with four verbs over OpenAI-compatible ASR
// backends.
//
//   transcribe  POST {baseURL}/audio/transcriptions (multipart file + model
//               + response_format, optional language/prompt/temperature/
//               translate); the result is delivered per the required
//               delivery argument (inline: the transcription in the result,
//               no file; file: the response written to a file, auto-named
//               under <cwd>/asr when out is absent; both: the file plus the
//               transcription in the result).
//   providers   local configuration report (routes, per-field provenance,
//               credential state); works in the dormant (unconfigured) state.
//   models      the route's model ids (declared, or discovered online and
//               reduced to the ASR task-filtered set).
//   status      reachability probe per route (ASR-filtered models listing +
//               server-root health; the health body is reported as-is: JSON
//               parsed back, plain text kept as a string).
import fs from 'node:fs'
import path from 'node:path'
import type { Stats } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { AsrConfig, AsrDeliveredConfig, AsrProviderProfile, ProbeStatus, TranscribeParams } from './types.js'
import { resolveConfig } from './config.js'
import { asrModelIds, listModels, listModelsRaw, probe, transcribe, AsrHttpError } from './client.js'
import { dshHomeFromEnv, errMsg, fileSafe, isPlainObject, clip } from './util.js'
import { resolveCredential } from './credentials.js'

/** The verb set of the asr tool. */
export const VERBS = ['transcribe', 'providers', 'models', 'status'] as const

/** The delivery modes of the transcribe verb (no default; the caller must pick). */
export const DELIVERIES = ['inline', 'file', 'both'] as const

/**
 * The auto-name extension of a response format (unknown formats ride as .txt).
 * @param format the response format value.
 * @returns the file extension without the dot.
 */
export function extForFormat(format: string): string {
  const byFormat: Record<string, string> = {
    json: 'json',
    verbose_json: 'json',
    text: 'txt',
    srt: 'srt',
    vtt: 'vtt',
  }
  return byFormat[format] ?? 'txt'
}

/** Type guard: is the value one of the delivery modes? */
function isDelivery(v: string): v is (typeof DELIVERIES)[number] {
  return (DELIVERIES as readonly string[]).includes(v)
}

/** The default transcribe output root: the process working directory + asr. */
export function defaultOutRoot(cwd: string): string {
  return path.join(cwd, 'asr')
}

/**
 * Resolve the transcribe output destination: an explicit out (a directory
 * when it ends with a path separator, a file path otherwise), else the auto
 * name <unixts>_<source-main-name>.<ext> under the default root.
 * @param out the explicit out argument (empty/undefined = auto directory).
 * @param sourceMain the source file main name (the basename without its last
 *   extension), used in the auto name.
 * @param ext the auto-name extension (from the response format).
 * @param cwd the process working directory (the auto root).
 * @returns the output file path (the parent directory is created on write).
 */
export function resolveOutPath(out: string | undefined, sourceMain: string, ext: string, cwd: string): string {
  const autoName = `${Math.floor(Date.now() / 1000)}_${fileSafe(sourceMain)}.${ext}`
  if (out === undefined || out.length === 0) return path.join(defaultOutRoot(cwd), autoName)
  // The trailing-separator marker must be read from the raw argument: path.resolve
  // strips it, which would leave the directory branch unreachable.
  const asDir = out.endsWith('/') || out.endsWith(path.sep)
  const p = path.resolve(cwd, out)
  if (asDir) return path.join(p, autoName)
  if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return path.join(p, autoName)
  return p
}

/** Resolve one provider route (explicit > default > sole > ask). */
function pickProvider(cfg: AsrConfig, argProvider: string | undefined): { profile?: AsrProviderProfile; error?: string } {
  const names = cfg.providers.map((p) => p.name)
  if (argProvider !== undefined && argProvider.trim().length > 0) {
    const n = argProvider.trim().toLowerCase().replace(/_/g, '-')
    const found = cfg.providers.find((p) => p.name === n)
    if (found === undefined) return { error: `unknown provider "${n}" (configured: ${names.join(', ')})` }
    return { profile: found }
  }
  if (cfg.defaultProvider !== null) {
    const found = cfg.providers.find((p) => p.name === cfg.defaultProvider)
    if (found === undefined) return { error: `default provider "${cfg.defaultProvider}" is not configured` }
    return { profile: found }
  }
  if (cfg.providers.length === 1) return { profile: cfg.providers[0] }
  if (cfg.providers.length > 1) {
    return { error: `multiple providers configured (${names.join(', ')}) and no default is set; pass the provider argument explicitly` }
  }
  return { error: 'ASR_NOT_CONFIGURED: no provider route is configured (see the dsh-asr README: ASR_* env or the dsh-asr: settings section)' }
}

/** One route entry of the providers result. */
function providerEntry(p: AsrProviderProfile, cfg: AsrConfig, dshHome: string, env: Record<string, string | undefined>) {
  let credential: string
  if (p.apiKeyEnv === null) credential = 'not-configured'
  else credential = resolveCredential(p.apiKeyEnv, dshHome, env) !== null ? 'ok' : 'missing'
  return {
    name: p.name,
    display_name: p.displayName,
    api: p.api,
    base_url: p.baseURL,
    models: p.models,
    is_default: cfg.defaultProvider === p.name,
    credential,
    fields: {
      api: p.sources.api,
      base_url: p.sources.baseURL,
      api_key_env: p.sources.apiKeyEnv,
      headers: p.sources.headers,
      models: p.sources.models,
      display_name: p.sources.displayName,
    },
  }
}

/**
 * Register the asr tool (four verbs over OpenAI-compatible ASR backends).
 * @param ctx cordis Context (the host must have loaded the dsh-tools service).
 * @param delivered the config snapshot delivered at plugin construction.
 * @param warn reporting hook (config drop warnings; logger-backed in production).
 * @returns framework effect disposer (unregisters the tool when the fiber is unloaded).
 */
export function registerTool(ctx: Context, delivered: AsrDeliveredConfig | undefined, warn: (msg: string) => void): () => void {
  const dshHome = dshHomeFromEnv(process.env)
  return ctx.tools.register(
    defineTool({
      name: 'asr',
      description:
        'Transcribe audio and query ASR backends through OpenAI-compatible endpoints. ' +
        'Providers are configured via the ASR_* env contract or a dsh-asr: section in the user settings ' +
        'document (a provider needs at least a base URL). ' +
        'transcribe takes a local audio file path and delivers the result per the required delivery ' +
        'argument (inline: the transcription in the result, no file written; file: the raw backend ' +
        'response body written to a file, the auto directory <process.cwd()>/asr/ when out is absent, ' +
        'and no transcription in the result; both: the file plus the transcription). ' +
        'providers lists the configured routes locally with per-field provenance and credential state, ' +
        'and carries a warnings key: the configuration entries dropped during resolution with their reasons ' +
        '(a route can be dropped while the remaining routes keep working, so the key is checked on every result). ' +
        'models lists route models (declared, or discovered online reduced to the ASR task-filtered set). ' +
        'status probes each route (model listing plus the server-root health body, reported as-is). ' +
        'The produced file stays on disk; delivering it is the agent\'s job.',
      parameters: {
        verb: { type: 'string', required: true, enum: VERBS, description: 'The verb to execute.' },
        file: {
          type: 'string',
          description:
            'Audio file to transcribe: a local file path (wav/mp3/m4a/aac/flac/ogg/opus/webm; any container the backend model understands). transcribe only.',
        },
        delivery: {
          type: 'string',
          enum: DELIVERIES,
          description:
            'Delivery of the transcribe result (transcribe: required, no default): inline = the transcription (json/text: the extracted text, other formats: the parsed or raw body) goes into the result and no file is written; file = the response is written to a file (out, or the auto directory <process.cwd()>/asr/ when out is absent) and the result carries only the file info; both = the file plus the transcription in the result. The transcription is never truncated by the plugin, so its size enters the model context as-is: long audio should use file.',
        },
        provider: {
          type: 'string',
          description:
            'Provider route name (see the providers verb). Absent: the configured default, or the sole route when exactly one is configured; otherwise the call asks for an explicit provider.',
        },
        model: {
          type: 'string',
          description:
            'Model id (transcribe). Absent: the route is used when it declares exactly one model, or exactly one ASR model is discovered online (after the ASR task filter); else the call reports the model list and asks for an explicit model. An explicit id is sent verbatim, unfiltered.',
        },
        response_format: {
          type: 'string',
          description:
            'Output format for transcribe (always sent, default: json). Known values: json, text, verbose_json, srt, vtt. The backend validates the value; unknown values surface the backend 4xx as-is.',
        },
        language: {
          type: 'string',
          description:
            'Language code for transcribe (optional passthrough; the backend auto-detects when absent). Verbatim: some backends accept it, others reject unknown codes; the backend error surfaces as-is.',
        },
        prompt: {
          type: 'string',
          description: 'Context prompt for transcribe (optional passthrough, verbatim).',
        },
        temperature: {
          type: 'number',
          description: 'Sampling temperature for transcribe (optional passthrough, verbatim).',
        },
        translate: {
          type: 'boolean',
          description: 'Translate-to-English mode for transcribe (optional passthrough, verbatim).',
        },
        out: {
          type: 'string',
          description:
            'Transcribe output location (delivery file or both only; passing it with delivery inline is a parameter error): a file path, or a directory (a trailing separator marks it as one; an existing directory counts) receiving the auto name <unixts>_<source-main-name>.<ext> (ext map: json/verbose_json -> .json, text -> .txt, srt -> .srt, vtt -> .vtt, unknown formats -> .txt). The written content is the raw backend response body; for the JSON formats it is the parsed object re-serialized pretty. Absent: the auto directory <process.cwd()>/asr/ with the same auto name.',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const verb = args?.verb
        if (verb === undefined) return `missing verb (${VERBS.join('/')})`
        if (!VERBS.includes(verb)) return `unknown verb: ${String(verb)}`

        const cfg = resolveConfig(delivered, process.env, dshHome, warn)
        const env = process.env
        const err = (message: string, extra: Record<string, unknown> = {}): string =>
          JSON.stringify({ error: message, ...extra })

        // providers works unconfigured (it reports the dormant state).
        if (verb === 'providers') {
          const doc = cfg.configured
            ? {
                configured: true,
                default: cfg.defaultProvider,
                default_source: cfg.defaultProviderSource,
                providers: cfg.providers.map((p) => providerEntry(p, cfg, dshHome, env)),
                warnings: cfg.warnings,
              }
            : { configured: false, default: null, providers: [], warnings: cfg.warnings }
          return JSON.stringify(doc)
        }
        if (!cfg.configured) return err('ASR_NOT_CONFIGURED', { hint: 'configure a provider via the ASR_* env contract or a dsh-asr: section in the user settings document', warnings: cfg.warnings })

        const provider = pickProvider(cfg, typeof args?.provider === 'string' ? args.provider : undefined)
        if (provider.profile === undefined) return err(provider.error ?? 'provider resolution failed', { warnings: cfg.warnings })
        const p = provider.profile

        if (verb === 'models') {
          const targets = typeof args?.provider === 'string' ? [p] : cfg.providers
          const out: Array<Record<string, unknown>> = []
          for (const t of targets) {
            if (t.models !== null) {
              out.push({ provider: t.name, source: 'config', models: t.models })
            } else {
              try {
                out.push({ provider: t.name, source: 'discovered', models: (await listModels(t, dshHome, env)).ids })
              } catch (e) {
                out.push({ provider: t.name, source: 'unavailable', error: errMsg(e) })
              }
            }
          }
          return JSON.stringify(targets.length === 1 ? out[0] : { providers: out })
        }

        if (verb === 'status') {
          const targets = typeof args?.provider === 'string' ? [p] : cfg.providers
          const out: ProbeStatus[] = []
          for (const t of targets) out.push(await probe(t, dshHome, env))
          return JSON.stringify(targets.length === 1 ? out[0] : { providers: out })
        }

        // verb === 'transcribe'
        const file = typeof args?.file === 'string' && args.file.trim().length > 0 ? args.file : ''
        if (file.length === 0) return err('transcribe: file is required (a non-empty local audio file path)')
        let st: Stats
        try {
          st = fs.statSync(file)
        } catch {
          return err(`transcribe: file not found: ${file}`)
        }
        if (st.isDirectory()) return err(`transcribe: path is a directory: ${file}`)
        if (st.size === 0) return err(`transcribe: file is empty: ${file}`)

        const deliveryRaw = typeof args?.delivery === 'string' ? args.delivery : ''
        if (deliveryRaw.length === 0) return err(`transcribe: delivery is required (${DELIVERIES.join('/')})`)
        if (!isDelivery(deliveryRaw)) {
          return err(`transcribe: unknown delivery "${deliveryRaw}" (${DELIVERIES.join('/')})`)
        }
        const delivery = deliveryRaw
        const outArg = typeof args?.out === 'string' ? args.out : undefined
        if (delivery === 'inline' && outArg !== undefined && outArg.trim().length > 0) {
          return err('transcribe: out is not valid with delivery "inline" (the result goes inline, no file is written)')
        }

        const format = typeof args?.response_format === 'string' && args.response_format.length > 0 ? args.response_format : 'json'

        // Model: explicit (sent verbatim, unfiltered), else the route's single
        // declared model, else the single ASR-filtered discovered model, else
        // ask for an explicit model.
        let model = typeof args?.model === 'string' && args.model.length > 0 ? args.model : undefined
        if (model === undefined) {
          if (p.models !== null) {
            if (p.models.length === 1) model = p.models[0]
            else return err(`provider "${p.name}" declares ${p.models.length} models (${p.models.join(', ')}); pass the model argument explicitly`)
          } else {
            try {
              const raw = await listModelsRaw(p, dshHome, env)
              const ids = asrModelIds(raw)
              if (ids.length === 1) model = ids[0]
              else if (ids.length === 0) {
                const rawIds = raw
                  .map((e) => (isPlainObject(e) && typeof e.id === 'string' ? e.id : ''))
                  .filter((s) => s.length > 0)
                return err(`transcribe: provider "${p.name}" exposes 0 ASR models after task filtering (discovered: ${rawIds.join(', ') || 'none'}); pass the model argument explicitly (the model argument is sent verbatim, unfiltered)`)
              } else {
                return err(`provider "${p.name}" exposes ${ids.length} ASR models (${ids.join(', ')}); pass the model argument explicitly`)
              }
            } catch (e) {
              return err(`provider "${p.name}" declares no model and discovery failed: ${errMsg(e)}`)
            }
          }
        }

        const params: TranscribeParams = { file, model, responseFormat: format }
        if (typeof args?.language === 'string' && args.language.length > 0) params.language = args.language
        if (typeof args?.prompt === 'string' && args.prompt.length > 0) params.prompt = args.prompt
        if (typeof args?.temperature === 'number') params.temperature = args.temperature
        if (typeof args?.translate === 'boolean') params.translate = args.translate
        const out =
          delivery === 'inline'
            ? null
            : resolveOutPath(
                outArg !== undefined && outArg.length > 0 ? outArg : undefined,
                fileSafe(path.basename(file, path.extname(file))),
                extForFormat(format),
                process.cwd(),
              )

        const t0 = Date.now()
        let doc: Record<string, unknown>
        try {
          const result = await transcribe(p, dshHome, env, params)
          const elapsedS = Math.round(((Date.now() - t0) / 1000) * 1000) / 1000
          doc = {
            provider: p.name,
            model,
            file,
            delivery,
            response_format: format,
            bytes: result.buf.byteLength,
            elapsed_s: elapsedS,
          }
          const rawText = result.buf.toString('utf8')
          if (format === 'json') {
            if (!isPlainObject(result.json)) {
              return err(`transcribe: backend response is not a JSON object (content-type: ${result.contentType ?? 'none'}; body snippet: ${clip(rawText, 200)})`)
            }
            if (typeof result.json.text !== 'string') {
              return err(`transcribe: backend JSON response has no text field (body snippet: ${clip(rawText, 200)})`)
            }
            if (delivery !== 'file') doc.text = result.json.text
          } else if (format === 'text') {
            if (delivery !== 'file') doc.text = rawText
          } else {
            if (delivery !== 'file') doc.result = result.json !== null ? result.json : rawText
          }
          if (out !== null) {
            const content =
              (format === 'json' || format === 'verbose_json') && result.json !== null ? JSON.stringify(result.json, null, 2) + '\n' : rawText
            fs.mkdirSync(path.dirname(out), { recursive: true })
            fs.writeFileSync(out, content)
            doc.out = out
            doc.out_bytes = Buffer.byteLength(content, 'utf8')
          }
        } catch (e) {
          const extra = { provider: p.name, model, file, response_format: format }
          if (e instanceof AsrHttpError) return err(`transcribe: backend: ${e.message}`, extra)
          return err(`transcribe failed: ${errMsg(e)}`, extra)
        }
        return JSON.stringify(doc)
      },
    }),
  )
}
