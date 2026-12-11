// dsh-asr selftest: in-process verification of the shipped plugin.
//   - config resolution: the env contract, the delivered config layer, the live
//     settings section, the precedence chain, drop rules, provenance
//   - credential resolution (process env, managed credentials file)
//   - the HTTP adapter against an in-process stub (multipart request shapes,
//     error shapes, the ASR task filter on discovery, probes, health forms)
//   - the asr tool behavior through a fake cordis context (verb matrix,
//     provider/model resolution, delivery modes, output placement)
//   - the plugin entry point (class wiring, the bundled skill, the delivered
//     config schema)
//   - shipped-file gates: manifest sanity, strict ASCII (including the skill
//     tree)
// Run: pnpm run selftest   (after pnpm run build)
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DshAsrPlugin,
  DELIVERIES,
  asrModelIds,
  audioContentTypeFor,
  extractList,
  filterAsrModels,
  listModels,
  listModelsRaw,
  probe,
  readCredentialsFile,
  registerTool,
  resolveConfig,
  resolveCredential,
  resolveOutPath,
  serverRoot,
  transcribe,
  AsrHttpError,
  VERBS,
} from '../lib/index.js'

const PKG = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const ASR_TEST_KEY_NAME = 'ASR_TEST_KEY'
const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u00b5\u2018\u2019\u201c\u201d\u2013\u2014\u2026\u00a0]/

let passed = 0
const failures = []
function ok(name, cond) {
  if (cond) passed++
  else failures.push(name)
}
function eq(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) passed++
  else failures.push(`${label}: expected ${e}, got ${a}`)
}

// -- fixtures -----------------------------------------------------------------

/** A small well-formed RIFF/WAVE payload (content is opaque to the backend). */
function makeWav({ sampleRate = 24000, samples = 480 } = {}) {
  const data = Buffer.alloc(samples * 2)
  const bps = sampleRate * 2
  const fmt = Buffer.alloc(16)
  fmt.writeUInt16LE(1, 0) // PCM
  fmt.writeUInt16LE(1, 2)
  fmt.writeUInt32LE(sampleRate, 4)
  fmt.writeUInt32LE(bps, 8)
  fmt.writeUInt16LE(2, 12)
  fmt.writeUInt16LE(16, 14)
  const headerSize = 4 + 4 + 8 + 16 + 8 + data.length
  const riff = Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.alloc(4),
    Buffer.from('WAVE', 'ascii'),
    Buffer.from('fmt ', 'ascii'),
    Buffer.alloc(4),
    fmt,
    Buffer.from('data', 'ascii'),
    Buffer.alloc(4),
    data,
  ])
  riff.writeUInt32LE(headerSize, 4)
  riff.writeUInt32LE(16, 16)
  riff.writeUInt32LE(data.length, 40)
  return riff
}

const AUDIO_WAV = makeWav()
const AUDIO_M4A = Buffer.from('m4a-like-payload', 'ascii')
const GARBAGE_FILE = Buffer.from('definitely not audio', 'ascii')

const EMPTY_ENV = {}
const WARN_SINK = (collect) => (msg) => {
  if (collect !== null) collect.push(msg)
}

/** Temp DSH home helper (empty by default; callers add settings/credentials). */
function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-asr-selftest-'))
}

// -- config resolution --------------------------------------------------------

{
  const home = makeHome()
  const env = {
    ASR_DEFAULT_PROVIDER: 'kokoro-local',
    ASR_PROVIDER_KOKORO_LOCAL_BASEURL: 'http://a:1/v1',
    ASR_PROVIDER_KOKORO_LOCAL_APIKEYENV: 'K1',
    ASR_PROVIDER_KOKORO_LOCAL_MODELS: 'm1, m2',
    ASR_PROVIDER_KOKORO_LOCAL_HEADERS: '{"Authorization":"Bearer not-needed","X-Extra":"1"}',
    ASR_PROVIDER_KOKORO_LOCAL_DISPLAYNAME: 'Local',
    ASR_PROVIDER_KOKORO_LOCAL_TIMEOUTSEC: '120',
  }
  const warns = []
  const cfg = resolveConfig(undefined, env, home, WARN_SINK(warns))
  ok('config(env): one provider survives', cfg.configured && cfg.providers.length === 1)
  const p = cfg.providers[0]
  eq('config(env): name normalized', p.name, 'kokoro-local')
  eq('config(env): baseURL from env', p.baseURL, 'http://a:1/v1')
  eq('config(env): models split+trimmed', p.models, ['m1', 'm2'])
  eq('config(env): headers parsed', p.headers, { Authorization: 'Bearer not-needed', 'X-Extra': '1' })
  eq('config(env): apiKeyEnv', p.apiKeyEnv, 'K1')
  eq('config(env): displayName', p.displayName, 'Local')
  eq('config(env): timeoutSec from env', p.timeoutSec, 120)
  eq('config(env): api default', p.api, 'openai-compatible')
  eq('config(env): sources', p.sources, {
    api: 'default',
    baseURL: 'env',
    apiKeyEnv: 'env',
    headers: 'env',
    models: 'env',
    displayName: 'env',
    timeoutSec: 'env',
  })
  eq('config(env): default provider', cfg.defaultProvider, 'kokoro-local')
  eq('config(env): default source', cfg.defaultProviderSource, 'env')
  eq('config(env): no warnings', warns, [])

  // delivered-only layer
  const warns2 = []
  const cfg2 = resolveConfig({ defaultProvider: 'p1', providers: { p1: { baseURL: 'http://b', apiKeyEnv: 'K2' } } }, EMPTY_ENV, home, WARN_SINK(warns2))
  eq('config(cordis): one provider', cfg2.providers.length, 1)
  eq('config(cordis): api default', cfg2.providers[0].api, 'openai-compatible')
  eq('config(cordis): baseURL source', cfg2.providers[0].sources.baseURL, 'cordis')
  eq('config(cordis): apiKeyEnv source', cfg2.providers[0].sources.apiKeyEnv, 'cordis')
  eq('config(cordis): models absent', cfg2.providers[0].models, null)
  eq('config(cordis): models source', cfg2.providers[0].sources.models, 'default')
  eq('config(cordis): default', cfg2.defaultProvider, 'p1')
  eq('config(cordis): default source', cfg2.defaultProviderSource, 'cordis')
  eq('config(cordis): no warnings', warns2, [])

  // merge across layers (env + cordis spell the same provider differently)
  const warns3 = []
  const cfg3 = resolveConfig(
    { providers: { 'kokoro-local': { apiKeyEnv: 'K2', models: ['only'] } } },
    { ASR_PROVIDER_KOKORO_LOCAL_BASEURL: 'http://a:1/v1' },
    home,
    WARN_SINK(warns3),
  )
  eq('config(merge): single merged provider', cfg3.providers.length, 1)
  eq('config(merge): env baseURL', cfg3.providers[0].sources.baseURL, 'env')
  eq('config(merge): cordis apiKeyEnv', cfg3.providers[0].apiKeyEnv, 'K2')
  eq('config(merge): cordis models', cfg3.providers[0].models, ['only'])
  eq('config(merge): no warnings', warns3, [])

  // settings layer beats cordis and env
  const home4 = makeHome()
  fs.writeFileSync(
    path.join(home4, 'settings.yaml'),
    [
      'other: 1',
      'dsh-asr:',
      '  defaultProvider: kokoro-local',
      '  providers:',
      '    kokoro-local:',
      '      baseURL: http://settings:2/v1',
      '      displayName: Settings Name',
      '',
    ].join('\n'),
  )
  const warns4 = []
  const cfg4 = resolveConfig(
    { providers: { 'kokoro-local': { baseURL: 'http://cordis:1/v1', apiKeyEnv: 'K' } } },
    { ASR_PROVIDER_KOKORO_LOCAL_BASEURL: 'http://env:1/v1' },
    home4,
    WARN_SINK(warns4),
  )
  eq('config(settings): settings baseURL wins', cfg4.providers[0].baseURL, 'http://settings:2/v1')
  eq('config(settings): source settings', cfg4.providers[0].sources.baseURL, 'settings')
  eq('config(settings): displayName wins', cfg4.providers[0].displayName, 'Settings Name')
  eq('config(settings): apiKeyEnv falls through to cordis', cfg4.providers[0].apiKeyEnv, 'K')
  eq('config(settings): default from settings', cfg4.defaultProviderSource, 'settings')
  eq('config(settings): no warnings', warns4, [])

  // a settings file without the section leaves the other layers untouched
  const home5 = makeHome()
  fs.writeFileSync(path.join(home5, 'settings.yaml'), 'other: 1\n')
  const cfg5 = resolveConfig({ providers: { p1: { baseURL: 'http://b' } } }, EMPTY_ENV, home5, WARN_SINK(null))
  eq('config(settings absent): cordis source kept', cfg5.providers[0].sources.baseURL, 'cordis')

  // a malformed settings file is ignored with a warning
  const home6 = makeHome()
  fs.writeFileSync(path.join(home6, 'settings.yaml'), '{{{ not yaml\n')
  const warns6 = []
  const cfg6 = resolveConfig({ providers: { p1: { baseURL: 'http://b' } } }, EMPTY_ENV, home6, WARN_SINK(warns6))
  eq('config(settings malformed): cordis source kept', cfg6.providers[0].sources.baseURL, 'cordis')
  ok('config(settings malformed): one warning', warns6.length === 1 && warns6[0].includes('could not parse'))

  // drop rules
  const warns7 = []
  const cfg7 = resolveConfig(
    { providers: { nobase: {}, grpc: { baseURL: 'http://g', api: 'grpc' }, good: { baseURL: 'http://g' } }, defaultProvider: 'nobase' },
    EMPTY_ENV,
    home,
    WARN_SINK(warns7),
  )
  eq('config(drop): only the good provider survives', cfg7.providers.map((p) => p.name), ['good'])
  ok('config(drop): three warnings (no baseURL, unknown api, stale default)', warns7.length === 3)
  eq('config(drop): default to a dropped provider is ignored', cfg7.defaultProvider, null)
  eq('config(drop): warnings mirror the log hook', cfg7.warnings, warns7)

  const warns8 = []
  const cfg8 = resolveConfig({ defaultProvider: '9bad' }, { ASR_PROVIDER_A_BASEURL: 'http://a' }, home, WARN_SINK(warns8))
  eq('config(drop): invalid default name is ignored', cfg8.defaultProvider, null)
  ok('config(drop): invalid name warning', warns8.length === 1 && warns8[0].includes('not a valid name'))

  // timeoutSec: explicit zero via settings is kept (0 = no bound), cordis
  // beats env, a non-numeric env value drops the field with a warning
  const homeT1 = makeHome()
  fs.writeFileSync(path.join(homeT1, 'settings.yaml'), ['dsh-asr:', '  providers:', '    p1:', '      baseURL: http://t:1/v1', '      timeoutSec: 0', ''].join('\n'))
  const cfgT1 = resolveConfig(undefined, EMPTY_ENV, homeT1, WARN_SINK(null))
  eq('config(timeoutSec): explicit zero kept (no bound)', cfgT1.providers[0].timeoutSec, 0)
  eq('config(timeoutSec): zero source settings', cfgT1.providers[0].sources.timeoutSec, 'settings')
  const cfgT2 = resolveConfig(
    { providers: { p1: { baseURL: 'http://t', timeoutSec: 30 } } },
    { ASR_PROVIDER_P1_TIMEOUTSEC: '10' },
    home,
    WARN_SINK(null),
  )
  eq('config(timeoutSec): cordis beats env', cfgT2.providers[0].timeoutSec, 30)
  eq('config(timeoutSec): source cordis', cfgT2.providers[0].sources.timeoutSec, 'cordis')
  const warnsT = []
  const cfgT3 = resolveConfig(undefined, { ASR_PROVIDER_P1_BASEURL: 'http://t', ASR_PROVIDER_P1_TIMEOUTSEC: 'abc' }, home, WARN_SINK(warnsT))
  eq('config(timeoutSec): non-numeric env value dropped', cfgT3.providers[0].timeoutSec, null)
  eq('config(timeoutSec): dropped value reports default', cfgT3.providers[0].sources.timeoutSec, 'default')
  ok('config(timeoutSec): drop warning', warnsT.length === 1 && warnsT[0].includes('timeoutSec'))

  // provider names that fail the name contract are dropped (env and settings layers)
  const warnsA = []
  const cfgA = resolveConfig(undefined, { ASR_PROVIDER_9LIVES_BASEURL: 'http://x' }, home, WARN_SINK(warnsA))
  eq('config(name): digit-leading env name dropped', cfgA.providers.length, 0)
  ok('config(name): drop warning', warnsA.length === 1 && warnsA[0].includes('not a valid name'))
  const homeB = makeHome()
  fs.writeFileSync(
    path.join(homeB, 'settings.yaml'),
    ['dsh-asr:', '  providers:', '    9bad:', '      baseURL: http://x', '    good:', '      baseURL: http://y', ''].join('\n'),
  )
  const warnsB = []
  const cfgB = resolveConfig(undefined, EMPTY_ENV, homeB, WARN_SINK(warnsB))
  eq('config(name): invalid settings name dropped', cfgB.providers.map((p) => p.name), ['good'])
  ok('config(name): one drop warning', warnsB.length === 1)
  fs.rmSync(homeB, { recursive: true, force: true })

  // unparseable env headers drop the field, keep the provider
  const warns9 = []
  const cfg9 = resolveConfig(
    undefined,
    { ASR_PROVIDER_A_BASEURL: 'http://a', ASR_PROVIDER_A_HEADERS: 'not json' },
    home,
    WARN_SINK(warns9),
  )
  eq('config(headers): provider survives', cfg9.providers.length, 1)
  eq('config(headers): field dropped to default', cfg9.providers[0].sources.headers, 'default')
  eq('config(headers): empty headers', cfg9.providers[0].headers, {})
  ok('config(headers): one warning', warns9.length === 1)
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(home4, { recursive: true, force: true })
  fs.rmSync(home5, { recursive: true, force: true })
  fs.rmSync(home6, { recursive: true, force: true })
}

// -- credentials --------------------------------------------------------------

{
  const home = makeHome()
  fs.writeFileSync(path.join(home, '.credentials.yaml'), 'ASR_FILE_KEY: fileval\nEMPTY_KEY: ""\n')
  const file = readCredentialsFile(home)
  eq('cred: file mapping', file, { ASR_FILE_KEY: 'fileval', EMPTY_KEY: '' })
  eq('cred: env wins', resolveCredential('ASR_FILE_KEY', home, { ASR_FILE_KEY: 'envval' }), 'envval')
  eq('cred: file fallback', resolveCredential('ASR_FILE_KEY', home, {}), 'fileval')
  eq('cred: empty value is null', resolveCredential('EMPTY_KEY', home, {}), null)
  eq('cred: missing reference is null', resolveCredential('NOPE', home, {}), null)
  eq('cred: missing file is null', readCredentialsFile(path.join(home, 'nope')), null)
  fs.rmSync(home, { recursive: true, force: true })
}

// -- the ASR task filter (pure) -----------------------------------------------

{
  const asr = { id: 'whisper', task: 'automatic-speech-recognition' }
  const tts = { id: 'kokoro-v1', task: 'text-to-speech' }
  const unlabeled = { id: 'm1' }
  eq('filter(mixed): only ASR entries kept', filterAsrModels([asr, tts, unlabeled]).map((e) => e.id), ['whisper', 'm1'])
  eq('filter(all ASR): all kept', filterAsrModels([asr, { id: 'w2', task: 'automatic-speech-recognition' }]).length, 2)
  eq('filter(tts-only): empty', filterAsrModels([tts]), [])
  eq('filter(malformed): kept (no id)', filterAsrModels(['junk', 1]).length, 2)
  eq('ids(mixed): asr + unlabeled ids', asrModelIds([asr, tts, unlabeled]), ['whisper', 'm1'])
  eq('ids(tts-only): empty', asrModelIds([tts]), [])
  eq('ext map: wav', audioContentTypeFor('a.wav'), 'audio/wav')
  eq('ext map: mp3', audioContentTypeFor('A.MP3'), 'audio/mpeg')
  eq('ext map: m4a', audioContentTypeFor('a.m4a'), 'audio/mp4')
  eq('ext map: ogg', audioContentTypeFor('a.ogg'), 'audio/ogg')
  eq('ext map: opus', audioContentTypeFor('a.opus'), 'audio/opus')
  eq('ext map: unknown rides octet-stream', audioContentTypeFor('a.xyz'), 'application/octet-stream')
  eq('ext map: extensionless rides octet-stream', audioContentTypeFor('a'), 'application/octet-stream')
}

// -- HTTP adapter against the in-process stub ---------------------------------

const behaviors = { transcribe: 'json', models: 'single', health: 'ok' }
let lastTranscribe = null

/** Parse a multipart/form-data body into a name-keyed part map. */
function parseMultipart(headers, body) {
  const ct = headers['content-type'] ?? ''
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct)
  const boundary = (m?.[1] ?? m?.[2] ?? '').trim()
  const out = { boundary: boundary === '' ? null : boundary, parts: {} }
  if (out.boundary === null) return out
  const delim = Buffer.from(`--${boundary}`)
  const starts = []
  let cursor = 0
  for (;;) {
    const i = body.indexOf(delim, cursor)
    if (i === -1) break
    starts.push(i)
    cursor = i + 1
  }
  for (let k = 0; k < starts.length - 1; k++) {
    const seg = body.slice(starts[k] + delim.length, starts[k + 1])
    const headerEnd = seg.indexOf('\r\n\r\n')
    if (headerEnd === -1) continue
    let data = seg.slice(headerEnd + 4)
    if (data.length > 2 && data[data.length - 2] === 13 && data[data.length - 1] === 10) data = data.slice(0, -2)
    const partHeaders = {}
    for (const line of seg.slice(0, headerEnd).toString('utf8').split('\r\n')) {
      const idx = line.indexOf(':')
      if (idx === -1) continue
      partHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
    }
    const disp = partHeaders['content-disposition'] ?? ''
    const nameM = /name="([^"]*)"/.exec(disp)
    if (nameM === null) continue
    const fileM = /filename="([^"]*)"/.exec(disp)
    out.parts[nameM[1]] = { filename: fileM?.[1] ?? null, contentType: partHeaders['content-type'] ?? null, data }
  }
  return out
}

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    const url = req.url ?? '/'
    if (req.method === 'POST' && url === '/v1/audio/transcriptions') {
      lastTranscribe = { headers: req.headers, ...parseMultipart(req.headers, body) }
      const send = (code, head, data) => {
        res.writeHead(code, head)
        res.end(data)
      }
      if (behaviors.transcribe === '400') {
        send(400, { 'content-type': 'application/json' }, JSON.stringify({ detail: "model 'zz' was not found" }))
        return
      }
      if (behaviors.transcribe === 'text') {
        send(200, { 'content-type': 'text/plain' }, 'hello from asr\n')
        return
      }
      if (behaviors.transcribe === 'verbose_json') {
        send(200, { 'content-type': 'application/json' }, JSON.stringify({ text: 'verbose body', segments: [{ id: 0, text: 'verbose' }], language: 'en', duration: 1.25 }))
        return
      }
      if (behaviors.transcribe === 'srt') {
        send(200, { 'content-type': 'text/plain' }, '1\n00:00:00,000 --> 00:00:01,000\nhello\n')
        return
      }
      if (behaviors.transcribe === 'vtt') {
        send(200, { 'content-type': 'text/vtt' }, 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nhello\n')
        return
      }
      if (behaviors.transcribe === 'slow') {
        setTimeout(() => {
          send(200, { 'content-type': 'application/json' }, JSON.stringify({ text: 'slow answer', duration: 9.9 }))
        }, 300)
        return
      }
      if (behaviors.transcribe === 'jsonarray') {
        send(200, { 'content-type': 'application/json' }, '[1, 2]')
        return
      }
      send(200, { 'content-type': 'application/json' }, JSON.stringify({ text: 'hello world', duration: 1.5 }))
      return
    }
    if (req.method === 'GET' && url === '/v1/models') {
      if (behaviors.models === '404') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      const asr = { id: 'whisper', task: 'automatic-speech-recognition' }
      const tts = { id: 'kokoro-v1', task: 'text-to-speech' }
      const asr2 = { id: 'whisper-v2', task: 'automatic-speech-recognition' }
      res.writeHead(200, { 'content-type': 'application/json' })
      if (behaviors.models === 'mixed') res.end(JSON.stringify({ data: [asr, tts, asr2] }))
      else if (behaviors.models === 'mixed-single') res.end(JSON.stringify({ data: [asr, tts] }))
      else if (behaviors.models === 'tts-only') res.end(JSON.stringify({ data: [tts, { id: 'kokoro-v2', task: 'text-to-speech' }] }))
      else if (behaviors.models === 'all-task') res.end(JSON.stringify({ data: [asr, asr2] }))
      else if (behaviors.models === 'no-task') res.end(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }))
      else if (behaviors.models === 'bare') res.end(JSON.stringify([asr, tts]))
      else res.end(JSON.stringify({ data: [asr] }))
      return
    }
    if (req.method === 'GET' && url === '/health') {
      if (behaviors.health === '404') {
        res.writeHead(404)
        res.end('')
        return
      }
      if (behaviors.health === 'json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: 'ok' }))
        return
      }
      // the plain-text form (no content type)
      res.writeHead(200)
      res.end('OK')
      return
    }
    res.writeHead(404)
    res.end('no route')
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
// baseURL includes the /v1 prefix (the LLM-provider base URL shape); the
// root-level /health endpoint is addressed at the server root (trailing /v1
// stripped), matching the routes above.
const BASE = `http://127.0.0.1:${server.address().port}/v1`

function makeProfile(over = {}) {
  return {
    name: 'stub',
    displayName: 'stub',
    api: 'openai-compatible',
    baseURL: BASE,
    apiKeyEnv: ASR_TEST_KEY_NAME,
    headers: {},
    models: null,
    timeoutSec: null,
    sources: { api: 'default', baseURL: 'default', apiKeyEnv: 'default', headers: 'default', models: 'default', displayName: 'default', timeoutSec: 'default' },
    ...over,
  }
}
const CLIENT_ENV = { [ASR_TEST_KEY_NAME]: 'testkey' }

{
  // transcribe happy path: multipart parts, credential header, file bytes
  const wav = makeHome()
  fs.writeFileSync(path.join(wav, 'a.wav'), AUDIO_WAV)
  const r = await transcribe(makeProfile(), '/nonexistent', CLIENT_ENV, { file: path.join(wav, 'a.wav'), model: 'm', responseFormat: 'json' })
  eq('client(transcribe): model part', lastTranscribe.parts.model.data.toString('utf8'), 'm')
  eq('client(transcribe): response_format part', lastTranscribe.parts.response_format.data.toString('utf8'), 'json')
  eq('client(transcribe): no passthrough parts', [lastTranscribe.parts.language, lastTranscribe.parts.prompt, lastTranscribe.parts.temperature, lastTranscribe.parts.translate], [undefined, undefined, undefined, undefined])
  eq('client(transcribe): file bytes verbatim', lastTranscribe.parts.file.data, AUDIO_WAV)
  eq('client(transcribe): file part name', lastTranscribe.parts.file.filename, 'a.wav')
  eq('client(transcribe): file part content-type', lastTranscribe.parts.file.contentType, 'audio/wav')
  eq('client(transcribe): credential header', lastTranscribe.headers.authorization, 'Bearer testkey')
  ok('client(transcribe): multipart content type', String(lastTranscribe.headers['content-type']).startsWith('multipart/form-data'))
  ok('client(transcribe): json parsed', r.json !== null && r.json.text === 'hello world')
  eq('client(transcribe): content type', r.contentType, 'application/json')

  // passthrough parts ride only when set
  await transcribe(makeProfile(), '/nonexistent', CLIENT_ENV, { file: path.join(wav, 'a.wav'), model: 'm', responseFormat: 'json', language: 'zh', prompt: 'ctx', temperature: 0.7, translate: true })
  eq('client(transcribe): passthrough language', lastTranscribe.parts.language.data.toString('utf8'), 'zh')
  eq('client(transcribe): passthrough prompt', lastTranscribe.parts.prompt.data.toString('utf8'), 'ctx')
  eq('client(transcribe): passthrough temperature', lastTranscribe.parts.temperature.data.toString('utf8'), '0.7')
  eq('client(transcribe): passthrough translate', lastTranscribe.parts.translate.data.toString('utf8'), 'true')

  // translate: false rides too (the boolean is sent whenever it is set)
  await transcribe(makeProfile(), '/nonexistent', CLIENT_ENV, { file: path.join(wav, 'a.wav'), model: 'm', responseFormat: 'json', translate: false })
  eq('client(transcribe): translate:false part rides', lastTranscribe.parts.translate.data.toString('utf8'), 'false')

  // unknown extension rides as octet-stream
  fs.writeFileSync(path.join(wav, 'b.xyz'), GARBAGE_FILE)
  await transcribe(makeProfile(), '/nonexistent', CLIENT_ENV, { file: path.join(wav, 'b.xyz'), model: 'm', responseFormat: 'text' })
  eq('client(transcribe): unknown ext content-type', lastTranscribe.parts.file.contentType, 'application/octet-stream')
  fs.writeFileSync(path.join(wav, 'c.m4a'), AUDIO_M4A)
  await transcribe(makeProfile(), '/nonexistent', CLIENT_ENV, { file: path.join(wav, 'c.m4a'), model: 'm', responseFormat: 'json' })
  eq('client(transcribe): m4a content-type', lastTranscribe.parts.file.contentType, 'audio/mp4')

  // non-JSON body: json stays null, the raw buffer is the body
  behaviors.transcribe = 'text'
  const rt = await transcribe(makeProfile(), '/nonexistent', CLIENT_ENV, { file: path.join(wav, 'a.wav'), model: 'm', responseFormat: 'text' })
  eq('client(transcribe text): raw body', rt.buf.toString('utf8'), 'hello from asr\n')
  eq('client(transcribe text): json null', rt.json, null)
  behaviors.transcribe = 'json'

  // backend 4xx surfaces status + body
  behaviors.transcribe = '400'
  let caught = null
  try {
    await transcribe(makeProfile(), '/nonexistent', CLIENT_ENV, { file: path.join(wav, 'a.wav'), model: 'zz', responseFormat: 'json' })
  } catch (e) {
    caught = e
  }
  ok('client(transcribe 400): AsrHttpError', caught instanceof AsrHttpError)
  eq('client(transcribe 400): status', caught === null ? null : caught.status, 400)
  ok('client(transcribe 400): message carries the backend text', caught !== null && caught.message.includes("model 'zz'"))
  behaviors.transcribe = 'json'

  // timeoutSec: a positive budget aborts a slow call; 0 = no bound
  behaviors.transcribe = 'slow'
  let tCaught = null
  const tStart = Date.now()
  try {
    await transcribe(makeProfile({ timeoutSec: 0.1 }), '/nonexistent', CLIENT_ENV, { file: path.join(wav, 'a.wav'), model: 'm', responseFormat: 'json' })
  } catch (e) {
    tCaught = e
  }
  ok('client(timeoutSec): positive budget aborts the call', tCaught !== null && String(tCaught.message).startsWith('request failed: POST'))
  ok('client(timeoutSec): the abort lands inside the budget window', Date.now() - tStart < 290)
  const rSlow = await transcribe(makeProfile({ timeoutSec: 0 }), '/nonexistent', CLIENT_ENV, { file: path.join(wav, 'a.wav'), model: 'm', responseFormat: 'json' })
  eq('client(timeoutSec): zero = no bound, the slow response completes', rSlow.json === null ? null : rSlow.json.text, 'slow answer')
  behaviors.transcribe = 'json'

  // missing credential on a credentialed transcribe is an error
  let miss = null
  try {
    await transcribe(makeProfile({ apiKeyEnv: 'NOPE_KEY' }), '/nonexistent', {}, { file: path.join(wav, 'a.wav'), model: 'm', responseFormat: 'json' })
  } catch (e) {
    miss = e
  }
  ok('client(credential): missing key errors', miss !== null && miss.message.includes('credential missing') && miss.message.includes('NOPE_KEY'))

  // an explicit Authorization header wins over the credential reference
  const r3 = await transcribe(makeProfile({ apiKeyEnv: 'NOPE_KEY', headers: { Authorization: 'Bearer explicit' } }), '/nonexistent', {}, { file: path.join(wav, 'a.wav'), model: 'm', responseFormat: 'json' })
  eq('client(credential): explicit header wins', lastTranscribe.headers.authorization, 'Bearer explicit')
  ok('client(credential): payload ok', r3.buf.length > 0)

  // query verbs degrade on a missing credential (no Authorization, no error)
  behaviors.models = 'single'
  behaviors.health = 'ok'
  const s0 = await probe(makeProfile({ apiKeyEnv: 'NOPE_KEY' }), '/nonexistent', {})
  eq('client(probe): degraded on missing credential', s0.reachable, true)
  eq('client(models): degraded on missing credential', (await listModelsRaw(makeProfile({ apiKeyEnv: 'NOPE_KEY' }), '/nonexistent', {})).length, 1)

  // models: envelope and bare shapes (raw listing)
  behaviors.models = 'mixed'
  eq('client(listModelsRaw): envelope', await listModelsRaw(makeProfile(), '/nonexistent', CLIENT_ENV), [
    { id: 'whisper', task: 'automatic-speech-recognition' },
    { id: 'kokoro-v1', task: 'text-to-speech' },
    { id: 'whisper-v2', task: 'automatic-speech-recognition' },
  ])
  behaviors.models = 'bare'
  eq('client(listModelsRaw): bare', (await listModelsRaw(makeProfile(), '/nonexistent', CLIENT_ENV)).length, 2)
  eq('client(extractList): unrecognized shape', extractList({ nope: 1 }), [])
  eq('client(extractList): data wins', extractList({ data: [1], voices: [2] }), [1])

  // listModels: declared list is unfiltered; discovered is filtered
  behaviors.models = 'mixed'
  eq('client(listModels): declared unfiltered', await listModels(makeProfile({ models: ['a', 'b'] }), '/nonexistent', CLIENT_ENV), { ids: ['a', 'b'], source: 'config' })
  eq('client(listModels): mixed filtered', (await listModels(makeProfile(), '/nonexistent', CLIENT_ENV)).ids, ['whisper', 'whisper-v2'])
  behaviors.models = 'mixed-single'
  eq('client(listModels): mixed-single filtered', (await listModels(makeProfile(), '/nonexistent', CLIENT_ENV)).ids, ['whisper'])
  behaviors.models = 'tts-only'
  eq('client(listModels): zero after filter', (await listModels(makeProfile(), '/nonexistent', CLIENT_ENV)).ids, [])
  behaviors.models = 'no-task'
  eq('client(listModels): no-task kept', (await listModels(makeProfile(), '/nonexistent', CLIENT_ENV)).ids, ['m1', 'm2'])

  // probe: health JSON payload, health plain-text payload, health-absent, unreachable
  behaviors.models = 'single'
  behaviors.health = 'json'
  const s1 = await probe(makeProfile(), '/nonexistent', CLIENT_ENV)
  eq('client(probe): reachable', s1.reachable, true)
  eq('client(probe): models (filtered listing)', s1.models, ['whisper'])
  eq('client(probe): health json payload', s1.health, { status: 'ok' })
  behaviors.health = 'ok'
  const s2 = await probe(makeProfile(), '/nonexistent', CLIENT_ENV)
  eq('client(probe): health plain-text payload', s2.health, 'OK')
  behaviors.health = '404'
  const s3 = await probe(makeProfile(), '/nonexistent', CLIENT_ENV)
  eq('client(probe): health absent tolerated', s3.health, undefined)
  behaviors.health = 'ok'
  const s4 = await probe(makeProfile({ baseURL: 'http://127.0.0.1:1' }), '/nonexistent', CLIENT_ENV)
  eq('client(probe): unreachable', s4.reachable, false)
  ok('client(probe): error message present', s4.error !== undefined && s4.error.length > 0)

  // the probe listing is ASR-filtered: TTS entries on a mixed listing never appear
  behaviors.models = 'mixed'
  behaviors.health = 'ok'
  const s5 = await probe(makeProfile(), '/nonexistent', CLIENT_ENV)
  eq('client(probe): mixed listing filtered', s5.models, ['whisper', 'whisper-v2'])
  behaviors.models = 'single'

  // serverRoot: the root-level endpoint is addressed with the trailing /v1 stripped
  eq('client(serverRoot): strips trailing /v1', serverRoot('http://a:1/v1'), 'http://a:1')
  eq('client(serverRoot): /v1 plus trailing slash', serverRoot('http://a:1/v1/'), 'http://a:1')
  eq('client(serverRoot): root base unchanged', serverRoot('http://a:1'), 'http://a:1')

  fs.rmSync(wav, { recursive: true, force: true })
}

// -- tool behavior through a fake cordis context ------------------------------

{
  const home = makeHome()
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-asr-tool-'))
  const K = 'ASR_PROVIDER_KOKORO_LOCAL_BASEURL'
  const O = 'ASR_PROVIDER_OTHER_BASEURL'
  const D = 'ASR_DEFAULT_PROVIDER'
  const MODELS_K = 'ASR_PROVIDER_KOKORO_LOCAL_MODELS'
  const MODELS_O = 'ASR_PROVIDER_OTHER_MODELS'
  const KEYREF_K = 'ASR_PROVIDER_KOKORO_LOCAL_APIKEYENV'
  const touched = [K, O, D, MODELS_K, MODELS_O, KEYREF_K, ASR_TEST_KEY_NAME]
  for (const k of touched) delete process.env[k]

  const savedHome = process.env.DSH_HOME ?? null
  const savedKey = process.env[ASR_TEST_KEY_NAME] ?? null
  process.env.DSH_HOME = home
  process.env[ASR_TEST_KEY_NAME] = 'testkey'

  const captured = []
  const ctx = {
    logger: () => ({ warn: () => {} }),
    tools: {
      register: (def) => {
        captured.push(def)
        return () => {}
      },
    },
    systemPrompt: { section: () => {} },
  }
  registerTool(ctx, undefined, () => {})
  const tool = captured[0]
  ok('tool: registered exactly once', captured.length === 1)
  eq('tool: name', tool.name, 'asr')
  eq('tool: verbs', tool.parameters.properties.verb.enum, [...VERBS])
  ok('tool: verb required', (tool.parameters.required ?? []).includes('verb') === true)
  eq('tool: delivery enum', tool.parameters.properties.delivery.enum, [...DELIVERIES])
  ok('tool: delivery validated in execute, not in the schema', !tool.parameters.properties.delivery.required)

  const run = async (args) => JSON.parse(await tool.execute(args))

  // audio files for the tool-level scenarios
  const wavFile = path.join(outDir, 'a.wav')
  fs.writeFileSync(wavFile, AUDIO_WAV)
  const m4aFile = path.join(outDir, 'c.m4a')
  fs.writeFileSync(m4aFile, AUDIO_M4A)
  const emptyFile = path.join(outDir, 'empty.wav')
  fs.writeFileSync(emptyFile, '')

  // dormant state: providers works, the rest report ASR_NOT_CONFIGURED
  const r0 = await run({ verb: 'providers' })
  eq('tool(dormant): providers', r0, { configured: false, default: null, providers: [], warnings: [] })
  eq('tool(dormant): transcribe blocked', (await run({ verb: 'transcribe', file: wavFile })).error, 'ASR_NOT_CONFIGURED')
  eq('tool(dormant): models blocked', (await run({ verb: 'models' })).error, 'ASR_NOT_CONFIGURED')
  eq('tool(dormant): status blocked', (await run({ verb: 'status' })).error, 'ASR_NOT_CONFIGURED')

  // dropped entries: every result of a resolution carries the warnings list
  // (the dropped entry plus its reason), so a drop is never log-only
  const B = 'ASR_PROVIDER_BAD_SERVICE_MODELS'
  process.env[B] = 'x'
  const rDrop = await run({ verb: 'providers' })
  ok(
    'tool(drop): dormant result carries the drop warning',
    rDrop.configured === false &&
      Array.isArray(rDrop.warnings) &&
      rDrop.warnings.length === 1 &&
      rDrop.warnings[0].includes('bad-service') &&
      rDrop.warnings[0].includes('has no baseURL'),
  )
  const tDrop = await run({ verb: 'transcribe', file: wavFile })
  ok(
    'tool(drop): ASR_NOT_CONFIGURED carries the drop warning',
    tDrop.error === 'ASR_NOT_CONFIGURED' && Array.isArray(tDrop.warnings) && tDrop.warnings.length === 1,
  )

  // partial drop: the surviving route keeps working, the warning rides along
  process.env[K] = BASE
  process.env[MODELS_K] = 'whisper-lv3'
  const rPartial = await run({ verb: 'providers' })
  ok(
    'tool(partial drop): surviving route listed, drop warning carried',
    rPartial.configured === true && rPartial.providers.length === 1 && rPartial.warnings.length === 1,
  )
  const tUnknown = await run({ verb: 'transcribe', file: wavFile, delivery: 'inline', provider: 'bad-service' })
  ok(
    'tool(partial drop): unknown provider error carries the drop warning',
    tUnknown.error.startsWith('unknown provider "bad-service"') &&
      Array.isArray(tUnknown.warnings) &&
      tUnknown.warnings.length === 1,
  )
  delete process.env[B]

  // single provider via env; transcribe happy path (explicit file out)
  process.env[K] = BASE
  process.env[MODELS_K] = 'whisper-lv3'
  behaviors.transcribe = 'json'
  const outFile = path.join(outDir, 'one.json')
  const s1 = await run({ verb: 'transcribe', file: wavFile, delivery: 'both', out: outFile })
  eq('tool(transcribe): out', s1.out, outFile)
  eq('tool(transcribe): delivery echoed', s1.delivery, 'both')
  eq('tool(transcribe): model auto from single declared', s1.model, 'whisper-lv3')
  eq('tool(transcribe): provider', s1.provider, 'kokoro-local')
  eq('tool(transcribe): response format default', s1.response_format, 'json')
  eq('tool(transcribe): text extracted', s1.text, 'hello world')
  eq('tool(transcribe): bytes', s1.bytes, JSON.stringify({ text: 'hello world', duration: 1.5 }).length)
  ok('tool(transcribe): elapsed reported', typeof s1.elapsed_s === 'number' && s1.elapsed_s >= 0)
  ok('tool(transcribe): out_bytes reported', typeof s1.out_bytes === 'number' && s1.out_bytes > 0)
  const written = fs.readFileSync(outFile, 'utf8')
  eq('tool(transcribe): out file is pretty json', written, JSON.stringify({ text: 'hello world', duration: 1.5 }, null, 2) + '\n')
  eq('tool(transcribe): out_bytes matches file', s1.out_bytes, Buffer.byteLength(written, 'utf8'))
  eq('tool(transcribe): stub saw the wav bytes', lastTranscribe.parts.file.data, AUDIO_WAV)
  eq('tool(transcribe): stub saw the model part', lastTranscribe.parts.model.data.toString('utf8'), 'whisper-lv3')

  // delivery "inline": transcription in the result, no file written anywhere
  const sIn = await run({ verb: 'transcribe', file: wavFile, delivery: 'inline' })
  eq('tool(inline): text', sIn.text, 'hello world')
  ok('tool(inline): no out key', sIn.out === undefined)
  ok('tool(inline): no out_bytes key', sIn.out_bytes === undefined)
  ok('tool(inline): no auto directory under cwd', !fs.existsSync(path.join(process.cwd(), 'asr')))

  // delivery "file", out absent: auto directory under cwd, file info only
  const cwdBefore = process.cwd()
  process.chdir(outDir)
  const sAuto = await run({ verb: 'transcribe', file: wavFile, delivery: 'file' })
  process.chdir(cwdBefore)
  ok('tool(file, no out): lands in the auto directory', typeof sAuto.out === 'string' && sAuto.out.startsWith(outDir + path.sep + 'asr' + path.sep) && sAuto.out.endsWith('.json'))
  ok('tool(file, no out): file exists on disk', fs.existsSync(sAuto.out))
  ok('tool(file, no out): no text key', sAuto.text === undefined)
  ok('tool(file, no out): no result key', sAuto.result === undefined)

  // delivery "file", explicit out: file info only, transcription not in the result
  const sF = await run({ verb: 'transcribe', file: wavFile, delivery: 'file', out: path.join(outDir, 'd1.json') })
  eq('tool(file, explicit out): out key', sF.out, path.join(outDir, 'd1.json'))
  ok('tool(file, explicit out): no text key', sF.text === undefined)
  ok('tool(file, explicit out): no result key', sF.result === undefined)
  ok('tool(file, explicit out): file exists', fs.existsSync(path.join(outDir, 'd1.json')))

  // delivery parameter errors
  eq('tool: missing delivery', await run({ verb: 'transcribe', file: wavFile }), { error: `transcribe: delivery is required (${DELIVERIES.join('/')})` })
  let unknownDelivery = null
  try {
    await run({ verb: 'transcribe', file: wavFile, delivery: 'stream' })
  } catch (e) {
    unknownDelivery = e
  }
  ok('tool: unknown delivery rejected by the schema enum (framework validation)', unknownDelivery !== null && String(unknownDelivery.message).includes('"delivery" must be one of'))
  ok('tool: out with inline rejected', (await run({ verb: 'transcribe', file: wavFile, delivery: 'inline', out: path.join(outDir, 'x.json') })).error.includes('out is not valid with delivery "inline"'))
  ok('tool: out with inline leaves no file', !fs.existsSync(path.join(outDir, 'x.json')))

  // text format: the raw body (no normalization); the out file carries the same body
  behaviors.transcribe = 'text'
  const s2 = await run({ verb: 'transcribe', file: wavFile, delivery: 'both', response_format: 'text', out: path.join(outDir, 'two.txt') })
  eq('tool(text): text is the raw body', s2.text, 'hello from asr\n')
  eq('tool(text): out file same body', fs.readFileSync(s2.out, 'utf8'), 'hello from asr\n')

  // srt format: the raw body is the result; the out file carries it
  behaviors.transcribe = 'srt'
  const s3 = await run({ verb: 'transcribe', file: wavFile, delivery: 'both', response_format: 'srt', out: path.join(outDir, 'three.srt') })
  eq('tool(srt): result is raw body', s3.result, '1\n00:00:00,000 --> 00:00:01,000\nhello\n')
  ok('tool(srt): out name extension', s3.out.endsWith('.srt'))
  behaviors.transcribe = 'vtt'
  const s3v = await run({ verb: 'transcribe', file: wavFile, delivery: 'both', response_format: 'vtt', out: path.join(outDir, 'four.vtt') })
  ok('tool(vtt): result starts with WEBVTT', String(s3v.result).startsWith('WEBVTT'))
  ok('tool(vtt): out name extension', s3v.out.endsWith('.vtt'))

  // verbose_json: the result is the parsed body object
  behaviors.transcribe = 'verbose_json'
  const s4 = await run({ verb: 'transcribe', file: wavFile, delivery: 'both', response_format: 'verbose_json', out: path.join(outDir, 'five.json') })
  eq('tool(verbose_json): parsed result', s4.result, { text: 'verbose body', segments: [{ id: 0, text: 'verbose' }], language: 'en', duration: 1.25 })
  ok('tool(verbose_json): out extension json', s4.out.endsWith('.json'))

  // json format but a non-object body: surfaced as a shape error
  behaviors.transcribe = 'jsonarray'
  const s5 = await run({ verb: 'transcribe', file: wavFile, delivery: 'both', out: path.join(outDir, 'never.json') })
  ok('tool(jsonarray): shape error surfaced', s5.error !== undefined && s5.error.includes('not a JSON object'))
  ok('tool(jsonarray): file not written', !fs.existsSync(path.join(outDir, 'never.json')))
  behaviors.transcribe = 'json'

  // backend 4xx: backend text surfaced, no file written
  behaviors.transcribe = '400'
  const noFile = path.join(outDir, 'never2.json')
  const s6 = await run({ verb: 'transcribe', file: wavFile, delivery: 'both', model: 'zz', out: noFile })
  eq('tool(transcribe 400): backend prefix + body', s6.error, `transcribe: backend: HTTP 400: ${'{"detail":"model \'zz\' was not found"}'}`)
  eq('tool(transcribe 400): request keys ride along', Object.keys(s6).sort(), ['error', 'file', 'model', 'provider', 'response_format'])
  eq('tool(transcribe 400): key values', [s6.provider, s6.model, s6.file, s6.response_format], ['kokoro-local', 'zz', wavFile, 'json'])
  ok('tool(transcribe 400): file not written', !fs.existsSync(noFile))
  behaviors.transcribe = 'json'

  // input file checks (no network request)
  eq('tool(missing file): error', (await run({ verb: 'transcribe', file: path.join(outDir, 'nope.wav') })).error, `transcribe: file not found: ${path.join(outDir, 'nope.wav')}`)
  eq('tool(directory): error', (await run({ verb: 'transcribe', file: outDir })).error, `transcribe: path is a directory: ${outDir}`)
  eq('tool(empty file): error', (await run({ verb: 'transcribe', file: emptyFile })).error, `transcribe: file is empty: ${emptyFile}`)
  // a symlink to a directory is reported as a directory (the precheck follows links)
  const linkDir = path.join(outDir, 'linkdir')
  fs.symlinkSync(outDir, linkDir)
  eq('tool(symlink-to-dir): error', (await run({ verb: 'transcribe', file: linkDir })).error, `transcribe: path is a directory: ${linkDir}`)
  eq('tool(no file): error', (await run({ verb: 'transcribe' })).error, 'transcribe: file is required (a non-empty local audio file path)')

  // unknown response format: the value rides to the backend verbatim (a real
  // backend rejects it; the stub answers json, which surfaces as the result)
  const s7 = await run({ verb: 'transcribe', file: m4aFile, delivery: 'both', response_format: 'opus', out: path.join(outDir, 'six.txt') })
  ok('tool(unknown format): body surfaced as result or error', s7.error !== undefined || s7.result !== undefined)
  eq('tool(unknown format): value sent verbatim', lastTranscribe.parts.response_format.data.toString('utf8'), 'opus')
  eq('tool(unknown format): m4a part content-type', lastTranscribe.parts.file.contentType, 'audio/mp4')

  // output placement: a directory argument receives the auto name
  const dirOut = path.join(outDir, 'sub') + path.sep
  const s8 = await run({ verb: 'transcribe', file: wavFile, delivery: 'both', out: dirOut })
  ok('tool(out dir): auto name in the directory', s8.out.startsWith(dirOut) && s8.out.endsWith('.json'))
  ok('tool(out dir): auto name from the source main name', path.basename(s8.out).includes('_a.'))
  ok('tool(out dir): file exists', fs.existsSync(s8.out))

  // multiple providers, no default
  process.env[O] = BASE
  process.env[MODELS_O] = 'a,b'
  eq('tool(multi no default): asks for provider', (await run({ verb: 'transcribe', file: wavFile })).error, 'multiple providers configured (kokoro-local, other) and no default is set; pass the provider argument explicitly')
  const s9 = await run({ verb: 'transcribe', provider: 'other', file: wavFile, delivery: 'both', model: 'a', out: path.join(outDir, 'seven.json') })
  eq('tool(multi): explicit provider works', s9.provider, 'other')
  eq('tool(multi): unknown provider', (await run({ verb: 'transcribe', provider: 'nope', file: wavFile })).error, 'unknown provider "nope" (configured: kokoro-local, other)')
  eq('tool(multi): model list asked', (await run({ verb: 'transcribe', provider: 'other', file: wavFile, delivery: 'both' })).error, 'provider "other" declares 2 models (a, b); pass the model argument explicitly')

  // default provider
  process.env[D] = 'other'
  const s10 = await run({ verb: 'transcribe', file: wavFile, delivery: 'both', model: 'a', out: path.join(outDir, 'eight.json') })
  eq('tool(default): default route used', s10.provider, 'other')

  // discovery-driven model default (no declared models on the route)
  delete process.env[O]
  delete process.env[MODELS_O]
  delete process.env[D]
  delete process.env[MODELS_K]
  process.env[KEYREF_K] = ASR_TEST_KEY_NAME
  behaviors.models = 'single'
  const s11 = await run({ verb: 'transcribe', provider: 'kokoro-local', file: wavFile, delivery: 'both', out: path.join(outDir, 'nine.json') })
  eq('tool(discovery): single discovered model auto', s11.model, 'whisper')
  behaviors.models = 'all-task'
  eq('tool(discovery): multi discovered model asks', (await run({ verb: 'transcribe', provider: 'kokoro-local', file: wavFile, delivery: 'both' })).error, 'provider "kokoro-local" exposes 2 ASR models (whisper, whisper-v2); pass the model argument explicitly')
  behaviors.models = 'no-task'
  eq('tool(discovery): no-task entries kept', (await run({ verb: 'transcribe', provider: 'kokoro-local', file: wavFile, delivery: 'both' })).error, 'provider "kokoro-local" exposes 2 ASR models (m1, m2); pass the model argument explicitly')
  behaviors.models = 'mixed-single'
  const s12 = await run({ verb: 'transcribe', provider: 'kokoro-local', file: wavFile, delivery: 'both', out: path.join(outDir, 'ten.json') })
  eq('tool(discovery): mixed listing auto after filter', s12.model, 'whisper')
  behaviors.models = 'mixed'
  eq('tool(discovery): mixed listing model list asks', (await run({ verb: 'transcribe', provider: 'kokoro-local', file: wavFile, delivery: 'both', response_format: 'text' })).error, 'provider "kokoro-local" exposes 2 ASR models (whisper, whisper-v2); pass the model argument explicitly')
  const s13 = await run({ verb: 'transcribe', provider: 'kokoro-local', file: wavFile, delivery: 'both', model: 'kokoro-v1', out: path.join(outDir, 'eleven.json') })
  eq('tool(discovery): explicit model bypasses the filter', s13.model, 'kokoro-v1')
  behaviors.models = 'tts-only'
  eq('tool(discovery): zero after filter names the raw ids', (await run({ verb: 'transcribe', provider: 'kokoro-local', file: wavFile, delivery: 'both' })).error, 'transcribe: provider "kokoro-local" exposes 0 ASR models after task filtering (discovered: kokoro-v1, kokoro-v2); pass the model argument explicitly (the model argument is sent verbatim, unfiltered)')
  behaviors.models = '404'
  const s14 = await run({ verb: 'transcribe', provider: 'kokoro-local', file: wavFile, delivery: 'both' })
  ok('tool(discovery failed): discovery error surfaced', s14.error.includes('discovery failed'))
  behaviors.models = 'single'

  // providers verb: provenance, credential state
  const pv = await run({ verb: 'providers' })
  ok('tool(providers): configured', pv.configured === true)
  const entry = pv.providers[0]
  eq('tool(providers): name', entry.name, 'kokoro-local')
  eq('tool(providers): base url source env', entry.fields.base_url, 'env')
  eq('tool(providers): api key env source env', entry.fields.api_key_env, 'env')
  eq('tool(providers): credential ok', entry.credential, 'ok')
  eq('tool(providers): default null', pv.default, null)

  // missing credential on a credentialed provider
  delete process.env[ASR_TEST_KEY_NAME]
  behaviors.transcribe = 'json'
  const s15 = await run({ verb: 'transcribe', provider: 'kokoro-local', file: wavFile, delivery: 'inline', model: 'whisper' })
  ok('tool(credential missing): generic prefix', typeof s15.error === 'string' && s15.error.startsWith('transcribe failed: ') && s15.error.includes('credential missing') && s15.error.includes(ASR_TEST_KEY_NAME))
  eq('tool(credential missing): request keys ride along', Object.keys(s15).sort(), ['error', 'file', 'model', 'provider', 'response_format'])
  const pvc = await run({ verb: 'providers' })
  eq('tool(providers): credential missing state', pvc.providers[0].credential, 'missing')
  behaviors.models = 'single'
  behaviors.health = 'ok'
  const stDegraded = await run({ verb: 'status', provider: 'kokoro-local' })
  eq('tool(status): query verbs degrade on missing credential', stDegraded.reachable, true)
  process.env[ASR_TEST_KEY_NAME] = 'testkey'

  // models verb: config / discovered / unavailable forms
  process.env[MODELS_K] = 'whisper-lv3'
  const mv1 = await run({ verb: 'models', provider: 'kokoro-local' })
  eq('tool(models): declared config form', mv1, { provider: 'kokoro-local', source: 'config', models: ['whisper-lv3'] })
  delete process.env[MODELS_K]
  behaviors.models = 'mixed-single'
  const mv2 = await run({ verb: 'models', provider: 'kokoro-local' })
  eq('tool(models): discovered filtered form', mv2, { provider: 'kokoro-local', source: 'discovered', models: ['whisper'] })
  behaviors.models = '404'
  const mv3 = await run({ verb: 'models', provider: 'kokoro-local' })
  eq('tool(models): unavailable source', mv3.source, 'unavailable')
  ok('tool(models): unavailable carries the error', mv3.error !== undefined)
  behaviors.models = 'single'

  // status: health forms
  behaviors.health = 'json'
  const st1 = await run({ verb: 'status' })
  eq('tool(status): provider', st1.provider, 'kokoro-local')
  eq('tool(status): reachable', st1.reachable, true)
  eq('tool(status): models (filtered listing)', st1.models, ['whisper'])
  eq('tool(status): health json payload', st1.health, { status: 'ok' })
  behaviors.health = 'ok'
  const st2 = await run({ verb: 'status' })
  eq('tool(status): health plain-text payload', st2.health, 'OK')
  behaviors.health = '404'
  const st3 = await run({ verb: 'status' })
  eq('tool(status): health absent tolerated', st3.health, undefined)
  behaviors.health = 'ok'
  // the status listing is ASR-filtered: a mixed listing drops the TTS entry
  behaviors.models = 'mixed'
  const stm = await run({ verb: 'status' })
  eq('tool(status): mixed listing filtered', stm.models, ['whisper', 'whisper-v2'])
  behaviors.models = 'single'

  // an unreachable route reports reachable:false through the tool
  process.env[O] = 'http://127.0.0.1:1/v1'
  const stDown = await run({ verb: 'status', provider: 'other' })
  eq('tool(status): unreachable provider', stDown.provider, 'other')
  eq('tool(status): unreachable reachable flag', stDown.reachable, false)
  ok('tool(status): unreachable error present', stDown.error !== undefined)
  delete process.env[O]

  // resolveOutPath unit checks (pure; absent out lands in the auto root)
  const p1 = resolveOutPath(undefined, 'v/with:chars', 'json', '/tmp')
  ok('tool(resolveOut): absent out lands in the auto root', p1.startsWith('/tmp/asr' + path.sep) && p1.endsWith('v_with_chars.json'))
  const p2 = resolveOutPath('/tmp/xx/', 'v/with:chars', 'json', '/tmp')
  ok('tool(resolveOut): auto name sanitized', p2.startsWith('/tmp/xx/') && p2.endsWith('.json') && !/[/:]/.test(path.basename(p2)))
  const p3 = resolveOutPath('/tmp/xx.txt', 'v', 'srt', '/tmp')
  eq('tool(resolveOut): explicit file path kept', p3, '/tmp/xx.txt')
  const p4 = resolveOutPath(outDir + path.sep, 'a', 'txt', '/tmp')
  ok('tool(resolveOut): existing directory argument', p4.startsWith(outDir + path.sep) && p4.endsWith('a.txt'))

  for (const k of touched) delete process.env[k]
  if (savedHome === null) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
  if (savedKey === null) delete process.env[ASR_TEST_KEY_NAME]
  else process.env[ASR_TEST_KEY_NAME] = savedKey
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.rmSync(home, { recursive: true, force: true })
}

// -- plugin entry point (class wiring, the bundled skill, the delivered
//    config schema) -----------------------------------------------------------

{
  const provided = []
  const registered = []
  const skillCalls = []
  const sections = []
  const pctx = {
    reflect: { provide: (name) => { provided.push(name) } },
    logger: () => ({ warn: () => {} }),
    tools: {
      register: (def) => {
        registered.push(def)
        return () => {}
      },
    },
    skills: {
      registerProvider: (f) => {
        skillCalls.push(f)
        return () => {}
      },
    },
    systemPrompt: { section: (s) => sections.push(s) },
  }
  const plugin = new DshAsrPlugin(pctx, { defaultProvider: 'stub', providers: { stub: { baseURL: 'http://stub' } } })
  eq('plugin: service name', plugin.name, 'dsh-asr')
  eq('plugin: provided under the plugin id', provided, ['dsh-asr'])
  eq('plugin: tool registered once', registered.map((d) => d.name), ['asr'])
  eq('plugin: tool verbs', registered[0].parameters.properties.verb.enum, [...VERBS])
  eq('plugin: system prompt section', sections.map((s) => [s.name, s.order]), [['dsh-asr', 3000]])

  // the bundled skill registers under the plugin name
  eq('plugin: one skill provider', skillCalls.length, 1)
  const sp = await skillCalls[0]()
  eq('plugin: skill provider name', sp.name, 'dsh-asr')
  const cand = (await sp.list())[0]
  eq('plugin: skill candidate name', cand.name, 'dsh-asr')
  eq('plugin: skill candidate provider', cand.provider, 'dsh-asr')
  eq('plugin: skill candidate source', cand.source, 'bundled')
  ok('plugin: skill description', typeof cand.description === 'string' && cand.description.length > 0)
  ok('plugin: skill invocation open', cand.invocation.modelInvocable === true && cand.invocation.userInvocable === true)
  const got = await sp.get(cand)
  ok('plugin: skill body', typeof got.content === 'string' && got.content.length > 0 && !got.content.startsWith('---'))
  ok('plugin: skill body has the title', got.content.includes('# dsh-asr'))
  eq('plugin: skill get unknown candidate', await sp.get({ name: 'other' }), undefined)

  // the Config schema: a valid patch normalizes, unknown keys and bad names fail
  const cfg = DshAsrPlugin.Config({ defaultProvider: 'kokoro', providers: { kokoro: { baseURL: 'http://k', models: ['m1'] } } })
  eq('plugin(Config): valid patch normalizes', cfg.providers.kokoro.baseURL, 'http://k')
  let e1 = null
  try {
    DshAsrPlugin.Config({ providers: { kokoro: { baseURL: 'http://k', bogus: 1 } } })
  } catch (e) {
    e1 = e
  }
  ok('plugin(Config): unknown provider key rejected', e1 !== null && e1.name === 'ValidationError' && e1.message.includes('unknown key'))
  let e2 = null
  try {
    DshAsrPlugin.Config({ providers: { '9bad': { baseURL: 'http://k' } } })
  } catch (e) {
    e2 = e
  }
  ok('plugin(Config): invalid provider name rejected', e2 !== null && e2.name === 'ValidationError')
  let e3 = null
  try {
    DshAsrPlugin.Config({ bogusTop: 1 })
  } catch (e) {
    e3 = e
  }
  ok('plugin(Config): unknown top-level key rejected', e3 !== null && e3.name === 'ValidationError')
}

// -- manifest sanity ----------------------------------------------------------

{
  const manifest = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'))
  eq('manifest: name', manifest.name, 'dsh-asr')
  eq('manifest: module type', manifest.type, 'module')
  eq('manifest: entry', manifest.main, './lib/index.js')
  ok('manifest: exports point at entry + types', manifest.exports['.'].default === './lib/index.js' && manifest.exports['.'].types === './lib/index.d.ts')
  ok('manifest: no runtime dependencies', !('dependencies' in manifest))
  ok('manifest: peer set', ['@deepseek-ai/cordis', '@deepseek-ai/dsh-skill', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools', '@deepseek-ai/schemastery', 'yaml'].every((p) => p in manifest.peerDependencies))
  eq('manifest: bundle patch pointer', manifest.dsh.bundle.patch, './cordis.patch.yml')
  ok('manifest: bundle patch file present', fs.existsSync(path.join(PKG, 'cordis.patch.yml')))
  ok('manifest: files entries present', manifest.files.every((f) => fs.existsSync(path.join(PKG, f.replace(/\/$/, '')))))
  const patch = fs.readFileSync(path.join(PKG, 'cordis.patch.yml'), 'utf8')
  ok('manifest: patch registers the plugin id', patch.includes('id: dsh-asr') && patch.includes("name: 'dsh-asr'"))
  ok('manifest: compiled entry present', fs.existsSync(path.join(PKG, 'lib', 'index.js')))
  ok('manifest: shipped skill present', fs.existsSync(path.join(PKG, 'skill', 'dsh-asr', 'SKILL.md')))
}

// -- shipped-file gates -------------------------------------------------------

{
  const root = PKG
  const walk = (dir) => {
    const out = []
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) out.push(...walk(p))
      else if (e.name.endsWith('.ts') || e.name.endsWith('.mjs') || e.name.endsWith('.md') || e.name.endsWith('.json') || e.name.endsWith('.yml') || e.name.endsWith('.yaml') || e.name.endsWith('.js')) out.push(p)
    }
    return out
  }
  const shipped = [...walk(path.join(root, 'src')), ...walk(path.join(root, 'test')), ...walk(path.join(root, 'lib')), ...walk(path.join(root, 'skill')), path.join(root, 'package.json'), path.join(root, 'README.md'), path.join(root, 'LICENSE'), path.join(root, 'cordis.patch.yml'), path.join(root, 'tsconfig.json'), path.join(root, 'eslint.config.js'), path.join(root, '.npmrc'), path.join(root, 'pnpm-workspace.yaml')]
  const NON_ASCII_RE = /[^\x00-\x7f]/
  const bad = []
  for (const f of shipped) {
    const text = fs.readFileSync(f, 'utf8')
    if (NON_ASCII_RE.test(text)) bad.push(path.relative(root, f))
  }
  eq('ascii gate: all shipped files strict ASCII', bad, [])
  ok('ascii gate: shipped file set non-empty', shipped.length > 0)
}

// -- selftest hygiene guard ---------------------------------------------------

{
  const raw = fs.readFileSync(path.join(PKG, 'test', 'selftest.mjs'), 'utf8')
  const testSrc = raw.slice(0, raw.indexOf('// selftest hygiene guard'))
  ok('selftest hygiene: no design-doc section pointers', !/design doc|design v\d|spec \u00a7|\u00a7\d/.test(testSrc))
  ok('selftest hygiene: no machine-specific paths', !/\/workspace\//.test(testSrc))
  ok('selftest hygiene: no source line-number pointers', !/L\d+[-\u2013\u2014]L?\d+/.test(testSrc))
  ok('selftest hygiene: no review-round wrappers', !/round-?\d+|review #\d/.test(testSrc))
  ok('selftest hygiene: no project version-round tags', !/\bv\d{2}\b/.test(testSrc))
  ok('selftest hygiene: no CJK characters', !CJK_RE.test(testSrc))
}

// -- results ------------------------------------------------------------------

server.closeAllConnections()
await new Promise((r) => server.close(r))
console.log(`selftest: ${passed} passed, ${failures.length} failed`)
for (const f of failures) console.log(`  FAIL: ${f}`)
process.exit(failures.length > 0 ? 1 : 0)
