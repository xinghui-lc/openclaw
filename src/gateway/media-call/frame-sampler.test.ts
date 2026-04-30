import { describe, expect, it } from "vitest";
import { averageHash8x8, createFrameSampler, hammingDistance } from "./frame-sampler.js";

function jpegOf(byte: number, length = 256): Buffer {
  // Synthetic JPEG-like payload — the sampler does not decode, it only checks
  // the SOI marker upstream and runs a byte-level hash here.
  const buf = Buffer.alloc(length);
  buf.fill(byte);
  return buf;
}

function jpegPattern(seed: number, length = 256): Buffer {
  // Non-uniform payload so the byte-level average-hash actually produces
  // distinct buckets — uniform fills collapse to a degenerate hash.
  const buf = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) {
    buf[i] = (i * 31 + seed * 7) & 0xff;
  }
  return buf;
}

describe("frame-sampler hash primitives", () => {
  it("hammingDistance returns 0 for identical hashes", () => {
    expect(hammingDistance(0n, 0n)).toBe(0);
    expect(hammingDistance(0xffn, 0xffn)).toBe(0);
  });

  it("hammingDistance counts bit differences", () => {
    expect(hammingDistance(0b1010n, 0b0101n)).toBe(4);
    expect(hammingDistance(0b1111n, 0b0111n)).toBe(1);
  });

  it("averageHash8x8 is stable for identical input", () => {
    const a = jpegOf(0x42);
    const b = jpegOf(0x42);
    expect(averageHash8x8(a)).toBe(averageHash8x8(b));
  });

  it("averageHash8x8 differs for clearly different input", () => {
    const a = Buffer.from([0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00]);
    const b = Buffer.from([0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff]);
    expect(averageHash8x8(a)).not.toBe(averageHash8x8(b));
  });
});

describe("frame-sampler ring + dedupe", () => {
  it("stores accepted frames up to maxRingSize and rotates", () => {
    const sampler = createFrameSampler({ maxRingSize: 3, phashThreshold: 0 });
    for (let i = 0; i < 5; i += 1) {
      sampler.feed({ jpeg: jpegPattern(i + 1, 256) });
    }
    expect(sampler.size()).toBe(3);
    expect(sampler.metrics().stored).toBe(5);
  });

  it("drops near-duplicates by Hamming threshold", () => {
    const sampler = createFrameSampler({ phashThreshold: 64 });
    sampler.feed({ jpeg: jpegOf(0x10) });
    const drop = sampler.feed({ jpeg: jpegOf(0x10) });
    expect(drop).toEqual({ stored: false, reason: "duplicate" });
    expect(sampler.metrics().dedupDrops).toBe(1);
  });

  it("rejects oversize frames", () => {
    const sampler = createFrameSampler({ maxFrameBytes: 100 });
    const result = sampler.feed({ jpeg: jpegOf(0x20, 200) });
    expect(result).toEqual({ stored: false, reason: "oversize" });
    expect(sampler.metrics().oversizeDrops).toBe(1);
    expect(sampler.size()).toBe(0);
  });

  it("pickLatest returns null when last frame is older than maxAgeMs", () => {
    let now = 1_000;
    const sampler = createFrameSampler({ now: () => now });
    sampler.feed({ jpeg: jpegOf(0x30) });
    now += 10_000;
    expect(sampler.pickLatest({ maxAgeMs: 500 })).toBeNull();
  });

  it("pickLatest returns the most recent frame within window", () => {
    let now = 0;
    const sampler = createFrameSampler({ now: () => now, phashThreshold: 0 });
    sampler.feed({ jpeg: jpegOf(0x40) });
    now += 100;
    sampler.feed({ jpeg: jpegOf(0x80) });
    const picked = sampler.pickLatest({ maxAgeMs: 1000 });
    expect(picked).not.toBeNull();
    expect(picked?.jpeg.length).toBeGreaterThan(0);
  });

  it("reset() clears the ring", () => {
    const sampler = createFrameSampler();
    sampler.feed({ jpeg: jpegOf(0x50) });
    sampler.reset();
    expect(sampler.size()).toBe(0);
  });
});
