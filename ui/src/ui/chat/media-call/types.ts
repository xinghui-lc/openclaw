// Browser-side mirror of src/gateway/protocol/schema/media-call.ts. Kept in
// this folder so the WS contract is colocated with the only consumer; the
// authoritative schema lives in the gateway protocol module.

export type MediaCallStatus =
  | "idle"
  | "connecting"
  | "live"
  | "thinking"
  | "reconnecting"
  | "error";

export type MediaCallTranscriptEntry = {
  role: "user" | "assistant";
  text: string;
  final: boolean;
};

export type MediaCallCallbacks = {
  onStatus?: (status: MediaCallStatus, detail?: string) => void;
  onTranscript?: (entry: MediaCallTranscriptEntry) => void;
  onLocalStream?: (stream: MediaStream | null) => void;
};

export type MediaCallStartResult = {
  callSessionId: string;
  audio: {
    inputEncoding: "webm-opus" | "pcm16";
    inputSampleRateHz: number;
    outputEncoding: "webm-opus" | "pcm16";
    outputSampleRateHz: number;
    chunkIntervalMs: number;
  };
  video: {
    enabled: boolean;
    frameIntervalMs: number;
    maxFrameBytes: number;
    width: number;
    height: number;
  };
  expiresAt: number;
};

export type MediaCallServerEvent =
  | { callSessionId: string; type: "ready" }
  | {
      callSessionId: string;
      type: "transcript.partial";
      text: string;
      stability?: number;
      turnId?: string;
    }
  | { callSessionId: string; type: "transcript.final"; text: string; turnId: string }
  | {
      callSessionId: string;
      type: "agent.text";
      delta: string;
      turnId: string;
      done?: boolean;
    }
  | {
      callSessionId: string;
      type: "agent.tool_call";
      name: string;
      args: unknown;
      turnId: string;
    }
  | { callSessionId: string; type: "agent.done"; turnId: string }
  | {
      callSessionId: string;
      type: "audio";
      audioBase64: string;
      seq?: number;
      mimeType?: string;
    }
  | {
      callSessionId: string;
      type: "session.error";
      code: string;
      message: string;
      retryable?: boolean;
    }
  | { callSessionId: string; type: "session.close"; reason?: string };
