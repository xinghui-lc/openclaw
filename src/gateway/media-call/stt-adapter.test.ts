import { afterEach, describe, expect, it } from "vitest";
import {
  createMockSttProvider,
  createVolcengineSttProvider,
  transcribeWithTimeout,
  type SttProvider,
} from "./stt-adapter.js";
import { resetSttProviderForTest, resolveSttProvider } from "./stt-provider-factory.js";

afterEach(() => {
  resetSttProviderForTest();
});

describe("createMockSttProvider", () => {
  it("returns a deterministic synthetic transcript shape", async () => {
    const provider = createMockSttProvider();
    const result = await provider.transcribe({
      audio: Buffer.alloc(2048),
      mimeType: "audio/webm;codecs=opus",
      durationMs: 1234,
      languageHint: "zh",
    });
    expect(result.providerId).toBe("mock");
    expect(result.confidence).toBe(1);
    expect(result.durationMs).toBe(1234);
    expect(result.text).toContain("audio/webm;codecs=opus");
    expect(result.text).toContain("2.0KB");
    expect(result.text).toContain("lang=zh");
  });

  it("substitutes auto when no language hint is given", async () => {
    const provider = createMockSttProvider();
    const result = await provider.transcribe({
      audio: Buffer.alloc(0),
      mimeType: "audio/webm",
    });
    expect(result.text).toContain("lang=auto");
  });
});

describe("createVolcengineSttProvider", () => {
  it("throws an actionable error until credentials wiring lands", async () => {
    const provider = createVolcengineSttProvider({ appId: "x", accessToken: "y" });
    await expect(
      provider.transcribe({ audio: Buffer.alloc(10), mimeType: "audio/webm" }),
    ).rejects.toThrow(/volcengine STT not yet wired/);
  });
});

describe("resolveSttProvider", () => {
  it("defaults to the mock provider", () => {
    const provider = resolveSttProvider({});
    expect(provider.id).toBe("mock");
  });

  it("selects volcengine when env asks for it", () => {
    const provider = resolveSttProvider({ OPENCLAW_MEDIA_CALL_STT_PROVIDER: "volcengine" });
    expect(provider.id).toBe("volcengine");
  });

  it("ignores unknown provider ids and falls back to mock", () => {
    const provider = resolveSttProvider({ OPENCLAW_MEDIA_CALL_STT_PROVIDER: "azureish" });
    expect(provider.id).toBe("mock");
  });
});

describe("transcribeWithTimeout", () => {
  it("aborts the provider call after the timeout", async () => {
    const slow: SttProvider = {
      id: "slow",
      transcribe({ signal }) {
        return new Promise((resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error("aborted-before-start"));
            return;
          }
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          // never resolves on its own
        });
      },
    };
    await expect(
      transcribeWithTimeout(slow, { audio: Buffer.alloc(8), mimeType: "audio/webm" }, 25),
    ).rejects.toThrow(/aborted/);
  });

  it("forwards a successful response from the provider", async () => {
    const provider = createMockSttProvider();
    const result = await transcribeWithTimeout(
      provider,
      { audio: Buffer.alloc(16), mimeType: "audio/webm", durationMs: 50 },
      5000,
    );
    expect(result.providerId).toBe("mock");
    expect(result.text).toContain("0.0KB");
  });
});
