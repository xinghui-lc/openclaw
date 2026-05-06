// Browser-side ASR using the Web Speech API (SpeechRecognition).
//
// Free, no server, runs in Chrome/Edge/Safari. Chrome routes audio through
// Google's recognition service transparently — the user pays nothing extra.
// On unsupported browsers (Firefox), `isSupported()` returns false and the
// caller falls back to the gateway's audio-chunk + STT pipeline.
//
// We deliberately do NOT use SpeechRecognition's own continuous listening
// timing; instead we let our existing browser VAD drive turn boundaries:
// each `endTurn()` finalizes the current ASR result and emits it as
// `isFinal: true` to the gateway.

interface SpeechRecognitionAlternative {
  readonly transcript: string;
  readonly confidence: number;
}
interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: SpeechRecognitionAlternative;
}
interface SpeechRecognitionResultListLike {
  readonly length: number;
  [index: number]: SpeechRecognitionResultLike;
}
interface SpeechRecognitionEventLike extends Event {
  readonly resultIndex: number;
  readonly results: SpeechRecognitionResultListLike;
}
interface SpeechRecognitionErrorEventLike extends Event {
  readonly error: string;
  readonly message?: string;
}
interface SpeechRecognitionLike extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  onresult: ((this: SpeechRecognitionLike, ev: SpeechRecognitionEventLike) => unknown) | null;
  onerror: ((this: SpeechRecognitionLike, ev: SpeechRecognitionErrorEventLike) => unknown) | null;
  onend: ((this: SpeechRecognitionLike, ev: Event) => unknown) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function resolveCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isBrowserAsrSupported(): boolean {
  return resolveCtor() !== null;
}

export type BrowserAsrCallbacks = {
  /** Fired on every interim result with the best-guess running transcript. */
  onPartial?: (text: string, lang: string) => void;
  /** Fired when finalize() locks in the latest accumulated text. */
  onFinal?: (text: string, lang: string, confidence: number) => void;
  /** Fired on recognition errors that are not "no-speech". */
  onError?: (err: string) => void;
};

export type BrowserAsrOptions = {
  lang?: string;
  /** Default true. */
  interimResults?: boolean;
};

/**
 * Wraps SpeechRecognition in continuous mode. The caller drives turn
 * boundaries via finalize() — typically wired to the same VAD turn-end that
 * stops the audio buffer in the gateway path.
 *
 * Lifecycle:
 *   start()     — begin listening; partial results stream via onPartial
 *   finalize()  — emit the current accumulated text as a final result; the
 *                 internal buffer resets, but the recognizer keeps listening
 *   stop()      — fully stop and tear down
 */
export class BrowserAsr {
  private rec: SpeechRecognitionLike | null = null;
  private readonly lang: string;
  private readonly interimResults: boolean;
  private accumulatedFinal = "";
  private latestInterim = "";
  private running = false;
  private restartScheduled = false;

  constructor(
    private readonly callbacks: BrowserAsrCallbacks,
    opts: BrowserAsrOptions = {},
  ) {
    this.lang = opts.lang ?? (typeof navigator !== "undefined" ? navigator.language : "en-US");
    this.interimResults = opts.interimResults !== false;
  }

  start(): void {
    if (this.running) return;
    const Ctor = resolveCtor();
    if (!Ctor) {
      this.callbacks.onError?.("SpeechRecognition not supported in this browser");
      return;
    }
    this.rec = new Ctor();
    this.rec.continuous = true;
    this.rec.interimResults = this.interimResults;
    this.rec.lang = this.lang;
    this.rec.maxAlternatives = 1;
    this.rec.onresult = (ev) => this.handleResult(ev);
    this.rec.onerror = (ev) => {
      // "no-speech" is normal during quiet periods — don't surface it.
      if (ev.error !== "no-speech" && ev.error !== "aborted") {
        this.callbacks.onError?.(ev.error || "speech recognition error");
      }
    };
    this.rec.onend = () => {
      // Chrome's continuous mode still terminates after long silences. If
      // we didn't ask to stop, restart so the recognizer stays live until
      // the call ends.
      if (this.running && !this.restartScheduled) {
        this.restartScheduled = true;
        setTimeout(() => {
          this.restartScheduled = false;
          if (this.running && this.rec) {
            try {
              this.rec.start();
            } catch {
              // Some browsers throw if start() is called while in an
              // intermediate state; another onend will retry.
            }
          }
        }, 200);
      }
    };
    this.running = true;
    try {
      this.rec.start();
    } catch (err) {
      this.running = false;
      this.callbacks.onError?.(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Lock in the current accumulated transcript as a final result and clear
   * the buffer. Recognition continues — call this from the VAD turn-end
   * handler so each utterance becomes one final transcript.
   */
  finalize(): void {
    const merged = `${this.accumulatedFinal} ${this.latestInterim}`.trim();
    this.accumulatedFinal = "";
    this.latestInterim = "";
    if (merged) {
      this.callbacks.onFinal?.(merged, this.lang, 1);
    }
  }

  stop(): void {
    // Order matters: clear handlers FIRST so the in-flight onend (which
    // would otherwise schedule a 200ms restart) is a no-op, then abort()
    // for immediate teardown (stop() is graceful and lets the recognizer
    // finalize, which keeps the mic indicator on for several seconds and
    // can collide with a fresh BrowserAsr instance the user opens after
    // toggling the call off and back on).
    this.running = false;
    const rec = this.rec;
    this.rec = null;
    this.accumulatedFinal = "";
    this.latestInterim = "";
    if (!rec) return;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    try {
      rec.abort();
    } catch {
      try {
        rec.stop();
      } catch {
        // no-op
      }
    }
  }

  private handleResult(ev: SpeechRecognitionEventLike): void {
    let interim = "";
    for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
      const result = ev.results[i];
      const alt = result?.[0];
      if (!alt) continue;
      if (result.isFinal) {
        this.accumulatedFinal = `${this.accumulatedFinal} ${alt.transcript}`.trim();
      } else {
        interim = `${interim} ${alt.transcript}`.trim();
      }
    }
    this.latestInterim = interim;
    const display = `${this.accumulatedFinal} ${interim}`.trim();
    if (display) {
      this.callbacks.onPartial?.(display, this.lang);
    }
  }
}
