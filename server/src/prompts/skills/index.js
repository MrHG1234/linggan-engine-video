// 视频提示词优化 skill：发给视频模型之前，先把「草稿提示词 + 对应引擎的 skill 全文」交给 LLM 优化一遍（D83）。
//   - seedance-prompt-optimizer.md：infinite-canvas/web/public/skills/seedance-prompt-optimizer（sd25-pe），Seedance 2.5 用
//   - wan3-prompt-optimizer.md：zihao.skill（万相 3.0 提示词优化器），HappyWan 与万相 3.0 同一形态，HappyWan 用
// 原文照搬，不要手改；上游 skill 更新时整份替换文件即可。
import { readFileSync } from 'node:fs';

export const VIDEO_PROMPT_SKILLS = {
  'seedance-prompt-optimizer': { file: 'seedance-prompt-optimizer.md', title: 'Seedance 2.5 Prompt Optimizer（sd25-pe）' },
  'wan3-prompt-optimizer': { file: 'wan3-prompt-optimizer.md', title: '万相3.0 视频提示词优化（wan3-prompt-optimizer）' },
};

const cache = new Map();
/** 读 skill 全文（进程内缓存）；名字不认识返回 null */
export function loadSkill(name) {
  const meta = VIDEO_PROMPT_SKILLS[name];
  if (!meta) return null;
  if (!cache.has(name)) cache.set(name, readFileSync(new URL(`./${meta.file}`, import.meta.url), 'utf8'));
  return { name, title: meta.title, text: cache.get(name) };
}
