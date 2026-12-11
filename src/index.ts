// dsh-asr package entry (public surface).
export { DshAsrPlugin } from './plugin.js'
export { default } from './plugin.js'
export { parseEnvContract, providerEnvVars, readSettingsSection, resolveConfig } from './config.js'
export type { EnvContract, SettingsSection } from './config.js'
export { readCredentialsFile, resolveCredential } from './credentials.js'
export {
  asrModelIds,
  audioContentTypeFor,
  extractList,
  filterAsrModels,
  listModels,
  listModelsRaw,
  probe,
  PROBE_TIMEOUT_MS,
  serverRoot,
  transcribe,
  AsrHttpError,
} from './client.js'
export type {
  AsrConfig,
  AsrDeliveredConfig,
  DeliveredProfileConfig,
  FieldSource,
  ModelsResult,
  AsrProviderProfile,
  ProviderSources,
  ProbeStatus,
  TranscribeParams,
  TranscribeResult,
} from './types.js'
export { defaultOutRoot, DELIVERIES, extForFormat, registerTool, resolveOutPath, VERBS } from './tool.js'
export { canonicalName, dshHomeFromEnv, fileSafe, PLUGIN_NAME, PROVIDER_NAME_RE } from './util.js'
