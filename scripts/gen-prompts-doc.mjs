// 从 server/src/prompts/index.js 生成 docs/PROMPTS.md（文档与代码同源）。用法：node scripts/gen-prompts-doc.mjs
import { writeFileSync } from 'node:fs';
import { PROMPTS, BASE_PROMPT } from '../server/src/prompts/index.js';

const sample = {
  industry: '珠宝玉石', goal: '自然流', brief: '和田玉手镯，30-45 岁女性', keywords: ['和田玉手镯', '玉镯推荐', '手镯分享'],
  candidates: [{ id: '7301', title: '示例候选', stats: { likes: 12000, comments: 300, collects: 900, shares: 120 }, durationSec: 18 }],
  picks: [{ title: '示例对标', stats: { likes: 12000 }, durationSec: 18, reason: '示例理由' }],
  shot: { index: 0, start: 0, end: 2.4, duration: 2.4 }, speech: '示例口播', productHint: '玉手镯',
  item: { title: '示例对标', stats: {}, durationSec: 18 }, shots: [], transcript: [],
  productName: '和田玉手镯', immutable: { color: '白色', material: '和田玉' }, segments: [], hasPerson: true,
  sellingPoints: '温润细腻、圈口 56-60', sentences: [{ start: 0, end: 2, text: '示例原句' }], analysis: {},
  original: '示例原句', current: '示例当前句', instruction: '更口语', durationSec: 2,
};
const out = [`# 提示词（改编自灵感引擎）

> 本文件由 \`node scripts/gen-prompts-doc.mjs\` 从 \`server/src/prompts/index.js\` 自动生成，**请改代码，不要手改本文件**。
> 每条提示词标注了对应灵感引擎（\`/Users/wayne/WorkBuddy/灵感引擎/国产模型开发版\`）的哪段代码/文档。
> 下文展示的是用示例参数渲染后的完整文本（示例：珠宝玉石 / 自然流 / 和田玉手镯）。动态部分（\${...}）以示例值呈现。

## 改编总原则

| 灵感引擎（图文） | 本项目（短视频） |
|---|---|
| 小红书笔记、图文完整可读 | 抖音视频：前 3 秒钩子、好替换（单人出镜、产品清晰、口播为主、≤60 秒、镜头不碎）、完播结构、时长合适、镜头干净 |
| 评审阶段剔除视频 | **保留视频、剔除图文** |
| 每页「修改合同」+ 图生图 edit_prompt | 每段「修改合同」+ 视频编辑 edit_prompt（Seedance / Kling） |
| 封面/图内/标题/正文逐句换表达 | 口播逐句换表达 + 时长对齐 + 洗稿检测 |
| 质检：张数、换说法、硬性还原、文字干净、画面完整、系列统一 | 质检：产品不可变属性、人脸一致、打码黑条、原产品残影、畸形闪烁 |
| 关键词：每条路线至少 1 个泛化词 | 固定 3 词；自然流 2 泛化 1 精准（代码硬校验） |

## P0 通用底座

出处：\`src/db.js\` BASE_PROMPT + \`策略模板-通用版-待审.md\`「一、通用底座」

\`\`\`text
${BASE_PROMPT}
\`\`\`
`];
let i = 1;
for (const [id, p] of Object.entries(PROMPTS)) {
  const r = p.build(sample);
  out.push(`## P${i++} ${p.title}  \`${id}\`

- **对应灵感引擎**：${p.source}
- **模型**：${p.model}
`);
  if (r.system) out.push('**system**\n\n```text\n' + r.system + '\n```\n');
  if (r.user) out.push('**user**\n\n```text\n' + r.user + '\n```\n');
  if (r.prompt) out.push('**prompt**\n\n```text\n' + r.prompt + '\n```\n');
  if (p.state) out.push('**每轮 user（状态摘要）**\n\n```text\n' + p.state({ candidates: sample.candidates, usedKeywords: ['和田玉手镯'], page: 1, maxPage: 4, roundsLeft: 20, readCount: 2, maxRead: 12, hint: '', userReply: '', maxKeywords: 10 }) + '\n```\n');
}
writeFileSync(new URL('../docs/PROMPTS.md', import.meta.url), out.join('\n'));
console.log('docs/PROMPTS.md 已生成');
