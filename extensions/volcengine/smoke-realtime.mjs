#!/usr/bin/env node
// Volcengine Doubao Realtime Dialog smoke test.
// Verifies binary frame layout + auth headers by sending StartConnection
// and waiting for ConnectionStarted from the server.
//
// Usage: node extensions/volcengine/smoke-realtime.mjs --app-id <ID> --access-key <KEY>
// Or: VOLC_APP_ID=... VOLC_ACCESS_KEY=... node extensions/volcengine/smoke-realtime.mjs

import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";

const ENDPOINT = "wss://openspeech.bytedance.com/api/v3/realtime/dialogue";
const FIXED_APP_KEY = "PlgvMymc7f3tQnJ6";
const RESOURCE_ID = "volc.speech.dialog";

const MSG_TYPE_FULL_CLIENT = 0b0001;
const MSG_TYPE_FULL_SERVER = 0b1001;
const MSG_TYPE_AUDIO_REQUEST = 0b0010;
const MSG_TYPE_AUDIO_RESPONSE = 0b1011;
const MSG_TYPE_ERROR = 0b1111;

const FLAG_NONE = 0b0000;
const FLAG_HAS_EVENT = 0b0100;
const FLAG_ERROR = 0b1111;

const SER_RAW = 0b0000;
const SER_JSON = 0b0001;
const COMP_NONE = 0b0000;

const EVENT_START_CONNECTION = 1;
const EVENT_FINISH_CONNECTION = 2;
const EVENT_CONNECTION_STARTED = 50;
const EVENT_CONNECTION_FAILED = 51;
const EVENT_CONNECTION_FINISHED = 52;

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
  201: "UpdateConfig",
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

// Server events that do NOT carry session_id in the optional fields.
const CONNECT_CLASS_EVENT_IDS = new Set([1, 2, 50, 51, 52]);

function encodeFrame(opts) {
  const {
    messageType,
    flags = FLAG_NONE,
    serialization = SER_JSON,
    compression = COMP_NONE,
    eventId,
    sessionId,
    payload,
  } = opts;
  const payloadBuf = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload ?? {}), "utf8");
  const parts = [];
  const header = Buffer.alloc(4);
  header[0] = (0b0001 << 4) | 0b0001; // version=1, header size=1 (4 bytes)
  header[1] = ((messageType & 0b1111) << 4) | (flags & 0b1111);
  header[2] = ((serialization & 0b1111) << 4) | (compression & 0b1111);
  header[3] = 0;
  parts.push(header);
  if ((flags & FLAG_HAS_EVENT) === FLAG_HAS_EVENT) {
    if (typeof eventId !== "number") {
      throw new Error("eventId required when FLAG_HAS_EVENT set");
    }
    const buf = Buffer.alloc(4);
    buf.writeInt32BE(eventId, 0);
    parts.push(buf);
  }
  if (sessionId) {
    const sidBuf = Buffer.from(sessionId, "utf8");
    const sizeBuf = Buffer.alloc(4);
    sizeBuf.writeUInt32BE(sidBuf.length, 0);
    parts.push(sizeBuf, sidBuf);
  }
  const payloadSize = Buffer.alloc(4);
  payloadSize.writeUInt32BE(payloadBuf.length, 0);
  parts.push(payloadSize, payloadBuf);
  return Buffer.concat(parts);
}

function decodeFrame(buf) {
  if (buf.length < 4) {
    throw new Error(`frame too short: ${buf.length}`);
  }
  const version = (buf[0] >> 4) & 0b1111;
  const headerSize = buf[0] & 0b1111;
  const messageType = (buf[1] >> 4) & 0b1111;
  const flags = buf[1] & 0b1111;
  const serialization = (buf[2] >> 4) & 0b1111;
  const compression = buf[2] & 0b1111;
  let cursor = headerSize * 4;
  const out = { version, headerSize, messageType, flags, serialization, compression };
  if (messageType === MSG_TYPE_ERROR || flags === FLAG_ERROR) {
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
  // For server frames, session events also carry session_id_size + session_id.
  if (
    out.eventId !== undefined &&
    !CONNECT_CLASS_EVENT_IDS.has(out.eventId) &&
    cursor + 4 <= buf.length
  ) {
    const sidSize = buf.readUInt32BE(cursor);
    if (sidSize > 0 && sidSize < 256 && cursor + 4 + sidSize <= buf.length) {
      cursor += 4;
      out.sessionId = buf.slice(cursor, cursor + sidSize).toString("utf8");
      cursor += sidSize;
    }
  }
  if (cursor + 4 <= buf.length) {
    const payloadSize = buf.readUInt32BE(cursor);
    cursor += 4;
    const payload = buf.slice(cursor, cursor + payloadSize);
    out.payloadBytes = payloadSize;
    if (serialization === SER_JSON && payloadSize > 0) {
      try {
        out.payload = JSON.parse(payload.toString("utf8"));
      } catch {
        out.payloadText = payload.toString("utf8");
      }
    } else if (payloadSize > 0) {
      out.payloadFirstBytes = payload.slice(0, Math.min(16, payloadSize));
    }
  }
  return out;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i >= 0 && i + 1 < process.argv.length) {
    return process.argv[i + 1];
  }
  return fallback;
}

const appId = arg("--app-id", process.env.VOLC_APP_ID);
const accessKey = arg("--access-key", process.env.VOLC_ACCESS_KEY);
if (!appId || !accessKey) {
  console.error("missing --app-id and --access-key (or VOLC_APP_ID / VOLC_ACCESS_KEY env)");
  process.exit(2);
}

const connectId = randomUUID();
console.error(`[smoke] connecting to ${ENDPOINT}`);
console.error(`[smoke] connect-id=${connectId}`);
const ws = new WebSocket(ENDPOINT, {
  headers: {
    "X-Api-App-ID": appId,
    "X-Api-Access-Key": accessKey,
    "X-Api-Resource-Id": RESOURCE_ID,
    "X-Api-App-Key": FIXED_APP_KEY,
    "X-Api-Connect-Id": connectId,
  },
});

let gotConnectionStarted = false;
const timer = setTimeout(() => {
  console.error("[smoke] TIMEOUT after 10s without ConnectionStarted");
  try {
    ws.close();
  } catch {}
  process.exit(1);
}, 10_000);

ws.on("upgrade", (msg) => {
  const logId = msg.headers["x-tt-logid"];
  console.error(`[smoke] upgrade ok, X-Tt-Logid=${logId ?? "(none)"}`);
});

ws.on("open", () => {
  console.error("[smoke] ws open, sending StartConnection");
  const frame = encodeFrame({
    messageType: MSG_TYPE_FULL_CLIENT,
    flags: FLAG_HAS_EVENT,
    serialization: SER_JSON,
    compression: COMP_NONE,
    eventId: EVENT_START_CONNECTION,
    payload: "{}",
  });
  console.error(`[smoke] sending ${frame.length} bytes: [${[...frame].join(" ")}]`);
  ws.send(frame);
});

ws.on("message", (data) => {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let decoded;
  try {
    decoded = decodeFrame(buf);
  } catch (err) {
    console.error(
      `[smoke] decode error: ${err.message}; raw=[${[...buf.slice(0, 32)].join(" ")}...]`,
    );
    return;
  }
  const eventName = EVENT_NAMES[decoded.eventId] ?? `event-${decoded.eventId ?? "?"}`;
  console.error(
    `[smoke] recv msgType=0b${decoded.messageType.toString(2).padStart(4, "0")} flags=0b${decoded.flags.toString(2).padStart(4, "0")} event=${eventName}(${decoded.eventId ?? "?"}) payload=${JSON.stringify(decoded.payload ?? decoded.payloadText ?? decoded.payloadFirstBytes ?? `<${decoded.payloadBytes ?? 0} bytes>`)}`,
  );
  if (decoded.eventId === EVENT_CONNECTION_STARTED) {
    gotConnectionStarted = true;
    console.error("[smoke] ✓ ConnectionStarted received — auth + frame layout OK");
    const sessionId = randomUUID();
    const startSessionPayload = {
      tts: {
        audio_config: { channel: 1, format: "pcm_s16le", sample_rate: 24000 },
        speaker: "zh_female_vv_jupiter_bigtts",
      },
      dialog: {
        extra: { input_mod: "keep_alive", model: "1.2.1.1" },
      },
    };
    const startSessionFrame = encodeFrame({
      messageType: MSG_TYPE_FULL_CLIENT,
      flags: FLAG_HAS_EVENT,
      serialization: SER_JSON,
      compression: COMP_NONE,
      eventId: 100,
      sessionId,
      payload: JSON.stringify(startSessionPayload),
    });
    console.error(
      `[smoke] sending StartSession session_id=${sessionId} (${startSessionFrame.length} bytes)`,
    );
    ws.send(startSessionFrame);
  }
  if (decoded.eventId === 150) {
    console.error("[smoke] ✓ SessionStarted received — StartSession payload OK");
    console.log("OK");
    const finSession = encodeFrame({
      messageType: MSG_TYPE_FULL_CLIENT,
      flags: FLAG_HAS_EVENT,
      eventId: 102,
      sessionId: decoded.sessionId ?? "",
      payload: "{}",
    });
    ws.send(finSession);
    setTimeout(() => {
      const finFrame = encodeFrame({
        messageType: MSG_TYPE_FULL_CLIENT,
        flags: FLAG_HAS_EVENT,
        eventId: EVENT_FINISH_CONNECTION,
        payload: "{}",
      });
      ws.send(finFrame);
      setTimeout(() => {
        ws.close();
        clearTimeout(timer);
        process.exit(0);
      }, 300);
    }, 300);
  }
  if (decoded.eventId === 153) {
    console.error(`[smoke] ✗ SessionFailed: ${JSON.stringify(decoded.payload ?? {})}`);
    console.log("SESSION_FAILED");
    clearTimeout(timer);
    process.exit(1);
  }
  if (decoded.eventId === 599) {
    console.error(`[smoke] ✗ DialogCommonError: ${JSON.stringify(decoded.payload ?? {})}`);
    console.log("DIALOG_ERROR");
    clearTimeout(timer);
    process.exit(1);
  }
  if (decoded.eventId === EVENT_CONNECTION_FAILED) {
    console.error("[smoke] ✗ ConnectionFailed");
    console.log("FAILED");
    clearTimeout(timer);
    process.exit(1);
  }
});

ws.on("error", (err) => {
  console.error(`[smoke] ws error: ${err.message}`);
  if (!gotConnectionStarted) {
    console.log("ERROR");
    clearTimeout(timer);
    process.exit(1);
  }
});

ws.on("close", (code, reason) => {
  console.error(`[smoke] ws close code=${code} reason=${reason?.toString?.() ?? ""}`);
  clearTimeout(timer);
  if (!gotConnectionStarted) {
    console.log("CLOSED");
    process.exit(1);
  }
});

ws.on("unexpected-response", (req, res) => {
  let body = "";
  res.on("data", (chunk) => {
    body += chunk.toString();
  });
  res.on("end", () => {
    console.error(
      `[smoke] unexpected-response status=${res.statusCode} body=${body.slice(0, 400)}`,
    );
    console.log("HTTP_ERROR");
    clearTimeout(timer);
    process.exit(1);
  });
});
