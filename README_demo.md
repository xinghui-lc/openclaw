文档类型：技术方案（Tech Spec），可直接用于开发排期与 Code Review。工程基线：OpenClaw v2026.4.26 tag，不 fork，以 bundled plugin 形态交付。范围（In Scope）：浏览器 Video Talk UI、WS 传输层、Gateway Plugin、帧采样、Agent 多模态对接、最小可用鉴权、观测与回滚。范围外（Out of Scope）：BytePlus RTC 全链路、SFU/MCU、多人会议、SIP/PSTN、Barge-in 高级打断、视频云端转码。版本：v1.0（Phase 1）

---

一、架构总览
1.1 高层组件
暂时无法在飞书文档外展示此内容
1.2 设计原则

1. 最小侵入：不改 OpenClaw 核心,Gateway 侧作为 bundled plugin 独立存在;UI 侧以子模块注入 Control UI。
2. 可替换：每一条能力(STT/VLM/TTS/Transport)在 plugin 内部经 interface 调用,Phase 2 只替换实现。
3. 失败安全:任一组件异常不能拖垮 Gateway 主进程;插件崩溃应被 Gateway Process Supervisor 兜底。
4. 可观测优先:每条链路都打点,便于上线后按链路切片定位问题。

---

二、模块分解与职责
2.1 模块清单（前后端打平）
模块
位置
对外接口
核心职责
VideoTalkPanel
浏览器
React 组件
UI 渲染、按钮事件、字幕叠加
CaptureManager
浏览器
start() / stop() / setMuted()
getUserMedia、音频录制、视频截帧
ClientFSM
浏览器
事件驱动
会话生命周期状态机，处理异常转移
WSClient
浏览器
send / on(event)
WS 连接、心跳、重连、二进制编解
AudioPlayer
浏览器
enqueue(chunk) / flush()
流式音频解码与播放,含 Jitter Buffer
PluginEntry
Gateway
Plugin SDK 钩子
注册 WS endpoint、装载其他模块
AuthMiddleware
Gateway
(req) => session
校验 session token、取出 userId
ConnectionManager
Gateway
accept / close / list
并发控制、超时回收、配额
WSHandler
Gateway
onMessage / onClose
二进制协议解析、路由到 Segmenter/Sampler
AudioSegmenter
Gateway
feed(chunk) => events
WebM/Opus 切片、静音检测、turn 边界
FrameSampler
Gateway
feed(jpeg) / pick()
pHash 去重、关键帧选择
AgentBridge
Gateway
sendTurn(ctx) => stream
组装 multimodal message、调 Agent Runtime
STTAdapter
Gateway
streamTranscribe(audio)
接入现有 STT Provider，输出流式文本
TTSAdapter
Gateway
synth(text) => chunks
接入现有 TTS Provider，输出 Opus 流
Observability
Gateway
metrics/logs/traces
按链路打点、暴露 /metrics 端点
2.2 仓库目录结构（建议）
openclaw/
├── packages/
│ └── video-talk/ # 新增 bundled plugin
│ ├── manifest.json
│ ├── package.json
│ ├── src/
│ │ ├── index.ts # 插件入口
│ │ ├── routes/
│ │ │ └── ws-route.ts # WS 路由 + 升级
│ │ ├── auth/
│ │ │ └── auth-middleware.ts
│ │ ├── connection/
│ │ │ ├── connection-mgr.ts
│ │ │ └── heartbeat.ts
│ │ ├── protocol/
│ │ │ ├── codec.ts # 二进制帧编解
│ │ │ └── events.ts # JSON 事件类型
│ │ ├── audio/
│ │ │ ├── segmenter.ts # WebM/Opus 分段
│ │ │ └── vad.ts # 静音检测
│ │ ├── video/
│ │ │ ├── frame-sampler.ts
│ │ │ └── phash.ts # 感知哈希去重
│ │ ├── agent/
│ │ │ └── agent-bridge.ts
│ │ ├── providers/
│ │ │ ├── stt.ts
│ │ │ └── tts.ts
│ │ ├── observability/
│ │ │ ├── metrics.ts
│ │ │ └── tracing.ts
│ │ └── types.ts
│ └── tests/
│ ├── unit/
│ └── integration/
└── apps/
└── control-ui/ # 现有 Control UI 补丁
└── src/
└── features/
└── video-talk/ # 新增
├── VideoTalkPanel.tsx
├── CaptureManager.ts
├── ClientFSM.ts
├── WSClient.ts
├── AudioPlayer.ts
├── hooks/
│ └── useVideoTalk.ts
└── index.ts

---

三、协议与接口设计
3.1 WebSocket Endpoint

- URL: wss://<gateway>/api/talk/video/ws?session_id=<sid>&token=<t>
- 同源策略: Control UI 与 Gateway 同源部署,避开 CSP 问题(Issue #73427)。
- Subprotocol: openclaw-video-talk.v1(通过 Sec-WebSocket-Protocol 协商,未来版本兼容点)。
- 最大消息: 1MB(上行帧与音频 chunk 远小于此)。
- 心跳: 客户端每 15s 发 ping 控制消息,服务端 15s 内未收到则断开。
  3.2 二进制帧编码(Frame Codec)
  每个 WS 二进制帧首字节为 type tag:
  Tag
  方向
  含义
  Payload
  0x01
  上行
  Audio chunk
  [type:1][seq:4][ts_ms:8][opus_data:N]
  0x02
  上行
  Video frame
  [type:1][seq:4][ts_ms:8][jpeg_data:N]
  0x10
  下行
  TTS audio
  [type:1][seq:4][ts_ms:8][opus_data:N]
  seq 用于乱序/丢失诊断;ts_ms 为采集时刻 Unix 毫秒,便于端到端延迟测量。
  3.3 JSON 控制消息(Event)
  统一 envelope: { "type": string, "ts": number, ...payload }
  上行事件:
  type
  Payload
  说明
  session.start
  { caps: { audio, video }, client_info: { ua, v } }
  开始会话
  session.end
  { reason }
  结束会话
  session.resume
  { resume_token }
  断线恢复
  user.turn_end
  —
  用户主动触发 turn 结束(如点击发送)
  user.mute
  { muted: true }
  音频静音
  user.video_off
  { off: true }
  关闭视频
  ping
  { nonce }
  心跳
  下行事件:
  type
  Payload
  说明
  session.ready
  { resume_token, limits }
  会话就绪
  session.error
  { code, message, retryable }
  会话错误
  transcript.partial
  { text, stability }
  ASR 中间结果
  transcript.final
  { text, turn_id }
  ASR 最终结果
  agent.text
  { delta, turn_id, done }
  Agent 文本流
  agent.tool_call
  { name, args, turn_id }
  工具调用(展示用)
  agent.done
  { turn_id }
  本轮完成
  pong
  { nonce }
  心跳响应
  3.4 核心 TypeScript 接口(Gateway 侧)
  // AgentBridge 接口（Phase 2 可无缝替换为 BytePlus AIGC CustomLLM 适配器）
  export interface AgentBridge {
  sendTurn(ctx: TurnContext): AsyncIterable<AgentEvent>;
  }

export interface TurnContext {
sessionId: string;
turnId: string;
userText: string;
imageJpeg?: Buffer;
history: AgentMessage[];
abortSignal: AbortSignal;
}

export type AgentEvent =
| { type: "text"; delta: string }
| { type: "tool_call"; name: string; args: unknown }
| { type: "done" }
| { type: "error"; error: Error };

// FrameSampler 接口
export interface FrameSampler {
feed(jpeg: Buffer, tsMs: number): void;
pickLatest(options?: { maxAgeMs?: number }): Buffer | null;
reset(): void;
}

// AudioSegmenter 接口
export interface AudioSegmenter {
feed(chunk: Buffer): void;
on(event: "speech_start" | "speech_end" | "partial" | "final", cb: Function): void;
}

---

四、数据流与时序
4.1 标准对话轮次
暂时无法在飞书文档外展示此内容
4.2 客户端状态机(FSM)
暂时无法在飞书文档外展示此内容
4.3 断线恢复策略

- WS 关闭且 code 在可重试集合(1006 / 1011 / 1012 / 1013): 进入 Reconnecting。
- 指数退避: 500ms → 1s → 2s → 4s → 8s, 上限 5 次, 每次加 ±20% jitter。
- 恢复时发 session.resume { resume_token }, 服务端若有状态缓存则续传;否则返回 session.error 并由客户端进入 Failed。
- 恢复窗口: 服务端保留 session 状态 30s, 超时清理。

---

五、Gateway 侧关键实现
5.1 音频处理链
暂时无法在飞书文档外展示此内容
关键参数(默认可配置):
参数
默认值
说明
vad.aggressiveness
2 (0-3)
WebRTC VAD 激进度
vad.silence_hangover_ms
800
静音持续多久判定为 turn 结束
vad.min_speech_ms
300
小于此值的语音片段视为噪声
buffer.max_seconds
3
STT 滚动缓冲上限
stt.stability_threshold
0.75
低于此值不回传 partial
5.2 视频帧处理链
暂时无法在飞书文档外展示此内容
关键参数:
参数
默认值
说明
frame.max_ring_size
10
Ring buffer 容量
frame.phash_threshold
5
感知哈希汉明距离阈值,小于即视为重复
frame.max_age_ms_on_pick
1500
取帧时若最新帧超过此年龄视为过期
frame.max_bytes
200_000
单帧最大字节数,超限拒收
5.3 Agent Bridge 实现要点
// agent-bridge.ts 核心逻辑（伪代码）
async function\* sendTurn(ctx: TurnContext): AsyncIterable<AgentEvent> {
const content: ContentPart[] = [{ type: "text", text: ctx.userText }];
if (ctx.imageJpeg) {
const b64 = ctx.imageJpeg.toString("base64");
content.push({
type: "image_url",
image_url: { url: `data:image/jpeg;base64,${b64}`, detail: "low" }
});
}

const stream = await agentRuntime.chatStream({
sessionId: ctx.sessionId,
messages: [...ctx.history, { role: "user", content }],
signal: ctx.abortSignal,
});

for await (const chunk of stream) {
if (chunk.type === "text_delta") yield { type: "text", delta: chunk.delta };
else if (chunk.type === "tool_use") yield { type: "tool_call", name: chunk.name, args: chunk.args };
}
yield { type: "done" };
}

注意事项:

1. detail: "low" 对 GPT-4o 等 VLM 按低分辨率计费,成本下降 ~4x。
2. history 长度需裁剪(默认保留最近 6 轮),否则 token 成本随轮次线性增长。
3. abortSignal 必须接到 WS 断开,避免孤儿请求继续烧钱。
   5.4 并发与配额

- 全局并发上限: Gateway 内存中维护 Map<userId, Set<sessionId>>。
- 单用户上限: 默认 2 个并发 Video Talk 会话。
- 全局上限: 默认 10(Phase 1 硬编码,后续走 config)。
- 超限: 返回 session.error { code: "TOO_MANY_SESSIONS", retryable: false }。
- 空转超时: 2 分钟内无音频/视频输入,主动关闭。

---

六、前端侧关键实现
6.1 Capture Manager 关键代码
class CaptureManager {
private stream?: MediaStream;
private audioRec?: MediaRecorder;
private frameTimer?: number;
private canvas = document.createElement("canvas");

async start(opts: { onAudio: (b: Blob) => void; onFrame: (b: Blob) => void }) {
this.stream = await navigator.mediaDevices.getUserMedia({
audio: {
sampleRate: 16000,
channelCount: 1,
echoCancellation: true,
noiseSuppression: true,
autoGainControl: true,
},
video: { width: 640, height: 480, frameRate: 15, facingMode: "user" },
});

    // ---- 音频：MediaRecorder 切片 ----
    this.audioRec = new MediaRecorder(
      new MediaStream([this.stream.getAudioTracks()[0]]),
      { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 24000 }
    );
    this.audioRec.ondataavailable = (e) => e.data.size && opts.onAudio(e.data);
    this.audioRec.start(200); // 200ms 分片

    // ---- 视频：定时截帧 ----
    const video = document.createElement("video");
    video.srcObject = this.stream;
    video.muted = true;
    await video.play();
    this.canvas.width = 640;
    this.canvas.height = 480;
    const ctx = this.canvas.getContext("2d")!;
    this.frameTimer = window.setInterval(() => {
      ctx.drawImage(video, 0, 0, 640, 480);
      this.canvas.toBlob((b) => b && opts.onFrame(b), "image/jpeg", 0.7);
    }, 500); // 2 fps

}

setAudioMuted(m: boolean) {
this.stream?.getAudioTracks().forEach((t) => (t.enabled = !m));
}

setVideoOff(off: boolean) {
this.stream?.getVideoTracks().forEach((t) => (t.enabled = !off));
if (off && this.frameTimer) clearInterval(this.frameTimer);
}

stop() {
this.audioRec?.stop();
this.frameTimer && clearInterval(this.frameTimer);
this.stream?.getTracks().forEach((t) => t.stop());
}
}

6.2 Audio Player(Jitter Buffer)
// 简化版：基于 AudioContext decodeAudioData 顺序播放
// 生产版需用 AudioWorklet + Opus 解码（libopus.wasm）以降低延迟
class AudioPlayer {
private ctx = new AudioContext({ sampleRate: 48000 });
private queue: AudioBuffer[] = [];
private nextStart = 0;

async enqueue(opusBytes: Uint8Array) {
// 如果上游 TTS 是 Opus-in-WebM，解码见 decodeWebmOpus()
const buf = await decodeWebmOpus(opusBytes, this.ctx);
this.queue.push(buf);
this.schedule();
}

private schedule() {
while (this.queue.length) {
const buf = this.queue.shift()!;
const src = this.ctx.createBufferSource();
src.buffer = buf;
src.connect(this.ctx.destination);
const t = Math.max(this.ctx.currentTime + 0.05, this.nextStart);
src.start(t);
this.nextStart = t + buf.duration;
}
}

// 回音消除辅助：TTS 播放期间，CaptureManager 侧可选本地 mute
onPlayStart(cb: () => void) { /_ ... _/ }
onPlayEnd(cb: () => void) { /_ ... _/ }
}

⚠️ 回音消除: 浏览器 AEC 对"扬声器回采"默认生效,但在某些硬件上效果不佳。Phase 1 采用本地保险: TTS 播放期间把麦克风 track enable=false,播放结束恢复。
6.3 UI 组件最小可用形态

- 按钮: Mic (M) | Camera (V) | End Call
- 自预览: 右下角 160×120 小窗
- 字幕: 底部两行,上行"You:"下行"Agent:"
- 状态指示灯: 绿色(Listening) / 黄色(Responding) / 红色(Error)

---

七、鉴权与安全
7.1 鉴权

- 复用 OpenClaw 现有 session cookie / bearer token,WS 升级时通过 query token=xxx 或 Sec-WebSocket-Protocol 头透传。
- AuthMiddleware 从 token 解出 userId, 注入 WS context。
- 无匿名访问;无 token 时直接 401。
  7.2 CORS / CSP
- 同源部署,无需 CORS 放行。
- CSP 策略不动,避免 Issue #73427 的坑。
- 浏览器 getUserMedia 需要 HTTPS 或 localhost,本地开发用 localhost:3000。
  7.3 输入校验与滥用防护
- 每条二进制消息: 校验 type tag、长度、JPEG SOI/EOI 标记。
- 每条 JSON 事件: 走 schema 校验(zod 或 ajv)。
- 速率限制: 单连接每秒音频 chunk ≤ 10,视频帧 ≤ 5,超限丢弃并记录 warn。
- session.start 全局每 IP 每分钟 ≤ 20 次。
  7.4 隐私合规
- 首次启用弹窗: 明确告知"视频帧会发送到 Gateway 并可能发给 VLM 提供商",用户 opt-in 后缓存选择。
- 支持 localVlm=true 配置项,指向 Ollama/LLaVA 等本地 VLM,帧不出本机。
- 不持久化任何音视频数据;日志中不记录原始字节,仅记录大小、时间戳、哈希前 8 位。

---

八、错误处理与降级
故障类型
检测
处理
getUserMedia 拒绝
Promise reject
进入 PermissionDenied,引导用户到浏览器设置
WS 升级失败
error / close 事件
指数退避重连,超限进入 Failed
STT 故障
provider 报错
降级为"纯视频 + 用户手动点发送",不中断会话
VLM 故障
provider 报错
自动降级为纯文本 LLM(不带 image),下发 warning 给 UI
TTS 故障
provider 报错
降级为仅字幕展示,不播放音频
Agent 超时
30s 无 delta
abort + 下发 session.error retryable=true
WS 消息畸形
校验失败
关闭连接,code=1003
并发超限
ConnectionManager
立即关闭 + session.error TOO_MANY_SESSIONS
插件崩溃
Process Supervisor
Gateway 不应被连带,plugin 子进程独立重启

---

九、观测与指标
9.1 核心指标(Prometheus 规范)
指标名
类型
Label
用途
videotalk_sessions_active
Gauge
user_id
当前活跃会话数
videotalk_session_duration_seconds
Histogram
—
会话时长分布
videotalk_ws_messages_total
Counter
direction,type
消息计数
videotalk_audio_chunk_bytes
Histogram
—
音频 chunk 大小分布
videotalk_frame_bytes
Histogram
—
视频帧大小分布
videotalk_frame_dedup_dropped_total
Counter
—
去重命中次数
videotalk_turn_latency_seconds
Histogram
stage
stage ∈ {stt, agent_first_token, tts_first_chunk, e2e_first_audio}
videotalk_errors_total
Counter
code
错误计数
9.2 关键 SLI(阶段目标)
SLI
目标
测量方式
E2E 首字延迟(用户说完→Agent 文本首字)
P50 ≤ 1.2s / P95 ≤ 2.5s
turn_latency_seconds{stage=agent_first_token}
E2E 首音频延迟
P50 ≤ 1.5s / P95 ≤ 3.0s
turn_latency_seconds{stage=e2e_first_audio}
视频帧可见延迟(采集→Gateway 入队)
P95 ≤ 500ms
基于 chunk 内 ts_ms 减去入队时间
会话失败率
< 2%
errors_total / sessions_started
重连成功率

> 90%
> resume_succeeded / resume_attempted
> 9.3 Tracing

- 每个 turn 生成一个 trace_id,贯穿 WS → Segmenter → STT → AgentBridge → VLM → TTS → WS。
- Span: stt_stream / agent_first_token / agent_done / tts_first_chunk。
- 建议接 OpenTelemetry,在 Phase 2 与 BytePlus Dashboard 对齐。

---

十、测试策略
10.1 测试金字塔

1. 单元测试(~60%): Codec、FrameSampler、AudioSegmenter、FSM 转移逻辑。
2. 集成测试(~30%): 模拟 WS 客户端打二进制流,验证 Agent 返回。使用 mock STT/VLM/TTS。
3. E2E 测试(~10%): Playwright 跑 Control UI + 真 Gateway,使用浏览器 fake-device flag 注入固定音视频。
   10.2 关键测试用例

- 正常通话: 说"桌上是什么",Agent 回答包含"咖啡"关键词(注入固定测试帧)。
- 中途断网: 模拟 WS close 1006,客户端自动重连后 session 继续。
- 长时间静音: 持续 30s 无语音,Segmenter 不发 speech_end,turn 计数不增加。
- VLM 故障降级: mock VLM 抛 500,Agent 仍能基于纯文本回答,UI 显示 warning。
- 并发超限: 同一用户 3 个 session,第 3 个被 TOO_MANY_SESSIONS 拒绝。
- 畸形输入: 发送 0x99 type tag,WS 被关闭 code=1003。
- 帧去重: 连发 10 张相同 JPEG,pHash 去重后 VLM 只收到 1 张。
  10.3 Benchmark
- 脚本: Node.js 模拟 10 个并发 WS 客户端,各持续 60s 音频输入。
- 目标: Gateway CPU < 40%,内存 < 500MB,P95 首字延迟 < 2.5s。

---

十一、部署与配置
11.1 配置项(openclaw.json 扩展)
{
"plugins": {
"video-talk": {
"enabled": true,
"endpoint_path": "/api/talk/video/ws",
"max_concurrent_sessions": 10,
"max_sessions_per_user": 2,
"session_idle_timeout_seconds": 120,
"audio": {
"chunk_interval_ms": 200,
"sample_rate": 16000
},
"vad": {
"aggressiveness": 2,
"silence_hangover_ms": 800
},
"video": {
"frame_interval_ms": 500,
"phash_threshold": 5,
"max_ring_size": 10,
"max_frame_bytes": 200000,
"send_strategy": "on_turn_end"
},
"vlm": {
"provider": "openai:gpt-4o",
"detail": "low",
"fallback_on_error": "text_only"
},
"stt": { "provider": "openai:whisper" },
"tts": { "provider": "openai:tts-1" },
"observability": {
"metrics_path": "/metrics",
"tracing_enabled": true
}
}
}
}

11.2 部署拓扑

- Phase 1 假设: Gateway 单机部署,plugin 与 Gateway 同进程。
- 生产建议: 配合 nginx 反向代理开启 WS 升级(proxy_set_header Upgrade / Connection)。
- 资源基线(10 并发): 2 vCPU / 2GB 内存足够;VLM/STT/TTS 走外部 API,不在本机。
  11.3 Feature Flag 与回滚
- plugins.video-talk.enabled=false 秒级关闭功能,不影响其他 Talk 音频链路。
- UI 侧通过远程配置控制按钮是否显示,可不发版回滚。

---

十二、工作量与 Sprint 计划(3 周)
12.1 角色与人力

- Backend(Gateway Plugin): 1 人 FTE × 3 周
- Frontend(Control UI): 0.8 人 FTE × 3 周
- 联调/测试/文档: 全员共担,约 0.3 FTE × 3 周
  12.2 逐天计划
  天
  主要产出
  细节
  D1
  Spike 验证
  4.26 tag 本地 build + 跑通音频 Talk;Plugin SDK 增 WS endpoint 示例;Agent multimodal API 形态确认
  D2-D3
  Plugin 骨架 + WS 路由 + Auth
  packages/video-talk 创建,/api/talk/video/ws 注册成功,认证通过
  D2-D4
  UI 骨架 + CaptureManager
  VideoTalkPanel 渲染、getUserMedia 成功、本地自预览正常
  D4
  二进制协议 Codec
  前后端协议 + type tag 解析,单元测试通过
  D5
  AudioSegmenter + VAD
  WebM/Opus 切片 + VAD,single-turn e2e 能拿到 final transcript
  D6
  STT 流式打通(音频链路)
  partial / final 能回传到 UI 字幕
  D7
  AgentBridge 纯文本链路
  能走通 user_text → agent_text,无视频
  D8
  FrameSampler + pHash
  去重、Ring buffer、pickLatest 单元测试通过
  D9
  AgentBridge 多模态打通
  JPEG 帧塞入 image_url,VLM 能描述画面
  D10
  TTS 流式回传 + AudioPlayer
  浏览器端能听到 Agent 回复
  D11
  FSM + 断线重连
  客户端状态机收口,resume 流程验证
  D12
  并发/配额/速率限制
  ConnectionManager 完成,相关测试用例跑通
  D13
  Observability
  metrics 暴露、trace 接入、日志规范
  D14
  错误处理与降级
  所有故障路径覆盖,UI 有对应提示
  D15
  集成测试 + Benchmark
  10 并发压测、SLI 指标达标
  D16-D17
  Bug fix + 文档
  ADR / 协议规范 / Phase 2 迁移指南定稿
  D18
  Demo 录制 + Draft PR
  1-2 分钟演示视频,PR 描述、测试证据、Benchmark 报告一并提交
  12.3 里程碑与验收
  里程碑
  节点
  验收标准
  M1 - 骨架就绪
  D4
  WS 双向通 + Panel 出现,auth 过,空消息回显
  M2 - 纯音频 e2e
  D7
  能听懂,能回答(文本)
  M3 - 多模态打通
  D10
  能"看",能"说"(音频回)
  M4 - 生产可交付
  D18
  SLI 达标 + 文档齐全 + Draft PR 提交

---

十三、Phase 2 迁移接口预留
以下接口在 Phase 1 就以抽象 interface形式实现,Phase 2 只替换实现即可:
Interface
Phase 1 实现
Phase 2 实现
Transport
WebSocket + binary codec
BytePlus RTC WebSDK + DataChannel
AudioIngress
WebM/Opus segmenter
RTC Opus 原生流
VideoIngress
JPEG over WS
RTC 视频流 + 云端采样
AudioEgress
WS 0x10 chunks
RTC 房间下行 Opus
AgentBridge
直调 Agent runtime
通过 AIGC CustomLLM 回调
💡 架构纪律:Phase 1 代码中禁止出现"WebSocket"具体调用散落在业务逻辑中,所有业务逻辑只能依赖 Transport interface,确保 Phase 2 可一键替换。

---

十四、Open Questions(启动前必须对齐)

1. STT/TTS/VLM 默认 Provider: 是否统一用 OpenAI(Whisper + TTS-1 + GPT-4o)?还是 Phase 1 就用方舟作为首选?
2. Agent Runtime 的 multimodal 入参: 以实际源码为准,是否已经支持 content: [{type:"text"}, {type:"image_url"}]?还是需要上游 PR 先补?
3. 会话上下文持久化: Phase 1 是否需要会话结束后保留聊天记录到现有 OpenClaw 对话历史?(建议需要,复用现有持久层)
4. 移动端浏览器: Phase 1 是否要支持 iOS Safari?(getUserMedia 行为有差异,建议 Phase 1 仅 Chrome/Firefox/Edge 桌面)
5. 上游 PR 策略: Draft PR 提交还是仅内部落地?(建议 Draft,获取社区反馈,不强求合并)

---

参考:OpenClaw v2026.4.26 · Issue #73427 · MDN: MediaRecorder · WebRTC VAD 参数说明
