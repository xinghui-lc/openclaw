import type { VideoIngressFrame } from "./types.js";

// Phase-1 frame sampler. Stores up to `maxRingSize` recent JPEG frames and
// drops near-duplicates by perceptual hash (8x8 average-hash, Hamming
// distance ≤ phashThreshold). Fancier pHash / dHash variants can land later
// without changing the public surface.

export type FrameSamplerOptions = {
  maxRingSize?: number;
  phashThreshold?: number;
  maxFrameBytes?: number;
  maxAgeMsOnPick?: number;
  /** Override the clock for tests. */
  now?: () => number;
};

type StoredFrame = {
  jpeg: Buffer;
  hash: bigint;
  receivedAtMs: number;
  timestamp?: number;
  seq?: number;
};

export interface FrameSampler {
  feed(frame: VideoIngressFrame): { stored: boolean; reason?: string };
  pickLatest(opts?: { maxAgeMs?: number }): StoredFrame | null;
  size(): number;
  reset(): void;
  metrics(): { dedupDrops: number; oversizeDrops: number; stored: number };
}

const DEFAULT_RING = 10;
const DEFAULT_PHASH_THRESHOLD = 5;
const DEFAULT_MAX_FRAME_BYTES = 200_000;
const DEFAULT_MAX_AGE_MS_ON_PICK = 1500;

export function createFrameSampler(opts: FrameSamplerOptions = {}): FrameSampler {
  const maxRingSize = opts.maxRingSize ?? DEFAULT_RING;
  const phashThreshold = opts.phashThreshold ?? DEFAULT_PHASH_THRESHOLD;
  const maxFrameBytes = opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const defaultMaxAgeMs = opts.maxAgeMsOnPick ?? DEFAULT_MAX_AGE_MS_ON_PICK;
  const now = opts.now ?? Date.now;
  const ring: StoredFrame[] = [];
  let dedupDrops = 0;
  let oversizeDrops = 0;
  let stored = 0;

  function pushFrame(frame: StoredFrame) {
    ring.push(frame);
    if (ring.length > maxRingSize) {
      ring.shift();
    }
    stored += 1;
  }

  return {
    feed(frame) {
      if (frame.jpeg.length > maxFrameBytes) {
        oversizeDrops += 1;
        return { stored: false, reason: "oversize" };
      }
      const hash = averageHash8x8(frame.jpeg);
      const last = ring.length > 0 ? ring[ring.length - 1] : null;
      if (last && hammingDistance(last.hash, hash) <= phashThreshold) {
        dedupDrops += 1;
        return { stored: false, reason: "duplicate" };
      }
      pushFrame({
        jpeg: frame.jpeg,
        hash,
        receivedAtMs: now(),
        timestamp: frame.timestamp,
        seq: frame.seq,
      });
      return { stored: true };
    },
    pickLatest(pickOpts) {
      const maxAgeMs = pickOpts?.maxAgeMs ?? defaultMaxAgeMs;
      if (ring.length === 0) {
        return null;
      }
      const latest = ring[ring.length - 1]!;
      if (now() - latest.receivedAtMs > maxAgeMs) {
        return null;
      }
      return latest;
    },
    size() {
      return ring.length;
    },
    reset() {
      ring.length = 0;
    },
    metrics() {
      return { dedupDrops, oversizeDrops, stored };
    },
  };
}

// Average-hash: decode JPEG dimensions are unknown without a real decoder, so
// we use a byte-level rolling hash as a stand-in for Phase 1 — it's not a true
// perceptual hash but it does fold near-identical encodings (bit-flip noise)
// in practice. M2 will swap this for a real luminance-grid average-hash via
// sharp/jimp on the gateway side.
export function averageHash8x8(buf: Buffer): bigint {
  // 64 buckets, each fed by a strided read across the buffer.
  const buckets = new Array<number>(64).fill(0);
  const counts = new Array<number>(64).fill(0);
  if (buf.length === 0) {
    return 0n;
  }
  const stride = Math.max(1, Math.floor(buf.length / 64));
  for (let i = 0; i < buf.length; i += 1) {
    const idx = Math.min(63, Math.floor(i / stride));
    buckets[idx]! += buf[i]!;
    counts[idx]! += 1;
  }
  const means = buckets.map((sum, i) => (counts[i]! > 0 ? sum / counts[i]! : 0));
  const overall = means.reduce((acc, v) => acc + v, 0) / means.length;
  let bits = 0n;
  for (let i = 0; i < 64; i += 1) {
    if ((means[i] ?? 0) >= overall) {
      bits |= 1n << BigInt(i);
    }
  }
  return bits;
}

export function hammingDistance(a: bigint, b: bigint): number {
  let x = a ^ b;
  let count = 0;
  while (x !== 0n) {
    x &= x - 1n;
    count += 1;
  }
  return count;
}
