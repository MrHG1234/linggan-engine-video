// 界面用词铁律（老板决策 §七 + 补充说明 2 §0.2）：前端只出现客户能看懂、且不能反推实现方式的词。
// 扫描 web/src 里所有「给人看的文字」（字符串字面量 + JSX 文本），运营后台（Admin.jsx，仅管理员可见）除外。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrub, customerError } from '../src/customer-text.js';

const ROOT = fileURLToPath(new URL('../../web/src', import.meta.url));
// 路径比较统一用正斜杠：Windows 上 relative() 给的是反斜杠，直接比 'pages/Admin.jsx' 会漏掉排除项
const EXCLUDE = ['pages/Admin.jsx'];
export const BANNED = [
  '复刻', '去重', '洗稿', '模型', '成本', '服务商', '火山', '方舟', 'Seedance', 'Seedream', 'Kling', '可灵', '通义', 'Qwen', '豆包', 'Paraformer', 'MediaKit',
  '打码', '令牌', '权益包', '人像库', '入库', '活体', 'token', 'Token', 'API', 'ffmpeg', 'asset://', 'AIGC', 'prompt', 'Prompt', '提示词', '候选', '末帧', '接力', '质检', '修改合同', '改动力度', 'LLM', '视觉AI',
  // 补充说明 2 §0.2：分数、阈值/及格线、自检/质检、成本、报价、去重、拆解、关键词/搜索词、打码都不对客户说
  '分数', '阈值', '及格', '自检', '报价', '预估', '预计需要', '拆解', '关键词', '搜索词', '定妆图', '服务费', '模型',
  // 2026-12-08 拍板 P5：每段直接出成片画面，客户界面不再出现「小样」
  '小样',
  // 2026-12-17 变装视频：客户只看到「第 N 套 / 穿哪件 / 普通衣服」，不说分组算法
  '聚类', '置信度', '把握',
];

function files(dir) {
  return readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : /\.(jsx?|html)$/.test(f) ? [p] : []; });
}
/** 取出给人看的文字：字符串字面量、模板字符串、JSX 文本（去掉注释、import 路径、className 等） */
export function humanTexts(src) {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  const out = [];
  for (const m of code.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) out.push(m[1] ?? m[2] ?? m[3]);
  for (const m of code.matchAll(/[>}]([^<>{}]*[一-龥][^<>{}]*)[<{]/g)) out.push(m[1]);
  return out.filter((t) => !/^\/(api|files)\//.test(t)).filter((t) => /[一-龥]/.test(t) || /Seedance|Kling|token|API|AIGC|ffmpeg|asset:\/\//.test(t));
}

test('前端文案不出现实现细节和矛盾表述', () => {
  const bad = [];
  for (const f of files(ROOT)) {
    const rel = relative(ROOT, f).replace(/\\/g, '/');
    if (EXCLUDE.includes(rel)) continue;
    for (const t of humanTexts(readFileSync(f, 'utf8'))) for (const w of BANNED) if (t.includes(w)) bad.push(`${rel}：「${w}」 in 「${t.slice(0, 60)}」`);
  }
  assert.deepEqual(bad, [], `以下界面文字需要换成客户能懂的说法：\n${bad.join('\n')}`);
});

test('服务端给客户的文案会过滤实现细节', () => {
  assert.equal(scrub('段 1 候选 1 已提交 Seedance 2.5'), '段 1 候选 1 已提交 AI');
  assert.ok(!/打码|PrivacyInformation/.test(scrub('参考视频含真人脸被拒收（PrivacyInformation），按眼部黑条打码后重试')));
  assert.ok(!/火山|权益包/.test(scrub('开通火山「高级创作权益包」后可稳定使用')));
  assert.equal(customerError('PROVIDER_ERROR', 'Seedance 生成失败：HTTP 502'), '生成服务有点忙，系统会自动重试');
  assert.match(customerError(null, 'fetch failed ECONNRESET'), /网络或系统问题/);
});
