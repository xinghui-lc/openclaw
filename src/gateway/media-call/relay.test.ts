import { afterEach, describe, expect, it } from "vitest";
import type { GatewayRequestContext } from "../server-methods/shared-types.js";
import {
  __setSttProviderForTest,
  applyControl,
  clearMediaCallSessionsForTest,
  createMediaCallSession,
  ingestAudio,
} from "./relay.js";
import type { SttProvider } from "./stt-adapter.js";

afterEach(() => {
  clearMediaCallSessionsForTest();
});

type Captured = { topic: string; payload: unknown };

function makeContext(captured: Captured[]): GatewayRequestContext {
  // Only broadcastToConnIds is exercised by the relay; the rest of
  // GatewayRequestContext is unused for these tests so we cast a partial.
  const ctx = {
    broadcastToConnIds(topic: string, payload: unknown) {
      captured.push({ topic, payload });
    },
  } as unknown as GatewayRequestContext;
  return ctx;
}

function audioBase64(bytes: number, fill = 1): string {
  return Buffer.alloc(bytes, fill).toString("base64");
}

async function flushMicrotasks(times = 5): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("media-call relay turn lifecycle", () => {
  it("buffers audio and emits transcript.partial / final / agent events on turn.end", async () => {
    const captured: Captured[] = [];
    const provider: SttProvider = {
      id: "test",
      async transcribe({ audio, mimeType, durationMs }) {
        return {
          text: `heard ${audio.byteLength}B ${mimeType} ${durationMs ?? 0}ms`,
          providerId: "test",
        };
      },
    };
    __setSttProviderForTest(provider);

    const result = createMediaCallSession({
      context: makeContext(captured),
      connId: "conn-A",
      sessionKey: undefined,
    });

    ingestAudio({
      callSessionId: result.callSessionId,
      connId: "conn-A",
      audioBase64: audioBase64(500),
      timestamp: 1000,
    });
    ingestAudio({
      callSessionId: result.callSessionId,
      connId: "conn-A",
      audioBase64: audioBase64(700, 2),
      timestamp: 1300,
    });

    applyControl({
      callSessionId: result.callSessionId,
      connId: "conn-A",
      type: "turn.end",
    });

    await flushMicrotasks();

    const types = captured.map((c) => (c.payload as { type: string }).type);
    expect(types).toContain("ready");
    expect(types).toContain("transcript.partial");
    expect(types).toContain("transcript.final");
    expect(types).toContain("agent.text");
    expect(types).toContain("agent.done");

    const finalEvent = captured.find(
      (c) => (c.payload as { type: string }).type === "transcript.final",
    )?.payload as { text: string };
    // 1200B total fed; the test provider echoes the byte size.
    expect(finalEvent.text).toContain("1200B");
  });

  it("emits empty transcript and stub agent reply when turn.end fires with no audio", async () => {
    const captured: Captured[] = [];
    __setSttProviderForTest({
      id: "should-not-be-called",
      async transcribe() {
        throw new Error("STT must not run for an empty turn");
      },
    });

    const result = createMediaCallSession({
      context: makeContext(captured),
      connId: "conn-B",
      sessionKey: undefined,
    });

    applyControl({
      callSessionId: result.callSessionId,
      connId: "conn-B",
      type: "turn.end",
    });
    await flushMicrotasks();

    const transcriptFinal = captured.find(
      (c) => (c.payload as { type: string }).type === "transcript.final",
    )?.payload as { text: string };
    expect(transcriptFinal.text).toBe("");
    const agentText = captured.find((c) => (c.payload as { type: string }).type === "agent.text")
      ?.payload as { delta: string };
    expect(agentText.delta).toContain("no audio captured");
  });

  it("emits session.error when STT throws and does not tear down the session", async () => {
    const captured: Captured[] = [];
    __setSttProviderForTest({
      id: "boom",
      async transcribe() {
        throw new Error("network melted");
      },
    });

    const result = createMediaCallSession({
      context: makeContext(captured),
      connId: "conn-C",
      sessionKey: undefined,
    });

    ingestAudio({
      callSessionId: result.callSessionId,
      connId: "conn-C",
      audioBase64: audioBase64(64),
    });

    applyControl({
      callSessionId: result.callSessionId,
      connId: "conn-C",
      type: "turn.end",
    });
    await flushMicrotasks();

    const error = captured.find((c) => (c.payload as { type: string }).type === "session.error")
      ?.payload as { code: string; message: string };
    expect(error.code).toBe("stt.failed");
    expect(error.message).toContain("network melted");

    // Session should still be alive: another turn.end should produce another
    // (empty) transcript.final, not throw.
    captured.length = 0;
    applyControl({
      callSessionId: result.callSessionId,
      connId: "conn-C",
      type: "turn.end",
    });
    await flushMicrotasks();
    expect(captured.some((c) => (c.payload as { type: string }).type === "transcript.final")).toBe(
      true,
    );
  });

  it("audio.mute drops in-flight buffer and ignores subsequent ingest until unmute", async () => {
    const captured: Captured[] = [];
    let lastBytes = -1;
    __setSttProviderForTest({
      id: "size",
      async transcribe({ audio }) {
        lastBytes = audio.byteLength;
        return { text: `${audio.byteLength}B`, providerId: "size" };
      },
    });

    const result = createMediaCallSession({
      context: makeContext(captured),
      connId: "conn-D",
      sessionKey: undefined,
    });

    ingestAudio({
      callSessionId: result.callSessionId,
      connId: "conn-D",
      audioBase64: audioBase64(100),
    });
    applyControl({
      callSessionId: result.callSessionId,
      connId: "conn-D",
      type: "audio.mute",
    });
    ingestAudio({
      callSessionId: result.callSessionId,
      connId: "conn-D",
      audioBase64: audioBase64(200), // muted — must be ignored
    });
    applyControl({
      callSessionId: result.callSessionId,
      connId: "conn-D",
      type: "audio.unmute",
    });
    ingestAudio({
      callSessionId: result.callSessionId,
      connId: "conn-D",
      audioBase64: audioBase64(50),
    });
    applyControl({
      callSessionId: result.callSessionId,
      connId: "conn-D",
      type: "turn.end",
    });
    await flushMicrotasks();

    expect(lastBytes).toBe(50);
  });
});
