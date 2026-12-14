// 平台条目（normalize 输出）的校验与工具
export const PLATFORMS = {
  douyin: { name: '抖音', status: 'ready' },
  kuaishou: { name: '快手', status: 'planned' },
  channels: { name: '视频号', status: 'planned' },
  bilibili: { name: 'B站', status: 'planned' },
  xiaohongshu: { name: '小红书视频', status: 'planned' },
};

export function validateItem(it) {
  const errs = [];
  if (!it || typeof it !== 'object') return ['不是对象'];
  for (const k of ['platform', 'id', 'url', 'type']) if (!it[k]) errs.push(`缺少 ${k}`);
  if (it.type && !['video', 'image'].includes(it.type)) errs.push('type 必须是 video|image');
  if (!it.stats || typeof it.stats !== 'object') errs.push('缺少 stats');
  return errs;
}

export function formatCount(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '-';
  if (n >= 1e8) return (n / 1e8).toFixed(1).replace(/\.0$/, '') + '亿';
  if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}

/** 「1.2万」「3000+」「2.3w」→ 数字 */
export function parseCount(s) {
  if (typeof s === 'number') return s;
  if (s === null || s === undefined) return null;
  const t = String(s).trim().replace(/[,+＋\s]/g, '');
  if (!t) return null;
  const m = t.match(/^(\d+(?:\.\d+)?)(万|w|W|亿|k|K)?$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const mul = { 万: 1e4, w: 1e4, W: 1e4, 亿: 1e8, k: 1e3, K: 1e3 }[m[2]] || 1;
  return Math.round(n * mul);
}

/** 从 brief 解析点赞偏好（沿用灵感引擎 parseLikeThreshold 的口径，只认点赞语境） */
export function parseLikeThreshold(brief) {
  if (!brief) return 0;
  const t = String(brief);
  let m = t.match(/(?:点赞|赞数|破)\s*(\d{3,7})\s*(?:\+|以上|赞)?/);
  if (m) return parseInt(m[1], 10);
  m = t.match(/(\d{3,7})\s*\+?\s*(?:个赞|赞|点赞)/);
  if (m) return parseInt(m[1], 10);
  m = t.match(/(?:赞|破)\s*(\d+(?:\.\d+)?)\s*([千万])|(\d+(?:\.\d+)?)\s*([千万])\s*赞/);
  if (m) { const n = parseFloat(m[1] || m[3]); return Math.round(n * ((m[2] || m[4]) === '万' ? 10000 : 1000)); }
  const map = [['十万赞', 100000], ['上万', 10000], ['万赞', 10000], ['破万', 10000], ['大几千', 3000], ['几千赞', 3000], ['千赞', 1000], ['破千', 1000], ['上千', 1000]];
  for (const [k, v] of map) if (t.includes(k)) return v;
  return 0;
}
