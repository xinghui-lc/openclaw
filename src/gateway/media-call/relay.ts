import { randomUUID } from "node:crypto";
import type { MediaCallServerEvent } from "../protocol/index.js";
import type { GatewayRequestContext } from "../server-methods/shared-types.js";
import { createFrameSampler, type FrameSampler } from "./frame-sampler.js";
import {
  DEFAULT_AUDIO_CONTRACT,
  DEFAULT_VIDEO_CONTRACT,
  type MediaCallAudioContract,
  type MediaCallVideoContract,
  type MediaTransport,
} from "./types.js";

const RELAY_EVENT_TOPIC = "media.call.event";
const SESSION_TTL_MS = 30 * 60 * 1000;
const IDLE_TIMEOUT_MS = 120 * 1000;
const MAX_AUDIO_BASE64_BYTES = 512 * 1024;
const MAX_VIDEO_BASE64_BYTES = 300 * 1024; // ≈ 200KB raw, base64 inflates ~33%
const MAX_SESSIONS_PER_CONN = 2;
const MAX_SESSIONS_GLOBAL = 10;

type CallSession = {
  id: string;
  connId: string;
  context: GatewayRequestContext;
  sessionKey: string | undefined;
  audio: MediaCallAudioContract;
  video: MediaCallVideoContract;
  sampler: FrameSampler;
  expiresAtMs: number;
  ttlTimer: ReturnType<typeof setTimeout>;
  idleTimer: ReturnType<typeof setTimeout>;
  lastInputAtMs: number;
  closed: boolean;
};

const sessions = new Map<string, CallSession>();

function emit(session: CallSession, event: MediaCallServerEvent): void {
  session.context.broadcastToConnIds(RELAY_EVENT_TOPIC, event, new Set([session.connId]), {
    dropIfSlow: true,
  });
}

function teardown(session: CallSession, reason: "completed" | "error" | "timeout"): void {
  if (session.closed) {
    return;
  }
  session.closed = true;
  clearTimeout(session.ttlTimer);
  clearTimeout(session.idleTimer);
  sessions.delete(session.id);
  emit(session, {
    callSessionId: session.id,
    type: "session.close",
    reason,
  });
}

function bumpIdle(session: CallSession): void {
  session.lastInputAtMs = Date.now();
  clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => teardown(session, "timeout"), IDLE_TIMEOUT_MS);
  session.idleTimer.unref?.();
}

function countForConn(connId: string): number {
  let count = 0;
  for (const session of sessions.values()) {
    if (session.connId === connId) {
      count += 1;
    }
  }
  return count;
}

function enforceLimits(connId: string): void {
  if (sessions.size >= MAX_SESSIONS_GLOBAL) {
    throw new Error("Too many active media-call sessions");
  }
  if (countForConn(connId) >= MAX_SESSIONS_PER_CONN) {
    throw new Error("Too many active media-call sessions for this connection");
  }
}

export type CreateMediaCallSessionParams = {
  context: GatewayRequestContext;
  connId: string;
  sessionKey: string | undefined;
  audio?: Partial<MediaCallAudioContract>;
  video?: Partial<MediaCallVideoContract>;
};

export type CreateMediaCallSessionResult = {
  callSessionId: string;
  audio: MediaCallAudioContract;
  video: MediaCallVideoContract;
  expiresAt: number;
};

export function createMediaCallSession(
  params: CreateMediaCallSessionParams,
): CreateMediaCallSessionResult {
  enforceLimits(params.connId);
  const id = randomUUID();
  const expiresAtMs = Date.now() + SESSION_TTL_MS;
  const audio: MediaCallAudioContract = { ...DEFAULT_AUDIO_CONTRACT, ...params.audio };
  const video: MediaCallVideoContract = { ...DEFAULT_VIDEO_CONTRACT, ...params.video };

  const session: CallSession = {
    id,
    connId: params.connId,
    context: params.context,
    sessionKey: params.sessionKey,
    audio,
    video,
    sampler: createFrameSampler({ maxFrameBytes: video.maxFrameBytes }),
    expiresAtMs,
    closed: false,
    lastInputAtMs: Date.now(),
    ttlTimer: setTimeout(
      () => {
        const active = sessions.get(id);
        if (active) {
          teardown(active, "completed");
        }
      },
      Math.max(0, expiresAtMs - Date.now()),
    ),
    idleTimer: setTimeout(() => {
      const active = sessions.get(id);
      if (active) {
        teardown(active, "timeout");
      }
    }, IDLE_TIMEOUT_MS),
  };
  session.ttlTimer.unref?.();
  session.idleTimer.unref?.();
  sessions.set(id, session);
  // Defer the ready event so the caller's respond() lands first.
  queueMicrotask(() => {
    if (!session.closed) {
      emit(session, { callSessionId: id, type: "ready" });
    }
  });
  return {
    callSessionId: id,
    audio,
    video,
    expiresAt: Math.floor(expiresAtMs / 1000),
  };
}

function getSession(callSessionId: string, connId: string): CallSession {
  const session = sessions.get(callSessionId);
  if (!session || session.connId !== connId || session.closed) {
    throw new Error("Unknown media-call session");
  }
  if (Date.now() > session.expiresAtMs) {
    teardown(session, "completed");
    throw new Error("Media-call session expired");
  }
  return session;
}

export function ingestAudio(params: {
  callSessionId: string;
  connId: string;
  audioBase64: string;
  seq?: number;
  timestamp?: number;
}): void {
  if (params.audioBase64.length > MAX_AUDIO_BASE64_BYTES) {
    throw new Error("Media-call audio frame too large");
  }
  const session = getSession(params.callSessionId, params.connId);
  bumpIdle(session);
  // M1 stub: audio is accepted but not yet routed through a segmenter / STT.
  // M2 wires AudioSegmenter + VAD + STT here. We keep the buffer reachable in
  // a Phase-2 swap point by going through the AudioIngress interface in the
  // followup commit.
  void Buffer.from(params.audioBase64, "base64");
}

export function ingestVideo(params: {
  callSessionId: string;
  connId: string;
  jpegBase64: string;
  seq?: number;
  timestamp?: number;
}): void {
  if (params.jpegBase64.length > MAX_VIDEO_BASE64_BYTES) {
    throw new Error("Media-call video frame too large");
  }
  const session = getSession(params.callSessionId, params.connId);
  bumpIdle(session);
  const jpeg = Buffer.from(params.jpegBase64, "base64");
  // Cheap JPEG sniff so we don't push arbitrary binary into the sampler.
  if (jpeg.length < 3 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) {
    throw new Error("Media-call video frame is not a JPEG");
  }
  session.sampler.feed({
    jpeg,
    seq: params.seq,
    timestamp: params.timestamp,
  });
}

export function applyControl(params: {
  callSessionId: string;
  connId: string;
  type: "turn.end" | "audio.mute" | "audio.unmute" | "video.off" | "video.on";
}): void {
  const session = getSession(params.callSessionId, params.connId);
  bumpIdle(session);
  if (params.type === "turn.end") {
    // M1 stub: no STT / agent dispatch yet. Echo a synthetic transcript so
    // the UI plumbing can be exercised end-to-end. M3 replaces this with the
    // real AgentBridge.
    const turnId = randomUUID();
    emit(session, {
      callSessionId: session.id,
      type: "transcript.final",
      text: "(turn captured — STT pending)",
      turnId,
    });
    emit(session, {
      callSessionId: session.id,
      type: "agent.text",
      delta: "Media-call pipeline up; STT/VLM/TTS land in M2/M3.",
      turnId,
      done: true,
    });
    emit(session, {
      callSessionId: session.id,
      type: "agent.done",
      turnId,
    });
  }
  if (params.type === "video.off") {
    session.sampler.reset();
  }
}

export function stopMediaCallSession(params: { callSessionId: string; connId: string }): void {
  const session = sessions.get(params.callSessionId);
  if (!session || session.connId !== params.connId) {
    throw new Error("Unknown media-call session");
  }
  teardown(session, "completed");
}

export function clearMediaCallSessionsForTest(): void {
  for (const session of sessions.values()) {
    clearTimeout(session.ttlTimer);
    clearTimeout(session.idleTimer);
  }
  sessions.clear();
}

export function _internalGetSessionMetricsForTest(
  callSessionId: string,
): { sampler: ReturnType<FrameSampler["metrics"]> } | null {
  const session = sessions.get(callSessionId);
  if (!session) {
    return null;
  }
  return { sampler: session.sampler.metrics() };
}

// Phase-2 transport adapter: a non-WS ingress (e.g. iOS app forwarded through
// a Mac gateway) constructs a `MediaTransport` over its own channel and drives
// the same relay through the public functions above. The transport interface
// is exported here so future implementations can satisfy it without depending
// on the WS-specific helpers.
export type { MediaTransport };
