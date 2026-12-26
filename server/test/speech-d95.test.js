// 2026-12-19 D95：口播作品（带货口播换产品 / 换人物）照 12-19 珠宝口播 v2 / v4 / v5 的做法稳定产出；
// 卡点变装提示词锁定在 12-19 上午用户验收的那一版。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { calibrateSentences, snapSegmentsToSentences, splitSubtitles, bareText } from '@lj/shared';
import { speechPrompt, checkSubtitles, subtitleIntervals, speechAnchorPrompt, subtitleBand } from '../src/pipeline/speech-plan.js';
import { planSpeech, talkingHead, speechByModel } from '../src/pipeline/timeline.js';
import { makeHappyWan } from '../src/providers/video/happywan.js';
import { wholeOutfitPrompt, lookbookPrompt, appearances } from '../src/pipeline/outfit-whole.js';
import { PROMPTS } from '../src/prompts/index.js';

// 12-19 瑶姐lucky：ASR 说第一句 0~5.39 秒，声音里 4.15~4.25 秒有停顿（实际 4.2 秒说完）
const envOf = (sec, quiet) => Array.from({ length: Math.round(sec / 0.05) }, (_, i) => (quiet.some(([a, b]) => i * 0.05 >= a && i * 0.05 <= b) ? -40 : -25));

test('D95-1：句子边界按声音停顿校准（ASR 偏晚的边界挪到停顿上，字级时间跟着缩放）', () => {
  const sents = [
    { start: 0, end: 5.388, text: '哈喽，我们这个5%氨甲环酸，有没有之前用过这个精华的，可以出来打一个反馈啊。', words: [{ w: '哈', s: 0, e: 0.149 }, { w: '啊。', s: 5.238, e: 5.388 }] },
    { start: 5.388, end: 14.368, text: '跟大家说一个事情，就是我们要升级了。' },
  ];
  const out = calibrateSentences(sents, envOf(15, [[4.15, 4.25]]));
  assert.ok(Math.abs(out[0].end - 4.15) < 0.06, `第一句结束 ${out[0].end}`);
  assert.ok(Math.abs(out[1].start - 4.25) < 0.06, `第二句开始 ${out[1].start}`);
  assert.equal(out[0].asrEnd, 5.388);
  assert.ok(out[0].words.at(-1).e <= out[0].end + 1e-6, '字级时间缩到新的范围里');
  // 没有明显停顿：不动
  const same = calibrateSentences(sents, envOf(15, []));
  assert.equal(same[0].end, 5.388);
});

test('D95-2：口播作品分段边界吸附到句间停顿，不在一句话中间切；太短的合并', () => {
  const sents = [{ start: 0, end: 4.14, text: 'a' }, { start: 4.24, end: 13.07, text: 'b' }, { start: 13.17, end: 19.26, text: 'c' }, { start: 19.31, end: 27.29, text: 'd' }, { start: 27.39, end: 35.17, text: 'e' }];
  const plan = [{ start: 0, end: 6.7, part: '钩子' }, { start: 6.7, end: 35.3, part: '痛点' }];
  const out = snapSegmentsToSentences(plan, sents, { total: 35.3 });
  assert.equal(out.length, 2);
  assert.equal(out[0].end, 4.19); assert.equal(out[1].start, 4.19);
  assert.equal(out[0].part, '钩子');
  // 两条边界吸到同一个停顿 → 合并
  const out2 = snapSegmentsToSentences([{ start: 0, end: 12, part: 'A' }, { start: 12, end: 14, part: 'B' }, { start: 14, end: 35.3, part: 'C' }], sents, { total: 35.3 });
  assert.equal(out2.length, 2); assert.equal(out2[0].end, 13.12);
  assert.ok(out2.every((x) => x.duration >= 2));
});

test('D95-3：字幕计划核对——拼起来和新口播一字不差才用，否则按标点兜底拆（不高亮）', () => {
  const speech = '哈喽，我们这套满钻复古手镯，有没有之前戴过的姐妹，出来打个反馈啊。';
  const seg = { start: 0, end: 4.19, duration: 4.19 };
  const iv = subtitleIntervals([0.4, 1.6, 2.267, 3.233], seg);
  assert.equal(iv.length, 5);
  const good = [
    { from: 1, to: 1, orig: '', text: '哈喽', highlight: '' },
    { from: 2, to: 2, orig: '我们这个5%氨甲环酸', origHighlight: '5%氨甲环酸', text: '我们这套满钻复古手镯', highlight: '满钻复古手镯' },
    { from: 3, to: 4, orig: '有没有之前用过这个精华的', text: '有没有之前戴过的姐妹', highlight: '' },
    { from: 5, to: 5, orig: '可以出来打一个反馈啊', origHighlight: '反馈', text: '出来打个反馈啊', highlight: '反馈' },
  ];
  const r = checkSubtitles(good, iv, speech);
  assert.equal(r.fixed, false);
  assert.deepEqual(r.subs.map((x) => [x.from, x.to, x.text, x.highlight]), [[0, 0.4, '哈喽', ''], [0.4, 1.6, '我们这套满钻复古手镯', '满钻复古手镯'], [1.6, 3.233, '有没有之前戴过的姐妹', ''], [3.233, 4.19, '出来打个反馈啊', '反馈']]);
  // 模型漏了字 → 兜底
  const bad = good.map((x) => ({ ...x })); bad[2].text = '有没有戴过的姐妹';
  const f = checkSubtitles(bad, iv, speech);
  assert.equal(f.fixed, true);
  assert.equal(f.subs.map((x) => bareText(x.text)).join(''), bareText(speech), '兜底拆出来的一字不差');
  assert.ok(f.subs.every((x) => !x.highlight));
  assert.equal(splitSubtitles(speech, 3).map((x) => x.text).join(''), bareText(speech));
  // 原片没字幕：不出字幕
  assert.deepEqual(checkSubtitles(good, [], speech).subs, []);
  assert.equal(subtitleBand({ texts: [{ style: '字幕', box: { x: 0.1, y: 0.82, w: 0.7, h: 0.06 } }] }).center.toFixed(2), '0.85');
});

const plan = {
  subs: [{ from: 0.4, to: 1.6, text: '我们这套满钻复古手镯', highlight: '满钻复古手镯', origHighlight: '5%氨甲环酸' }, { from: 1.6, to: 3.2, text: '有没有之前戴过的姐妹', highlight: '' }, { from: 3.2, to: 4.6, text: '出来打个反馈啊', highlight: '反馈', origHighlight: '反馈' }],
  subtitleStyle: '白色粗体、细黑描边', highlightStyle: '亮黄色、大一号的粗体', subtitlePos: '整行居中，在画面约 78% 高度处',
  others: [{ orig: '哈喽！', kind: '标题', style: '大号白色粗体字、黑色描边', where: '人物头部右上方', from: 0, to: 0.4, action: 'keep', text: '哈喽！' }, { orig: '复唯因 5%氨甲环酸抛光精华', kind: '产品标签', style: '黄色字样式', where: '产品旁边', from: 0.9, to: 4.6, action: 'replace', text: '满钻复古珠宝套装' }, { orig: '升级！', kind: '标题', action: 'delete', text: '' }],
  stickers: '红色手绘箭头照@视频1出现，指向手镯', oldProduct: '精华液瓶子', show: '手镯和戒指戴在举起的那只手上，在@视频1举瓶子的同一时刻，把手腕抬到镜头前展示',
};
const prod = { name: '满钻复古珠宝套装', parts: '四叶草宽手镯、镂空钻手镯、绿眼豹头手镯、四叶草戒指' };
const text = '哈喽，我们这套满钻复古手镯，有没有之前戴过的姐妹，出来打个反馈啊。';

test('D95-4：口播提示词（说话视频当 @视频2 + 视频里的声音当 @音频1）——v5 的结构', () => {
  const t = speechPrompt({ text, voiceRef: '@音频1', person: { mode: 'talk' }, product: prod, plan, scene: '明亮的现代办公室休息区', sceneMode: 'similar', productLabels: ['@图片1', '@图片2'] });
  assert.match(t, /^参考@视频1，保持人物的动作和神态，将口播稿改成："哈喽，我们这套满钻复古手镯，有没有之前戴过的姐妹，出来打个反馈啊。"，人物音色参考@音频1，若有字幕和花字，根据口播稿的内容同步更改字幕和花字，不要乱码。/);
  assert.match(t, /人物：把@视频1中的人物换成@视频2里的这个人：脸型、五官、眉眼、鼻子、嘴唇、发型、发色和穿着都以@视频2为准；@视频1里人物的长相一律不采用/);
  assert.match(t, /口播：全程只说上面这句新口播，一个字不多、一个字不少，不说@视频1里原来的话；每句话开口的时间、语速和停顿跟@音频1一致；说完后看着镜头微笑，不再说话。声音的音色参考@音频1。/);
  assert.match(t, /产品：把@视频1中人物手里的精华液瓶子换成@图片1、@图片2中的满钻复古珠宝套装（四叶草宽手镯、镂空钻手镯、绿眼豹头手镯、四叶草戒指），款式、颜色、材质和细节以@图片1、@图片2为准；手镯和戒指戴在举起的那只手上/);
  assert.match(t, /字幕和花字：@视频1原来的字幕和花字一条都不保留，只出下面这几条，每条逐字照写，不能错字、缺字、多字或乱码/);
  assert.match(t, /1\. 0\.00~0\.40秒：标题「哈喽！」，和@视频1里「哈喽！」一样——大号白色粗体字、黑色描边，在人物头部右上方。/);
  assert.match(t, /2\. 0\.40~1\.60秒：字幕「我们这套满钻复古手镯」，其中「满钻复古手镯」用亮黄色、大一号的粗体高亮，和@视频1里字幕高亮词的样式一样；其余字是白色粗体、细黑描边，整行居中，在画面约 78% 高度处（和@视频1的字幕同一位置）。/);
  // 12-19 线上：提示词里出现原片的产品相关字（「5%氨甲环酸」「复唯因」），模型会照抄回去——一个都不能有
  assert.doesNotMatch(t, /5%氨甲环酸|复唯因|精华」/);
  assert.match(t, /3\. 1\.60~3\.20秒：字幕「有没有之前戴过的姐妹」，白色粗体、细黑描边，不高亮，位置同上。/);
  assert.match(t, /产品标签：@视频1里产品旁边的那块产品标签整个换掉，原来的品牌名、原产品名和小产品图标都不要，只留一行「满钻复古珠宝套装」/);
  assert.match(t, /红色手绘箭头照@视频1出现，指向手镯。\n画面里只出现上面这些字。/);
  assert.doesNotMatch(t, /升级/, '去掉的花字不写进去');
  assert.match(t, /背景：换成和@视频1近似的场景——明亮的现代办公室休息区；空间纵深、主色调、明暗、灯光和背景虚化程度跟@视频1接近，画面里显眼的东西以这里写的为准，看得出是另一个地方/);
});

test('D95-5：口播提示词（只有照片 → 定妆照 @图片1 + 脸部近照 @图片2）——v4 的结构；没换人物不写人物', () => {
  const t = speechPrompt({ text, person: { mode: 'anchor' }, product: prod, plan, scene: '明亮的现代办公室休息区', sceneMode: 'similar', productLabels: ['@图片3', '@图片4'] });
  assert.match(t, /人物：把@视频1中的人物换成@图片1里的这个人：脸型、五官、眉眼、鼻子、嘴唇、发型、发色、妆容和穿着都以@图片1为准，@图片2是这个人的脸部近照；@视频1里人物的长相一律不采用，只采用@视频1的动作、表情变化和镜头。/);
  assert.match(t, /声音照@视频1里的人。/);
  assert.match(t, /以@图片3、@图片4为准，和@图片1里的一样；/);
  assert.match(t, /背景：照@图片1里的场景——明亮的现代办公室休息区；整体明暗和色调和@视频1接近/);
  const none = speechPrompt({ text, person: { mode: 'none' }, product: null, plan: { subs: [] }, sceneMode: 'keep' });
  assert.doesNotMatch(none, /人物：|产品：|字幕和花字：|背景：/);
  const a = speechAnchorPrompt({ clothes: '米白色粗针织毛衣', product: { name: '满钻复古珠宝套装', oldProduct: '精华液瓶子' }, scene: '明亮的现代办公室休息区' });
  assert.match(a, /图1、图2是同一位模特本人/); assert.match(a, /衣服（米白色粗针织毛衣）都照图3；图3里人物的头被灰块挡住了，脸和头发按图1、图2画/); assert.match(a, /精华液瓶子换成图4里的满钻复古珠宝套装/);
});

test('D95-6：HappyWan 一次发两段参考视频（原片 @视频1 + 说话视频 @视频2），顺序 视频 → 图片 → 声音', () => {
  const hw = makeHappyWan({ video: { happywan: { baseUrl: 'https://x.maas.aliyuncs.com', apiKey: 'k', model: 'happywan' } } });
  const b = hw.buildBody({ prompt: 'p', videoUrl: 'https://v/src.mp4', videos: [{ url: 'https://v/talk.mp4' }], images: [{ url: 'https://i/1.jpg' }, { url: 'https://i/2.jpg' }], audios: [{ url: 'https://a/voice.mp3' }], resolution: '720P', durationSec: 5 });
  assert.deepEqual(b.input.media.map((m) => m.type), ['reference_video', 'reference_video', 'reference_image', 'reference_image', 'reference_audio']);
  assert.equal(b.input.media[1].url, 'https://v/talk.mp4');
});

test('D95-7：AI 改写的口播也让人物开口说（有人出镜说话才这样）；按原句归段', () => {
  const sb = { narration: { present: true }, shots: [{ start: 0, end: 10, vision: { faceVisible: true, shotType: '口播人物' } }, { start: 10, end: 12, vision: { faceVisible: false } }] };
  assert.equal(talkingHead(sb), true);
  assert.equal(talkingHead({ ...sb, narration: { present: false } }), false);
  assert.equal(talkingHead({ narration: { present: true }, shots: [{ start: 0, end: 10, vision: { faceVisible: false } }] }), false, '只有旁白、人不出镜：照旧配音');
  assert.equal(speechByModel(null, { storyboard: sb, settings: {} }), true);
  assert.equal(speechByModel(null, { storyboard: sb, settings: { speechMode: 'tts' } }), false);
  assert.equal(speechByModel({ cfg: { video: { speechAi: false } } }, { storyboard: sb, settings: {} }), false);
  // 新句子说得长、往后顺延到下一段的时间里了，仍按原句开口时间归到原来那段
  const lines = [{ text: '第一句新的', start: 0, end: 5.6, origStart: 0 }, { text: '第二句', start: 5.85, end: 9, origStart: 4.24 }];
  assert.deepEqual(planSpeech(lines, [{ idx: 0, start: 0, end: 4.19 }, { idx: 1, start: 4.19, end: 20 }]), { 0: [0], 1: [1] });
});

test('D95-8：卡点变装提示词和 12-19 上午用户验收的那一版逐字一致（改了要先和用户确认）', () => {
  const g = JSON.parse(readFileSync(new URL('./fixtures/outfit-golden-20261219.json', import.meta.url), 'utf8'));
  const cuts = [0, 4.267, 4.8, 5.367, 5.867, 6.4, 7.0, 7.533, 8.067, 8.846];
  const looks = { detected: true, items: cuts.slice(0, -1).map((a, i) => ({ id: i + 1, role: i === 0 ? '变装前' : '主推', ranges: [[a, cuts[i + 1]]] })) };
  const apps = appearances(looks).map((a, i) => ({ ...a, idx: i }));
  const names = ['白T恤牛仔裤', '黑色盘扣短外套配白立领衬衫', '红色刺绣中式立领外套', '素缎盘扣旗袍', '黑色镶边旗袍', '红色夹克配深色牛仔裤', '白色中山装套装', '灰色羊毛西装外套', '蝴蝶刺绣真丝旗袍'];
  assert.equal(wholeOutfitPrompt({ scene: '墙面换成米白色', opening: '0~2.0秒靠在门框边。', apps, names, total: 8.846 }), g.whole);
  assert.equal(lookbookPrompt({ outfit: '黑色镶边旗袍', garment: true, styleText: '发型：低挽发\n妆容：红唇\n发饰和首饰：珍珠\n鞋子：高跟鞋' }), g.lookbook);
  const st = PROMPTS.outfitStyling.build({ title: 't', looks: [{ lookId: 1, role: '变装前', time: '0~4', original: '白T', outfit: '白T' }], firstChange: 4.267 });
  assert.equal(st.system + '\n---\n' + st.user, g.styling);
});

test('D95-9：客户稿子比原片短、人物开口说：截在句子之间的停顿上（不截在半句中间）', async () => {
  const { speechCutPoint, TIMING } = await import('@lj/shared');
  const sents = [{ start: 0, end: 4.14, text: 'a' }, { start: 4.24, end: 13.07, text: 'b' }, { start: 13.17, end: 19.26, text: 'c' }];
  // 12-19 那条：一句话 31 字估 6.2 秒 → 截在第一句说完（4.19，差 2 秒×1.5=3）而不是 13.12（多一整句，差 6.9）
  assert.equal(speechCutPoint(sents, 6.2, { total: 93 }), 4.19);
  // 估 11 秒：4.19 差太多（>4 秒）跳过 → 13.12
  assert.equal(speechCutPoint(sents, 11, { total: 93 }), 13.12);
  assert.equal(TIMING.speechOver, 4);
  assert.equal(speechCutPoint([{ start: 0, end: 3, text: 'a' }], 2, { total: 10 }), null, '只有一句：没有可截的停顿');
});

test('D95-10：新口播开头被标题花字显示（「哈喽！」）时可以不出字幕；标签只用产品名那一行的字样式；背景句末不叠标点', () => {
  const speech = '哈喽，我们这套满钻复古手镯，有没有之前戴过的姐妹，出来打个反馈啊。';
  const iv = [{ from: 0, to: 0.4 }, { from: 0.4, to: 1.6 }, { from: 1.6, to: 3.1 }, { from: 3.1, to: 4.19 }];
  const subs = [{ from: 2, to: 2, text: '我们这套满钻复古手镯', highlight: '满钻复古手镯' }, { from: 3, to: 3, text: '有没有之前戴过的姐妹' }, { from: 4, to: 4, text: '出来打个反馈啊', highlight: '反馈' }];
  const r = checkSubtitles(subs, iv, speech, { titles: ['哈喽！'] });
  assert.equal(r.fixed, false); assert.equal(r.subs[0].from, 0.4);
  assert.equal(checkSubtitles(subs, iv, speech, { titles: [] }).fixed, true, '没有标题盖住「哈喽」就不行');
  const t = speechPrompt({ text: speech, person: { mode: 'talk' }, product: prod, plan: { ...plan, others: [{ orig: '复唯因 5%氨甲环酸抛光精华', kind: '产品标签', style: '白色小字品牌名，黄色大字产品名，左侧带小图标', action: 'replace', text: '满钻复古珠宝套装', from: 0.9, to: 4 }] }, scene: '一间明亮的工作室，背景自然虚化。', sceneMode: 'similar', productLabels: ['@图片1', '@图片2'] });
  assert.match(t, /只留一行「满钻复古珠宝套装」，用@视频1里这块标签上产品名那一行的字样式/);
  assert.doesNotMatch(t, /左侧带小图标/);
  assert.match(t, /背景自然虚化；空间纵深/);
});

test('D96-1：真 ffmpeg：口播接缝做变形过渡——总帧数不变（声音不用挪）；原片本来换镜头的照旧硬切', { skip: !process.env.FFMPEG_PATH }, async () => {
  const { morphJoin, ffmpeg, probe } = await import('@lj/media');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'lj-mj-'));
  try {
    const a = join(dir, 'a.mp4'), b = join(dir, 'b.mp4'), c = join(dir, 'c.mp4');
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=180x320:rate=24:duration=2', '-pix_fmt', 'yuv420p', a]);
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=180x320:rate=24:duration=2.5', '-vf', 'hue=h=60', '-pix_fmt', 'yuv420p', b]);
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=180x320:rate=24:duration=2', '-pix_fmt', 'yuv420p', c]);
    const r = await morphJoin([a, b, c], join(dir, 'out.mp4'), { k: 3, fps: 24, tmpDir: dir, hard: [false, true] });
    const info = await probe(r.out);
    assert.equal(r.bridged, 1, '第 1 处做过渡，第 2 处原片换镜头照旧硬切');
    assert.ok(Math.abs(info.duration - 6.5) < 0.05, `总长不变 ${info.duration}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('D96-2：人物说话视频里的声音可以当配音（talk:人物ID）；没有说话视频的不行', async () => {
  const { validVoiceId } = await import('../src/services.js');
  const rows = { 'ptr_v': { id: 'ptr_v' } };
  const S = { db: { get: (sql, id, acc) => (/video_asset_id IS NOT NULL/.test(sql) && rows[id] && acc === 'acc1' ? rows[id] : null) }, providers: { tts: { voices: [{ id: 'vv' }] } } };
  assert.equal(validVoiceId(S, 'acc1', 'talk:ptr_v'), 'talk:ptr_v');
  assert.throws(() => validVoiceId(S, 'acc1', 'talk:ptr_x'));
  assert.throws(() => validVoiceId(S, 'acc2', 'talk:ptr_v'));
});

test('D96-3：真 ffmpeg：发给 HappyWan 的参考音频切成 mp3（m4a 不认）', { skip: !process.env.FFMPEG_PATH }, async () => {
  const { sliceAudio, ffmpeg, probe } = await import('@lj/media');
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'lj-sa-'));
  try {
    const src = join(dir, 'v.wav');
    await ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=220:duration=4', src]);
    const out = await sliceAudio(src, 0.5, 2, join(dir, 'ref.mp3'));
    const head = readFileSync(out).subarray(0, 3);
    assert.ok(head.toString('latin1') === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0), '是 mp3');
    assert.ok(Math.abs((await probe(out)).duration - 2) < 0.15);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('D96-4：第一条字幕开头和标题重复（「哈喽！」+「哈喽我们这套……」）时去掉重复的字', () => {
  const speech = '哈喽，我们这套满钻复古手镯，有没有之前戴过的姐妹，出来打个反馈啊。';
  const iv = [{ from: 0, to: 1.6 }, { from: 1.6, to: 3.1 }, { from: 3.1, to: 4.19 }];
  const r = checkSubtitles([{ from: 1, to: 1, text: '哈喽我们这套满钻复古手镯', highlight: '满钻复古手镯' }, { from: 2, to: 2, text: '有没有之前戴过的姐妹' }, { from: 3, to: 3, text: '出来打个反馈啊' }], iv, speech, { titles: ['哈喽！'] });
  assert.equal(r.fixed, false);
  assert.equal(r.subs[0].text, '我们这套满钻复古手镯'); assert.equal(r.subs[0].highlight, '满钻复古手镯');
});
