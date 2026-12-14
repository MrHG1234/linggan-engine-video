# 短视频版 · 代码审查修正 第二轮（WorkBuddy 执行）

> 背景：第一轮 `a339b7f`（REVIEW-FIX）已由 Musk老马 在干净副本 + mock 实例上逐条复核（npm test 132 全过）。
> 复核结论：H1、H2 后端、D-b、N1 后端、N5、M6 通过；**D-c 前端、D-a 前端、H3 的批量做、H4 的剩余入口、H5 的换音乐分支、M7 有缺口**；M1–M5、M8–M10、N2–N4 没做。
> 本文件按严重度从高到低。每条里的「复核现象」是我在 mock 上实测到的，修完请自己用同样方法再测一遍。
> 前一份说明里对应条目的细节仍然有效：`docs/短视频版-20261210-代码审查修正-WorkBuddy提示词.md`（下称「第一份」），本文件只写增量和差异。

## 〇、硬性规则（同第一轮，一条不能少）
1. 本地提交，一个或几个（建议：① 第一章 + 第二章；② 第三章 M；③ 第四章 N + 低风险），提交信息以 `REVIEW-FIX2:` 开头。**不 push**。
2. 只用 mock：`PROVIDER_MODE=mock` + 临时 `DATA_DIR`。不读 `.env`，不碰真实 `.data`，不调付费接口，不开 `MIGRATE_CREDIT_X10`。
3. 端口不要用 8787 / 8789 / 8790 / 5173 / 8791 / 8795 / 8797 / 8798 / 8800 / 8801 / 8802；自己挑空闲端口，只停自己起的进程。
4. **每个 H / D 修复和每个 M / N 修复都要有新增自动测试**（修之前会失败、修之后通过）；L 类顺手修的不强制。
5. 提交前四项全过：`npm test`、`npm run e2e`、`ui-wording`、`ui-smoke`（全路由）。
6. 涉及界面的改动截图放 `/tmp/ui-check/REVIEW2/`，在走查记录里新增一节「代码审查修正（第二轮）」逐条写：已修 / 部分 / 没修及原因，不能只写「已修」。**如果某条做不完，写清楚没做并说明，不要在总结里写成已完成。**
7. 已认可：流程图 20 屏「¥3,800 → 38,000」是旧口径；zip 200MB 上限（但 M8 要先判大小）。

## 一、第一轮没做完的（必须先做，最高优先级）

### R1 · D-c 前端还留着「AI 生成」角标（复核：不通过）
- 现象：`web/src/pages/work/Done.jsx:41` 成片预览上仍然有 `<span className="ov aigc">AI 生成</span>`（样式 `web/src/styles/kit.css:53`）。老板已拍板：**成片任何地方都不要可见的「AI 生成」角标**。
- 还有三处没收干净：
  - `server/src/pipeline/compose.js:195` 完成通知仍写「已加上『AI 生成』标识」→ 改成「可以预览、下载，自己去抖音发布」。
  - `server/src/routes/works.js:204`、`server/src/routes/index.js:159` 新建作品仍写 `settings.aiLabel: true`；`PATCH /api/projects/:id` 传 `settings:{aiLabel:true}` 仍然落库（复核：返回 200 且存进去了）。→ 新建不再写；PATCH 的 settings 走白名单（见 M2），`aiLabel`、`label` 一律丢弃。
  - 全站再 grep 一遍 `AI 生成` / `AI生成` / `aigc`：除了「发布时请在抖音『高级设置』里打开『内容由 AI 生成』」这句平台声明提醒（`Done.jsx:117`、口播稿 txt）和虚拟人像授权文案外，客户可见处都不该有角标。成片页预览、对比播放器、下载、我的作品卡、多任务小卡都要看。
- 已确认没问题的部分（不要改坏）：合成 ffmpeg 参数里已经没有 drawtext、`renders.options.label=false`、隐式元数据（`AIGC` / `description: 本内容由人工智能生成合成`）照写。
- 测试：① ui-smoke 打开成片页，断言页面文本里没有「AI 生成」小标（平台声明那句除外）；② 后端：`/finalize` 传 `options:{label:true}`、`PATCH settings:{aiLabel:true}` 之后合成，渲染参数里无 drawtext，`readMetadata` 仍能读到 AIGC 标识；③ 新建作品的 settings 里没有 `aiLabel`。

### R2 · D-a 前端：402 之后没有弹充值卡（复核：后端通过，前端不通过）
- 现象：后端 `/start`、`/batch` 余额不够返回 402，作品状态不变、0 任务（实测通过）。但前端 `Work.jsx:104`「就按这个做」和 `Find.jsx:39` 批量做只会弹一条红色错误提示，**没有弹充值卡**（`Work.jsx` 里连 `RechargeModal` 都没引入）。老板的决定是「直接 402 并弹充值卡」。
- 修：这两处捕获 `e.code==='INSUFFICIENT_CREDITS'`（或 `status===402`）→ 打开 `RechargeModal`，提示用客户的话「积分不够，充值后再开始」，同时不再弹重复的红色错误。
- 顺手：`/start` 的门槛是 `beforeSpend(0.3)` = 60 积分，59 积分会被挡（实测）。门槛抽成一个命名常量（如 `ANALYZE_ESTIMATE_YUAN`），两处共用；402 的提示里带上「大约需要 N 积分」（只说积分，不说成本）。`analyze.js` 里分轨前的 `precheck(0.1)`（20 积分）改成放在 `separateBgm` 里「分轨已启用且原片有声音」之后，不要在分轨关闭 / 没声音时也要求 20 积分。
- 测试：ui-smoke —— mock 402，点「就按这个做」→ 充值卡出现、作品仍在确认页；批量做同理。后端：余额恰好 59 / 60 的边界用例；分轨关闭时余额 5 积分不被 bgm 预检挡住。

### R3 · H3 批量做仍共享原视频（复核：部分通过）
- 现象：「再做一条」已去掉 `saved`（`works.js:509`，通过）。但 `/batch` 给第 2 条起新建作品时仍把 `bm.item`（带 `saved.key`）原样拷贝（`works.js:341`），多个作品共用同一个文件；任一作品过期 / 清理会删掉别人还要用的原视频。
- 修：`works.js:341` 拷贝时去掉 `saved`（`{...j(bm.item,{}), saved: undefined}`）；第 1 条（用原作品）保持不动。批量里每条作品开工前各自进确认页下载的口径不变——批量做是直接开工的，所以去掉 `saved` 后 analyze 走客户端下载分支，这是预期的。
- 测试：`/batch` 选 2 条（含已 saved 的那条）→ 新作品的 `benchmarks.item.saved` 为空；让原作品过期并 `sweepRetention` → 新作品仍能开工。

### R4 · H4 合成中还有一批入口没拦（复核：不通过）
我在「合成中」状态下逐个探测（有改动 = 返回 200 或排了新任务）。**仍然放行的**：
| 入口 | 位置 | 复核结果 |
|---|---|---|
| `POST /api/projects/:id/segments/:sid/rerender` | `routes/index.js:335` | 200，排了 render_segment（付费） |
| `POST /api/projects/:id/segments/:sid/choose` | `routes/index.js:306` | 200，改了选中版本并可能排 segment_post |
| `POST /api/projects/:id/render` | `routes/index.js:299` | 200，排了 2 个任务（付费重做） |
| `POST /api/projects/:id/script/lines/:idx/rewrite` | `routes/index.js:374` | 200，调 AI 并扣积分 |
| `POST /segments/:sid/approve`、`/segments/approve-all` | `routes/index.js:323,330` | 200，改了确认状态 |
| `POST /pause`、`POST /resume` | `routes/works.js:386-392` | 200；`resume` 在合成中还可能重新排 make |
| `POST /lookbook` | `routes/works.js:358` | 开关关着时 400，开关打开后无守卫 |
- 修：以上全部调用 `assertNotFinalizing(p)`（`routes/works.js:50` 已有，把它挪到公共位置让 `routes/index.js` 也能用）。
- **统一状态码**：现在有的 409、有的 400（`/revise`、`/voice`、`PATCH script/lines` 用 `bad()` 返回 400）。统一 409 + 同一句「正在合成，合好再改」，前端 toast 用同一句。
- 测试：把作品置为 finalizing（含「只有状态」和「有 active finalize 任务」两种），遍历上表 + 第一轮清单里的全部入口 → 全部 409，segments / settings 不变，jobs 不增加，余额不变。**测试里把入口清单写成数组，以后新增写接口时有人维护**。

### R5 · H5 换音乐触发的合成被取消 / 失败后应回到「已出片」（复核：不通过）
- 现象：`/bgm` 重新合成被取消后，作品变成 `making`（而不是 `done`），尽管已有成片。原因：`app.js:65` 读 `job.payload.backTo === 'done'`，但 `routes/works.js:/bgm` 从来没传 `backTo`（实测 payload 里没有）。另外 `render.js:526` 的「确定性失败回 making」分支同样不认 backTo。
- 修：`/bgm` 调 `S.flow.finalize(p.id, { backTo: 'done' })`；`render.js` 的 NonRetryableError 回滚也按 `ctx.payload.backTo` 回 `done`；通知文案按 done 版本。
- 已确认通过（不要改坏）：制作页点「合成成片」后被取消 / 最终失败 → 回到 `making` 并有通知；正常合成不会误触发回滚（实测无多余通知）。
- 测试：`/bgm` → 取消 → state=done；`/bgm` → compose 子任务确定性失败 → state=done；制作页 finalize 取消 → making（已有，保留）。

### R6 · H1 必须有自动化用例（第一轮没写）
- 用例 A（analyze）：账号余额足够开工，在 ASR 记账后把余额置 0（可 hook `billing.record`）→ analyze 任务进入 `waiting/credits`，`job_steps` 里**没有** `vision:*`，没有「没看清」事件；充值后续跑，风格锚不是 null。（我在 mock 上手工测过：已通过，只差固化成测试。）
- 用例 B（render）：某段视频记账后余额置 0 → 该段停在等充值，**没有**「自动检查没完成」「自动再做一版」事件；充值后这一段的第一版得到真实质检分，不是 0.6 的兜底分。
- 用例 C：`textContract` 的 catch 同理。

### R7 · M7 积分明细「素材与人物」过滤写偏了
- 复核：`Credits.jsx:24` 现在用 `x.delta < 0` 过滤，**把没挂作品的退款（delta>0，如声音定制失败退回）漏掉了**；右栏 `tops`（`delta>0`）又会把退款当成「最近充值」。
- 修：用 `kind` 区分：组内明细取 `kind IN ('charge','refund')`；右栏「最近充值」只取 `kind==='grant'`。
- 测试：账号有 1 笔充值、1 笔无作品扣费、1 笔无作品退款 → 「素材与人物」展开后是扣费 + 退款两行、没有充值；右栏只有充值。

### R8 · N1 的自动补认在 mock 里无法验证成功路径
- 复核：充值后确实自动排了 2 个识别任务（场景 + 产品，已通过）；但 mock LLM 对 `promptId=null` 的识别请求直接报「mock LLM 不认识的任务」，所以识别永远以失败收场，场景 `recognizeError` 变成 `failed`，无法验证「识别成功后清掉旧错误」。
- 修：给 mock LLM / mock vision 增加对 `recognize` 类请求的支持（`S.llm(ctx, null, {system,user}, {vision:true...})` 的 mock 返回一句场景描述 / 产品 JSON）；给 `recognize.js` 的调用传一个明确的 task 名（如 `recognizeScene` / `recognizeProduct`）方便 mock 识别。
- 测试：0 积分识别 → 402 + `GET /api/scenes` 带 `recognizeError='INSUFFICIENT_CREDITS'` → `grant` → 自动认出 `desc`、`recognizeError` 为空；产品同理。

### R9 · D-b 脚本小补充
- 复核：`--self-test`、check、dry-run、`--apply`（先备份 `app.db.bak-*`）在临时库上都通过；没给 `DATA_DIR` 时会拒绝运行。
- 补：库是 WAL 模式时，只复制 `app.db` 可能漏掉还没落盘的内容 → 备份时连 `-wal`、`-shm` 一起复制，或者脚本开头执行 `PRAGMA wal_checkpoint(TRUNCATE)`；脚本头部注释写明「先停服务再跑」。脚本头部注释写明「Wayne 先停服务，再在真实库上手动运行；本轮不要对真实 .data 运行」
- 测试：在测试里对「带 -wal 文件的临时库」跑 `--apply`，备份能被重新打开。

## 二、第一轮没做的（按严重度）
> 详细现象 / 位置 / 修法见「第一份」对应编号，下面只列提醒和复核补充。每一条都要测试。

### 中风险
- **M1 越权使用他人声音 / 素材**：`services.js:88`、`routes/works.js` 的 `@声音`、`routes/index.js:173,386`、`compose.js:53`、`compose.js:160`。写入时校验归属（`clone:` 必须是本账号 `voice_status='ready'` 的人像；bgm.assetId 必须是本账号音频），合成端查询加 account 条件。测试：A 把 voiceId 设成 `clone:<B 的人像>` / bgm 用 B 的音频素材 → 400 / 404，且不落库。
- **M2 settings / options 白名单**：`routes/index.js:173`（PATCH）、`compose.js:134`（payload.options 展开）。settings 只允许 `subtitles`、`bgm.mode`、`voiceSpeed`、`voiceId`（经 M1 校验）；`trustMode`、`needCredits`、`paused`、`textContract`、`sceneNote`、`extraAll`、`aiLabel` 等一律丢弃。`/finalize`、`/compose` 的 options 只收 `subtitles`、`bgm`。测试：PATCH 传这些键 → 不落库；/finalize 传 `label:true` → 无效。（与 R1 合并做。）
- **M3 「说一句」的 @场景 被重算覆盖**：`services.js:124-147`、`recognize.js:41-52`、`services.js:99-107`。「说一句」的场景存到单独字段（如 `settings.sayScenes`）或并入 `mentions.scenes`；三处重算统一合并，不覆盖。`repairSceneNote` 只处理 extraAll 里确有场景句的行；`recognize.js` 重算时跳过 `finalizing/done/expired` 作品，查 assets 时加 `deleted_at IS NULL` 和 account 条件。测试：说一句 @场景B → 重启（再跑 repair）/ 场景 A 识别完成 → sceneNote 同时含 A 和 B。
- **M4 `/batch` 防重**：状态检查已加（只允许 choosing/ready/finding，已通过）。还缺幂等：同一批勾选连点两次会建两组作品。加 batch 幂等键（作品 id + 勾选集合的哈希 + 时间窗）。测试：同一请求连续两次 → 只生成一组。
- **M5 下载没完就开工会重复下载 + 丢数据竞态**：`analyze.js:118-134`、`fetch-source.js:27`。（a）prep 里发现同一条 bm 有进行中的 `fetch_source` → `ctx.yield` 等它；失败再回退客户端下载。（b）`analyze.js:134`（`{...item, ...manifest.item}`）和 `fetch-source.js:27` 都用开始时读到的旧 item 整体覆盖写回，会互相丢字段（`saved.key` 可能丢 → 文件永远清不掉）→ 写回前重新读一次再合并。测试：fetch_source 进行中点开工 → bridge 没收到 `media.downloadAndPrep`，等下载完成后走已存分支；两个写入并发后 item 里 `saved` 与 manifest 字段都在。
- **M8 zip / 上传先整读进内存**：`works.js:273-286` zip 先用 `storage.stat` / `statSync` 判断是否超 200MB，超了直接拒、**不要先 localCopy / readFileSync**；`routes/index.js:244,422` 上传改流式写盘。测试：stat 打桩返回 300MB → 没有调用 `localCopy` / `readFileSync`。
- **M9 限频**：`routes/index.js:62-69` 登录按 IP + 账号限频（失败多次短暂锁定）；`/api/recharge/intent` 每账号每分钟 1 次，管理员通知不刷屏。测试：连续 20 次错误登录 → 429；充值意向 1 分钟内第 2 次 → 429 且只有 1 条管理员通知。
- **M10 成片页写死「沿用原片那首」**：`Done.jsx:42,84`、`compose.js:134-160`。compose 把 `pickBgm` 的实际 `plan.kind` 写进 `renders.options.bgmUsed`，`projectView` 透出，成片页按实际显示（没分出伴奏时说「节奏相近的音乐」）。测试：分轨没过检查 → `bgmUsed==='ambient'`，页面不出现「沿用原片那首」。

### 链路问题
- **N2 @名称 / 文件名进提示词**：`services.js:61` 的 `brief`（= `parseBrief(p.brief).text`）进了写文案、分段要求、文字改写、选对标等所有提示词（`prompts/index.js:31,87,112,213,425,441,566`）。给模型的 brief 去掉 `@场景/@文案/@声音` token（各走各的字段），`@产品/@人物` 换成不带 @ 的普通名称；文件名式名称（`.jpg/.png/.mp4` 结尾或 `IMG_` 开头）不进提示词。测试：brief 含 `@[IMG_2034.jpg](scene:x)` → 所有 prompt build 结果里没有 `IMG_2034`、没有 `@`。
- **N3 删人物后声音被悄悄换默认**：`routes/index.js:503`（硬删）、`compose.js:53`。删除前检查是否有未出片作品在用 `clone:<id>`，有就提示（409 + 说明）；合成时查不到要报清楚，不要静默回退默认声音。测试：作品用 clone 声音 → 删人物 → 返回提示；强行删后合成不静默换声。
- **N4 人像认证重复排任务**：`routes/index.js:500` 幂等键带 `now()`。同一人像已有进行中的 portrait 任务就直接返回。测试：连点 3 次 → 只有 1 个任务。

## 三、低风险（便宜的顺手做，做了请逐条报告）
- L3 Range 头非法 → 416（`routes/index.js:645`）；L5 `fetch-source` 要求 `bm.status==='selected' && p.state==='ready'`（`works.js:243-255`）；L7 客户只能重试 `failed`，`cancelled` 只给管理员（`routes/index.js:521`、`queue/index.js:172`）；L8 「再做一条」加 try/catch + toast（`Done.jsx:71,118`）；L10 zip 的 `content-disposition` 用 `filename*=UTF-8''…` 带 ASCII 兜底（`works.js:289`）。
- 其余（L1、L2、L4、L6、L9）这一轮不要求，要做请在总结里单独写明。

## 四、回报格式
- 提交号（每个提交做了什么）。
- 表格：编号｜处理（已修 / 部分 / 没修及原因）｜改动文件｜新增测试名。
- 四项测试结果（npm test 条数、e2e 用时、ui-wording、ui-smoke）。
- 截图路径 `/tmp/ui-check/REVIEW2/`（R1 成片页无角标、R2 充值卡弹出各一张）。
