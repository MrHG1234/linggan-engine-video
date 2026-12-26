// 2026-12-18：口播作品改成「视频模型照原片的人开口说新稿子」（用户给的提示词模板），不再配音 + 对口型。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt, tailPrompt } from '../src/pipeline/render.js';
import { speechLinesOf, speechByModel, voiceChosen } from '../src/pipeline/timeline.js';
import { pickBgm } from '../src/pipeline/compose.js';
import { makeHappyWan } from '../src/providers/video/happywan.js';

const engine = { refLabel: (i) => `@图片${i + 1}`, videoLabel: '@视频1', audioLabel: '@音频1', editOpen: '参考' };

test('SPEECH-1：口播模板——照原片的人说新稿子，字幕花字跟着改；背景换相近场景；没选配音不写音色参考', () => {
  const t = buildPrompt({ engine, person: { mode: 'none', images: [] }, products: [], relay: null, productName: '产品', sceneMode: 'similar', noProduct: true, textMode: 'model', speech: { text: '做直播五年，我搬过三个城市：重庆、杭州、广州。', voiceRef: '' } });
  assert.ok(t.startsWith('参考@视频1，保持人物的动作和神态，将口播稿改成："做直播五年，我搬过三个城市：重庆、杭州、广州。"，若有字幕和花字，根据口播稿的内容同步更改字幕和花字，不要乱码。'), t);
  assert.match(t, /背景换成与@视频1同类型、氛围相近的场景/);
  assert.doesNotMatch(t, /音色参考/);
  assert.doesNotMatch(t, /口型.*不变|文字：/, '不再要求保持原口型、不再另写文字那一行');
  // 选了配音：注入「人物音色参考@音频1」
  const v = buildPrompt({ engine, person: { mode: 'none', images: [] }, products: [], relay: { url: 'x' }, productName: '产品', sceneMode: 'similar', noProduct: true, speech: { text: '你好。', voiceRef: '@音频1' } });
  assert.match(v, /将口播稿改成："你好。"，人物音色参考@音频1，若有字幕和花字/);
  assert.match(v, /@图片1是上一段的最后一帧/);
  // 这一段没话说：照旧的写法
  const q = buildPrompt({ engine, person: { mode: 'none', images: [] }, products: [], relay: null, productName: '产品', speech: { text: '' } });
  assert.match(q, /保持@视频1中的人物/);
});

test('SPEECH-2：句子按开口时间归段，一句只归一段；最后一段收下剩下的', () => {
  const lines = [{ text: 'A。', start: 0, end: 5.1 }, { text: 'B。', start: 5.3, end: 11.8 }, { text: 'C。', start: 12, end: 12.8 }, { text: 'D。', start: 30, end: 33 }];
  assert.equal(speechLinesOf(lines, { start: 0, end: 4.5 }).text, 'A。');
  assert.equal(speechLinesOf(lines, { start: 0, end: 4.5 }).end, 5.1, '生成时长要够把 A 说完');
  assert.equal(speechLinesOf(lines, { start: 4.5, end: 22.7 }).text, 'B。C。');
  assert.equal(speechLinesOf(lines, { start: 22.7, end: 28 }, { last: true }).text, 'D。');
  assert.equal(speechLinesOf(lines, { start: 22.7, end: 28 }).text, '');
});

test('SPEECH-3：开关——用客户口播稿的作品默认模型开口；settings.speechMode=tts 退回配音；选没选配音看 voiceId', () => {
  assert.equal(speechByModel(null, { storyboard: { timeline: { custom: true } }, settings: {} }), true);
  assert.equal(speechByModel(null, { storyboard: { timeline: { custom: true } }, settings: { speechMode: 'tts' } }), false);
  assert.equal(speechByModel(null, { storyboard: { timeline: null }, settings: {}, mentions: {} }), false);
  assert.equal(voiceChosen({ settings: { voiceId: 'zh_male_m191_uranus_bigtts' } }), true);
  assert.equal(voiceChosen({ settings: {} }), false);
});

test('SPEECH-4：成片音乐——口播作品用每段自带的声音（不再叠原片伴奏）；客户上传了音乐照用', () => {
  assert.deepEqual(pickBgm({ opts: {}, src: { hasAudio: true }, modelAudio: true }), { kind: 'model' });
  assert.equal(pickBgm({ opts: { bgm: { mode: 'upload', assetId: 'a1' } }, src: {}, modelAudio: true }).kind, 'upload');
  assert.equal(pickBgm({ opts: { bgm: { mode: 'none' } }, src: {}, modelAudio: true }).kind, 'none');
});

test('SPEECH-5：HappyWan 带参考音频 → media 里 reference_audio；续拍也开口说', () => {
  const hw = makeHappyWan({ video: { happywan: { baseUrl: 'https://x.maas.aliyuncs.com', apiKey: 'k', model: 'happywan' } } });
  const b = hw.buildBody({ prompt: 'p', videoUrl: 'https://v/1.mp4', images: [{ url: 'https://i/1.jpg' }], audios: [{ url: 'https://a/1.m4a' }], resolution: '720p', durationSec: 5.4 });
  assert.deepEqual(b.input.media.map((m) => m.type), ['reference_video', 'reference_image', 'reference_audio']);
  assert.equal(b.parameters.duration, 5);
  assert.equal(hw.audioLabel, '@音频1');
  assert.match(tailPrompt({ speech: '我是邹哥。' }), /对着镜头把口播稿说完："我是邹哥。"/);
});

test('SPEECH-6：口播作品要等配音排好每句时间（timeline.final）才开始生成段', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/pipeline/render.js', import.meta.url), 'utf8');
  const i = src.indexOf("if (speechByModel(S, p) && !S.project(p.id).storyboard?.timeline?.final)");
  const j = src.indexOf("if (seg.kind === 'tail') return await renderTailSegment");
  assert.ok(i > 0 && i < j, '等待要在开始生成（含片尾续拍）之前');
  assert.match(src.slice(i, j), /等配音把每句的时间排好/);
});

test('SPEECH-7：口播提示词也走 skill 优化；口播稿原文 / 音色参考被改了就退回模板原文', async () => {
  const { optimizeVideoPrompt } = await import('../src/pipeline/render.js');
  const { PROMPTS } = await import('../src/prompts/index.js').catch(() => ({}));
  const text = '做直播五年，我搬过三个城市：重庆、杭州、广州。';
  const draft = `参考@视频1，保持人物的动作和神态，将口播稿改成："${text}"，人物音色参考@音频1，若有字幕和花字，根据口播稿的内容同步更改字幕和花字，不要乱码。`;
  const eng = { name: 'happywan', label: '万相', promptSkill: 'wan3-prompt-optimizer', videoLabel: '@视频1' };
  const logs = [];
  const ctx = { log: (m) => logs.push(m), warn: (m) => logs.push(`W:${m}`) };
  const run = async (out) => {
    let seen = null;
    const S = { cfg: { videoPrompt: {} }, llm: async (_c, task, args) => { seen = args; return { prompt: out, notes: '' }; } };
    const r = await optimizeVideoPrompt(S, ctx, { engine: eng, draft, roles: [], segIdx: 0, st: {}, save: () => {}, mustKeep: [text, '人物音色参考@音频1'] });
    return { r, seen };
  };
  // 原文都在 → 用优化后的
  const good = `参考@视频1，人物保持动作神态，口播稿改为："${text}"，人物音色参考@音频1，字幕花字同步更新，无乱码。`;
  const a = await run(good);
  assert.equal(a.r.prompt, good);
  assert.deepEqual(a.seen.mustKeep, [text, '人物音色参考@音频1'], '要原样保留的原文交给优化器');
  // 口播稿被改了一个字 → 退回草稿
  const b = await run(`参考@视频1，口播稿改为："做直播五年，我去过三个城市：重庆、杭州、广州。"，人物音色参考@音频1。`);
  assert.equal(b.r.prompt, draft);
  assert.match(b.r.opt.problem, /口播稿 \/ 音色参考被改动/);
  // 音色参考被删 → 退回草稿
  const c = await run(`参考@视频1，口播稿改为："${text}"。`);
  assert.equal(c.r.prompt, draft);
  // 优化器的规则：口播作品不再写「不写台词」
  const { getPrompt } = await import('../src/prompts/index.js');
  const built = (getPrompt ? getPrompt('videoPromptOptimize') : PROMPTS.videoPromptOptimize).build({ draft, mustKeep: [text] });
  assert.doesNotMatch(built.system, /不写声音设计和台词/);
  assert.match(built.system, /一字不改地保留/);
});

test('SPEECH-8：分句一次定死 + 检查——每句正好归一段；有重复 / 遗漏就不生成', async () => {
  const { planSpeech, checkSpeechPlan } = await import('../src/pipeline/timeline.js');
  const lines = [{ text: 'A。', start: 0, end: 5.2 }, { text: 'B。', start: 5.48, end: 12.2 }, { text: '', start: 12.2, end: 12.2 }, { text: 'C。', start: 12.4, end: 13.3 }, { text: 'D。', start: 40, end: 41 }];
  const segs = [{ idx: 0, start: 0, end: 4.5 }, { idx: 1, start: 4.5, end: 22.68 }, { idx: 2, start: 22.68, end: 35.39 }];
  const by = planSpeech(lines, segs);
  assert.deepEqual(by, { 0: [0], 1: [1, 3], 2: [4] }, '按开口时间归段；最后一段收下剩下的；空句不算');
  assert.deepEqual(checkSpeechPlan(by, lines), []);
  // 12-18 真机的情况：第 2 句被第 1、2 段都分到
  const dup = checkSpeechPlan({ 0: [0, 1], 1: [1, 3], 2: [4] }, lines);
  assert.equal(dup.length, 1);
  assert.match(dup[0], /第 2 句「B。」被第 1、2 段重复说/);
  const miss = checkSpeechPlan({ 0: [0], 1: [3], 2: [4] }, lines);
  assert.match(miss[0], /第 2 句「B。」没分到任何一段/);
});

test('SPEECH-9：口播核对——听到的和该说的比，多说 / 漏说 / 错字多了不合格；标点空格不算', async () => {
  const { speechDiff } = await import('../src/pipeline/render.js');
  const expect = '做直播五年，我搬过三个城市：重庆、杭州、广州。';
  assert.equal(speechDiff(expect, '做直播五年我搬过三个城市重庆杭州广州').ok, true, '只差标点 → 合格');
  assert.equal(speechDiff(expect, '做直播五年，我搬过三个城市，重庆杭州广州。').cer, 0);
  const twice = speechDiff('到广州第一个月我就发现一件事', '到广州第一个月我就发现一件事，到广州第一个月我就发现一件事');
  assert.equal(twice.ok, false); assert.ok(twice.ratio > 1.3, '同一句说了两遍');
  assert.equal(speechDiff(expect, '做直播五年').ok, false, '漏说了');
  assert.equal(speechDiff(expect, '做直播五年，我搬过三个城市：重量、航州、光州。').ok, true, '错 3 个字（约 17%）还在容忍范围');
  assert.equal(speechDiff(expect, '做职播无年，我般过山个城事：重量、航州、光州。').ok, false, '错字多了');
});

test('SPEECH-10：读音提示——LLM 挑出容易念错的地方标拼音，加在提示词最后；片段必须是原文里有的；每段只问一次', async () => {
  const { speechReadingLine } = await import('../src/pipeline/render.js');
  const { PROMPTS } = await import('../src/prompts/index.js');
  const text = '22 到 23 那两年，我们公司最多开到 17 个直播间。想招主播、做 MCN 呢？';
  const built = PROMPTS.speechReading.build({ text });
  assert.match(built.system, /多音字/); assert.match(built.system, /M C N/); assert.match(built.user, /22 到 23/);
  let calls = 0;
  const S = { cfg: { videoPrompt: {}, llm: { models: { script: 'm' } } }, llm: async () => { calls++; return { items: [
    { text: '22 到 23', pinyin: 'èr shí èr dào èr shí sān' }, { text: 'MCN', pinyin: 'M C N' },
    { text: '不在原文里', pinyin: 'xx' }, { text: '17 个', pinyin: '' },
  ] }; } };
  const ctx = { log() {}, warn() {} };
  const st = {};
  const line = await speechReadingLine(S, ctx, { idx: 3 }, text, st, () => {});
  assert.equal(line, '读音（按拼音念）：「22 到 23」念 èr shí èr dào èr shí sān；「MCN」念 M C N。');
  assert.equal(await speechReadingLine(S, ctx, { idx: 3 }, text, st, () => {}), line);
  assert.equal(calls, 1, '同一段同一份稿子只问一次');
  // 关掉 / 出错：不加
  assert.equal(await speechReadingLine({ ...S, cfg: { ...S.cfg, videoPrompt: { speechReading: false } } }, ctx, { idx: 0 }, text, {}, () => {}), '');
  assert.equal(await speechReadingLine({ ...S, llm: async () => { throw new Error('超时'); } }, ctx, { idx: 0 }, text, {}, () => {}), '');
});

test('SPEECH-11：多音字由代码点名、模型逐处给读音（「直播这行为什么」的「行」念 háng）；模型自己挑的只留数字 / 符号 / 英文', async () => {
  const { polyphoneSpots, speechReadingLine } = await import('../src/pipeline/render.js');
  const text = '那一刻我才搞明白，直播这行为什么永远做不大。第一，退货率。';
  const spots = polyphoneSpots(text);
  assert.deepEqual(spots.map((x) => `${x.char}@${x.context}`), ['行@这行为', '为@行为什', '率@货率'], '标点不进定位片段');
  let seen = null;
  const S = { cfg: { videoPrompt: {}, llm: { models: { script: 'm' } } }, llm: async (_c, _t, params) => { seen = params; return { chars: [{ n: 1, pinyin: 'háng' }, { n: 2, pinyin: 'wèi' }, { n: 3, pinyin: 'lǜ' }], items: [{ text: '直播', pinyin: 'zhí bō' }, { text: '退货率', pinyin: 'tuì huò lǜ' }] }; } };
  const line = await speechReadingLine(S, { log() {}, warn() {} }, { idx: 1 }, text, {}, () => {});
  assert.deepEqual(seen.polyphones.map((x) => x.n), [1, 2, 3], '点名清单交给模型');
  assert.equal(line, '读音（按拼音念）：「这行为」的「行」念 háng；「行为什」的「为」念 wèi；「货率」的「率」念 lǜ。');
  // 模型漏了一处：照样用给了的，记一条提醒
  const warns = [];
  const S2 = { ...S, llm: async () => ({ chars: [{ n: 1, pinyin: 'háng' }] }) };
  const l2 = await speechReadingLine(S2, { log() {}, warn: (m) => warns.push(m) }, { idx: 1 }, text, {}, () => {});
  assert.equal(l2, '读音（按拼音念）：「这行为」的「行」念 háng。');
  assert.match(warns[0], /「行为什」、「货率」/);
});

test('SPEECH-12：Seedream 不认 sequential_image_generation（400）→ 去掉这个参数再请求一次；其它错误照常抛', async () => {
  const { makeSeedream } = await import('../src/providers/misc/index.js');
  const bodies = [];
  const mk = (failMsg) => async (url, init) => {
    if (/images\/generations/.test(url)) {
      const b = JSON.parse(init.body); bodies.push(b);
      if (failMsg && 'sequential_image_generation' in b) return new Response(JSON.stringify({ error: { code: 'InvalidParameter', message: failMsg } }), { status: 400, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ data: [{ url: 'https://img/x.jpg' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(Buffer.from('jpg'), { status: 200 });
  };
  const cfg = { ark: { baseUrl: 'https://ark', apiKey: 'k' }, image: { model: 'doubao-seedream-5-0-pro' } };
  const r = await makeSeedream(cfg, { fetchImpl: mk('The parameter `sequential_image_generation` specified in the request is not valid') }).edit({ prompt: 'p', images: ['data:x'] });
  assert.equal(String(r.buffer), 'jpg');
  assert.equal(bodies.length, 2); assert.ok(!('sequential_image_generation' in bodies[1]));
  bodies.length = 0;
  await assert.rejects(makeSeedream(cfg, { fetchImpl: mk('size is invalid') }).edit({ prompt: 'p', images: ['data:x'] }));
  assert.equal(bodies.length, 1, '别的参数错误不重试');
});

test('SPEECH-13：口播模板默认原样提交（不交给 skill 改写）；同时在跑的段有上限', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/pipeline/render.js', import.meta.url), 'utf8');
  assert.match(src, /\(speechArg \|\| \(spReq && mute\)\) && !S\.cfg\.videoPrompt\?\.optimizeSpeech\s*\n\s*\? \{ prompt: draft, opt: \{ skipped: 'speech-template' \} \}/);
  const i = src.indexOf("COUNT(DISTINCT segment_id) n FROM candidates WHERE project_id=? AND status='running'");
  const j = src.indexOf('const r = await engine.submit({ prompt, videoUrl, images, audios');
  assert.ok(i > 0 && i < j, '提交前先数同时在跑的段');
  const { loadConfig } = await import('../src/config.js');
  const c = loadConfig();
  assert.equal(c.videoPrompt.optimizeSpeech, false);
  assert.equal(c.video.segmentConcurrency, 3);
});

test('PERSON-1：HappyWan 换指定人——人物照片排在最前面发过去，提示词写「换成@图片1、@图片2中的人物」', async () => {
  const { buildPrompt, imageRolesOf } = await import('../src/pipeline/render.js');
  const engine = { refLabel: (i) => `@图片${i + 1}`, videoLabel: '@视频1', editOpen: '参考' };
  const person = { mode: 'asset', images: [{ url: 'https://p/1.jpg' }, { url: 'https://p/2.jpg' }] };
  const t = buildPrompt({ engine, person, products: [{ productIdx: 0 }], relay: null, productName: '黑色镶边旗袍', sceneMode: 'keep' });
  assert.match(t, /把@视频1中的人物换成@图片1、@图片2中的人物/);
  assert.match(t, /将@图片3中的黑色镶边旗袍替换进@视频1/, '产品图排在人物照片后面');
  const roles = imageRolesOf({ engine, person, products: [{}], relay: null, productName: '旗袍' });
  assert.deepEqual(roles.map((r) => r.label), ['@图片1', '@图片2', '@图片3']);
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/pipeline/render.js', import.meta.url), 'utf8');
  assert.match(src, /\? \[\.\.\.personPhotos, \.\.\.\(await fallbackImages\(S, products, relayKey, scene\)\)\]/);
});

test('OUTFIT-REF：参考窗口——不到 2 秒的段以它为中心从原片取 2 秒当参考；碰到片头片尾往另一边挪；够长的段不取', async () => {
  const { refWindow } = await import('../src/pipeline/analyze.js');
  assert.deepEqual(refWindow({ start: 5.2, end: 5.72 }, 8.846), { start: 4.46, end: 6.46 });
  assert.deepEqual(refWindow({ start: 7.8, end: 8.846 }, 8.846), { start: 6.846, end: 8.846 }, '片尾往前挪');
  assert.deepEqual(refWindow({ start: 0, end: 0.5 }, 8.846), { start: 0, end: 2 }, '片头往后挪');
  assert.equal(refWindow({ start: 0, end: 4.163 }, 8.846), null);
  assert.equal(refWindow({ start: 0, end: 1 }, 1.2).end, 1.2, '原片本身不到 2 秒：取整条');
});

test('OUTFIT-ENGINE：参考视频不到 4 秒的段直接用 HappyWan（Seedance 视频编辑要求参考 4~30 秒）', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/pipeline/render.js', import.meta.url), 'utf8');
  assert.match(src, /const hwShort = clipLen < 4 - 0\.01 \? S\.providers\.video\.get\?\.\('happywan'\) : null;/);
  assert.match(src, /\|\| hwSpeech \|\| hwShort \|\| S\.providers\.video\.primary/);
  assert.match(src, /const viaUrl = engine !== engine0 \|\| engine === hwSpeech \|\| engine === hwShort \|\| engine\.name === 'happywan';/);
});

test('ENGINE-HW：默认主引擎是万相（HappyWan）；用 HappyWan 时一律发公网地址和人物照片', async () => {
  const { readFileSync } = await import('node:fs');
  const cfgSrc = readFileSync(new URL('../src/config.js', import.meta.url), 'utf8');
  assert.match(cfgSrc, /env\('VIDEO_PROVIDERS', 'happywan'\)/);
  const src = readFileSync(new URL('../src/pipeline/render.js', import.meta.url), 'utf8');
  assert.match(src, /\|\| engine\.name === 'happywan';/);
});
