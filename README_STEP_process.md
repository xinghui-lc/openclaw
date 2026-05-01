# OpenClaw 音视频通话 — 阶段化实施进度

> 这是一个**进行中**项目的进度档案。任何接手者读完本文件即可在不丢失上下文的情况下继续工作。
> 设计参考：仓库内 `README_demo.md`（756 行技术方案）。

---

## 0. 总目标与口径

在 **OpenClaw 2026.4.26** 基线（分支 `feat/mediaExt`）的 webchat 页面新增音视频通话功能。

- **传输**：浏览器原生 WebRTC（getUserMedia / MediaRecorder / Canvas 采样），**不**接入 BytePlus RTC 全链路。
- **链路**：webchat 采集 → OpenClaw gateway → agent 处理 → 文本/音频回流 webchat。
- **后续扩展**：iOS / Android 采集 → Mac gateway 处理 → webchat 显示结果（已通过 Phase-2 transport seam 预留接口）。
- **方案选型**：**1b（连续推流 + VAD turn-end）+ 2b（gateway 侧 STT/VLM/TTS providers）**。
- **Provider 取舍**：仅依赖 `volcengine-plan/ark-code-latest`，先跑通最小链路再扩展。
- **代码归属**：所有改动落在本仓库源码，不依赖社区/远端发布版本，必须从 `pnpm openclaw` 本地源码运行。

---

## 1. 分支布局

| 分支                           | 内容                                                          | 状态                                       |
| ------------------------------ | ------------------------------------------------------------- | ------------------------------------------ |
| `main`                         | 主干                                                          | 上游同步                                   |
| `feat/mediaExt`                | 历史工作分支（M1 提交在此）                                   | commit `8252513e11`                        |
| `feat/mediaExt-step1`          | **Step1 快照**（M1 骨架 + 诊断埋点）                          | 与 `feat/mediaExt` 同 commit，作为只读备份 |
| `feat/mediaExt-step2`          | Step2 阻塞修复（suppression O(N²) → O(1)）                    | 含 commit `d12d41d401`                     |
| `feat/mediaExt-step2-snapshot` | Step2 只读快照                                                | 与 step2 同 commit                         |
| `feat/mediaExt-step3`          | **Step3 工作分支** ← 当前（M2 音频路径，commit `b8e7cbff99`） | 当前正在做的内容写入这里                   |

> 推进新阶段时（Step3 / Step4...）按同样模式再开 `feat/mediaExt-stepN`。每完成一阶段先快照、再开新分支。

---

## 2. 总体里程碑

| 阶段                | 目标                                                                        | 状态                                 |
| ------------------- | --------------------------------------------------------------------------- | ------------------------------------ |
| **M1** Skeleton     | 协议 schema、gateway relay、UI 模块脚手架、Phase-2 transport seam、视频按钮 | ✅ 已完成（Step1 提交）              |
| **Step2 阻塞修复**  | 修复 `models.list` 死循环，跑通 volcengine 基础 chat                        | ✅ 已完成（本阶段）                  |
| **M2** 音频路径     | segmenter + VAD + STT adapter                                               | ✅ 已完成（Step3 提交 `b8e7cbff99`） |
| **M3** Agent 多模态 | AgentBridge 多模态 turn 派发 + TTS 流式 + AudioPlayer                       | ⏸ 下一步                             |
| **M4** 韧性与可观测 | 错误恢复、会话生命周期、指标埋点；可顺手做 catalog cold-start 优化          | ⏸ 待办                               |

---

## 3. M1 已落地内容（commit `8252513e11`）

### 3.1 协议层（gateway/protocol）

- `src/gateway/protocol/schema/media-call.ts` — TypeBox schemas：`media.call.start | audio | video | control | stop` + 服务端事件 discriminated union `MediaCallServerEvent`。
- 已在 `protocol-schemas.ts`、`types.ts`、`index.ts`、`schema.ts` 注册导出，ajv 编译就绪。
- `src/gateway/method-scopes.ts` 把 `media.call.*` 加入 `WRITE_SCOPE`。

### 3.2 Gateway 媒体通话域（src/gateway/media-call/）

- `types.ts` — Phase-2 transport seam（`MediaTransport`、`AudioIngress`、`VideoIngress`、`AudioEgress`），为后续 app 端采集预留可替换实现。
- `frame-sampler.ts` — 视频帧环形缓冲 + 8x8 平均哈希（pHash）感知去重 + 海明距离阈值。
- `frame-sampler.test.ts` — 10 个单元测试，全部通过。
- `relay.ts` — 通话会话生命周期管理：TTL 30 分钟、idle 120 秒回收、单连接最多 2 路、全局上限 10 路。

### 3.3 Server methods（gateway/server-methods）

- `src/gateway/server-methods/media-call.ts` — `media.call.*` RPC handlers。
- `src/gateway/server-methods.ts` 中挂载 `mediaCallHandlers`。

### 3.4 Webchat UI（ui/src/ui/chat/media-call/）

- `types.ts` — wire 类型镜像。
- `capture-manager.ts` — getUserMedia + MediaRecorder（WebM/Opus）+ Canvas 帧采样。
- `audio-player.ts` — jitter buffer 播放（含 `ArrayBuffer | SharedArrayBuffer` 兼容拷贝修复）。
- `session.ts` — 通话编排器。
- 入口接线：
  - `ui/src/ui/icons.ts` 加 `video` / `videoOff` 图标。
  - `ui/src/ui/app.ts` 加 `mediaCallSession`、`toggleMediaCall()`、`endMediaCallTurn()`。
  - `ui/src/ui/app-view-state.ts` 加状态字段与方法。
  - `ui/src/ui/app-render.ts` 接 props。
  - `ui/src/ui/views/chat.ts` 加视频按钮 + 状态条 + 96×64 自预览。
  - `ui/src/styles/chat/layout.css` 加 `.agent-chat__media-call*` 样式。

### 3.5 诊断埋点（一并打入 Step1，仅在 `OPENCLAW_DEBUG_INGRESS_TIMING=1` 生效）

- `src/agents/model-catalog.ts` — `logStage(...)` 覆盖每个阶段。
- `src/plugins/provider-runtime.ts` — `[model-catalog] augment plugin=...` per-plugin 时延打点。
- `src/agents/auth-profiles/external-cli-sync.ts` — 加 `OPENCLAW_DISABLE_CLAUDE_CLI_BOOTSTRAP=1` 环境变量出口（macOS 钥匙串探测会把事件循环阻塞 30~120s）。

---

## 4. Step2 已完成（本阶段）

### 4.1 Bug 现象

`pnpm openclaw` 本地启动后：

- webchat 默认 model 下拉框为空、文本消息发送无回应。
- gateway 进程持续 ~66% CPU、`eventLoopUtilization=0.96`、`event_loop_delay` 警告。
- 诊断日志显示卡在 `stage=registry-read elapsedMs≈30000 entries=911` 之后，`registry-loop-done` 永远不出现。

### 4.2 根因

`src/agents/model-catalog.ts` 第 167-187 行的 `for (const entry of entries)` 内对每条 entry 调用：

```ts
shouldSuppressBuiltInModel({ provider, id, config: cfg });
```

最终落到 `src/plugins/manifest-model-suppression.ts:106 resolveManifestBuiltInModelSuppression`，**每次调用**都会：

1. `loadPluginManifestRegistryForPluginRegistry(...)` — 重新装载整套 plugin manifest registry
2. `planManifestModelCatalogSuppressions(...)` — 重新规划全部 suppression
3. 在结果数组上 linear `.find(...)`

成本变成 **O(911 × manifest-registry-load × suppression-plan)** 的同步 CPU 工作，把事件循环干死。

### 4.3 修复方案（boundary 合规）

`src/plugins/CLAUDE.md` 禁止"持久化 suppression 缓存"，但允许 **caller 拥有 per-flow 的 manifest registry 快照**。我们把 suppression 计算抬到调用方一次，循环内 O(1) 查表。

#### 改动点

1. **`src/plugins/manifest-model-suppression.ts`** — 新增导出工厂：

   ```ts
   export type BuiltInModelSuppressionPredicate = (input: {
     provider?: string | null;
     id?: string | null;
     baseUrl?: string | null;
   }) => boolean;

   export function buildBuiltInModelSuppressionPredicate(params: {
     config?: OpenClawConfig;
     workspaceDir?: string;
     env?: NodeJS.ProcessEnv;
   }): BuiltInModelSuppressionPredicate;
   ```

   实现：一次性加载 registry + plan suppressions，构建 `Map<mergeKey, ManifestModelCatalogSuppressionEntry[]>`，返回的闭包做 O(1) 查表 + 仅对候选规则跑 `manifestSuppressionMatchesConditions`。

2. **`src/agents/model-suppression.runtime.ts`** — 重导出 `BuiltInModelSuppressionPredicate` 与 `buildBuiltInModelSuppressionPredicate`，保持现有 lazy boundary（`*.runtime.ts` 动态导入）。

3. **`src/agents/model-catalog.ts loadCatalog`** — `loadModelSuppression()` 改取新工厂：

   ```ts
   const { buildBuiltInModelSuppressionPredicate } = await loadModelSuppression();
   const isBuiltInModelSuppressed = buildBuiltInModelSuppressionPredicate({
     config: cfg,
     env: process.env,
   });
   // ... 循环内：
   if (isBuiltInModelSuppressed({ provider, id })) {
     continue;
   }
   ```

4. **`src/plugins/provider-runtime.ts augmentModelCatalogWithProviderPlugins`** — 加细粒度诊断日志（`plugins-resolved count=...`、`augment plugin=X starting/done elapsedMs=...`），仅在 `OPENCLAW_DEBUG_INGRESS_TIMING=1` 时输出。

### 4.4 验证结果

`pnpm tsgo:core` ✅、`pnpm build` ✅。

诊断 gateway 实测：

| 阶段                                 | Step1 旧值      | Step2 新值                                                          |
| ------------------------------------ | --------------- | ------------------------------------------------------------------- |
| `registry-read → registry-loop-done` | 无穷（66% CPU） | **2ms**                                                             |
| `models.list` 完整返回               | 永不返回        | **919 entries（含 11 个 volcengine）**                              |
| 二次（warm）catalog                  | 不可达          | **394ms**（来自 `model-selection ... catalog-loaded-for-thinking`） |

### 4.5 已知次优项（不属于 Step2 收敛范围）

- **冷启动 199s** — 其中 97s 花在 `resolveProviderPluginsForCatalogHooks` 加载 **53 个 provider plugin runtime** 上。诊断日志：
  ```
  [model-catalog] augment plugins-resolved count=53 ids=amazon-bedrock,...volcengine,...zai
  ```
  实际每个 plugin 的 `augmentModelCatalog` 钩子调用都 <1ms，开销在装载 plugin runtime barrel。
- **CLI `gateway call models.list` 仍会超时**：webchat 的 ws 调用已成功（`models.list 199377ms` 已写日志），所以这是 CLI 自身的认证/连接路径问题，不阻塞浏览器流程。

> 这两条留给 M4 优化窗口处理。建议方案：用 manifest 元数据先做 hook 存在性筛选，仅对声明了 `augmentModelCatalog` 的 plugin 做 runtime 装载。

---

## 5. Step3 已完成（M2 音频路径，commit `b8e7cbff99`）

最终落点 vs §6 原计划的差异：**VAD 移到浏览器端**。webm-opus 在 gateway 解码会引入 native 依赖 + 额外 CPU；浏览器已经有现成的 PCM（Web Audio API）可以做能量阈值 VAD。这样 gateway 只需要做"听够了 = `turn.end` 信号到达"的事，无需任何音频解码。Phase-2 transport seam 仍然干净：未来 app 端送 PCM 时 gateway 可以补上服务端 VAD 而不破坏现有流程。

### 5.1 改动清单

#### Gateway 侧（`src/gateway/media-call/`）

- `audio-segmenter.ts` + `audio-segmenter.test.ts`（9 case）— `createAudioTurnBuffer({ maxBytes, maxDurationMs })`：每个 session 一个 per-turn 缓冲区，`feed(chunk)` 累加，`flush()` 拼接并清空，`reset()` 清空。超出 maxBytes 时按 FIFO 丢老 chunk；单 chunk > maxBytes 直接拒绝并清空避免半截；duration 超限自动重置。
- `stt-adapter.ts` + `stt-adapter.test.ts`（8 case）— `SttProvider` 接口：
  ```ts
  interface SttProvider {
    readonly id: string;
    transcribe(req: {
      audio: Buffer;
      mimeType: string;
      durationMs?: number;
      languageHint?: string;
      signal?: AbortSignal;
    }): Promise<SttTranscript>;
  }
  ```

  - `createMockSttProvider()` — 返回 `[mock-stt audio=NKB mime=... duration=...]` 占位文本，方便 plumbing 测试。
  - `createVolcengineSttProvider({ appId, accessToken, ... })` — 骨架，目前 `transcribe` 直接抛 actionable 错误。等到 credentials 来源确定后再补真实 REST 调用。
  - `transcribeWithTimeout(provider, req, timeoutMs)` — 用 AbortController 实现的超时 wrapper。
- `stt-provider-factory.ts` — 读 `OPENCLAW_MEDIA_CALL_STT_PROVIDER`：默认 `mock`，设为 `volcengine` 时尝试 volcengine（含未实现的预期错误）。
- `relay.ts` — 重写：
  - 每个 session 持有 `audioTurn: AudioTurnBuffer` 与 `sttProvider: SttProvider`（factory 解析，测试可用 `__setSttProviderForTest()` 注入）。
  - `ingestAudio` 从 `void Buffer.from(...)` 改为 `audioTurn.feed(...)`，并尊重 `audioMuted` 标志。
  - `applyControl({ type: "turn.end" })` 改为异步 `runTurnEnd(session)`：`flush` → 立即 emit `transcript.partial "[recognizing…]"` → `transcribeWithTimeout(sttProvider, ..., 30s)` → 成功 emit `transcript.final + agent.text(stub) + agent.done`；失败 emit `session.error code=stt.failed retryable=true`，**不**拆 session。
  - `applyControl({ type: "audio.mute" | "audio.unmute" })` 真接住：mute 时清空 turn buffer + 拒收新 chunk；unmute 后恢复。
  - `teardown` 时也 `audioTurn.reset()`。
- `relay.test.ts`（4 case）— `__setSttProviderForTest` 注入测试 provider，覆盖 happy path / 空 turn / STT 抛错不拆 session / mute 丢弃。

#### Webchat UI 侧（`ui/src/ui/chat/media-call/`）

- `vad.ts` — `VoiceActivityDetector(stream, callbacks, options?)`：用 Web Audio `AudioContext + AnalyserNode + MediaStreamAudioSourceNode`，每 50ms 取 `getByteTimeDomainData` 计算 RMS，超过 `silenceThreshold=0.02` 算"voiced"；进入 `speaking` 态后连续 `silenceMs=800ms` 静默触发 `onTurnEnd`，硬上限 `maxTurnMs=12s` 兜底。`setMuted(true)` 整个 stop 释放 AudioContext。
- `session.ts`：在 `start()` 拿到 stream 后 `startVad(stream)`；VAD 触发 `endTurn()` 走和 M1 视频按钮同一条路径；新增 `turnPending` 闸门防止重复触发；`agent.done` / `session.error` 重置 `turnPending`。

### 5.2 测试结果

| 文件                            | 通过        |
| ------------------------------- | ----------- |
| `frame-sampler.test.ts`         | 10 / 10     |
| `audio-segmenter.test.ts`       | 9 / 9       |
| `stt-adapter.test.ts`           | 8 / 8       |
| `relay.test.ts`                 | 4 / 4       |
| **media-call 共计**             | **31 / 31** |
| 含 protocol 的更广 gateway lane | 91 / 91     |
| `pnpm tsgo:core`                | ✅          |
| `pnpm build`                    | ✅          |

### 5.3 端到端预期

webchat 进入通话后：

1. 浏览器拿 mic → MediaRecorder 切 200ms chunk → 走 ws 推到 gateway → `ingestAudio` 进 `audioTurn`。
2. 同一条 stream 喂给 `VoiceActivityDetector`：检到 voiced run + 800ms silence → 触发 `endTurn()` → ws 发 `media.call.control { type: "turn.end" }`。
3. Gateway 调 mock STT（默认）→ emit `transcript.partial → final` + 占位 `agent.text` + `agent.done`。
4. webchat `session.handleServerEvent` 把这些事件映射成 `onTranscript({ role, text, final })` 回调，`turnPending` 在 `agent.done` 复位，VAD 可以继续工作。

> 默认走 mock STT，测试链路打通。后续把 volcengine provider 真接通需要：(a) volcengine ASR 端点 + appId/token 来源（建议复用 `~/.openclaw/agents/<agentId>/agent/auth-profiles.json` 里的 volcengine 凭据），(b) opus → wav 上传或直接走 stream API。这是 M3/M4 的事。

---

## 6. 下一步（M3：AgentBridge + TTS）

### 6.1 任务

- **#5** AgentBridge：把 `transcript.final` 接进现有 chat agent 调度路径（取代 relay 里的 `(M2 stub) heard:` 占位）。需要：
  - 找到 webchat 现在发文本走的 ingress（多半是 `chat.send` 之类的 ws method）。
  - 抽一个 `MultimodalTurnInput { text: string; images?: Buffer[]; audio?: Buffer }` 喂到同一个 agent runner，但事件 sink 改成 `media.call.event` topic（不污染 chat history）。
  - 也可以选择就把 turn 的文本插进同一个 chat session 的对话流，让 webchat 文本和语音 chat 共用 history。两种取舍要先和用户对齐。
- **#6** TTS 流式 + AudioPlayer：
  - 服务端：抽 `TtsProvider`（mock + volcengine 占位），把 agent.text delta 喂进去 → emit `audio` 事件（base64 webm-opus chunk）。
  - 客户端：`AudioPlayer.enqueue` 已存在，主要是注意 mute-during-playback 逻辑。
  - mock 实现可以直接用 SpeechSynthesis 或者干脆只发一个 silent webm，验证管道。

### 6.2 拟流程

1. snapshot `feat/mediaExt-step3` → 开 `feat/mediaExt-step4`。
2. 先做 #5（AgentBridge）：把 stub 改成真 agent 派发。
3. 跑 mock STT + 真 agent，看到 webchat 里语音 turn 触发 agent 流式回复。
4. 再做 #6（TTS）：mock TTS 验证 audio 路径。
5. 写到本文 §7（Step4 章）。

### 6.3 测试约束（参考 `src/agents/CLAUDE.md`）

- 不要在测试里冷加载完整 plugin runtime；用纯函数 helper + DI。
- AgentBridge 必须有独立 unit test，注入 mock chat-agent runner。
- STT adapter 用 mock provider 跑契约测试，live 测试加 `OPENCLAW_LIVE_TEST=1` 守卫。

### 6.4 落地节奏建议

1. 完成 Step2 用户验证 → 在 `feat/mediaExt-step2` 上提交 Step2 修复。
2. 创建 `feat/mediaExt-step3`（M2 工作分支）。
3. 先做 segmenter + VAD（纯函数），跑单测。
4. 加 STT mock + volcengine 实现。
5. 接到 relay，浏览器实测：说话能在 webchat 看到转写文本即 M2 闭环。
6. 写 Step3 进度到本文件 §7.

---

## 7. 操作手册：如何继续

### 7.1 起本地 dev gateway

```bash
# 必带的环境变量（避开 macOS 钥匙串 / Bonjour / Codex live discovery 阻塞）
OPENCLAW_DEBUG_INGRESS_TIMING=1 \
OPENCLAW_DISABLE_BONJOUR=1 \
OPENCLAW_DISABLE_CLAUDE_CLI_BOOTSTRAP=1 \
OPENCLAW_CODEX_DISCOVERY_LIVE=0 \
node dist/entry.js gateway run --port 18789 --bind loopback --force
```

冷启动需 ~3 分钟（catalog 第一次装载）。后续 `model-selection ... catalog-loaded-for-thinking` 应在 <1s。

### 7.2 检查诊断日志

```bash
grep -E 'model-catalog|augment plugin=' /tmp/openclaw-step2/gw.log | tail -30
```

关键 stage 顺序应为：`models-json-ready → pi-sdk-imported → catalog-deps-ready → auth-storage-ready → registry-ready → registry-read → registry-loop-done → plugin-models-merged → configured-models-merged → complete`。

任何 `registry-loop-done` 比 `registry-read` 慢超过 100ms，说明 Step2 的 suppression 修复回退了，立刻检查 `manifest-model-suppression.ts` 与 `model-catalog.ts` 是否被改坏。

### 7.3 进入 webchat

```
http://127.0.0.1:18789/#token=<gateway.controlUi.token from ~/.openclaw/openclaw.json>
```

务必用 Incognito，避免 localStorage 残留 `auth.mode=none`。

### 7.4 标准 gates（提交前）

```bash
pnpm tsgo:core               # core 类型
pnpm test src/gateway/media-call    # 媒体通话域单测
pnpm test src/agents/model-catalog  # 受影响的 catalog 路径
pnpm build                          # lazy boundary / dist 校验
```

### 7.5 Git 操作约定

- 本仓库 `commit` 通过 `scripts/committer "<msg>" <file...>`。
- 不要 `--amend` 已 push commit；按 conventional-ish 风格小步提交。
- 切阶段必须先 snapshot 旧分支（`git branch feat/mediaExt-stepN`）再 `checkout -b feat/mediaExt-step(N+1)` 工作。

---

## 8. 当前任务清单（与 TaskList 同步）

| #   | 内容                                                          | 状态                          |
| --- | ------------------------------------------------------------- | ----------------------------- |
| 1   | M1: Skeleton — gateway video-call relay + UI module scaffold  | ✅                            |
| 2   | M1: Protocol schemas for `media.call.*`                       | ✅                            |
| 4   | M2: Frame sampler — pHash dedupe + ring buffer                | ✅                            |
| 8   | M4: Phase-2 transport seam                                    | ✅                            |
| 9   | Diagnose `models.list` hang and unblock basic volcengine chat | ✅（Step2 修复）              |
| 10  | Verify volcengine chat round-trip in webchat（人工）          | 🟡 等待用户验证               |
| 3   | M2: Audio path — segmenter + VAD + STT adapter                | ✅（Step3 提交 `b8e7cbff99`） |
| 5   | M3: AgentBridge — multimodal turn dispatch to chat agent      | ⏸ 下一步                      |
| 6   | M3: TTS streaming + AudioPlayer                               | ⏸                             |
| 7   | M4: Resilience + observability（含 catalog cold-start 优化）  | ⏸                             |

---

_最后更新：2026-05-01（M2 落地）_
