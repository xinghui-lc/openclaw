#!/usr/bin/env node
// Volcengine Doubao Realtime Dialog: full audio round-trip smoke.
// Streams synthetic or recorded speech, captures server ASR / TTS / Chat events,
// and writes returned TTS audio to a PCM file for playback verification.
//
// Usage:
//   VOLC_APP_ID=... VOLC_ACCESS_KEY=... \
//     node extensions/volcengine/smoke-realtime-audio.mjs --say "你好，请介绍一下你自己"
//
//   ...or supply a raw 16kHz mono int16 LE PCM file:
//     node extensions/volcengine/smoke-realtime-audio.mjs --pcm /path/to/audio.pcm
//
// Output:
//   /tmp/volc-tts-out.pcm  (24kHz mono s16 LE — convert with `afconvert -f WAVE -d LEI16@24000 /tmp/volc-tts-out.pcm /tmp/volc-tts-out.wav`)

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

const ENDPOINT = "wss://openspeech.bytedance.com/api/v3/realtime/dialogue";
const FIXED_APP_KEY = "PlgvMymc7f3tQnJ6";
const RESOURCE_ID = "volc.speech.dialog";
const MSG_TYPE_FULL_CLIENT = 0b0001;
const MSG_TYPE_AUDIO_REQUEST = 0b0010;
const FLAG_HAS_EVENT = 0b0100;
const SER_RAW = 0b0000;
const SER_JSON = 0b0001;
const COMP_NONE = 0b0000;
const EVENT_NAMES = {
  1: "StartConnection",
  2: "FinishConnection",
  50: "ConnectionStarted",
  51: "ConnectionFailed",
  52: "ConnectionFinished",
  100: "StartSession",
  102: "FinishSession",
  150: "SessionStarted",
  152: "SessionFinished",
  153: "SessionFailed",
  200: "TaskRequest",
  251: "ConfigUpdated",
  350: "TTSSentenceStart",
  351: "TTSSentenceEnd",
  352: "TTSResponse",
  359: "TTSEnded",
  450: "ASRInfo",
  451: "ASRResponse",
  459: "ASREnded",
  550: "ChatResponse",
  553: "ChatTextQueryConfirmed",
  559: "ChatEnded",
  599: "DialogCommonError",
};
const CONNECT_CLASS = new Set([1, 2, 50, 51, 52]);

function encodeFrame({
  messageType,
  flags = 0,
  serialization = SER_JSON,
  compression = COMP_NONE,
  eventId,
  sessionId,
  payload,
}) {
  const payloadBuf = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload ?? {}), "utf8");
  const parts = [];
  const hdr = Buffer.alloc(4);
  hdr[0] = (1 << 4) | 1;
  hdr[1] = ((messageType & 0xf) << 4) | (flags & 0xf);
  hdr[2] = ((serialization & 0xf) << 4) | (compression & 0xf);
  hdr[3] = 0;
  parts.push(hdr);
  if ((flags & FLAG_HAS_EVENT) === FLAG_HAS_EVENT) {
    const b = Buffer.alloc(4);
    b.writeInt32BE(eventId, 0);
    parts.push(b);
  }
  if (sessionId !== undefined) {
    const sb = Buffer.from(sessionId, "utf8");
    const sz = Buffer.alloc(4);
    sz.writeUInt32BE(sb.length, 0);
    parts.push(sz, sb);
  }
  const ps = Buffer.alloc(4);
  ps.writeUInt32BE(payloadBuf.length, 0);
  parts.push(ps, payloadBuf);
  return Buffer.concat(parts);
}

function decodeFrame(buf) {
  const version = (buf[0] >> 4) & 0xf;
  const headerSize = buf[0] & 0xf;
  const messageType = (buf[1] >> 4) & 0xf;
  const flags = buf[1] & 0xf;
  const serialization = (buf[2] >> 4) & 0xf;
  const compression = buf[2] & 0xf;
  let cursor = headerSize * 4;
  const out = { version, headerSize, messageType, flags, serialization, compression };
  if (flags === 0b1111 || messageType === 0b1111) {
    out.code = buf.readUInt32BE(cursor);
    cursor += 4;
  }
  if (flags === 0b0001 || flags === 0b0010 || flags === 0b0011) {
    out.sequence = buf.readInt32BE(cursor);
    cursor += 4;
  }
  if ((flags & FLAG_HAS_EVENT) === FLAG_HAS_EVENT) {
    out.eventId = buf.readInt32BE(cursor);
    cursor += 4;
  }
  if (out.eventId !== undefined && !CONNECT_CLASS.has(out.eventId) && cursor + 4 <= buf.length) {
    const sidSize = buf.readUInt32BE(cursor);
    if (sidSize > 0 && sidSize < 1024 && cursor + 4 + sidSize <= buf.length) {
      cursor += 4;
      out.sessionId = buf.slice(cursor, cursor + sidSize).toString("utf8");
      cursor += sidSize;
    }
  }
  if (cursor + 4 <= buf.length) {
    const ps = buf.readUInt32BE(cursor);
    cursor += 4;
    const payload = buf.slice(cursor, cursor + ps);
    out.payloadBytes = ps;
    if (serialization === SER_JSON && ps > 0) {
      try {
        out.payload = JSON.parse(payload.toString("utf8"));
      } catch {
        out.payloadText = payload.toString("utf8");
      }
    } else if (ps > 0) {
      out.payloadRaw = payload;
    }
  }
  return out;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  return fallback;
}

async function runCmd(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    p.on("error", reject);
    p.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exit ${code}: ${stderr.slice(0, 200)}`));
    });
  });
}

async function synthesizeWithSay(text) {
  const aiff = path.join(tmpdir(), `volc-smoke-in-${process.pid}.aiff`);
  const pcm = path.join(tmpdir(), `volc-smoke-in-${process.pid}.pcm`);
  console.error(`[smoke] synthesizing input with 'say' → ${aiff}`);
  await runCmd("say", ["-o", aiff, text]);
  console.error(`[smoke] converting AIFF → 16kHz mono int16 LE PCM`);
  await runCmd("afconvert", ["-f", "caff", "-d", "LEI16@16000", "-c", "1", aiff, `${pcm}.caf`]);
  // afconvert .caf has a header; strip it by re-running afconvert to raw .data target.
  // Simpler: use sox-style via afconvert WAVE output then strip 44-byte header.
  const wav = path.join(tmpdir(), `volc-smoke-in-${process.pid}.wav`);
  await runCmd("afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff, wav]);
  const wavBuf = await fs.readFile(wav);
  const dataIdx = wavBuf.indexOf("data");
  const offset = dataIdx >= 0 ? dataIdx + 8 : 44;
  const pcmBuf = wavBuf.slice(offset);
  console.error(
    `[smoke] PCM input ready: ${pcmBuf.length} bytes (~${(pcmBuf.length / (16000 * 2)).toFixed(2)}s)`,
  );
  await fs.unlink(aiff).catch(() => {});
  await fs.unlink(wav).catch(() => {});
  await fs.unlink(`${pcm}.caf`).catch(() => {});
  return pcmBuf;
}

const appId = arg("--app-id", process.env.VOLC_APP_ID);
const accessKey = arg("--access-key", process.env.VOLC_ACCESS_KEY);
const sayText = arg("--say");
const pcmPath = arg("--pcm");
const outputPath = arg("--out", path.join(tmpdir(), "volc-tts-out.pcm"));
if (!appId || !accessKey) {
  console.error("missing --app-id / --access-key (or env VOLC_APP_ID / VOLC_ACCESS_KEY)");
  process.exit(2);
}
if (!sayText && !pcmPath) {
  console.error("missing --say <text> or --pcm <file>");
  process.exit(2);
}

let pcmInput;
if (sayText) {
  pcmInput = await synthesizeWithSay(sayText);
} else {
  pcmInput = await fs.readFile(pcmPath);
  console.error(`[smoke] loaded PCM ${pcmInput.length} bytes from ${pcmPath}`);
}

const ttsOut = createWriteStream(outputPath);
const sessionId = randomUUID();
const connectId = randomUUID();
console.error(`[smoke] session_id=${sessionId} connect_id=${connectId}`);
const ws = new WebSocket(ENDPOINT, {
  headers: {
    "X-Api-App-ID": appId,
    "X-Api-Access-Key": accessKey,
    "X-Api-Resource-Id": RESOURCE_ID,
    "X-Api-App-Key": FIXED_APP_KEY,
    "X-Api-Connect-Id": connectId,
  },
});

let sessionStarted = false;
let chatEnded = false;
let ttsEnded = false;
let ttsBytes = 0;
let userTranscript = "";
let assistantTranscript = "";

const timer = setTimeout(() => {
  console.error("[smoke] TIMEOUT after 30s");
  try {
    ws.close();
  } catch {}
  process.exit(1);
}, 30_000);

function send(buf) {
  ws.send(buf);
}

function sendStartConnection() {
  send(
    encodeFrame({
      messageType: MSG_TYPE_FULL_CLIENT,
      flags: FLAG_HAS_EVENT,
      eventId: 1,
      payload: "{}",
    }),
  );
}

function sendStartSession() {
  const payload = {
    tts: {
      audio_config: { channel: 1, format: "pcm_s16le", sample_rate: 24000 },
      speaker: "zh_female_vv_jupiter_bigtts",
    },
    dialog: { extra: { input_mod: "keep_alive", model: "1.2.1.1" } },
  };
  send(
    encodeFrame({
      messageType: MSG_TYPE_FULL_CLIENT,
      flags: FLAG_HAS_EVENT,
      eventId: 100,
      sessionId,
      payload: JSON.stringify(payload),
    }),
  );
}

async function streamAudio() {
  const CHUNK = 640; // 20ms @ 16kHz int16 mono
  console.error(`[smoke] streaming ${pcmInput.length} bytes in 20ms chunks`);
  for (let off = 0; off < pcmInput.length; off += CHUNK) {
    const chunk = pcmInput.slice(off, Math.min(off + CHUNK, pcmInput.length));
    send(
      encodeFrame({
        messageType: MSG_TYPE_AUDIO_REQUEST,
        flags: FLAG_HAS_EVENT,
        serialization: SER_RAW,
        compression: COMP_NONE,
        eventId: 200,
        sessionId,
        payload: chunk,
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
  }
  console.error("[smoke] audio stream finished — waiting for server response");
}

function finalize() {
  send(
    encodeFrame({
      messageType: MSG_TYPE_FULL_CLIENT,
      flags: FLAG_HAS_EVENT,
      eventId: 102,
      sessionId,
      payload: "{}",
    }),
  );
  setTimeout(() => {
    send(
      encodeFrame({
        messageType: MSG_TYPE_FULL_CLIENT,
        flags: FLAG_HAS_EVENT,
        eventId: 2,
        payload: "{}",
      }),
    );
    setTimeout(() => {
      ws.close();
      ttsOut.end();
      console.error(`\n[smoke] === SUMMARY ===`);
      console.error(`[smoke] user transcript: ${JSON.stringify(userTranscript)}`);
      console.error(`[smoke] assistant transcript: ${JSON.stringify(assistantTranscript)}`);
      console.error(
        `[smoke] TTS audio bytes received: ${ttsBytes} (${(ttsBytes / (24000 * 2)).toFixed(2)}s @ 24kHz)`,
      );
      console.error(`[smoke] saved to: ${outputPath}`);
      console.error(
        `[smoke] play with:  afplay <(afconvert -f WAVE -d LEI16@24000 ${outputPath} /dev/stdout)`,
      );
      console.error(
        `[smoke] or convert: afconvert -f WAVE -d LEI16@24000 ${outputPath} ${outputPath.replace(/\.pcm$/, ".wav")}`,
      );
      clearTimeout(timer);
      process.exit(ttsBytes > 0 ? 0 : 1);
    }, 400);
  }, 400);
}

ws.on("open", () => {
  console.error("[smoke] ws open");
  sendStartConnection();
});

ws.on("message", (data) => {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const f = decodeFrame(buf);
  const name = EVENT_NAMES[f.eventId] ?? `event-${f.eventId}`;
  if (f.eventId === 352) {
    // TTS audio chunk
    if (f.payloadRaw) {
      ttsBytes += f.payloadRaw.length;
      ttsOut.write(f.payloadRaw);
    }
    return; // don't log every audio chunk
  }
  console.error(
    `[smoke] ${name}(${f.eventId}) ${JSON.stringify(f.payload ?? f.payloadText ?? `<${f.payloadBytes} raw>`)}`,
  );
  if (f.eventId === 50) {
    sendStartSession();
  } else if (f.eventId === 150) {
    sessionStarted = true;
    streamAudio().catch((err) => console.error(`[smoke] stream error: ${err.message}`));
  } else if (f.eventId === 451) {
    const text = f.payload?.results?.[0]?.text;
    if (text) userTranscript = text;
  } else if (f.eventId === 550) {
    const text = f.payload?.content;
    if (text) assistantTranscript += text;
  } else if (f.eventId === 559) {
    chatEnded = true;
    if (ttsEnded) finalize();
  } else if (f.eventId === 359) {
    ttsEnded = true;
    if (chatEnded) finalize();
  } else if (f.eventId === 599 || f.eventId === 153) {
    console.error("[smoke] ✗ server error event");
    clearTimeout(timer);
    process.exit(1);
  }
});

ws.on("error", (err) => {
  console.error(`[smoke] ws error: ${err.message}`);
  clearTimeout(timer);
  process.exit(1);
});

ws.on("unexpected-response", (req, res) => {
  let body = "";
  res.on("data", (c) => {
    body += c.toString();
  });
  res.on("end", () => {
    console.error(`[smoke] unexpected-response ${res.statusCode}: ${body.slice(0, 300)}`);
    clearTimeout(timer);
    process.exit(1);
  });
});

ws.on("close", (code) => {
  console.error(`[smoke] ws close code=${code}`);
  ttsOut.end();
});
