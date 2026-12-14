# 短视频版 · 2026-12-08 拍板：WorkBuddy 执行提示词（5 个 phase）

日期：2026-12-08　　方案全文：`docs/短视频版-20261208拍板-Claude审阅与落地方案.md`（下面简称「方案」）

用法：按 Phase 1 → 5 的顺序，**每次只把一个 phase 的整段（从「你在 Mac 仓库…」到「完成汇报」）发给 WorkBuddy**。每个 phase 都是自包含的，做完、提交以后再发下一个。上一个 phase 的验收没过，不要发下一个。

---

## Phase 1 · 找爆款去封面打分 ＋ 确认短页与开跑时机 ＋ 计费核对 ＋ 形象预览开关

```text
你在 Mac 仓库 ~/WorkBuddy/短视频引擎 工作。这一轮是「R9-1」。

【背景】
老板 2026-12-08 拍板（docs/短视频版-20261208拍板变更说明.md 的 P1、P2、P4、P8）：
- P1：找爆款不再让 AI 看封面打「好不好替换」分；排序/筛选只看抖音数据 + 标题等文本。
- P4：点「用这条做」后先进入「确认/微调要求」短页（可改 @、补一句），用户确认后才开始制作（后台看原视频 + 写文案…）。确认之前不能花钱。界面不出现「拆解」。
- P2：存储/流量平台承担（代码里本来就不扣，只加回归测试）。P8：积分逐笔取整、逐笔检查余额的规则不变。
详细设计见 docs/短视频版-20261208拍板-Claude审阅与落地方案.md 的 §1、§3.1（M1/M2/M3）、§4「Phase 1」表格。先读这三处，再动手。

【先读这些文件】
server/src/pipeline/find.js、server/src/routes/works.js、server/src/pipeline/flow.js、server/src/pipeline/make.js、server/src/pipeline/render.js（只看 renderHandler 开头的闸门）、server/src/pipeline/analyze.js、server/src/pipeline/script.js、server/src/config.js、server/src/prompts/index.js（swapScore 段）、server/src/providers/llm/mock.js、web/src/pages/Work.jsx（Find 与 BeforeStart）、scripts/e2e-mock.mjs（第 ② 段与「再做一条」）、server/test/pipeline.test.js、server/test/ui-wording.test.js。

【要做的事（逐条对照，做完一条勾一条）】
1. find.js
   - 删除 swapScores() 及其调用；新增并导出 textSwapScores(list)：返回 Map(id → { score, reason: '' })。
     score = typeof c.replicability === 'number' ? round2((heuristicSwap(c) + clamp01(c.replicability)) / 2) : heuristicSwap(c)。
   - review() 里精评成功和精评失败两条路径都改成 rankBySwap(out, textSwapScores(out), st)。
   - rankBySwap 签名和公式（0.5 名次 + 0.4 替换分 + 0.1 循环选中）不变；swap_detail 统一给 {}。
   - SWAP_MIN=0.4、easyLabel（≥0.6 好上手）、D52 的「找到一条先显示一条」逻辑都不变。
   - 文件头注释去掉「好不好替换打分（看封面）」的说法。
2. prompts/index.js：删除 PROMPTS.swapScore 整段（SWAP_CRITERIA、VIDEO_CRITERIA 保留）。providers/llm/mock.js：删除 swapScore。
3. config.js：新增 lookbook: { enabled: bool('LOOKBOOK_ENABLED', false) }；.env.example 加一行（带中文注释：形象预览，默认关；确认页无原片画面、制作页无展示位）。
4. flow.js：lookbookIfReady 开头判断 if (!S.cfg.lookbook?.enabled) return null；文件头流程注释改成「一键做爆款 → 找爆款 → 用这条做（确认短页，不花钱）→ 就按这个做（看原视频 → 文案 → 配音 → 一段段做）→ 合成成片」。
5. make.js：第 2 步（形象预览）改成：开关关着 → 如果 lookbook.status 不是 confirmed/skipped，就 S.updateProject(pid, { lookbook: { ...lookbook, status: 'skipped' } }) 然后继续；开着 → 保持原逻辑。第 1 步注释改为「确认后才开始看原视频」。
6. render.js renderHandler：闸门改为 if (!['confirmed', 'skipped'].includes(p.lookbook?.status)) throw …，报错文案用「请先确认形象预览」（不要出现「定妆图」）。
7. works.js
   - POST /api/projects/:id/use：校验对标属于本作品；p.state 必须是 choosing 或 ready（否则报「这条作品已经开始制作了，可以「再做一条」」）；如果 p.storyboard 存在且 storyboard.source.itemId 不等于这条对标的 item_id → 把 storyboard 清成 null；设 selected_benchmark_id、benchmarks 状态（选中的 selected，其余 candidate）、stage='benchmarks'、state='ready'。**不调用 flow.analyze，不排任何任务。**
   - 新增 POST /api/projects/:id/unuse：只允许 state==='ready'；state='choosing'、selected_benchmark_id=null、本作品 benchmarks 状态 selected→candidate。返回 projectView。
   - POST /api/projects/:id/start：保留 brief 处理；形象预览锁（「形象预览还在出」）只在 cfg.lookbook.enabled 时生效；如果 !p.storyboard 且没有进行中的 analyze_benchmark → S.flow.analyze(p.id, p.selected_benchmark_id)；然后照旧 S.flow.make。
   - POST /api/projects/:id/again：去掉 S.flow.analyze(pid, bid)；有对标时新作品 state='ready'、selected_benchmark_id=新 bid（benchmarks 状态 selected）。
   - workStatus：ready → '等你确认要求'。
   - PUT /brief：不用改（判断已经放进 lookbookIfReady 里了）。
   - /batch 不改（底部补充框 +「一起开始」就是确认）。
8. analyze.js：所有给客户看的进度和日志文字去掉「拆解」「AI 逐个看镜头」：用「正在看原视频」（可以带 i/n）、「原视频看好了」。文件头注释可以保留「拆解」以外的技术说明（注释不展示给客户）。
9. script.js / render.js：「请先完成拆解」→「原视频还没看完」。全仓 grep「拆解」，客户可见的字符串（server/src、web/src，Admin.jsx 除外）一个不留。
10. web/src/pages/Work.jsx：
   - Find 里的 use() 不变（POST /use 之后 reload，会进入 ready）。
   - BeforeStart 改成确认短页（组件可以改名 Confirm）：
     左栏：不要用 OriginalVideo（它会显示「正在看原视频…」转圈）；改成封面图 + 一个「去抖音看原视频」链接（bm.item.url，target=_blank，referrerPolicy=no-referrer），一行小字「选中的爆款」。
     右栏：标题「确认一下要求」；Composer 预填 p.briefRaw（保留 @ 选择和 NewAssetBridge，800ms 防抖 PUT /brief 照旧）；一行小字「确认后开始：先看原视频，再写文案、配音，一段一段做出来。」；主按钮「就按这个做」（AsyncButton，POST /start 带 { brief }）；次按钮「换一条」（POST /unuse，然后 reload）。
     形象预览块只在 p.lookbook?.url 存在或正在出时渲染（开关默认关，正常看不到）；删掉「@ 了人物和产品后，这里会先出一张形象预览。」这句。
   - 界面文字遵守 server/test/ui-wording.test.js（不能有：拆解、候选、模型、成本、定妆图等）。
11. 测试
   - server/test/pipeline.test.js：删掉 swapScore mock 那个测试；新增 textSwapScores：有 replicability 时取平均、没有时等于 heuristicSwap；rankBySwap 原有断言保留。
   - 新增或扩展 server/test/works.test.js（或新文件 server/test/confirm.test.js，参照现有测试搭 app 的方式；如果现有测试没有现成的 app 夹具，就用 flow 和 cfg 的单元级测试）：开关关着时 lookbookIfReady 返回 null；workStatus(ready) 文案。
   - P2 回归：在 billing.test.js 加一个断言——record 只接受业务 kind；或者扫一遍 server/src 里 recordCost 的 kind 列表，确认不出现 storage/tos/traffic（写成测试，用读源码 + 正则即可）。
   - scripts/e2e-mock.mjs 第 ② 段重写：
     a) POST /use 之后等 2 秒，断言：jobs 表里本作品的 analyze_benchmark、lookbook、write_script、render 都是 0 个；/api/me/credits 的余额和 /use 之前一样。日志「确认前 0 任务 0 扣费 ✓」。
     b) POST /unuse → 断言 state==='choosing'；再 POST /use 选同一条 → state==='ready'。
     c) 删掉原来形象预览出图、重出、开始按钮被锁、形象预览扣 2 次那几条断言。
     d) 第 ③ 段 POST /start 之后断言很快出现 analyze_benchmark 任务（后面流程不变）。
     e)「再做一条」：断言新作品 state==='ready'，并且 jobs 里没有 analyze_benchmark。
     f) E2E_KEEP 那段输出的字段不变。
12. 跑 node scripts/gen-prompts-doc.mjs 重新生成 docs/PROMPTS.md（swapScore 应该消失）。

【验收（全部满足才算完成）】
- npm test 全绿；npm run e2e 全绿（约 1～2 分钟），日志里有「确认前 0 任务 0 扣费 ✓」。
- grep -rn "swapScore\|swapScores" server/src web/src → 只允许剩注释里的历史说明（最好一个都不剩）。
- grep -rn "拆解" server/src web/src → 只剩注释和 web/src/pages/Admin.jsx。
- docs/PROMPTS.md 已重新生成。

【硬约束（违反任何一条都要停下来汇报）】
- 只改本仓库 ~/WorkBuddy/短视频引擎 里的文件；不改仓库外的任何文件。
- 不 push；不改 git remote；不 force 操作。
- 不读 .env、server/.env、任何密钥文件、.claude-run；不打印环境变量。
- 不调用任何真实或付费接口：只用 PROVIDER_MODE=mock（npm test / npm run e2e 本身就是 mock + 临时数据目录 + 临时端口）。
- 不登录抖音；不启动 Electron 客户端；不 sudo；不 kill 任何进程。
- 不碰真实数据目录 .data；不占用 8787/8789/8790/5173 端口（需要起服务时用 e2e 脚本那种临时端口 + mkdtemp 临时 DATA_DIR）。
- 不删除用户数据；不删除 docs/ 下已有文件。
- 不改本 phase 范围以外的行为（不要顺手做 Phase 2～5 的事：480p/720p、花字、分轨都不动）。

【提交约定】
- 只 git add 本 phase 改动的文件（逐个列出来再 add）；不要 add docs/_* 开头的文件、docs-for-guide.tgz、docs/理想成品流程图*、以及别的未跟踪文件。
- 一个提交，信息：「R9-1 找爆款取消封面打分；用这条做→确认短页（确认前不花钱、可换一条）；形象预览开关默认关；去掉客户可见的「拆解」」
- 不 push。

【完成汇报（中文，简短）】
改了哪些文件（每个一行说明）；新增或修改了哪些测试；npm test / npm run e2e 的结果（贴最后几行）；有没有偏离方案的地方以及原因；commit hash。
```

---

## Phase 2 · 每段直出 720p，去掉小样和升清 ＋ 记录 usage

```text
你在 Mac 仓库 ~/WorkBuddy/短视频引擎 工作。这一轮是「R9-2」。前提：R9-1 已提交，npm test / npm run e2e 全绿。

【背景】
老板 2026-12-08 拍板 P5/P6（docs/短视频版-20261208拍板变更说明.md）：
- 不再「先 480p 小样、再升 720p」。每段直接生成 720p 可用素材；界面仍按段展示、可以单段重做；满意后直接拼接合成，不再升清。
- 计费：每段提交前照旧逐笔检查余额（S.precheck）；重做按 720p 真实消耗 ×2 扣；自动重做同样扣，并标「自动重做」。
- P6：Seedance 没有「按 20 秒起收」；分段 4～5 秒不变；把接口返回的 usage 存下来，联调时用 completion_tokens 校准（只记录，不改扣费）。
- Seedance 官方的 Draft 样片模式 v1 不用。
详细设计见 docs/短视频版-20261208拍板-Claude审阅与落地方案.md 的 §1（P5/P6 行）、§2.2 F3/F4、§3.1 M4/M5/M10、§4「Phase 2」表格、§6.4（Phase 2 只做前两处改动）。先读这些。

【先读这些文件】
server/src/config.js、server/src/pipeline/render.js（全文）、server/src/pipeline/compose.js、server/src/pipeline/flow.js、server/src/pipeline/make.js、server/src/routes/works.js（workStatus/segmentStatus/revise）、server/src/customer-text.js、server/src/providers/video/{seedance,kling,mock}.js、server/src/prompts/index.js（segmentContract/qc/textContract 的 title 和 customerLabel）、web/src/pages/Work.jsx（Making / Done）、scripts/e2e-mock.mjs（第 ③～⑤ 段）、server/test/pipeline.test.js（第 87 行附近）、server/test/ui-wording.test.js。

【要做的事】
1. config.js
   - video.segmentResolution = env('SEGMENT_RESOLUTION', env('FINAL_RESOLUTION', env('SEEDANCE_RESOLUTION', '720p')))；video.finalResolution 保留，并且等于 segmentResolution（给 estimateYuan 的默认参数用）。
   - 删除 previewResolution；loadConfig 里如果 process.env.PREVIEW_RESOLUTION 有值，就 console.warn 一次「PREVIEW_RESOLUTION 已废弃：每段直接按 SEGMENT_RESOLUTION 生成」（不打印别的环境变量）。
   - configSummary.video 改成 `${providers}（每段直出 ${segmentResolution}）…`。
   - trustMode 注释改为「每段都好了直接合成成片」。priceBySize 保留。
   - .env.example：删掉 PREVIEW_RESOLUTION，加上 SEGMENT_RESOLUTION（注释：每段直出清晰度，默认 720p）。
2. render.js
   - 文件头注释改写：每段直出成片画面（720p）→ 客户逐段看、可以单段重做 → 合成成片（拼接 + 配音 + 字幕 + 导出），不再有小样和升清。计费说明保留。
   - renderSegmentHandler：
     · 开头：if (ctx.payload.quality === 'final') return { skipped: true, reason: '旧的高清任务，已不再需要' }（兼容老队列）。
     · resolution = S.cfg.video.segmentResolution；DB 里的 quality 一律写 'preview'（不迁移）；删掉 source / final 的种子 / N=1 / maxRounds=1 这些 final 分支；N 和 maxRounds 照原来 preview 的取法。
     · 给客户看的 label：`第 ${n} 段`，自动重做 `第 ${n} 段（自动重做）`；进度文字「第 n 段生成中，约 4~6 分钟」「第 n 段生成好了，正在自动检查」（「自动检查」会被 scrub 处理成「检查」，可以保留）。日志里不出现「小样」「高清」。
     · 轮询成功时：setCand 的 request 合并 { ...request, usage: r.usage || null }（先读出当前的 request JSON 再合并）。不改扣费。
     · 「人工挑选后恢复」(payload.picked) 分支保留，但 postprocess 不再传 quality。
   - postprocessCandidate(S, ctx, p, seg, cand, dir)：去掉 quality 参数；对口型 label `第 ${n} 段对口型`；**一律**生成带本段配音的试看文件 preview_key（原来只在 preview 时生成）。所有调用方一起改（segmentPostHandler 也要改）。
   - renderHandler：进度「正在做第 i/n 段」；结束通知：全好了 →「每段都做好了，可以合成成片了」/「不满意哪一段，在下面说一句就只重做那一段。」；没全好 →「i/n 段好了」/「有的段没做出来，在下面说一句可以单独重做。」；contracts 那一步 S.llm 的 label '分段制作'；precheck 日志「开始做 n 段」。
   - finalizeHandler 改成「合成成片」：
     ① UPDATE approved=1（保留）；所有段都必须 status='preview_ready' 并且有 chosen_candidate_id，否则 NonRetryableError「第 X、Y 段还没做好」。
     ② step('precheck')：state='finalizing'。
     ③ 需要的话先补配音（child voice，幂等键 `${ctx.job.id}:voice`，没好就 yield）。
     ④ 逐段：sc = latestScript；vh = segVoiceHash(sc, seg)；cand = chosen 候选；如果 cand.voice_hash !== vh → enqueueChild segment_post（payload { projectId, segmentId, candidateId }，幂等键 `${ctx.job.id}:post:${seg.id}:${vh}`），没好就 yield「按最新配音对嘴型」。
     ⑤ UPDATE segments SET final_candidate_id=chosen_candidate_id, final_status='done'（兼容字段）。
     ⑥ child compose（同现在）；成功 → state='done'。
     **finalize 里不能再出现任何 render_segment 子任务。**
3. compose.js：取 clip 用 `const cid = s.final_candidate_id || s.chosen_candidate_id`；missing 的判断改用 cid；报错「第 X 段还没做好」；完成通知标题 `成片 v${version} 已就绪`；voice 完成通知正文改为「不满意可以换个声音或改句子重配。接着会一段一段做视频。」
4. flow.js：注释里的「分段小样」「一键高清成片」改掉；rerenderSegment 的 payload quality 保持 'preview'。
5. make.js：「正在做小样」→「正在一段一段做」；「做小样」→「一段段做」；「小样都好了」→「每段都好了」；信任模式注释改为「每段都好了直接合成成片」。
6. customer-text.js 的 CUSTOMER_JOB_LABELS：render '分段制作'，render_segment '做一段'，finalize '合成成片'。
7. works.js：workStatus 'finalizing' →「正在合成成片」；「小样都好了 · 可以出成片」→「每段都好了 · 可以合成成片」；segmentStatus 的注释把「小样」改成「段」。
8. providers/video/mock.js：去掉 480p 时标签加「· 小样」和 height 480 的分支。kling.js 不用改。
9. prompts/index.js（只改这些，Phase 3 才动别的）：
   - segmentContract.title → '逐段替换要求 + 视频编辑指令（每段直接出成片画面）'；customerLabel → '分段制作'；source 末尾追加「；2026-12-08 拍板 P5：去掉小样→高清两跑」。
   - segmentContract.system 里的原句「同一份指令会先用于低清小样、再用于高清成片（同一方法只换清晰度），所以要写完整、写确定，不要留给模型自由发挥。」换成：
     「每一段会直接生成成片用的画面（不再有低清小样，也不会再升一次清晰度），客户满意后直接拼接成片，所以要写完整、写确定，不要留给模型自由发挥。」
   - segmentContract 第 5 条换成：「5. 只替换，不凭空创造：不加原片没有的人、物、文字、LOGO；原片里的花字字幕一律去掉（成片的字幕和花字后期按全片统一样式另加）。」
   - qc.customerLabel、textContract.customerLabel → '分段制作'。
   - 跑 node scripts/gen-prompts-doc.mjs。
10. web/src/pages/Work.jsx（以及 web/src 里其他地方，全局 grep「小样」「高清」）：
    - Block 标题 `分段（已好 ${ready}/${segs.length || '-'}）`；删掉「这是示意小样，成片会更清晰。」；「文案和配音好了就开始做小样。」→「文案和配音好了就开始一段一段做。」
    - 按钮「出高清成片」→「合成成片」；「正在出高清成片」→「正在合成成片」；文件头注释同步。
    - 「高清」只在明确表示清晰度时可以保留；客户界面一个「小样」都不能留。
11. server/test/ui-wording.test.js：BANNED 末尾加 '小样'。
12. 测试：
    - pipeline.test.js 第 87 行附近改为断言 /每一段会直接生成成片用的画面/。
    - 新增单测：config 的 segmentResolution 默认 720p、设了 FINAL_RESOLUTION 时跟着它（用 loadConfig + 临时 env，测完还原；设 LJ_SKIP_DOTENV=1）。
    - scripts/e2e-mock.mjs：
      · 第 ③ 段之后的文字「小样」改成「分段」（日志可以用「分段 n/m」）。
      · 第 ⑤ 段重写：先 PATCH 一句文案（用现有的 /script/lines/:i 接口，选一个有人脸有口播的段所覆盖的句子）并等配音更新；再 POST /finalize，等 state==='done'。断言：
        a) SELECT request FROM candidates WHERE project_id=? 的每一行 JSON.resolution === '720p'；
        b) SELECT COUNT(*) FROM candidates WHERE quality='final' AND project_id=? 等于 0；
        c) finalize 任务的子任务里没有 render_segment（jobs.parent_id = finalize 任务的 id）；
        d) 每段 chosen 候选的 voice_hash 等于最新配音的段指纹（可以直接 import segVoiceHash + latestScript 来算）；
        e) /api/me/credits 明细里没有任何 reason 包含「小样」或「高清」；
        f) 成片有 AIGC 元数据、有音轨（原有断言保留）。
        日志：「每段直出 720p ✓，合成不重跑生成 ✓，改文案后嘴型已对齐 ✓」。
      · 「服务端重启后恢复」那段里的「小样」字样同步改。
    - billing.test.js 里测试用的 label 字符串可以不改（不是客户界面），想改成「第 1 段」也行。

【验收】
- npm test 全绿；npm run e2e 全绿，并且日志里有上面那句。
- grep -rn "previewResolution\|PREVIEW_RESOLUTION" server/src → 只剩 config.js 里那条废弃警告。
- grep -rn "小样" web/src server/src → 只允许出现在注释、Admin.jsx、测试文件里（客户可见字符串一个都没有；ui-wording 测试会拦）。
- docs/PROMPTS.md 已重新生成。

【硬约束（违反任何一条都要停下来汇报）】
- 只改本仓库 ~/WorkBuddy/短视频引擎 里的文件；不改仓库外的任何文件。
- 不 push；不改 git remote；不 force 操作。
- 不读 .env、server/.env、任何密钥文件、.claude-run；不打印环境变量。
- 不调用任何真实或付费接口：只用 PROVIDER_MODE=mock（npm test / npm run e2e 本身就是 mock + 临时数据目录 + 临时端口）。
- 不登录抖音；不启动 Electron 客户端；不 sudo；不 kill 任何进程。
- 不碰真实数据目录 .data；不占用 8787/8789/8790/5173 端口。
- 不删除用户数据；不删除 docs/ 下已有文件。
- 不做 Phase 3～5 的事（风格锚、花字排版、抽帧、分轨都不动；segmentContract 只改上面写的那几处）。
- 积分规则不能变：每笔提交前 precheck；上游失败全额退；自动重做的 label 带「（自动重做）」。

【提交约定】
- 只 git add 本 phase 改动的文件；不要 add docs/_*、docs-for-guide.tgz、docs/理想成品流程图*、以及别的未跟踪文件。
- 一个提交：「R9-2 每段直出 720p（去掉 480p 小样与升清）；合成成片前对齐最新配音的嘴型；记录生成用量；客户界面去掉「小样」」
- 不 push。

【完成汇报（中文，简短）】
改动文件清单（一行一个）；e2e 关键日志；有没有偏离方案以及原因；commit hash。
```

---

## Phase 3 · 风格锚 ＋ 花字改成成片自洽 ＋ 抽帧策略

```text
你在 Mac 仓库 ~/WorkBuddy/短视频引擎 工作。这一轮是「R9-3」。前提：R9-2 已提交，npm test / npm run e2e 全绿。

【背景】
老板 2026-12-08 拍板 P7/P9（docs/短视频版-20261208拍板变更说明.md）：
- P7：抽帧把握原片整体的剪辑气质、画质感觉、常见排版习惯，作为参考写进「风格锚」；生成出来的片子自身的剪辑风格、排版、逻辑必须自洽（前后段一致、字幕/花字层级清楚、节奏不打架）；和原片比可以微调，花字不必和原片坐标、样式一一对应。旧的「每一处花字的框/颜色/动效逐处照抄再叠回去」降级。口播仍靠转文字后改写；镜头切段、人脸/产品信号照旧为换人换货服务。
- P9：逐镜头关键帧不必为像素级花字硬抠 3 张；给出更省、又不漏生成原料的策略；真片抽检后再加，不臆测最优帧数（所以要做成开关）。
详细设计见 docs/短视频版-20261208拍板-Claude审阅与落地方案.md 的 §1（P7/P9 行）、§2.3、§3.1 M6、§4「Phase 3」表格、§5.2（排版规则）、§6.1～6.5（完整提示词）。先通读这些，提示词照 §6 原文粘贴。

【先读这些文件】
server/src/pipeline/analyze.js、server/src/pipeline/texts.js、server/src/pipeline/compose.js、server/src/pipeline/render.js（buildPrompt、ensureCleanClip、contracts、textContract 两步）、server/src/pipeline/assets.js（lookbookHandler 的 styleAnchor）、server/src/prompts/index.js（shotVision/analysis/segmentContract/textContract/qc）、server/src/providers/llm/mock.js（shotVision）、packages/media/src/index.js（overlayEvents、buildAss）、server/src/config.js、server/test/texts.test.js、scripts/e2e-mock.mjs（文字契约断言那段）。

【要做的事】
1. config.js：vision.shotFrames = env('SHOT_VISION_FRAMES', 'auto')（只认 auto/3/2/1，其他值当 auto）；vision.styleFrames = int('STYLE_ANCHOR_FRAMES', 6)（限制在 3～10）。.env.example 同步加两行并写注释（客户电脑照旧抽 3 张，这里只决定送几张给 AI 看；真片抽检后再调；设 3 = 回到原来的做法）。
2. analyze.js
   - 新增并导出 pickShotFrames(shot, mode)：available = ['first','mid','last'].filter(k => shot.keyframes?.[k])；
     mode '3' → available；'2' → first+last（缺的用 mid 补）；'1' → mid（没有就 first）；
     'auto' → duration ≤1.5 用 '1'，≤4 用 '2'，否则 '3'。返回去重后、按时间排好序的帧名数组。
   - 逐镜头那一步：只送 pickShotFrames 选中的帧，图片 label 用「首帧(first)」「中间帧(mid)」「尾帧(last)」；S.llm 的参数里加 frameLabels；结果写成 vision = { ...结果, framesSent }（出错兜底那条路径也要带上 framesSent）。
   - 镜头都看完以后，新增 ctx.step('style')：
     · 取各镜头的 keyframes.mid（没有就 first），按时间均匀挑 cfg.vision.styleFrames 张（镜头不够就全用）；
     · data = await S.llm(ctx, 'styleAnchor', { shotCount, avgShotSec, durationSec: meta.duration, texts: collectTexts(shots), frameTimes }, { vision: true, images, label: '看原视频' })；
     · 返回 normalizeStyleAnchor(data)；出错时返回 normalizeStyleAnchor(null)（默认样式）并 ctx.warn（内部日志，文字里不要出现「风格锚」以外的技术词）。
   - P8 analysis 那一步之后：storyboard.styleAnchor = normalizeStyleAnchor(styleData, analysis?.styleAnchor)（把旧的 4 个词作为兜底合进去）。
   - 进度文字只用「正在看原视频」。
3. texts.js
   - collectTexts(shots)：按 sh.vision.framesSent（没有就当 ['first','mid','last']）推时间：送出去的帧按 first<mid<last 排序，帧 k 的时刻 t_k（first=start、mid=中点、last=end），它「管」的时段 = [前一帧和它的中点, 它和后一帧的中点]，两头分别延伸到镜头的 start/end。文字的 frames 和 framesSent 取交集；交集为空或者 framesSent 只有 1 张 → 整个镜头。时间 = 交集里各帧所管时段的并集（取最小 start、最大 end）。end 至少 start+0.6。输出的 item 只保留 { id, shotIndex, text, box, style, start, end }（不再带 color/stroke/bg/anim）。
   - 新增 normalizeStyleAnchor(data, legacy)：按方案 §6.2 末尾的说明补齐默认值；返回值除了 look/editing/layout/textStyle，还要带顶层 color/lighting/composition/mood（取 look 里的值，没有就用 legacy 的）。默认值：title { color:'#FFFFFF', stroke:'#000000', bg:'', size:'large', bold:true, anim:'pop' }；subtitle { color:'#FFFFFF', stroke:'#000000', bg:'', size:'medium', bold:true }；emphasis { color:'#FFE14D', stroke:'#000000', bg:'', size:'medium', bold:true, anim:'pop' }；layout { titleY:0.1, subtitleY:0.76, emphasisZone:'middle', align:'center' }。颜色必须是 #RRGGBB（大小写都行），否则用默认；anim 只认 none/pop/zoom/fade/slide/typewriter；subtitleY 限制在 [0.62,0.82]，titleY 限制在 [0.06,0.4]。
   - 新增 styledOverlays(contract, anchor)：严格按方案 §5.2 的 1～8 条实现（输入相同输出就相同，不用随机数）。输出 { text, start, end, box:{x,y,w,h}, color, stroke, bg, bold, anim }，可以直接交给 overlayEvents。
   - 新增 styledSubtitle(anchor, contract) → { y, color, stroke, bold }：y = clamp(anchor.layout.subtitleY ?? 原字幕框底边 ?? 0.76, 0.62, 0.82)。
   - normalizeContract：长度上限改为 Math.max(8, Math.ceil([...t.text].length * 1.5))。
   - modelTextPrompt：换成方案 §6.5 的新文案。
   - overlayItems / subtitleY：compose 不再用；如果没有别的引用就删掉，并删掉对应的旧测试。
4. compose.js：overlays = S.cfg.textRenderMode === 'overlay' ? styledOverlays(contract, p.storyboard.styleAnchor) : []；字幕用 styledSubtitle(p.storyboard.styleAnchor, contract)：buildAss(…, { …, overlays, subtitleY: sub.y, subtitleStyle: { color: sub.color, stroke: sub.stroke, bold: sub.bold } })。注释改为「花字内容按契约，样式和位置按全片统一的风格锚」。
5. packages/media/src/index.js buildAss：新增可选参数 subtitleStyle（color/stroke/bold），用它生成字幕 Style 行的 PrimaryColour/OutlineColour/Bold；不传时输出和现在逐字节一致（加一个单测：不传 subtitleStyle 时输出和改动前一样，可以对比快照字符串里的关键字段）。overlayEvents 不改。
6. render.js：buildPrompt 的 overlay 无字说明换成方案 §6.5 的句子；contracts 那一步传 styleAnchor: p.storyboard.styleAnchor || p.storyboard.analysis?.styleAnchor。
7. assets.js lookbookHandler：styleAnchor 改成 p.storyboard?.styleAnchor || p.storyboard?.analysis?.styleAnchor。
8. prompts/index.js（照方案原文粘贴）：
   - §6.1 替换 shotVision 整段；
   - §6.2 在 shotVision 后面新增 styleAnchor 整段；
   - §6.3 替换 textContract 的 system（title、source 末尾追加「；2026-12-08 拍板 P7：只管内容，样式全片统一」）；
   - §6.4 在 segmentContract 第 6 条后面加第 7 条「全片自洽」（Phase 2 已经改过的两处保持不变）；
   - 跑 node scripts/gen-prompts-doc.mjs。
9. providers/llm/mock.js：
   - shotVision：texts 去掉 size/color/stroke/bg/anim；frames 按 meta.framesSent 截取（mock 调用时在 meta 里带上 framesSent）；字幕那一项保留 style '字幕'（e2e 要用它断言契约 delete）。
   - 新增 styleAnchor(meta)：返回一份完整 JSON（look/editing/layout/textStyle，值参照默认值，可以略有不同，比如 title.anim:'zoom'），保证 e2e 走得通。
   - 确认 mock 的分发方式（按 task 名找同名函数），新 task 'styleAnchor' 能路由到。
10. 测试（server/test/texts.test.js 为主，必要时新建 server/test/style.test.js）：
    - pickShotFrames：1.0 秒 → ['mid']；3 秒 → ['first','last']；6 秒 → 三张；mode '3' 时 1.0 秒也是三张；缺 mid 时 '1' 退到 first。
    - collectTexts：framesSent=['mid'] → 整个镜头；['first','last'] 时只在 first 出现 → [start, 中点]；三帧且只在 mid → [(start+mid)/2, (mid+end)/2]。
    - normalizeStyleAnchor：null → 全默认且带 color/lighting/composition/mood；非法颜色和越界 y 会被纠正；legacy 的 4 个词能合进来。
    - styledOverlays：同类的 color/stroke/anim 全部相同；所有 box.y ∈ [0.06, 0.70]，且 y+h ≤ 0.82；时间重叠的两项纵向不相交；同一输入两次调用结果 deepEqual；delete 和字幕类不出现。
    - normalizeContract 新上限。
    - 旧的「照原片样式」测试改掉或删掉。
11. scripts/e2e-mock.mjs：保留「文字契约不对」的断言；新增断言 storyboard.styleAnchor?.textStyle?.title 存在；每个 shots[i].vision.framesSent 是非空数组；导出的 字幕/花字 ASS（如果 compose 没有落盘 ASS，就直接调用 styledOverlays(textContract, styleAnchor) 检查）里所有花字 y 都在安全区内。日志「花字按全片统一样式排版 ✓」。

【验收】
- npm test 全绿；npm run e2e 全绿，并且日志里有「花字按全片统一样式排版 ✓」。
- docs/PROMPTS.md 已重新生成，里面有 styleAnchor；shotVision 里不再出现「颜色、描边、底框、风格、动效」这组要求。
- SHOT_VISION_FRAMES=3 时 pickShotFrames 的行为和改动前一致（有单测）。

【硬约束（违反任何一条都要停下来汇报）】
- 只改本仓库 ~/WorkBuddy/短视频引擎 里的文件；不改仓库外的任何文件。
- 不 push；不改 git remote；不 force 操作。
- 不读 .env、server/.env、任何密钥文件、.claude-run；不打印环境变量。
- 不调用任何真实或付费接口：只用 PROVIDER_MODE=mock。
- 不登录抖音；不启动 Electron 客户端；不 sudo；不 kill 任何进程。
- 不碰真实数据目录 .data；不占用 8787/8789/8790/5173 端口。
- 不删除用户数据；不删除 docs/ 下已有文件。
- 不改客户电脑端的抽帧（client/src/agent/prep.js 不动）；不改擦字（ensureCleanClip / eraseText 不动）；不砍 P8 analysis；不做分轨（Phase 4）。
- 客户界面文字遵守用词测试（「风格锚」只出现在内部代码和日志里，不要出现在 web/src）。

【提交约定】
- 只 git add 本 phase 改动的文件；不要 add docs/_*、docs-for-guide.tgz、docs/理想成品流程图*、以及别的未跟踪文件。
- 一个提交：「R9-3 全片风格锚（统一画质/剪辑气质/文字样式）；花字内容按契约、样式按风格锚统一排版；送给 AI 看的帧按镜头长短 1~3 张（可切回 3 张）」
- 不 push。

【完成汇报（中文，简短）】
改动文件清单；新增测试清单；e2e 关键日志；styledOverlays 有没有偏离方案 §5.2 的地方以及原因；commit hash。
```

---

## Phase 4 · 原片音乐分轨接入

```text
你在 Mac 仓库 ~/WorkBuddy/短视频引擎 工作。这一轮是「R9-4」。前提：R9-3 已提交，npm test / npm run e2e 全绿。

【背景】
老板 2026-12-08 拍板 P3（docs/短视频版-20261208拍板变更说明.md）：成片 = 新配音 + 分离出来的原片背景音乐；分不出来才退回节奏相近的可商用音乐；**禁止把原音轨整段贴上去**（会把原口播叠进来）。现在真实环境的分轨默认是 none，要接入真实分轨；联调之前先做好清晰的接口占位 + 失败回退。
详细设计见 docs/短视频版-20261208拍板-Claude审阅与落地方案.md 的 §1（P3 行）、§2.1 B6、§3.1 M7/M8/M9、§4「Phase 4」表格、§5.3（自建服务协议）、§5.4（选型）。先读这些。

【先读这些文件】
server/src/providers/misc/index.js（makeAudioSeparation 和文件里其他 provider 的写法）、server/src/providers/http.js、server/src/providers/asr/index.js（makeMockAsr）、server/src/pipeline/analyze.js（bgm 步骤）、server/src/pipeline/compose.js（BGM 选择）、server/src/config.js（audioSep、configSummary）、packages/media/src/index.js（probe、centerCancel、synthAmbientBgm）、.env.example、scripts/e2e-mock.mjs（原片背景音乐断言）。

【要做的事】
1. config.js：audioSep = {
     provider: mock ? env('AUDIO_SEPARATION_PROVIDER','mock') : env('AUDIO_SEPARATION_PROVIDER','ark-audio'),
     endpoint: env('AUDIO_SEPARATION_ENDPOINT'), token: env('AUDIO_SEPARATION_TOKEN'),
     model: env('AUDIO_SEPARATION_MODEL','doubao-seed-audio-1-5'),
     pricePerMin: float('AUDIO_SEPARATION_PRICE_PER_MIN_YUAN', 0.35),
   }。configSummary 加 audioSep 一行：`${provider}（${endpoint 或 mock ? '已配置' : '未配置 → 成片用节奏相近的音乐'}）`，**不能输出 endpoint/token 的值**。.env.example 同步（值留空，注释写：ark-audio=火山方舟音频分轨，接口字段待联调核对；http=自建分轨服务，协议见 ARCHITECTURE；none=不分轨）。
2. providers/misc/index.js makeAudioSeparation(cfg, { fetchImpl = fetch } = {})：统一返回 { name, enabled, reason?, async separate({ url, file, out, durationSec }) → { file, cost } }。
   - none：enabled=false，reason '未启用'。
   - mock：照旧用 centerCancel，cost 按 pricePerMin 和 durationSec 算（模拟和真实同价，同 D31）。
   - http：没有 endpoint → enabled=false，reason '分轨服务地址未配置'；有就按方案 §5.3 的协议：POST endpoint（Bearer token 可选）→ 如果直接 succeeded 就拿 accompaniment_url，否则拿 task_id 每 5 秒 GET 一次，最长 5 分钟；failed 或超时 → 抛 AppError(PROVIDER_ERROR)。拿到 URL 后用 fetchBuffer 下载写到 out。
   - ark-audio：没有 endpoint → enabled=false，reason '分轨服务地址未配置'。有就用 ARK_API_KEY（needKey(cfg.ark.apiKey,'ARK_API_KEY')）鉴权；请求体和结果解析只写在两个函数里：buildArkSepBody({ url, model }) 和 parseArkSepResult(json) → { status, url?, taskId?, error? }，每个字段旁边标 // TODO(联调核对)。可以查阅火山方舟的公开文档网页（只读，不调用接口）来填字段；查不到就按 http 协议的形状先写，并在注释里写明「未核实」。提交/轮询的骨架和 http 共用一个内部函数。
   - 其他值 → 照旧抛 PROVIDER_CONFIG。
   - cost: { provider: name, model, yuan: (durationSec / 60) * pricePerMin }。
3. packages/media/src/index.js：新增导出 meanVolume(file) → 平均音量 dB（ffmpeg -af volumedetect -f null -，解析 mean_volume；解析失败返回 null）。如果已有同类函数就复用，不要重复造。
4. providers/asr/index.js makeMockAsr：transcribe 参数里 meta.purpose === 'bgmCheck' 时 → process.env.MOCK_BGM_VOCAL_RESIDUE === '1' ? 照常返回口播 : 返回 { sentences: [], cost: 同口径 }。
5. analyze.js bgm 步骤：
   - 新增并导出 checkSeparatedBgm({ duration, srcDuration, meanDb, residueText, transcriptText }) → { ok, reason }（纯函数，好测）：|duration − srcDuration| > 0.5 → '时长不对'；meanDb !== null && meanDb < −45 → '几乎没声音'；residueText 的字数 ≥ 0.3 × transcriptText 的字数（transcriptText 为空时跳过）或者 longestCommonSubstring(residueText, transcriptText) ≥ 8（@lj/shared 里有）→ '残留人声'。
   - 流程：!meta.hasAudio → 返回 { key: null, fallback: '原片没有声音' }；!audioSep.enabled → ctx.log(`原片音乐没有分轨：${reason}，成片用节奏相近的音乐`)，返回 { key: null, fallback: reason }；separate 成功 → recordCost(kind 'audio', label '看原视频') → 先把伴奏传到一个临时 key（`${prefix}_bgm_check.m4a`）→ 对它做一次转文字（S.providers.asr.transcribe({ url: mock ? '' : await S.modelUrl(临时 key), durationSec, meta: { purpose: 'bgmCheck', durationSec } })，recordCost kind 'asr' label '看原视频'）→ checkSeparatedBgm → 过关就上传为 `${prefix}_bgm.m4a`，返回 { key }；不过关 → ctx.warn（内部日志）并返回 { key: null, fallback: reason }。任何异常 → 返回 { key: null, fallback: '分轨失败' }。
   - storyboard.source 里写 bgmKey 和 bgmFallback 两个字段。
   - 注意：ctx.step('bgm') 的返回值结构变了（以前是 key 字符串）。读取的时候兼容旧的字符串形式：typeof r === 'string' ? { key: r } : r。
6. compose.js：抽出并导出纯函数 pickBgm({ opts, src }) → { kind, key? }：
   - opts.bgm?.mode === 'upload' && assetId → { kind: 'upload', assetId }；
   - mode === 'none' → { kind: 'none' }；
   - src.bgmKey && src.bgmKey !== src.storageKey && mode !== 'ambient' → { kind: 'original', key: src.bgmKey }；
   - 其他一律 → { kind: 'ambient' }。
   composeHandler 按 kind 取文件；ambient 照旧用 synthAmbientBgm。**任何分支都不能用 src.storageKey 当背景音乐。**
7. 测试（新文件 server/test/audio-sep.test.js）：
   - makeAudioSeparation：none、http 没 endpoint、ark-audio 没 endpoint → enabled=false 且有 reason；http 有 endpoint：用假的 fetchImpl 模拟 POST 返回 task_id → GET running → GET succeeded + url → 下载（fetchBuffer 也走 fetchImpl，或者把下载函数做成可以注入），断言写出了文件、cost 算对；GET failed → 抛错。
   - checkSeparatedBgm：时长不对、静音、残留人声（字数比例、连续 8 个字相同）都拒绝；干净的通过。
   - pickBgm：只有 storageKey、没有 bgmKey → ambient；bgmKey === storageKey → ambient；有 bgmKey → original；mode none / upload / ambient 各一个。
8. scripts/e2e-mock.mjs：原来「原片背景音乐已分离保留」的断言保留（mock 路径能过检查），再加 storyboard.source.bgmFallback 为空的断言。（MOCK_BGM_VOCAL_RESIDUE=1 的回退路径靠单测覆盖，e2e 不用另跑。）

【验收】
- npm test 全绿；npm run e2e 全绿。
- 在测试里用 loadConfig 加载真实模式（PROVIDER_MODE=real、LJ_SKIP_DOTENV=1、不设 AUDIO_SEPARATION_ENDPOINT）：makeAudioSeparation(cfg).enabled === false，configSummary 显示「未配置」。**只加载配置，不启动服务，不发任何请求。**
- grep 确认 compose.js 里没有把 storageKey 当成 BGM 的路径。

【硬约束（违反任何一条都要停下来汇报）】
- 只改本仓库 ~/WorkBuddy/短视频引擎 里的文件；不改仓库外的任何文件。
- 不 push；不改 git remote；不 force 操作。
- 不读 .env、server/.env、任何密钥文件、.claude-run；不打印环境变量。
- 不调用任何真实或付费接口（不发请求给方舟或任何分轨服务；测试里只用假的 fetchImpl）；只用 PROVIDER_MODE=mock 跑流程。
- 不登录抖音；不启动 Electron 客户端；不 sudo；不 kill 任何进程；不安装系统软件（不装 Demucs/Python 依赖）。
- 不碰真实数据目录 .data；不占用 8787/8789/8790/5173 端口。
- 不删除用户数据；不删除 docs/ 下已有文件。
- 不改 Phase 1～3 已经做好的行为。

【提交约定】
- 只 git add 本 phase 改动的文件；不要 add docs/_*、docs-for-guide.tgz、docs/理想成品流程图*、以及别的未跟踪文件。
- 一个提交：「R9-4 原片音乐分轨：可插拔 provider（ark-audio/http/mock/none）＋ 分离后检查时长/音量/残留人声，不过关回退相近音乐；保证不会用原音轨」
- 不 push。

【完成汇报（中文，简短）】
改动文件清单；ark-audio 的字段是查到了官方文档还是先按占位写的（照实说）；测试清单；commit hash。
```

---

## Phase 5 · 文档与流程图同步

```text
你在 Mac 仓库 ~/WorkBuddy/短视频引擎 工作。这一轮是「R9-5」。前提：R9-1～R9-4 都已提交，npm test / npm run e2e 全绿。

【背景】
2026-12-08 拍板（P1～P9）的代码已经落地。这一轮只同步文档和流程图，**不改业务代码**。
依据：docs/短视频版-20261208拍板变更说明.md；docs/短视频版-20261208拍板-Claude审阅与落地方案.md（§4「Phase 5」表格、§5.1 差异表、§5.3 协议、§7 流程图改动表、§9 摘要、文末「DECISIONS 新条目草稿」）。另外用 git log -4 和 git show --stat 看一下 R9-1～R9-4 实际改了什么，**文档以实际代码为准**；和方案不一致的地方在 PROGRESS 里写明。

【要做的事】
1. docs/DECISIONS.md：文件末尾新增一节「## 2026-12-08 拍板落地（R9）」，表格写 D67～D76（以方案附录为底稿，按实际代码修正措辞）。在旧条目 D34、D35、D38、D40、D52、D54、D57、D58、D59 的「影响 / 如何推翻」那一格末尾加「→ 已被 D6x/D7x 替换（2026-12-08）」，**不删旧内容**。
2. docs/PRODUCT_SPEC.md：只改流程相关的段落：确认短页（就按这个做 / 换一条，确认前不扣费）；每段直出 720p、单段重做按 720p 扣；合成成片（不再升清）；花字成片自洽（内容按契约、样式全片统一）；原片音乐分轨与回退；形象预览默认关。不要整份重写。
3. docs/ARCHITECTURE.md：流水线一节去掉小样/升清；加上风格锚（styleAnchor）这一步和 SHOT_VISION_FRAMES / STYLE_ANCHOR_FRAMES；新增「原片音乐分轨」小节：provider 列表、自建服务协议（照抄方案 §5.3）、分离后检查（M8 的阈值）、pickBgm 的保证。
4. docs/MAC_TEST_PLAN.md：新增「R9 联调 / 实机验证」小节，列出：
   - 720p 直出抽检 5 条：画质、前后段一致、口型；
   - 每段的 usage.completion_tokens 和扣费估算对比（误差 >15% 要报）；
   - ark-audio 分轨：字段核对，5 条里残留人声检查过了几条，听感；
   - SHOT_VISION_FRAMES=auto 对比 3：擦字残留率、质检里 text 类问题的比例；
   - 风格锚：字幕和花字层级是否清楚，有没有遮挡人脸或产品；
   - 确认页：确认前积分明细没有任何扣费。
5. docs/PROGRESS.md：新增「R9（2026-12-08 拍板落地）」小结：每个 phase 一行 + 给老板的一段话（用方案 §9，金额按实际代码复核一遍：分段单价 = SEEDANCE_PRICE_720P × 5 秒 × 2 × 10）。
6. docs/短视频版-拆解与后端成本说明-20261207.md：**只在文件开头（标题下面）插入**一个引用块「> **2026-12-08 拍板后更正（以此为准）**：……」，写 3～5 条：A5⑤ 改为取消封面打分；小样 480p + 高清 720p 两档改为每段直出 720p（B3.2/B3.3 的新数见拍板落地方案 §9）；对口型每段一次；原片音乐分轨已接成可插拔接口（待联调）。正文一个字都不改。
7. docs/短视频版-生产架构与AI决策流程-20261208.md：同样只在开头插入「> **2026-12-08 拍板后变更**」引用块：1.1 流程图里的 D（不再看封面打分）、E→确认短页、K/O 合并成每段直出 720p、P 改为合成成片；§3.1「直接开始制作」作废，改为确认短页；§7.1 第 4 条被 P4 推翻、第 5 条已接口化；§7.3 第 1 条（形象预览）现在默认关。正文不改。
8. docs/理想成品流程图/（index.html、assets/scenes.js、assets/flow.js；先读懂这几个文件是怎么组织屏的，再动手）：
   - 按方案 §7 的表逐条改文案；
   - 新增一屏「09b 确认要求」：仿照 09 对标详情的写法；左边封面 +「去抖音看原视频」；右边「确认一下要求」+ 预填的补充框（带 @ 小标签）+ 主按钮「就按这个做」+ 次按钮「换一条」；底下的「calls」写：就按这个做 → 15 制作中 ① 文案（先显示「正在看原视频」）；换一条 → 08 对标列表；侧栏导航加上 09b；
   - 15～21 的步骤条：文案 → 配音 → 分段 → 合成成片；删掉「这是示意小样，成片会更清晰」；「分段小样」→「分段」；21「出高清成片」→「合成成片」，说明改为「直接拼接 + 配音 + 原片音乐 + 字幕花字，约 1 分钟」；
   - 首页「镜头、节奏、花字照原片」→「镜头、节奏照原片，字幕花字统一好看」；09 里「点了直接开始做」→「先确认一下要求，再开始做」；
   - 改完用 open docs/理想成品流程图/index.html 在浏览器里看一遍（直接打开文件，不起服务、不占端口），确认新屏能翻到、导航能跳。如果有 docs/理想成品流程图/_check 之类的自检脚本，读懂它是做什么的，确认它不联网、不占端口以后再跑。
9. 跑 node scripts/gen-prompts-doc.mjs，确认 docs/PROMPTS.md 和代码一致（git diff 应该为空；不为空就说明前面的 phase 漏了，把它一起提交，并在汇报里说明）。

【验收】
- npm test 全绿（证明没碰代码）。
- git diff --stat 只出现 docs/ 下的文件。
- 流程图在浏览器里能翻到 09b；任何一屏都不出现「小样」「出高清成片」「拆解」。
- DECISIONS 里每个被替换的旧条目都有指向。

【硬约束（违反任何一条都要停下来汇报）】
- 只改本仓库 docs/ 下的文件；不改 server/、client/、web/、packages/、scripts/ 里的任何文件；不改仓库外的任何文件。
- 不 push；不改 git remote；不 force 操作。
- 不读 .env、server/.env、任何密钥文件、.claude-run；不打印环境变量。
- 不调用任何真实或付费接口；不登录抖音；不启动 Electron 客户端；不 sudo；不 kill 任何进程。
- 不碰 .data；不占用 8787/8789/8790/5173 端口（流程图直接 open 文件）。
- 两份背景文档（成本说明 12-07、生产架构 12-08）只在开头加更正块，正文不改；docs/_* 开头的文件不动。
- 不删除用户数据；不删除 docs/ 下已有文件。

【提交约定】
- 只 git add 本 phase 改动的 docs 文件（逐个列出来）；不要 add docs/_*、docs-for-guide.tgz。
- 注意：下面这些正式文档在开工时还是「未跟踪」状态，这次**默认一起加进提交**（它们是交付物，不是临时文件）：docs/短视频版-20261208拍板变更说明.md、docs/短视频版-20261208拍板-Claude审阅与落地方案.md、docs/短视频版-20261208拍板-WorkBuddy执行提示词.md、docs/短视频版-拆解与后端成本说明-20261207.md、docs/短视频版-生产架构与AI决策流程-20261208.md、docs/理想成品流程图/（如果里面的 _check 是临时检查产物就排除）。docs/理想成品流程图-*需求说明*.md 和 docs/短视频版-*的其他文件不在本轮范围，不加。
- 一个提交：「R9-5 文档同步：DECISIONS D67~D76、PRODUCT_SPEC/ARCHITECTURE/MAC_TEST_PLAN/PROGRESS、两份背景文档加更正块、流程图新增确认页并去掉小样/升清」
- 不 push。

【完成汇报（中文，简短）】
改了哪些文档（一行一个）；流程图改了哪几屏、新增的屏叫什么；文档和方案不一致的地方（以代码为准的）；commit hash。
```
