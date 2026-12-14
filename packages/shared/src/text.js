// 文本工具：字符 bigram 相似度（用于「洗稿检测」）、字数统计、敏感词
export function normalizeZh(s) {
  return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

function bigrams(s) {
  const t = normalizeZh(s);
  if (t.length < 2) return t ? [t] : [];
  const out = [];
  for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2));
  return out;
}

/** Dice 系数（0~1），1 表示字面完全一致 */
export function similarity(a, b) {
  const A = bigrams(a), B = bigrams(b);
  if (!A.length || !B.length) return 0;
  const m = new Map();
  for (const x of A) m.set(x, (m.get(x) || 0) + 1);
  let inter = 0;
  for (const x of B) { const c = m.get(x); if (c) { inter++; m.set(x, c - 1); } }
  return (2 * inter) / (A.length + B.length);
}

/** 最长公共子串长度（检测是否原封不动保留了原句的独特说法） */
export function longestCommonSubstring(a, b) {
  const s = normalizeZh(a), t = normalizeZh(b);
  if (!s || !t) return 0;
  let best = 0;
  const dp = new Array(t.length + 1).fill(0);
  for (let i = 1; i <= s.length; i++) {
    let prev = 0;
    for (let j = 1; j <= t.length; j++) {
      const tmp = dp[j];
      dp[j] = s[i - 1] === t[j - 1] ? prev + 1 : 0;
      if (dp[j] > best) best = dp[j];
      prev = tmp;
    }
  }
  return best;
}

export const zhLength = (s) => normalizeZh(s).length;

// 广告法常见禁用词（极限词）——审核钩子与口播检查共用
export const AD_LAW_WORDS = ['最好', '最佳', '最强', '最低价', '最便宜', '第一', '首个', '首选', '顶级', '极致', '国家级', '世界级', '全网最', '绝对', '100%', '百分百', '万能', '永久', '史无前例', '独一无二', '药用', '治疗', '根治', '包治'];

export function findTaboo(text, extra = []) {
  const t = String(text || '');
  return [...AD_LAW_WORDS, ...extra].filter((w) => w && t.includes(w));
}

/** 按中文标点把一段话切成句 */
export function splitSentences(text) {
  return String(text || '').split(/(?<=[。！？!?；;\n])/).map((s) => s.trim()).filter(Boolean);
}
