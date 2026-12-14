export function count(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '-';
  if (n >= 1e8) return (n / 1e8).toFixed(1).replace(/\.0$/, '') + '亿';
  if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + 'w';
  return String(n);
}
export const secs = (s) => (s === null || s === undefined ? '-' : s >= 60 ? `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}` : `${Math.round(s * 10) / 10}s`);
export function ago(ts) {
  if (!ts) return '';
  const d = (Date.now() - ts) / 1000;
  if (d < 60) return '刚刚';
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  if (d < 86400 * 7) return `${Math.floor(d / 86400)} 天前`;
  return new Date(ts).toLocaleDateString('zh-CN');
}
export const time = (ts) => (ts ? new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
export const pct = (x) => `${Math.round((x || 0) * 100)}`;
export const scoreClass = (s) => (s >= 0.75 ? 'good' : s >= 0.55 ? 'mid' : 'bad');
export const credits = (n) => `${Math.ceil(Number(n) || 0).toLocaleString('zh-CN')} 积分`;
/** 好不好替换（0~1）→ 客户看得懂的说法 */
export const swapText = (s) => (s == null ? null : s >= 0.75 ? { tone: 'success', text: '很好替换' } : s >= 0.55 ? { tone: 'brand', text: '较好替换' } : s >= 0.4 ? { tone: 'warning', text: '替换有难度' } : { tone: 'danger', text: '难替换' });
export const JOB_STATUS = { queued: '排队中', running: '进行中', waiting: '等待你处理', succeeded: '已完成', failed: '没完成', cancelled: '已取消' };
/** 仅运营后台使用（客户界面只显示积分） */
export const yuan = (y) => `¥${(Number(y) || 0).toFixed(2)}`;

/** 秒 → m:ss（时间轴、试听时长用） */
export const mmss = (s) => {
  const n = Math.max(0, Math.round(Number(s) || 0));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
};
/** 起止秒 → 0:00–0:04（段的时间范围） */
export const rangeText = (a, b) => `${mmss(a)}–${mmss(b)}`;
