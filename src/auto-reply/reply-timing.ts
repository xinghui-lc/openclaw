import { AsyncLocalStorage } from "node:async_hooks";

type Phase =
  | "received"
  | "dispatch"
  | "prepared"
  | "providerCall"
  | "providerHead"
  | "providerFirstChunk"
  | "ttft"
  | "providerDone"
  | "delivered";

type TimingEntry = {
  t0: number;
  sessionKey: string;
  marks: Partial<Record<Phase, number>>;
  provider?: string;
  model?: string;
  thinkLevel?: string;
};

const entries = new Map<string, TimingEntry>();
const runIdStore = new AsyncLocalStorage<string>();

function enabled(): boolean {
  return process.env.OPENCLAW_DEBUG_INGRESS_TIMING === "1";
}

export function runWithReplyRunId<T>(runId: string | undefined, fn: () => T): T {
  if (!enabled() || !runId) {
    return fn();
  }
  return runIdStore.run(runId, fn);
}

export function getReplyRunId(): string | undefined {
  if (!enabled()) {
    return undefined;
  }
  return runIdStore.getStore();
}

export function startReplyTiming(runId: string | undefined, sessionKey: string): void {
  if (!enabled() || !runId) {
    return;
  }
  const now = Date.now();
  entries.set(runId, { t0: now, sessionKey, marks: { received: 0 } });
}

export function markReplyTiming(runId: string | undefined, phase: Phase): void {
  if (!enabled() || !runId) {
    return;
  }
  const entry = entries.get(runId);
  if (!entry || entry.marks[phase] !== undefined) {
    return;
  }
  entry.marks[phase] = Date.now() - entry.t0;
}

export function recordReplyTimingModel(
  runId: string | undefined,
  provider: string,
  model: string,
  thinkLevel?: string,
): void {
  if (!enabled() || !runId) {
    return;
  }
  const entry = entries.get(runId);
  if (!entry || entry.provider !== undefined) {
    return;
  }
  entry.provider = provider;
  entry.model = model;
  entry.thinkLevel = thinkLevel;
}

export function finishReplyTiming(
  runId: string | undefined,
  status: "ok" | "error" | "aborted",
): void {
  if (!enabled() || !runId) {
    return;
  }
  const entry = entries.get(runId);
  if (!entry) {
    return;
  }
  entries.delete(runId);
  const totalMs = Date.now() - entry.t0;
  const m = entry.marks;
  const diff = (later: Phase, earlier: Phase): string => {
    const a = m[later];
    const b = m[earlier];
    if (a === undefined || b === undefined) {
      return "-";
    }
    return String(a - b);
  };
  const modelStr = entry.provider ? `${entry.provider}/${entry.model}` : "?";
  const thinkStr = entry.thinkLevel ? ` think=${entry.thinkLevel}` : "";
  console.log(
    `[reply-timing] runId=${runId} session=${entry.sessionKey} model=${modelStr}${thinkStr}` +
      ` status=${status} totalMs=${totalMs}` +
      ` setupMs=${diff("dispatch", "received")}` +
      ` routingMs=${diff("prepared", "dispatch")}` +
      ` promptBuildMs=${diff("providerCall", "prepared")}` +
      ` httpHeadMs=${diff("providerHead", "providerCall")}` +
      ` llmTtftMs=${diff("providerFirstChunk", "providerHead")}` +
      ` gatewayDelayMs=${diff("ttft", "providerFirstChunk")}` +
      ` streamMs=${diff("providerDone", "providerFirstChunk")}` +
      ` finalizeMs=${diff("delivered", "providerDone")}`,
  );
}
