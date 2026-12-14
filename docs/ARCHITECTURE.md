# 架构 · 灵感引擎·短视频版 v1

## 1. 总览

```
┌──────────────────────── 商家电脑 ────────────────────────┐        ┌──────────────── 服务端（大脑） ────────────────┐
│ Electron 客户端                                          │        │ Fastify API  ── SQLite（账号/项目/任务/成本）   │
│  ├─ 主窗口：加载前端（React，设计系统）◀──── HTTPS ──────┼───────▶│  ├─ 持久化任务队列 + Worker（续跑/幂等/重试）  │
│  └─ 本机代理 Agent                                       │        │  ├─ 流水线：关键词→找对标→确认要求→            │
│      ├─ 长轮询领取命令 /api/agent/commands ◀─────────────┼────────┤  │          看原视频→写文案→配音→分段→合成成片 │
│      ├─ 平台适配层（抖音完整，其余空实现）               │        │  ├─ Provider 抽象（LLM/视觉/视频/ASR/TTS/       │
│      │    Playwright 持久化 profile + 拟人 + 反检测      │        │  │   图像/对口型/人像库/审核/存储），mock 可切换 │
│      ├─ 本地 ffmpeg：下载→探测→切镜头→关键帧→切段       │        │  └─ 管理后台 API（任务/成本/错误/账号）         │
│      └─ 预签名直传对象存储 ─────────────────────────────┼──┐     └───────────────────────────────────────────────┘
└──────────────────────────────────────────────────────────┘  │              │ 预签名 URL           │ HTTPS
                                                              ▼              ▼                      ▼
                                                     火山 TOS（或本地存储）   火山方舟 Seedance / 可灵 / DashScope / 火山语音
```

分工沿用灵感引擎验证过的模式：**抓取在客户电脑（登录态和 IP 在商家本机），AI 与编排在服务端**。不同点：
- 不再用 cloudflared 隧道，改为客户端**主动长轮询**服务端命令队列（穿透 NAT、无需公网地址、断线自动恢复）。
- 视频文件不经服务端中转：客户端用预签名 URL 直传对象存储。

## 2. 仓库结构（npm workspaces）

```
packages/shared   纯 JS 公共库：常量（目标/状态）、parseJson、分段规划、AIGC 标识、文本相似度、限流器、平台条目 schema
packages/media    ffmpeg 封装：probe、detectShots、keyframes、cutSegment、maskFaces、lastFrame、concat、mixAudio、burnSubtitles、合成测试视频
server/           Fastify 服务、SQLite、任务队列、provider、流水线、提示词、管理后台 API
web/              React + Vite 前端（设计系统 + 全部页面），构建产物由 server 托管
client/           Electron 主进程 + 本机代理（agent）+ 平台适配器 + 打包配置
docs/             规格、架构、提示词、决策、Mac 测试计划
scripts/          dev 启动、端到端 mock、打包脚本
```

## 3. 技术选型

| 领域 | 选择 | 理由 |
|---|---|---|
| 运行时 | Node.js ≥ 22.13（开发用 24 LTS） | 与灵感引擎一致；内置 `node:sqlite`、`node:test`，零原生编译依赖 |
| 服务端 | Fastify 5 | 灵感引擎已用；性能好、插件全 |
| 数据库 | SQLite（`node:sqlite`，WAL） | 单机部署足够；任务队列与业务数据同库事务一致；以后可换 PG（DAO 层隔离） |
| 前端 | React 19 + Vite 6 + 手写设计系统（CSS 变量 token） | 不沿用旧前端；无重 UI 库，风格统一可控 |
| 客户端 | Electron 33 + playwright-core + ghost-cursor | 复用灵感引擎客户端经验；ffmpeg-static 随包 |
| 媒体 | ffmpeg-static / ffprobe-static（可用 `FFMPEG_PATH` 覆盖） | 安装包自带，商家无需装 ffmpeg |
| 测试 | `node:test` | 零依赖 |

## 4. 服务端模块

```
server/src
  index.js            启动：加载配置 → 打开 DB → 迁移 → 注册路由 → 启动 Worker →（mock 模式）启动内嵌 mock 客户端
  config.js           读取环境变量（不读 .env 文件以外的任何密钥文件；.env 由 dotenv 风格的极简解析器加载）
  db/                 sqlite 连接、迁移、DAO
  auth/               注册/登录/会话（scrypt + 随机 token，HttpOnly Cookie 或 Bearer）
  billing/            积分、成本流水、计费钩子
  queue/              持久化任务队列（见 §5）
  agent-bridge/       客户端命令队列（RPC over 长轮询）
  providers/          llm/ vision/ video/ image/ asr/ tts/ lipsync/ portrait/ moderation/ storage/ + registry
  prompts/            所有提示词（每段标注对应灵感引擎出处，见 PROMPTS.md）
  pipeline/           keywords、find、review、analyze、assets、lookbook、segments、render、qc、script、voice、compose
  routes/             auth、projects、assets、jobs、events(SSE)、agent、admin、files
```

## 5. 持久化任务队列

表 `jobs`：`id, type, project_id, account_id, parent_id, status(queued|running|waiting|succeeded|failed|cancelled), priority, payload, result, error, attempts, max_attempts, run_after, lease_owner, lease_until, idempotency_key UNIQUE, progress, progress_text, created_at, updated_at, finished_at`。

表 `job_steps`：`job_id, step_key, status, output, updated_at`，主键 `(job_id, step_key)`。

表 `job_events`：任务事件日志（info/warn/error/progress），供 SSE 和后台展示。

**语义**
- **入队幂等**：`enqueue({type, idempotencyKey})` 若键已存在返回已有任务，不重复创建。
- **领取**：Worker 以事务 `UPDATE ... WHERE status='queued' AND run_after<=now` 原子领取并写租约（`lease_until = now + 60s`），执行期间心跳续租。
- **崩溃续跑**：启动时与周期性扫描把 `running` 且租约过期的任务改回 `queued`（attempts 不变，因为不是业务失败）。
- **步骤检查点**：`ctx.step(key, fn)` —— 若该步骤已 `done` 直接返回落盘结果，否则执行并落盘。外部异步任务（Seedance task id）在「提交」步骤落盘，续跑时进入「轮询」步骤继续等同一个 task，**不重复提交、不重复扣费**。
- **重试**：业务异常按 `max_attempts` 指数退避（`30s × 2^n`，上限 10 分钟）；`NonRetryableError`（参数错误、余额不足）直接失败。
- **等待人工**：`ctx.waitFor('human_pick')` 把任务置为 `waiting`，前端操作后 `resume` 重新入队。
- **取消**：设置 `cancel_requested`，Worker 在步骤边界检查并抛 `CancelledError`。
- **并发**：按任务类型配置并发（如 `render_segment` 默认 3，`find_benchmarks` 每账号 1）。
- **子任务**：`render` 主任务按段扇出 `render_segment` 子任务，自身 `waitChildren()`。

## 6. 核心数据结构

### 6.1 平台条目（normalize 输出）
```json
{
  "platform": "douyin", "id": "7301234567890123456", "url": "https://www.douyin.com/video/7301...",
  "type": "video", "title": "…", "desc": "…", "tags": ["#和田玉"],
  "author": { "id": "MS4w…", "nickname": "…", "avatar": "…", "followers": 12000 },
  "stats": { "likes": 23000, "comments": 812, "shares": 1203, "collects": 4500, "plays": null },
  "durationSec": 21.4, "createTime": 1730000000,
  "music": { "title": "…", "author": "…", "original": false },
  "cover": "https://…", "video": { "playUrl": "https://…", "width": 1080, "height": 1920, "bitrate": 1800000 }
}
```

### 6.2 分镜（storyboard）
```json
{
  "source": { "itemId": "…", "durationSec": 21.4, "width": 1080, "height": 1920, "fps": 30, "hasAudio": true, "storageKey": "…", "coverKey": "…", "bgmKey": "…（只放分出来且检查过关的伴奏）", "bgmFallback": "（没有 bgmKey 时的原因：未启用 / 分轨失败 / 残留人声…）" },
  "transcript": { "provider": "paraformer", "sentences": [ { "start": 0.32, "end": 2.10, "text": "…", "words": [ { "w": "…", "s": 0.32, "e": 0.55 } ] } ] },
  "shots": [ {
    "index": 0, "start": 0.0, "end": 2.6, "duration": 2.6,
    "keyframes": { "first": "storageKey", "mid": "storageKey", "last": "storageKey" },
    "speech": "…",
    "vision": { "shotType": "口播人物|手持佩戴|产品特写|场景B-roll", "scale": "特写|近景|中景|全景", "camera": "固定|推|拉|摇|移|跟|手持",
                "framesSent": ["mid"], "action": "…", "subjects": ["人物", "手镯"], "productVisible": true, "faceVisible": true, "textOverlay": "…",
                "swapTargets": { "person": true, "product": true }, "replicability": 0.8, "notes": "…" }
  } ],
  "texts": [ { "id": "t0_0", "shotIndex": 0, "text": "…", "box": { "x": 0.1, "y": 0.05, "w": 0.8, "h": 0.07 }, "style": "标题", "start": 0, "end": 2.6 } ],
  "analysis": { "hook": "…", "rhythm": "…", "structure": ["钩子", "痛点", "展示", "卖点", "引导"], "whyViral": "…", "bgm": "…", "replicateAdvice": "…" },
  "styleAnchor": { "look": { "quality": "手机实拍、略暖", "color": "…", "lighting": "…", "composition": "…", "mood": "…" }, "editing": { "pace": "中", "transitions": "硬切为主", "note": "…" }, "layout": { "titleY": 0.1, "subtitleY": 0.76, "emphasisZone": "middle", "align": "center" }, "textStyle": { "title": { "color": "#FFFFFF", "stroke": "#000000", "size": "large", "bold": true, "anim": "pop" }, "subtitle": { "color": "#FFFFFF", "stroke": "#000000", "size": "medium", "bold": true }, "emphasis": { "color": "#FFE14D", "stroke": "#000000", "size": "medium", "bold": true, "anim": "pop" } }, "color": "…", "lighting": "…", "composition": "…", "mood": "…" },
  "segments": [ { "index": 0, "shotIndexes": [0,1], "start": 0, "end": 7.9, "duration": 7.9, "clipKey": "…", "hasFace": true } ]
}
```

### 6.3 主要业务表
`accounts, sessions, credit_ledger, cost_ledger, agents(客户端), agent_commands, projects, benchmarks, benchmark_memory, keyword_memory, assets, portrait_authorizations, consents, segments, candidates, scripts, renders(合成版本), notifications, jobs, job_steps, job_events`。

## 7. 客户端命令通道（Agent Bridge）

- 客户端以账号 token 注册：`POST /api/agent/register {deviceId, platform, version}` → `agentId`。
- 长轮询：`GET /api/agent/commands?wait=25` 返回待执行命令列表（`agent_commands` 表，状态 `pending → delivered → done|failed`，带 `deadline`）。
- 回报：`POST /api/agent/commands/:id/result {ok, data|error}`；进度：`POST /api/agent/commands/:id/progress`。
- 状态上报：`POST /api/agent/heartbeat {platforms:{douyin:{loggedIn, needVerify}}, busy}`。
- 服务端流水线调用：`await bridge.call(accountId, 'douyin.search', {...}, {timeoutMs})` —— 内部入表 + 等待结果；若命令超时，按幂等键可重新下发。
- 命令：`platform.login | platform.status | platform.search | platform.sort | platform.filterTime | platform.nextPage | platform.openItem | platform.comments | media.downloadAndPrep | media.prepUrl`。

## 8. Provider 抽象

每类 provider 一个接口 + 多实现，`registry.get(kind)` 根据环境变量选择；`PROVIDER_MODE=mock` 一键全部切 mock。所有调用返回 `{ ..., cost: { yuan, usage, model } }`，由调用方写成本流水。

| 类型 | 接口 | 实现 | 选择变量 |
|---|---|---|---|
| llm | `chat({system, user, json, model, task})` | `qwen`（DashScope OpenAI 兼容 `/chat/completions`，流式+静默超时）、`mock` | `LLM_PROVIDER` |
| vision | `describe({system, user, images, json})` | `qwen-vl`、`doubao-vision`（方舟 chat）、`mock` | `VISION_PROVIDER` |
| video | `submit(req) / poll(taskId) / cancel` | `seedance`（方舟 contents/generations/tasks）、`kling`（omni-video，JWT）、`mock` | `VIDEO_PROVIDERS=seedance[,kling]` |
| image | `edit({prompt, images})` 定妆图 | `seedream`、`mock` | `IMAGE_PROVIDER` |
| asr | `transcribe({url}) → sentences+words` | `paraformer`（DashScope 录音文件识别）、`volc`（火山大模型录音文件识别）、`mock` | `ASR_PROVIDER` |
| tts | `synthesize({text, voice, speed})`、`cloneVoice({audioUrl})` | `volc`、`aliyun`（qwen-tts）、`mock` | `TTS_PROVIDER` |
| lipsync | `sync({videoUrl, audioUrl, durationSec})` | `volc-mediakit`（真实默认，未实测）、`kling`（待接）、`mock`（mock 默认）、`none`（关闭） | `LIPSYNC_PROVIDER`；**默认开启** |
| portrait | `createGroup / createAsset / createLivenessSession / getAsset` | `volc`（AK/SK V4 签名 OpenAPI）、`mock` | `PORTRAIT_PROVIDER` |
| moderation | `checkText / checkImage` | `local`（敏感词 + 广告法）、`mock` | `MODERATION_PROVIDER` |
| storage | `put / presignGet / presignPut / get` | `tos`（火山 TOS V4 预签名）、`local`（本地目录 + HMAC 签名 URL） | `STORAGE_PROVIDER` |
| face | `detect(imageDataUrl) → boxes` | `vision`（用视觉模型返回人脸框）、`mock`（中心估计） | `FACE_DETECTOR` |

Seedance 约束（实测）：参考视频必须是网络 URL、单条 ≤ 30.2 秒、编辑 ≥4 秒 → 分段规划上限默认 12 秒（逐段返回，`SEGMENT_MAX_SEC`）；图片可 base64；`ratio=adaptive`、`duration=-1`。

## 9. 流水线

| 步骤 | 任务类型 | 在哪执行 | 输出 |
|---|---|---|---|
| 关键词 | `plan_keywords` | 服务端 LLM | 3 个词 + 路线 |
| 找对标 | `find_benchmarks` | 服务端决策 + 客户端执行 | 5 条对标（含 AI 理由；找到一条先显示一条） |
| 看原视频 | `analyze_benchmark` | 客户端下载/切镜头/抽帧/切段/上传 → 服务端 ASR + 视觉 + LLM | storyboard（逐镜头信号 + 屏幕文字 + 全片风格锚） |
| 形象预览 | `lookbook` | 服务端图像编辑 | 形象预览（`LOOKBOOK_ENABLED` 默认关；关闭时 `make` 记为 skipped） |
| 口播 | `write_script` | 服务端 LLM + 相似度/福格检查 | 逐句新口播 |
| 分段制作 | `render` → `render_segment` × N | 服务端（视频 provider，异步轮询） | 每段**直接出成片画面**（`SEGMENT_RESOLUTION`，默认 720p）+ 自动检查 + 对口型 + 配声；`candidates.quality` 仍记 `preview`（不迁移） |
| 段后处理 | `segment_post` | 服务端 | 换了一版 / 配音改了 → 重新对口型、配声 |
| 配音 | `voice` | 服务端 TTS | 逐句音频 + 实际时长（只重配改动的句子） |
| 合成成片 | `finalize` →（按需 `voice` / `segment_post`）→ `compose` | 服务端 | 先等进行中的配音 / 对口型 → 配音有对不上的就补配 → 逐段比 `voice_hash`（同一版有进行中的对口型就等它，不重复排）→ 拼接 + 配音 + 原片音乐 + 字幕花字 → 成片 + SRT + AI 生成标识；**不再生成视频**；确定性失败回滚到制作中 |
| 合成 | `compose` | 服务端 ffmpeg | 成片（用每段已好的那版：`final_candidate_id` 或 `chosen_candidate_id`） |

流程（2026-12-08 拍板后）：`plan_keywords → find_benchmarks →【客户点「用这条做」→ 确认要求（不扣钱）→「就按这个做」】→ analyze（看原视频 + 全片风格锚）→ write_script（返回）→ voice（返回）→ render（每段直出 720p，逐段返回）→【每段都好了 →「合成成片」】→ finalize（对齐最新配音的嘴型 + compose，后台，完成通知）`。自动推进只发生在便宜、可随时改的步骤之间（文案 → 配音、配音改动 → 对应段重新对口型），见 `pipeline/flow.js`。

## 10. 关键流程细节

**打码重试**（render_segment）：
```
attempt(mask=none) ─PrivacyInformation→ mask=eyes（视觉模型人脸框 → 眼部黑条，ffmpeg drawbox 按镜头插值）→ 上传 → 重试
                    ─PrivacyInformation→ mask=upper（上半脸）→ 重试 ─仍失败→ 段状态 failed_privacy，提示人工
```
质检增加「黑条检测」：若成片中出现打码黑条（视觉模型 + 关键帧暗色矩形启发式），判 0 分重渲。

**末帧接力（镜头衔接）**：段 i 选定的版本抽末帧 → 作为段 i+1 的额外参考图。只用**上一段已选那版**（`segments.chosen_candidate_id`）的末帧（`RELAY=true` 时）。

**每段直出 720p + 合成成片**（2026-12-08 拍板 P5 后，已取代原「低清小样 → 高清」两跑，见 D71 与 §9）：`render_segment` 只有一种清晰度（`SEGMENT_RESOLUTION`，默认 720p；`PREVIEW_RESOLUTION` 已废弃），DB 里 `candidates.quality` 仍记 `preview`（不迁移），老队列里的 `quality=final` 任务直接 `skipped`；自动检查不过时按 `QC_MAX_RERENDER` 自动再做一版（同 seed 策略不变），仍不过则用分数最高的一版。客户点「合成成片」时 `finalize` **不再生成视频**（R9-6 起）：① 先等本作品所有进行中的 `voice` / `segment_post`（顶层和子任务都算；全是 `waiting` 时等到「继续」或充值）；② 有任何一句配音和最新文字对不上就补一个 `voice` 子任务（`quiet`，幂等键带文字指纹）；③ 逐段比 `candidates.voice_hash` 与最新配音的段指纹——同一版已经有进行中的对口型就等它，没有才排 `segment_post`；`segmentPostHandler` 开头会跳过「已经对好这份配音」的版本，保证同一版同一份配音只对一次、只扣一次；④ 把每段 `final_candidate_id` 设成已选那版，交给 `compose` 拼接。合成中（`finalizing`）改文案 / 改配音接口一律 400「正在合成成片，好了再改」；确定性失败把作品回滚成 `making` 并通知客户可以再点一次。

**对口型**：`postprocessCandidate()`——整条「只有人声」的配音轨按配音指纹缓存 → 按段截取 → 有人脸且有口播的段调用 lipsync（每段只做一次）→ 再把画面和本段配音合成可直接试听的预览文件（`preview_key`）。`candidates.voice_hash` 记录用的是哪版配音，配音变了 `flow.refreshStalePreviews()` 自动重做受影响的段。

**计费**：视频每次提交即 `billing.record()` 按「成本 × 倍率」扣积分，`candidates.cost_id` 关联；上游任务失败 → `billing.refund({ratio: engine.refundRatioOnFailure()})` 等比例退还当初扣的积分（含利润），幂等不超退。每次扣费前 `S.precheck()` 检查余额（不设整条门槛、不报价）。

**客户文案过滤**：`customer-text.js` 的 `scrub()/customerError()` 处理所有推给客户的任务进度、动态、错误、通知、质检说明（SSE 与 REST 都过）。

**质检打分**：`score = 0.45·产品 + 0.3·人脸 + 0.25·瑕疵`，任一硬性问题（黑条、原产品残影、明显畸形、不可变属性违背）直接不及格；阈值 `QC_PASS_SCORE`（默认 0.75）。

**AIGC 标识**：合成时写入 MP4 元数据 `AIGC={"Label":"1","ContentProducer":"<服务商标识>","ProduceID":"<renderId>","ReservedCode1":"<sha256 摘要>","ContentPropagator":"","PropagateID":"","ReservedCode2":""}`，同时写 `comment` 与 `description`；显式角标「AI 生成」可关。

## 11. 部署与配置

- 单进程即可（API + Worker），也可 `ROLE=api` / `ROLE=worker` 拆分（共享同一 SQLite 文件时只建议单机）。
- 数据目录 `DATA_DIR`（默认 `./.data`）：`app.db`、本地存储、临时文件。
- 全部环境变量见 `.env.example`。
- 前端由服务端托管（`web/dist`），客户端主窗口加载 `SERVER_URL`。

## 12. 找对标：AI 决策 + 代码执行 + 拟人化 + 风控（补充要求 2026-11-28，见 ADDENDUM）

### 12.1 分工
- **AI 决策（服务端）**：`pipeline/find.js` 每轮把状态（已搜词、已收候选、上次动作结果/被拒原因、预算余量）交给 LLM，LLM 只输出**一个**动作：`search / next_page / open_detail / read_comments / finish`（另有 `sort / filter_time / filter_duration / feedback_user` 作为扩展动作）。提示词沿用 runFindAgentLoop「目标 + 能力 + 希望，不写死动作规则」。
- **动作校验器（服务端，`pipeline/find-validator.js`）**：执行前校验——白名单、参数合法、重复关键词、重复打开同一条、翻页超限、预算超限、id 不在候选里。被拒的动作不执行，原因写进下一轮 `hint` 回传给 AI。
- **代码执行（客户端）**：通过命令通道把动作下发给客户端，客户端在商家自己电脑的真实 Chrome 登录态里用 Playwright 执行，返回结构化数据（normalize 后的条目）。
- **预算**：硬时长、软时长（到点提示 AI 收尾）、动作数、每关键词翻页数、打开详情数、读评论数、连续无进展次数。超预算时**把已找到的候选交给评审并告知用户**，不静默失败。

### 12.2 适配器公共层（`client/src/adapters/common/`，所有平台共用）
| 模块 | 职责 |
|---|---|
| `human.js` | 拟人操作：ghost-cursor 贝塞尔鼠标、元素 30%~70% 区域随机落点、点击前犹豫、步骤停顿带长尾、逐字输入（先清空并验证）、多段不均匀滚轮 + 偶尔回滚、按视频时长「观看」停留 |
| `stealth.js` | 反检测：持久化 profile、优先本机真实 Chrome（`channel:'chrome'`）、headful 优先、抹 webdriver、UA/视口/时区/语言取本机真实值（不伪造设备） |
| `throttle.js` | 全局节流：每账号每分钟动作数、每小时搜索数、每日找对标次数、同账号单会话锁；持久化计数（重启不清零） |
| `risk-guard.js` | 风控状态机：`normal → paused_verify（等用户处理）→ normal`；连续触发进入 `cooldown`（10min → 30min → 2h 指数退避），冷却期拒绝一切自动动作；信号：验证码/滑块、登录失效、「操作频繁」、空结果异常、接口 4xx/风控码 |
| `session.js` | 会话常驻：同一浏览器窗口/标签页贯穿整次找对标，空闲 6 小时才释放；禁止闪进闪退 |
| `net-capture.js` | 被动监听页面自身的接口响应（search/item、aweme/detail、comment/list），不主动发平台接口请求、不并发 |
| `detail-cache.js` | 详情数据缓存（按条目 id），拆解/生成阶段复用，不重复打开详情页 |

抖音适配器 `adapters/douyin/` 只写「页面上怎么找到搜索框/卡片/详情」与 normalize；其余平台 stub 也接同一层（`login/search` 抛 `NOT_IMPLEMENTED`，但节流与风控照常生效）。

### 12.3 风控状态机
```
            信号(验证码/滑块/登录失效)                用户在窗口完成验证
 normal ────────────────────────────▶ paused_verify ───────────────────▶ normal
   │  信号(操作频繁/空结果异常/4xx风控码)              │ 24h 内第 N 次触发
   └──────────────────────────────▶ cooldown(level N: 10min/30min/2h) ──到期──▶ normal
```
- 进入 `paused_verify`：客户端立即停止所有自动动作，把抖音窗口提到最前并弹系统通知，前端显示「请在抖音窗口完成验证」；用户点「我已完成验证」或客户端检测到验证消失后恢复。
- 永不自动解验证码、不绕过登录、不切换账号规避限制。
- 每次状态变化写日志（客户端本地 `risk.log` + 上报服务端任务事件）。

### 12.4 下载
只下载最终选中的对标（不在候选阶段下载）；单线程、条目之间随机间隔 5~15 秒；优先复用浏览器已加载的媒体地址（详情缓存里的 playUrl），使用浏览器会话的 cookie/Referer 发起下载。

### 12.5 用户体感：验证映射、扫码、冷却选项、多账号（补充要求 20:30）
- **静默恢复优先**：`risk-guard` 区分「可静默恢复」（页面超时、偶发空结果、网络错误）与「需要用户」（验证码、登录失效）与「冷却」（操作频繁、连续空结果、风控码）。可静默恢复的在适配器内部重试（最多 2 次，带拟人等待），不上报为风控。
- **验证映射（verify relay）**：
  1. 客户端检测到验证码 → 风控状态 `paused_verify` → `POST /api/agent/interaction`（创建一次交互 `{kind:'captcha'|'login', accountId, platformAccountId}`）。
  2. 客户端循环截取验证区域（`page.screenshot({clip})`，JPEG，约 3 fps）→ `POST /api/agent/interaction/:id/frame`；服务端只在内存保存最新一帧，前端 `GET /api/interactions/:id/frame` 轮询显示。
  3. 用户在弹窗里的鼠标按下/移动/松开（相对坐标 0~1）→ `POST /api/interactions/:id/input` → 客户端长轮询 `GET /api/agent/interaction/:id/input` 取事件，用 `page.mouse` 在真实页面回放（拖动保留用户自己的轨迹，不做自动解题）。
  4. 客户端检测验证消失 → `resolved`，前端弹窗显示成功并关闭；被挂起的命令继续执行，找对标循环从中断处继续（命令幂等 + 任务检查点保证进度不丢）。
  5. 同时把浏览器窗口置顶（`bringToFront` + Electron 通知），用户也可直接在窗口里操作。
- **登录失效**：同一机制，`kind:'login'`，映射的是登录二维码区域。
- **冷却**：客户端回报 `RISK_CONTROL` + `cooldownUntil`；服务端找对标任务进入 `waiting(risk_cooldown)`，前端显示倒计时与三个选项：
  - 等待：任务 `run_after = cooldownUntil`，到点自动继续；
  - 切换账号：用户选择另一个已登录抖音号 → 任务 payload 记录 `platformAccountId` → 恢复；
  - 先用已找到的：任务带 `finishNow=true` 恢复，直接进入评审。
- **多账号**：客户端 profile 目录 `userData/profiles/douyin/<platformAccountId>/`，每个号独立的节流计数与风控状态；心跳上报所有号的状态（`ok | cooldown | need_login | need_verify`），前端「账号与设备」页管理。


## 13. 一键做爆款改版（补充说明 2，2026-11-29）

**作品状态机**（`projects.state`）：`finding`（找爆款）→ `choosing`（等你选）→ `ready`（用这条做 → **等你确认要求**；确认前不排任何任务、不扣费，`/unuse` 可以换一条）→ `making`（`make` 任务：看原视频 → 文案 → 配音 → 一段一段做）→ `finalizing`（`finalize`：对齐最新配音的嘴型 → 合成）→ `done` →（15 天后）`expired`。`settings.paused` / `settings.needCredits` 是叠加标记。客户看到的状态文案由 `routes/works.js workStatus / segmentStatus` 统一给出。

**新任务类型**：`make`（开始制作后的总调度）、`segment_post`（嘴型 + 配声）、`finalize`、`voice_clone`（声音定制）、`save_local`（客户端存本地）。等待原因：`credits`（余额不足，`billing.onGrant` 充值后 resume）、`paused`（全部暂停）、`later`（验证弹窗选了稍后再试）。

**主要接口**：`POST /api/me/onboarding`、`GET /api/mentions`、`/api/products`、`POST /api/works`（一键做爆款）、`/api/projects/:id/{refind,use,unuse,batch,brief,lookbook,start,pause,resume,revise,revise/redo-done,finalize,again}`、`GET /api/works?filter=`、`POST /api/interactions/:id/choice`、`POST /api/projects/:id/find/continue`、`PATCH /api/portraits/:id`（自拍视频、声音样本）。

**字幕与花字**：`pipeline/texts.js`（`collectTexts`（按 `vision.framesSent` 推时间）→ `normalizeContract` → `checkContract` → `textsInSegment` / `modelTextPrompt`；全片样式 `normalizeStyleAnchor` → `styledOverlays` / `styledSubtitle`）；`@lj/media` 的 `eraseText`（delogo 擦字）、`overlayEvents / buildAss`（花字 ASS，`buildAss` 支持 `subtitleStyle`）。配置 `TEXT_RENDER_MODE=overlay|model`、`SHOT_VISION_FRAMES=auto|3|2|1`、`STYLE_ANCHOR_FRAMES=6`。

**背景音乐**：见下一节「14. 原片音乐分轨」。合成取哪条音乐由 `pipeline/compose.js` 的 `pickBgm()` 决定（`upload / none / original / ambient`），`original` 只在 `bgmKey` 存在且不等于 `storageKey` 时才可能返回。

**存储期限**：`pipeline/storage-life.js sweepRetention`（启动时 + 每小时），`saveLocalHandler`（客户端命令 `file.saveLocal`）。

**客户端**：`stealth.launchOptions({ background, preferBundled })` 屏幕外窗口；`BaseAdapter.placeWindow / hideWindow`（CDP `Browser.setWindowBounds`）；Electron IPC `lj:verifyView`、`lj:saveDir / lj:pickSaveDir / lj:openSaveDir`。

## 14. 原片音乐分轨（2026-12-08 拍板 P3）

**目标**：成片 = 新配音 + 分离出来的原片背景音乐；分不出来（或分不干净）才用节奏相近的可商用音乐。**任何情况下都不会把原片音轨整段当背景音乐**——那会把原作者的口播叠进成片。

### 14.1 Provider（`providers/misc/index.js makeAudioSeparation`）

统一返回 `{ name, enabled, reason?, separate({ url, file, out, durationSec }) → { file, cost } }`，费用 = `durationSec / 60 × pricePerMin`（默认 0.35 元/分钟，未联调核实）。

| `AUDIO_SEPARATION_PROVIDER` | 说明 | 什么时候算启用 |
|---|---|---|
| `ark-audio`（真实默认） | 火山方舟「音频分轨」（`POST /api/v3/contents/generations`，同步返回 `content.audios[]`；按 `type==='bgm'` 取伴奏）。请求体和解析集中在 `buildArkSepBody()` / `parseArkSepResult()`，字段旁标 `TODO(联调核对)` | 配了 `AUDIO_SEPARATION_ENDPOINT` 且能取到 `ARK_API_KEY` |
| `http` | 自建服务（Demucs 之类），协议见 14.2 | 配了 `AUDIO_SEPARATION_ENDPOINT` |
| `mock` | 声道相减模拟分离（`centerCancel`），只用于本地跑通 | 总是 |
| `none` | 不分轨 | 永不 |

没配地址的服务一律 `enabled=false`，后台配置摘要显示「未配置 → 成片用节奏相近的音乐」（只显示有没有配，不显示地址和令牌）。

### 14.2 自建分轨服务协议（`AUDIO_SEPARATION_PROVIDER=http`）

```
POST {ENDPOINT}            Authorization: Bearer {TOKEN}（可选）
  body: { "audio_url": "<可公网访问的原片 URL>", "stem": "accompaniment" }
  → 200 { "status": "succeeded", "accompaniment_url": "..." }   # 同步完成
  → 200 { "task_id": "..." }                                     # 异步
GET  {ENDPOINT}/{task_id}
  → { "status": "running" | "succeeded" | "failed", "accompaniment_url"?: "...", "error"?: "..." }
```

provider 每 5 秒轮询一次，最长 5 分钟；超时或失败抛 `PROVIDER_ERROR`，由 `analyze` 接住并回退。

### 14.3 分离后的检查（`analyze.js` 的 `bgm` 步骤，阈值在 `BGM_CHECK`）

| 检查 | 不过关的判定 | 记 `bgmFallback` |
|---|---|---|
| 时长 | 与源视频时长差 > 0.5 秒 | `时长不对` |
| 音量 | `meanVolume` < −45 dB（接近静音，说明没分出来） | `几乎没声音` |
| 残留人声 | 对伴奏转一次文字：认出字数 ≥ 原口播的 30%，或与原口播有连续 ≥ 8 个字相同 | `残留人声` |

**检查做不了 = 不用**（R9-6 H3）：转文字、探测时长、测音量任何一项失败都按不过关处理，回退相近音乐。

其它回退原因：`未启用` / `分轨服务地址未配置` / `原片没有声音` / `分轨失败` / `检查没完成`。过关的伴奏存 `${prefix}_bgm.m4a` 并写进 `storyboard.source.bgmKey`；检查用的临时伴奏存 `${prefix}_bgm_check.m4a`。分轨与检查的花费都记在「看原视频」名下。

### 14.4 合成取哪条音乐（`compose.js pickBgm`）

```js
pickBgm({ opts, src }) → { kind: 'upload' | 'none' | 'original' | 'ambient', key? }
```

`original` 只在 `src.bgmKey` 存在**且不等于** `src.storageKey` 时才返回；其余（含只有原音轨、或 `bgmKey` 被误写成原音轨）一律 `ambient`（`synthAmbientBgm` 合成的环境音乐，节奏按原片平均镜头时长估）。有单测守着这条不变量。
