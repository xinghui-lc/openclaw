// Minimal jitter-buffer playback for server-streamed TTS audio chunks. The
// gateway sends each chunk as base64; the browser reassembles ordered Blobs
// and decodes them via AudioContext.decodeAudioData. Chunks are scheduled
// against a rolling playhead so cuts are inaudible. M3 will swap the decoder
// for an AudioWorklet + libopus.wasm if latency proves insufficient.

export type AudioPlayerCallbacks = {
  onPlayStart?: () => void;
  onPlayEnd?: () => void;
};

export class AudioPlayer {
  private context: AudioContext | null = null;
  private playhead = 0;
  private active = 0;
  private closed = false;
  private readonly sources = new Set<AudioBufferSourceNode>();

  constructor(private readonly callbacks: AudioPlayerCallbacks = {}) {}

  async enqueue(bytes: Uint8Array, mimeType: string | undefined): Promise<void> {
    if (this.closed) {
      return;
    }
    const ctx = this.ensureContext();
    let buffer: AudioBuffer;
    try {
      // Copy into a fresh ArrayBuffer so decodeAudioData isn't handed a view
      // backed by SharedArrayBuffer (which TS now flags) and so we don't
      // alias bytes still in flight.
      const copy = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(copy).set(bytes);
      buffer = await ctx.decodeAudioData(copy);
    } catch (err) {
      void err;
      void mimeType;
      return;
    }
    if (this.closed) {
      return;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime + 0.02, this.playhead);
    if (this.active === 0) {
      this.callbacks.onPlayStart?.();
    }
    this.active += 1;
    this.sources.add(source);
    source.addEventListener("ended", () => {
      this.sources.delete(source);
      this.active = Math.max(0, this.active - 1);
      if (this.active === 0 && !this.closed) {
        this.callbacks.onPlayEnd?.();
      }
    });
    source.start(startAt);
    this.playhead = startAt + buffer.duration;
  }

  flush(): void {
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        // already stopped
      }
    }
    this.sources.clear();
    this.active = 0;
    this.playhead = this.context?.currentTime ?? 0;
  }

  close(): void {
    this.closed = true;
    this.flush();
    void this.context?.close();
    this.context = null;
  }

  isPlaying(): boolean {
    return this.active > 0;
  }

  private ensureContext(): AudioContext {
    if (!this.context) {
      this.context = new AudioContext();
      this.playhead = this.context.currentTime;
    }
    return this.context;
  }
}
