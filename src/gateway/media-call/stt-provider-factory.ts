import {
  createMockSttProvider,
  createVolcengineSttProvider,
  type SttProvider,
  type SttProviderId,
} from "./stt-adapter.js";

const ENV_PROVIDER = "OPENCLAW_MEDIA_CALL_STT_PROVIDER";
const ENV_VOLC_APP_ID = "OPENCLAW_VOLCENGINE_ASR_APP_ID";
const ENV_VOLC_TOKEN = "OPENCLAW_VOLCENGINE_ASR_TOKEN";
const ENV_VOLC_CLUSTER = "OPENCLAW_VOLCENGINE_ASR_CLUSTER";
const ENV_VOLC_BASE_URL = "OPENCLAW_VOLCENGINE_ASR_BASE_URL";
const ENV_VOLC_LANGUAGE = "OPENCLAW_VOLCENGINE_ASR_LANGUAGE";

function pickProviderId(env: NodeJS.ProcessEnv): SttProviderId {
  const raw = env[ENV_PROVIDER]?.trim().toLowerCase();
  if (raw === "volcengine") {
    return "volcengine";
  }
  return "mock";
}

// Per-process singleton: building the provider requires reading env once and
// the resulting object is stateless from the relay's perspective.
let cached: { providerId: SttProviderId; provider: SttProvider } | null = null;

export function resolveSttProvider(env: NodeJS.ProcessEnv = process.env): SttProvider {
  const providerId = pickProviderId(env);
  if (cached && cached.providerId === providerId) {
    return cached.provider;
  }
  const provider =
    providerId === "volcengine"
      ? createVolcengineSttProvider({
          appId: env[ENV_VOLC_APP_ID]?.trim() ?? "",
          accessToken: env[ENV_VOLC_TOKEN]?.trim() ?? "",
          ...(env[ENV_VOLC_CLUSTER]?.trim() ? { cluster: env[ENV_VOLC_CLUSTER]!.trim() } : {}),
          ...(env[ENV_VOLC_BASE_URL]?.trim() ? { baseUrl: env[ENV_VOLC_BASE_URL]!.trim() } : {}),
          ...(env[ENV_VOLC_LANGUAGE]?.trim() ? { language: env[ENV_VOLC_LANGUAGE]!.trim() } : {}),
        })
      : createMockSttProvider();
  cached = { providerId, provider };
  return provider;
}

export function resetSttProviderForTest(): void {
  cached = null;
}
