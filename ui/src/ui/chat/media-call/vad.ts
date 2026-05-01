// Browser-side voice activity detector. The gateway buffers audio per turn
// (see src/gateway/media-call/audio-segmenter.ts) and runs STT on `turn.end`;
// detecting the end of a turn here keeps the gateway free of any opus
// decoding burden.
//
// Algorithm: AnalyserNode in time domain → RMS over the latest frame; classify
// each ~50 ms slice as voiced/silent against an absolute threshold. After a
// voiced run of `minVoicedRunMs`, we look for `silenceMs` of continuous
// silence to fire `onTurnEnd`. A hard cap (`maxTurnMs`) keeps a turn from
// running away if the user never pauses.

export type VoiceActivityDetectorOptions = {
  silenceThreshold?: number; // 0..1 (RMS over int8 samples normalized)
  silenceMs?: number;
  minVoicedRunMs?: number;
  maxTurnMs?: number;
  pollIntervalMs?: number;
};

export type VoiceActivityCallbacks = {
  onTurnEnd: () => void;
  onActivity?: (active: boolean, level: number) => void;
};

const DEFAULTS: Required<VoiceActivityDetectorOptions> = {
  silenceThreshold: 0.02,
  silenceMs: 800,
  minVoicedRunMs: 300,
  maxTurnMs: 12_000,
  pollIntervalMs: 50,
};

type VadState =
  | { kind: "idle"; voicedSinceMs: number | null }
  | { kind: "speaking"; voicedSinceMs: number; lastVoicedAtMs: number };

export class VoiceActivityDetector {
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private timer: number | null = null;
  private buffer: Uint8Array<ArrayBuffer> | null = null;
  private state: VadState = { kind: "idle", voicedSinceMs: null };
  private opts: Required<VoiceActivityDetectorOptions>;
  private muted = false;

  constructor(
    private readonly stream: MediaStream,
    private readonly callbacks: VoiceActivityCallbacks,
    options: VoiceActivityDetectorOptions = {},
  ) {
    this.opts = { ...DEFAULTS, ...options };
  }

  start(): void {
    if (this.audioContext || this.muted) {
      return;
    }
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) {
      // Without Web Audio we can't run the VAD; the user can still tap the
      // call button to manually end a turn.
      return;
    }
    const ctx = new Ctor();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.4;
    const source = ctx.createMediaStreamSource(this.stream);
    source.connect(analyser);
    this.audioContext = ctx;
    this.analyser = analyser;
    this.source = source;
    this.buffer = new Uint8Array(new ArrayBuffer(analyser.fftSize));
    this.state = { kind: "idle", voicedSinceMs: null };
    this.timer = window.setInterval(() => this.tick(), this.opts.pollIntervalMs);
  }

  stop(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    try {
      this.source?.disconnect();
    } catch {
      // ignore
    }
    this.source = null;
    this.analyser = null;
    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
    }
    this.audioContext = null;
    this.buffer = null;
    this.state = { kind: "idle", voicedSinceMs: null };
  }

  setMuted(muted: boolean): void {
    if (this.muted === muted) {
      return;
    }
    this.muted = muted;
    if (muted) {
      this.stop();
    }
  }

  private tick(): void {
    const analyser = this.analyser;
    const buffer = this.buffer;
    if (!analyser || !buffer) {
      return;
    }
    analyser.getByteTimeDomainData(buffer);
    const level = computeRms(buffer);
    const voiced = level >= this.opts.silenceThreshold;
    this.callbacks.onActivity?.(voiced, level);
    const now = Date.now();
    if (this.state.kind === "idle") {
      if (voiced) {
        this.state = { kind: "speaking", voicedSinceMs: now, lastVoicedAtMs: now };
      }
      return;
    }
    if (voiced) {
      this.state.lastVoicedAtMs = now;
    }
    const turnDuration = now - this.state.voicedSinceMs;
    const silenceDuration = now - this.state.lastVoicedAtMs;
    if (turnDuration >= this.opts.minVoicedRunMs && silenceDuration >= this.opts.silenceMs) {
      this.state = { kind: "idle", voicedSinceMs: null };
      this.callbacks.onTurnEnd();
      return;
    }
    if (turnDuration >= this.opts.maxTurnMs) {
      this.state = { kind: "idle", voicedSinceMs: null };
      this.callbacks.onTurnEnd();
    }
  }
}

// RMS over int8 time-domain samples (range 0..255, midpoint 128). Returns a
// value in [0, 1]: divide each centered sample by 128 to normalize.
function computeRms(buffer: Uint8Array): number {
  if (buffer.length === 0) {
    return 0;
  }
  let sumSquares = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    const sample = (buffer[i]! - 128) / 128;
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / buffer.length);
}
