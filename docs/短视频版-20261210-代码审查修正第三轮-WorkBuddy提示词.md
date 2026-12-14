# 短视频版 · 代码审查修正 第三轮（基于 de66429 复核）

> 复核对象：`de66429`（REVIEW-FIX2）。复核方式：git archive 干净副本 + mock + 临时 DATA_DIR + 端口 8797，没碰真实 `.data`。
> 结论先说：第二轮声称做完的 R1/R3/R5/R7/R8/R9/L3(部分)/L5/L7 都是真的；**R2 和 R4 各有一处没做对，N4 改出了新 bug，M1 的声音校验只补了一个入口**。下面先修这 4 处（必须在客户走查前），再做第二轮留下没做的。
> 规则同前：本地提交、不 push、不碰 `.env` / 真实 `.data`、mock + 临时 DATA_DIR + 自己的端口、四项测试（npm test / e2e / ui-wording / ui-smoke）过了再提交，报告提交号。

## 一、第二轮声称做完、实测有问题的（最先做）

### P0-1　R2「积分不够」充值卡：前端引用了没定义的变量（会报 `toast is not defined`）
- `web/src/pages/Work.jsx` 的 `Confirm` 组件（约 48–115 行）里，「就按这个做」的 catch 用了 `toast(...)` 和 `toastError(e)`，但这个组件里**没有** `const { toast, toastError } = useApp()`（文件里只 import 了 `useApp`，没调用）。
  - 0 积分点「就按这个做」：充值卡会弹出来，但紧接着 `toast` 抛 ReferenceError → 被 `AsyncButton` 接住 → 弹一条红色「toast is not defined」。这正是 R2 要消灭的红错。
  - 更糟：任何**非 402** 的错（网络断、400、409）也走到 `toastError` → 变成「toastError is not defined」，客户看不到真实原因。这是比第一轮更差的回归，而且是 09b 最关键的按钮。
- `web/src/pages/work/Find.jsx:19` 同样：`const { toastError, interactions, client } = useApp();` 没取 `toast`，`startBatch` 的 402 分支（约 41 行）会抛 ReferenceError，而且是在普通 async 函数里 → 未捕获的 promise 报错，没有任何提示。
- 修法：两处都补上 `toast`（Confirm 里还要补 `toastError`）。
- 测试（必须能防住这类问题）：
  1. 加一条静态用例：对 `web/src/pages/**/*.jsx` 跑 `eslint --rule no-undef`（或用 `@babel/parser` + scope 分析），未定义标识符 → 失败。这类 bug 构建不报、smoke 不点就发现不了。
  2. ui-smoke 增加一步：账号余额设 0，在 09b 点「就按这个做」→ 断言出现充值卡、**没有**红色 toast、页面上没有 `is not defined`；批量做同理。
  3. 顺手补第二轮漏的：后端 59/60 边界（59 → 402，60 → 200，`/start` 和 `/batch` 都测）。我这边实测：0 → 402、59 → 402、100 → 200，行为正确，缺的只是用例。

### P0-2　R4「14 个入口全部 409」没有全做到：`/revise` 四个 target 仍是 400 + 旧文案
- `server/src/routes/works.js:407`：`if (p.state === 'finalizing') throw bad('正在合成成片，好了再改');` —— 没改成公共守卫。实测合成中：`/revise` target=script / all / segment / voice 全部返回 **400「正在合成成片，好了再改」**，其余入口都是 409「正在合成，合好再改」。
- 修法：这一行换成 `assertNotFinalizing(p)`（和其它入口一致，也覆盖「有 finalize/compose 任务在跑但 state 不是 finalizing」的情形）。
- 同类顺手清：`routes/index.js` 里 `PATCH /api/projects/:id`（约 168 行）、`/voice`（约 404 行）、`/compose` 等仍是各写各的 `if (p.state === 'finalizing') throw …`，统一换成 `assertNotFinalizingIn(S, bad, p)`，别再留两套。
- 测试：把 R4 清单用例从「数组维护」改成「真起一个合成任务（或造 state=finalizing + 一个 active finalize job）后，逐个入口打一遍」，断言 **status === 409 且文案含「合好再改」**，并断言 credit_ledger / cost_ledger 行数不变。我这边实测除 `/revise` 外其余 15 个入口都是 409、`/finalize` 重复点是同一个 job（幂等）、积分和成本账都没变，可以作为期望。
- 另：e2e 里把断言放宽成 `/正在合成/` 是**合理的**（PATCH 文案行现在返回 409「正在合成，合好再改」，不再含「正在合成成片」），但放宽后既不看状态码也会放过 `/revise` 这种漏网的 400。请收紧为：捕获到的错误状态码是 409 且文案含「合好再改」。

### P0-3　N4 人像认证幂等键去掉时间后，失败过一次的人像再也点不动
- `server/src/routes/index.js` 约 515–521 行：`idempotencyKey: `verify:${pr.id}``。`queue.enqueue` 对同 key 一律返回**已有任务**（`queue/index.js:39-41`，不管它是 failed 还是 succeeded）。所以：认证失败 → 客户点「重新认证」→ 先把人像状态改成 `pending`，再 enqueue 拿回旧的 failed 任务 → 没有新任务在跑 → 人像永远停在「认证中」。我用同 key 先置 failed 再 enqueue 实测：返回的是同一条 failed 任务。
- 修法：已有「进行中」检查（queued/running/waiting）就够防重复了，key 里要带一个会变的东西：`verify:${pr.id}:${now()}` 或 `verify:${pr.id}:${尝试次数}` 都行；`running` 的 `LIKE '%id%'` 也顺手改成精确匹配 payload 里的 portraitId（`json_extract(payload,'$.portraitId')=?`）。
- 测试：认证任务失败后再点 → 产生新任务；任务进行中连点两次 → 只有一条任务。

### P0-4　M1 声音校验只补了一个入口，另外三个入口仍可写入别人的声音 id
第二轮只改了 `services.js:88-95`（@声音 经 `applyBrief`）。实测下面三个入口把 `voiceId: 'clone:prt_other'`（别人的/不存在的）原样写进了作品设置，后面合成会去取这个声音：
- `routes/works.js:444`：`/revise` target=voice 里 `patch.voiceId = mentions.voices[0].id`
- `routes/index.js:405`：`POST /api/projects/:id/voice` 的 `req.body.voiceId`
- `routes/index.js` 约 168–179 行：`PATCH /api/projects/:id` 的 `settings.voiceId`
- 修法：抽一个公共 `validVoiceId(S, accountId, id)`（系统声音在 `providers.tts.voices` 里；`clone:<portraitId>` 必须是本人、`voice_status='ready'`、没删），`applyBrief`、`/revise`、`/voice`、PATCH 四处共用；不合法 → 400「这个声音不能用，换一个吧」。
- 同时：`applyBrief` 现在会抛错，但 `/api/works`（works.js:207）和 `/batch`（works.js:349）是**先写库再 applyBrief**，抛错会留下半截作品。把校验放在建库之前，或抛错时回滚（删掉刚建的 project / 副本）。
- 测试：四个入口各打一个别人的 clone id → 都 400 且设置没变；合法系统声音、本人 ready 的 clone → 200。

## 二、第二轮明确没做的，按优先级（客户走查前要做的在前）

### P1（走查前必须）
1. **R6 / H1 自动化用例**（第二轮「超出本轮余量」）：hook `billing.record` 造「中途余额掉到 0」，断言 analyze 的看画面 402 不被吞（任务进 `waiting/credits`、没有「没看清」warn）、render 的质检/文案检查 402 不被吞（没有「自动检查没完成」、没有多扣一版）。我这边已有现成脚本思路：`/workspace/claude-review/` 里的 repro3（H1analyze / H1render 两段），可以直接改成用例。
2. **M2 剩余**：`/finalize` 与 `/compose` 的 `options` 只收 `subtitles`（布尔）、`bgm`（`{mode, assetId}`，mode 限 `original|ambient|none|upload`，assetId 校验归属）；其余键丢弃。`PATCH settings.bgm` 同样只收这个形状。
3. **M5 下载与分析的竞态**：`pipeline/analyze.js:118-134`、`pipeline/fetch-source.js:27`。（a）prep 发现同一条对标有进行中的 `fetch_source` → `ctx.yield` 等它，失败再回退客户端下载；（b）两处都用开头读到的旧 `item` 整体覆盖写回，会互相丢字段（`saved.key` 可能丢）→ 改成「写回前重读最新 item 再合并」，放在 `db.tx` 里。测试：并发跑两者，最后 `item.saved.key` 和分析字段都在。
4. **M9 限频**：`routes/index.js:62-69` 登录按 IP+账号失败多次短暂锁定；`/api/recharge/intent` 每账号每分钟 1 次，管理员通知不刷屏。测试：连续 20 次错误登录 → 429；充值意向 1 分钟内第 2 次 → 429 且只有 1 条管理员通知。
5. **M8 zip / 上传内存**：`works.js:273-286` 先用 `storage.stat` 判 200MB，超了直接拒，**不要先 localCopy / readFileSync**；`routes/index.js:244,422` 上传改流式写盘。测试：stat 桩返回 300MB → 没调用 localCopy / readFileSync。

### P2（上线前做，不挡走查）
6. **M3**「说一句」的 @场景被重算覆盖：`services.js:124-147`、`recognize.js:41-52`、`services.js:99-107`。「说一句」的场景存到单独字段（如 `settings.sayScenes`），三处重算统一合并不覆盖；`recognize.js` 重算时跳过 `finalizing/done/expired` 作品。
7. **N2** 文件名进提示词：`services.js:61` 的 `brief` 给模型前去掉 `@场景/@文案/@声音` token，`@产品/@人物` 换成不带 @ 的普通名称，`.jpg/.png/.mp4` 结尾或 `IMG_` 开头的名称不进提示词（`prompts/index.js:31,87,112,213,425,441,566`）。
8. **N3** 删人物后声音被悄悄换默认：`routes/index.js:503`、`compose.js:53`。删除前若有未出片作品在用 `clone:<id>` → 409 + 说明；合成时查不到声音要报清楚，不要静默回退默认声音。
9. **M4** `/batch` 幂等：同一批勾选连点两次会建两组作品。加幂等键（作品 id + 勾选集合哈希 + 时间窗）。
10. **M10** 成片页写死「沿用原片音乐」：`Done.jsx:42,84`、`compose.js:134-160`。compose 把 `pickBgm` 实际 `plan.kind` 写进 `renders.options.bgmUsed`，成片页按实际显示。

### P3（小尾巴，顺手）
11. **L3 补一个洞**：`routes/index.js` 约 676 行，后缀区间 `Range: bytes=-500`（取最后 500 字节）被当成 `0-500` 返回（实测返回 `bytes 0-500`，应为最后 500 字节）。其余非法 Range（`abc`、`-`、越界、倒置）实测都是 416，正确。
12. **R7 兜底**：`Credits.jsx:26-27` 现在按 `kind` 过滤；老数据 `credit_ledger.kind` 为 NULL 的行（`db/index.js:80` 加列时没回填）会从「最近充值」和「素材与人物」里消失。加一次迁移回填：`delta>0 且无 ref → 'grant'`，`delta<0 → 'charge'`，有 ref 且 delta>0 来自退款的 → 'refund'；或前端对 `kind==null` 退回按正负判断。（mock 实测新数据 kind 都有值，只是老库风险。）
13. 第二轮没做的 L1/L2/L4/L6/L9 仍按第一轮说明，有余量再做。
14. 小：`Done.jsx` 的 `.vf .aigc` 样式（`styles/kit.css:53`）已无元素使用，可删。老作品 `settings.aiLabel` 残留值无害（合成不读）。

## 三、报告格式
逐条写：已做 / 未做 / 原因 / 提交号 / 对应用例名。P0-1…P0-4 和 P1 的每一条必须有用例，并且**用例要能在改动前失败**（先写用例、确认红，再修）。完成后四项测试都跑，再本地提交。
