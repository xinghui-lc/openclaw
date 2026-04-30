// Pure browser capture: getUserMedia → audio chunks (MediaRecorder, WebM/Opus)
// + video JPEG snapshots (offscreen canvas). No WebRTC peer connection: the
// frames are forwarded to the gateway over the existing JSON-RPC WS, so this
// works inside the bundled webchat without a SFU or external RTC provider.

export type CaptureManagerOptions = {
  audioChunkMs?: number;
  videoIntervalMs?: number;
  width?: number;
  height?: number;
  jpegQuality?: number;
  audioConstraints?: MediaTrackConstraints;
  videoConstraints?: MediaTrackConstraints;
};

export type CaptureCallbacks = {
  onAudioChunk: (blob: Blob) => void;
  onVideoFrame: (blob: Blob) => void;
  onStream?: (stream: MediaStream) => void;
  onError?: (error: Error) => void;
};

const DEFAULTS: Required<Omit<CaptureManagerOptions, "audioConstraints" | "videoConstraints">> = {
  audioChunkMs: 200,
  videoIntervalMs: 500,
  width: 640,
  height: 480,
  jpegQuality: 0.7,
};

export class CaptureManager {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private frameTimer: number | null = null;
  private hiddenVideo: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private muted = false;
  private videoOff = false;
  private stopping = false;

  constructor(private readonly options: CaptureManagerOptions = {}) {}

  async start(callbacks: CaptureCallbacks): Promise<MediaStream> {
    if (this.stream) {
      throw new Error("CaptureManager already started");
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Media call requires browser microphone & camera access");
    }
    const merged = { ...DEFAULTS, ...this.options };
    const constraints: MediaStreamConstraints = {
      audio: this.options.audioConstraints ?? {
        sampleRate: 16_000,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: this.options.videoConstraints ?? {
        width: merged.width,
        height: merged.height,
        frameRate: 15,
        facingMode: "user",
      },
    };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    this.stream = stream;
    callbacks.onStream?.(stream);

    this.startAudioRecorder(merged.audioChunkMs, callbacks);
    await this.startVideoSampler(
      merged.videoIntervalMs,
      merged.width,
      merged.height,
      merged.jpegQuality,
      callbacks,
    );
    return stream;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.stream?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
  }

  isMuted(): boolean {
    return this.muted;
  }

  setVideoOff(off: boolean): void {
    this.videoOff = off;
    this.stream?.getVideoTracks().forEach((track) => {
      track.enabled = !off;
    });
    if (off && this.frameTimer !== null) {
      window.clearInterval(this.frameTimer);
      this.frameTimer = null;
    }
  }

  isVideoOff(): boolean {
    return this.videoOff;
  }

  stop(): void {
    this.stopping = true;
    if (this.frameTimer !== null) {
      window.clearInterval(this.frameTimer);
      this.frameTimer = null;
    }
    if (this.recorder && this.recorder.state !== "inactive") {
      try {
        this.recorder.stop();
      } catch {
        // ignore — recorder may already be torn down
      }
    }
    this.recorder = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    if (this.hiddenVideo) {
      this.hiddenVideo.srcObject = null;
      this.hiddenVideo.remove();
      this.hiddenVideo = null;
    }
    this.canvas = null;
  }

  private startAudioRecorder(chunkMs: number, callbacks: CaptureCallbacks): void {
    const stream = this.stream;
    if (!stream) {
      return;
    }
    const audioTrack = stream.getAudioTracks()[0];
    if (!audioTrack) {
      return;
    }
    const audioOnly = new MediaStream([audioTrack]);
    const mimeType = pickAudioMimeType();
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(
        audioOnly,
        mimeType ? { mimeType, audioBitsPerSecond: 24_000 } : { audioBitsPerSecond: 24_000 },
      );
    } catch (err) {
      callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    recorder.addEventListener("dataavailable", (event) => {
      if (this.stopping || this.muted) {
        return;
      }
      const blob = (event as BlobEvent).data;
      if (blob && blob.size > 0) {
        callbacks.onAudioChunk(blob);
      }
    });
    recorder.addEventListener("error", (event) => {
      callbacks.onError?.(new Error(`MediaRecorder error: ${String(event)}`));
    });
    recorder.start(chunkMs);
    this.recorder = recorder;
  }

  private async startVideoSampler(
    intervalMs: number,
    width: number,
    height: number,
    quality: number,
    callbacks: CaptureCallbacks,
  ): Promise<void> {
    const stream = this.stream;
    if (!stream || stream.getVideoTracks().length === 0) {
      return;
    }
    const video = document.createElement("video");
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    video.style.display = "none";
    document.body.append(video);
    try {
      await video.play();
    } catch (err) {
      callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
    this.hiddenVideo = video;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    this.canvas = canvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      callbacks.onError?.(new Error("Cannot acquire 2D canvas for video sampling"));
      return;
    }
    this.frameTimer = window.setInterval(() => {
      if (this.stopping || this.videoOff) {
        return;
      }
      try {
        ctx.drawImage(video, 0, 0, width, height);
      } catch {
        return;
      }
      canvas.toBlob(
        (blob) => {
          if (!blob || this.stopping || this.videoOff) {
            return;
          }
          callbacks.onVideoFrame(blob);
        },
        "image/jpeg",
        quality,
      );
    }, intervalMs);
  }
}

function pickAudioMimeType(): string | null {
  if (typeof MediaRecorder === "undefined") {
    return null;
  }
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  for (const candidate of candidates) {
    if (MediaRecorder.isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return null;
}
