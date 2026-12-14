// 合成的抖音接口样本（结构按抖音网页版公开接口：aweme/v1/web/search/item、aweme/detail、comment/list）。
// 用于 mock 浏览器与适配器测试。真实录制样本放在 client/test/fixtures/douyin/recorded/（Mac 实测时生成）。
import { createHash } from 'node:crypto';

const h = (s) => parseInt(createHash('md5').update(String(s)).digest('hex').slice(0, 8), 16);
const TITLES = [
  '{k}到底怎么挑？三秒教你看出好坏', '戴了三年的{k}，说说真实感受', '{k}上手对比，差别一眼就看出来', '姐妹们别再乱买{k}了！', '{k}这样戴，显白又显气质',
  '第一次买{k}一定要看这条', '{k}开箱｜比想象中还好看', '妈妈收到这个{k}高兴坏了', '{k}避坑指南，看完少花冤枉钱', '通勤也能戴的{k}合集',
];

export function synthAweme(keyword, i, { page = 0, sort = 'general' } = {}) {
  const seed = h(`${keyword}|${page}|${i}|${sort}`);
  const id = String(7300000000000000000n + BigInt(seed) * 1000n + BigInt(i));
  const isImage = (seed % 10) === 7;
  const likes = sort === 'most_liked' ? 80000 - (page * 10 + i) * 3700 + (seed % 900) : 300 + (seed % 60000);
  const dur = 8000 + (seed % 52000);
  return {
    aweme_id: id,
    aweme_type: isImage ? 68 : 0,
    desc: `${TITLES[(seed >>> 3) % TITLES.length].replace('{k}', keyword)} #${keyword} #好物分享`,
    create_time: 1760000000 + (seed % 9000000),
    author: { uid: String(seed), sec_uid: `MS4wLjABAAAA${seed.toString(36)}`, nickname: ['小鹿爱分享', '玉见美好', '阿珍的饰品店', '每天一件好物', '老周说珠宝'][seed % 5], avatar_thumb: { url_list: [`https://p3.douyinpic.com/aweme/100x100/${seed}.jpeg`] }, follower_count: 1000 + (seed % 500000) },
    statistics: { digg_count: Math.max(120, likes), comment_count: 20 + (seed % 3000), share_count: 10 + (seed % 2000), collect_count: 30 + (seed % 9000), play_count: 0 },
    video: {
      duration: dur, play_addr: { url_list: [`https://v26-web.douyinvod.com/mock/${id}.mp4`], width: 1080, height: 1920 },
      bit_rate: [{ bit_rate: 1800000, play_addr: { url_list: [`https://v26-web.douyinvod.com/mock/${id}.mp4`] } }],
      cover: { url_list: [`https://p3-pc-sign.douyinpic.com/mock/${id}.jpeg`] }, origin_cover: { url_list: [`https://p3-pc-sign.douyinpic.com/mock/${id}~origin.jpeg`] },
    },
    music: { title: ['温柔的晚风', '@阿珍的饰品店创作的原声', '日落大道', '小幸运'][seed % 4], author: '音乐人', is_original: seed % 4 === 1 },
    text_extra: [{ hashtag_name: keyword }, { hashtag_name: '好物分享' }],
    ...(isImage ? { images: [{ url_list: ['https://p3/mock.jpeg'] }] } : {}),
  };
}

export function searchBody(keyword, page = 0, sort = 'general', size = 10) {
  return { status_code: 0, has_more: page < 5 ? 1 : 0, cursor: (page + 1) * size, data: Array.from({ length: size }, (_, i) => ({ type: 1, aweme_info: synthAweme(keyword, i, { page, sort }) })) };
}
export function detailBody(aweme) { return { status_code: 0, aweme_detail: aweme }; }
export function commentsBody(id) {
  const seed = h(id);
  const pool = ['求链接！', '这个多少钱呀', '圈口多大的', '好好看，想要同款', '主播皮肤好白', '已下单', '扣1', '哪里买的', '戴上显气质', '颜色好正'];
  return { status_code: 0, comments: Array.from({ length: 12 }, (_, i) => ({ cid: `${id}${i}`, text: pool[(seed + i * 3) % pool.length], digg_count: (seed >> i) % 500, reply_comment_total: i % 4, user: { nickname: `用户${(seed + i) % 9999}` } })) };
}

/** 合成样本视频的镜头脚本（按条目 id 决定，便于 mock 下载） */
export function scenesFor(id, durationSec = 14) {
  const seed = h(id);
  const n = 4 + (seed % 3);
  const palette = ['0x1E3A8A', '0xD97706', '0x065F46', '0x9D174D', '0xF5F5F4', '0x4C1D95', '0x0F766E'];
  const lines = ['你是不是也挑不到合适的', '先看上手效果', '近看细节', '再看光泽', '日常怎么搭', '喜欢就关注我'];
  const total = Math.min(Math.max(durationSec, 8), 24);
  const each = total / n;
  return Array.from({ length: n }, (_, i) => ({ dur: Math.round(each * 10) / 10, color: palette[(seed + i) % palette.length], text: lines[i % lines.length], face: i % 2 === 0, product: i % 3 !== 2 ? '0x22C55E' : null }));
}
