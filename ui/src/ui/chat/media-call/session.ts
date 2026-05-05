import type { GatewayBrowserClient, GatewayEventFrame } from "../../gateway.ts";
import { BrowserAsr, isBrowserAsrSupported } from "./asr-browser.ts";
import { AudioPlayer } from "./audio-player.ts";
import { CaptureManager } from "./capture-manager.ts";
import type {
  MediaCallCallbacks,
  MediaCallServerEvent,
  MediaCallStartResult,
  MediaCallStatus,
} from "./types.ts";
import { VoiceActivityDetector } from "./vad.ts";

const RELAY_EVENT_TOPIC = "media.call.event";

async function blobToBase64(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  return bytesToBase64(new Uint8Array(buf));
}

function bytesToBase64(bytes: Uint8Array): string {
  // Chunked to avoid call-stack blowups on large audio chunks.
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export class MediaCallSession {
  private capture: CaptureManager | null = null;
  private player: AudioPlayer | null = null;
  private vad: VoiceActivityDetector | null = null;
  private asr: BrowserAsr | null = null;
  private callSessionId: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private status: MediaCallStatus = "idle";
  private closed = false;
  private audioSeq = 0;
  private videoSeq = 0;
  private muteDuringPlayback = true;
  private turnPending = false;

  constructor(
    private readonly client: GatewayBrowserClient,
    private readonly sessionKey: string,
    private readonly callbacks: MediaCallCallbacks = {},
  ) {}

  async start(): Promise<void> {
    this.closed = false;
    this.setStatus("connecting");
    let result: MediaCallStartResult;
    try {
      result = await this.client.request<MediaCallStartResult>("media.call.start", {
        sessionKey: this.sessionKey,
        audio: true,
        video: true,
      });
    } catch (err) {
      this.setStatus("error", err instanceof Error ? err.message : String(err));
      throw err;
    }
    if (this.closed) {
      // race: stop() before the server replied. Bail out cleanly.
      void this.client
        .request("media.call.stop", { callSessionId: result.callSessionId })
        .catch(() => {});
      return;
    }
    this.callSessionId = result.callSessionId;
    this.unsubscribe = this.client.addEventListener((evt: GatewayEventFrame) => {
      if (evt.event !== RELAY_EVENT_TOPIC) {
        return;
      }
      this.handleServerEvent(evt.payload as MediaCallServerEvent);
    });

    this.player = new AudioPlayer({
      onPlayStart: () => {
        if (this.muteDuringPlayback) {
          this.capture?.setMuted(true);
        }
      },
      onPlayEnd: () => {
        if (this.muteDuringPlayback && this.capture && !this.capture.isMuted()) {
          // Already unmuted by user; nothing to do.
          return;
        }
        this.capture?.setMuted(false);
      },
    });

    const capture = new CaptureManager({
      audioChunkMs: result.audio.chunkIntervalMs,
      videoIntervalMs: result.video.frameIntervalMs,
      width: result.video.width,
      height: result.video.height,
    });
    this.capture = capture;

    try {
      const stream = await capture.start({
        onStream: (s) => this.callbacks.onLocalStream?.(s),
        onAudioChunk: (blob) => {
          if (!this.callSessionId || this.closed) {
            return;
          }
          void this.sendAudioChunk(blob);
        },
        onVideoFrame: (blob) => {
          if (!this.callSessionId || this.closed) {
            return;
          }
          void this.sendVideoFrame(blob);
        },
        onError: (err) => {
          this.setStatus("error", err.message);
        },
      });
      this.startVad(stream);
      this.startAsr();
    } catch (err) {
      this.setStatus("error", err instanceof Error ? err.message : String(err));
      this.cleanupLocalResources();
      void this.client
        .request("media.call.stop", { callSessionId: this.callSessionId })
        .catch(() => {});
      throw err;
    }
  }

  stop(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const callSessionId = this.callSessionId;
    this.cleanupLocalResources();
    this.callSessionId = null;
    this.setStatus("idle");
    if (callSessionId) {
      void this.client.request("media.call.stop", { callSessionId }).catch(() => {});
    }
  }

  endTurn(): void {
    if (!this.callSessionId || this.closed) {
      return;
    }
    if (this.turnPending) {
      return;
    }
    this.turnPending = true;
    // Browser ASR path: lock in the recognizer's accumulated text and send it
    // as `media.call.transcript { isFinal: true }`. Gateway short-circuits its
    // own STT for this turn and routes the text through the agent stub.
    // Falls back to the audio-chunk + server STT pipeline when ASR isn't
    // running (unsupported browser or recognizer error).
    console.error(`[mc-trace] endTurn fired asr=${!!this.asr}`);
    if (this.asr) {
      this.asr.finalize();
      // Safety: clear gate if onFinal didn't fire (empty transcript) so VAD
      // can keep working.
      setTimeout(() => {
        if (this.turnPending) {
          console.error("[mc-trace] turnPending stuck after finalize, clearing");
          this.turnPending = false;
        }
      }, 200);
      return;
    }
    void this.client
      .request("media.call.control", {
        callSessionId: this.callSessionId,
        type: "turn.end",
      })
      .catch(() => {});
  }

  setMuted(muted: boolean): void {
    this.capture?.setMuted(muted);
    this.vad?.setMuted(muted);
    if (!this.callSessionId) {
      return;
    }
    void this.client
      .request("media.call.control", {
        callSessionId: this.callSessionId,
        type: muted ? "audio.mute" : "audio.unmute",
      })
      .catch(() => {});
  }

  private startAsr(): void {
    if (this.asr || !isBrowserAsrSupported()) {
      return;
    }
    const asr = new BrowserAsr({
      onPartial: (text, lang) => {
        if (!this.callSessionId || this.closed || !text) return;
        void this.client
          .request("media.call.transcript", {
            callSessionId: this.callSessionId,
            text,
            isFinal: false,
            lang,
          })
          .catch(() => {});
      },
      onFinal: (text, _lang, _confidence) => {
        console.error(`[mc-trace] onFinal text=${JSON.stringify(text).slice(0, 80)}`);
        if (!this.callSessionId || this.closed) return;
        const trimmed = text.trim();
        if (!trimmed) {
          console.error("[mc-trace] onFinal empty -> clear gate, no chat.send");
          this.turnPending = false;
          return;
        }
        console.error(`[mc-trace] onFinal -> chat.send "${trimmed.slice(0, 60)}"`);
        // Bridge the recognized text into the regular chat pipeline so:
        //   1. the user's spoken turn lands in chat history (visible in the
        //      chat panel — user can scroll back through voice + text),
        //   2. the agent runs through the same chat.send path that text
        //      messages use (real LLM, not the M2 stub),
        //   3. agent reply streams via the existing `chat` event broadcast
        //      and renders in the chat panel.
        // Locally reset turnPending immediately so VAD can pick up the next
        // utterance while the agent is still streaming its reply.
        const idempotencyKey = `media-call:${this.callSessionId}:${Date.now()}`;
        void this.client
          .request("chat.send", {
            sessionKey: this.sessionKey,
            message: trimmed,
            idempotencyKey,
          })
          .catch((err) => {
            this.callbacks.onTranscript?.({
              role: "assistant",
              text: `[chat.send failed: ${err instanceof Error ? err.message : String(err)}]`,
              final: true,
            });
          })
          .finally(() => {
            this.turnPending = false;
          });
      },
      onError: (err) => {
        // Keep the call alive on ASR failure — VAD-driven endTurn will fall
        // back to media.call.control { turn.end } via the audio-chunk path.
        this.asr?.stop();
        this.asr = null;
        this.callbacks.onTranscript?.({
          role: "user",
          text: `[asr error: ${err}; falling back to server STT]`,
          final: false,
        });
      },
    });
    this.asr = asr;
    asr.start();
  }

  private startVad(stream: MediaStream): void {
    if (this.vad) {
      return;
    }
    try {
      this.vad = new VoiceActivityDetector(stream, {
        onTurnEnd: () => this.endTurn(),
      });
      this.vad.start();
    } catch {
      // Web Audio not available; rely on manual turn-end via the call button.
      this.vad = null;
    }
  }

  setVideoOff(off: boolean): void {
    this.capture?.setVideoOff(off);
    if (!this.callSessionId) {
      return;
    }
    void this.client
      .request("media.call.control", {
        callSessionId: this.callSessionId,
        type: off ? "video.off" : "video.on",
      })
      .catch(() => {});
  }

  private cleanupLocalResources(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.vad?.stop();
    this.vad = null;
    this.asr?.stop();
    this.asr = null;
    this.capture?.stop();
    this.capture = null;
    this.player?.close();
    this.player = null;
    this.callbacks.onLocalStream?.(null);
    this.turnPending = false;
  }

  private async sendAudioChunk(blob: Blob): Promise<void> {
    const callSessionId = this.callSessionId;
    if (!callSessionId) {
      return;
    }
    const audioBase64 = await blobToBase64(blob);
    if (!audioBase64) {
      return;
    }
    try {
      await this.client.request("media.call.audio", {
        callSessionId,
        audioBase64,
        seq: this.audioSeq,
        timestamp: Date.now(),
      });
      this.audioSeq += 1;
    } catch (err) {
      void err; // network blip; the next chunk will retry
    }
  }

  private async sendVideoFrame(blob: Blob): Promise<void> {
    const callSessionId = this.callSessionId;
    if (!callSessionId) {
      return;
    }
    const jpegBase64 = await blobToBase64(blob);
    if (!jpegBase64) {
      return;
    }
    try {
      await this.client.request("media.call.video", {
        callSessionId,
        jpegBase64,
        seq: this.videoSeq,
        timestamp: Date.now(),
      });
      this.videoSeq += 1;
    } catch (err) {
      void err;
    }
  }

  private handleServerEvent(event: MediaCallServerEvent): void {
    if (!this.callSessionId || event.callSessionId !== this.callSessionId) {
      return;
    }
    switch (event.type) {
      case "ready":
        this.setStatus("live");
        return;
      case "transcript.partial":
        if (event.text) {
          this.callbacks.onTranscript?.({ role: "user", text: event.text, final: false });
        }
        return;
      case "transcript.final":
        if (event.text) {
          this.callbacks.onTranscript?.({ role: "user", text: event.text, final: true });
        }
        return;
      case "agent.text":
        if (event.delta) {
          this.callbacks.onTranscript?.({
            role: "assistant",
            text: event.delta,
            final: Boolean(event.done),
          });
        }
        if (event.done) {
          this.setStatus("live");
        }
        return;
      case "agent.done":
        this.turnPending = false;
        this.setStatus("live");
        return;
      case "audio":
        if (event.audioBase64 && this.player) {
          void this.player.enqueue(base64ToBytes(event.audioBase64), event.mimeType);
        }
        return;
      case "session.error":
        this.turnPending = false;
        this.setStatus("error", event.message);
        return;
      case "session.close":
        if (!this.closed) {
          this.cleanupLocalResources();
          this.callSessionId = null;
          this.setStatus(event.reason === "error" ? "error" : "idle", event.reason);
        }
        return;
      default:
        return;
    }
  }

  private setStatus(status: MediaCallStatus, detail?: string): void {
    this.status = status;
    this.callbacks.onStatus?.(status, detail);
  }

  getStatus(): MediaCallStatus {
    return this.status;
  }
}
