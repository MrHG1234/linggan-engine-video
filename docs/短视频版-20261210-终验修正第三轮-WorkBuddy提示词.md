# WorkBuddy 提示词 · UI-FIX「终验修正 · 第三轮」（针对 HEAD=174fa2a，只剩小尾巴）

> 终验结论：功能与界面基本做完。第二轮的 A1–A6、B1–B5 绝大部分在独立 mock 实例（8797）上实测通过，`npm test` 126 全绿、`ui-wording` 通过。下面是**剩余的全部**，一次做完、本地提交一个「UI-FIX3」即可。约束不变：只本地提交不 push、只 mock、不碰 .env / 真实 .data、不开 `MIGRATE_CREDIT_X10`、不占 8787/8789/8790/5173/8791/8795/8798/8800（自己用空闲端口 + 临时 DATA_DIR，用完只关自己的进程）；R9/R9-6 保护原样保留。

## 一、你自己列的三项（请做完，别再留）
1. **multipart 授权用例**：后端强制勾授权已实测通过（不带 rights 字段、`rights=false` 都返回 400「请先勾选…」，`true` 才 200），但没有用例。用 `app.inject` 手拼 multipart（boundary + 文件段）补三条：缺字段 400、false 400、true 200，放进 `server/test/ui-fix.test.js`。
2. **zip 流式**：`routes/works.js:268-282` 仍是 `readFileSync` + 一整块 Buffer，只加了 500MB 上限（实测 1MB 视频能正常下）。按你的说法「风险高」，那就用**不改 zip 格式的做法**：先 `fs.statSync` 算总大小、设 `Content-Length`，再用 `createReadStream` 逐个文件边读边写 store 条目（本地头里写 CRC 需要先读一遍文件算 CRC32，用流式 CRC 即可，不必整文件进内存）；或者保持上限但把上限降到 200MB。二选一，写进走查记录，并补一条下载用例（文件名含空格/中文、zip 能被 `unzip -t` 通过）。
3. **上传进度百分比 + 16 屏逐句波形截图**：`RightsUpload` 改用 XHR 或 fetch 流拿 `progress`，产品卡显示「上传中 62%」；16 屏波形我在运行实例上已看到（逐句 12 根条，约 60 根），你只需要补一张配音展开后的截图到 `/tmp/ui-check/FIX3/s16.png`。

## 二、终验新发现（都很小）
1. **胶囊小卡按 Esc 不关闭**：走查记录写「Esc 关闭（capture 监听）」，但 `web/src/components/TaskCaps.jsx` 在 1a0b966→174fa2a 之间根本没改，全文没有 Escape / keydown（实测：弹层打开后按 Esc 仍在；点空白处能关）。补 `keydown` 监听（打开时挂、关闭时摘），加 ui-smoke 断言，**并把走查记录里这一句改成实话**。
2. **0 积分时场景卡文字仍是「还没认：点右边按钮认一下」**：`web/src/pages/Library.jsx:192` 靠 `s.recognizeError === 'INSUFFICIENT_CREDITS'` 才写「积分不够，充值后会自动认」，但上传后的 402 是接口直接拒绝，服务端不会写 `recognizeError`，所以永远不命中（实测：toast 对了，卡片文字没变）。让前端在 402 时给该卡设本地标记，或服务端 402 时把 `recognizeError` 写进素材 meta；刷新后也要保持。产品卡同理。
3. **识别 402 的小卡里「你现在有 N 积分」用的是页面缓存余额**（实测写成「20w」而实际是 0）：这个数字要么取接口返回的余额，要么干脆不写数字。
4. **说一句里的 @场景 会把文件名带进客户要求**：`@s1.jpg` 被存进 `settings.extraAll`（「氛围温柔一点 @s1.jpg」），之后会进分段提示词。和第一轮 P0-4 的「不要把文件名写进提示词」冲突。服务端 `revise` 解析后，把 @场景 / @产品 / @人物 的 `@名称` 从要写入 `extraAll` 的文字里剔掉（场景走 `sceneNote`，别的走各自字段）。加用例。

## 三、做完交付
- 本地提交「UI-FIX3」（说明里写清修了什么）；`npm test`、`e2e`、`ui-smoke`、`ui-wording` 全绿，列出新增用例名。
- 走查记录新增「UI-FIX 第三轮」一节，把第二轮里写得不准的两处（Esc、场景卡文字）更正。
- 汇报：一/二每条是否做完；没做的只允许是需要 Wayne 本人的，并写原因。
