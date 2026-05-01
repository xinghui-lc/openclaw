import { describe, expect, it } from "vitest";
import { createAudioTurnBuffer } from "./audio-segmenter.js";

function chunk(bytes: number, fill = 0xa5): Buffer {
  return Buffer.alloc(bytes, fill);
}

describe("createAudioTurnBuffer", () => {
  it("returns null on flush when nothing was fed", () => {
    const buf = createAudioTurnBuffer();
    expect(buf.flush()).toBeNull();
    expect(buf.isEmpty()).toBe(true);
  });

  it("aggregates chunks and reports size + chunk count", () => {
    const buf = createAudioTurnBuffer();
    buf.feed({ data: chunk(100), mimeType: "audio/webm;codecs=opus", timestamp: 1000 });
    buf.feed({ data: chunk(200), timestamp: 1200 });
    buf.feed({ data: chunk(50), timestamp: 1300 });
    expect(buf.size()).toBe(350);

    const flushed = buf.flush();
    expect(flushed).not.toBeNull();
    expect(flushed?.data.byteLength).toBe(350);
    expect(flushed?.chunkCount).toBe(3);
    expect(flushed?.mimeType).toBe("audio/webm;codecs=opus");
    expect(flushed?.durationMs).toBe(300);
    expect(flushed?.startTimestamp).toBe(1000);
    expect(flushed?.endTimestamp).toBe(1300);
  });

  it("clears state after flush so the next turn starts fresh", () => {
    const buf = createAudioTurnBuffer();
    buf.feed({ data: chunk(100) });
    expect(buf.flush()?.totalBytes).toBe(100);
    expect(buf.size()).toBe(0);
    expect(buf.isEmpty()).toBe(true);
    expect(buf.flush()).toBeNull();

    buf.feed({ data: chunk(50) });
    expect(buf.flush()?.totalBytes).toBe(50);
  });

  it("uses defaultMimeType when no chunk supplied one", () => {
    const buf = createAudioTurnBuffer({ defaultMimeType: "audio/test" });
    buf.feed({ data: chunk(10) });
    expect(buf.flush()?.mimeType).toBe("audio/test");
  });

  it("drops oldest chunks once maxBytes would be exceeded", () => {
    const buf = createAudioTurnBuffer({ maxBytes: 1024 });
    for (let i = 0; i < 8; i += 1) {
      buf.feed({ data: chunk(200, i + 1) });
    }
    // 8 * 200 = 1600 > 1024; oldest must have been dropped.
    const flushed = buf.flush();
    expect(flushed).not.toBeNull();
    expect(flushed!.totalBytes).toBeLessThanOrEqual(1024);
    expect(flushed!.totalBytes).toBeGreaterThan(0);
    // The most recently-fed fill byte (8) must survive the trim.
    expect(flushed!.data[flushed!.data.byteLength - 1]).toBe(8);
  });

  it("rejects an oversized single chunk and resets state instead of half-buffering", () => {
    const buf = createAudioTurnBuffer({ maxBytes: 256 });
    buf.feed({ data: chunk(100) });
    expect(buf.size()).toBe(100);
    buf.feed({ data: chunk(2000) }); // single chunk over the cap
    expect(buf.size()).toBe(0);
    expect(buf.flush()).toBeNull();
  });

  it("ignores empty chunks", () => {
    const buf = createAudioTurnBuffer();
    buf.feed({ data: Buffer.alloc(0) });
    expect(buf.isEmpty()).toBe(true);
    expect(buf.flush()).toBeNull();
  });

  it("reset() clears all state", () => {
    const buf = createAudioTurnBuffer();
    buf.feed({ data: chunk(100), mimeType: "audio/webm" });
    buf.reset();
    expect(buf.size()).toBe(0);
    expect(buf.flush()).toBeNull();
  });

  it("falls back to wall-clock duration when chunks have no timestamps", async () => {
    const buf = createAudioTurnBuffer();
    buf.feed({ data: chunk(10) });
    await new Promise((r) => setTimeout(r, 25));
    buf.feed({ data: chunk(10) });
    const flushed = buf.flush();
    expect(flushed).not.toBeNull();
    expect(flushed!.durationMs).toBeGreaterThanOrEqual(20);
  });
});
