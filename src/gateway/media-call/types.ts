// Phase-2 transport seam: business logic in this directory must depend only
// on these interfaces, never on the WS+JSON-base64 wire directly. A future
// alternative ingress (BytePlus RTC, native iOS/Android capture forwarded
// from a Mac gateway, etc.) registers a different MediaTransport without
// touching the segmenter / sampler / agent bridge.
//
// See README_demo.md §13 ("Phase 2 迁移接口预留").

import type { MediaCallServerEvent } from "../protocol/index.js";

export type AudioIngressFrame = {
  data: Buffer;
  /** Source-clock timestamp in ms, optional. */
  timestamp?: number;
  /** Monotonic sequence number for diagnostics, optional. */
  seq?: number;
};

export type VideoIngressFrame = {
  jpeg: Buffer;
  timestamp?: number;
  seq?: number;
};

export type AudioEgressChunk = {
  data: Buffer;
  mimeType?: string;
  seq?: number;
};

export type ControlSignal =
  | { kind: "turn.end" }
  | { kind: "audio.mute" }
  | { kind: "audio.unmute" }
  | { kind: "video.off" }
  | { kind: "video.on" };

export interface AudioIngress {
  push(frame: AudioIngressFrame): void;
  close(): void;
}

export interface VideoIngress {
  push(frame: VideoIngressFrame): void;
  close(): void;
}

export interface AudioEgress {
  send(chunk: AudioEgressChunk): void;
  isOpen(): boolean;
}

export interface MediaTransport {
  readonly callSessionId: string;
  /** Send a discriminated control-plane event back to the client. */
  emit(event: MediaCallServerEvent): void;
  /** Close the transport with a reason; idempotent. */
  close(reason: "completed" | "error" | "timeout"): void;
}

export type MediaCallAudioContract = {
  inputEncoding: "webm-opus" | "pcm16";
  inputSampleRateHz: number;
  outputEncoding: "webm-opus" | "pcm16";
  outputSampleRateHz: number;
  chunkIntervalMs: number;
};

export type MediaCallVideoContract = {
  enabled: boolean;
  frameIntervalMs: number;
  maxFrameBytes: number;
  width: number;
  height: number;
};

export const DEFAULT_AUDIO_CONTRACT: MediaCallAudioContract = {
  inputEncoding: "webm-opus",
  inputSampleRateHz: 16_000,
  outputEncoding: "webm-opus",
  outputSampleRateHz: 48_000,
  chunkIntervalMs: 200,
};

export const DEFAULT_VIDEO_CONTRACT: MediaCallVideoContract = {
  enabled: true,
  frameIntervalMs: 500,
  maxFrameBytes: 200_000,
  width: 640,
  height: 480,
};
