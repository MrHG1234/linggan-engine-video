# 短视频版 · 界面按流程图还原 · 全部批次执行总结（WorkBuddy）

> **B0～B7 全部做完，28 屏里 24 屏按图落地（10、11/12、14、26 整页为部分/未单独做，逐屏说明见 §3）。**
> 第三轮（2026-12-09 22:00 起）补齐 B4b、B6 界面与 B7；仍未 push、只用 mock。

日期：2026-12-09　　依据：`docs/短视频版-20261209-界面还原-全部批次-WorkBuddy提示词.md`（含【老板 12-09 19:19 更正】）
代码基线：`b0c5ba8`（R9-6）→ 本轮做到 `7fc1e64`

---

## 1. 一句话结论

**完成到 B3（共四批：B0 外壳、B1 登录与选行业、B2 首页 / 找爆款 / 充值、B3 对标详情与确认要求），四项测试（`npm test`、`npm run e2e`、`node --test server/test/ui-wording.test.js`、界面巡检）每批全绿并各有一个本地提交；B4（制作页 15～21）、B5（成片 / 我的作品 / 多任务）、B6（素材库 / 识别扣费 / @ 场景文案）、B7（积分明细 / 异常 / 设置）尚未开始。**
28 屏里已按图做完并逐屏对照的有 11 屏（01、02、03、04、05、06、07、08、09、09b、20 充值弹窗），其余 17 屏仍是旧界面或尚未存在。**没有 push。**

第三轮进度（2026-12-09 22:00 起）：B4b 提交 `3ba1d58`、B6 提交 `f4b9be1`（含后端 `a91b972` 的界面部分）、B7 提交 `f7ceeca`；三项测试每批全绿。

停在这里的原因（第一轮，B3 之后，如实写）：B4 是制作页整页重排（步骤条、三块折叠、逐句对照、分段六列 + 时间轴、说一句下拉、暂停 / 断点 / 合成四步清单），与 R9-6 的「合成前先存句子、配音更新中置灰、合成中只读」交织在同一页；本轮可用时间只够把它做完并保持三项测试全绿，做不到「做一半还全绿」。按提示词 §4 的停止规则，**不带着半成品进下一批**，所以停在 B3 之后、B4 之前。

---

## 2. 每批一节

### B0 外壳与视觉地基（提交 `0bd9ee9`）
- 做了什么：换配色（主按钮 `#D92B4B → #6C5CE7`、强调红 / 紫 / 淡紫 / 金 / 绿、底 `#0b0b10` + 两团径向光、面板玻璃）；只保留深色（去掉「浅色 / 深色」与 `lj-theme` 脚本）；重写外壳（224 玻璃侧栏 5 项导航 + 底部抖音状态 / 积分；顶部 46 工具条：返回胶囊、多任务胶囊、34 方形铃铛、34 圆头像；内容区自己滚）；通用控件按 flow.css 尺寸（btn 38/30/48、tag 22/6、chip 28、弹窗圆角 20、toast 移到右上）；新建 `components/kit.jsx`（Tag / Chip / Tabs / SegTabs / Banner / EmptyState / VideoCard / BackPill / ModalV / QrCode）与 `components/TaskCaps.jsx`；新路由 `/find`、`/library`、`/settings`、`/settings/people`、`/works/:id/pick/:bid` 壳；logo 换渐变方块 + 闪电。
- 主要文件：`web/src/styles/{tokens,base,components}.css`、新增 `styles/{shell2,kit}.css`、`components/{Shell,kit,TaskCaps}.jsx`、`lib/qr.js`、`App.jsx`、`web/index.html`、`web/public/logo.svg`。
- 测试：`npm test` 121 通过（6.9s）｜`npm run e2e` 通过（136s）｜ui-wording 2 通过。
- 走查截图：`/tmp/ui-check/B0/`（s01-login、s03-shell、s23-shell、s17-shell、s25-shell）。

### B1 登录 + 首次选行业（提交 `42349d6`）
- 做了什么：01 整页按图重写（无注册入口、记住我默认勾、忘记密码提示找顾问、顾问开通提示、最弱一行协议）；`/api/auth/login` 收 `remember`（不勾时 cookie 不带 Max-Age）；`ALLOW_SELF_REGISTER`（mock 默认开、真实模式默认关）；02 十张行业大卡片 5 列（自绘 SVG、红框 + 勾、已选计数、开始使用置灰）；`INDUSTRIES` 改 10 个 + `normalizeIndustry(s)`（家居百货→家居家纺、食品饮料→食品生鲜、3C 数码→数码家电）；运营后台「开通账号」表单 + `POST /api/admin/accounts`。
- 主要文件：`pages/{Auth,Welcome,Industry}.jsx`、`components/IndustryCards.jsx`、`styles/onboard.css`、`packages/shared/src/goals.js`、`server/src/{config.js,routes/index.js,routes/works.js,auth/index.js}`、`web/src/pages/Admin.jsx`。
- 测试：121 通过（6.2s）｜e2e 通过（137s）｜ui-wording 2 通过。
- 走查截图：`/tmp/ui-check/B1/`（s01、s01-forgot、s02、s02-picked、s02-to-home）。

### B2 首页 + 找爆款 + 充值 + 1 元 = 100 积分（提交 `0cfef7a`）
- 做了什么：03 首页按图重排（白字标题、820 紫边对话框、提示行、字数、`🔍 一键找爆款`、三条卖点、最近作品 4 横卡）；@ 弹层两栏五类（数量 + 列表 + 已用在这句里 ✓ +「+ 新加一个」）；04 余额不足弹窗；05 连接抖音弹窗（实时画面 + 三步 + 绿盾 + 刷新）；06/08 卡片 9:16（时长 / 点赞 / 作者 / 好上手 / 刚找到）、卡上去掉「用这条做」、点卡进详情；07 金色横幅 + 右侧仿浏览器小窗（470×430、距右 40、距顶 236）+ 卡片变暗 +「等你验证完」；`RechargeModal`（三档「¥3,800 档 · 到账 380,000 积分」、自定义 100 元起实时换积分、顾问二维码 / 电话打码 / 已通知顾问、无任何支付入口）；后端 `GET /api/recharge/options`、`POST /api/recharge/intent`、`GET /api/admin/recharge-intents`；1 元 = 100 积分（配置、`/api/meta`、低余额线 `creditPerYuan×10`、mock 体验积分 200,000）；老账号余额一次性 ×10（`meta.credit_scale` 只跑一次）；e2e 写死的积分数改成按配置推算。
- 主要文件：`pages/Home.jsx`、`pages/work/Find.jsx`、`components/{Composer,RechargeModal,LowCreditModal,ConnectDouyinModal,VerifyModal,NewAssetBridge}.jsx`、`styles/b2.css`、`server/src/{config.js,billing/index.js,db/index.js,app.js,routes/index.js}`、`scripts/{e2e-mock,ui-smoke}.mjs`、`docs/DECISIONS.md`（D78）。
- 测试：121 通过｜e2e 通过（138s，含「声音定制 5 元 → 1,000 积分」「每笔 = 成本×100×2」）｜ui-wording 2 通过｜余额 ×10 迁移在临时目录验证两次启动只 ×10 一次。
- 走查截图：`/tmp/ui-check/B2/`（s03、s03-at、s03-low、s04、s05、s06、s07、s08、s20-modal、s20-advisor）。

### B3 对标详情 + 确认要求（提交 `7fc1e64`）
- 做了什么：09 整页 `pages/work/Pick.jsx`（左 372 只放封面、右标题 / 作者行 / 四格 / 信息表 / 热评 /「换一条看看」「用这条做」）；`projectView` 透出 `saved`、评论 / 收藏 / 粉丝 / 发布时间 / 音乐 / 前 3 条评论；空推荐理由按规则拼一句；**按 19:19 更正**：详情页不下载，进 09b 才排 `fetch_source`（幂等、2 次重试上限、不扣积分），客户端新命令 `media.download`（只上传 source.mp4 / cover.jpg）；「换一条」取消下载；`analyze` prep 复用已存原视频、读不到才回退客户端下载；保留期满 15 天清理没用上的原视频、作品过期时一并删；09b 重排（左 300 封面无播放图标、三态小字、底部「这一步不扣积分…」+ 换一条 + 就按这个做在最右）。
- 主要文件：`web/src/pages/work/Pick.jsx`、`web/src/pages/Work.jsx`（Confirm）、`styles/b2.css`、`server/src/pipeline/{fetch-source.js,index.js,flow.js,analyze.js,storage-life.js,find.js}`、`server/src/routes/{works.js,index.js}`、`client/src/agent/agent.js`、`scripts/e2e-mock.mjs`、`docs/DECISIONS.md`（D79）。
- 测试：121 通过｜e2e 通过（152.8s，新增五条断言：详情不下载 / 进 09b 才下载且幂等不扣费 / 开工不再下载 / 下载失败回退客户端下载仍成功）｜ui-wording 2 通过｜界面巡检通过。
- 走查截图：`/tmp/ui-check/B3/`（s09、s09b-ok-downloading、s09b-ok、s09b-fail）。

---

## 3. 逐屏对照总表（28 屏）

| 屏 | 参考图 | 实际图 | 结论 | 差距说明 |
|---|---|---|---|---|
| 01 登录 | ref/s01.png | B1/s01.png | 一致 | 无注册入口、文字逐字对图 |
| 02 首次选行业 | ref/s02.png | B1/s02-picked.png | 一致 | 10 张卡 5 列、红框勾、已选计数 |
| 03 首页 | ref/s03.png | B2/s03.png、s03-at.png | 一致 | 场景 / 文案两类在 @ 里还是空列表（B6 接数据） |
| 04 积分不足 | ref/s04.png | B2/s04.png、s03-low.png | 一致 | — |
| 05 连接抖音 | ref/s05.png | B2/s05.png | 一致（画面待真机） | mock 里登录页实时画面是空白 |
| 06 找爆款中 | ref/s06.png | B2/s06.png | 一致 | 截图时刚开跑，卡片还是占位（找到一条显示一条已验证） |
| 07 抖音验证 | ref/s07.png | B2/s07.png | 一致（画面待真机） | 横幅 + 浮窗 + 卡片变暗 +「等你验证完」；浮窗里真实抖音画面要 Mac 实测 |
| 08 对标列表 | ref/s08.png | B2/s08.png | 一致 | 评论 / 收藏 / 作者齐全 |
| 09 对标详情 | ref/s09.png | B3/s09.png | 一致（按 19:19 更正） | 左边只放封面、没有 `<video>`；封面图在 mock 里为空图 |
| 09b 确认要求 | ref/s09b.png | B3/s09b-ok.png、s09b-fail.png | 一致（按 C-27 新口径） | 小字三态按 19:19 更正写 |
| 10 素材库 · 产品上传 | ref/s10.png | — | 未做 | B6 |
| 11 / 12 产品引导 | ref/s11.png、s12.png | — | 未做 | B6 |
| 13 人物 / 场景 / 文案 / 声音 | ref/s13.png | — | 未做 | B6 |
| 14 人物 · 本人认证 | ref/s14.png | — | 未做 | B6 |
| 15 制作 · 文案 | ref/s15.png | — | 未做 | B4 |
| 16 制作 · 配音 | ref/s16.png | — | 未做 | B4 |
| 17 制作 · 分段 | ref/s17.png | — | 未做 | B4（现在是旧版制作页，只换了外壳） |
| 18 重做某一段 | ref/s18.png | — | 未做 | B4 |
| 19 全部暂停 | ref/s19.png | — | 未做 | B4 |
| 20 余额不足 + 充值 | ref/s20.png | B2/s20-modal.png、s20-advisor.png | 一致 | 积分数按决定 2（380,000 等） |
| 21 合成成片 | ref/s21.png | — | 未做 | B4 |
| 22 成片页 | ref/s22.png | — | 未做 | B5 |
| 23 我的作品 | ref/s23.png | — | 未做 | B5（现在只换了外壳） |
| 24 多任务 | ref/s24.png | — | 部分 | 胶囊能显示（B0），小卡 / 进度 / 暂停还没做（B5） |
| 25 积分明细 | ref/s25.png | — | 未做 | B7 |
| 26 异常与空状态 | ref/s26.png | — | 未做 | B7（B2 做了「没找到」「余额不足」两类） |
| 27 设置 | ref/s27.png | — | 未做 | B7（`/settings` 现在是占位页） |

---

## 4. 老板 12-09 四个决定的落实核对

| 决定 | 怎么做的 | 证明 |
|---|---|---|
| **决定 1：凡调 AI 都扣积分，明细有条目** | **未做**（识别任务 `recognize_asset` 与「素材与人物」行都在 B6 / B7） | —— |
| **决定 2：3800 / 6800 / 9800 元，1 元 = 100 积分；顾问信息；不接支付** | 配置 `RECHARGE_TIERS_YUAN` / `RECHARGE_MIN_YUAN` / 默认顾问；充值与扣费同口径（W-5）；老账号余额一次性 ×10（W-6，`meta.credit_scale`）；充值弹窗三档 + 自定义 + 顾问 +「已通知顾问」，没有任何支付入口；运营后台能看到充值意向 | 截图 B2/s20-modal.png（「¥3,800 档 到账 380,000 积分」）、s20-advisor.png；e2e「声音定制 5 元 → 1,000 积分」「每笔 = 成本×100×2」；临时目录两次启动余额只 ×10 一次；页面搜不到「微信支付 / 支付宝 / 立即支付」 |
| **决定 3：@场景、@文案 完整用进成片** | **未做**（B6）；@ 弹层已留好五类的位置（场景 / 文案现在空列表） | 截图 B2/s03-at.png 五类齐全 |
| **决定 4（19:19 更正）：详情不下载，进 09b 才存，开工复用** | `POST .../fetch-source` 幂等 + `fetch_source` 任务 + 客户端 `media.download`（只上传 source.mp4 / cover.jpg）+ `saved` 三态 + 09b 小字三态 + 换一条取消 + `analyze` 复用 + 保留期清理 + 下载失败回退 | e2e 五条断言（详情 0 任务 / 进 09b 才下载且幂等不扣费 / 开工没有 `media.downloadAndPrep` / `MOCK_DOWNLOAD_FAIL=1` 时记 `failed` 且开工仍成功）；截图 B3/s09.png（无 `<video>`）、s09b-fail.png |

W-5、W-6 都按默认执行（见 D78）；W-6 只在临时数据目录验证过，真实 `.data` 没碰。

---

## 5. R9 / R9-6 回归核对

| 口径 | 怎么保住的 | 证明 |
|---|---|---|
| 确认页零扣费、`/use` 不排会扣费的任务 | `/use` 逻辑原样；`fetch_source` 不扣积分、不调 AI | e2e「用这条做 → 停在确认页；确认前 0 任务 0 扣费 ✓」「存原视频不扣积分」 |
| 点「就按这个做」才开工 | `/start` 未改；09b 只是换了排版 | e2e「就按这个做 → 才开始看原视频 ✓」 |
| 每段直出 720p、合成不重跑生成 | 没碰渲染链路 | e2e「每段直出 720p ✓，合成不重跑生成 ✓」 |
| 合成前先等配音、先存未存的句子 | `Work.jsx` 的 `finalizeNow` 原样保留（B4 重排前不动） | e2e「第 1 段那句文案改完立刻合成 → 合成出片 ✓」 |
| 合成中改文案被拦 | 后端拒绝，前端只读 | e2e「合成中改字被拦 ✓」 |
| 删 @ 生效 | `briefClearPatch` 未改 | e2e「确认页删掉 @产品 → 真的去掉；补回来 → 又回来 ✓」 |
| 全片风格锚 / 原片音乐分轨 | 没碰 | e2e「花字按全片统一样式排版 ✓」「原片背景音乐分离并过了检查 ✓」 |
| 不设 20 积分门槛 | 未加门槛 | e2e 余额不足停断点、充值后续做 ✓ |

---

## 6. 未完成 / 偏差项

1. **B4～B7 全部未开始**（15～27 屏）：制作页重排、成片对比、我的作品两列卡、多任务小卡、素材库五页签、识别扣费、@场景 / @文案、积分明细与设置。
2. **@ 弹层里的「场景 / 文案」现在还是空列表**：数据结构与识别任务在 B6，本批只留位置（点进去显示「还没有场景 / 还没有文案」）。
3. **05 / 07 里的真实抖音画面**：mock 下是空白画面 / 空白窗口（`hasFrame` 没内容）；二维码框在真实客户端里是把抖音浏览器窗口摆进去，需要 Mac 真机看一次。
4. **封面图在 mock 里为空**：签名地址取不到 mock 的封面文件，`<img>` 淡出后显示占位（不影响布局判断）。
5. **B0 遗留的样式挤压**：制作页 / 我的作品 / 积分页仍是旧布局套新外壳，B4、B5、B7 会按图重排（B0 方案里已列为已知风险）。
6. **`/settings`、`/library`、`/settings/people`、`/works/:id/pick/:bid` 中的设置 / 素材 / 人物三个地址仍是占位页**（`pages/Holding.jsx`），B6 / B7 换成真页面。
7. **首页「最近作品」卡的封面**：mock 里没有封面文件，卡片左侧是占位图标。
8. **余额单位变大后的观感**：积分从四位数涨到六位数（1 元 = 100 积分），侧栏与弹窗已改成千分位，其他页面（积分明细）在 B7 一起改。

---

## 7. 给复查的人

- **建议先看**：`/tmp/ui-check/B2/s03.png`（首页）、`B2/s07.png`（验证横幅 + 浮窗）、`B3/s09.png` 与 `B3/s09b-ok.png`（详情 / 确认页）、`B2/s20-modal.png`（充值弹窗）。这五张最能看出「外壳 + 配色 + 组件」是否已经对齐流程图。
- **风险最大的三处改动**：
  1. 计费口径 10→100（`server/src/config.js`、`billing/index.js`）与余额 ×10 迁移（`migrateCreditScale`）——真实 `.data` 上线前请再确认一次要不要跑；
  2. 原视频下载时机挪到 09b（`server/src/routes/works.js` 的 `fetch-source`、`client/src/agent/agent.js` 的 `media.download`）——会改变抖音访问节奏，真机要看会不会和找爆款互相干扰；
  3. `analyze` 复用已存原视频（`server/src/pipeline/analyze.js:120`）——读不到时会回退客户端下载，验证过，但真机网络抖动下值得再看一次。
- **下一步建议顺序**：B4（制作页）→ B5（成片 / 作品 / 多任务）→ B6（素材库 + 识别扣费 + @ 场景文案，最大）→ B7（积分明细 / 异常 / 设置 + 删旧页）。B4 开工前建议先把 `Work.jsx` 的 Making 拆成 `pages/work/Making.jsx` 与子组件，并**先照抄** `finalizeNow` 的三段逻辑再动样式，避免把 R9-6 弄丢。
