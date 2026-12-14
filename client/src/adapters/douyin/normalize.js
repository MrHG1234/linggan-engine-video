// 抖音 aweme JSON → 统一平台条目（见 ARCHITECTURE §6.1）。纯函数，用录制/合成样本测试。
const first = (o) => (Array.isArray(o?.url_list) ? o.url_list[0] : null) || null;
const n = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

export function normalizeAweme(a) {
  if (!a || !a.aweme_id) return null;
  const isImage = a.aweme_type === 68 || a.aweme_type === 150 || (Array.isArray(a.images) && a.images.length > 0);
  const v = a.video || {};
  const best = Array.isArray(v.bit_rate) && v.bit_rate.length ? [...v.bit_rate].sort((x, y) => (y.bit_rate || 0) - (x.bit_rate || 0))[0] : null;
  const st = a.statistics || {};
  const durMs = n(v.duration) ?? n(a.duration);
  const tags = (a.text_extra || []).map((t) => t.hashtag_name).filter(Boolean).map((t) => `#${t}`);
  return {
    platform: 'douyin',
    id: String(a.aweme_id),
    url: `https://www.douyin.com/video/${a.aweme_id}`,
    type: isImage ? 'image' : 'video',
    title: String(a.desc || '').replace(/#\S+/g, '').trim().slice(0, 120) || String(a.desc || '').slice(0, 120),
    desc: a.desc || '',
    tags,
    author: { id: a.author?.sec_uid || a.author?.uid || '', nickname: a.author?.nickname || '', avatar: first(a.author?.avatar_thumb), followers: n(a.author?.follower_count) },
    stats: { likes: n(st.digg_count), comments: n(st.comment_count), shares: n(st.share_count), collects: n(st.collect_count), plays: n(st.play_count) || null },
    durationSec: durMs ? Math.round(durMs / 100) / 10 : null,
    createTime: n(a.create_time),
    music: a.music ? { title: a.music.title || '', author: a.music.author || a.music.owner_nickname || '', original: !!(a.music.is_original || a.music.is_original_sound) } : null,
    cover: first(v.origin_cover) || first(v.cover) || first(v.dynamic_cover) || null,
    video: isImage ? null : { playUrl: first(best?.play_addr) || first(v.play_addr) || null, width: n(v.play_addr?.width || v.width), height: n(v.play_addr?.height || v.height), bitrate: n(best?.bit_rate) },
  };
}

/** 从搜索接口响应里取出 aweme 列表（兼容 search/item 与 general/search/single 两种结构） */
export function awemesFromSearch(body) {
  const data = Array.isArray(body?.data) ? body.data : [];
  const out = [];
  for (const d of data) {
    if (d?.aweme_info) out.push(d.aweme_info);
    else if (Array.isArray(d?.aweme_mix_info?.mix_items)) out.push(...d.aweme_mix_info.mix_items);
    else if (d?.aweme_id) out.push(d);
  }
  return out;
}

export function commentsFromBody(body) {
  return (body?.comments || []).map((c) => ({ text: c.text || '', likes: n(c.digg_count) || 0, user: c.user?.nickname || '', replies: n(c.reply_comment_total) || 0 }));
}

/** 评论区信号摘要：优先高赞评论，并标记「求链接/问价/扣1」类需求信号 */
export function commentSignal(comments) {
  const intents = /链接|哪里买|多少钱|价格|求|怎么买|同款|扣1|扣 1|私信|想要|入手|圈口|尺寸/;
  const top = [...comments].sort((a, b) => b.likes - a.likes).slice(0, 12);
  const hits = comments.filter((c) => intents.test(c.text)).length;
  return { text: top.map((c) => c.text).join(' | ').slice(0, 600), intentCount: hits, total: comments.length };
}
