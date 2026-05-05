import { Type } from "typebox";
import { NonEmptyString } from "./primitives.js";

// Phase 1 transport: JSON-RPC over the existing gateway WS, with audio and
// video frames base64-encoded. A future Phase 2 transport (BytePlus RTC,
// native binary frames) will reuse the same relay/segmenter/sampler/agent
// pipeline by registering a different ingress — these schemas describe the
// browser → gateway wire only.

export const MediaCallStartParamsSchema = Type.Object(
  {
    sessionKey: Type.Optional(Type.String()),
    audio: Type.Optional(Type.Boolean()),
    video: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const MediaCallAudioContractSchema = Type.Object(
  {
    inputEncoding: Type.Union([Type.Literal("webm-opus"), Type.Literal("pcm16")]),
    inputSampleRateHz: Type.Integer({ minimum: 8000, maximum: 48000 }),
    outputEncoding: Type.Union([Type.Literal("webm-opus"), Type.Literal("pcm16")]),
    outputSampleRateHz: Type.Integer({ minimum: 8000, maximum: 48000 }),
    chunkIntervalMs: Type.Integer({ minimum: 20, maximum: 2000 }),
  },
  { additionalProperties: false },
);

const MediaCallVideoContractSchema = Type.Object(
  {
    enabled: Type.Boolean(),
    frameIntervalMs: Type.Integer({ minimum: 100, maximum: 5000 }),
    maxFrameBytes: Type.Integer({ minimum: 1024 }),
    width: Type.Integer({ minimum: 16 }),
    height: Type.Integer({ minimum: 16 }),
  },
  { additionalProperties: false },
);

export const MediaCallStartResultSchema = Type.Object(
  {
    callSessionId: NonEmptyString,
    audio: MediaCallAudioContractSchema,
    video: MediaCallVideoContractSchema,
    expiresAt: Type.Number(),
    resumeToken: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const MediaCallAudioFrameParamsSchema = Type.Object(
  {
    callSessionId: NonEmptyString,
    audioBase64: NonEmptyString,
    seq: Type.Optional(Type.Integer({ minimum: 0 })),
    timestamp: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
);

export const MediaCallVideoFrameParamsSchema = Type.Object(
  {
    callSessionId: NonEmptyString,
    jpegBase64: NonEmptyString,
    seq: Type.Optional(Type.Integer({ minimum: 0 })),
    timestamp: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
);

export const MediaCallControlParamsSchema = Type.Object(
  {
    callSessionId: NonEmptyString,
    type: Type.Union([
      Type.Literal("turn.end"),
      Type.Literal("audio.mute"),
      Type.Literal("audio.unmute"),
      Type.Literal("video.off"),
      Type.Literal("video.on"),
    ]),
  },
  { additionalProperties: false },
);

// Browser-side ASR (Web Speech API or local Whisper) sends final / interim
// transcripts directly instead of audio chunks. Gateway treats `isFinal: true`
// as a turn end and skips its own STT step.
export const MediaCallTranscriptParamsSchema = Type.Object(
  {
    callSessionId: NonEmptyString,
    text: Type.String(),
    isFinal: Type.Boolean(),
    lang: Type.Optional(Type.String()),
    confidence: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
);

export const MediaCallStopParamsSchema = Type.Object(
  {
    callSessionId: NonEmptyString,
    reason: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const MediaCallOkResultSchema = Type.Object(
  {
    ok: Type.Boolean(),
  },
  { additionalProperties: false },
);

// Server → client event payloads delivered on the existing event channel
// under the `media.call.event` topic. Discriminated by `type`.
export const MediaCallServerEventSchema = Type.Union([
  Type.Object(
    {
      callSessionId: NonEmptyString,
      type: Type.Literal("ready"),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      callSessionId: NonEmptyString,
      type: Type.Literal("transcript.partial"),
      text: Type.String(),
      stability: Type.Optional(Type.Number()),
      turnId: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      callSessionId: NonEmptyString,
      type: Type.Literal("transcript.final"),
      text: Type.String(),
      turnId: NonEmptyString,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      callSessionId: NonEmptyString,
      type: Type.Literal("agent.text"),
      delta: Type.String(),
      turnId: NonEmptyString,
      done: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      callSessionId: NonEmptyString,
      type: Type.Literal("agent.tool_call"),
      name: NonEmptyString,
      args: Type.Unknown(),
      turnId: NonEmptyString,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      callSessionId: NonEmptyString,
      type: Type.Literal("agent.done"),
      turnId: NonEmptyString,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      callSessionId: NonEmptyString,
      type: Type.Literal("audio"),
      audioBase64: NonEmptyString,
      seq: Type.Optional(Type.Integer({ minimum: 0 })),
      mimeType: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      callSessionId: NonEmptyString,
      type: Type.Literal("session.error"),
      code: NonEmptyString,
      message: Type.String(),
      retryable: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      callSessionId: NonEmptyString,
      type: Type.Literal("session.close"),
      reason: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
]);
