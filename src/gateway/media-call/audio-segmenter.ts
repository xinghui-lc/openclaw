// Per-session audio turn buffer. The browser does VAD client-side (Web Audio
// AnalyserNode) and signals turn boundaries via `media.call.control
// { type: "turn.end" }`; on the gateway we just aggregate the audio chunks
// arriving between session start (or the previous turn.end) and the next
// turn.end, then hand the concatenated bytes to an STT provider.
//
// Decoding webm-opus on the gateway would require pulling in a heavy native
// dep just to compute PCM energy; pushing VAD into the browser keeps Phase 1
// minimal. A future Phase 2 transport that delivers raw PCM can swap this
// module for an energy-threshold segmenter without touching relay.ts.

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024; // 4 MB — generous for ~30s of opus
const DEFAULT_MAX_DURATION_MS = 60_000;

export type AudioTurnChunkInput = {
  data: Buffer;
  mimeType?: string;
  timestamp?: number;
  seq?: number;
};

export type AudioTurnFlushed = {
  data: Buffer;
  mimeType: string;
  durationMs: number;
  chunkCount: number;
  totalBytes: number;
  startTimestamp?: number;
  endTimestamp?: number;
};

export type AudioTurnBuffer = {
  feed(chunk: AudioTurnChunkInput): void;
  flush(): AudioTurnFlushed | null;
  reset(): void;
  size(): number;
  isEmpty(): boolean;
};

export type AudioTurnBufferOptions = {
  maxBytes?: number;
  maxDurationMs?: number;
  defaultMimeType?: string;
};

export function createAudioTurnBuffer(opts: AudioTurnBufferOptions = {}): AudioTurnBuffer {
  const maxBytes = Math.max(1024, opts.maxBytes ?? DEFAULT_MAX_BYTES);
  const maxDurationMs = Math.max(500, opts.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
  const defaultMimeType = opts.defaultMimeType ?? "audio/webm;codecs=opus";

  let chunks: Buffer[] = [];
  let totalBytes = 0;
  let mimeType: string | undefined;
  let firstTimestamp: number | undefined;
  let lastTimestamp: number | undefined;
  let firstFeedAtMs: number | undefined;
  let lastFeedAtMs: number | undefined;

  function dropOldestUntilFits(incoming: number): void {
    while (chunks.length > 0 && totalBytes + incoming > maxBytes) {
      const dropped = chunks.shift();
      if (!dropped) break;
      totalBytes -= dropped.byteLength;
    }
  }

  return {
    feed(chunk) {
      if (!chunk.data || chunk.data.byteLength === 0) {
        return;
      }
      const now = Date.now();
      // If the buffer has been collecting for too long, eagerly drop old
      // chunks to honor the duration cap. The relay can still call flush() to
      // close out the turn cleanly.
      if (firstFeedAtMs !== undefined && now - firstFeedAtMs > maxDurationMs) {
        chunks = [];
        totalBytes = 0;
        firstTimestamp = undefined;
        firstFeedAtMs = undefined;
      }
      if (chunk.data.byteLength > maxBytes) {
        // A single chunk larger than the cap can never be buffered safely;
        // drop it and reset to avoid silently truncating the turn.
        chunks = [];
        totalBytes = 0;
        firstTimestamp = undefined;
        firstFeedAtMs = undefined;
        return;
      }
      dropOldestUntilFits(chunk.data.byteLength);
      chunks.push(chunk.data);
      totalBytes += chunk.data.byteLength;
      if (chunk.mimeType && !mimeType) {
        mimeType = chunk.mimeType;
      }
      if (firstTimestamp === undefined && chunk.timestamp !== undefined) {
        firstTimestamp = chunk.timestamp;
      }
      if (chunk.timestamp !== undefined) {
        lastTimestamp = chunk.timestamp;
      }
      if (firstFeedAtMs === undefined) {
        firstFeedAtMs = now;
      }
      lastFeedAtMs = now;
    },
    flush() {
      if (chunks.length === 0) {
        return null;
      }
      const data = Buffer.concat(chunks, totalBytes);
      const durationMs =
        firstTimestamp !== undefined && lastTimestamp !== undefined
          ? Math.max(0, lastTimestamp - firstTimestamp)
          : firstFeedAtMs !== undefined && lastFeedAtMs !== undefined
            ? Math.max(0, lastFeedAtMs - firstFeedAtMs)
            : 0;
      const flushed: AudioTurnFlushed = {
        data,
        mimeType: mimeType ?? defaultMimeType,
        durationMs,
        chunkCount: chunks.length,
        totalBytes,
        ...(firstTimestamp !== undefined ? { startTimestamp: firstTimestamp } : {}),
        ...(lastTimestamp !== undefined ? { endTimestamp: lastTimestamp } : {}),
      };
      chunks = [];
      totalBytes = 0;
      mimeType = undefined;
      firstTimestamp = undefined;
      lastTimestamp = undefined;
      firstFeedAtMs = undefined;
      lastFeedAtMs = undefined;
      return flushed;
    },
    reset() {
      chunks = [];
      totalBytes = 0;
      mimeType = undefined;
      firstTimestamp = undefined;
      lastTimestamp = undefined;
      firstFeedAtMs = undefined;
      lastFeedAtMs = undefined;
    },
    size() {
      return totalBytes;
    },
    isEmpty() {
      return chunks.length === 0;
    },
  };
}
