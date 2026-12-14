// 抖音 aweme → 统一条目：用 fixtures 里的合成样本测 normalize.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeAweme, awemesFromSearch, commentsFromBody, commentSignal } from '../src/adapters/douyin/normalize.js';
import { searchBody, synthAweme } from '../src/adapters/mock/fixtures.js';

const body = JSON.parse(readFileSync(new URL('./fixtures/douyin/search-item.synthetic.json', import.meta.url), 'utf8'));
const byId = () => Object.fromEntries(awemesFromSearch(body).map((a) => [a.aweme_id, normalizeAweme(a)]));

test('awemesFromSearch：兼容 aweme_info / mix_items，跳过无 aweme 的卡片', () => {
  const ids = awemesFromSearch(body).map((a) => a.aweme_id);
  assert.deepEqual(ids, ['7300000000000000001', '7300000000000000002', '7300000000000000003', '7300000000000000004', '7300000000000000005', '7300000000000000006']);
  // general/search/single 结构里直接放 aweme 对象
  assert.deepEqual(awemesFromSearch({ data: [{ aweme_id: '9' }, null, {}] }).map((a) => a.aweme_id), ['9']);
  assert.deepEqual(awemesFromSearch(null), []);
  assert.deepEqual(awemesFromSearch({ data: 'x' }), []);
});

test('normalizeAweme：无效输入返回 null', () => {
  assert.equal(normalizeAweme(null), null);
  assert.equal(normalizeAweme({}), null);
  assert.equal(normalizeAweme({ desc: 'no id' }), null);
});

test('视频条目：基础字段、标签、标题去话题', () => {
  const it = byId()['7300000000000000001'];
  assert.equal(it.platform, 'douyin');
  assert.equal(it.id, '7300000000000000001');
  assert.equal(it.url, 'https://www.douyin.com/video/7300000000000000001');
  assert.equal(it.type, 'video');
  assert.equal(it.title, '和田玉手镯怎么挑？三秒看懂');
  assert.equal(it.desc, '和田玉手镯怎么挑？三秒看懂 #和田玉 #好物分享');
  assert.deepEqual(it.tags, ['#和田玉', '#好物分享']);
  assert.equal(it.createTime, 1760000123);
});

test('视频条目：统计字段转数字，play_count 为 0 记为 null', () => {
  const it = byId()['7300000000000000001'];
  assert.deepEqual(it.stats, { likes: 12800, comments: 431, shares: 220, collects: 960, plays: null });
  const v4 = byId()['7300000000000000004'];
  assert.deepEqual(v4.stats, { likes: 45, comments: null, shares: null, collects: null, plays: 1234 });
});

test('时长：毫秒 → 秒（保留 1 位），video.duration 缺失时用 aweme.duration', () => {
  const m = byId();
  assert.equal(m['7300000000000000001'].durationSec, 23.5);
  assert.equal(m['7300000000000000004'].durationSec, 9);
  assert.equal(m['7300000000000000005'].durationSec, 15);
  assert.equal(m['7300000000000000003'].durationSec, null);
});

test('作者：优先 sec_uid，头像取第一张，粉丝数', () => {
  const m = byId();
  assert.deepEqual(m['7300000000000000001'].author, { id: 'MS4wLjABAAAAsynthA', nickname: '玉见美好', avatar: 'https://example.invalid/avatar/a1.jpeg', followers: 52300 });
  assert.deepEqual(m['7300000000000000004'].author, { id: '1004', nickname: '老周说珠宝', avatar: null, followers: null });
});

test('音乐：原声标记与作者回退；无 music 为 null', () => {
  const m = byId();
  assert.deepEqual(m['7300000000000000001'].music, { title: '@玉见美好创作的原声', author: '玉见美好', original: true });
  assert.equal(m['7300000000000000004'].music, null);
  const s = normalizeAweme({ aweme_id: '1', music: { title: 't', author: 'a', is_original: false } });
  assert.deepEqual(s.music, { title: 't', author: 'a', original: false });
});

test('视频地址：取最高码率；无码率列表时回退 play_addr；封面优先级 origin > cover > dynamic', () => {
  const m = byId();
  const v1 = m['7300000000000000001'];
  assert.deepEqual(v1.video, { playUrl: 'https://example.invalid/play/2400k.mp4', width: 1080, height: 1920, bitrate: 2400000 });
  assert.equal(v1.cover, 'https://example.invalid/cover/c1-origin.jpeg');
  const v4 = m['7300000000000000004'];
  assert.deepEqual(v4.video, { playUrl: 'https://example.invalid/play/v4.mp4', width: 720, height: 1280, bitrate: null });
  assert.equal(v4.cover, 'https://example.invalid/cover/c4-dyn.webp');
  assert.equal(m['7300000000000000005'].cover, null);
  assert.equal(m['7300000000000000005'].video.playUrl, null);
});

test('图文：aweme_type 68/150 或带 images 标记为 image，video 为 null', () => {
  const m = byId();
  for (const id of ['7300000000000000002', '7300000000000000003', '7300000000000000006']) {
    assert.equal(m[id].type, 'image', id);
    assert.equal(m[id].video, null, id);
  }
  assert.equal(m['7300000000000000002'].cover, 'https://example.invalid/cover/c2.jpeg');
  // 只有话题的描述：去话题后为空 → 回退原描述
  assert.equal(m['7300000000000000003'].title, '#只有标签');
  // 适配器 collect() 的过滤规则：只保留 type === 'video'
  const videos = Object.values(m).filter((x) => x.type === 'video').map((x) => x.id);
  assert.deepEqual(videos, ['7300000000000000001', '7300000000000000004', '7300000000000000005']);
});

test('标题截断到 120 字', () => {
  const it = normalizeAweme({ aweme_id: '1', desc: '长'.repeat(300) });
  assert.equal(it.title.length, 120);
  assert.equal(it.desc.length, 300);
});

test('mock fixtures：searchBody 全部可 normalize，图文由 aweme_type 68 标记', () => {
  const items = awemesFromSearch(searchBody('手镯', 0, 'most_liked')).map(normalizeAweme);
  assert.equal(items.length, 10);
  for (const it of items) {
    assert.ok(it && it.id);
    assert.ok(it.type === 'video' || it.type === 'image');
    if (it.type === 'video') { assert.ok(it.video.playUrl); assert.ok(it.durationSec >= 8 && it.durationSec <= 60); }
  }
  const a = synthAweme('手镯', 3);
  assert.equal(normalizeAweme(a).type, a.aweme_type === 68 ? 'image' : 'video');
});

test('评论：commentsFromBody 字段与默认值；commentSignal 统计需求信号并按赞排序', () => {
  const cs = commentsFromBody({ comments: [
    { text: '好看', digg_count: 3, user: { nickname: 'a' }, reply_comment_total: 1 },
    { text: '求链接', digg_count: '50' },
    { text: '多少钱呀', digg_count: 10 },
    {},
  ] });
  assert.deepEqual(cs[1], { text: '求链接', likes: 50, user: '', replies: 0 });
  assert.deepEqual(cs[3], { text: '', likes: 0, user: '', replies: 0 });
  const sig = commentSignal(cs);
  assert.equal(sig.intentCount, 2);
  assert.equal(sig.total, 4);
  assert.ok(sig.text.startsWith('求链接 | 多少钱呀 | 好看'));
  assert.deepEqual(commentsFromBody(null), []);
});
