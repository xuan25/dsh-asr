// dsh-asr wire adapter: one OpenAI-compatible ASR endpoint family.
//
//   POST {baseURL}/audio/transcriptions   multipart (file, model,
//                                          response_format, optional
//                                          language/prompt/temperature/translate)
//   GET  {baseURL}/models                 model listing ({"data":[...]} or
//                                          bare array)
//   GET  {serverRoot}/health              liveness probe (server root: the
//                                          trailing /v1 of the baseURL is
//                                          stripped); any body is tolerated
//
// The baseURL carries the /v1 prefix (the LLM-provider base URL shape); the
// plugin appends /audio/transcriptions and /models below it, and addresses
// /health at the server root.
//
// The transcribe request is bounded by the provider's optional timeoutSec
// (seconds; absent or 0 = no bound): the plugin ships no request budget of
// its own, so no code path here is calibrated to any particular backend.
// The probes use a short generic bound (a reachability check must terminate).
import fs from 'node:fs'
import path from 'node:path'
import type { AsrProviderProfile, ModelsResult, ProbeStatus, TranscribeParams, TranscribeResult } from './types.js'
import { clip, errMsg, isPlainObject } from './util.js'
import { resolveCredential } from './credentials.js'

/** Probe (models/health) request timeout: a generic reachability bound. */
export const PROBE_TIMEOUT_MS = 15_000

/**
 * A non-2xx backend response: the status code plus a body snippet.
 * The message carries the backend text so the caller can surface it as-is.
 */
export class AsrHttpError extends Error {
  readonly status: number
  constructor(status: number, body: string) {
    super(`HTTP ${status}: ${clip(body, 400)}`)
    this.name = 'AsrHttpError'
    this.status = status
  }
}

/** The headers of an outbound request (after credential + profile merge). */
interface OutHeaders {
  [key: string]: string
}

/**
 * Build the outbound header set: the profile headers first, then the
 * credential-derived Authorization (an explicit Authorization header in the
 * profile wins over the credential reference).
 * @param profile the resolved provider.
 * @param dshHome the DSH home (credential file lookup).
 * @param env the env record (credential lookup).
 * @param requireCredential whether the call would be meaningless without the
 *   key (transcribe with an apiKeyEnv reference); when false, an unresolved
 *   reference degrades to the profile headers only.
 * @returns the merged header map.
 */
function buildHeaders(profile: AsrProviderProfile, dshHome: string, env: Record<string, string | undefined>, requireCredential: boolean): OutHeaders {
  const headers: OutHeaders = {}
  for (const [k, v] of Object.entries(profile.headers)) headers[k] = v
  if (profile.apiKeyEnv !== null) {
    const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')
    if (!hasAuth) {
      const value = resolveCredential(profile.apiKeyEnv, dshHome, env)
      if (value === null) {
        if (requireCredential) {
          throw new Error(`credential missing: environment variable "${profile.apiKeyEnv}" is not set (provider ${profile.name}); set it in the environment or in ${dshHome}/.credentials.yaml`)
        }
      } else {
        headers['Authorization'] = `Bearer ${value}`
      }
    }
  }
  return headers
}

/**
 * The multipart file-part Content-Type by file extension (the backends accept
 * any audio container the whisper-class model understands; unknown
 * extensions ride as application/octet-stream).
 * @param file the audio file path.
 * @returns the media type of the file part.
 */
export function audioContentTypeFor(file: string): string {
  const ext = path.extname(file).toLowerCase().replace(/^\./, '')
  const byExt: Record<string, string> = {
    wav: 'audio/wav',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    flac: 'audio/flac',
    ogg: 'audio/ogg',
    opus: 'audio/opus',
    webm: 'audio/webm',
  }
  return byExt[ext] ?? 'application/octet-stream'
}

/**
 * One transcribe exchange: POST multipart to {baseURL}/audio/transcriptions.
 * Parts, in order: file (raw bytes, Content-Type by extension), model,
 * response_format (always sent), then the optional passthrough parts
 * language, prompt, temperature, translate (omitted when absent).
 * The response body is always read raw; JSON bodies are additionally parsed
 * best-effort (json is null when the body is not parseable JSON).
 * @param profile the resolved provider (its timeoutSec bounds the request;
 *   absent or 0 = no bound).
 * @param dshHome the DSH home (credential file lookup).
 * @param env the env record (credential lookup).
 * @param params the call parameters.
 * @returns the parsed JSON (best-effort), the raw buffer, the content type.
 */
export async function transcribe(
  profile: AsrProviderProfile,
  dshHome: string,
  env: Record<string, string | undefined>,
  params: TranscribeParams,
): Promise<TranscribeResult> {
  const fileBuf = fs.readFileSync(params.file)
  const fd = new FormData()
  fd.append('file', new Blob([fileBuf], { type: audioContentTypeFor(params.file) }), path.basename(params.file))
  fd.append('model', params.model)
  fd.append('response_format', params.responseFormat)
  if (params.language !== undefined) fd.append('language', params.language)
  if (params.prompt !== undefined) fd.append('prompt', params.prompt)
  if (params.temperature !== undefined) fd.append('temperature', String(params.temperature))
  if (params.translate !== undefined) fd.append('translate', String(params.translate))

  const headers = buildHeaders(profile, dshHome, env, true)
  const url = profile.baseURL.replace(/\/+$/, '') + '/audio/transcriptions'
  const budgetMs =
    profile.timeoutSec !== null && profile.timeoutSec > 0 ? Math.round(profile.timeoutSec * 1000) : null
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: fd,
      signal: budgetMs !== null ? AbortSignal.timeout(budgetMs) : undefined,
    })
  } catch (err) {
    throw new Error(`request failed: POST ${url} -> ${clip(errMsg(err), 200)}`)
  }
  if (!res.ok) {
    let text = ''
    try {
      text = await res.text()
    } catch {
      text = '(body unreadable)'
    }
    throw new AsrHttpError(res.status, text)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  const text = buf.toString('utf8')
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    // not JSON (the text/srt/vtt response forms): the raw text is the body
  }
  return { json, buf, contentType: res.headers.get('content-type') }
}

/**
 * The server root: the baseURL with a trailing /v1 stripped (root-level
 * endpoints such as /health live there).
 * @param baseURL the provider base URL.
 * @returns the server root URL.
 */
export function serverRoot(baseURL: string): string {
  return baseURL.replace(/\/+$/, '').replace(/\/v1$/, '')
}

/**
 * Extract the list payload from a listing response body: the {"data":[...]}
 * envelope, a {"voices":[...]}-style named envelope, or a bare array.
 * @param body the parsed JSON body.
 * @returns the list entries (possibly empty; unknown shapes yield empty).
 */
export function extractList(body: unknown): unknown[] {
  if (Array.isArray(body)) return body
  if (isPlainObject(body)) {
    if (Array.isArray(body.data)) return body.data as unknown[]
    if (Array.isArray(body.voices)) return body.voices as unknown[]
  }
  return []
}

/**
 * The id of a model list entry (objects with a string id field).
 * @param entry the list entry.
 * @returns the id, or '' for malformed entries.
 */
function entryId(entry: unknown): string {
  return isPlainObject(entry) && typeof entry.id === 'string' ? entry.id : ''
}

/**
 * Fetch the raw model listing: GET {baseURL}/models.
 * @param profile the resolved provider.
 * @param dshHome the DSH home (credential file lookup).
 * @param env the env record (credential lookup).
 * @returns the raw list entries (objects; extra fields such as task pass through).
 */
export async function listModelsRaw(profile: AsrProviderProfile, dshHome: string, env: Record<string, string | undefined>): Promise<unknown[]> {
  const headers = buildHeaders(profile, dshHome, env, false)
  const url = profile.baseURL.replace(/\/+$/, '') + '/models'
  let res: Response
  try {
    res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
  } catch (err) {
    throw new Error(`request failed: GET ${url} -> ${clip(errMsg(err), 200)}`)
  }
  if (!res.ok) {
    let text = ''
    try {
      text = await res.text()
    } catch {
      text = '(body unreadable)'
    }
    throw new AsrHttpError(res.status, text)
  }
  const text = await res.text()
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return []
  }
  return extractList(body)
}

/** The ASR task label of the OpenAI models listing. */
const ASR_TASK = 'automatic-speech-recognition'

/**
 * The per-element ASR task filter: entries carrying a task field that is not
 * automatic-speech-recognition are excluded (e.g. TTS models on a shared
 * voice server); entries without a task field are kept (tolerating backends
 * with incomplete labeling, so a mixed listing does not kill an unlabeled
 * ASR model).
 * @param entries the raw model list entries.
 * @returns the entries that are (or may be) ASR models.
 */
export function filterAsrModels(entries: unknown[]): unknown[] {
  return entries.filter((entry) => {
    if (!isPlainObject(entry)) return true
    const task = entry.task
    if (typeof task !== 'string') return true
    return task === ASR_TASK
  })
}

/**
 * The ASR-filtered model ids of a raw listing (malformed entries skipped).
 * @param entries the raw model list entries.
 * @returns the ids.
 */
export function asrModelIds(entries: unknown[]): string[] {
  return filterAsrModels(entries)
    .map((entry) => entryId(entry))
    .filter((id) => id.length > 0)
}

/**
 * List the models of one route: the declared list when the route declares
 * models (sent as-is, unfiltered), otherwise the online discovery through
 * GET {baseURL}/models reduced to the ASR-filtered ids.
 * @param profile the resolved provider.
 * @param dshHome the DSH home (credential file lookup).
 * @param env the env record (credential lookup).
 * @returns the model ids plus the listing source.
 */
export async function listModels(profile: AsrProviderProfile, dshHome: string, env: Record<string, string | undefined>): Promise<ModelsResult> {
  if (profile.models !== null) return { ids: profile.models, source: 'config' }
  const raw = await listModelsRaw(profile, dshHome, env)
  return { ids: asrModelIds(raw), source: 'discovered' }
}

/**
 * Probe one route: the ASR-filtered model listing at the base URL plus a
 * liveness check
 * at {serverRoot}/health. The health exchange reads the body as text: JSON
 * payloads are parsed back to objects, plain-text payloads (backends answer
 * "OK" without a content type) are reported as strings. A
 * missing or failed health endpoint is tolerated (the key stays absent);
 * the models listing decides reachability.
 * @param profile the resolved provider.
 * @param dshHome the DSH home (credential file lookup).
 * @param env the env record (credential lookup).
 * @returns the probe result (never throws).
 */
export async function probe(profile: AsrProviderProfile, dshHome: string, env: Record<string, string | undefined>): Promise<ProbeStatus> {
  let models: string[] | null = null
  let errText: string | undefined
  try {
    const raw = await listModelsRaw(profile, dshHome, env)
    models = asrModelIds(raw)
  } catch (e) {
    errText = errMsg(e)
  }
  let health: unknown
  if (errText === undefined) {
    const headers = buildHeaders(profile, dshHome, env, false)
    const url = serverRoot(profile.baseURL) + '/health'
    try {
      const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
      if (res.ok) {
        const text = await res.text()
        try {
          health = JSON.parse(text)
        } catch {
          health = text
        }
      }
    } catch {
      // a health failure is tolerated (liveness is the models listing)
    }
  }
  if (errText !== undefined) return { provider: profile.name, reachable: false, models: null, error: errText }
  const result: ProbeStatus = { provider: profile.name, reachable: true, models }
  if (health !== undefined) result.health = health
  return result
}
