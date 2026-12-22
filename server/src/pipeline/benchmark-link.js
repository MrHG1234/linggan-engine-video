// 抖音链接解析（手动添加对标 / 粘贴链接自动识别共用）。
// 只认能明确拿到作品 ID 的链接：/video/<15-20位数字>、modal_id=<数字>；红狐通道开着时再认 v.douyin.com 短链。
import { AppError, ERR } from '@lj/shared';

/** v.douyin.com 短链接 → 跟一次跳转拿到作品 ID（拿不到返回 undefined，由调用方报错） */
export async function resolveDouyinShortLink(url, fetchImpl = fetch) {
  try {
    let cur = url;
    for (let i = 0; i < 4; i++) {
      const r = await fetchImpl(cur, { method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }, signal: AbortSignal.timeout(8000) });
      const loc = r.headers?.get?.('location') || '';
      const id = String(loc || r.url || '').match(/(?:video\/|note\/|modal_id=)(\d{15,20})/)?.[1];
      if (id) return id;
      if (!loc) return undefined;
      cur = new URL(loc, cur).toString();
    }
  } catch (_) {}
  return undefined;
}

/**
 * 把客户粘贴的链接/分享口令解析成抖音作品信息。
 * 能认出作品 ID 就返回 { id, url, shareUrl? }；认不出抛 BAD_INPUT（给客户看得懂的提示）。
 * 短链要走一次服务端跳转，只在红狐通道开着时做（mock / 没开红狐时不联网）。
 * @returns {Promise<{ id: string, url: string, shareUrl?: string }>}
 */
export async function parseDouyinLink(S, rawUrl, { fetchImpl = fetch } = {}) {
  const url = String(rawUrl || '');
  let id = url.match(/(?:video\/|modal_id=)(\d{15,20})/)?.[1];
  // 红狐通道开着：分享口令 / v.douyin.com 短链接也认（服务端跟一次跳转拿到作品 ID，不花钱）
  const share = url.match(/https?:\/\/v\.douyin\.com\/[A-Za-z0-9_-]+\/?/)?.[0];
  if (!id && share && S.useRedfox?.('douyin')) id = await resolveDouyinShortLink(share, fetchImpl);
  if (!id) {
    throw new AppError(ERR.BAD_INPUT, share
      ? '这条短链接没能解析出视频，请先在浏览器里打开后复制地址栏的完整链接（包含 /video/ 数字 ID）'
      : '请粘贴抖音视频的完整链接（包含 /video/ 数字 ID），短链接请先在浏览器打开后复制地址栏');
  }
  return { id, url: `https://www.douyin.com/video/${id}`, ...(share ? { shareUrl: share } : {}) };
}
