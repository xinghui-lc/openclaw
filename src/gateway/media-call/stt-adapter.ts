// Pluggable STT adapter for the media-call relay. The relay buffers audio
// chunks per turn (see audio-segmenter.ts) and hands the concatenated bytes
// here on `turn.end`. The provider is selected via env so we can ship M2 with
// a mock and slot in volcengine ASR / others later without touching the relay.

export type SttRequest = {
  audio: Buffer;
  mimeType: string;
  durationMs?: number;
  languageHint?: string;
  signal?: AbortSignal;
};

export type SttTranscript = {
  text: string;
  confidence?: number;
  durationMs?: number;
  providerId: string;
};

export interface SttProvider {
  readonly id: string;
  transcribe(request: SttRequest): Promise<SttTranscript>;
}

export type SttProviderId = "mock" | "volcengine";

const DEFAULT_TIMEOUT_MS = 30_000;

// Mock provider: returns a deterministic synthetic transcript so the relay
// plumbing can be exercised end-to-end without external network calls. The
// shape of the text is also useful as a test fixture.
export function createMockSttProvider(): SttProvider {
  return {
    id: "mock",
    async transcribe({ audio, mimeType, durationMs, languageHint }: SttRequest) {
      const lang = languageHint ?? "auto";
      const ms = durationMs !== undefined ? Math.round(durationMs) : 0;
      const sizeKb = (audio.byteLength / 1024).toFixed(1);
      return {
        text: `[mock-stt audio=${sizeKb}KB mime=${mimeType} duration=${ms}ms lang=${lang}]`,
        confidence: 1,
        durationMs: ms,
        providerId: "mock",
      };
    },
  };
}

// Volcengine ASR (火山引擎语音识别) — REST submit/query workflow.
//
// This is intentionally unwired in M2: the concrete request shape, auth
// header, and credential-resolution path will land in the same change that
// pulls credentials from `~/.openclaw/agents/<agentId>/agent/auth-profiles.json`
// (we don't want to scatter direct profile reads through unrelated paths,
// per src/plugins/CLAUDE.md). The skeleton exists so the factory has
// something to dispatch to once credentials wiring is ready.
export type VolcengineSttOptions = {
  appId: string;
  accessToken: string;
  baseUrl?: string;
  cluster?: string;
  language?: string;
  timeoutMs?: number;
};

export function createVolcengineSttProvider(_options: VolcengineSttOptions): SttProvider {
  return {
    id: "volcengine",
    async transcribe(_request: SttRequest): Promise<SttTranscript> {
      throw new Error(
        "volcengine STT not yet wired (credentials resolution pending). " +
          "Set OPENCLAW_MEDIA_CALL_STT_PROVIDER=mock or leave unset to fall back to the mock provider.",
      );
    },
  };
}

export function transcribeWithTimeout(
  provider: SttProvider,
  request: Omit<SttRequest, "signal">,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<SttTranscript> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  return provider
    .transcribe({ ...request, signal: controller.signal })
    .finally(() => clearTimeout(timer));
}
