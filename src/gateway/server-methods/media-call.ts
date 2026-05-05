import {
  acceptBrowserTranscript,
  applyControl,
  createMediaCallSession,
  ingestAudio,
  ingestVideo,
  stopMediaCallSession,
} from "../media-call/relay.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateMediaCallAudioFrameParams,
  validateMediaCallControlParams,
  validateMediaCallStartParams,
  validateMediaCallStopParams,
  validateMediaCallTranscriptParams,
  validateMediaCallVideoFrameParams,
} from "../protocol/index.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayRequestHandlers } from "./types.js";

function unavailable(message: string) {
  return errorShape(ErrorCodes.UNAVAILABLE, message);
}

export const mediaCallHandlers: GatewayRequestHandlers = {
  "media.call.start": ({ params, respond, client, context }) => {
    if (!validateMediaCallStartParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid media.call.start params: ${formatValidationErrors(validateMediaCallStartParams.errors)}`,
        ),
      );
      return;
    }
    const connId = client?.connId;
    if (!connId) {
      respond(false, undefined, unavailable("media-call requires a connected client"));
      return;
    }
    try {
      const result = createMediaCallSession({
        context,
        connId,
        sessionKey: (params as { sessionKey?: string }).sessionKey,
      });
      respond(true, result, undefined);
    } catch (err) {
      respond(false, undefined, unavailable(formatForLog(err)));
    }
  },
  "media.call.audio": ({ params, respond, client }) => {
    if (!validateMediaCallAudioFrameParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid media.call.audio params: ${formatValidationErrors(validateMediaCallAudioFrameParams.errors)}`,
        ),
      );
      return;
    }
    const connId = client?.connId;
    if (!connId) {
      respond(false, undefined, unavailable("media-call requires a connected client"));
      return;
    }
    try {
      ingestAudio({
        callSessionId: params.callSessionId,
        connId,
        audioBase64: params.audioBase64,
        seq: params.seq,
        timestamp: params.timestamp,
      });
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, unavailable(formatForLog(err)));
    }
  },
  "media.call.video": ({ params, respond, client }) => {
    if (!validateMediaCallVideoFrameParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid media.call.video params: ${formatValidationErrors(validateMediaCallVideoFrameParams.errors)}`,
        ),
      );
      return;
    }
    const connId = client?.connId;
    if (!connId) {
      respond(false, undefined, unavailable("media-call requires a connected client"));
      return;
    }
    try {
      ingestVideo({
        callSessionId: params.callSessionId,
        connId,
        jpegBase64: params.jpegBase64,
        seq: params.seq,
        timestamp: params.timestamp,
      });
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, unavailable(formatForLog(err)));
    }
  },
  "media.call.control": ({ params, respond, client }) => {
    if (!validateMediaCallControlParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid media.call.control params: ${formatValidationErrors(validateMediaCallControlParams.errors)}`,
        ),
      );
      return;
    }
    const connId = client?.connId;
    if (!connId) {
      respond(false, undefined, unavailable("media-call requires a connected client"));
      return;
    }
    try {
      applyControl({
        callSessionId: params.callSessionId,
        connId,
        type: params.type,
      });
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, unavailable(formatForLog(err)));
    }
  },
  "media.call.transcript": ({ params, respond, client }) => {
    if (!validateMediaCallTranscriptParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid media.call.transcript params: ${formatValidationErrors(validateMediaCallTranscriptParams.errors)}`,
        ),
      );
      return;
    }
    const connId = client?.connId;
    if (!connId) {
      respond(false, undefined, unavailable("media-call requires a connected client"));
      return;
    }
    try {
      acceptBrowserTranscript({
        callSessionId: params.callSessionId,
        connId,
        text: params.text,
        isFinal: params.isFinal,
        ...(params.lang ? { lang: params.lang } : {}),
      });
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, unavailable(formatForLog(err)));
    }
  },
  "media.call.stop": ({ params, respond, client }) => {
    if (!validateMediaCallStopParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid media.call.stop params: ${formatValidationErrors(validateMediaCallStopParams.errors)}`,
        ),
      );
      return;
    }
    const connId = client?.connId;
    if (!connId) {
      respond(false, undefined, unavailable("media-call requires a connected client"));
      return;
    }
    try {
      stopMediaCallSession({
        callSessionId: params.callSessionId,
        connId,
      });
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, unavailable(formatForLog(err)));
    }
  },
};
