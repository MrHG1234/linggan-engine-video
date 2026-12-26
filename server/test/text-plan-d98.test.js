// D98：口播作品「无字版 + 系统加字」
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseOcr, frameLines, mergeTracks, eraseBoxesFor, timeChunks, mapTime, buildTextPlan, planToAss, burnPlan, colorOf } from '../src/pipeline/text-plan.js';
import { splitLongChunks } from '@lj/shared';
import { validReading } from '../src/pipeline/render.js';
import { speechPrompt } from '../src/pipeline/speech-plan.js';
import { synthVideo, probe } from '@lj/media';

test('D98-1 OCR 输出：字段名不固定也能读；有一条坏的整帧作废（让上层重问）；空白 = 这帧没字', () => {
  assert.deepEqual(parseOcr('[{"bbox_2d":[100,800,900,850],"text":"字幕"}]')[0].box, [0.1, 0.8, 0.9, 0.85]);
  assert.equal(parseOcr('```json\n[{"bbox_3d":[553,630,675,658],"text":"复唯因"}]\n```')[0].text, '复唯因');
  assert.equal(parseOcr('[{"bbox_707,629,683,655],"text":"坏的"}]'), null);
  assert.equal(parseOcr('[{"bbox_2d":[500,600,400,700],"text":"反了"}]'), null);
  assert.deepEqual(parseOcr(''), []);
});

test('D98-2 一帧的字配上类别；标签左边的小图标单独一块；大面积的彩带当特效；相邻帧合并（缺一帧也接上）', () => {
  const ocr = [{ text: '有没有之前用过', box: [0.14, 0.76, 0.85, 0.8] }, { text: '复唯因', box: [0.55, 0.63, 0.68, 0.66] }, { text: '5%精华', box: [0.55, 0.666, 0.9, 0.69] }];
  const vis = [{ kind: '字幕', box: [140, 755, 860, 805] }, { kind: '产品标签', box: [440, 620, 910, 700] }, { kind: '彩带纸屑', box: [0, 0, 1000, 400] }, { kind: '箭头', box: [786, 283, 903, 392] }];
  const ls = frameLines(1.1, ocr, vis);
  assert.deepEqual(ls.map((x) => x.kind).sort(), ['图标', '字幕', '彩带', '标签', '标签', '箭头'].sort());
  const icon = ls.find((x) => x.kind === '图标');
  assert.ok(icon.box[2] <= 0.55 + 1e-9 && icon.box[0] >= 0.44 - 1e-9, '图标在字的左边、标签框里面');
  const tr = mergeTracks([...frameLines(0.6, ocr, vis), ...ls, ...frameLines(2.1, ocr, vis)]);
  const sub = tr.find((x) => x.kind === '字幕');
  assert.equal(sub.start, 0.35); assert.equal(sub.end, 2.35, '1.6 秒那帧没读出来也接上了');
});

test('D98-3 擦字：字幕那条整段统一擦；彩带不擦；时间换成这一段自己的', () => {
  const tracks = [
    { kind: '字幕', box: [0.15, 0.76, 0.85, 0.8], start: 0.3, end: 3 }, { kind: '字幕', box: [0.12, 0.77, 0.88, 0.81], start: 5, end: 9 },
    { kind: '标签', box: [0.55, 0.63, 0.9, 0.69], start: 4, end: 12 }, { kind: '彩带', box: [0, 0, 1, 0.4], start: 6, end: 7 }, { kind: '标题', box: [0.5, 0.15, 0.95, 0.3], start: 0, end: 1 },
  ];
  const b = eraseBoxesFor(tracks, 4, 13);
  assert.equal(b.length, 2, '字幕一条 + 标签；开头的标题不在这一段、彩带不擦');
  assert.deepEqual([b[0].start, b[0].end], [0, 9]);
  assert.ok(Math.abs(b[0].x - 0.112) < 1e-9 && Math.abs(b[0].w - (0.88 - 0.12 + 0.016)) < 1e-9);
  assert.deepEqual([b[1].start, b[1].end], [0, 8.15]);
});

test('D98-4 太长的段在句子之间拆开（每块不超过 15 秒）；读音提示标错的不用（「种」不会念 zhè）', () => {
  const sentences = [[0, 4], [4.2, 9], [9.2, 14], [14.2, 20], [20.2, 27], [27.2, 28.4]].map(([start, end], i) => ({ start, end, text: `句${i}` }));
  const out = splitLongChunks([{ start: 0, end: 28.5, duration: 28.5, part: '配方升级' }], sentences, { maxSec: 15, minSec: 4 });
  assert.equal(out.length, 2);
  assert.ok(out.every((x) => x.duration <= 15 + 1e-6));
  assert.ok([4.1, 9.1, 14.1, 20.1, 27.1].includes(out[0].end), '切在句子之间');
  assert.equal(splitLongChunks([{ start: 0, end: 10, duration: 10 }], sentences, { maxSec: 15 }).length, 1);
  assert.equal(validReading('种', 'zhè'), false);
  assert.equal(validReading('种', 'zhǒng'), true);
  assert.equal(validReading('行', 'háng'), true);
  assert.equal(validReading('没', 'méi'), true);
  assert.equal(validReading('猫', 'māo'), true, '不在表里的字不管');
});

test('D98-5 提示词（无字版）：不写字幕花字那一段，第一句不写「同步更改字幕和花字」，加一句画面干净', () => {
  const t = speechPrompt({ text: '哈喽，我们这套手镯。', voiceRef: '@音频1', person: { mode: 'talk' }, product: null, plan: { subs: [{ text: '哈喽我们这套手镯', from: 0, to: 2 }], others: [{ action: 'keep', orig: '哈喽！', text: '哈喽！', kind: '标题', from: 0, to: 1 }] }, sceneMode: 'keep', plain: true });
  assert.doesNotMatch(t, /字幕和花字：|同步更改字幕和花字|画面里只出现上面这些字/);
  assert.match(t, /画面：这是一条干净的原始素材，画面里只有人物、手里的(产品|东西)和背景，后期的字幕、花字、标签、箭头、贴纸和彩带特效都不加/);
  assert.match(t, /^参考@视频1，保持人物的动作和神态，将口播稿改成："哈喽，我们这套手镯。"，人物音色参考@音频1。/);
});

test('D98-6 字幕花字计划：字幕时间吸到说话停顿上；标签用新产品名、位置照原片；箭头对准新片里的产品；彩带照原片时间', async () => {
  assert.equal(colorOf('亮黄色、大一号的粗体', '#FFFFFF'), '#FFDC00');
  const tc = timeChunks([{ text: '我们这套满钻复古手镯' }, { text: '有没有之前戴过的姐妹' }], { start: 0.9, end: 5.2, pauses: [[3.3, 3.6]] });
  assert.equal(tc[0].end, 3.45, '分界吸到停顿中间');
  const segMap = [{ from: 0, to: 13.1, newStart: 0, newDur: 16 }];
  assert.equal(mapTime(6.55, segMap), 8);
  const tracks = [
    { kind: '字幕', box: [0.14, 0.76, 0.85, 0.8], start: 0.3, end: 13, color: '#FFFFFF', stroke: '#000000' },
    { kind: '标签', text: '复唯因 5%精华', box: [0.55, 0.63, 0.9, 0.69], start: 1.1, end: 13, color: '#FFE15A' }, { kind: '图标', box: [0.5, 0.63, 0.55, 0.69], start: 1.1, end: 13 },
    { kind: '箭头', box: [0.78, 0.28, 0.9, 0.39], start: 2.3, end: 4.3 }, { kind: '彩带', box: [0, 0, 1, 0.4], start: 6.2, end: 6.8 },
  ];
  const plan = await buildTextPlan({ width: 1080, height: 1920, duration: 16, tracks, productName: '满钻复古珠宝套装', iconFile: '/x/icon.png', locate: async () => [0.3, 0.5, 0.6, 0.7],
    segs: [{ from: 0, to: 13.1, newStart: 0, newDur: 16, plan: { subs: [{ text: '我们这套满钻复古手镯', highlight: '满钻复古手镯' }, { text: '有没有之前戴过的姐妹' }], highlightStyle: '亮黄色', others: [{ action: 'replace', orig: '复唯因 5%精华', text: '满钻复古珠宝套装', kind: '产品标签', from: 1, to: 13 }] } }] });
  const subs = plan.items.filter((x) => x.type === 'subtitle');
  assert.equal(subs.length, 2); assert.equal(subs[0].hl, '满钻复古手镯'); assert.equal(subs[0].hlColor, '#FFDC00');
  assert.ok(Math.abs(subs[0].cy - 0.78) < 0.01, '字幕在原片字幕的高度');
  const label = plan.items.find((x) => x.type === 'label');
  assert.equal(label.text, '满钻复古珠宝套装'); assert.equal(label.color, '#FFE15A'); assert.ok(label.icon, '带产品小图标');
  const arrow = plan.items.find((x) => x.type === 'arrow');
  assert.ok(Math.abs(arrow.start - mapTime(2.3, segMap)) < 1e-6);
  assert.ok(arrow.cx > 0.5 && arrow.cy < 0.5, '箭头在产品右上方，指着产品');
  assert.ok(plan.items.some((x) => x.type === 'effect' && x.name === '彩带'));
  assert.match(planToAss(plan), /\\c&H0000DCFF&.*满钻复古手镯/, '高亮词用黄色');
});

test('D98-7 真 ffmpeg：计划烧进视频（字幕 + 箭头 + 彩带），时长不变', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-d98-'));
  const v = await synthVideo(join(dir, 'clean.mp4'), { scenes: [{ dur: 3, color: 'gray', face: true }], width: 360, height: 640, fps: 24 });
  const A = join(process.cwd(), 'server', 'assets', 'overlay');
  const base = existsSync(A) ? A : join(process.cwd(), 'assets', 'overlay');
  const plan = { width: 360, height: 640, duration: 3, items: [
    { type: 'subtitle', text: '我们这套满钻复古手镯', hl: '满钻', hlColor: '#FFDC00', hlScale: 1.2, start: 0.2, end: 2.5, cx: 0.5, cy: 0.8, size: 0.035, color: '#FFFFFF', stroke: '#000000', strokeW: 0.12 },
    { type: 'huazi', text: '升级！', start: 1, end: 2, cx: 0.3, cy: 0.45, size: 0.06, color: '#FFFFFF', stroke: '#000000', anim: 'pop' },
    { type: 'arrow', start: 0.5, end: 2, cx: 0.7, cy: 0.3, w: 0.16 }, { type: 'effect', name: '彩带', start: 1, end: 2.5 },
  ] };
  const out = await burnPlan({ video: v, plan, out: join(dir, 'burned.mp4'), dir, assets: { arrow: join(base, 'arrow.png'), confetti: join(base, 'confetti.mov') } });
  const info = await probe(out);
  assert.ok(Math.abs(info.duration - 3) < 0.15, `时长 ${info.duration}`);
  assert.equal(info.width, 360);
});

test('D98-9 彩带要明说是彩带才算（贴上去的产品图 / 画中画不算）；会动的箭头合成一个；片尾续拍（无字版）不让模型加字', async () => {
  const { tailPrompt } = await import('../src/pipeline/render.js');
  const vis = [{ kind: '产品图', box: [0, 500, 1000, 900] }, { kind: '贴纸', box: [0, 0, 600, 600] }, { kind: '彩带纸屑', box: [0, 0, 1000, 400] }];
  const ls = frameLines(5, [], vis);
  assert.deepEqual(ls.map((x) => x.kind).filter((x) => x !== '画中画'), ['彩带'], '产品图、大块贴纸都不算彩带');
  const arrows = [0.5, 1, 1.5, 2].map((t, i) => ({ t, kind: '箭头', text: '', box: [0.6 + i * 0.03, 0.3 - i * 0.02, 0.7 + i * 0.03, 0.4 - i * 0.02] }));
  assert.equal(mergeTracks(arrows).filter((x) => x.kind === '箭头').length, 1, '一个会动的箭头只算一个');
  const tp = tailPrompt({ speech: '想日常也戴出高级感的', textMode: 'plan' });
  assert.doesNotMatch(tp, /同步更改字幕和花字/);
  assert.match(tp, /不加任何字幕、花字、标签、箭头和贴纸/);
  assert.match(tailPrompt({ speech: '想日常也戴出高级感的', textMode: 'model' }), /同步更改字幕和花字/);
});

test('D99-1 片尾续拍只补原片结尾之后才开口的句子：4 句都在原片结尾前开口（最后一段已经说完）→ 不续拍', async () => {
  const { placeLines, TIMING } = await import('@lj/shared');
  // 原片截到 19.3 秒；配音 4 句排到 25.3 秒，最后一句 18.5 秒开口（结尾前）
  const base = 19.3;
  const placed = placeLines([{ index: 0, dur: 5.6 }, { index: 1, dur: 6.9 }, { index: 2, dur: 5.3 }, { index: 3, dur: 6.8 }], { s0: 0, gap: TIMING.gap });
  const lastCopyEnd = Math.max(base, ...placed.lines.filter((x) => x.start < base).map((x) => x.end));
  const coveredTo = Math.min(lastCopyEnd, base + TIMING.copyExtendMax);
  const need = placed.speechEnd + TIMING.tail;
  assert.ok(need <= coveredTo + TIMING.keepTol + TIMING.speechOver + TIMING.tail, `不该续拍：need ${need} coveredTo ${coveredTo}`);
});

test('D99-2 提示词写明每句几秒到几秒说（和参考音频同一个起点）、产品特写照样说；原片产品不带品牌名；常见词按词定读音', async () => {
  const { speechTimesOf, wordReading } = await import('../src/pipeline/render.js');
  const { noBrand } = await import('../src/pipeline/speech-plan.js');
  const times = speechTimesOf({ lines: [{ text: '瓶身上写着三环相扣立体年轮，就是三重环肽，主打的就是一个弹嫩。', start: 18.5, end: 25.3 }] });
  assert.deepEqual(times.map((x) => [x.from, Math.round(x.to * 10) / 10]), [[0, 6.8]], '从第 0 秒开口（参考音频从第一句切起）');
  const t = speechPrompt({ text: '瓶身上写着三环相扣立体年轮，就是三重环肽，主打的就是一个弹嫩。', voiceRef: '@音频1', person: { mode: 'talk' }, product: { name: '韩束多肽胶原弹嫩精华液' }, productLabels: ['@图片1'], plan: { oldProduct: '白色滴管精华液瓶（复唯因）及白色包装盒', subs: [] }, sceneMode: 'keep', plain: true, times });
  assert.match(t, /按这个时间说（和@音频1同步，从第 0 秒开口）：0\.0~6\.8秒说「瓶身上写着三环相扣立体年轮/);
  assert.match(t, /看不到人物的时候，声音照样按这个时间说（画外音），不说别的话/);
  assert.match(t, /每句只说一遍/);
  assert.doesNotMatch(t, /复唯因/, '原片的品牌名不进提示词');
  assert.match(t, /把@视频1中人物手里的白色滴管精华液瓶及白色包装盒换成@图片1/);
  assert.equal(noBrand('白色瓶身精华液（复唯因）'), '白色瓶身精华液');
  assert.equal(wordReading('弹', '一个弹嫩。'), 'tán');
  assert.equal(wordReading('重', '就是三重环肽'), 'chóng');
  assert.equal(wordReading('弹', '弹一下'), null, '不在词表里的不管');
});
