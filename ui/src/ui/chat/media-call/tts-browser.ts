// Browser-side TTS using the Web Speech API (SpeechSynthesis).
//
// Free, offline-capable (each platform ships its own voices), and matched
// to the locale set by the caller. Used by the media-call session to speak
// the agent's chat reply when the user is in a voice call.
//
// We sentence-chunk the input so longer agent replies start playing while
// the rest is still streaming in. SpeechSynthesis can queue utterances —
// we just feed it whole sentences as we see them.

export type BrowserTtsCallbacks = {
  onPlayStart?: () => void;
  onPlayEnd?: () => void;
  onError?: (err: string) => void;
};

export type BrowserTtsOptions = {
  lang?: string;
  /** 0.1 – 10, browser default 1. */
  rate?: number;
  /** 0 – 1, browser default 1. */
  volume?: number;
  /** 0 – 2, browser default 1. */
  pitch?: number;
};

export function isBrowserTtsSupported(): boolean {
  return typeof window !== "undefined" && typeof window.speechSynthesis !== "undefined";
}

const SENTENCE_SPLIT_RE = /([.!?。！？]+|[\n\r])/;

export class BrowserTts {
  private readonly synth: SpeechSynthesis | null;
  private readonly callbacks: BrowserTtsCallbacks;
  private readonly opts: Required<Pick<BrowserTtsOptions, "rate" | "volume" | "pitch">> & {
    lang: string;
  };
  private active = 0;
  private pendingTail = "";
  private cancelled = false;
  private cachedVoice: SpeechSynthesisVoice | null = null;

  constructor(callbacks: BrowserTtsCallbacks, opts: BrowserTtsOptions = {}) {
    this.synth = isBrowserTtsSupported() ? window.speechSynthesis : null;
    this.callbacks = callbacks;
    this.opts = {
      lang: opts.lang ?? (typeof navigator !== "undefined" ? navigator.language : "en-US"),
      rate: opts.rate ?? 1,
      volume: opts.volume ?? 1,
      pitch: opts.pitch ?? 1,
    };
  }

  /**
   * Push more text to be spoken. Sentence-chunks so partial deltas can start
   * playing without waiting for the agent to finish streaming.
   */
  speak(text: string): void {
    if (!this.synth || !text) return;
    this.cancelled = false;
    const merged = `${this.pendingTail}${text}`;
    const parts = merged.split(SENTENCE_SPLIT_RE);
    // SENTENCE_SPLIT_RE keeps delimiters as separate parts (every other
    // entry is a delimiter when the regex captures it). Pair them back up
    // and only flush completed sentences; keep an incomplete tail buffered.
    let buffer = "";
    let lastFlushed = 0;
    for (let i = 0; i < parts.length; i += 1) {
      const piece = parts[i] ?? "";
      buffer += piece;
      const isDelimiter = i % 2 === 1; // odd indices are captured delimiters
      if (isDelimiter) {
        this.enqueue(buffer);
        buffer = "";
        lastFlushed = i + 1;
      }
    }
    this.pendingTail = parts.slice(lastFlushed).join("");
  }

  /**
   * Force-flush any pending sentence tail (e.g., on agent.done with no
   * trailing punctuation).
   */
  flush(): void {
    if (!this.synth) return;
    const tail = this.pendingTail.trim();
    this.pendingTail = "";
    if (tail) {
      this.enqueue(tail);
    }
  }

  /** Stop current and queued utterances; clear buffered tail. */
  cancel(): void {
    this.cancelled = true;
    this.pendingTail = "";
    this.synth?.cancel();
  }

  private enqueue(rawSentence: string): void {
    const sentence = rawSentence.trim();
    if (!sentence || !this.synth || this.cancelled) return;
    const utter = new SpeechSynthesisUtterance(sentence);
    utter.lang = this.opts.lang;
    utter.rate = this.opts.rate;
    utter.volume = this.opts.volume;
    utter.pitch = this.opts.pitch;
    const voice = this.resolveVoice();
    if (voice) utter.voice = voice;
    utter.onstart = () => {
      if (this.active === 0) this.callbacks.onPlayStart?.();
      this.active += 1;
    };
    utter.onend = () => {
      this.active = Math.max(0, this.active - 1);
      if (this.active === 0) this.callbacks.onPlayEnd?.();
    };
    utter.onerror = (ev) => {
      this.active = Math.max(0, this.active - 1);
      // "interrupted" / "canceled" are normal during cancel(); skip.
      const reason = (ev as SpeechSynthesisErrorEvent).error;
      if (reason !== "interrupted" && reason !== "canceled") {
        this.callbacks.onError?.(reason || "tts error");
      }
      if (this.active === 0) this.callbacks.onPlayEnd?.();
    };
    try {
      this.synth.speak(utter);
    } catch (err) {
      this.callbacks.onError?.(err instanceof Error ? err.message : String(err));
    }
  }

  private resolveVoice(): SpeechSynthesisVoice | null {
    if (!this.synth) return null;
    if (
      this.cachedVoice &&
      this.cachedVoice.lang.toLowerCase().startsWith(this.opts.lang.split("-")[0]!.toLowerCase())
    ) {
      return this.cachedVoice;
    }
    const voices = this.synth.getVoices();
    if (voices.length === 0) return null;
    const wantPrefix = this.opts.lang.split("-")[0]!.toLowerCase();
    const localVoices = voices.filter((v) => v.localService);
    const pool = localVoices.length > 0 ? localVoices : voices;
    this.cachedVoice =
      pool.find((v) => v.lang.toLowerCase() === this.opts.lang.toLowerCase()) ??
      pool.find((v) => v.lang.toLowerCase().startsWith(wantPrefix)) ??
      pool[0]!;
    return this.cachedVoice;
  }
}
