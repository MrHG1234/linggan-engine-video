// 字幕与花字（补充说明 2 §5；2026-12-08 拍板 P7/P9）：读原片文字 → 文字契约 → 全片风格锚 → 统一排版 → 两条渲染路径。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectTexts, normalizeContract, checkContract, textsInSegment, normalizeStyleAnchor, styledOverlays, styledSubtitle, modelTextPrompt } from '../src/pipeline/texts.js';
import { buildPrompt } from '../src/pipeline/render.js';
import { pickShotFrames } from '../src/pipeline/analyze.js';
import { buildAss, assColor } from '@lj/media';

const shots = [
  { index: 0, start: 0, end: 3, vision: { texts: [{ text: '你是不是也挑不到合适的', box: { x: 0.1, y: 0.05, w: 0.8, h: 0.06 }, style: '标题', frames: ['first', 'mid', 'last'] }] } },
  { index: 1, start: 3, end: 7, vision: { texts: [{ text: '今天教你三秒看出好坏', box: { x: 0.15, y: 0.78, w: 0.7, h: 0.05 }, style: '字幕', frames: ['first'] }, { text: '全网最低价', box: { x: 0.2, y: 0.5, w: 0.6, h: 0.05 }, style: '价格' }] } },
];

test('读原片文字：带位置、样式、按出现的帧换算时间', () => {
  const t = collectTexts(shots);
  assert.equal(t.length, 3);
  assert.deepEqual([t[0].start, t[0].end], [0, 3]);
  assert.equal(t[1].start, 3);
  assert.ok(t[1].end < 7, '只在首帧出现的文字不会一直挂到镜头结束');
  assert.ok(!('color' in t[0]) && !('anim' in t[0]) && !('bg' in t[0]), 'P7：不再逐处记录颜色/底框/动效');
  assert.equal(t[0].style, '标题');
});

test('送给 AI 看的帧按镜头长短 1~3 张；设成 3 就回到原来的做法', () => {
  const all = { keyframes: { first: 'f', mid: 'm', last: 'l' } };
  assert.deepEqual(pickShotFrames({ ...all, duration: 1 }, 'auto'), ['mid'], '短片只送中间帧');
  assert.deepEqual(pickShotFrames({ ...all, duration: 3 }, 'auto'), ['first', 'last']);
  assert.deepEqual(pickShotFrames({ ...all, duration: 6 }, 'auto'), ['first', 'mid', 'last']);
  assert.deepEqual(pickShotFrames({ ...all, duration: 1 }, '3'), ['first', 'mid', 'last'], '设 3 = 回到原来送三张');
  assert.deepEqual(pickShotFrames({ ...all, duration: 6 }, '1'), ['mid']);
  // 缺帧时用现有的补
  assert.deepEqual(pickShotFrames({ keyframes: { first: 'f', last: 'l' }, duration: 1 }, '1'), ['first'], '缺中间帧就退到首帧');
  assert.deepEqual(pickShotFrames({ keyframes: { first: 'f', mid: 'm' }, duration: 3 }, 'auto'), ['first', 'mid']);
  assert.deepEqual(pickShotFrames({ keyframes: {} }, 'auto'), []);
  assert.deepEqual(pickShotFrames({ ...all, duration: 6 }, '乱写'), ['first', 'mid', 'last'], '不认识的值当 auto');
});

test('文字时间按实际送出去的帧推算：一张 → 整个镜头；首尾两张 → 各管一半', () => {
  const mk = (framesSent, frames) => [{ index: 0, start: 0, end: 4, vision: { framesSent, texts: [{ text: 'x', box: { x: 0.1, y: 0.1, w: 0.8, h: 0.06 }, style: '标签', frames }] } }];
  const span = (s) => { const t = collectTexts(s)[0]; return [t.start, t.end]; };
  assert.deepEqual(span(mk(['mid'], ['mid'])), [0, 4], '只送一张 → 整个镜头');
  assert.deepEqual(span(mk(['first', 'last'], ['first'])), [0, 2], '首帧管到和尾帧的中点');
  assert.deepEqual(span(mk(['first', 'mid', 'last'], ['mid'])), [1, 3], '中间帧管前后两个中点之间');
  assert.deepEqual(span(mk(['mid'], ['first'])), [0, 4], 'frames 和送出去的帧没交集 → 整个镜头');
});

test('文字契约：保留/替换/删除；违禁词过滤；替换缺字时删除；字幕默认删；长度上限 1.5 倍但至少 8 字', () => {
  const texts = collectTexts(shots);
  const items = normalizeContract(texts, { items: [{ id: 't0_0', action: 'replace', text: '和田玉手镯总挑不对？' }, { id: 't1_1', action: 'replace', text: '全网最低价' }] });
  assert.equal(items[0].action, 'replace');
  assert.equal(items[0].text, '和田玉手镯总挑不对？');
  assert.equal(items.find((x) => x.style === '字幕').action, 'delete');
  assert.equal(items.find((x) => x.id === 't1_1').action, 'delete', '含禁用词 → 不上屏');
  assert.deepEqual(checkContract(items), []);
  const short = normalizeContract([{ id: 's', text: '看这里', style: '标签', box: { x: 0.1, y: 0.1, w: 0.8, h: 0.06 } }], { items: [{ id: 's', action: 'replace', text: '一二三四五六七八九十十一' }] });
  assert.equal([...short[0].text].length, 8, '4 个字的原文也允许写到 8 个字（排版统一另做）');
});

test('全片风格锚：缺字段补默认、非法颜色和越界位置被纠正、旧的 4 个词能合进来', () => {
  const a = normalizeStyleAnchor(null);
  assert.equal(a.textStyle.title.color, '#FFFFFF');
  assert.equal(a.textStyle.title.anim, 'pop');
  assert.equal(a.textStyle.subtitle.size, 'medium');
  assert.equal(a.textStyle.emphasis.color, '#FFE14D');
  assert.deepEqual([a.layout.titleY, a.layout.subtitleY], [0.1, 0.76]);
  for (const k of ['color', 'lighting', 'composition', 'mood']) assert.ok(a[k], `缺少顶层 ${k}`);
  const b = normalizeStyleAnchor({ textStyle: { title: { color: 'red', stroke: 'none', anim: 'blink', size: 'huge' } }, layout: { titleY: 0.9, subtitleY: 0.95, align: 'right' } });
  assert.equal(b.textStyle.title.color, '#FFFFFF');
  assert.equal(b.textStyle.title.stroke, '#000000');
  assert.equal(b.textStyle.title.anim, 'pop');
  assert.equal(b.textStyle.title.size, 'large');
  assert.equal(b.layout.titleY, 0.4);
  assert.equal(b.layout.subtitleY, 0.82);
  assert.equal(b.layout.align, 'center');
  const c = normalizeStyleAnchor({ look: {} }, { color: '暖调、低饱和', lighting: '柔和自然光', composition: '居中', mood: '温柔' });
  assert.equal(c.color, '暖调、低饱和');
  assert.equal(c.look.mood, '温柔');
  assert.equal(normalizeStyleAnchor({ textStyle: { title: { color: '#ffe14d' } } }).textStyle.title.color, '#FFE14D', '大小写都行');
});

const anchor = normalizeStyleAnchor({
  layout: { titleY: 0.12, subtitleY: 0.74 },
  textStyle: { title: { color: '#FFFFFF', stroke: '#000000', anim: 'zoom' }, emphasis: { color: '#FFE14D', anim: 'pop' } },
});
const contract = [
  { id: 'a', action: 'replace', text: '手镯怎么挑', style: '标题', start: 0, end: 2, box: { x: 0.1, y: 0.05, w: 0.8, h: 0.06 } },
  { id: 'b', action: 'replace', text: '先看上手', style: '标签', start: 0, end: 2, box: { x: 0.2, y: 0.06, w: 0.6, h: 0.05 } },
  { id: 'c', action: 'replace', text: '专场价', style: '价格', start: 2.5, end: 4, box: { x: 0.2, y: 0.66, w: 0.6, h: 0.05 } },
  { id: 'd', action: 'delete', text: '', style: '标题', start: 0, end: 1, box: { x: 0.2, y: 0.3, w: 0.6, h: 0.05 } },
  { id: 'e', action: 'keep', text: '这是原字幕', style: '字幕', start: 0, end: 1, box: { x: 0.1, y: 0.78, w: 0.8, h: 0.05 } },
];

test('花字统一排版：同类同样式、都在安全区、时间重叠的不打架、输入相同输出就相同', () => {
  const out = styledOverlays(contract, anchor);
  assert.equal(out.length, 3, 'delete 和字幕类不叠');
  for (const o of out) {
    assert.ok(o.box.y >= 0.06 - 1e-9, `花字太高了：${o.text} y=${o.box.y}`);
    assert.ok(o.box.y <= 0.70 + 1e-9, `花字太低了：${o.text} y=${o.box.y}`);
    assert.ok(o.box.y + o.box.h <= 0.82 + 1e-9);
    const isTitle = o.text === '手镯怎么挑';
    assert.equal(o.color, isTitle ? '#FFFFFF' : '#FFE14D');
    assert.equal(o.stroke, '#000000');
    assert.equal(o.anim, isTitle ? 'zoom' : 'pop');
    assert.ok(o.end >= o.start + 0.6 - 1e-9, '最短 0.6 秒');
  }
  for (const x of out) for (const y of out) {
    if (x === y || !(x.start < y.end && y.start < x.end)) continue;
    assert.ok(x.box.y + x.box.h <= y.box.y + 1e-9 || y.box.y + y.box.h <= x.box.y + 1e-9, `时间重叠却叠在一起了：${x.text} / ${y.text}`);
  }
  assert.deepEqual(styledOverlays(contract, anchor), out, '同一输入两次结果一致');
  const more = styledOverlays([...contract, { id: 'f', action: 'replace', text: '再看光泽', style: '标签', start: 5, end: 7, box: { x: 0.2, y: 0.3, w: 0.6, h: 0.05 } }], anchor);
  const tags = more.filter((o) => ['先看上手', '再看光泽'].includes(o.text));
  assert.equal(new Set(tags.map((o) => `${o.color}|${o.stroke}|${o.anim}`)).size, 1, '同类只有一种样式');
});

test('字幕位置和样式取风格锚（没有锚就用默认，不超出安全区）', () => {
  const s = styledSubtitle(anchor, contract);
  assert.equal(s.y, 0.74);
  assert.equal(s.color, '#FFFFFF');
  assert.equal(s.bold, true);
  assert.equal(styledSubtitle(null, contract).y, 0.82, '没有锚就用原字幕框底边（0.83，压回安全区 0.82）');
  assert.equal(styledSubtitle(null, []).y, 0.76, '原片没有字幕就用默认位置');
  assert.equal(styledSubtitle({ layout: { subtitleY: 0.99 } }, contract).y, 0.82);
});

test('两条渲染路径：默认干净画面 + 代码叠字；切到 model 时让模型直接写字（样式统一、位置大致参考）', () => {
  const engine = { refLabel: (i) => `@图片${i + 1}` };
  const items = normalizeContract(collectTexts(shots), { items: [{ id: 't0_0', action: 'replace', text: '和田玉手镯总挑不对？' }] });
  const seg = { start: 0, end: 3, duration: 3 };
  const segTexts = textsInSegment(items, seg);
  const base = { contract: null, engine, person: { mode: 'none', images: [] }, products: [], relay: null, productName: '手镯' };
  const a = buildPrompt({ ...base, textMode: 'overlay', segTexts });
  // D83：干净画面用正向写法（skill 的否定卡：写「不要文字」反而召唤文字）
  assert.match(a, /全片画幅保持干净/);
  assert.doesNotMatch(a, /不要出现任何文字/);
  assert.doesNotMatch(a, /和田玉手镯总挑不对/);
  const b = buildPrompt({ ...base, textMode: 'model', segTexts });
  assert.match(b, /在画面里写出以下文字.*「和田玉手镯总挑不对？」/);
  assert.match(b, /全片用统一的字体样式/);
  assert.match(modelTextPrompt([]), /不要出现任何文字/);
});

test('ASS：字幕样式默认和改动前一致；传了 subtitleStyle 就按全片统一的样子写', () => {
  assert.equal(assColor('#FFE14D'), '&H004DE1FF');
  const plain = buildAss([{ text: '字幕', start: 0, end: 1 }], {}).split('\n').find((l) => l.startsWith('Style: Default'));
  assert.ok(plain.includes(',&H00FFFFFF,&H00FFFFFF,&H00141414,&H64000000,1,0,0,0,'), '不传 subtitleStyle 时和原来逐字段一致');
  const styled = buildAss([{ text: '字幕', start: 0, end: 1 }], { subtitleStyle: { color: '#FFE14D', stroke: '#000000', bold: false } }).split('\n').find((l) => l.startsWith('Style: Default'));
  assert.ok(styled.includes(',&H004DE1FF,&H00FFFFFF,&H00000000,&H64000000,0,0,0,0,'));
  const ass = buildAss([{ text: '字幕', start: 0, end: 1 }], { overlays: [{ text: 'a', start: 0, end: 1, box: { x: 0, y: 0, w: 1, h: 0.1 } }], subtitleY: 0.83 });
  assert.match(ass, /Style: Flower/);
  assert.match(ass, /,326,1\n/, '字幕底边距对齐统一字幕位置');
});
