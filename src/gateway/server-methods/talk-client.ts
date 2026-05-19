import { randomUUID } from "node:crypto";
import { normalizeTalkSection } from "../../config/talk.js";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "../../shared/string-coerce.js";
import {
  REALTIME_VOICE_AGENT_CONSULT_TOOL,
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  buildRealtimeVoiceAgentConsultChatMessage,
  parseRealtimeVoiceAgentConsultArgs,
} from "../../talk/agent-consult-tool.js";
import {
  REALTIME_VOICE_DESCRIBE_VIEW_TOOL,
  describeJpegWithOpenAIVision,
} from "../../talk/describe-view-tool.js";
import { resolveConfiguredRealtimeVoiceProvider } from "../../talk/provider-resolver.js";
import { pickLatestFrameForConn } from "../media-call/relay.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  type ErrorShape,
  validateTalkClientCreateParams,
  validateTalkClientToolCallParams,
} from "../protocol/index.js";
import { registerTalkRealtimeRelayAgentRun } from "../talk-realtime-relay.js";
import { formatForLog } from "../ws-log.js";
import { chatHandlers } from "./chat.js";
import { asRecord } from "./record-shared.js";
import {
  buildRealtimeInstructions,
  buildRealtimeVoiceLaunchOptions,
  buildTalkRealtimeConfig,
  isUnsupportedBrowserWebRtcSession,
} from "./talk-shared.js";
import type { GatewayRequestHandlers } from "./types.js";

type RealtimeViewAttachment = {
  type: "image";
  mimeType: "image/jpeg";
  fileName: string;
  content: string;
};

function buildCurrentViewAttachment(
  connId: string | undefined,
): RealtimeViewAttachment[] | undefined {
  if (!connId) {
    return undefined;
  }
  const jpeg = pickLatestFrameForConn(connId);
  if (!jpeg) {
    return undefined;
  }
  return [
    {
      type: "image",
      mimeType: "image/jpeg",
      fileName: `talk-view-${Date.now()}.jpg`,
      content: jpeg.toString("base64"),
    },
  ];
}

async function startRealtimeToolCallAgentConsult(params: {
  sessionKey: string;
  callId: string;
  args: unknown;
  relaySessionId?: string;
  connId?: string;
  request: Parameters<GatewayRequestHandlers[string]>[0];
}): Promise<
  { ok: true; runId: string; idempotencyKey: string } | { ok: false; error: ErrorShape }
> {
  let message: string;
  let attachCurrentView = false;
  try {
    message = buildRealtimeVoiceAgentConsultChatMessage(params.args);
    attachCurrentView = parseRealtimeVoiceAgentConsultArgs(params.args).attachCurrentView === true;
  } catch (err) {
    return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, formatForLog(err)) };
  }
  const idempotencyKey = `talk-${params.callId}-${randomUUID()}`;
  const normalizedTalk = normalizeTalkSection(params.request.context.getRuntimeConfig().talk);
  const attachments = attachCurrentView ? buildCurrentViewAttachment(params.connId) : undefined;
  let chatResponse: { ok: true; result: unknown } | { ok: false; error: ErrorShape } | undefined;
  await chatHandlers["chat.send"]({
    ...params.request,
    req: {
      type: "req",
      id: `${params.request.req.id}:talk-tool-call`,
      method: "chat.send",
    },
    params: {
      sessionKey: params.sessionKey,
      message,
      idempotencyKey,
      ...(attachments ? { attachments } : {}),
      ...(normalizedTalk?.consultThinkingLevel
        ? { thinking: normalizedTalk.consultThinkingLevel }
        : {}),
      ...(typeof normalizedTalk?.consultFastMode === "boolean"
        ? { fastMode: normalizedTalk.consultFastMode }
        : {}),
    },
    respond: (ok: boolean, result?: unknown, error?: ErrorShape) => {
      chatResponse = ok
        ? { ok: true, result }
        : {
            ok: false,
            error: error ?? errorShape(ErrorCodes.UNAVAILABLE, "chat.send failed without error"),
          };
    },
  } as never);

  if (!chatResponse) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.UNAVAILABLE, "chat.send did not return a realtime tool result"),
    };
  }
  if (!chatResponse.ok) {
    return { ok: false, error: chatResponse.error };
  }
  const runId = normalizeOptionalString(asRecord(chatResponse.result)?.runId) ?? idempotencyKey;
  if (params.relaySessionId && params.connId) {
    registerTalkRealtimeRelayAgentRun({
      relaySessionId: params.relaySessionId,
      connId: params.connId,
      sessionKey: params.sessionKey,
      runId,
    });
  }
  return { ok: true, runId, idempotencyKey };
}

export const talkClientHandlers: GatewayRequestHandlers = {
  "talk.client.create": async ({ params, respond, context }) => {
    if (!validateTalkClientCreateParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid talk.client.create params: ${formatValidationErrors(validateTalkClientCreateParams.errors)}`,
        ),
      );
      return;
    }
    const typedParams = params as {
      provider?: string;
      model?: string;
      voice?: string;
      vadThreshold?: number;
      silenceDurationMs?: number;
      prefixPaddingMs?: number;
      reasoningEffort?: string;
      mode?: string;
      transport?: string;
      brain?: string;
    };
    try {
      const runtimeConfig = context.getRuntimeConfig();
      const realtimeConfig = buildTalkRealtimeConfig(runtimeConfig, typedParams.provider);
      const mode =
        normalizeOptionalLowercaseString(typedParams.mode) ?? realtimeConfig.mode ?? "realtime";
      if (mode !== "realtime") {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `talk.client.create only supports mode="realtime"; use talk.catalog for ${mode} provider discovery`,
          ),
        );
        return;
      }
      const brain =
        normalizeOptionalLowercaseString(typedParams.brain) ??
        realtimeConfig.brain ??
        "agent-consult";
      if (brain !== "agent-consult") {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `talk.client.create only supports brain="agent-consult"`,
          ),
        );
        return;
      }
      const transport =
        normalizeOptionalLowercaseString(typedParams.transport) ?? realtimeConfig.transport;
      if (transport === "managed-room") {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            "managed-room realtime Talk sessions are not available in the browser UI yet",
          ),
        );
        return;
      }
      if (transport === "gateway-relay") {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `talk.client.create is client-owned; use talk.session.create for gateway-relay`,
          ),
        );
        return;
      }
      const resolution = resolveConfiguredRealtimeVoiceProvider({
        configuredProviderId: realtimeConfig.provider,
        providerConfigs: realtimeConfig.providers,
        cfg: runtimeConfig,
        cfgForResolve: runtimeConfig,
        noRegisteredProviderMessage: "No realtime voice provider registered",
      });
      const launchOptions = buildRealtimeVoiceLaunchOptions({
        requested: typedParams,
        defaults: realtimeConfig,
      });
      if (resolution.provider.createBrowserSession && transport !== "gateway-relay") {
        const session = await resolution.provider.createBrowserSession({
          cfg: runtimeConfig,
          providerConfig: resolution.providerConfig,
          instructions: buildRealtimeInstructions(realtimeConfig.instructions),
          tools: [REALTIME_VOICE_AGENT_CONSULT_TOOL, REALTIME_VOICE_DESCRIBE_VIEW_TOOL],
          ...launchOptions,
        });
        if (
          !isUnsupportedBrowserWebRtcSession(session) &&
          (!transport || session.transport === transport)
        ) {
          respond(true, session, undefined);
          return;
        }
        if (transport) {
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.UNAVAILABLE,
              `Realtime provider "${resolution.provider.id}" does not support requested browser transport "${transport}"`,
            ),
          );
          return;
        }
      }
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          `Realtime provider "${resolution.provider.id}" does not support client-owned realtime sessions`,
        ),
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
  "talk.client.toolCall": async (request) => {
    const { params, respond } = request;
    if (!validateTalkClientToolCallParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid talk.client.toolCall params: ${formatValidationErrors(validateTalkClientToolCallParams.errors)}`,
        ),
      );
      return;
    }
    if (params.name !== REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `unsupported realtime Talk tool: ${params.name}`),
      );
      return;
    }

    const result = await startRealtimeToolCallAgentConsult({
      sessionKey: params.sessionKey,
      callId: params.callId,
      args: params.args ?? {},
      relaySessionId: normalizeOptionalString(params.relaySessionId),
      connId: normalizeOptionalString(request.client?.connId),
      request,
    });
    if (!result.ok) {
      respond(false, undefined, result.error);
      return;
    }
    respond(
      true,
      {
        runId: result.runId,
        idempotencyKey: result.idempotencyKey,
      },
      undefined,
    );
  },
  "talk.describeView": async ({ params, respond, client, context }) => {
    const connId = client?.connId;
    if (!connId) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, "talk.describeView requires a connected client"),
      );
      return;
    }
    const focusRaw =
      typeof params === "object" && params !== null
        ? (params as { focus?: unknown }).focus
        : undefined;
    const focusHint =
      typeof focusRaw === "string" && focusRaw.trim().length > 0 ? focusRaw.trim() : undefined;
    try {
      const cfg = context.getRuntimeConfig();
      const realtimeProviders = (cfg as { talk?: { realtime?: { providers?: unknown } } })?.talk
        ?.realtime?.providers;
      const openaiCfg =
        realtimeProviders && typeof realtimeProviders === "object"
          ? (realtimeProviders as Record<string, unknown>).openai
          : undefined;
      const rawApiKey =
        openaiCfg && typeof openaiCfg === "object"
          ? (openaiCfg as Record<string, unknown>).apiKey
          : undefined;
      const apiKey = typeof rawApiKey === "string" ? rawApiKey : "";
      if (!apiKey) {
        respond(
          true,
          { status: "error", message: "OpenAI API key not configured for vision." },
          undefined,
        );
        return;
      }
      const jpeg = pickLatestFrameForConn(connId);
      if (!jpeg) {
        respond(
          true,
          {
            status: "no-frame",
            message:
              "No recent camera frame available. The user may have the camera off, or the video stream has not started yet.",
          },
          undefined,
        );
        return;
      }
      const description = await describeJpegWithOpenAIVision({ jpeg, apiKey, focusHint });
      respond(true, { status: "ok", description }, undefined);
    } catch (err) {
      respond(
        true,
        {
          status: "error",
          message: err instanceof Error ? err.message : "Vision call failed",
        },
        undefined,
      );
    }
  },
};
