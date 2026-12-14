# 短视频版 · 生产流程逐环节详解（模型 + 完整提示词）

> 对应代码 `6dcfa0e`（main）。本文件只读代码整理，**目前全流程只在 `PROVIDER_MODE=mock` 下跑通过**，所有真实服务商接口都还没实测（见第九章）。
> 所有提示词正文都是从代码里按行号原样摘出来的（`${...}` 是代码里的变量，运行时替换）；提示词的唯一来源是 `server/src/prompts/index.js`，另有几条写在各自的 pipeline 文件里，已分别标出。
> 格式参照图文版《灵感引擎 · 全流程逐环节详解》：先总览，再逐环节，最后是服务商表、配置速查表和已知问题。

---

## 〇、总览：完整链路 + 每个环节用的模型

```
【主链路】
 1. 登录 / 选行业                         → （无模型）
 2. 一键做爆款：建作品、判断流量目标       → （无模型，正则判断）
 3. 关键词规划（3 个抖音搜索词）           → LLM_KEYWORD_MODEL = qwen-plus
 4. 找对标 AI 决策循环 + 客户端浏览器操作   → LLM_FIND_MODEL = qwen-plus（每轮一次）
 5. 评审·初筛（挑 8 条）                   → LLM_REVIEW_MODEL = qwen-plus
 6. 评审·精评（补读详情/评论后排序）        → LLM_REVIEW_MODEL = qwen-plus
 7. 找对标总评语                           → LLM_REVIEW_MODEL = qwen-plus
 8. 详情 / 确认页：用这条做 + 存原视频      → （客户端下载，无模型，不扣积分）
 9. 就按这个做：开工预检 + 总调度（make）   → （无模型）
10. 看原片①：下载 / 切镜头 / 抽帧 / 切段    → （ffmpeg，无模型）
11. 看原片②：口播识别（字级时间戳）         → ASR_PROVIDER = paraformer（paraformer-v2）
12. 看原片③：原片音乐分离 + 三项检查        → AUDIO_SEPARATION_PROVIDER = ark-audio（doubao-seed-audio-1-5）+ ASR 复查
13. 看原片④：逐镜头视觉标注                 → VISION_MODEL = qwen-vl-max
14. 看原片⑤：全片风格锚                     → VISION_MODEL = qwen-vl-max
15. 看原片⑥：拆解汇总 → 分镜 / 分段落库      → LLM_ANALYSIS_MODEL = qwen-plus
16. 形象预览（开关默认关）                  → Seedream（doubao-seedream-5-0-pro-260628）
17. 改写文案（含代码检查，最多 3 版）        → LLM_SCRIPT_MODEL = qwen-plus
18. 配音                                   → TTS_PROVIDER = volc（火山语音大模型音色）
19. 人物参考准备（没认证的人物→文字描述）    → VISION_MODEL = qwen-vl-max
20. 逐段替换要求（视频编辑指令）             → LLM_SCRIPT_MODEL = qwen-plus
21. 花字文字契约（保留 / 替换 / 删除）       → LLM_SCRIPT_MODEL = qwen-plus
22. 逐段生成视频（擦字 → 提交 → 轮询）       → VIDEO_PROVIDERS = seedance（doubao-seedance-2-5-260628）
23. 质检打分 + 自动重做（最多 1 次）          → VISION_QC_MODEL = qwen-vl-max
24. 对口型 + 每段试看文件                   → LIPSYNC_PROVIDER = volc-mediakit
25. 合成成片前的对齐（finalize）             → （调度：必要时补配音 / 补对口型）
26. 合成：拼接、混音、音乐、字幕、花字、导出  → （ffmpeg，无模型）
27. 成片自动存到客户电脑                     → （客户端，无模型）
28. 我的作品 / 保存 15 天 / 到期提醒          → （无模型）

【支线】
29. 素材库·产品图识别                        → VISION_MODEL = qwen-vl-max
30. 素材库·场景图识别                        → VISION_MODEL = qwen-vl-max
31. 人物：新加人物 + 本人认证扫码 + 入人像库   → 火山人像库 OpenAPI（AK/SK）
32. 人物：自拍视频处理                        → （ffmpeg，无模型）
33. 人物：声音定制（复刻）                    → 火山声音复刻（mega_tts）
34. 边做边改：单句 AI 改写                    → LLM_SCRIPT_MODEL = qwen-plus
35. 边做边改：说一句改文案 / 配音 / 某段 / 整条 → LLM_SCRIPT_MODEL = qwen-plus（只有「改文案」调模型）
36. 生成被拒收时的人脸检测（打码重试）         → VISION_MODEL = qwen-vl-max
```

**扣积分统一规则**（`server/src/billing/index.js:20`，`server/src/services.js:183-208`）：
- 每一笔 **积分 = ⌈真实成本（元）× 100 × 2⌉**（`BILLING_CREDIT_PER_YUAN=100`，`BILLING_MARKUP=2`）。每笔单独向上取整，所以任何有成本的调用最少扣 1 积分。
- 成本 = 代码里的估算价（文本模型按 `server/src/providers/http.js:56-59` 的千 token 价目表 × 实际返回的 token 数；视频 / 配音 / 对口型等按单价 × 秒数或字数）。**不是按账单**，真实联调后要校准。
- 每次调模型前先查余额（`S.llm` 只查「够不够 0.001 元」；视频每次提交前查这一段的估价），不够就停在断点，充值后自动接着做（`server/src/pipeline/index.js:33-38`）。
- 上游生成失败（视频没出来）按比例全额退积分（含利润，`billing/index.js:85-101`）。
- 下文每个环节写的「每次扣多少」，文本 / 视觉模型是按典型 token 数估的（实际随输入长短浮动）；按秒 / 按字计费的是公式。

**一条视频大概花多少**（估算：30 秒原片、8 个镜头、切 6 段、每段 5 秒、720p、没有自动重做）：

| 部分 | 积分 |
|---|---|
| 找对标（关键词 + 最多 30 轮决策 + 两轮评审 + 评语） | 约 10~40 |
| 看原片（口播识别 + 音乐分离 + 8 镜头标注 + 风格锚 + 拆解） | 约 75 |
| 文案 + 配音（8 句） | 约 20 |
| 逐段要求 + 花字契约 | 约 3~5 |
| **视频生成 6 段 × 1,830** | **10,980** |
| 质检 6 次 | 约 40 |
| 对口型 6 段 × 100 | 600 |
| **合计** | **约 11,700**（≈ 成本 58 元） |

每段多做一次自动重做，视频那一项就 +1,830、质检 +7。**最坏情况（每段都重做一次）约 22,500 积分。**视频生成占 90% 以上，其它环节加起来不到 2%。

---

## 一、整体架构

```mermaid
flowchart LR
  subgraph 客户侧
    WEB["网页前端<br/>web/（React + Vite）"]
    CLI["电脑客户端<br/>client/（抖音浏览器会话 + ffmpeg）"]
  end
  subgraph 服务端["服务端 server/（Fastify）"]
    API["HTTP 路由<br/>routes/index.js、routes/works.js<br/>+ SSE 事件 /api/events"]
    FLOW["流程编排 pipeline/flow.js<br/>（任务完成后自动推进）"]
    Q["持久化任务队列 queue/<br/>SQLite jobs 表：租约、检查点 step、让出 yield、<br/>等待 waitFor、重试、父子任务"]
    PIPE["pipeline 处理器<br/>keywords / find / fetch-source / analyze /<br/>make / script / compose(voice) / render /<br/>assets(lookbook·portrait·voice_clone) /<br/>recognize / storage-life"]
    BRIDGE["客户端命令通道 agent-bridge/<br/>（agent_commands 表，客户端长轮询）"]
    BILL["计费 billing/<br/>cost_ledger（成本）+ credit_ledger（积分）"]
    PROV["服务商适配 providers/<br/>llm · vision · video · image · asr · tts ·<br/>lipsync · portrait · audioSep · storage"]
    DB[("SQLite<br/>node:sqlite<br/>DATA_DIR")]
  end
  subgraph 外部服务
    DASH["阿里百炼 DashScope<br/>qwen-plus / qwen-vl-max / paraformer"]
    ARK["火山方舟 ARK<br/>Seedance 2.5 / Seedream / 音频分轨"]
    VOLC["火山 OpenAPI（AK/SK）<br/>人像库 + 活体认证"]
    SPEECH["火山语音<br/>TTS / 声音复刻"]
    MK["火山 MediaKit<br/>对口型"]
    TOS[("火山 TOS<br/>或本地 storage/")]
    DY["抖音网页"]
  end
  WEB -- REST / SSE --> API
  API --> FLOW --> Q
  Q --> PIPE
  PIPE --> FLOW
  PIPE --> BILL --> DB
  Q --> DB
  API --> DB
  PIPE --> BRIDGE
  CLI -- 长轮询领命令 / 回报结果 --> BRIDGE
  CLI -- 浏览器操作 --> DY
  CLI -- 预签名 PUT 上传 --> TOS
  PIPE --> PROV
  PROV --> DASH
  PROV --> ARK
  PROV --> VOLC
  PROV --> SPEECH
  PROV --> MK
  PROV --> TOS
```

**各部分职责**

| 部分 | 代码 | 做什么 |
|---|---|---|
| 前端 | `web/src/`（Home、Find/Pick、Work 确认页、Making 制作页、Done 成片页、Works、Library、People2、Credits） | 客户只做判断和选择；进度通过 SSE `/api/events` 推送 |
| 路由 | `server/src/routes/index.js`、`routes/works.js` | 鉴权、作品 / 素材 / 人物 / 积分接口，客户看到的文字统一过 `scrub` / `customerError`（`server/src/customer-text.js`） |
| 任务队列 | `server/src/queue/index.js` | SQLite 持久化：幂等键、原子领取 + 租约、`ctx.step` 检查点（重跑不重复提交、不重复扣费）、`ctx.yield` 让出（长轮询）、`ctx.waitFor` 等人工、指数退避重试、父子任务 |
| 流程编排 | `server/src/pipeline/flow.js`、`pipeline/index.js` | 任务类型 → 处理器；任务成功后自动推进（关键词→找对标；文案→配音；配音→刷新口型）；余额不足统一停在断点 |
| 客户端通道 | `server/src/agent-bridge/index.js` + `client/src/agent/agent.js` | 服务端 `bridge.call()` 写命令，客户端长轮询领取执行：`find.begin/end`、`platform.search/sort/filterTime/filterDuration/nextPage/openDetail/readComments`、`media.download`、`media.downloadAndPrep`、`file.saveLocal` |
| 计费 | `server/src/billing/index.js` | `beforeSpend` 预检、`record` 记成本并扣积分、`refund` 失败退还；客户只看积分（`CUSTOMER_KIND` 标签），成本只进 `cost_ledger` |
| 服务商 | `server/src/providers/` | `PROVIDER_MODE=mock` 时全部换成本地模拟（同价模拟扣费），见 `providers/index.js` |
| 存储 | `server/src/providers/storage/index.js` | `local`（本地目录 + HMAC 签名 URL，模型访问不到）或 `tos`（火山 TOS V4 预签名，公网可达）。**真实生成必须用 TOS**（`services.js:214-217`） |
| 媒体处理 | `packages/media/src/index.js` | ffmpeg：切镜头、抽帧、切段、擦字（delogo）、打码、拼接、混音（闪避 + 响度归一）、ASS 字幕、AIGC 元数据 |

**任务类型一览**（`server/src/pipeline/index.js:21-23`）

| 类型 | 处理器 | 触发 |
|---|---|---|
| `plan_keywords` | keywords.js | 一键做爆款 / 换一批 |
| `find_benchmarks` | find.js | 关键词完成后自动 |
| `fetch_source` | fetch-source.js | 进确认页 |
| `analyze_benchmark` | analyze.js | 就按这个做 |
| `make` | make.js | 就按这个做（总调度，带子任务） |
| `write_script` / `voice` | script.js / compose.js | make 子任务；改文案后自动 |
| `render` / `render_segment` / `segment_post` | render.js | make 子任务；单段重做；配音变了 |
| `finalize` / `compose` | render.js / compose.js | 客户点「合成成片」 |
| `save_local` | storage-life.js | 成片完成后自动 |
| `lookbook` / `portrait` / `voice_clone` / `recognize_asset` | assets.js / recognize.js | 素材库、人物 |

**作品状态**（`projects.state`）：`finding`（找对标）→ `choosing`（等客户挑）→ `ready`（确认页）→ `making`（制作中）→ `finalizing`（合成中）→ `done`（成片）。

---

## 二、找对标链路

### 环节 1：登录 / 选行业

- **代码**：`server/src/routes/index.js:67-82`（注册 / 登录）、`server/src/routes/works.js:75-82`（`POST /api/me/onboarding`）。
- **做了什么**：账号密码登录，写 session cookie；客户不能自己注册（`ALLOW_SELF_REGISTER` 真实环境默认关，由顾问开通），mock 下默认开、新号送 `SIGNUP_BONUS_CREDITS`（mock 200000 / 真实 2000）。选行业从 10 个里选（`packages/shared/src/goals.js:65`），外加一句「说说你卖什么」（≤200 字，存 `accounts.settings.about`）。登录后为 mock 模式启动内嵌模拟客户端。
- **API / 模型**：无。**积分**：0。

### 环节 2：一键做爆款（建作品 + 判断流量目标）

- **代码**：`server/src/routes/works.js:212-230`（`POST /api/works`）；流量目标判断 `server/src/mentions.js:38-43`。
- **做了什么**：
  1. 没选行业直接 400；补充框里 @ 了声音先校验（不能用就 400，不建半截作品）。
  2. 建作品：`state=finding`、`auto_mode=1`、默认 `bgm.mode=original`、开字幕。
  3. **流量目标不调模型**，按补充需求正则判断：含「私域 / 加微 / 私信 / 进群 / 评论区扣 / 留资 / 获客」→ 转私域；含「投流 / 带货 / 下单 / 转化 / 成交 / 购物车 / 卖货 / 直播间」→ 付费流；其余 → 自然流。三种目标的文案定位、引导动作、评审权重写在 `packages/shared/src/goals.js:6-58`，会被代入后面的提示词。
  4. `applyBrief`（`server/src/services.js:92-128`）把 @ 的产品 / 人物 / 声音 / 场景落到作品上（@人物且他的定制声音已就绪 → 同时用他的声音）。
  5. 排 `plan_keywords`。
- **API / 模型**：无。**积分**：0。

### 环节 3：关键词规划（行业 → 3 个抖音搜索词）

- **模型**：`LLM_KEYWORD_MODEL`，默认 `qwen-plus`（DashScope OpenAI 兼容 `/chat/completions`，流式，`response_format=json_object`）。
- **代码**：`server/src/pipeline/keywords.js:43-71`；提示词 `server/src/prompts/index.js:56-91`。
- **做了什么**：
  1. 输入 = 行业 + 流量目标 + 补充需求（@了产品就是「产品：名字（卖点）」+ 补充需求；没 @ 产品就加上「说说你卖什么」）+ 近 3 天搜过的词（最多 20 个，要避开）+ 补充需求里写的点赞门槛。
  2. 代码校验：恰好 3 个词；自然流必须 2 个泛化 + 1 个精准；其它目标至少 1 个泛化。不满足就带着问题让模型重来一次（user 换成 `keywords.js:58` + `keywords.js:72`）；还不满足就按词长强行改标（短的当泛化）。
  3. 关键词对客户不可见，只存 `projects.keywords`。
- **输入 / 输出**：输入 system + user 文本；输出 `{ routes:[{intent, keywords:[{text, kind:"broad|precise"}], note}] }`。
- **积分**：每次约 1 积分（约 1.5k 输入 + 300 输出 token ≈ 0.002 元）；不合规时多调一次。
- **推荐模型**：`qwen-plus`（保持）——输出很短、规则由代码兜底，没必要上更贵的模型。

**system（完整，`prompts/index.js:64-83`）**：

```text
      const system = `你是抖音短视频内容运营专家。用户会给一个行业/业务方向（可能还带产品词、目标人群、补充需求），你需要把它拆成一份「多路线搜索计划」，用于在抖音找到高赞爆款对标视频。

要求：
1. 路线要覆盖不同的搜索意图，而不是同一产品的几个同义词。例如：核心产品词、上手/佩戴/展示、穿搭/生活场景、效果/选购问题等（具体路线随行业灵活调整，不要硬套固定模板）。
2. 【按商业目标选「搜索词类型」（重要）】你的商业目标是「${g.key}」，搜索词类型要对应：
   - 自然流（涨粉种草）→ 搜「分享型词」：XX分享、XX测评、XX开箱、XX避坑、XX合集
   - 付费流（带货转化）→ 搜「决策型词」：XX好物、XX性价比、XX值得买、XX测评结果、XX怎么买
   - 转私域（获客加微）→ 搜「钩子型词」：XX怎么选、XX避坑指南、XX干货、评论区扣1、私信领XX
   产品词/品类词仍作为核心锚点，但叠加的后缀要往上述词类型靠，不要搜成纯展示型的关键词。
3. 关键词要具体、口语化、贴近抖音真实用户的搜索习惯（抖音用户搜得短，通常 2~8 个字）。
4. 如果补充需求里提到了具体产品词（如「和田玉手镯」「金刚菩提手串」），就把它作为核心锚点，叠加场景/痛点/人群后缀展开。
   - 【泛化边界】只往上泛化 1 档到「同品类的大类词」，不要泛化到完全不相关的大类——「玉手镯」「手镯」可以，「首饰/配饰」就太宽、会混进不匹配的对标。判断标准：泛化后的词搜出来的结果「大部分」仍是这个品类。
   - 没提产品词，就按行业 + 流量目标自由发挥。
${natural ? `5. 【自然流硬规则（必须满足）】本次一共 3 个词：其中 **2 个要「往上泛化一层」**（用更宽的大类词吃流量，例如「和田玉手镯」→「玉镯」「手镯推荐」），**1 个保持精准**（紧扣客户的具体产品）。在每个词上用 "kind" 标注 "broad"（泛化）或 "precise"（精准）。`
  : `5. 本次一共 3 个词，至少 1 个是品类泛化词（往上泛化 1 档），其余可以是精确产品词/场景词。在每个词上用 "kind" 标注 "broad"（泛化）或 "precise"（精准）。`}
6. ${likeThreshold > 0 ? `用户希望点赞 ≥ ${likeThreshold}（优先，非硬性）：关键词要偏向「能搜出高赞头部爆款」的具体场景/痛点/品类词。` : '尽量给出能搜到高赞爆款的具体场景/痛点/品类词，而不是泛泛行业词。'}
7. 宁缺毋滥：每个词都要是「搜了大概率出高赞爆款视频」的精准词，不要为了凑数堆同义词。总数恰好 3 个。
8. 输出必须是 JSON（不要多余文字）：
{ "routes": [ { "intent": "这条路线的搜索意图", "keywords": [ { "text": "词", "kind": "broad|precise" } ], "note": "为什么搜这些词" } ] }${excludeKeywords.length ? `
9. 以下关键词最近已经搜过了，务必避开，换全新的角度/意图（不要给同义词）：${excludeKeywords.join('、')}` : ''}`;
```

**user（`prompts/index.js:84-88`）**：

```text
const user = [
  `行业：${industry || '未设置'}`,
  `流量目标：${g.key}`,
  brief ? `补充需求（客户亲手输入，在合规前提下务必逐字落实；其中若有产品词/品类词请作为搜索核心锚点）：${brief}` : '',
].filter(Boolean).join('\n');
```

**不合规时的重试 user（`keywords.js:58`、`keywords.js:72`）**：

```text
plan = normalizeKeywordPlan(await S.llm(ctx, 'keywords', { ...params, __user: `${PROMPT_USER(params)}\n\n【上一次的问题】${problems.join('；')}。请严格按规则重新给出 3 个词。` }, { model: S.cfg.llm.models.keyword }));
```
```text
const PROMPT_USER = (p) => [`行业：${p.industry || '未设置'}`, `流量目标：${p.goal}`, p.brief ? `补充需求：${p.brief}` : ''].filter(Boolean).join('\n');
```

### 环节 4：找对标 AI 决策循环（每轮一个动作 + 客户端执行）

- **模型**：`LLM_FIND_MODEL`，默认 `qwen-plus`（图文版这一步用的是 qwen3.8-flash）。
- **代码**：`server/src/pipeline/find.js:41-204`；动作校验 `server/src/pipeline/find-validator.js`；提示词 `prompts/index.js:94-168`；客户端执行 `client/src/agent/agent.js:105-113` → `client/src/adapters/douyin/index.js`。
- **做了什么**：
  1. `find.begin`：客户端打开 / 复用已登录的抖音网页会话，同一个抖音号同时只允许一个找对标会话。
  2. 循环：每轮把「当前状态摘要」作为 user 发给模型（**每轮都是单轮对话，不带历史**），模型输出一个动作 JSON。
  3. 代码校验动作（白名单、参数枚举、不能重复搜同一个词、翻页 / 打开详情 / 读评论次数上限）；被拒的动作不执行，原因放进下一轮的「⚠️ 上次动作被拒绝」。
  4. 预算（`find-validator.js:2-5`）：最多 30 轮、40 次浏览器动作、8 个关键词、每词翻 4 页、打开 12 条详情、读 6 次评论、连续 5 轮无进展停；时长 6 分钟软提醒、8 分钟硬停（`FIND_BUDGET_SOFT_MIN` / `FIND_BUDGET_HARD_MIN`）。
  5. 通过的动作交给客户端在抖音网页上执行（搜索 / 排序 / 筛选 / 翻页 / 打开详情 / 读评论），结果合并进候选（去重、过滤图文、过滤 7 天内做过的对标）。
  6. **边找边出**：打开过详情、时长 ≤60 秒、代码兜底「好替换分」≥0.4 的，直接插进结果列表（最多 5 条），配一句规则拼出来的理由（`find.js:355-364`，不调模型）。客户此时就可以点「用这条做」，找对标会被停掉。
  7. 风控：限流 → 冷却后自动继续；需要验证 / 扫码登录 → 前端弹出验证窗口（客户端画面推流到网页）；客户端离线 → 等上线。
- **输入 / 输出**：输入 system（每轮相同）+ 状态摘要 user；输出一个动作，如 `{ "action":"search","keyword":"..." }`、`{ "action":"finish","picks":[{id,reason}] }`。
- **积分**：每轮约 1 积分（约 3~4k 输入 token），一次找对标最多 30 轮 → 最多约 30 积分。浏览器操作不扣积分。
- **推荐模型**：`qwen3.8-flash`——多轮决策要快，图文版找对标大脑已经在用；只看文字、不需要强推理。

**system（完整，`prompts/index.js:101-155`；其中「视频挑选标准」「好不好替换」两段见 `prompts/index.js:37-52`）**：

```text
      const system = `你是抖音「找对标」专员，负责找 3 条好替换的爆款短视频作为对标。

【你的最终目标】
找出 3 条好替换的对标视频。每条要满足：围绕目标产品/品类、能几乎一比一还原结构，只把场景换成相近场景、人物和产品换成客户的。
**点赞门槛是「优先」不是「硬性」**：千赞以上（上万更好）优先；实在找不到那么多高赞，几百赞的优质视频也完全可以用，凑齐 3 条即可。

${VIDEO_CRITERIA}

【客户信息】
行业：${industry || '未设置'}
流量目标：${g.key}（${g.bizGoalText}）
补充需求（在合规前提下逐字落实）：${brief || '（无）'}
建议起手关键词（已按流量目标规划好）：${keywords.join('、') || '（无）'}

【你的能力（想做哪个就输出对应动作，我会执行并把结果回给你）】
- search：搜一个关键词（keyword 非空，别重复搜已经搜过的词）
- sort：切换排序（mode 取 most_liked=最多点赞、latest=最新发布、general=综合排序）
- filter_time：切换发布时间筛选（range 取 half_year=半年内、week=一周内、day=一天内、all=不限）
- filter_duration：切换视频时长筛选（range 取 under_1m=1 分钟以内、1m_5m=1~5 分钟、all=不限）
- next_page：往下翻一页加载更多（对当前关键词的结果继续翻）
- open_detail：打开某条视频详情，确认时长、音乐、文案、数据（id 必须来自已发现候选）
- read_comments：读某条视频的评论区，判断真实需求（id 来自候选）
- feedback_user：只在「完全找不到任何可用对标」或「需要用户确认产品方向」这类极少数情况才用；能自己拿主意就别打断用户
- finish：挑好了，输出最终对标（1~3 条都行）

你完全自主决定每一步做什么，我不替你做任何判断。

【人工找对标的经验（强烈建议遵循，这是高手运营的标准打法）】
1. 搜关键词（先从建议起手词切入）
2. 切「最多点赞」（让高赞爆款排前面）
3. 筛「半年内」（优先选半年内的新爆款，但这是建议不是硬性；不够就放宽到「不限」）
4. 时长优先「1 分钟以内」
5. 关键词要多角度换着试：产品词、场景词、人群词、痛点词、材质词、搭配词。千万别只搜一个词就收工。

【决策要求】
- 目标是高赞爆款，但找不到足够多高赞时，几百赞的优质视频也要收，凑齐 3 条就好。
- 每搜一个新词，紧接着 sort（最多点赞）+ filter_time（半年内），让高赞爆款排到最前面再挑。
- 至少用 3 种不同角度的关键词；样本不够就 next_page 往下翻。
- 挑中的对标要 open_detail 确认时长合适（≤60 秒）、是视频而非图文、单人出镜、产品看得清、以口播为主。
- 看列表时就按「好不好替换」排除：多人群戏、产品看不清、纯画面混剪、镜头特别碎的，直接跳过，不用为它们打开详情。
- 动作别翻太频繁，避免触发抖音风控；也别拖太久，找到 3 条就 finish。

【底线】
- 只有「真的搜了很久、一条可用对标都找不到」时，才 feedback_user 问用户。只要找到 1~3 条可用的，就直接 finish。

【输出格式（严格 JSON，每次只输出一个动作）】
- search: { "action": "search", "keyword": "..." }
- sort: { "action": "sort", "mode": "most_liked|latest|general" }
- filter_time: { "action": "filter_time", "range": "half_year|week|day|all" }
- filter_duration: { "action": "filter_duration", "range": "under_1m|1m_5m|all" }
- next_page: { "action": "next_page" }
- open_detail: { "action": "open_detail", "id": "..." }
- read_comments: { "action": "read_comments", "id": "..." }
- feedback_user: { "action": "feedback_user", "message": "...", "options": ["...", "..."] }
- finish: { "action": "finish", "picks": [ { "id": "...", "reason": "为什么选它（回应视频挑选标准、好不好替换和客户需求）" } ] }`;
```

其中插入的 `${VIDEO_CRITERIA}`（`prompts/index.js:37-52`）：

```text
export const SWAP_CRITERIA = `【好不好替换（选对标时必须考虑）】
- 优先单人出镜（多人群戏难替换）；
- 产品清晰可见（画面里能看清产品，替换后才有对位）；
- 口播为主（人对着镜头讲，替换文案和口型最顺）；
- 时长 ≤60 秒（越短越稳，10~35 秒最佳）；
- 镜头不过碎（平均每个镜头 ≥1.5 秒，没有大量快切、特效、转场动画）。`;

const VIDEO_CRITERIA = `【视频对标的挑选标准（短视频版）】
1. 前 3 秒钩子强：开头一句话/一个画面就能留住人（提问、反常识、强对比、痛点直击、结果前置）。
2. 好替换：画面以「人物 + 产品」为主，没有复杂特效、多人群戏、大段动画或强依赖原作者个人 IP 的内容。
3. 完播结构好：节奏紧凑、信息密度高、结尾有留存或引导，整体是「钩子 → 展开 → 收尾/引导」。
4. 替换后逻辑仍成立：主体清楚（人在讲、手在展示、产品特写），换成客户的人、产品和相近场景后整条视频照样成立。
5. 时长合适：≤60 秒，10~35 秒最佳（太长生成成本和一致性风险都高）。
6. 镜头干净：少字幕遮挡、少贴纸花字、画质清晰、无平台水印以外的大面积遮挡。
7. 必须是视频（不要图文/图集）。
${SWAP_CRITERIA}`;
```

**每轮 user = 状态摘要（`prompts/index.js:159-167`），接近时长上限时再追加 `find.js:125` 的提示**：

```text
state({ candidates, usedKeywords, page, maxPage, roundsLeft, readCount, maxRead, hint, userReply, maxKeywords }) {
  const items = candidates.slice(0, 30).map((n, i) => {
    const s = n.stats || {};
    const dur = n.durationSec ? `${Math.round(n.durationSec)}秒` : '时长未知';
    return `${i + 1}. [${n.id}] 「${String(n.title || n.desc || '').slice(0, 26)}」 赞:${s.likes ?? '未知'} 评:${s.comments ?? '-'} 藏:${s.collects ?? '-'} ${dur}${n.detailRead ? ' ✓已读详情' : ''}`;
  }).join('\n');
  const kw = usedKeywords.length ? usedKeywords.map((k, i) => `${i + 1}.${k}`).join('、') : '（还没搜过）';
  return `已发现候选视频 ${candidates.length} 条（同一条只算一次，已自动过滤图文）：\n${items || '（暂无）'}\n\n【搜索进度】\n已搜关键词（${usedKeywords.length}/${maxKeywords}）：${kw}\n当前关键词已翻页 ${page}/${maxPage} 页。\n\n剩余轮次 ${roundsLeft}，已读详情 ${readCount}/${maxRead}。${hint ? `\n\n⚠️ 上次动作被拒绝：${hint}（请换个动作，别再重复同样的）` : ''}${userReply ? `\n\n💬 用户的最新回复：${userReply}（请在后续决策中遵循）` : ''}\n\n请决定下一步动作。`;
},
```
```text
const soft = elapsed >= budget.softMinutes ? '\n\n⏱️ 已接近时长上限，请优先用现有候选 finish。' : '';
```

### 环节 5：评审·初筛（从候选里挑 8 条进精评）

- **模型**：`LLM_REVIEW_MODEL`，默认 `qwen-plus`。
- **代码**：`server/src/pipeline/find.js:262-278`；提示词 `prompts/index.js:171-194`。
- **做了什么**：候选里先按时长（6~60 秒）过滤，按点赞排序取前 40 条交给模型初筛。代码传的是 `keep: 8`（提示词标题写的是「挑 6 条」，实际挑 8 条）。失败就按点赞排序兜底。
- **输入 / 输出**：输入候选的标题、赞藏评转、时长；输出 `{ picks:[{index}] }`。
- **积分**：约 1~2 积分。
- **推荐模型**：`qwen-plus`（保持）——纯文本排序，便宜够用。

**system（`prompts/index.js:181-190`，开头拼了通用底座 `BASE_PROMPT` 和客户信息 `persona`）**：

```text
      const system = `${BASE_PROMPT}
${persona({ industry, goal, brief })}

【本次任务：从一批真实抖音视频中，快速初筛出最值得细看的 ${keep} 条】
你会收到一批真实抖音视频（只含标题、互动数据、时长，暂未提供评论和画面）。请综合「点赞、收藏、评论数、转发、标题钩子质量、时长是否合适（≤60 秒，10~35 秒最佳）、从标题看是否单人口播 + 产品展示（好替换）」，挑出 ${keep} 条最值得进入精评细看的候选。
${likeThreshold > 0 ? `【点赞偏好】用户希望点赞 ≥ ${likeThreshold}，达标的优先；不达标但其他维度很好的也可以选（优先不是硬性）。` : ''}

输出必须是 JSON（不要多余文字）：
{ "picks": [ { "index": 1 } ] }
index 是候选编号（1 开始）。只选 ${keep} 条，按「最值得细看」的程度从高到低排序。若候选总数不足 ${keep} 条，就全选。`;
```

`${BASE_PROMPT}`（`prompts/index.js:12-20`）：

```text
export const BASE_PROMPT = `你是专业的短视频内容策划师。你的工作方式是「替换」：几乎一比一还原对标视频的结构、节奏、镜头和口播结构，只做替换——
场景换成差不多的场景；人物换成客户指定的人物；产品换成客户指定的产品；客户没指定人物或产品时，也要把人物和产品换个样子。
改动力度由你按这套规则定好，不需要客户选择。

【合规红线（最高优先级，任何要求都不能突破）】
1. 不原样搬运：成品里不得保留原视频人物的长相、原商品的样子、原作者的台词原句、名字、口头禅、个人经历和账号标识。
2. 只使用客户有权使用的人物、产品、声音素材；换脸、换背景不等于取得素材使用权。
3. 遵守广告法与平台规范：不写「最、第一、顶级、国家级、绝对、100%」等禁用词，不做无法证实的功效承诺。
4. 成品按国家规定标识为 AI 生成。`;
```

`${persona(...)}`（`prompts/index.js:25-34`）：

```text
function persona({ industry, goal, brief, tabooWords }) {
  const g = goalOf(goal);
  return [
    '你的客户信息如下：',
    `- 行业：${industry || '未设置'}`,
    `- 流量目标：${g.key}（${g.bizGoalText}）`,
    brief ? `- 补充需求（客户亲手输入；在不违反合规红线和替换规则的前提下逐字落实）：${brief}` : '',
    tabooWords?.length ? `- 禁用词（广告法红线，禁止出现）：${tabooWords.join('、')}` : '',
  ].filter(Boolean).join('\n');
}
```

**user（`prompts/index.js:177-180`、`191`）**：

```text
const lines = candidates.map((n, i) => {
  const s = n.stats || {};
  return `【候选${i + 1}】\n标题：${n.title || n.desc}\n数据：${s.likes ?? '?'} 赞 · ${s.collects ?? '?'} 藏 · ${s.comments ?? '?'} 评 · ${s.shares ?? '?'} 转\n时长：${n.durationSec ? n.durationSec.toFixed(1) + ' 秒' : '未知'}`;
}).join('\n\n');
```
```text
const user = `以下是从抖音真实抓取的候选视频（共 ${candidates.length} 条）：\n\n${lines}\n\n请初筛出最值得细看的 ${keep} 条，按优先级排序输出 index。`;
```

### 环节 6：评审·精评（补读详情 / 评论后排序）

- **模型**：`LLM_REVIEW_MODEL`，默认 `qwen-plus`。
- **代码**：`server/src/pipeline/find.js:279-308`（补读 + 精评），排序 `find.js:311-352`，落库 `find.js:222-248`；提示词 `prompts/index.js:196-239`。
- **做了什么**：
  1. 初筛后的前 8 条：没打开过详情的让客户端打开、没读过评论的读一次（受预算限制；客户选了「先用已找到的」就不再读，避免再触发验证）。
  2. 模型对全部候选排序，给 reason、钩子强度、好替换程度（replicability）、结构匹配。
  3. **好替换分**（拍板 P1：不让 AI 看封面，只看文字信号）：代码兜底分（时长、标题关键词，`find.js:312-320`）和精评的 replicability 取平均；综合分 = 0.5×精评名次 + 0.4×好替换分 + 0.1（AI 循环 finish 时选过）。好替换分 <0.4 的不给客户看。
  4. 取前 5 条，至少 2 条是历史没推荐过的；写 `benchmarks`（status=candidate），作品进 `choosing`。
- **输入 / 输出**：输入含评论区信号（≤220 字）、音乐、发布时间；输出 `{ picks:[{index, reason, hook_strength, replicability, structure_match, suggested_type}] }`。
- **积分**：约 2 积分。
- **推荐模型**：`qwen-plus`（保持）——要给客户看的 reason 需要一定文字质量，qwen-plus 足够。

**system（`prompts/index.js:207-235`；`${g.reviewWeights}` 按流量目标取 `goals.js:17-56`）**：

```text
      const system = `${BASE_PROMPT}
${persona({ industry, goal, brief })}

【本次任务：对初筛后的 ${candidates.length} 条候选视频做精评排序】
请按下面的「评审权重」和「视频挑选标准」，把这 ${candidates.length} 条按「最适合作为对标、最好替换」的程度从高到低排好序。
${likeThreshold > 0 ? `【点赞偏好】用户希望点赞 ≥ ${likeThreshold}（优先，非硬性）。未达门槛的，在 reason 里温和地诚实点明。` : ''}
${brief ? `【客户本次的补充需求】${brief}\n写每一条 reason 时，务必明确回应「这条对标对上了客户需求的哪个点」，而不是只说「点赞高、是爆款」。` : ''}
${relaxed ? '【诚实说明】本类目里没找到达到客户点赞门槛的候选，已放宽为「相对最高赞」的真实视频。请在 reason 里如实体现，不要伪装成达到了门槛。' : ''}

【评审权重（${g.key}导向，从高到低）】
${g.reviewWeights.map((w, i) => `${i + 1}. ${w}`).join('\n')}

${VIDEO_CRITERIA}

输出必须是 JSON（不要多余文字）：
{
  "picks": [
    {
      "index": 1,
      "reason": "一句话说明为什么这条值得作为对标，并回应客户的需求点",
      "hook_strength": 0.0,
      "replicability": 0.0,
      "structure_match": "match|partial|mismatch",
      "suggested_type": "结构更适合哪种目标（自然流/付费流/转私域），仅当 structure_match 不是 match 时给出"
    }
  ]
}
index 是候选编号（1 开始）。请把全部候选按推荐优先级排序输出（不要只给 3 条）。
hook_strength / replicability 取 0~1：前 3 秒钩子强度、好替换程度（单人出镜、产品清晰、口播为主、≤60 秒、镜头不碎越高）。`;
```

**user（`prompts/index.js:202-206`、`236`）**：

```text
const g = goalOf(goal);
const lines = candidates.map((n, i) => {
  const s = n.stats || {};
  return `【候选${i + 1}】\n标题/文案：${n.title || n.desc}\n数据：${s.likes ?? '?'} 赞 · ${s.collects ?? '?'} 藏 · ${s.comments ?? '?'} 评 · ${s.shares ?? '?'} 转\n时长：${n.durationSec ? n.durationSec.toFixed(1) + ' 秒' : '未知'}；音乐：${n.music?.title || '未知'}${n.music?.original ? '（原声）' : ''}；发布：${n.createTime ? new Date(n.createTime * 1000).toISOString().slice(0, 10) : '未知'}${n.commentText ? `\n评论区信号：${String(n.commentText).slice(0, 220)}` : ''}`;
}).join('\n\n');
```
```text
const user = `以下是从抖音真实抓取的 ${candidates.length} 条候选视频（含评论区信号）：\n\n${lines}\n\n请按上面的评审权重，把这 ${candidates.length} 条全部排序。`;
```

### 环节 7：找对标总评语

- **模型**：`LLM_REVIEW_MODEL`，默认 `qwen-plus`（纯文本输出，不要 JSON）。
- **代码**：`server/src/pipeline/find.js:249-250`；提示词 `prompts/index.js:241-254`。
- **做了什么**：给客户一段 2~4 句的总览，存 `projects.find_feedback`。失败忽略。
- **积分**：约 1 积分。
- **推荐模型**：`qwen-plus` 或更便宜的 `qwen-flash`——两三句话的总结。

**system（`prompts/index.js:247-250`）**：

```text
      const system = `${BASE_PROMPT}
${persona({ industry, goal, brief })}

请站在全局角度，用温和、诚实、具体的 2~4 句话回应客户：你要什么、我找到了什么、有没有达标、差在哪、建议怎么用这些对标。不要客套，不要夸大。直接输出纯文本。`;
```

**user（`prompts/index.js:251`）**：

```text
const user = `本次找到的对标：\n${picks.map((p, i) => `${i + 1}. 「${p.title}」${p.stats?.likes ?? '?'} 赞，${p.durationSec ? Math.round(p.durationSec) + ' 秒' : ''}；理由：${p.reason || ''}`).join('\n')}${likeThreshold ? `\n客户点赞偏好：≥${likeThreshold}` : ''}`;
```

---

## 三、确认与开工

### 环节 8：详情 / 确认页（用这条做 + 存原视频）

- **代码**：`POST /api/projects/:id/use`（`routes/works.js:243-266`）、`POST .../benchmarks/:bid/fetch-source`（`routes/works.js:268-283`）、`POST .../unuse`（`routes/works.js:284-295`）；处理器 `server/src/pipeline/fetch-source.js:12-45`；客户端 `client/src/agent/agent.js:115-135`。前端：`web/src/pages/work/Pick.jsx`（详情，只放封面、不下载、不播原片）、`web/src/pages/Work.jsx` 的 `Confirm`（确认页）。
- **做了什么**：
  1. 「用这条做」：只记下选中的对标，作品进 `ready`。**确认前不排任何花钱的任务**（拍板 P4）。找对标还在跑就停掉并释放抖音会话锁。
  2. 进确认页自动排 `fetch_source`：客户端用已登录的抖音会话下载原视频和封面，经服务端签发的预签名地址上传到 `acc/<账号>/proj/<作品>/bm_<视频id>/source.mp4`，写 `benchmarks.item.saved`。存储路径必须在本作品目录下，否则作废。
  3. 失败最多重试 3 次，前端显示「这条原视频暂时打不开…建议换一条」；开工时会回退到客户端重新下载。
  4. 客户可以在确认页改补充需求（@ 产品 / 人物 / 声音 / 场景 / 文案），删掉的 @ 会真的清掉。
- **API / 模型**：无模型；客户端命令 `media.download`。**积分**：0。

### 环节 9：就按这个做（开工预检 + 总调度）

- **代码**：`POST /api/projects/:id/start`（`routes/works.js:404-417`）；总调度 `server/src/pipeline/make.js:10-60`。
- **做了什么**：
  1. 只接受 `ready` 状态；先查余额够不够「看原视频」（0.3 元 = 60 积分），不够直接 402，不改状态、不排任务。
  2. 排 `analyze_benchmark`，作品进 `making`，排 `make` 总调度。
  3. `make` 按顺序建子任务、不停下来等确认：看原视频 → 形象预览（默认关，记 skipped）→ 改写文案 → 配音 → 一段一段做。每步没好就 `yield` 让出，过几秒再回来看。
  4. 信任模式（`TRUST_MODE`，后台开关、界面没有）：每段都好了直接合成成片。
- **API / 模型**：无。**积分**：0（只预检）。

---

## 四、看原片（`analyze_benchmark`，`server/src/pipeline/analyze.js:106-245`）

### 环节 10：看原片①——下载 / 切镜头 / 抽帧 / 切段

- **代码**：`analyze.js:119-152`；本地处理 `client/src/agent/prep.js`；ffmpeg 函数 `packages/media/src/index.js`（`detectShots` 78-94、`extractKeyframes` 108、`cutSegment` 126）；分段 `packages/shared/src/segments.js:11`。
- **做了什么**：
  1. 确认页的「存原视频」还在跑 → 等它（每 5 秒看一次，最多 20 分钟）；已存好（或客户自己上传的）→ **在服务端**直接处理；都没有 → 让客户端 `media.downloadAndPrep`（下载 + 本地处理 + 上传）。
  2. 处理：`ffprobe` 读时长 / 分辨率 / 是否有声音 → 镜头切换检测（ffmpeg `scene` 滤镜，阈值 0.18，最短镜头 0.6 秒）→ 每个镜头抽首帧 / 中间帧 / 尾帧（宽 720）→ 封面 → **按镜头边界切成生成段：每段 4~5 秒**（`SEGMENT_MIN_SEC=4`、`SEGMENT_MAX_SEC=5`；超长单镜头先均分硬切）→ 每段切成 `segments/seg_XX.mp4`。
  3. 上传：`source.mp4`、`cover.jpg`、所有关键帧、所有段。客户端回来的每个存储路径都必须在本作品目录下。
- **API / 模型**：无（ffmpeg）。**积分**：0。

### 环节 11：看原片②——口播识别（字级时间戳）

- **模型 / 服务**：`ASR_PROVIDER`，默认 `paraformer`（`PARAFORMER_MODEL=paraformer-v2`，DashScope 录音文件识别，异步）；可切 `volc`（火山大模型录音文件识别）。
- **代码**：`analyze.js:154-164`；服务商 `server/src/providers/asr/index.js:21-47`（paraformer）、`49-65`（volc）。
- **做了什么**：原片没声音就跳过。否则把 `source.mp4` 的**公网预签名地址**（6 小时有效，必须是 TOS）交给 ASR，异步提交后每 2~5 秒轮询，最多约 15 分钟。结果统一成 `{ sentences:[{start,end,text,words:[{w,s,e}]}] }`（秒），存进分镜的 `transcript`。
- **API**：
  - paraformer：`POST https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription`（头 `X-DashScope-Async: enable`，body `{ model, input:{ file_urls:[url] }, parameters:{ language_hints:['zh','en'] } }`）→ `GET /api/v1/tasks/{task_id}` → 下载 `transcription_url`。
  - volc：`POST https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit` → `/query`。
- **积分**：paraformer 成本 = 时长(时) × 0.288 元 → 1 分钟视频约 0.005 元 → **1 积分**；volc 按 2.3 元/时 → 1 分钟约 8 积分。
- **推荐**：`paraformer-v2`（保持）——DashScope key 已在用、带字级时间戳、便宜。

### 环节 12：看原片③——原片音乐分离 + 三项检查

- **模型 / 服务**：`AUDIO_SEPARATION_PROVIDER`，真实环境默认 `ark-audio`（`AUDIO_SEPARATION_MODEL=doubao-seed-audio-1-5`），**但没配 `AUDIO_SEPARATION_ENDPOINT` 就视为未启用**；也可设 `http`（自建分轨服务）或 `none`。复查用的 ASR 同环节 11。
- **代码**：`analyze.js:58-104`（`separateBgm`）、检查阈值 `analyze.js:31-52`；服务商 `server/src/providers/misc/index.js:130-272`。
- **做了什么**（拍板 P3：成片 = 新配音 + 分出来的原片伴奏；分不出来就用「节奏相近的音乐」）：
  1. 原片没声音 / 没启用 → 直接回退。
  2. 把原片地址交给分轨服务，拿伴奏轨（规则：排除人声 / 混合轨，优先 `type=bgm`，只有一条轨判失败）。
  3. **三项检查，任一不过就不用**（fail-closed）：时长差 ≤0.5 秒；平均音量 ≥ -45 dB；对伴奏再做一次 ASR，认出的字数 ≥ 原口播 30% 或和原口播连续 8 个字相同 → 判「残留人声」。检查本身做不了也算不过。
  4. 过关才存 `bm_xxx_bgm.m4a`，记进分镜 `source.bgmKey`。
- **API**：`ark-audio`：`POST {AUDIO_SEPARATION_ENDPOINT}`，body 见 `misc/index.js:140-150`（`{ model, content:[{type:'audio_url',audio_url:{url}},{type:'text',text:'请把这段音频分轨…'}], output_format:'wav' }`，**字段名标着「TODO(联调核对)」，是按同族接口推定的**），同步返回 `content.audios[]`，或返回任务 id 再轮询。
- **积分**：分轨按 `AUDIO_SEPARATION_PRICE_PER_MIN_YUAN=0.35` 元/分钟 → 30 秒约 **35 积分**、1 分钟约 70 积分；复查 ASR 约 1 积分。
- **推荐**：方舟音频分轨（`doubao-seed-audio-1-5`，需要开通并拿到 endpoint）——和视频生成同一个 key，链路最短；接口格式必须先联调核实。

**分轨请求里的提示词（`misc/index.js:146`）**：

```text
export function buildArkSepBody({ url, model }) {
  return {
    model,                                             // TODO(联调核对)：模型 ID 是否就是 doubao-seed-audio-1-5-261128 这类带日期的写法
    content: [
      // TODO(联调核对)：音频输入 item 的 type/字段名（按 video_url / image_url 的形状推定，未核实）
      { type: 'audio_url', audio_url: { url } },
      { type: 'text', text: '请把这段音频分轨：所有人声和说话声一轨，所有背景音乐一轨，非音乐类音效一轨。' },
    ],
    output_format: 'wav',                              // TODO(联调核对)：分轨产物格式是否支持 wav/mp3，默认 wav
  };
}
```

### 环节 13：看原片④——逐镜头视觉标注

- **模型**：`VISION_MODEL`，默认 `qwen-vl-max`（`VISION_PROVIDER=qwen-vl`，走 DashScope；可切 `doubao-vision` 用 `DOUBAO_VISION_MODEL`）。
- **代码**：`analyze.js:173-192`；送几张帧 `analyze.js:11-29`；提示词 `prompts/index.js:257-291`。
- **做了什么**：每个镜头调一次。送几张帧由 `SHOT_VISION_FRAMES` 决定，默认 auto：镜头 ≤1.5 秒送 1 张（中间帧）、≤4 秒送 2 张（首尾）、更长送 3 张。帧转成 base64 dataURL（长边 ≤1280）。同时给这个镜头里的口播文字和客户的产品品类。标注结果包括镜头类型、景别、运镜、动作、有没有脸 / 产品、**屏幕文字的逐字内容和位置框**（后面按框把原字擦掉）。单个镜头失败按默认值继续（余额不足除外）。
- **输入 / 输出**：输入 1~3 张图 + 文字；输出见下方 JSON。
- **积分**：每个镜头约 3~4 积分（3 张 720×1280 图约 3.6k token + 文本，qwen-vl-max 按 0.003/0.009 元每千 token 估）；8 个镜头约 30 积分。
- **推荐模型**：`qwen-vl-max`（保持）——文字框的位置精度直接决定擦字干不干净，这一步不宜降级。

**system（`prompts/index.js:263-287`）**：

```text
      const system = `你是短视频分镜师。你会收到同一个镜头的 ${frameLabels.length} 张图（${frameLabels.join('、')}，每张前有标注），以及这个镜头的口播文字。请客观标注这个镜头，用于后续「替换」（场景换成相近场景、人物和产品换成客户的）。只描述你看到的，不要臆测。
屏幕文字（花字、字幕、标签、价格）要逐处读出：
- 内容逐字照抄；
- 位置用相对画面的比例框（0~1），框要把这处文字连同描边、底框整个包住（后面会按这个框把原字擦掉，框小了会留下残字）；
- 标出类别（标题/字幕/标签/价格/其他），以及它出现在给你的哪几张图里（frames 只能填 first/mid/last 中给到你的那几个）；
- 不用记录颜色、字体、描边、动效：成片的字幕和花字会全片统一另做设计。

输出 JSON（不要多余文字）：
{
  "shotType": "口播人物|手持佩戴|产品特写|场景B-roll|图文字幕",
  "scale": "特写|近景|中景|全景",
  "camera": "固定|推|拉|摇|移|跟|手持晃动|变焦",
  "action": "一句话描述画面里发生了什么（人物动作、产品如何被展示）",
  "subjects": ["画面主体，如：女性主播、玉手镯、手腕"],
  "productVisible": true,
  "productDesc": "画面中产品的样子（若可见），便于换成客户产品时对位",
  "faceVisible": true,
  "facePosition": "人脸大致位置，如：画面上方居中；无人脸填空字符串",
  "textOverlay": "画面上的花字/字幕内容合在一起，没有就空字符串",
  "texts": [ { "text": "屏幕上的一处文字，逐字照抄", "box": { "x": 0.1, "y": 0.05, "w": 0.8, "h": 0.07 }, "style": "标题|字幕|标签|价格|其他", "frames": ["first"] } ],
  "lighting": "光线与色调，一句话",
  "swapTargets": { "person": true, "product": true },
  "replicability": 0.0,
  "risk": "替换风险（如：多人、遮挡、快速转场、复杂特效、文字过多），没有就空字符串"
}`;
```

**user（`prompts/index.js:288`）**：

```text
const user = `镜头 #${shot.index + 1}，时间 ${shot.start.toFixed(2)}s ~ ${shot.end.toFixed(2)}s（${shot.duration.toFixed(2)} 秒）。\n口播：${speech || '（无）'}${productHint ? `\n客户的产品品类：${productHint}（用于判断画面里的产品是否同类）` : ''}\n图依次是：${frameLabels.join('、')}。`;
```

### 环节 14：看原片⑤——全片风格锚

- **模型**：`VISION_MODEL`，默认 `qwen-vl-max`。
- **代码**：`analyze.js:194-216`；提示词 `prompts/index.js:293-322`；补齐 / 校正 `server/src/pipeline/texts.js:109-141`。
- **做了什么**：从所有镜头的中间帧里均匀挑 `STYLE_ANCHOR_FRAMES`（默认 6，3~10）张，连同镜头数、平均镜头时长、原片屏幕文字清单一起交给模型，总结「整体的样子」+ 一套全片统一的文字样式（标题 / 字幕 / 强调三类）。代码再校正：颜色必须是 `#RRGGBB`、标题位置 0.06~0.4、字幕位置 0.62~0.82 等，缺的用默认值。失败就用默认样式。
- **积分**：约 6 积分（6 张图）。
- **推荐模型**：`qwen-vl-max`（保持），或换图文版在用的 `qwen3.8-flash`——只要整体印象，不需要逐像素精度，换快模型可省时间。

**system（`prompts/index.js:299-318`）**：

```text
      const system = `你是短视频的剪辑指导。你会收到同一条短视频按时间顺序均匀抽出的 ${frameTimes.length || '若干'} 帧（每张前有时间标注），以及镜头数量、平均镜头时长和原片屏幕文字清单。
请总结这条视频「整体的样子」，作为替换后成片的「统一风格锚」：后面每一段画面、字幕和花字都按这份锚来做，保证成片前后一致。

要求：
1. 只总结全片共同的、稳定的特征（画质感觉、色调、光线、构图习惯、剪辑节奏、字幕和花字的排版习惯），不要逐帧描述。
2. 这是参考，不是复刻：成片要和原片气质相近，但允许为了自己前后统一做微调；不要写具体人名、品牌名、账号名。
3. 文字样式只给「一套」全片统一的设计：标题、字幕、强调（标签/价格）三类各一套；颜色用 #RRGGBB。原片看不出来的项，给常见、清爽、易读的默认值。层级要清楚：标题最醒目，强调次之，字幕清楚但不抢画面。
4. 位置用画面高度的比例（0=顶，1=底）：标题区不要高于 0.06，字幕区不要低于 0.82（抖音底部有按钮和文案会挡住）。

输出 JSON（不要多余文字）：
{
  "look": { "quality": "画质感觉，如：手机实拍、清晰、略暖", "color": "主色调", "lighting": "光线", "composition": "构图习惯", "mood": "氛围" },
  "editing": { "pace": "快|中|慢", "transitions": "硬切为主|有叠化|有特效转场", "note": "一句话剪辑气质" },
  "layout": { "titleY": 0.1, "subtitleY": 0.74, "emphasisZone": "top|middle|bottom", "align": "center|left" },
  "textStyle": {
    "title": { "color": "#FFFFFF", "stroke": "#000000", "bg": "", "size": "large", "bold": true, "anim": "pop|zoom|fade|slide|typewriter|none" },
    "subtitle": { "color": "#FFFFFF", "stroke": "#000000", "bg": "", "size": "medium", "bold": true },
    "emphasis": { "color": "#FFE14D", "stroke": "#000000", "bg": "", "size": "medium", "bold": true, "anim": "pop|zoom|fade|slide|typewriter|none" }
  }
}`;
```

**user（`prompts/index.js:319`）**：

```text
const user = `视频时长 ${Number(durationSec).toFixed(1)} 秒，${shotCount} 个镜头，平均每个镜头 ${Number(avgShotSec).toFixed(1)} 秒。\n抽帧时间：${frameTimes.map((t) => `${Number(t).toFixed(1)}s`).join('、') || '（未知）'}\n原片屏幕文字：\n${(texts || []).slice(0, 30).map((t) => `${t.start.toFixed(1)}~${t.end.toFixed(1)}s ${t.style || ''}：「${t.text}」（位置 y≈${(t.box.y + t.box.h / 2).toFixed(2)}）`).join('\n') || '（无）'}`;
```

### 环节 15：看原片⑥——拆解汇总 → 分镜 / 分段落库

- **模型**：`LLM_ANALYSIS_MODEL`，默认 `qwen-plus`（纯文本，不看图）。
- **代码**：`analyze.js:218-242`；提示词 `prompts/index.js:324-359`。
- **做了什么**：把对标视频信息、逐句口播、逐镜头标注交给模型，拆出钩子、节奏、结构、每镜头作用、为什么火、风格锚、替换建议。然后：
  - 组装分镜 `projects.storyboard`：`source`（时长、宽高、音乐 key）、`texts`（屏幕文字清单，`texts.js:13-35` 按送出的帧推算时间）、`transcript`、`shots`、`analysis`、`segments`、`styleAnchor`；
  - 重建 `segments` 表（每段 `pending`，记有没有脸）；
  - 作品 `stage=assets`。
- **积分**：约 2 积分。
- **推荐模型**：`qwen-plus`（保持）——输入已经是结构化文字，拆解主要供后面的文案使用，qwen-plus 足够。

**system（`prompts/index.js:331-354`）**：

```text
      const system = `你是资深抖音短视频编导 + 投放策略师。你的任务是「先整体理解，再拆解」，把一条爆款视频拆成可以几乎一比一照着替换的结构（场景、人物、产品换成客户的），而不是复述内容。
本次客户的商业目标：${g.bizGoalText}

请按以下维度拆解：
【0. 商业目标适配度】这条视频的结构是否适配客户目标，替换时在哪些镜头体现卖点/钩子/引导。
【1. 钩子】前 3 秒用了什么钩子（画面 + 台词），为什么能留人。
【2. 节奏】镜头数、平均镜头时长、切换节奏、信息密度的变化，哪里加速、哪里停留。
【3. 结构】按时间顺序把整条视频分成几个段落（如：钩子 → 痛点 → 展示 → 卖点 → 引导），每段对应哪些镜头。
【4. 每个镜头的作用】逐镜头一句话：它在整条视频里承担什么作用。
【5. 为什么火】综合数据、评论信号、内容本身，给出 2~4 条最关键的原因。
【6. 统一风格锚】主色调、光线、构图语言、氛围（替换时所有镜头共享）。
【7. 替换建议】换成客户的场景、人和产品时，哪些必须一比一保留、哪些要换、哪些镜头替换风险高。

输出 JSON（不要多余文字）：
{
  "hook": { "text": "开头台词或花字", "visual": "开头画面", "type": "提问|反常识|对比|痛点|结果前置|悬念|其他", "why": "为什么能留人" },
  "rhythm": { "shotCount": 0, "avgShotSec": 0, "description": "节奏描述" },
  "structure": [ { "part": "钩子", "shotIndexes": [0], "purpose": "这一段的作用" } ],
  "shotRoles": [ { "index": 0, "role": "这个镜头的作用" } ],
  "whyViral": ["原因1", "原因2"],
  "styleAnchor": { "color": "", "lighting": "", "composition": "", "mood": "" },
  "bizFit": { "match": "match|partial|mismatch", "where": "在哪些镜头体现卖点/钩子/引导" },
  "replicateAdvice": { "keep": ["必须保留"], "swap": ["可以换"], "risky": ["风险镜头及原因"] }
}`;
```

**user（`prompts/index.js:355-356`）**：

```text
const s = item?.stats || {};
const user = `对标视频：「${item?.title || item?.desc || ''}」\n作者：${item?.author?.nickname || ''}；音乐：${item?.music?.title || ''}；数据：${s.likes ?? '?'} 赞 · ${s.comments ?? '?'} 评 · ${s.shares ?? '?'} 转 · ${s.collects ?? '?'} 藏；时长 ${item?.durationSec ?? '?'} 秒\n${item?.commentText ? `评论区信号：${String(item.commentText).slice(0, 300)}\n` : ''}\n逐句口播（带时间）：\n${(transcript || []).map((t) => `[${t.start.toFixed(1)}-${t.end.toFixed(1)}] ${t.text}`).join('\n') || '（无口播）'}\n\n逐镜头视觉标注：\n${shots.map((x) => `#${x.index} ${x.start.toFixed(1)}-${x.end.toFixed(1)}s ${x.vision?.shotType || ''}/${x.vision?.scale || ''}/${x.vision?.camera || ''}：${x.vision?.action || ''}｜口播：${x.speech || '无'}`).join('\n')}`;
```

---

## 五、生成链路

### 环节 16：形象预览（开关默认关）

- **模型**：`IMAGE_PROVIDER=seedream`，`SEEDREAM_MODEL` 默认 `doubao-seedream-5-0-pro-260628`（方舟 `POST /images/generations`，图生图，尺寸 1440×2560）。
- **开关**：`LOOKBOOK_ENABLED`，**默认关**（老板 12-08 拍板：确认页没有原片画面、制作页没有展示位，它也不是视频生成的输入）。关着时 `make` 把它记成 `skipped` 直接往下走。
- **代码**：`server/src/pipeline/assets.js:53-97`；提示词 `prompts/index.js:374-398`。
- **做了什么**（开着时）：参考图 = 人物照片前 2 张 + 自拍正脸帧 + 产品图前 4 张 + 对标里第一个能看到产品的镜头中间帧；人物照片被拒收（隐私）就改用文字描述再出一次。
- **积分**：每张 0.25 元 → **50 积分**（每次重出都扣）。
- **推荐模型**：`doubao-seedream-5-0-pro-260628`（保持）——图文版已经在用，直接复用。

**prompt（单条，`prompts/index.js:386-395`）**：

```text
const attrs = immutableText(immutable);
const refs = [
  hasPerson ? '第一组参考图是同一位人物（多角度，同一个人）' : '',
  hasProduct ? `产品参考图是同一件产品「${productName}」的多个角度（同一件产品，不是多件）` : '',
  hasFrame ? '最后一张是对标视频的画面，只用来参考构图、动作、景别和场景类型' : '',
].filter(Boolean).join('；');
const prompt = [
  refs ? `${refs}。` : '',
  `生成一张竖版 9:16 写实照片，几乎一比一还原对标画面的构图和动作：${shotDesc || '人物自然地佩戴/手持产品，面向镜头'}。场景换成同类型、氛围相近的场景（不是原样照搬）。`,
  hasPerson ? '人物的五官、脸型、发型、肤色、体型必须与参考人物一致，一眼能认出是同一个人。' : `客户没有指定人物：换成同气质、同年龄段、但长相明显不同的另一个人${personText ? `（${personText}）` : ''}，不能是对标画面里的人。`,
  hasProduct ? `产品样子硬性还原：款式、形状、颜色、材质、纹理、比例 100% 忠实于产品参考图，只可换展示角度，绝对不可改样子。${attrs ? `不可变属性：${attrs}。` : ''}` : `客户没有提供产品图：把画面里的「${productName}」换成同品类、外观明显不同的近似款（颜色、纹样、细节要有区别）。`,
  '价值敏感类目（珠宝/玉石/文玩）：不得改色、不得美化成更绿/更透/更无瑕，不得改变瑕疵、珠数、尺寸；不得新增文字或 LOGO。',
  '物理正确：头颈肩躯干四肢比例自然，手指数量与关节正常，佩戴位置与遮挡关系真实。',
  styleAnchor ? `统一风格锚：色调 ${styleAnchor.color || ''}，光线 ${styleAnchor.lighting || ''}，氛围 ${styleAnchor.mood || ''}。` : '光线柔和自然，画面清晰锐利，电商质感。',
  instruction ? `客户补充（在不违反上面合规和替换规则的前提下落实）：${instruction}` : '',
].filter(Boolean).join('\n');
```

### 环节 17：改写文案（逐句替换口播）

- **模型**：`LLM_SCRIPT_MODEL`，默认 `qwen-plus`。
- **代码**：`server/src/pipeline/script.js:35-81`；代码检查 `script.js:6-25`；提示词 `prompts/index.js:481-531`。
- **做了什么**：
  1. 原片没口播 → 直接存空文案（成片只配音乐）。
  2. 补充需求后面追加 @文案 的正文（≤400 字，「意思照这个说，句子仍按原片节奏改」）和 @场景 的识别结果。
  3. 模型逐句改写；**代码检查**：句数必须一致；每句和原句相似度 ≤55% 且连续相同 <8 个字（原创红线）；字数 ≤ 原句时长 × 4.5 字 × 1.35 + 2；禁用词 / 敏感词（广告法词 + 账号设置里的禁用词 + 微信号 / 二维码等）；福格模型至少覆盖 2 个维度。
  4. 不过就把问题写进「上一版的问题」让模型重写，**最多 3 版**；3 版还有问题也保存，标出「有 N 处建议你看一下」。
  5. 存 `scripts`（逐句 + 标题 + 话题 + 福格 + 检查结果）。
- **积分**：每版约 2 积分（约 4k 输入 + 1.5k 输出），最多 3 版 → 2~6 积分。
- **推荐模型**：`qwen-max`——文案是客户直接看到、直接发出去的内容，贵几分钱换来一次过检、少返工，值得。

**system（`prompts/index.js:489-527`；`${g.positioning}` 等按流量目标取 `goals.js`）**：

```text
      const system = `${BASE_PROMPT}
${persona({ industry, goal, brief, tabooWords })}

${PRIORITY}

【本次任务：把对标视频的口播逐句替换成客户自己的口播】
规则：「换壳不换魂」——几乎一比一保留原口播的结构、节奏、句式和每一句在视频里的作用；内容替换成客户的产品和卖点，说法换成客户自己的。

一、替换规则（逐句）
1. 逐句对照原文替换：保持原句的核心意思、表达顺序、句式结构和逻辑关系，换一种自然、通俗、口语化的说法。
2. 不整段照搬原话，也不机械地只替换几个同义词；不把具体方法改成泛泛抒情。
3. 涉及产品/人物卖点时，替换成客户的产品名、卖点、参数；原作者个人经历、真实价格、无法核实的效果，改成中性表达，不写具体数字、不做主观背书。
4. 时长对齐：每句字数 ≈ 原句时长(秒) × 4.5 字（正常语速），允许 ±20%。原句是空白（纯画面）就输出空字符串。换了文案会重新对口型，所以节奏要贴着原句。

二、合规红线（最高优先级）
- 不照搬原话：每一句与原句的字面重合度必须很低，不能只换几个字、不能保留原句的独特说法和梗。
- 不得使用原作者的名字、口头禅、个人故事。
- 不得出现广告法禁用词（最、第一、顶级、国家级、绝对、100%等）和无法证实的功效承诺。

三、按目标组织结构（${g.key}）
- 定位：${g.positioning}
- 改编侧重：${g.adaptFocus}
- 开头：前 3 秒必须有钩子（沿用原片钩子的类型：${analysis?.hook?.type || '按原片'}）。${g.key === '转私域' ? '\n- 结构必须落成三段：① 戳痛点（你是不是也……）② 分析原因（为什么会这样）③ 给方向 + 行动指引（具体怎么做 → 评论区/私信）。' : ''}
- 引导动作：${g.cta}（参考：${g.ctaExamples.join(' / ')}）。放在最后一到两句。

四、客户补充需求：在不违反合规红线和替换规则的前提下落实（见上方客户信息）。

五、福格模型检查（B = 动机 × 能力 × 提示）
替换完自查：口播里是否至少覆盖 2 个维度——动机（为什么想要：好看/送礼/纪念/显气质…）、能力（为什么现在就能做到：好选/好搭/不踩坑…）、提示（什么时候行动：节日/换季/现在…）。在 fogg 字段说明。

输出 JSON（不要多余文字）：
{
  "lines": [ { "index": 0, "original": "原句", "text": "改编后的句子", "role": "钩子|痛点|分析|展示|卖点|信任|引导" } ],
  "title": "发布用的视频标题（20 字以内，有钩子，不含禁用词）",
  "hashtags": ["#话题1", "#话题2", "#话题3"],
  "fogg": { "motivation": "覆盖情况", "ability": "覆盖情况", "prompt": "覆盖情况", "covered": 2 },
  "cta": "最终使用的引导动作句"
}
lines 数量必须与原句数量完全相同，index 一一对应。`;
```

`${PRIORITY}`（`prompts/index.js:23`）：

```text
export const PRIORITY = '【优先级（从高到低）】① 合规红线 ② 替换规则 ③ 客户补充需求。客户补充需求在不违反前两者的前提下逐字落实；有冲突时按前者执行，并在说明里温和指出。';
```

**user（`prompts/index.js:528`）**：

```text
const user = `客户产品：${productName}\n卖点（客户填写，唯一可信来源）：${sellingPoints || '（未填写，只能用参考图能看出的外观特点）'}\n不可变属性：${immutableText(immutable) || '（未填写）'}\n对标拆解：钩子=${analysis?.hook?.text || ''}（${analysis?.hook?.type || ''}）；结构=${(analysis?.structure || []).map((s) => s.part).join('→')}\n\n原口播逐句（共 ${sentences.length} 句）：\n${sentences.map((s, i) => `${i}. [${s.start.toFixed(1)}-${s.end.toFixed(1)}s，${(s.end - s.start).toFixed(1)} 秒] ${s.text || '（无口播）'}`).join('\n')}${retryNote ? `\n\n【上一版的问题，请务必修正】${retryNote}` : ''}`;
```

### 环节 18：配音

- **服务**：`TTS_PROVIDER`，默认 `volc`（火山语音 HTTP `POST https://openspeech.bytedance.com/api/v1/tts`，`VOLC_TTS_CLUSTER=volcano_tts`，默认音色 `VOLC_TTS_VOICE=zh_female_shuangkuaisisi_moon_bigtts`，可选 4 个系统音色，`providers/tts/index.js:16-19`）；可切 `aliyun`（DashScope `qwen-tts`，音色 Cherry 等，但**不支持声音复刻**）。
- **代码**：`server/src/pipeline/compose.js:38-101`；服务商 `server/src/providers/tts/index.js:11-63`。
- **做了什么**：
  1. 逐句合成；每句的指纹 = 文字 + 声音 + 语速，指纹没变的直接复用（改一句只重配一句）。
  2. 声音是「clone:人物ID」时用这个人复刻好的音色（`S_` 开头的音色自动走 `volcano_icl` 集群）。
  3. 配出来比原句时间窗长 → ffmpeg 加速（最多 1.5 倍）对齐原片节奏。
  4. **每配好一句就落库**（中途余额不足 / 出错后续做，不重配不重扣）；配音期间客户又改了句子就再补一轮，最多 3 轮。
  5. 存到 `voice/l{句}_{指纹}.mp3`。
- **输入 / 输出**：输入 `{ app:{appid, token, cluster}, audio:{voice_type, encoding:'mp3', speed_ratio}, request:{text, operation:'query'} }`；输出 base64 音频 + 时长。
- **积分**：火山按 5 元/万字估 → 每字 0.1 积分，**一句 20 字约 2 积分**；阿里按 2 元/万字。
- **推荐**：火山语音大模型音色（保持）——要支持声音复刻只能用它；想先跑通可以临时切 `aliyun`（用现成的 DashScope key）。
- **提示词**：无（纯 TTS）。

### 环节 19：人物参考准备（没认证的人物 → 文字描述）

- **模型**：`VISION_MODEL`，默认 `qwen-vl-max`。
- **代码**：`server/src/pipeline/assets.js:33-51`（`personRefs`）；提示词 `prompts/index.js:362-372`。
- **做了什么**：在「逐段替换要求」之前、以及每段生成时调用：
  - 人物已认证入库（`active` 且有远端素材 id，且人像库开着）→ 用 `asset://<id>`（最多 2 张）当参考图，Seedance 只允许真人脸用这种方式；
  - 没认证 → 把人物照片前 3 张 + 自拍正脸帧交给视觉模型描述成一段外貌文字，**存进人物资料，同一个人只描述一次**；
  - 没 @ 人物 → 让视频模型换成「同气质、长相明显不同的另一个人」。
- **积分**：每个人物一次，约 4~5 积分。
- **推荐模型**：`qwen-vl-max`（保持）——外貌描述的细节决定「像不像」，一次性花费。

**system / user（`prompts/index.js:368-370`）**：

```text
      const system = `你会收到同一位人物的多张照片（同一个人的不同角度）。请用中文客观描述这个人的外貌，用于让视频模型生成「长得像这个人」的人物。只描述外貌特征，不推测身份、姓名、民族、职业，不评价颜值。
输出 JSON：{ "gender": "女|男", "ageRange": "如 28-35", "face": "脸型与五官特征", "hair": "发型发色", "skin": "肤色", "build": "体型", "style": "整体气质与常见穿搭风格", "promptZh": "一段 60~100 字、可直接用于视频生成的人物描述" }`;
      return { system, user: '请描述图中这位人物。' };
```

### 环节 20：逐段替换要求（给视频模型的编辑指令）

- **模型**：`LLM_SCRIPT_MODEL`，默认 `qwen-plus`（一次调用写全部段）。
- **代码**：`server/src/pipeline/render.js:397-404`（`render` 任务的 `contracts` 步骤）；提示词 `prompts/index.js:400-444`；占位符替换 `prompts/index.js:605-610`。
- **做了什么**：把每段包含的镜头标注、风格锚、客户产品 / 不可变属性、补充需求交给模型，给每段写 `preserve / change / existing_objects / remove / edit_prompt`，存进 `segments.contract`。`edit_prompt` 里用 `{{PERSON_REFS}}`、`{{PRODUCT_REFS}}`、`{{RELAY_REF}}` 占位，生成时再换成实际的参考图编号。
- **积分**：约 2~3 积分。
- **推荐模型**：`qwen-max`——这一次调用决定每段 1,830 积分的视频生成按什么指令做，指令写得准能少重做，几分钱很值。

**system（`prompts/index.js:407-440`）**：

```text
      const system = `${BASE_PROMPT}

${PRIORITY}

你是视频替换的「分段替换要求」撰写人。你会收到对标视频的逐段分镜，每段要交给视频编辑模型（以该段原视频为参考视频，做「编辑」而不是重新生成）。请为每一段写一份替换要求，并写出可直接交给视频编辑模型的中文指令。
每一段会直接生成成片用的画面（不再有低清小样，也不会再升一次清晰度），客户满意后直接拼接成片，所以要写完整、写确定，不要留给模型自由发挥。

【替换规则】几乎一比一还原：动作、运镜、构图、景别、节奏、光线、氛围、镜头逻辑都照原片；只做下面三件替换。
1. 场景：换成差不多的场景——同类型、同氛围、布局相近（如「卧室梳妆台」→「另一间风格相近的卧室梳妆台」），不是原样照搬，也不要换成完全不同的地方。
2. 人物：${hasPerson ? '换成客户的参考人物——五官/发型/肤色/体型像参考人物' : `客户没有指定人物——换成「同气质、同年龄段、但长相明显不同的另一个人」${personText ? `，外貌：${personText}` : ''}`}；表情、口型、手势、姿势、角度、神态照原片演绎；整套妆造换成原片那套的同类近似款。
3. 产品：${hasProductRefs ? '换成客户的产品——款式/形状/颜色/材质/纹理/比例 100% 忠实参考图；展示角度、手持方式、佩戴位置照原片。换角度可以，换样子绝对不行' : `客户没有提供产品图——把原商品换成同品类、外观明显不同的近似款「${productName}」（颜色、纹样、细节要有区别）`}。
4. 镜头逻辑保留：特写还是特写、手部展示还是手部展示、对比镜头还是对比镜头。
5. 只替换，不凭空创造：不加原片没有的人、物、文字、LOGO；原片里的花字字幕一律去掉（成片的字幕和花字后期按全片统一样式另加）。
6. 转场叠化帧里也不能残留原产品、原人物的影子。
7. 全片自洽：所有段共用下面给出的「统一风格锚」（画质感觉、色调、光线、氛围）。前后段的人物妆造、产品外观、场景布置、色调光线必须一致，像同一天用同一套设备拍的；风格锚是参考原片气质得来的，可以和原片略有不同，以成片前后一致为准。

【产品属性保真（珠宝/玉石/文玩）】色根、棉、纹理、裂、包浆、珠数、宝石数量、尺寸、金属颜色、LOGO 一律不得改变或美化。

【客户补充需求】${brief || '（无）'}——在不违反合规红线和替换规则的前提下落实。

输出 JSON（不要多余文字）：
{
  "segments": [
    {
      "index": 0,
      "preserve": "一比一保留的：动作、运镜、构图、景别、节奏、光线、镜头逻辑",
      "change": "替换的：场景换成什么样的相近场景、人物换成谁、产品换成什么",
      "existing_objects": ["原片已有、换成同类近似款保留的物件"],
      "remove": ["要去掉的：花字字幕、贴纸、原产品残影等"],
      "edit_prompt": "交给视频编辑模型的中文指令：以「严格编辑@视频1」开头，写清人物替换为@图片…中的同一个人、商品替换为@图片…中的${productName}、场景换成哪种相近场景，以及一比一保留的部分和产品不可变属性"
    }
  ]
}
edit_prompt 里用占位符 {{PERSON_REFS}} 表示人物参考图编号、{{PRODUCT_REFS}} 表示产品参考图编号、{{RELAY_REF}} 表示上一段末帧参考图编号（没有就会被替换为空），不要自己编号。`;
```

**user（`prompts/index.js:441`）**：

```text
const user = `客户产品：${productName}\n不可变属性：${immutableText(immutable) || '（未填写）'}\n${brief ? `补充需求：${brief}\n` : ''}${styleAnchor ? `统一风格锚：${JSON.stringify(styleAnchor)}\n` : ''}\n逐段分镜：\n${segments.map((s) => `【段 ${s.index}】${s.start.toFixed(1)}-${s.end.toFixed(1)}s（${s.duration.toFixed(1)} 秒）\n${s.shots.map((x) => `  镜头#${x.index} ${x.vision?.shotType || ''}/${x.vision?.scale || ''}/${x.vision?.camera || ''}：${x.vision?.action || ''}${x.vision?.productDesc ? `；原产品：${x.vision.productDesc}` : ''}${x.vision?.textOverlay ? `；花字：${x.vision.textOverlay}` : ''}`).join('\n')}`).join('\n')}`;
```

### 环节 21：花字文字契约（原片每处屏幕文字：保留 / 替换 / 删除）

- **模型**：`LLM_SCRIPT_MODEL`，默认 `qwen-plus`。
- **代码**：`render.js:406-418`（`textContract` 步骤）；落地检查 `server/src/pipeline/texts.js:41-66`；提示词 `prompts/index.js:549-571`。
- **做了什么**：原片没有屏幕文字就跳过。模型给每处文字定 keep / replace / delete；代码再兜底：含广告法禁用词的直接删；替换后超过原文 1.5 倍字数就截断；原「字幕」类一律删（成片按新配音重出字幕）。结果存 `settings.textContract`，并按段切给每段。失败就保留原文意思。
- **积分**：约 1 积分。
- **推荐模型**：`qwen-plus`（保持）——短句改写，规则由代码兜底。

**system（`prompts/index.js:556-567`）**：

```text
      const system = `${BASE_PROMPT}
${PRIORITY}

你是短视频「花字与字幕」的改写人。原片每一处屏幕文字都要给出处理方式，目标是成片拿到就能发，用户不用再剪辑。
成片的花字样式和排版会全片统一另做设计（参考原片气质，不逐处照抄原片的位置和样式），你只负责每一处文字「留不留、写什么」：
- keep：与产品/人物无关、换了也没意义的通用文字（如「建议收藏」「看到最后」），原样保留；
- replace：换说法、保留原意；原片的产品名/人物名/卖点换成客户的（产品「${productName || '客户的产品'}」，卖点：${sellingPoints || '未填写'}）；字数和原文相近即可，短句优先，一处尽量不超过 16 个字；
- delete：原作者的账号名、水印、价格/链接等无法核实或不该保留的；以及「字幕」类文字（成片会按新配音重新出字幕，原字幕一律 delete）。
同一类文字（比如每段开头的小标题）前后说法要统一、像同一个人写的。
遵守「${g.key}」的引导规则；不得出现广告法禁用词（最、第一、顶级、国家级、绝对、100% 等）和无法证实的功效。
客户补充需求：${brief || '（无）'}——在不违反合规和替换规则的前提下落实。
输出 JSON：{ "items": [ { "id": "原文字的 id", "action": "keep|replace|delete", "text": "成片里显示的文字（delete 时为空）" } ] }`;
```

**user（`prompts/index.js:568`）**：

```text
const user = `原片屏幕文字：\n${(texts || []).map((t) => `[${t.id}] ${t.start.toFixed(1)}~${t.end.toFixed(1)}s ${t.style || ''}：「${t.text}」`).join('\n') || '（无）'}`;
```

### 环节 22：逐段生成视频（擦字 → 组装指令 → 提交 → 轮询）

- **模型**：`VIDEO_PROVIDERS`，默认 `seedance`；`SEEDANCE_MODEL` 默认 `doubao-seedance-2-5-260628`（火山方舟 `POST /contents/generations/tasks`，`omni_reference` **编辑模式**）；第二引擎可灵 Kling 4.0 默认关（`KLING_ENABLED=false`）。
- **代码**：调度 `render.js:380-447`（`render`，段与段串行）；单段 `render.js:197-351`（`render_segment`）；指令组装 `render.js:45-59`；擦字 `render.js:62-77`；打码 `render.js:79-109`；服务商 `server/src/providers/video/seedance.js`。
- **做了什么**：
  1. **段与段串行**：上一段选定版本的末帧作为下一段的「镜头衔接」参考图（`RELAY=true`）；某段没出来，下一段就不做衔接。暂停只拦新提交。
  2. **擦字**（默认 `TEXT_RENDER_MODE=overlay`）：按环节 13 的文字框，用 ffmpeg `delogo` 把这一段参考视频里的原片文字擦掉（`seg_xx_clean.mp4`），让模型出干净画面，文字后期统一叠加。
  3. **参考图顺序**：人物（`asset://`，最多 2 张）→ 产品图（base64，最多 4 张）→ 上一段末帧（base64）。参考视频 = 擦过字的段（**必须是公网 URL**，`STORAGE_PROVIDER=tos`）。
  4. **指令** = 环节 20 的 `edit_prompt`（占位符换成「图片1、图片2…」）+ 人物 / 产品说明 +「画面中不要出现任何文字」+ 客户补充（全片补充、@场景、这一段的要求）。
  5. **提交前查余额**（这一段的估价），不够 → 段停在「等充值后继续」。提交成功立刻按估价扣积分。
  6. 轮询（mock 0.6 秒、真实 15 秒一次，让出 worker）。上游失败 → **全额退积分**。
  7. **被内容审核拒收**：参考视频含隐私（`PrivacyInformation`）→ 先做人脸检测（环节 36），给参考视频眼部打码，再不行打上半脸，再不行这段失败；人物照片被拒 → 改用文字描述人物再提交。
  8. 网络超时 / 5xx → 这一版保持排队，交给队列重试，不占自动重做次数。
- **输入 / 输出**：
  - 请求 body：`{ model, content:[{type:'text',text:指令}, {type:'image_url',image_url:{url},role:'reference_image'}…, {type:'video_url',video_url:{url},role:'reference_video'}], omni_reference_task_type:'edit', ratio:'adaptive', duration:-1, resolution:'720p', generate_audio:false, watermark:false, seed }`；
  - 轮询 `GET /contents/generations/tasks/{id}` → `content.video_url`、`last_frame_url`、`usage`。
- **积分**：成本 = 秒数 × 单价（`SEEDANCE_PRICE_720P=1.83` 元/秒；480p 0.9；1080p 4.1）→ 720p **每秒 366 积分，5 秒一段 1,830 积分**；清晰度 `SEGMENT_RESOLUTION`，默认 720p。可灵按 秒数 × 2 × 0.6 元估。
- **推荐模型**：`doubao-seedance-2-5-260628`（保持）——编辑模式（参考视频 + 参考图）是整套「几乎一比一替换」的前提，目前代码只有它按实测格式写过。

**发给视频模型的完整指令 = 下面这个函数拼出来的文字（`render.js:45-59`）**：

```text
export function buildPrompt({ contract, engine, person, products, relay, productName, extraPrompt, textMode = 'overlay', segTexts = [] }) {
  const personN = person.mode === 'asset' ? person.images.length : 0;
  const personLabels = Array.from({ length: personN }, (_, i) => engine.refLabel(i));
  const productLabels = products.map((_, i) => engine.refLabel(personN + i));
  const relayLabel = relay ? engine.refLabel(personN + products.length) : '';
  let text = contract?.edit_prompt || `严格编辑@视频1：将视频中的人物替换为{{PERSON_REFS}}中的同一个人，将视频中的商品替换为{{PRODUCT_REFS}}中的${productName}{{RELAY_REF}}。几乎一比一还原原视频的动作、运镜、构图、节奏和光线；背景换成同类型、氛围相近的场景。`;
  text = fillRefPlaceholders(text, { personRefs: personLabels.length ? personLabels : ['（见下方人物说明）'], productRefs: productLabels.length ? productLabels : ['（见下方产品说明）'], relayRef: relay ? `；${relayLabel}是上一镜头的最后一帧，人物与产品外观要与它保持一致` : '' });
  if (person.mode === 'text' && person.text) text += `\n人物外貌：${person.text}（替换后的人物要符合这段描述）`;
  if (person.mode === 'none') text += '\n人物说明：客户没有指定人物——把视频中的人物换成同气质、同年龄段、但长相明显不同的另一个人（不能还是原视频里的人）。';
  if (!products.length) text += `\n产品说明：客户没有提供产品图——把视频中的商品换成同品类、但外观明显不同的近似款（颜色、纹样、细节要有区别，不能还是原视频里的那件）。`;
  // 字幕与花字：默认出干净画面（文字后期按全片风格锚统一排版叠加）；切到 model 路径时让模型直接写字
  text += textMode === 'model' ? `\n文字：${modelTextPrompt(segTexts)}` : '\n画面中不要出现任何文字、字幕、花字、贴纸（成片的字幕和花字后期按统一样式另加）。';
  if (extraPrompt) text += `\n客户补充要求（在不违反上面替换规则和合规要求的前提下落实）：${extraPrompt}`;
  return text;
}
```

占位符替换（`prompts/index.js:604-610`）：

```text
// 把修改合同里的占位符换成实际的参考图编号（Seedance 用「图片N」，Kling 用 @image_N）
export function fillRefPlaceholders(text, { personRefs = [], productRefs = [], relayRef = '' }) {
  return String(text || '')
    .replaceAll('{{PERSON_REFS}}', personRefs.join('、'))
    .replaceAll('{{PRODUCT_REFS}}', productRefs.join('、'))
    .replaceAll('{{RELAY_REF}}', relayRef);
}
```

### 环节 23：质检打分 + 自动重做（最多 1 次）

- **模型**：`VISION_QC_MODEL`，默认 `qwen-vl-max`。
- **代码**：质检 `render.js:111-126`（`runQc`）；打分 `render.js:34-39`；选优 / 重做 `render.js:328-347`；提示词 `prompts/index.js:446-479`；配置 `server/src/config.js:137`。
- **做了什么**：
  1. 生成好的视频下载到本地、存一份，抽末帧和缩略图；在 12% / 38% / 62% / 90% 处抽 4 帧（宽 720、长边 ≤1024），连同产品参考图（最多 3 张）、人物参考图（1 张，只在有认证人物时）交给视觉模型。
  2. **分数** = 0.45 × 产品 + 0.30 × 人脸 + 0.25 × 瑕疵；`hardFail`（产品不可变属性不符 / 打码黑条 / 原产品残影 / 严重畸形）直接 0 分。
  3. 达标线 `QC_PASS_SCORE=0.75`。没有达标的版本、且自动重做次数没用完 → **再做一版**（同一指令，seed 换成 `1000 + 轮次×97 + 版次×13`）。`QC_MAX_RERENDER` 默认 **1**（12-11 拍板），所以每段最多 2 版。
  4. 用完自动重做还不达标 → **直接用分数最高的一版**，不给客户看分数，客户可以说一句再重做。所有版都没生成出来 → 这一段失败，积分已退。
  5. 质检本身失败 → 按 0.6 分处理（交给客户判断）。
  6. 每段默认只出 1 版（`PREVIEW_CANDIDATES=1`）。
- **积分**：每次质检约 6~8 积分（约 8 张图）。自动重做的那一版视频照样按 1,830 积分扣（拍板：调了模型就照实扣）。
- **推荐模型**：`qwen-vl-max`（保持）——要逐帧对比产品细节和人脸，精度优先；它一旦误判，就会多扣一次 1,830 积分的重做，不能省。

**system（`prompts/index.js:453-476`）**：

```text
      const system = `你是视频替换流程的质检员。你不是审美的裁判，也不发表个人意见。你唯一的工作是：拿着「对照表」逐项核对生成视频的抽帧，找出「流程要求做了、但成品里漏了或做错了」的地方，并打分。

你会依次收到：${hasProduct ? '产品参考图（若干）、' : ''}${hasPerson ? '人物参考图（若干）、' : ''}生成视频的抽帧（按时间顺序，每张前有标注）。

【对照表（唯一标准）】
1. 产品还原：${hasProduct ? `画面中的产品必须是「${productName}」，款式/形状/颜色/材质/纹理/比例与参考图一致。不可变属性：${immutableText(immutable) || '（未填写，按参考图判断）'}。数量、颜色、LOGO 任一不符即为严重问题。` : `客户没有提供产品图：画面中的「${productName}」要完整、自然、前后帧一致（没有参考图可比，productScore 按完整度和一致性打）。`}
2. 人脸一致：${hasPerson ? '人物要能一眼认出是参考图里的同一个人；各帧之间是同一个人。' : '各帧之间人物保持同一个人（客户未提供人物参考）。'}
3. 打码黑条：画面里不得出现黑色长条/色块遮挡眼睛或脸部（${maskUsed ? '本段参考视频做过眼部打码，模型可能把黑条也画进成片，务必仔细检查' : '一般不会出现，但仍需检查'}）。出现即严重问题。
4. 原产品残影：转场、叠化、运动模糊帧里不得残留原视频产品的影子或轮廓。出现即严重问题。
5. 瑕疵：手指数量/关节畸形、肢体比例失调、五官扭曲、画面闪烁撕裂、乱码文字、水印、多余的人或物。
6. 文字：${textMode === 'model' ? `画面里应写出的文字是：${(expectTexts || []).map((t) => `「${t}」`).join('、') || '（无）'}。检查错字、乱码、残留原文、与要求不符、出画或被遮挡。` : '画面里不应出现任何文字（文字后期统一叠加）；出现残留的原片文字、乱码字即为问题（type=text）。'}

【只做三件事】逐帧看；只报「明显没做到」的（high/medium），不报「可以更好」的主观意见；给出分数。

输出 JSON（不要多余文字）：
{
  "productScore": 0.0,
  "faceScore": 0.0,
  "defectScore": 0.0,
  "hardFail": false,
  "issues": [ { "frame": 1, "type": "product|face|mask_bar|ghost|defect|text", "severity": "high|medium", "issue": "具体问题" } ],
  "summary": "一句话结论"
}
分数 0~1（1 为完全符合）。出现「产品不可变属性不符 / 打码黑条 / 原产品残影 / 严重畸形」任一项时 hardFail=true。`;
```

**user（`prompts/index.js:477`）**：`请按对照表逐项质检。`（另附参考图和 4 张抽帧，每张前有「【产品参考图1】」「【生成视频第 1 帧（0.6 秒）】」这样的标注）

### 环节 24：对口型 + 每段试看文件

- **服务**：`LIPSYNC_PROVIDER`，真实环境默认 `volc-mediakit`（`POST https://mediakit.volcengineapi.com/api/v1/tools/lip-sync`，代码用 `ARK_API_KEY` 做 Bearer）；可设 `none` 关闭；`kling` 未接入（调用即报「待接入」）。
- **代码**：`render.js:156-193`（`postprocessCandidate`）、`render.js:355-374`（`segment_post`）；服务商 `server/src/providers/misc/index.js:38-57`。
- **做了什么**：
  1. 选定这一版后：从整条配音轨（按配音指纹缓存）切出这一段的音频。
  2. 这段有人脸且有口播 → 先查余额，再把视频和这段音频的公网地址交给对口型服务，存 `_lip_{配音指纹}.mp4`。**同一版 + 同一份配音已经对过就直接复用**，不重对、不重扣。对口型失败不影响流程，保留原画面并提示可单段重做。
  3. 把（对过口型的）画面和这段配音合成一个试看文件，客户在制作页直接看「这一段做出来的样子」。
  4. 之后配音变了（改句子 / 换声音 / 改语速），只对配音变了的段重新对口型（`flow.refreshStalePreviews`）。
- **输入 / 输出**：`{ video_url, audio_url }` → `data.video_url`（代码按**同步返回**写的）。
- **积分**：`LIPSYNC_PRICE_PER_SEC_YUAN=0.1` 元/秒 → **每秒 20 积分，5 秒一段 100 积分**。
- **推荐**：火山 MediaKit 口型同步（保持方向）——和视频同在火山生态；但接口、鉴权、同步还是异步都没核实过，必须先联调（见第九章）。
- **提示词**：无。

### 环节 25：合成成片前的对齐（finalize）

- **代码**：`POST /api/projects/:id/finalize`（`routes/index.js:380-393`）；处理器 `render.js:454-540`。
- **做了什么**（客户在制作页点「合成成片」；**不再重跑视频生成**）：
  1. 每段都必须已经做好，否则报「第 N 段还没做好」。作品进 `finalizing`（这期间改文案 / 改配音一律拒绝）。
  2. 等本作品所有进行中的配音 / 对口型做完。
  3. 有任何一句配音和最新文字对不上 → 补配（子任务，环节 18）。
  4. 逐段检查嘴型是否对应最新配音，对不上的补对口型（环节 24），同一版已经在对就等它。
  5. 排 `compose` 子任务。确定性失败 → 作品退回 `making`，通知「可以再点一次」。
- **API / 模型**：无（只调度）。**积分**：0（补配音 / 补口型按各自环节扣）。

### 环节 26：合成（拼接、混音、音乐、字幕、花字、导出）

- **代码**：`server/src/pipeline/compose.js:111-209`；花字排版 `texts.js:143-207`；ffmpeg `packages/media/src/index.js:201-270`（`normalizeClip`、`concatClips`、`buildAudioTrack`、`muxFinal`）、`374-411`（ASS / SRT）。
- **做了什么**：
  1. **画面**：每段用选定那一版（优先对过口型的），统一成 1080×1920（横屏 1920×1080）、30fps，并**对齐到原段时长**（保持原片节奏），然后拼接。
  2. **音乐**（`pickBgm`，`compose.js:111-120`）：客户上传的 → 用上传的；选「不要音乐」→ 不放；默认「原片」→ 用环节 12 分出来且过了检查的伴奏（绝不会用原片整条音轨）；否则 → 「节奏相近的音乐」。**注意：「节奏相近的音乐」目前是 ffmpeg 用三个正弦音（C-E-G 和弦）加颤音合成的环境音（`packages/media/src/index.js:468-472`），不是真正的可商用曲库**，节奏 BPM 按原片平均镜头时长估（80~140）。实际用了哪种记进 `renders.options.bgmUsed`，成片页按实际显示。
  3. **混音**：每句配音按原句开始时间放置；有口播时音乐音量 0.16、没口播时 0.35；口播时音乐自动压低（sidechain 闪避）；整体响度归一到 -16 LUFS；结尾 1.5 秒淡出。
  4. **字幕**：按实际配音时长切成每条 ≤14 字；位置和颜色取风格锚的字幕样式（0.62~0.82 高度）。
  5. **花字**：契约里保留 / 替换的文字，按风格锚统一排版（标题一套、强调一套），在安全区内（0.06~0.70），避开字幕带，同时出现的不重叠。
  6. **AIGC 标识**：只写隐式元数据（`buildAigcMeta`），画面上不叠角标（D-c 拍板）；口播稿里提示客户发布时勾选「内容由 AI 生成」。
  7. 导出到 `exports/v{版本}/`：`成片.mp4`、`字幕.srt`、`口播稿.txt`（标题 + 话题 + 逐句）、`封面.jpg`。作品进 `done`，`expires_at = 现在 + 15 天`，通知客户，排 `save_local`。
- **API / 模型**：无（ffmpeg）。**积分**：0。

### 环节 27：成片自动存到客户电脑

- **代码**：`server/src/pipeline/storage-life.js:6-28`（`save_local`）。
- **做了什么**：让客户端 `file.saveLocal` 把成片下载到本地文件夹（文件名「作品名-第N版.mp4」）；客户端不在线就每分钟等一次，直到作品过期。成片页也可以打包下载 zip（`routes/works.js:296`）。
- **API / 模型**：无。**积分**：0。

### 环节 28：我的作品 / 保存 15 天 / 到期提醒

- **代码**：`GET /api/works`（`routes/works.js:522`）；`sweepRetention`（`storage-life.js:30` 起，启动时跑一次，之后每小时一次）；「再做一条」`POST /api/projects/:id/again`（`routes/works.js:544`）。
- **做了什么**：作品列表按状态显示（找对标中 / 等你挑 / 制作中 / 已暂停 / 合成中 / 已完成 / 已过期）；作品在服务器保存 `WORK_RETENTION_DAYS=15` 天，到期前 `WORK_REMIND_BEFORE_DAYS=3` 天提醒下载，过期后清理成片和原视频文件（TOS 上目前只删这两类，见第九章）。
- **API / 模型**：无。**积分**：0。

---

## 六、支线

### 环节 29：素材库·产品图识别

- **模型**：`VISION_MODEL`，默认 `qwen-vl-max`（没有单独的环境变量）。
- **代码**：`POST /api/products/:id/recognize`（`routes/works.js:135-151`）；处理器 `server/src/pipeline/recognize.js:12-65`。
- **做了什么**：对产品第一张图（长边 ≤1024）识别品类和最多 6 项属性，写进素材的 `meta.desc / category / attrs`，产品页「AI 认出来的」用它。同一张图已有识别在跑就复用。余额不足 → 标记「积分不够，充值后会自动认」。
- **积分**：约 1 积分（预检 0.02 元 = 4 积分）。
- **推荐模型**：`qwen-vl-plus`——一张图认品类，用便宜一档的视觉模型就够；但代码里识别和镜头标注共用 `VISION_MODEL`，要分开需要改代码。

**system / user（`recognize.js:23`、`recognize.js:8-9`）**：

```text
  product: `这是客户的产品图。请只输出 JSON：{"category":"品类","attrs":[{"k":"颜色","v":"…"},{"k":"材质","v":"…"}]}。
category 用 2~8 个字（如 粉底液 / 香薰蜡烛 / 和田玉手镯）；attrs 最多 6 项，k 用看得懂的中文（品类/颜色/材质/形状/规格/瓶身），v 一行短句；看不出来的不要编。`,
```
```text
const out = await S.llm(ctx, kind === 'product' ? 'recognizeProduct' : 'recognizeScene', { system: kind === 'product' ? '你只输出 JSON，不要解释。' : '你只输出一句话。', user: PROMPT[kind] }, {
```

### 环节 30：素材库·场景图识别

- **模型**：`VISION_MODEL`，默认 `qwen-vl-max`。
- **代码**：`POST /api/scenes/:id/recognize`（`routes/works.js:117-126`）；处理器同上。
- **做了什么**：用一句 15~40 字描述场景，写进 `meta.desc`；识别好后，所有还没出片、@ 了这张图的作品重算 `sceneNote`（「场景换成「…」」），后面进逐段要求和视频指令。
- **积分**：约 1 积分。
- **推荐模型**：`qwen-vl-plus`——同上。

**prompt（`recognize.js:7`，system 为「你只输出一句话。」）**：

```text
scene: '这是客户要用的拍摄场景。用一句 15~40 字的中文说清：在哪、什么背景、什么光线、什么氛围。只输出这一句，不要解释。',
```

### 环节 31：人物：新加人物 + 本人认证扫码 + 入人像库

- **服务**：`PORTRAIT_PROVIDER=volc`，火山 OpenAPI（V4 签名，`VOLC_ACCESS_KEY_ID` / `VOLC_SECRET_ACCESS_KEY`，`service=ark`、`host=ark.cn-beijing.volcengineapi.com`、`Version=2024-01-01`）；`VOLC_PORTRAIT_LIBRARY_ENABLED` 默认开。
- **代码**：`POST /api/portraits`（`routes/index.js:496-512`）、`POST /api/portraits/:id/verify`（`routes/index.js:540-552`）；处理器 `server/src/pipeline/assets.js:102-141`（`portrait`）；服务商 `server/src/providers/misc/index.js:59-100`、`misc/volc-openapi.js`；前端 `web/src/components/VerifyPortraitModal.jsx`（12-11 新加的扫码弹窗）。
- **做了什么**：
  1. 新加人物：3~4 张照片（必填）+ 授权书（真人）或 AI 形象声明（虚拟）；可选自拍视频、声音样本。
  2. 真人点「保存并做本人认证」/「发起认证」→ `CreateVisualValidateSession` 拿到 H5 链接 → 前端弹窗显示二维码（内容 = 这个链接），本人用手机扫码，眨眨眼、转转头。
  3. 任务每 10 秒查一次 `GetVisualValidateSession`；通过 → `CreateAssetGroup`（带认证会话）→ 每张照片 `CreateAsset`（照片地址必须公网可达）→ 轮询 `GetAsset` 到 `Active` → 人物 `active`，之后生成时用 `asset://` 引用。
  4. 没通过 / 照片没通过 → `failed`，卡片和弹窗显示原因，可以重新认证。虚拟人物不做活体，直接建组入库。
  5. 选「先不认证，直接用」→ `text_only`，生成时用文字描述（环节 19）。
- **积分**：代码里**不扣积分**（人像库费用没有接入计费）。
- **推荐**：火山私域人像库（保持）——Seedance 只接受经人像库入库的真人脸（`asset://`），这是「换成本人」的唯一合规通道。

### 环节 32：人物：自拍视频处理

- **代码**：`server/src/pipeline/assets.js:148-164`（`prepareSelfie`）。
- **做了什么**：上传自拍视频后，取中间 3~8 秒（默认 6 秒）作为动作参考片段，再抽中间一帧当正脸参考图（补进人物参考，环节 16 / 19 会用）。
- **API / 模型**：无（ffmpeg）。**积分**：0。

### 环节 33：人物：声音定制（复刻）

- **服务**：火山声音复刻（`POST https://openspeech.bytedance.com/api/v1/mega_tts/audio/upload`，`Resource-Id: volc.megatts.voiceclone`；查状态 `/api/v1/mega_tts/status`）。
- **代码**：`server/src/pipeline/assets.js:167-196`（`voice_clone`）；服务商 `providers/tts/index.js:29-42`。
- **做了什么**：从 `VOLC_TTS_SPEAKER_IDS`（**需要先在火山控制台申请的音色 ID 池**，`S_` 开头）里挑一个还没用的，上传声音样本（base64）训练；每 20 秒查一次状态，好了以后 @ 的「声音」一栏出现「XX的声音」。池子空了会报错。
- **积分**：`VOICE_CLONE_PRICE_YUAN=5` 元 → **1,000 积分**（一次性）。
- **推荐**：火山声音复刻（保持）——阿里那边的复刻（CosyVoice）需要 WebSocket，代码没接。

### 环节 34：边做边改：单句 AI 改写

- **模型**：`LLM_SCRIPT_MODEL`，默认 `qwen-plus`。
- **代码**：`POST /api/projects/:id/script/lines/:idx/rewrite`（`routes/index.js:414-423`）；提示词 `prompts/index.js:533-548`。
- **做了什么**：客户在制作页点某一句「AI 改一下」，可以带一句要求；只返回改好的句子给前端，客户确认后才保存（保存后自动重配这一句、重对受影响段的口型）。
- **积分**：约 1 积分（预检 0.01 元）。
- **推荐模型**：`qwen-plus`（保持）——单句微调。

**system / user（`prompts/index.js:540-546`）**：

```text
      const system = `${BASE_PROMPT}
${PRIORITY}
你在做「局部微调」：只改这一句，按客户的要求改（在不违反合规红线和替换规则的前提下），其余不动。这是一场精准手术，不是重新创作。流量目标：${g.key}。
要求：口语化；约 ${Math.round(durationSec * 4.5)} 字（±20%）；保留原句在视频里的作用，但不照搬原句字面；不含广告法禁用词。
输出 JSON：{ "text": "改好的句子", "note": "改了什么" }`;
      const user = `对标原句：${original || '（无）'}\n当前句子：${current}\n客户要求：${instruction || '换个更自然的说法'}`;
      return { system, user };
```

### 环节 35：边做边改：说一句改文案 / 配音 / 某段 / 整条

- **模型**：只有「改文案」调 `LLM_SCRIPT_MODEL`（默认 `qwen-plus`）。
- **代码**：`POST /api/projects/:id/revise`（`routes/works.js:436-511`）、`/revise/redo-done`（`routes/works.js:512-521`）；提示词 `prompts/index.js:573-589`。
- **做了什么**：
  - **改文案**：模型只返回要改的句子，代码只替换真的变了的，然后自动重配这几句（环节 18）→ 受影响段重对口型（环节 24）。
  - **改配音**：@一个声音，或说「快一点 / 慢一点」（语速 0.8~1.3），不调模型，直接重配。
  - **改某一段**：这句话存成这段的补充要求，单段重做（重新走环节 22~24，按新视频扣费）；还没开始的段等轮到它时按新要求做。
  - **改整条**：追加到全片补充要求，没开始的段都按新要求；已好的段先问客户要不要也重做。
  - 合成中（`finalizing`）一律拒绝。
- **积分**：改文案约 1~2 积分；其余按后续重配 / 重做的环节扣。
- **推荐模型**：`qwen-plus`（保持）——局部修改。

**system / user（`prompts/index.js:580-586`）**：

```text
      const system = `${BASE_PROMPT}
${PRIORITY}
你在做「局部修改」：客户在制作过程中说了一句话，请只修改需要改的句子，其余句子一字不改。流量目标：${g.key}。
要求：句数不变、index 不变；改动的句子口语化，字数接近原来（时长要对得上原片）；不照搬对标原句；不含广告法禁用词。
输出 JSON：{ "lines": [ { "index": 0, "text": "改后的句子" } ], "note": "改了哪几句、怎么改的（一句话）" }
lines 只需列出改动的句子。`;
      const user = `客户这句话：${instruction}\n\n当前文案：\n${lines.map((l) => `${l.index}. ${l.text || '（无口播）'}（对标原句：${l.original || '无'}，${(l.end - l.start).toFixed(1)} 秒）`).join('\n')}`;
```

### 环节 36：生成被拒收时的人脸检测（打码重试）

- **模型**：`VISION_MODEL`（走视觉通道，`FACE_DETECTOR=vision`），默认 `qwen-vl-max`。
- **代码**：`render.js:79-109`（`ensureMaskedClip`）；提示词 `server/src/providers/misc/index.js:117-128`。
- **做了什么**：只在视频模型因参考视频含隐私（`PrivacyInformation`）拒收时触发：对这段每个镜头的首 / 中 / 尾帧找人脸框，取最大的一张脸，用 ffmpeg 给参考视频打码（先 `eyes` 眼部，再 `upper` 上半脸），再重新提交。
- **积分**：每张关键帧约 1 积分，一段通常 3~9 积分。
- **推荐模型**：`qwen-vl-max`（保持）——触发频率低；长期更好的做法是换成专门的人脸检测接口（坐标更准、更便宜），但代码目前只支持走视觉模型。

**system / user（`misc/index.js:122-123`）**：

```text
system: '你是人脸检测器。找出图中所有人脸（含侧脸、半遮挡），输出每张人脸的外接框，坐标为相对图片宽高的 0~1 小数。只输出 JSON：{"faces":[{"x":0.0,"y":0.0,"w":0.0,"h":0.0,"confidence":0.0}]}，没有人脸输出 {"faces":[]}。',
user: '请检测人脸。', images: [{ url: imageUrl, label: '待检测图片' }] });
```

---

## 七、API 服务商表

| 服务商 | 需要的环境变量 | 用到的环节 | 控制台要开通什么 | 开通状态 |
|---|---|---|---|---|
| **阿里百炼 DashScope** | `DASHSCOPE_API_KEY`、`DASHSCOPE_BASE_URL`（默认 compatible-mode）；模型名 `LLM_*_MODEL`、`VISION_MODEL`、`VISION_QC_MODEL`、`PARAFORMER_MODEL`；可选 `ALIYUN_TTS_MODEL` / `ALIYUN_TTS_VOICE` | 3、4、5、6、7、13、14、15、17、19、20、21、23、29、30、34、35、36（文本 + 视觉）；11、12（口播识别）；18（可选阿里配音） | 模型服务：`qwen-plus`、`qwen-vl-max`；语音识别：Paraformer 录音文件识别（`paraformer-v2`）；可选 `qwen-tts` | **已开通**（图文版在用 qwen-plus / qwen3.8-flash）。**短视频版另外用到的 `qwen-vl-max`、`paraformer-v2`、`qwen-tts` 图文版没用过，需要在百炼控制台确认这几个模型可调用** |
| **火山方舟 ARK** | `ARK_API_KEY`、`ARK_BASE_URL`；`VIDEO_PROVIDERS`、`SEEDANCE_MODEL`、`SEGMENT_RESOLUTION`、`SEEDANCE_PRICE_*`；`SEEDREAM_MODEL`；`AUDIO_SEPARATION_PROVIDER/ENDPOINT/TOKEN/MODEL`；可选 `DOUBAO_VISION_MODEL` | 22（视频生成）、16（形象预览，默认关）、12（音频分轨）、24（对口型代码用的也是这个 key）、可选视觉 | 视频生成 `doubao-seedance-2-5-260628`（含 omni_reference 编辑能力）；图片 `doubao-seedream-5-0-pro-260628`；音频 `doubao-seed-audio-1-5`（要拿到分轨接口地址） | **已开通**（图文版在用 Seedream 5.0 Pro）。**Seedance 2.5 视频生成模型和音频分轨模型需要在方舟控制台另外开通**（按模型单独开通 / 计费）；Seedream 可直接复用 |
| **火山引擎 AK/SK** | `VOLC_ACCESS_KEY_ID`、`VOLC_SECRET_ACCESS_KEY`、`VOLC_REGION`；`PORTRAIT_PROVIDER`、`VOLC_PORTRAIT_LIBRARY_ENABLED` | 31（人像库 + 活体认证）；TOS 签名也用这对密钥 | 方舟「私域人像库 / 真人人像」权益（活体认证会话、素材组、素材）；为 AK/SK 授权方舟 OpenAPI | **需要 Wayne 提供**（从没真用过） |
| **火山语音（豆包语音）** | `VOLC_SPEECH_APPID`、`VOLC_SPEECH_TOKEN`、`TTS_PROVIDER`、`VOLC_TTS_CLUSTER`、`VOLC_TTS_VOICE`、`VOLC_TTS_SPEAKER_IDS`；可选 `ASR_PROVIDER=volc` | 18（配音，默认）、33（声音复刻）、可选 11（火山 ASR） | 语音合成大模型（含所选 `*_moon_bigtts` 音色）；声音复刻（申请一批 `S_` 开头的音色 ID）；可选录音文件识别大模型 | **需要 Wayne 提供**（从没真用过） |
| **火山 TOS 对象存储** | `STORAGE_PROVIDER=tos`、`TOS_BUCKET`、`TOS_ENDPOINT`、`TOS_REGION`、`STORAGE_PRESIGN_EXPIRES`（密钥用上面的 AK/SK） | 所有环节的素材存取；**11、12、22、24、31 必须给外部服务公网地址，只能用 TOS** | 建一个 bucket（华北 cn-beijing），AK/SK 有读写权限 | **需要 Wayne 提供**（从没真用过） |
| **对口型服务（火山 AI MediaKit）** | `LIPSYNC_PROVIDER`（默认 `volc-mediakit`，可设 `none`）、`LIPSYNC_PRICE_PER_SEC_YUAN`；鉴权目前复用 `ARK_API_KEY` | 24 | MediaKit 视频口型同步 | **需要 Wayne 提供**（从没真用过；鉴权方式待确认） |
| 可灵 Kling（可选，默认关） | `KLING_ENABLED`、`KLING_ACCESS_KEY`、`KLING_SECRET_KEY`、`KLING_BASE_URL`、`KLING_PRICE_PER_SEC_YUAN` | 22 的第二引擎 | Kling 4.0 omni-video | 默认不用；代码按文档整理，未实测 |

---

## 八、配置速查表

> 默认值取自 `server/src/config.js`（行号标在后面）。`PROVIDER_MODE=mock` 时所有服务商都换成本地模拟，下面的服务商配置不生效。

**模型与服务商**

| 环境变量 | 默认值 | 用途 |
|---|---|---|
| `PROVIDER_MODE` | `mock` | `mock` / 真实（:28） |
| `LLM_PROVIDER` | `qwen` | 文本模型通道（:70） |
| `DASHSCOPE_BASE_URL` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | 百炼 OpenAI 兼容端点（:72） |
| `LLM_KEYWORD_MODEL` | `qwen-plus` | 环节 3（:74） |
| `LLM_FIND_MODEL` | `qwen-plus` | 环节 4（:74） |
| `LLM_REVIEW_MODEL` | `qwen-plus` | 环节 5、6、7（:74） |
| `LLM_ANALYSIS_MODEL` | `qwen-plus` | 环节 15（:75） |
| `LLM_SCRIPT_MODEL` | `qwen-plus` | 环节 17、20、21、34、35（:75） |
| `LLM_STALL_TIMEOUT_MS` | `300000` | 流式输出连续 5 分钟没数据才判卡死（:77） |
| `VISION_PROVIDER` | `qwen-vl` | 视觉通道；可设 `doubao-vision`（:80） |
| `VISION_MODEL` | `qwen-vl-max` | 环节 13、14、19、29、30、36（:81） |
| `VISION_QC_MODEL` | `qwen-vl-max` | 环节 23（:81） |
| `DOUBAO_VISION_MODEL` | `doubao-1-5-vision-pro-32k-250115` | `VISION_PROVIDER=doubao-vision` 时用（:82） |
| `SHOT_VISION_FRAMES` | `auto` | 每镜头送几张帧：auto / 3 / 2 / 1（:85） |
| `STYLE_ANCHOR_FRAMES` | `6` | 风格锚看几帧（3~10）（:87） |
| `ARK_BASE_URL` | `https://ark.cn-beijing.volces.com/api/v3` | 方舟端点（:89） |
| `VIDEO_PROVIDERS` | `seedance` | 视频引擎（:91） |
| `SEEDANCE_MODEL` | `doubao-seedance-2-5-260628` | 环节 22（:92） |
| `SEGMENT_RESOLUTION` | `720p`（依次回退 `FINAL_RESOLUTION`、`SEEDANCE_RESOLUTION`） | 每段直出清晰度（:33） |
| `SEEDANCE_PRICE_480P / 720P / 1080P` | `0.9` / `1.83` / `4.1` 元/秒 | 视频计费估价（:96） |
| `KLING_ENABLED` | `false` | 可灵第二引擎（:100） |
| `IMAGE_PROVIDER` / `SEEDREAM_MODEL` | `seedream` / `doubao-seedream-5-0-pro-260628` | 环节 16（:107） |
| `PORTRAIT_PROVIDER` / `VOLC_PORTRAIT_LIBRARY_ENABLED` | `volc` / `true` | 环节 31（:109） |
| `ASR_PROVIDER` / `PARAFORMER_MODEL` | `paraformer` / `paraformer-v2` | 环节 11、12（:115） |
| `TTS_PROVIDER` | `volc` | 环节 18（:117） |
| `VOLC_TTS_CLUSTER` / `VOLC_TTS_VOICE` | `volcano_tts` / `zh_female_shuangkuaisisi_moon_bigtts` | 火山配音（:117） |
| `ALIYUN_TTS_MODEL` / `ALIYUN_TTS_VOICE` | `qwen-tts` / `Cherry` | 阿里配音（:118） |
| `VOLC_TTS_SPEAKER_IDS` | 空 | 声音复刻音色 ID 池（:120） |
| `VOICE_CLONE_PRICE_YUAN` | `5` | 声音复刻计费估价（:119） |
| `LIPSYNC_PROVIDER` | `volc-mediakit`（mock 下 `mock`） | 环节 24（:123） |
| `LIPSYNC_PRICE_PER_SEC_YUAN` | `0.1` | 对口型计费估价（:123） |
| `AUDIO_SEPARATION_PROVIDER` | `ark-audio`（mock 下 `mock`） | 环节 12（:131） |
| `AUDIO_SEPARATION_ENDPOINT` / `TOKEN` | 空（空 = 未启用） | 分轨接口地址（:132-133） |
| `AUDIO_SEPARATION_MODEL` | `doubao-seed-audio-1-5` | （:134） |
| `AUDIO_SEPARATION_PRICE_PER_MIN_YUAN` | `0.35` | 分轨计费估价（:135） |
| `STORAGE_PROVIDER` | `local` | 真实生成必须改 `tos`（:111） |
| `TOS_BUCKET` / `TOS_ENDPOINT` / `TOS_REGION` | 空 / `tos-cn-beijing.volces.com` / `cn-beijing` | （:112） |
| `STORAGE_PRESIGN_EXPIRES` | `7200` 秒 | 前端用的签名地址有效期；给模型的固定 6 小时（:113） |

**流程与计费**

| 环境变量 | 默认值 | 用途 |
|---|---|---|
| `QC_PASS_SCORE` | `0.75` | 质检达标线（:137） |
| `QC_MAX_RERENDER` | `1` | 每段自动重做次数（12-11 从 2 改成 1）（:137） |
| `PREVIEW_CANDIDATES` | `1` | 每段每轮出几版（:102） |
| `SEGMENT_MAX_SEC` / `SEGMENT_MIN_SEC` | `5` / `4` | 生成段时长（:140） |
| `RELAY` | `true` | 上一段末帧做下一段衔接（:103） |
| `TEXT_RENDER_MODE` | `overlay` | 干净画面 + 后期叠字；`model` = 让视频模型直接写字（:128） |
| `LOOKBOOK_ENABLED` | `false` | 形象预览（:126） |
| `TRUST_MODE` | `false` | 每段好了直接合成（:66） |
| `FIND_MODE` | `loop` | 找对标方式（:65） |
| `FIND_BUDGET_SOFT_MIN` / `FIND_BUDGET_HARD_MIN` | `6` / `8` 分钟 | 找对标时长（`find-validator.js:3`） |
| `BILLING_CREDIT_PER_YUAN` | `100` | 1 元 = 100 积分（:52） |
| `BILLING_MARKUP` | `2` | 按成本 × 2 扣（:53） |
| `BILLING_MAX_CREDITS_PER_VIDEO` | `0`（关） | 单条视频积分上限（:54） |
| `SIGNUP_BONUS_CREDITS` | 真实 `2000` / mock `200000` | 新号赠送（:49） |
| `ALLOW_SELF_REGISTER` | 真实关 / mock 开 | 客户能否自己注册（:48） |
| `WORK_RETENTION_DAYS` / `WORK_REMIND_BEFORE_DAYS` | `15` / `3` | 作品保存与提醒（:67-68） |
| `AIGC_PRODUCER_ID` | `lingjing-video` | 隐式 AIGC 元数据（:142） |

---

## 九、未实测与待优化

> 现状：从注册到导出成片，只在 `PROVIDER_MODE=mock` 下跑通过（mock 的视频是给参考段换个颜色，配音是合成的正弦音，人像库和对口型是直通）。下面按「真接 API 时最可能出问题」的程度排序。

### 9.1 真接 API 最可能出问题的地方

1. **对口型（环节 24）几乎肯定要重写**：`misc/index.js:44-51` 的地址 `mediakit.volcengineapi.com/api/v1/tools/lip-sync` 来自调研文档，注释写明「未实测」。代码用 **方舟 API Key 做 Bearer**，火山 OpenAPI 类服务一般要 AK/SK 签名；代码按**同步返回 `video_url`** 写，真实服务大概率是异步任务；`httpJson` 默认 120 秒超时，同步等不到会被当成失败（这时只提示「口型没对上」，流程继续，但每段都会没口型）。
2. **音频分轨（环节 12）请求格式是推定的**：`misc/index.js:140-150` 有 3 处「TODO(联调核对)」（模型 ID 写法、音频输入字段名、输出格式），选轨规则依赖的 track `type` 取值也没核实。没配 `AUDIO_SEPARATION_ENDPOINT` 就全部走「节奏相近的音乐」。
3. **「节奏相近的音乐」是合成的正弦和弦**：分轨没配 / 没过检查时成片用的是 `synthAmbientBgm`（三个正弦音 + 颤音），听感和真正的「可商用音乐」差很远，而且这会是真实环境下的**默认结果**。需要接一个真的曲库（按 BPM / 情绪选曲）。
4. **人像库 / 活体认证（环节 31）接口全是推定的**：Action 名（`CreateVisualValidateSession`、`GetVisualValidateSession`、`CreateAssetGroup`、`CreateAsset`、`GetAsset`）、签名参数（`service=ark`、`Version=2024-01-01`、host）、返回字段（`H5Url || Url`、`SessionId || Id`、`Status` 的取值）都没实测。签名算法本身移植自实测过的 `volc_api.py`。**认证不通 = 真人脸进不了 Seedance**（只能走文字描述，长相会有差别）。
5. **Seedance（环节 22）**：请求格式来自实测跑通的参考代码，相对可靠，但要注意：
   - 参考视频必须是公网 URL → **必须先配好 TOS**，否则直接报「请配置 STORAGE_PROVIDER=tos」；
   - 参考视频 ≥4 秒（分段下限 4 秒就是为了它）、≤30.2 秒；
   - 产品图和上一段末帧用 base64 dataURL 传（长边 1280），一段最多 7 张图，请求体可能很大；
   - `PrivacyInformation` 拒收的错误码映射（`http.js:36-37`）只按字符串匹配，真实错误码不同就会当普通失败；
   - 单价 1.83 元/秒是按价目表估的，扣积分按估价而不是账单，联调后必须校准。
6. **存储（TOS）**：`put` 把整个文件读进内存再上传（大文件占内存）；过期清理在 TOS 上只删成片和原视频，分段、配音、关键帧会一直留着（上一轮审查已列出）；客户端上传走服务端签发的 PUT 地址，`Content-Type` 是 `application/octet-stream`。
7. **火山配音（环节 18）**：`*_moon_bigtts` 大模型音色能不能用 v1 HTTP 接口 + `volcano_tts` 集群，需要核实（大模型音色通常对应单独的集群 / 资源 ID）；时长取 `addition.duration`，取不到就用 ffprobe。
8. **声音复刻（环节 33）**：必须先在控制台申请一批 `S_` 音色 ID 填进 `VOLC_TTS_SPEAKER_IDS`，否则报错；状态码映射（2/4=好、3=失败）没核实。
9. **视觉模型 + JSON 模式**：所有视觉调用都带 `response_format=json_object`，`qwen-vl-max` 是否支持这个参数要核实（不支持会报 400）。另外 `VISION_PROVIDER=doubao-vision` 时，质检仍把 `VISION_QC_MODEL`（默认 `qwen-vl-max`）这个模型名发给方舟，会直接失败——切豆包视觉时要同时改 `VISION_QC_MODEL`。
10. **一次请求送的图片很多**：质检最多 8 张、风格锚最多 10 张，全是 base64，DashScope 对单次请求大小 / 图片数量有上限，长片子可能超。
11. **Paraformer（环节 11）**：要传 `source.mp4` 的公网地址；mp4 容器能不能直接识别、预签名 URL 带的查询参数会不会被拒，都要实测。
12. **抖音网页（环节 4、8、10）**：客户端靠网页 DOM 和接口解析（`client/src/adapters/douyin/`），抖音改版就会坏；风控 / 验证码的频率在真实账号上未知。
13. **计费口径全是估价**：文本模型按代码里的千 token 价目表（`http.js:56-59`，不在表里的模型按 0.002/0.006 兜底，比如 `qwen3.8-flash` 就会落到兜底价）；视频、对口型、配音、分轨、复刻都是单价 × 用量的估算。积分扣的是估价 × 2，和真实账单会有出入。
14. **人像库费用没进计费**：人像入库、活体认证如果收费，目前客户不扣积分。

### 9.2 流程与效果上的待优化点

1. **自动重做不带质检意见**：重做时指令完全一样，只换了 seed（`render.js:257`），质检发现的问题（产品宽度不对、有黑条）没有写进新指令，重做一次的改善概率偏低。
2. **质检阈值没校准**：0.75 达标线和 0.45/0.30/0.25 权重是在 mock 随机分上定的，真实模型的分数分布未知——可能大部分段都触发重做（视频成本翻倍），也可能几乎不触发。
3. **擦字用 ffmpeg `delogo`**：文字框靠视觉模型估，框小了留残字、框大了一片糊；擦过的痕迹可能被视频模型当成画面内容。
4. **找对标每轮不带历史**：决策循环每轮只给状态摘要，模型看不到自己之前的推理；图文版同样做法，但短视频候选信息更少（只有标题和数据），容易反复做无效动作。
5. **评审初筛的提示词写「挑 6 条」，代码传 8 条**（`find.js:273`）：标题和行为不一致，不影响结果，但读提示词时容易误解。
6. **识别产品 / 场景和镜头标注共用 `VISION_MODEL`**：一张图认品类用 `qwen-vl-max` 偏贵，想换便宜模型需要加一个单独的配置项。
7. **形象预览默认关**：开着时它也不是视频生成的输入，只给客户看；如果以后要让它影响生成，需要改流程。
8. **开工预检只查 60 积分**：「就按这个做」只确认够看原视频，后面每段 1,830 积分要做到哪段才发现不够（会停在断点、充值后续做，不会丢进度，但客户体验是「做一半停了」）。
9. **上一轮审查列过、和生产流程直接相关、还没改的**：找对标时余额不足会空转而不是等充值；`flow.analyze` 取消旧任务后可能拿回旧任务；compose 重试会让版本号跳号；`render.js` 的临时目录 `c` 不清理；客户端长调用的监听器会堆积。
