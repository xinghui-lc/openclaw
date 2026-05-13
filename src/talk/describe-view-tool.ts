import type { RealtimeVoiceTool } from "./provider-types.js";

export const REALTIME_VOICE_DESCRIBE_VIEW_TOOL_NAME = "describe_view";

export const REALTIME_VOICE_DESCRIBE_VIEW_TOOL: RealtimeVoiceTool = {
  type: "function",
  name: REALTIME_VOICE_DESCRIBE_VIEW_TOOL_NAME,
  description:
    "Describe what the user is currently showing on their camera in this video call. Call this when the user asks about what they see, points to an object, or wants help identifying something in view. Returns a short text description; speak it naturally afterward.",
  parameters: {
    type: "object",
    properties: {
      focus: {
        type: "string",
        description:
          "Optional hint about what to focus on, e.g. 'the object in my hand' or 'the writing on the page'.",
      },
    },
    required: [],
  },
};

const OPENAI_VISION_ENDPOINT = "https://api.openai.com/v1/chat/completions";
const OPENAI_VISION_MODEL = "gpt-4o-mini";
const VISION_TIMEOUT_MS = 15_000;
const VISION_MAX_TOKENS = 200;

export type DescribeJpegParams = {
  jpeg: Buffer;
  apiKey: string;
  focusHint?: string;
};

export async function describeJpegWithOpenAIVision(params: DescribeJpegParams): Promise<string> {
  const dataUrl = `data:image/jpeg;base64,${params.jpeg.toString("base64")}`;
  const userPrompt = params.focusHint
    ? `Briefly describe what is shown in this image, focusing on: ${params.focusHint}. Keep it under two sentences.`
    : "Briefly describe what is shown in this image. Keep it under two sentences.";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VISION_TIMEOUT_MS);
  try {
    const resp = await fetch(OPENAI_VISION_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: JSON.stringify({
        model: OPENAI_VISION_MODEL,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: userPrompt },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          },
        ],
        max_tokens: VISION_MAX_TOKENS,
      }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      throw new Error(`OpenAI vision HTTP ${resp.status}: ${errText.slice(0, 200)}`);
    }
    const json = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = json.choices?.[0]?.message?.content?.trim();
    if (!text) {
      throw new Error("OpenAI vision response missing text");
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}
