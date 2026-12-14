// 红狐数据（RedFox，https://redfox.hk）适配器：服务端直连抖音找对标 + 无水印原片下载（不再需要客户端扫码登录抖音）。
// 只在服务端用；密钥只放在请求头 X-API-KEY 里，绝不写进日志、报错或返回值。
// 接口：优质库 POST /story/api/dyData/searchArticle；广域库 POST /story/api/dy/data/searchWork；
//      无水印下载 POST /story/api/parseWork/videoDownload/douyin（直链约 1 小时过期，拿到就立刻下载转存）。
import { createWriteStream, mkdirSync, rmSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError, ERR } from '@lj/shared';

export const PAGE_SIZE = 20;
export const SEARCH_PATH = { quality: '/story/api/dyData/searchArticle', broad: '/story/api/dy/data/searchWork' };
export const DOWNLOAD_PATH = '/story/api/parseWork/videoDownload/douyin';
const SORT = { general: '_0', latest: '_2', most_liked: '_4' };
const TIME_DAYS = { day: 2, week: 7, half_year: 183 }; // T+1 库：「一天内」放宽到 2 天，免得一条都没有
const DURATION = { under_1m: [0, 60], '1m_5m': [60, 300] };
const MAX_SIDE = 1920;
const MAX_BITRATE = 8e6; // 码率太高（>8Mbps）也压一下，拆解和上传会快很多

const num = (v) => (v === undefined || v === null || v === '' || v === 'None' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const str = (v) => (v === undefined || v === null || v === 'None' ? '' : String(v));

/** 红狐时长：实际返回毫秒（9000 → 9 秒）；小于 1000 的按秒兜底 */
export function toSeconds(v) {
  const n = num(v);
  if (!n || n <= 0) return null;
  return n >= 1000 ? Math.round(n / 100) / 10 : n;
}

/** 图文作品：'61' / 61 / '图文' / 'image' / 带图片列表 */
export function isImagePost(r) {
  const t = str(r?.workType ?? r?.type ?? r?.awemeType ?? r?.aweme_type).trim().toLowerCase();
  if (['61', '68', '150', '图文', 'image', 'images', 'note', 'gallery'].includes(t)) return true;
  if (Array.isArray(r?.imageUrlList) && r.imageUrlList.length) return true;
  return false;
}

/** '2026-09-19 16:00:32'（北京时间）→ unix 秒 */
export function toUnix(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v > 1e12 ? Math.floor(v / 1000) : v;
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0) - 8, +(m[5] || 0), +(m[6] || 0)) / 1000);
}

/** 从作品链接里抠出真实抖音作品 ID */
export function workIdOf(r) {
  const direct = str(r?.workId || r?.awemeId || r?.aweme_id || r?.videoId).match(/\d{8,}/)?.[0];
  if (direct) return direct;
  return str(r?.workUrl || r?.opusUrl || r?.url).match(/(?:video\/|note\/|modal_id=)(\d{8,})/)?.[1] || '';
}

const tagsOf = (text, list) => {
  const fromList = (Array.isArray(list) ? list : []).map((t) => str(t?.name ?? t?.tagName ?? t).replace(/^#/, '').trim()).filter(Boolean);
  const fromText = [...str(text).matchAll(/#([^\s#]+)/g)].map((m) => m[1]);
  return [...new Set([...fromList, ...fromText])].map((t) => '#' + t);
};

/** 红狐一条作品 → 统一平台条目（和客户端 normalizeAweme 输出对齐；图文返回 type:'image'） */
export function mapItem(r) {
  if (!r || typeof r !== 'object') return null;
  const id = workIdOf(r);
  if (!id) return null;
  const content = str(r.content || r.desc || r.title);
  const rawTitle = str(r.title) || content.split(/\r?\n/)[0];
  const title = rawTitle.replace(/#\S+/g, '').trim().slice(0, 120) || rawTitle.slice(0, 120);
  const kws = (Array.isArray(r.commentTopKeywords) ? r.commentTopKeywords : []).map(str).filter(Boolean).slice(0, 20);
  const promo = num(r.isPromotion);
  const item = {
    platform: 'douyin',
    id,
    url: 'https://www.douyin.com/video/' + id,
    shareUrl: str(r.workUrl || r.opusUrl) || null,
    type: isImagePost(r) ? 'image' : 'video',
    title,
    desc: content,
    tags: tagsOf(content, r.tagList),
    author: {
      id: str(r.authorSecUid || r.authorUid || r.authorId),
      uniqueId: str(r.authorUniqueId || r.authorId || r.authorShortId),
      nickname: str(r.accountName || r.authorName),
      avatar: str(r.authorUrl || r.authorAvatarUrl) || null,
      followers: num(r.followerCount),
      link: str(r.authorLink) || null,
      type: str(r.accountType) || null,
    },
    stats: { likes: num(r.likeCount), comments: num(r.commentCount), shares: num(r.shareCount), collects: num(r.collectCount), plays: null, reposts: num(r.repostCount) },
    durationSec: toSeconds(r.duration),
    createTime: toUnix(r.publishTime),
    music: r.audioUrl ? { url: str(r.audioUrl), title: '', author: '', original: false } : null,
    cover: str(r.coverUrl || r.cover) || null,
    isCommerce: promo === null ? null : promo === 1,
    commentKeywords: kws,
    source: 'redfox',
  };
  if (kws.length) item.commentText = '评论区高频词：' + kws.join('、');
  return item;
}

/** 本地时长筛选（AI 的 filter_duration：under_1m / 1m_5m / all） */
export function filterDuration(items, range) {
  const r = DURATION[range];
  if (!r) return items;
  return items.filter((it) => !it.durationSec || (it.durationSec > r[0] && it.durationSec <= r[1]));
}

const ymd = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10); // 北京时间日期

export function makeRedfox(cfg, { fetchImpl = (...a) => fetch(...a), media = null, nowMs = () => Date.now(), tmpRoot = null } = {}) {
  const rf = cfg.redfox || {};
  const baseUrl = String(rf.baseUrl || 'https://redfox.hk').replace(/\/+$/, '');
  const pool = rf.searchPool === 'broad' ? 'broad' : 'quality';
  const sessions = new Map();
  const enabled = cfg.benchmark?.provider === 'redfox' && !!rf.apiKey;

  async function post(path, body, { timeoutMs = 30000 } = {}) {
    if (!rf.apiKey) throw new AppError(ERR.PROVIDER_CONFIG, '红狐数据没有配置密钥（REDFOX_API_KEY）');
    let res;
    try {
      res = await fetchImpl(baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-KEY': rf.apiKey }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) { throw Object.assign(new AppError(ERR.PROVIDER_ERROR, '红狐数据接口连不上：' + (e?.name === 'TimeoutError' ? '超时' : e?.message || e)), { retryable: true }); }
    let j = null;
    try { j = await res.json(); } catch (_) {}
    if (!res.ok || !j || String(j.code) !== '2000') {
      const msg = str(j?.msg || j?.message) || ('HTTP ' + res.status);
      const auth = res.status === 401 || res.status === 403 || /key|密钥|鉴权|认证|余额|欠费/i.test(msg);
      throw Object.assign(new AppError(auth ? ERR.PROVIDER_CONFIG : ERR.PROVIDER_ERROR, '红狐数据接口出错：' + msg), { retryable: !auth });
    }
    return j.data;
  }

  /** 搜一页（offset 从 0 开始，每页 20） */
  async function searchPage(s) {
    const range = s.timeRange && TIME_DAYS[s.timeRange] ? { startDate: ymd(nowMs() - TIME_DAYS[s.timeRange] * 86400e3), endDate: ymd(nowMs()) } : {};
    let data, list;
    if (pool === 'broad') {
      data = await post(SEARCH_PATH.broad, { keyword: s.keyword, pageNum: Math.floor(s.offset / PAGE_SIZE) + 1, pageSize: PAGE_SIZE, ...range });
      list = data?.list || data?.records || [];
    } else {
      data = await post(SEARCH_PATH.quality, { keyword: s.keyword, offset: s.offset, sortType: SORT[s.sort] || '_0', ...range });
      list = data?.list || [];
    }
    const mapped = (Array.isArray(list) ? list : []).map(mapItem).filter(Boolean);
    const videos = mapped.filter((x) => x.type !== 'image');
    let items = filterDuration(videos, s.durationRange);
    if (pool === 'broad' && s.sort === 'most_liked') items = [...items].sort((a, b) => (b.stats.likes || 0) - (a.stats.likes || 0));
    if (pool === 'broad' && s.sort === 'latest') items = [...items].sort((a, b) => (b.createTime || 0) - (a.createTime || 0));
    for (const it of videos) s.cache.set(it.id, it);
    const hasMore = pool === 'broad' ? list.length >= PAGE_SIZE : String(data?.hasMore) === '1' || data?.hasMore === true;
    return { items, filteredImagePosts: mapped.length - videos.length, hasMore, total: num(data?.total) };
  }

  const sess = (sid) => {
    const k = String(sid || 'default');
    if (!sessions.has(k)) sessions.set(k, { keyword: '', offset: 0, sort: 'general', timeRange: 'all', durationRange: 'all', cache: new Map(), hasMore: true, touched: nowMs() });
    const s = sessions.get(k); s.touched = nowMs();
    // 顺手清掉 2 小时没动的会话（进程内状态，不落库）
    if (sessions.size > 50) for (const [kk, v] of sessions) if (nowMs() - v.touched > 2 * 3600e3) sessions.delete(kk);
    return s;
  };

  /** 和 find.js 里 bridge.call 同样的指令集：platform.search / nextPage / sort / filterTime / filterDuration / openDetail / readComments / find.begin / find.end */
  async function call(sessionId, type, p = {}) {
    const s = sess(sessionId);
    switch (type) {
      case 'find.begin': return { accountId: null, nickname: '红狐数据', provider: 'redfox', risk: null };
      case 'find.end': sessions.delete(String(sessionId || 'default')); return { ok: true };
      case 'platform.search': {
        Object.assign(s, { keyword: String(p.keyword || '').trim(), offset: 0, sort: 'general', timeRange: 'all', durationRange: 'all', hasMore: true });
        if (!s.keyword) return { items: [] };
        const r = await searchPage(s);
        s.hasMore = r.hasMore;
        return r;
      }
      case 'platform.nextPage': {
        if (!s.keyword && p.keyword) s.keyword = String(p.keyword).trim(); // 进程重启后接着找：find.js 会把当前词带过来
        if (!s.keyword || s.hasMore === false) return { items: [], hasMore: false };
        s.offset += PAGE_SIZE;
        const r = await searchPage(s);
        s.hasMore = r.hasMore;
        return r;
      }
      case 'platform.sort': {
        if (!SORT[p.mode]) return { ok: false, items: [] };
        s.sort = p.mode; s.offset = 0;
        if (!s.keyword) return { ok: true, items: [] };
        const r = await searchPage(s); s.hasMore = r.hasMore; return { ok: true, ...r };
      }
      case 'platform.filterTime': {
        if (!(p.range in TIME_DAYS) && p.range !== 'all') return { ok: false, items: [] };
        s.timeRange = p.range; s.offset = 0;
        if (!s.keyword) return { ok: true, items: [] };
        const r = await searchPage(s); s.hasMore = r.hasMore; return { ok: true, ...r };
      }
      case 'platform.filterDuration': {
        if (!(p.range in DURATION) && p.range !== 'all') return { ok: false, items: [] };
        s.durationRange = p.range;
        // 不重新花钱搜：在已经拿到的结果里按时长筛
        return { ok: true, items: filterDuration([...s.cache.values()], p.range) };
      }
      case 'platform.openDetail': {
        const it = s.cache.get(String(p.id));
        return it ? { ...it, detailRead: true } : { id: String(p.id), platform: 'douyin', detailRead: true };
      }
      case 'platform.readComments': {
        const it = s.cache.get(String(p.id));
        const kws = it?.commentKeywords || [];
        return { id: String(p.id), commentsRead: true, commentKeywords: kws, commentText: kws.length ? '评论区高频词：' + kws.join('、') : '' };
      }
      default: throw new AppError(ERR.BAD_INPUT, '红狐通道不支持的指令：' + type);
    }
  }

  /** 解析无水印直链（先用作品自带链接，失败再换另一种链接写法重试一次） */
  async function resolveDownload(item) {
    const id = String(item?.id || '').match(/\d{8,}/)?.[0];
    const urls = [...new Set([item?.shareText, item?.shareUrl, item?.url, id ? 'https://www.douyin.com/video/' + id : null, id ? 'https://www.iesdouyin.com/share/video/' + id : null].filter((u) => typeof u === 'string' && u.trim()))];
    if (!urls.length) throw new AppError(ERR.BAD_INPUT, '这条对标没有可用的抖音链接');
    let last;
    for (const url of urls.slice(0, 2)) {
      try {
        const d = await post(DOWNLOAD_PATH, { url }, { timeoutMs: 45000 });
        const res = Array.isArray(d?.resources) ? d.resources : [];
        const videoUrl = str(d?.videoUrl) || str(res.find((x) => str(x?.type) === 'video')?.downloadUrl);
        if (!videoUrl) { last = new AppError(ERR.PROVIDER_ERROR, '红狐没有返回视频地址（可能是图文作品）'); continue; }
        return { videoUrl, cover: str(d?.cover) || str(res[0]?.coverUrl) || null, title: str(d?.title), desc: str(d?.desc) };
      } catch (e) { last = e; if (e.code === ERR.PROVIDER_CONFIG) break; }
    }
    throw last;
  }

  async function fetchToFile(url, file, { timeoutMs = 10 * 60e3 } = {}) {
    const r = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.douyin.com/' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok || !r.body) throw new AppError(ERR.PROVIDER_ERROR, '原视频下载失败：HTTP ' + r.status);
    await pipeline(typeof r.body.getReader === 'function' ? Readable.fromWeb(r.body) : r.body, createWriteStream(file));
    return statSync(file).size;
  }

  /** 需要转码吗：宽或高 > 1920、HEVC/H.265、码率偏高 */
  const needTranscode = (m) => !!m && ((m.width || 0) > MAX_SIDE || (m.height || 0) > MAX_SIDE || /hevc|h265|h\.265/i.test(m.codec || '') || (m.bitrate || 0) > MAX_BITRATE);

  async function getMedia() { return media || (await import('@lj/media')); }

  /** 转成 1080p H.264 MP4（AAC、+faststart）；没 ffmpeg 或失败返回 null（用原文件） */
  async function transcode(src, out, meta) {
    const m = await getMedia();
    const landscape = (meta.width || 0) >= (meta.height || 0);
    const scale = landscape ? "scale='min(1920,iw)':-2" : "scale=-2:'min(1920,ih)'";
    try {
      await m.ffmpeg(['-i', src, '-map', '0:v:0', '-map', '0:a:0?', '-vf', scale + ',format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-maxrate', '6M', '-bufsize', '12M', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out], { timeoutMs: 20 * 60e3 });
      return existsSync(out) && statSync(out).size > 0 ? out : null;
    } catch (_) { return null; }
  }

  /**
   * 下载无水印原片 → （必要时）转 1080p H.264 → 抽/下封面 → 上传 source.mp4 / cover.jpg 到 storage → 清临时文件。
   * 返回和客户端 media.download 一样的结构：{ key, coverKey, item, bytes, transcoded, meta }
   */
  async function downloadToStorage(item, prefix, storage, { onProgress } = {}) {
    const dir = join(tmpRoot || tmpdir(), 'redfox-' + randomUUID().slice(0, 8));
    mkdirSync(dir, { recursive: true });
    try {
      onProgress?.({ text: '正在存原视频', ratio: 0.1 });
      const d = await resolveDownload(item);
      const raw = join(dir, 'raw.mp4');
      const bytes = await fetchToFile(d.videoUrl, raw);
      onProgress?.({ text: '正在整理原视频', ratio: 0.5 });
      const m = await getMedia();
      let meta = null;
      try { meta = await m.probe(raw); } catch (_) {}
      let file = raw, transcoded = false;
      if (needTranscode(meta)) {
        const out = await transcode(raw, join(dir, 'source.mp4'), meta);
        if (out) { file = out; transcoded = true; try { meta = await m.probe(out); } catch (_) {} }
      }
      const key = prefix + '/source.mp4';
      await storage.put(key, file, { contentType: 'video/mp4' });
      // 封面：优先红狐给的封面图，拿不到就从视频里抽一帧
      let coverKey = null;
      const coverFile = join(dir, 'cover.jpg');
      let haveCover = false;
      const coverUrl = d.cover || item?.cover;
      if (coverUrl) { try { haveCover = (await fetchToFile(coverUrl, coverFile, { timeoutMs: 60e3 })) > 0; } catch (_) {} }
      if (!haveCover) { try { await m.extractFrame(file, Math.min(0.5, Math.max(0, (meta?.duration || 1) / 4)), coverFile, { width: 720 }); haveCover = existsSync(coverFile); } catch (_) {} }
      if (haveCover) { try { await storage.put(prefix + '/cover.jpg', coverFile, { contentType: 'image/jpeg' }); coverKey = prefix + '/cover.jpg'; } catch (_) {} }
      onProgress?.({ text: '原视频已经存好', ratio: 1 });
      const patch = {};
      if (d.cover && !item?.cover) patch.cover = d.cover;
      if (d.title && (!item?.title || item?.manual)) patch.title = d.title.replace(/#\S+/g, '').trim().slice(0, 120) || d.title.slice(0, 120);
      if (meta?.duration && !item?.durationSec) patch.durationSec = Math.round(meta.duration * 10) / 10;
      return { key, coverKey, item: patch, bytes: statSync(file).size || bytes, transcoded, meta: meta ? { width: meta.width, height: meta.height, codec: meta.codec, duration: meta.duration } : null };
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
  }

  return { name: 'redfox', enabled, pool, call, searchPage, resolveDownload, downloadToStorage, needTranscode, _sessions: sessions };
}
