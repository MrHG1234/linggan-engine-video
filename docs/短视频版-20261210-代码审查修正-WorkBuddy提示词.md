# 短视频版 · 代码审查修正（WorkBuddy 执行）

> 来源：Claude 整体代码审查报告 `docs/短视频版-20261210-Claude整体代码审查报告.md`（HEAD `17b1cbe`）＋ Musk老马 复核（逐条对代码核实，并在 mock 实例上复现了 H1–H5）。
> 本文件按**严重度从高到低**排序。三项老板决定（D-a / D-b / D-c）**已拍板**，照做，不要再问。

## 〇、硬性规则（每一条都必须遵守）
1. 只做本地提交，可以一次或分几次（建议按「高风险 / 中风险 / 低风险与收尾」分 3 个提交），提交信息以 `REVIEW-FIX:` 开头。**不 push**。
2. 只用 mock：`PROVIDER_MODE=mock` + 临时 `DATA_DIR`。**不读 `.env`、不碰真实 `.data`**，不调用任何付费接口。
3. 端口：不用 8787 / 8789 / 8790 / 5173 / 8791 / 8795 / 8797 / 8798 / 8800 / 8801；需要起服务就自己挑一个空闲端口，用完只停自己起的进程。
4. **每个高风险修复（H1–H5）都要新增自动测试**，测试要能在修之前失败、修之后通过。中风险尽量补测试。
5. 提交前三项测试全部通过：`npm test`、`npm run e2e`、`ui-wording`（以及 `ui-smoke` 全路由）。任何一项不过不许提交。
6. 改到界面的地方重新截图，放 `/tmp/ui-check/REVIEW/`，在走查记录里写一节「代码审查修正」逐条说明。
7. 已认可、不算问题：流程图 20 屏「¥3,800 → 38,000」是旧口径；zip 用 200MB 上限（但 M8 要把「先判大小」做掉）。
8. 做完回报：提交号、每条的处理结果（已修 / 部分 / 没修及原因）、四项测试结果。

## 一、老板已拍板的三项决定（12-10）
- **D-a 0 积分开工**：余额 ≤0（或不够「看原视频」的估算）时，「就按这个做」（`POST /api/projects/:id/start`）和「批量做」（`/batch`）**直接返回 402**，不改作品状态、不排任何任务；前端弹充值卡（`RechargeModal`），文案用客户的话：「积分不够，充值后再开始」。**做到一半余额不够，保持现在的「停在断点、充值后自动接着做」不变。**
- **D-b 被写坏的对标数据**：写两个一次性脚本放 `scripts/`：
  - `scripts/check-bm-corrupt.mjs`：**只读**，按 `DATA_DIR` 打开库，列出 `benchmarks.item` 被写坏的行（判断：`json_extract(item,'$."0"')='{'`，或解析后有 `"0"` 键），输出 id、project_id、作品状态、数量。
  - `scripts/repair-bm-corrupt.mjs`：**先备份**（复制整个 db 文件到 `app.db.bak-<时间戳>`，备份失败就退出），再把字符键按顺序拼回原 JSON 字符串、`JSON.parse` 后去掉 `saved` 写回；拼不回来的行只列出、不动。支持 `--dry-run`（默认就是 dry-run，加 `--apply` 才写）。
  - 两个脚本**都不准对真实 `.data` 运行**，只在临时库上用测试验证（新增测试：造一条坏行 → check 能找出 → repair --apply 后标题 / id / 链接恢复、备份文件存在）。之后由 Wayne 自己跑。
- **D-c 成片不要任何可见「AI生成」角标**：
  - 后端：`compose.js` 不再给画面叠角标（`labelText` 固定为 null，或直接去掉 `label` 这一项）；`config.aigc.visibleLabel` 去掉或默认 false 且没有任何入口能打开；`settings.aiLabel` 不再写入（`works.js:198`、`works.js:492`、`routes/index.js:159`）、不再透出（`routes/index.js:821`）；`/finalize`、`/compose` 的 `options.label` 和 `PATCH settings.aiLabel` **都不再被接受**（白名单里没有它）。
  - **隐式 AI 元数据照写、不能关**：`buildAigcMeta` + `aigcFfmpegArgs` 必须每次合成都写进文件，任何参数都关不掉。新增测试：合成出的 mp4 用 `readMetadata` 能读到 AIGC 标识；传 `options:{label:true}` / `settings:{aiLabel:true}` 画面也不叠角标。
  - 前端：`Done.jsx:41` 成片预览上的「AI 生成」小标去掉；检查下载（单个 mp4 和 zip）、我的作品卡、多任务小卡都没有 AI 角标。完成通知 `compose.js:193` 的「已加上「AI 生成」标识」改成不提角标（例如「可以预览、下载，自己去抖音发布」）。
  - `Done.jsx:117` 和 `口播稿.txt` 里「发布时在抖音高级设置里打开『内容由 AI 生成』」的提醒**保留**（那是平台声明，不是角标）。
  - 已经合成过的老成片画面里带着角标，不用处理；需要的话客户「换一首」或重新合成就会是新版。

## 二、高风险（必须修，每条带新测试）
### H1 余额不足被 catch 吞掉（已复现）
- 位置：`server/src/pipeline/analyze.js:161-170`（逐镜头看画面）、`analyze.js:177-195`（全片风格锚）、`render.js:297-299`（每段自动检查）、`render.js:402-404`（文字契约）。
- 复现：0 积分开工时 5 个镜头全记成「没看清」并作为 done 存进检查点，充值后也不再重看；视频提交后余额到 0 时，自动检查记 60 分 → 「自动再做一版」→ 充值后第 1 段多扣了一版视频（1464 积分）。
- 修法：这 4 处 catch 第一行 `if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e;`（与 `render.js:179`、`recognize.js:57` 一致）。全局搜一遍包着 `S.llm(` / `providers.*` 的 catch，同样处理。
- 测试：余额 0 跑 analyze → 任务 `waiting/credits`，`job_steps` 里没有 `vision:*`；render 在视频记账后把余额置 0 → `st.round` 不变、该段只有 1 条 video 扣费。

### H2 开工不查余额，ASR / 分轨先花钱（已复现）
- 位置：`routes/works.js:361-371`（/start）、`works.js:318-342`（/batch）、`analyze.js:140-145`（ASR）、`analyze.js:62-110`（分轨 + 伴奏转文字）。
- 复现：0 积分点「就按这个做」→ 200，作品进「制作中」，扣了口播识别 1 + 分轨 28 + 伴奏检查 1，余额变成 −30。
- 修法：按 **D-a**：/start、/batch 入口用「看原视频」估算做 `billing.beforeSpend`，不够 402；analyze 的 ASR、分轨、伴奏 ASR 调用前各加 `S.precheck(p, 估算, '看原视频')`（中途不够走断点）。前端确认页 / 批量做接住 402 弹充值卡。
- 测试：余额 0 调 /start、/batch → 402，state 仍是 ready / choosing，jobs 不增加；直接跑 analyze（余额 0）→ asr / audioSep 桩没被调用，cost_ledger 为空。

### H3 保留期清理写坏对标数据 + 共享原视频被删（已复现）
- 位置：`pipeline/storage-life.js:63`；`routes/works.js:496`（/again）、`works.js:332`（/batch）。
- 复现：① `{ ...bm.item }` 对字符串展开，item 变成 `{"0":"{","1":"\"",...}`。**不只没开工的作品**：作品过期（state=expired）后，原视频的 `saved.at` 一般已超过 15 天，下一次清理就会把它写坏——也就是**每条过期作品都会中招**。② 「再做一条」拷贝了 `saved.key`（指向原作品目录），原作品过期清理后文件没了，新作品点开工 → 看原视频直接失败（ENOENT）。
- 修法：第 63 行改 `{ ...j(bm.item, {}), saved: undefined }`；清理循环跳过 `expired` / 已删除作品里已经清过的行；/again、/batch 拷贝 item 时**去掉 `saved`**（新作品进确认页时重新下载，这和「选中才下载」的口径一致）；或者把 `saved.key` 拷贝成新作品自己的一份文件（二选一，推荐去掉 saved）。
- 配合 **D-b** 的两个脚本。
- 测试：造 ready + expired 两种作品、saved.at 回拨 16/31 天 → 清理后 item 的 title/id/url 不变、没有 `"0"` 键；/again 后让原作品过期 → 新作品开工成功（或重新下载）。

### H4 合成中仍能改（已复现）
- 位置：`works.js:456-462`（/revise/redo-done）、`routes/index.js:335-342`（rerender）、`index.js:306-317`（choose）、`index.js:358`（POST /script）、`works.js:344-349`（PUT /brief）、`index.js:166-176`（PATCH /projects/:id）、`index.js:390-396`（/compose）、`works.js:318`（/batch）、`index.js:374`（改写一句，也会花钱）。
- 复现：合成中 `/revise/redo-done` 返回 200，6 段全被改回 pending 并排了 render；`PATCH settings {trustMode:true, voiceSpeed:1.3}` 200 且落库；`POST /script` 200。
- 修法：抽 `assertNotFinalizing(p)`（`state==='finalizing'` 或有 active 的 finalize/compose → 409「正在合成，合好再改」），上面所有入口统一调用；前端 Making「也重做」弹窗同样拦。
- 测试：state=finalizing 依次调这些接口 → 全 409，segments / settings 不变、jobs 不增加。

### H5 合成被取消或自身失败后卡在「合成中」（部分属实，已复现取消场景）
- 说明：Claude 说「compose 失败就卡死」不准确——compose 子任务失败时 finalize 会抛 NonRetryableError 并回滚到 making（`render.js:519-526`）。**真正卡死的是**：① 客户 / 后台取消 finalize（`/api/jobs/:id/cancel` → `markCancelled`）；② finalize 自己在 compose 之前的步骤（配音补齐、对口型、存储）出普通错误，2 次用完变 failed。
- 复现：取消 finalize 后 4 秒，作品仍是 `finalizing`，「说一句」返回「正在合成成片，好了再改」，换音乐返回「这条还在制作」，我的作品卡一直「正在合成成片」。
- 修法：在 queue 的 failed / cancelled 统一钩子里（或 finalize handler 的 catch 里判断最终失败 + Worker 的 CancelledError 分支），把 `finalizing → making` 回滚并发「合成没完成，可以再点一次」通知；`/bgm` 触发的重新合成失败则回到 `done`（它是从已出片进来的，记下进入前状态）。
- 测试：finalize 抛普通 Error 超过 maxAttempts → state=making；finalize 运行中取消 → state=making；/bgm 后取消 → state=done。

## 三、中风险
- **M1 越权用别人的声音 / 音乐素材**：`services.js:88`、`works.js:424`、`routes/index.js:173,386` 写 voiceId 不校验；`compose.js:53` 查 portraits 无 account 条件；`compose.js:160` `S.asset(plan.assetId)` 没传 accountId。修：写入时校验 `clone:` 必须是本账号且 voice ready；两处查询加 account。测试：A 用 B 的 clone / 音频 → 400 / 404。
- **M2 PATCH settings / options 任意写**：`routes/index.js:173`、`compose.js:134`。修：settings 白名单（subtitles、bgm.mode、voiceSpeed 等），options 白名单；**按 D-c 不再接受任何 label / aiLabel**；trustMode、needCredits、paused、sceneNote、extraAll、textContract 客户端写不进。
- **M3 「说一句」的 @场景 被重算覆盖**：`services.js:124-147`（每次启动 repairSceneNote，只取第一个场景）、`recognize.js:41-52`、`services.js:99-107`。修：说一句的场景单独存（如 `settings.sayScenes`）或并入 mentions；三处重算改成合并；repair 只处理 extraAll 里确实有场景句的行。另外 `recognize.js:47` 查 assets 要加 `deleted_at IS NULL` 和 account 条件，并跳过 finalizing / done / expired / 已删除作品。
- **M4 /batch 不查状态 / 不防重**：`works.js:318-342`。只允许 choosing / ready（finding 先 stopFind）；batch 幂等键防重复点击；和 D-a 一起做 402。
- **M5 下载还没完就开工会再下载一次**：`analyze.js:118-133`。prep 里如果同一条 bm 有进行中的 fetch_source，先 `ctx.yield` 等它；失败再回退客户端下载。同时修 **竞态**：`analyze.js:134` 与 `fetch-source.js:27` 都用开始时读到的旧 item 整体覆盖写回，会互相丢掉对方写的字段（例如 saved.key 丢了 → 文件永远不会被清理）。改成写回前重新读一次再合并（或用 `json_set` 只改自己那部分）。
- **M6 Making.jsx 调了未定义的 `toast`**：`Making.jsx:239,269,293`。改成 `const { toast, toastError } = useApp();`，补 ui-smoke。
- **M7 积分明细「素材与人物」混进充值 / 调整**：`Credits.jsx:24`、`routes/index.js:86-96`。组内只取 charge / refund；超过 300 条时注明「只显示最近 300 条」或分页。
- **M8 zip / 上传先整读进内存**：`works.js:273-286`、`routes/index.js:244,422`。zip 先 `storage.stat`（本地用 statSync）判断 200MB，超限直接拒、不 localCopy；上传改流式写盘。
- **M9 登录与充值意向没有限频**：`routes/index.js:62-69`、`index.js:113-124`。加 `@fastify/rate-limit`（按 IP + 账号），充值意向每账号每分钟 1 次。
- **M10 成片页写死「沿用原片那首」**：`Done.jsx:42,84`、`compose.js:134-160`。compose 把 `plan.kind` 写进 `renders.options.bgmUsed`，projectView 透出，成片页按实际显示（分轨没过检查时说「节奏相近的音乐」）。

## 四、复核新发现的链路问题（Claude 没写到）
- **N1 识别 402 后「充值后会自动认」是假的**：`works.js:98-99,119-122` 余额不够时直接 402、**没有排任务**，`onGrant`（`app.js:38-41`）只恢复 waiting 的任务，所以充值后什么都不会发生；但 `Library.jsx:66,192` 和产品卡都告诉客户「充值后会自动认」。另外 `GET /api/scenes`（`works.js:91`）**不返回 `recognizeError`**，场景卡的「积分不够」那句永远显示不出来（上一轮遗留）。修：① `GET /api/scenes` 返回 `recognizeError`；② 场景卡、产品卡（`Library.jsx:107`、`ProductGuide.jsx:59`）遇到 `INSUFFICIENT_CREDITS` 显示「积分不够，充值后会自动认」；③ **让这句话成真**：充值（grant）后，对该账号 `recognizeError='INSUFFICIENT_CREDITS'` 且没 desc 的场景 / 产品首图自动排一次识别（或者把文案改成「积分不够，充值后点一下重新认」——推荐前者）。④ 识别成功时清掉旧的 `recognizeError`（`recognize.js:36` 现在把旧值原样带下来）。测试：0 积分识别 → GET 返回 recognizeError；grant 后自动排了 recognize 任务并认出 desc、recognizeError 为空。
- **N2 @名称 / 文件名仍进所有提示词**：`services.js:61` 的 `brief` 是 `parseBrief` 后的「@名称」文本，名称来自素材名，而素材名默认是**上传文件名**（`routes/index.js:430` `fields.name || part.filename`）。这个 brief 进了写文案、分段要求、文字改写、选对标等所有提示词（`prompts/index.js:31,87,112,213,425,441,566`）；上一轮只修了「说一句」。而且分段要求里视频模型用 `@图片N` / `@视频1` 做参考引用，brief 里的 `@手镯` 之类容易被模型照抄进 edit_prompt。修：给模型的 brief 里把 @场景 / @文案 / @声音 的 token 去掉（这些已经各走各的字段），@产品 / @人物 换成不带 @ 的普通名称（如「客户的产品『手镯』」）；文件名形式的名称（带 .jpg/.png/.mp4 或 IMG_ 开头）不进提示词。测试：brief 含 `@[IMG_2034.jpg](scene:x)` → 所有 prompt build 结果里不出现 `IMG_2034`、不出现 `@`。
- **N3 删掉人物后声音被悄悄换掉**：`routes/index.js:503` 删除人物是硬删除；用过这个人的作品 `settings.voiceId='clone:<id>'`，合成时 `compose.js:53` 查不到就**静默回退成默认声音**，客户不知道。修：删除前检查是否有进行中 / 未出片作品在用，有就提示；或改软删除；合成时查不到要报清楚，不要静默换声音。
- **N4 人像认证重复排任务**：`routes/index.js:500` 幂等键带 `now()`，连点会排多个 portrait 任务，每个都调一次人像库（平台成本，客户没被扣）。改成同一人像有进行中的就直接返回。
- **N5 多任务小卡 / 我的作品在合成中显示「暂停这条」**：`Works.jsx:41`，暂停对合成不起作用。合成中隐藏。

## 五、低风险（能顺手就修，不强制）
L1 agent 命令 / 回传 key 不校验账号（`routes/index.js:592,604`、`agent-bridge/index.js:26-77`、`fetch-source.js:26`）；L2 submit 与写 running 之间崩溃会重复提交（`render.js:263-266`）；L3 Range 头非法 500（`routes/index.js:645`）；L4 切作品旧请求覆盖 + N+1（`Work.jsx:23-25`、`store.jsx:86-92`）；L5 fetch-source 不校验 selected / ready（`works.js:243-255`）；L6 前端不再用的旧路由下线或补守卫；L7 客户可重试 cancelled 任务（`queue/index.js:172`、`routes/index.js:521`），改成客户只能重试 failed；L8 「再做一条」没 catch（`Done.jsx:71,118`）；L9 TOS 过期只删成片（`storage-life.js:43-48`）；L10 zip 文件名用 `filename*=UTF-8''`（`works.js:289`）。另外 `services.js:206` `fetchToStorage` 没人用，可删。

## 六、回报格式
- 提交号（几个提交分别做了什么）。
- 表格：编号｜处理（已修 / 部分 / 没修）｜改了哪些文件｜新增的测试名。
- 四项测试结果（npm test 条数、e2e 用时、ui-wording、ui-smoke）。
- 截图路径 `/tmp/ui-check/REVIEW/`。
