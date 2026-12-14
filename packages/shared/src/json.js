// 容错 JSON 解析（来自灵感引擎 openai.js parseJson，增强：去代码块、截取最外层对象/数组、修复常见尾逗号/中文引号）
export function parseJson(text) {
  if (text && typeof text === 'object') return text;
  let t = String(text ?? '').trim();
  if (!t) throw new Error('模型返回为空');
  t = t.replace(/^﻿/, '');
  // 去掉思考过程标签（部分推理模型会输出 <think>…</think>）
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fence = t.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  const attempts = [t];
  const objStart = t.indexOf('{'), objEnd = t.lastIndexOf('}');
  const arrStart = t.indexOf('['), arrEnd = t.lastIndexOf(']');
  if (objStart !== -1 && objEnd > objStart && (arrStart === -1 || objStart < arrStart)) attempts.push(t.slice(objStart, objEnd + 1));
  if (arrStart !== -1 && arrEnd > arrStart) attempts.push(t.slice(arrStart, arrEnd + 1));
  if (objStart !== -1 && objEnd > objStart) attempts.push(t.slice(objStart, objEnd + 1));
  for (const a of attempts) {
    try { return JSON.parse(a); } catch (_) {}
    try { return JSON.parse(repair(a)); } catch (_) {}
  }
  const err = new Error('模型返回内容不是合法 JSON：' + t.slice(0, 200));
  err.code = 'BAD_JSON';
  throw err;
}

function repair(s) {
  return s
    .replace(/[“”]/g, '"')
    .replace(/,\s*([}\]])/g, '$1')            // 尾逗号
    .replace(/([{,]\s*)'([^']+?)'\s*:/g, '$1"$2":') // 单引号键
    .replace(/:\s*'([^']*?)'(\s*[,}])/g, ': "$1"$2'); // 单引号值
}

// 取数组字段的安全方法
export const arr = (v) => (Array.isArray(v) ? v : []);
export const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
export const clamp01 = (v, d = 0) => Math.max(0, Math.min(1, num(v, d)));
export const str = (v, d = '') => (v === null || v === undefined ? d : String(v));
