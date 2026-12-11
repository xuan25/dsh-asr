// dsh-asr shared types: the per-call config snapshot, the provider profile,
// and the wire result shapes (the transcription bytes plus the parsed body
// plus the content type; no container verification fields, the transcription
// is not byte-verified by the plugin).

/** Where a provider field value came from (layer provenance reporting). */
export type FieldSource = 'default' | 'env' | 'cordis' | 'settings'

/** Per-field provenance of one provider profile. */
export interface ProviderSources {
  api: FieldSource
  baseURL: FieldSource
  apiKeyEnv: FieldSource
  headers: FieldSource
  models: FieldSource
  displayName: FieldSource
  timeoutSec: FieldSource
}

/** One configured provider route (resolved across the config layers). */
export interface AsrProviderProfile {
  name: string
  displayName: string
  api: string
  baseURL: string
  apiKeyEnv: string | null
  headers: Record<string, string>
  models: string[] | null
  /**
   * The per-request wall-clock budget in seconds for the transcribe call
   * (null or 0 = no bound); the plugin ships no budget of its own, a value
   * here is the operator's per-service choice.
   */
  timeoutSec: number | null
  sources: ProviderSources
}

/** The per-call configuration snapshot. */
export interface AsrConfig {
  configured: boolean
  defaultProvider: string | null
  defaultProviderSource: FieldSource | null
  providers: AsrProviderProfile[]
  /**
   * Every warning emitted while resolving this snapshot (a dropped provider
   * with its reason, an invalid or stale default route, an unreadable
   * settings layer). The same messages reach the log hook; the tool results
   * (the providers verb, the ASR_NOT_CONFIGURED document, the
   * provider-resolution errors) carry the list, so a dropped entry is never
   * visible only in the log.
   */
  warnings: string[]
}

/** Parameters of one transcribe call. */
export interface TranscribeParams {
  file: string
  model: string
  responseFormat: string
  language?: string
  prompt?: string
  temperature?: number
  translate?: boolean
}

/** Raw result of the transcriptions HTTP exchange. */
export interface TranscribeResult {
  json: unknown
  buf: Buffer
  contentType: string | null
}

/** Model listing: the ids plus where they came from. */
export interface ModelsResult {
  ids: string[]
  source: 'config' | 'discovered'
}

/** One status probe result (per route). */
export interface ProbeStatus {
  provider: string
  reachable: boolean
  models: string[] | null
  health?: unknown
  error?: string
}

/** The delivered (cordis) per-provider config shape. */
export interface DeliveredProfileConfig {
  api?: string
  baseURL?: string
  apiKeyEnv?: string
  headers?: Record<string, string>
  models?: string[]
  displayName?: string
  timeoutSec?: number
}

/** The delivered (cordis) config document shape. */
export interface AsrDeliveredConfig {
  defaultProvider?: string
  providers?: Record<string, DeliveredProfileConfig>
}
