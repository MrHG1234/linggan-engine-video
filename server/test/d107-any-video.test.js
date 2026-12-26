// D107（2026-12-25 用户：「要保证什么视频都能准确的换成功」）：擦字不留糊带 / 字幕按说话拆短句不出画 / 画外旁白人物不开口 / 相近场景换掉标志物 / 原片没展示产品就不加 / 没换对要提醒
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alignCaptions, bareText, calibrateSentences, captionLines, fixByCaptions, refineCaptions, splitLongChunks } from '@lj/shared';
import { coverHeadFlash, detectShots, dissolvesOf, ffmpeg, headFlash, probe } from '@lj/media';
import { buildTextPlan, captionCapacity, erasePlanFor, eraseRegionsFor, fitInFrame, frameLines, ghostText, mergeTracks, parseOcr, sameText } from '../src/pipeline/text-plan.js';
import { dissolveSeams, planShotChunks, shotGenSec, voiceoverWork } from '../src/pipeline/timeline.js';
import { anchorPlan, anchorProblems, anchorTime, checkSubtitles, doingOf, hairOf, sceneFrames, sceneParts, segScenes, speechAnchorPrompt, speechPrompt } from '../src/pipeline/speech-plan.js';
import { decideVideoType, speakerOf, speakerTimes, speakerVerdict, voiceoverOf } from '../src/pipeline/video-type.js';
import { applyVoiceKind, combineSpeech, speechVerdict } from '../src/pipeline/analyze.js';
import { eraseJobOf, tailPrompt } from '../src/pipeline/render.js';
import { composeChecks, defaultVoiceId, voiceParams } from '../src/pipeline/compose.js';
import { makeTextEraser, makeVoiceKind } from '../src/providers/misc/index.js';
import { PROMPTS } from '../src/prompts/index.js';

// 12-25 线上 prj_c064d0cb 的旁白：原片只量出 2 个字幕段，结果两条字幕各三十几个字、两头出画
const SAY = '心宽一寸，路就宽一丈。你给出去的每一份善意，都不会白费，会在往后的日子里，慢慢开出花来。不必急着问结果，守住本心，做好眼前事，前路自有清风。';

test('D107-1 字幕拆短句：按标点拆、不超过上限、一字不差；太长的短句切在词之间；零碎短句并进旁边', () => {
  const ls = captionLines(SAY);
  assert.deepEqual(ls.slice(0, 4), ['心宽一寸', '路就宽一丈', '你给出去的每一份善意', '都不会白费']);
  assert.equal(bareText(ls.join('')), bareText(SAY));
  const long = '我教了一整年的男生怎么样才能快速变帅又不用花很多钱去做护理的方法';
  const cut = captionLines(long, { max: 12 });
  assert.ok(cut.every((x) => [...x].length <= 12), cut.join('/')); assert.equal(cut.join(''), long);
  assert.ok(!cut.some((x) => /^[的了着样]/.test(x)), '不把「样 / 的」甩到下一条开头');
  assert.deepEqual(captionLines('哈喽，我们这套手镯，好看吧。', { max: 14 }), ['哈喽 我们这套手镯 好看吧']);
  assert.equal(bareText(captionLines('哈喽，我们这套手镯，好看吧。').join('')), '哈喽我们这套手镯好看吧');
  assert.deepEqual(captionLines(''), []);
});

test('D107-2 字幕段没量全（10 句只量出 2 段）→ 按标点拆，不再出两条超长字幕；模型拆的太长也拆短', () => {
  const r = checkSubtitles(null, [{ from: 0, to: 8 }, { from: 8, to: 16 }], SAY);
  assert.equal(r.subs.length, 10); assert.equal(bareText(r.subs.map((x) => x.text).join('')), bareText(SAY));
  assert.equal(r.subs[0].from, 0); assert.equal(r.subs.at(-1).to, 16);
  assert.ok(r.subs.every((x, i) => x.to > x.from && (!i || x.from >= r.subs[i - 1].to - 1e-6)));
  const f = refineCaptions([{ from: 0, to: 8, text: '心宽一寸路就宽一丈你给出去的每一份善意都不会白费', highlight: '善意' }], SAY, { max: 14 });
  assert.equal(f.length, 4); assert.equal(f[2].highlight, '善意'); assert.equal(f[0].highlight, '');
  assert.deepEqual(refineCaptions([{ text: '我们这套满钻复古手镯' }], '我们这套满钻复古手镯。'), [{ text: '我们这套满钻复古手镯' }], '不长的原样留着');
});

test('D107-3 字幕时间跟着声音走：多念一个字、个别字听错也对得上；差太多返回 null 退回按停顿估', () => {
  const words = [...'心宽一寸'].map((w, i) => ({ w, s: 1 + i * 0.25, e: 1.25 + i * 0.25 })).concat([...'路就宽一帐'].map((w, i) => ({ w, s: 2.6 + i * 0.25, e: 2.85 + i * 0.25 })), [...'你给给出去的'].map((w, i) => ({ w, s: 5 + i * 0.25, e: 5.25 + i * 0.25 })));
  const t = alignCaptions(['心宽一寸', '路就宽一丈', '你给出去的'], words, { start: 0, end: 8 });
  assert.ok(Math.abs(t[0].start - 0.95) < 0.02 && Math.abs(t[1].start - 2.55) < 0.02 && Math.abs(t[2].start - 4.95) < 0.02, JSON.stringify(t));
  assert.ok(t[1].end < 4.6, '两句之间空得久，字幕先收掉');
  assert.ok(t[2].end < 7.2, '最后一句说完就收');
  assert.equal(alignCaptions(['完全是另外一段话'], words), null);
  assert.equal(alignCaptions(['心宽一寸'], []), null);
});

test('D107-4 成片字幕：不出画、跟原片每条的长短走；标题太宽缩小、靠边往里挪', async () => {
  const tracks = [{ kind: '字幕', text: '让人三尺', box: [0.36, 0.76, 0.64, 0.8], start: 1, end: 3, color: '#FFFFFF' }, { kind: '字幕', text: '都是你日积月累的', box: [0.22, 0.76, 0.78, 0.8], start: 7, end: 9 }, { kind: '标题', text: '标题', box: [0.7, 0.1, 0.98, 0.2], start: 0, end: 3 }];
  const plan = await buildTextPlan({ width: 1080, height: 1920, duration: 16, tracks, segs: [{ from: 0, to: 16, newStart: 0, newDur: 16, text: SAY, plan: { subs: [{ text: bareText(SAY).slice(0, 33) }, { text: bareText(SAY).slice(33) }], others: [{ action: 'replace', orig: '标题', kind: '标题', text: '这是一条特别特别长的新标题文字放不下', from: 0, to: 3 }] } }] });
  const subs = plan.items.filter((x) => x.type === 'subtitle');
  assert.ok(subs.length >= 10, `${subs.length} 条`);
  assert.equal(bareText(subs.map((x) => x.text).join('')), bareText(SAY));
  const cap = captionCapacity(subs[0].size, 1080, 1920);
  assert.ok(subs.every((x) => [...x.text].length <= Math.min(cap, 12)), subs.map((x) => x.text).join('/'));
  const em = (size) => ((size * 1920) / 0.8 / 1.448) / 1080;
  for (const x of plan.items) { const half = ([...x.text].length * em(x.size)) / 2; assert.ok(x.cx - half >= 0.02 && x.cx + half <= 0.98, `「${x.text}」出画了`); }
  assert.equal(fitInFrame({ text: '短', size: 0.03, cx: 0.5 }, 1080, 1920).size, 0.03, '放得下就不动');
});

test('D107-5 擦字区域：字幕放宽到整行、上下两处字幕不并成半个屏幕、最多 20 块；画中画里的字不碰、压在上面的照擦', () => {
  const T = (kind, box, start = 0, end = 10) => ({ kind, box, start, end });
  const r = eraseRegionsFor([T('字幕', [0.3, 0.76, 0.7, 0.8]), T('字幕', [0.2, 0.765, 0.8, 0.805], 4, 6), T('字幕', [0.3, 0.1, 0.7, 0.14]), T('彩带', [0, 0, 1, 1]), T('画中画', [0, 0, 1, 1])], 0, 10);
  assert.equal(r.length, 2); assert.ok(r.every((x) => x.h < 0.1 && x.x < 0.05 && x.x + x.w > 0.95));
  assert.ok(eraseRegionsFor(Array.from({ length: 30 }, (_, i) => T('花字', [0.03 * i, 0.03 * i, 0.03 * i + 0.02, 0.03 * i + 0.02])), 0, 10).length <= 20);
  // OCR 读到录屏里的「作品 175」：不当花字；压在录屏上的字幕照记
  const ls = frameLines(1, [{ text: '作品 175', box: [0.1, 0.12, 0.3, 0.14] }, { text: '我教了一整年', box: [0.2, 0.7, 0.8, 0.74] }], [{ kind: '画中画', box: [100, 50, 900, 950] }, { kind: '字幕', box: [200, 700, 800, 740] }]);
  assert.deepEqual(ls.map((x) => x.kind).sort(), ['字幕', '画中画'].sort());
  // 有画中画：分时间段，小窗在的时候只圈字幕那一小块
  const p = erasePlanFor([T('画中画', [0.1, 0.05, 0.9, 0.95], 2, 5), T('字幕', [0.3, 0.7, 0.7, 0.74], 0, 10)], 0, 10);
  assert.deepEqual(p.segments.map((x) => [x.start, x.end]), [[0, 2], [2, 5], [5, 10]]);
  assert.ok(p.segments[1].boxes[0].w < 0.5 && p.segments[0].boxes[0].w > 0.9);
  assert.equal(erasePlanFor([], 0, 10), null);
  assert.ok(erasePlanFor([T('字幕', [0.3, 0.7, 0.7, 0.74])], 0, 10).boxes);
});

test('D107-6 去字服务：提交区域 → 轮询 → 下载；没配 Key / 选 local 就不启用（退回本地抹糊）；听声音服务解析结果', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-d107-'));
  const calls = [];
  const res = (o) => ({ ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), text: async () => JSON.stringify(o), json: async () => o, arrayBuffer: async () => new TextEncoder().encode('MP4').buffer });
  const fetchImpl = async (u, o = {}) => { calls.push({ u: String(u), body: o.body ? JSON.parse(o.body) : null }); if (/erase-video-subtitle-pro/.test(u)) return res({ success: true, task_id: 't1' }); if (/tasks\/t1/.test(u)) return res({ status: 'completed', result: { video_url: 'https://x/out.mp4', duration: 16 } }); return res({}); };
  const er = makeTextEraser({ textErase: { provider: 'volc-mediakit', pricePerMin: 1 }, mediakit: { apiKey: 'k' } }, { fetchImpl, pollMs: 1, sleep: async () => {} });
  const r = await er.erase({ url: 'https://x/in.mp4', boxes: [{ x: 0.04, y: 0.75, w: 0.92, h: 0.06 }], out: join(dir, 'o.mp4'), durationSec: 30 });
  assert.equal(r.cost.yuan, 0.5);
  assert.deepEqual(calls[0].body.erase_ratio_location, [{ top_left_x: 0.04, top_left_y: 0.75, bottom_right_x: 0.96, bottom_right_y: 0.81 }]); assert.equal(calls[0].body.mode, 'Text');
  await er.erase({ url: 'https://x/in.mp4', segments: [{ start: 0, end: 2, boxes: [{ x: 0, y: 0, w: 1, h: 0.1 }] }], out: join(dir, 'o2.mp4'), durationSec: 2 });
  const b2 = calls.filter((x) => /subtitle-pro/.test(x.u))[1].body;
  assert.equal(b2.time_segment_filter.mode, 'selected'); assert.equal(b2.time_segment_filter.segments[0].end_time, 2); assert.equal(b2.erase_ratio_location, undefined, '分时间段时不能再带整段的框');
  // 查进度时断了两次网：接着等，不重新提交（重新提交要再付一次钱）
  let polls = 0, posts = 0;
  const flaky = makeTextEraser({ textErase: { provider: 'volc-mediakit' }, mediakit: { apiKey: 'k' } }, { pollMs: 1, sleep: async () => {}, fetchImpl: async (u, o = {}) => { if (/subtitle-pro/.test(String(u))) posts++; else if (/tasks\/t1/.test(String(u)) && ++polls <= 2) throw new Error('ECONNRESET'); return fetchImpl(u, o); } });
  assert.ok((await flaky.erase({ url: 'https://x/in.mp4', boxes: [{ x: 0, y: 0, w: 1, h: 0.1 }], out: join(dir, 'o3.mp4'), durationSec: 2 })).file); assert.equal(posts, 1);
  assert.equal(makeTextEraser({ textErase: { provider: 'volc-mediakit' }, mediakit: {} }).enabled, false);
  assert.equal(makeTextEraser({ textErase: { provider: 'local' }, mediakit: { apiKey: 'k' } }).enabled, false);
  writeFileSync(join(dir, 'a.mp3'), 'x');
  const sse = 'data: {"choices":[{"delta":{"content":"```json\\n{\\"voice\\":\\"speech\\","}}]}\n\ndata: {"choices":[{"delta":{"content":"\\"confidence\\":0.95,\\"reason\\":\\"旁白\\"}\\n```"}}]}\n\ndata: [DONE]\n';
  const vk = makeVoiceKind({ voiceKind: { provider: 'qwen-omni', model: 'm' }, llm: { apiKey: 'k', baseUrl: 'https://d/v1' } }, { fetchImpl: async () => ({ ok: true, status: 200, text: async () => sse }) });
  const v = await vk.judge({ file: join(dir, 'a.mp3') });
  assert.equal(v.voice, 'speech'); assert.equal(v.confidence, 0.95);
  assert.equal(makeVoiceKind({ voiceKind: { provider: 'none' }, llm: { apiKey: 'k' } }).enabled, false);
});

test('D107-7 国风旁白算有口播：听声音的结论盖过「字太慢像歌词」和只看文字的 AI 拆解；唱的歌仍然不算', () => {
  const sents = [{ start: 0.8, end: 4.2, text: '让人三尺，度己一生。' }, { start: 4.6, end: 11.5, text: '世间所有的福报，都是你日积月累的善良与慈悲。' }, { start: 11.9, end: 15.5, text: '但行好事，莫问前途。' }];
  const det = speechVerdict(sents, 16);
  assert.equal(det.present, false, '只看文字：当成歌词');
  const heard = applyVoiceKind(det, { voice: 'speech', confidence: 1, reason: '清晰朗读' });
  assert.equal(heard.present, true);
  assert.equal(combineSpeech(heard, { hasSpeech: false, reason: '像吟唱' }).present, true, '听过声音，不再被推翻');
  assert.equal(applyVoiceKind({ ...det, present: true }, { voice: 'song', confidence: 0.9 }).present, false);
  assert.deepEqual(applyVoiceKind(det, { voice: 'speech', confidence: 0.5 }), det, '把握不够照旧');
  assert.deepEqual(applyVoiceKind(det, null), det);
  assert.equal(combineSpeech({ present: true, reason: 'x' }, { hasSpeech: false }).present, false, '没听声音：照旧由 AI 拆解复核');
});

test('D107-8 视频类型：人出镜、有人声、嘴没动 → 画外旁白；看嘴有结论时以它为准；看不清不改原来的判断', () => {
  const said = { present: true };
  assert.equal(decideVideoType({ model: { type: 'talk', faceOnCamera: true, talkingToCamera: true }, speech: said, speaker: { talking: false } }).key, 'voice');
  assert.equal(decideVideoType({ model: { type: 'voice', faceOnCamera: true, talkingToCamera: false }, speech: said }).key, 'voice');
  assert.equal(decideVideoType({ model: { type: 'voice', faceOnCamera: true, talkingToCamera: false }, speech: said, speaker: { talking: true } }).key, 'talk');
  assert.equal(decideVideoType({ model: { type: 'talk', faceOnCamera: true, talkingToCamera: true }, speech: said, speaker: { talking: null } }).key, 'talk');
  assert.equal(decideVideoType({ model: { type: 'product', faceOnCamera: false, talkingToCamera: false }, speech: said }).key, 'product', '不露脸的产品解说还是商品换物');
  assert.equal(decideVideoType({ model: { type: 'outfit', faceOnCamera: true, outfitCount: 3 }, speech: said, speaker: { talking: false } }).key, 'outfit');
  assert.deepEqual(speakerTimes([{ start: 1, end: 3 }, { start: 3.2, end: 3.5 }, { start: 4, end: 12 }], 16), [2, 6, 10]);
  assert.equal(speakerVerdict([{ talking: null }]), null); assert.equal(speakerVerdict([{ talking: false }, { talking: false }, { talking: true }]), false); assert.equal(speakerVerdict([{ talking: true }, { talking: false }]), true);
  const sb = { speaker: { talking: true, samples: [{ t: 2, talking: true }, { t: 12, talking: false }] } };
  assert.equal(speakerOf(sb, { start: 0, end: 8 }), 'on'); assert.equal(speakerOf(sb, { start: 8, end: 16 }), 'off', '同一条片子里，有一段是旁白');
  assert.equal(speakerOf(sb, { start: 0, end: 8 }, { videoType: 'voice' }), 'off'); assert.equal(speakerOf({}, { start: 0, end: 8 }), 'on');
});

test('D107-9 旁白提示词：人物不开口、结尾停在原片的样子；没有「看着镜头微笑」；续拍、定妆照也一样', () => {
  const t = speechPrompt({ text: SAY, person: { mode: 'anchor' }, plan: {}, plain: true, voiceover: true, times: [{ from: 0, to: 4, text: '心宽一寸，路就宽一丈。' }], sceneMode: 'similar', scene: '山谷' });
  assert.match(t, /将画外旁白改成："心宽一寸/); assert.match(t, /嘴唇从头到尾自然闭合/); assert.match(t, /0\.0~4\.0秒念「心宽一寸，路就宽一丈。」/);
  assert.doesNotMatch(t, /微笑|看着镜头|人物手里的原来的产品/); assert.match(t, /手里的东西和背景/);
  assert.match(speechPrompt({ text: SAY, person: { mode: 'anchor' }, plan: {} }), /说完后看着镜头微笑/, '出镜口播照旧');
  // 第 2 张定妆照照着第 1 张：发型衣服跟第 1 张走，不再跟模特照片走
  const sp = speechAnchorPrompt({ voiceover: true, scene: 'x', sameNo: 4 }); assert.match(sp, /发型、发色、妆容、首饰和衣服都和图4一模一样/); assert.doesNotMatch(sp, /发型和发色以图1/);
  // 一个镜头跨两个场景：只在本场景那一截里取帧
  assert.equal(anchorTime({ speechScene: { parts: [{ from: 0, to: 3.267, k: 0 }, { from: 3.267, to: 16.022, k: 1 }] }, shots: [{ start: 0, end: 9.8, vision: { faceVisible: true } }, { start: 9.8, end: 16.022, vision: { faceVisible: true } }] }, { idx: 0, start: 0, duration: 16 }, 1), 6.534);
  assert.doesNotMatch(speechAnchorPrompt({ voiceover: true, scene: 'x' }), /看着镜头/); assert.match(speechAnchorPrompt({ scene: 'x' }), /看着镜头/);
  assert.match(tailPrompt({ speech: '前路自有清风。', textMode: 'plan', voiceover: true }), /嘴唇自然闭合，画外的旁白/);
});

test('D107-10 相近场景：按镜头抽画面、分组、换算到每一段；多个场景分时间写、各照各的图', () => {
  const shots = [{ start: 0, end: 2.8 }, { start: 2.8, end: 5.6 }, { start: 5.6, end: 12.5, vision: { faceVisible: true } }, { start: 12.5, end: 16 }];
  const fr = sceneFrames(shots, 16);
  assert.deepEqual(fr.map((x) => x.t), [1.4, 4.2, 7.325, 10.775, 14.25]); assert.equal(fr[0].from, 0); assert.equal(fr.at(-1).to, 16);
  // 叠化转场：系统只认出一个 0~9.8 秒的镜头，里面其实先是山、再是广场
  assert.ok(sceneFrames([{ start: 0, end: 9.8 }, { start: 9.8, end: 16 }], 16).filter((x) => x.t < 2.6).length >= 1);
  assert.ok(sceneFrames(Array.from({ length: 20 }, (_, i) => ({ start: i, end: i + 1 })), 20).length <= 8);
  assert.equal(sceneFrames([], 9).length, 1);
  const parts = sceneParts(fr, [{ images: [1], scene: '远山和竹林。' }, { images: [2, 3, 4, 5], scene: '石板广场，正中一座八角亭' }]);
  assert.deepEqual(parts.map((x) => [x.from, x.to, x.k]), [[0, 2.8, 0], [2.8, 16, 1]]);
  assert.deepEqual(segScenes(parts, 2.6, 16).map((x) => [x.from, x.k]), [[0, 1]].map(([a, k]) => [Math.round((2.8 - 2.6) * 10) / 10 + a, k]), '不到 0.3 秒的边角不算');
  assert.equal(anchorTime({ shots, speechScene: { parts } }, { idx: 0, start: 0, duration: 16 }, 1), 9.05, '第二个场景照看得到脸的那个镜头拍定妆照');
  const t = speechPrompt({ text: SAY, person: { mode: 'anchor' }, plan: {}, voiceover: true, sceneMode: 'similar', scenes: [{ from: 0, to: 2.8, scene: '远山和竹林', label: '@图片1' }, { from: 2.8, to: 16, scene: '石板广场', label: '@图片3' }] });
  assert.match(t, /@视频1第 0\.0~2\.8 秒的镜头，背景照@图片1里的场景：远山和竹林；@视频1第 2\.8~16\.0 秒的镜头，背景照@图片3里的场景：石板广场/);
  assert.match(t, /@图片3是同一个人在另一个场景里的样子/);
  const sp = PROMPTS.speechScene.build({ count: 4 }).system;
  assert.match(sp, /一定要换的：.*标志物/); assert.match(sp, /不要提原来有什么/);
});

test('D107-11 原片这一段没展示商品：提示词不写换产品；质检不拿人物照片的衣服当标准，多出商品 / 张嘴 / 糊带 / 标志物没换要报', () => {
  assert.doesNotMatch(speechPrompt({ text: SAY, person: { mode: 'anchor' }, product: null, plan: { productShown: false } }), /产品：把/);
  const q = PROMPTS.qc.build({ productName: '产品', hasPerson: true, hasProduct: false, textMode: 'plan', keepOutfit: true, voiceover: true, sceneChange: true, hasOrig: true }).system;
  assert.match(q, /人物参考图只用来比长相/); assert.match(q, /叠化过渡时.*正常的转场/); assert.match(q, /type=mouth/); assert.match(q, /type=scene/); assert.match(q, /type=smear/);
  assert.match(PROMPTS.qc.build({ productName: '瓶', hasProduct: false, noShow: true }).system, /type=extra/);
  assert.match(PROMPTS.qc.build({ productName: '瓶', hasProduct: true }).system, /产品不可变属性不符/);
  assert.match(PROMPTS.speechSegPlan.build({ speech: SAY }).system, /扩音器/);
});

test('D107-12 没换对的地方汇总到成片页（只列明确没换对的，说明第几段）', () => {
  const qc = (issues) => ({ issues });
  assert.deepEqual(composeChecks(null, [{ idx: 0, qc: qc([{ type: 'smear', severity: 'high', issue: '画面下方有一条糊带。' }, { type: 'defect', severity: 'medium', issue: '小瑕疵' }]) }, { idx: 1, qc: null }]), ['第 1 段：画面下方有一条糊带']);
  assert.deepEqual(composeChecks(null, [{ idx: 0, qc: qc([]) }]), []);
});

test('D107-13 真 ffmpeg：片头闪几帧的封面认得出来、用正片第一帧顶上，时长不变；正常片头不动', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-d107-'));
  const f = join(dir, 'a.mp4'), g = join(dir, 'b.mp4');
  await ffmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=180x320:r=30:d=0.1', '-f', 'lavfi', '-i', 'testsrc=s=180x320:r=30:d=2.9', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=3', '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]', '-map', '[v]', '-map', '2:a', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f]);
  const at = await headFlash(f);
  assert.ok(Math.abs(at - 0.1) < 0.02, `切换在 ${at}`);
  const out = await coverHeadFlash(f, g, at);
  assert.equal(await headFlash(out), 0);
  assert.ok(Math.abs((await probe(out)).duration - 3) < 0.08); assert.equal((await probe(out)).hasAudio, true);
  const n = join(dir, 'n.mp4');
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=s=180x320:r=30:d=2', '-pix_fmt', 'yuv420p', n]);
  assert.equal(await headFlash(n), 0);
});

test('D107-14 这一段要擦什么：无字版按记下的位置；模型写字不擦；没记下位置退回大概的文字框', () => {
  const S = { cfg: { textRenderMode: 'overlay' }, db: { get: () => null } };
  const seg = { start: 0, end: 10, ref_start: null, ref_end: null };
  const sb = { overlays: { tracks: [{ kind: '字幕', box: [0.3, 0.7, 0.7, 0.74], start: 0, end: 10 }] }, texts: [{ id: 'a', style: '字幕', text: 'x', box: { x: 0.2, y: 0.7, w: 0.6, h: 0.05 }, start: 0, end: 5 }] };
  const plan = eraseJobOf(S, { settings: { textMode: 'plan' }, storyboard: sb }, seg);
  assert.ok(plan.regions.boxes[0].w > 0.9 && plan.boxes.length === 1);
  assert.equal(eraseJobOf(S, { settings: { textMode: 'model' }, storyboard: sb }, seg), null);
  assert.ok(eraseJobOf(S, { settings: { textMode: 'overlay' }, storyboard: sb }, seg).regions.boxes.length === 1);
  assert.equal(eraseJobOf(S, { settings: { textMode: 'plan' }, storyboard: { overlays: { tracks: [] } } }, seg), null);
});

test('D107-15 没有产品的改写：不带货、不加引导动作、保留原片的主题和语气；有产品的照旧', () => {
  const base = { goal: '转私域', sentences: [{ start: 0.8, end: 4.2, text: '让人三尺，度己一生。' }], analysis: {} };
  const a = PROMPTS.script.build({ ...base, productName: '产品', noProduct: true, voiceover: true });
  assert.match(a.system, /画外旁白逐句换一种说法/); assert.match(a.system, /不带货/); assert.doesNotMatch(a.system, /福格模型|引导动作：|转私域/);
  assert.match(a.user, /0\. \[0\.8-4\.2秒\] 让人三尺/);
  assert.match(PROMPTS.script.build({ ...base, productName: '韩束精华' }).system, /福格模型/);
});

test('D107-16 OCR 编出来的字不记：空白整屏框、连续数字、只有一两帧且看图没看到的；真字幕和看图没看成的照记', () => {
  assert.ok(ghostText({ text: '', box: [0, 0, 1, 1] })); assert.ok(ghostText({ text: '1234567890', box: [0.8, 0.5, 0.9, 0.52] })); assert.ok(!ghostText({ text: '让人三尺', box: [0.36, 0.76, 0.64, 0.8] }));
  const at = (t, ocr, vis) => frameLines(t, ocr, vis);
  const real = [{ text: '让人三尺', box: [0.36, 0.76, 0.64, 0.8] }], vis = [{ kind: '字幕', box: [360, 760, 640, 800], color: '#FFFFFF' }], ghost = [{ text: '哈喽', box: [0.15, 0.822, 0.85, 0.868] }];
  const tr = mergeTracks([...at(0.1, [{ text: '', box: [0, 0, 1, 1] }], []), ...at(1.1, real, vis), ...at(1.6, real, vis), ...at(2.6, ghost, []), ...at(4.6, ghost, [])]);
  assert.deepEqual(tr.map((x) => x.text), ['让人三尺']);
  assert.deepEqual(mergeTracks(at(1.1, real, null)).map((x) => x.text), ['让人三尺'], '看图那一步没成：OCR 读到的照用');
  assert.doesNotMatch(PROMPTS.overlayOcr.build().user, /例如|哈喽/);
});

test('D107-17 断句校准：慢旁白的逗号停顿不当成句子结尾；真停顿照旧挪', () => {
  const env = (quiet) => Array.from({ length: 320 }, (_, i) => (quiet.some(([a, b]) => i * 0.05 >= a - 1e-9 && i * 0.05 <= b + 1e-9) ? -36 : -25));
  const sents = [{ start: 0.78, end: 4.046, text: '让人三尺，妒极一生。' }, { start: 4.046, end: 12.2, text: '世间所有的福报，都是你日积月累的善良与慈悲。' }];
  assert.equal(calibrateSentences(sents, env([[2.55, 2.65], [2.95, 2.95]]), { splitSilence: 0 })[0].end, 4.046);
  assert.ok(Math.abs(calibrateSentences(sents, env([[2.55, 2.65], [3.8, 3.9]]), { splitSilence: 0 })[0].end - 3.8) < 0.06);
});

test('D107-18 太长的口播拆段：优先拆在换镜头的停顿上，接缝看不出来', () => {
  const sents = [0, 5, 9, 14, 20].map((s, i, a) => ({ start: s, end: (a[i + 1] ?? 28) - 0.1, text: '一二三四' }));
  const cut = (shotCuts) => splitLongChunks([{ start: 0, end: 28, duration: 28 }], sents, { maxSec: 15, minSec: 4, shotCuts })[0].end;
  assert.ok(Math.abs(cut([]) - 14) < 0.1);
  assert.ok(Math.abs(cut([13.2]) - 14) < 0.1);
  const near = splitLongChunks([{ start: 0, end: 24, duration: 24 }], [{ start: 0, end: 10.9, text: '一' }, { start: 11, end: 12.4, text: '二' }, { start: 12.5, end: 24, text: '三' }], { maxSec: 15, minSec: 4, shotCuts: [11] });
  assert.ok(Math.abs(near[0].end - 10.95) < 0.02);
});

test('D107-19 语音听错的同音字按画面字幕改正；对不上的不动；标点和字级时间照旧', () => {
  const sents = [{ start: 0.78, end: 4.05, text: '让人三尺，妒极一生。', words: [{ w: '妒', s: 2.4, e: 2.8 }] }, { start: 4.05, end: 12.2, text: '世间所有的福报，都是你日积月累的善良与慈悲。' }, { start: 12.213, end: 15.48, text: '担心好事，莫问前途。' }]; // 字幕比转写的句子早 0.61 秒出来
  const said = [{ t: 1.1, text: '让人三尺' }, { t: 3.1, text: '度己一生' }, { t: 5.6, text: '世间所有的福报' }, { t: 7.1, text: '都是你日积月累的' }, { t: 8.6, text: '善良与慈悲' }, { t: 11.6, text: '但行好事' }, { t: 13.6, text: '莫问前途' }];
  const r = fixByCaptions(sents, said);
  assert.deepEqual(r.sentences.map((x) => x.text), ['让人三尺，度己一生。', '世间所有的福报，都是你日积月累的善良与慈悲。', '但行好事，莫问前途。']);
  assert.equal(r.fixed, 2);
  assert.equal(fixByCaptions(sents, [{ t: 1, text: '关注我领福利' }]).fixed, 0);
  assert.equal(fixByCaptions(sents, []).sentences[0].text, sents[0].text);
});

test('D107-20 OCR 输出逐条自己拆（真实输出）：同名字段取第一个框、杂物框不要、同一句字在别处的留下、斜字取外接矩形、被截断的照收完整的', () => {
  const one = parseOcr('[{"text":"完事我听到最多一句话就是","bbox_2d":[149,710,847,750],"bbox_2d":[127,667,145,689]}]');
  assert.deepEqual(one, [{ text: '完事我听到最多一句话就是', box: [0.149, 0.71, 0.847, 0.75] }]);
  assert.equal(parseOcr('[{"text":"对对对~","bbox_2d":[345,65,563,103],"bbox_2d":[0,173,132,207],"bbox_2d":[47,317,301,359]}]').length, 3);
  assert.deepEqual(parseOcr('[{"text":"熬夜长痘","bbox_2d":[420,253,431,327,28,383,17,309],"bbox_2d":[109,649,171,671]}]').map((x) => x.box), [[0.017, 0.253, 0.431, 0.383]]);
  assert.equal(parseOcr(`[{"text":"私信","bbox_2d":[271,75,333,93]${',"bbox_2d":[271,75,333,93]'.repeat(60)}},{"text":"作品","bbox_2d":[1`).length, 1);
  assert.deepEqual(parseOcr('[{"text":"好","bbox_2d":[1,2]},{"text":"能用","bbox_2d":[100,100,200,130]}]', { loose: true }).map((x) => x.text), ['能用']);
  assert.ok(sameText('度已一生', '度己一生')); assert.ok(sameText('标题第一行', '标题第一行标题第二行')); assert.ok(!sameText('2805', '2025年')); assert.ok(!sameText('关于「男生变帅」不是很专业但一定懂你', '男生变帅'));
});

test('D107-21 两边按字的内容对：看图模型的框偏了也认得；只有看图读到的先用大概位置、前后帧有准的就用准的；录屏整块记成画中画', () => {
  const sub = { kind: '字幕', text: '那不管你发型抓的再好', box: [92, 406, 833, 437], color: '#FFFFFF' };
  const ocr = [{ text: '那不管你发型抓的再好', box: [0.107, 0.703, 0.889, 0.753] }];
  const [l] = frameLines(18.1, ocr, [sub]);
  assert.deepEqual([l.kind, l.sure, l.box[1], l.color], ['字幕', true, 0.703, '#FFFFFF']);
  assert.equal(frameLines(18.6, ocr, [], [sub])[0].sure, true, '看图漏了这一帧：前后一秒里读到过也算');
  const tr = mergeTracks([...frameLines(18.1, [], [sub]), ...frameLines(18.6, ocr, [sub]), ...frameLines(19.1, [], [sub])]);
  assert.equal(tr.length, 1); assert.equal(tr[0].box[1], 0.703); assert.equal(tr[0].rough, undefined); assert.equal(tr[0].end, 19.35);
  assert.equal(mergeTracks(frameLines(18.1, [], [sub]))[0].rough, true);
  const screen = Array.from({ length: 20 }, (_, i) => ({ text: `作品标题${i}号`, box: [0.15, 0.05 + i * 0.04, 0.6, 0.07 + i * 0.04] }));
  const s = frameLines(1.1, [...screen, { text: '2025年', box: [0.13, 0.45, 0.33, 0.49] }, { text: '男生变帅', box: [0.65, 0.785, 0.86, 0.8] }], [{ kind: '花字', text: '2025年', box: [122, 462, 348, 508] }, { kind: '花字', text: '男生变帅', box: [82, 672, 618, 758] }]);
  assert.deepEqual(s.map((x) => `${x.kind}${x.text}${x.rough ? '~' : ''}`).sort(), ['画中画', '花字2025年', '花字男生变帅~'].sort());
});

// —— 12-25 国风那条真机：整条一次生成，前 6 秒换成了、后 10 秒还是原来的人和背景，旁白多念了「与慈悲」——
const GF_SHOTS = [{ index: 0, start: 0, end: 2.9 }, { index: 1, start: 2.9, end: 5.65, fade: [2.5, 3.3] }, { index: 2, start: 5.65, end: 9.8, fade: [5.2, 6.1] }, { index: 3, start: 9.8, end: 12.7 }, { index: 4, start: 12.7, end: 16.022, fade: [12.3, 13.1] }];

test('D107-22 叠化转场：慢慢混过去的认得出来，硬切、运镜、闪一下都不算；真视频上当成换镜头', async () => {
  const px = (v) => new Uint8Array(30).fill(v);
  const mix = [...Array(12).fill(20), 40, 70, 100, 130, 160, 190, ...Array(12).fill(200)].map((v, i) => { const a = px(v); a[0] = i % 3; return a; });
  const f = dissolvesOf((i) => mix[i], mix.length); assert.equal(f.length, 1); assert.ok(Math.abs(f[0].at - 1.45) < 0.2, JSON.stringify(f));
  const hard = [...Array(15).fill(20), ...Array(15).fill(200)].map(px); assert.deepEqual(dissolvesOf((i) => hard[i], hard.length), []);
  const flash = [...Array(12).fill(20), 255, 255, ...Array(12).fill(200)].map(px); assert.deepEqual(dissolvesOf((i) => flash[i], flash.length), []);
  const dir = mkdtempSync(join(tmpdir(), 'fade-')), v = join(dir, 'x.mp4');
  await ffmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=180x320:r=25:d=3', '-f', 'lavfi', '-i', 'color=c=blue:s=180x320:r=25:d=3', '-filter_complex', '[0][1]xfade=transition=fade:duration=0.8:offset=2.2,format=yuv420p', v]);
  const shots = await detectShots(v);
  assert.equal(shots.length, 2); assert.ok(Math.abs(shots[1].start - 2.6) < 0.2, JSON.stringify(shots)); assert.ok(shots[1].fade);
});

test('D107-23 画外旁白按镜头分段：一段一个画面、首尾相接、参考画面避开叠化；短镜头并起来、长镜头拆开', () => {
  const ps = planShotChunks(GF_SHOTS, 16.022);
  assert.deepEqual(ps.map((x) => [x.start, x.end]), [[0, 2.9], [2.9, 5.65], [5.65, 9.8], [9.8, 12.7], [12.7, 16.022]]);
  assert.deepEqual([ps[0].refStart, ps[0].refEnd], [0, 2.66]); assert.deepEqual([ps[1].refStart, ps[1].refEnd], [3.14, 5.38]);
  assert.equal(ps[2].refEnd, 9.8, '硬切那头不用避'); assert.ok(ps[3].refStart === 9.8 && ps[3].refEnd < 12.7);
  const many = planShotChunks(Array.from({ length: 9 }, (_, i) => ({ index: i, start: i, end: i + 1 })), 9);
  assert.deepEqual(many.map((x) => x.end), [3, 6, 9]); assert.deepEqual(many[1].shotIndexes, [3, 4, 5]); assert.equal(many[0].refStart, undefined);
  assert.deepEqual(planShotChunks([{ index: 0, start: 0, end: 40 }], 40).map((x) => Math.round(x.end)), [13, 27, 40]);
  assert.deepEqual(planShotChunks([{ index: 0, start: 0, end: 5 }, { index: 1, start: 5, end: 6 }], 6).map((x) => x.end), [6]);
  // 叠化合成时重做：每个接缝多长、每段多生成多少，加起来还是原片的长度
  const segs = ps.map((x, i) => ({ id: `s${i}`, start: x.start, end: x.end })), sb = { shots: GF_SHOTS };
  const seams = dissolveSeams(sb, segs); assert.deepEqual(seams.map((x) => x > 0), [true, true, false, true]);
  const total = segs.reduce((a, s) => a + shotGenSec(sb, segs, s), 0) - seams.reduce((a, x) => a + x, 0);
  assert.ok(Math.abs(total - 16.022) < 0.01, String(total));
  assert.deepEqual(dissolveSeams(sb, [segs[0], { ...segs[1], kind: 'tail' }]), [0]);
});

test('D107-24 哪些算「整条画外旁白」：客户选的 / 看到人没开口；客户自己改成出镜口播就听客户的', () => {
  const off = { speaker: { talking: false } };
  assert.equal(voiceoverOf(off, { videoType: 'talk', videoTypeBy: 'auto' }), true); assert.equal(voiceoverOf(off, { videoType: 'talk', videoTypeBy: 'user' }), false);
  assert.equal(voiceoverOf({ speaker: { talking: true } }, { videoType: 'voice' }), true); assert.equal(voiceoverOf({}, {}), false); assert.equal(voiceoverOf(off, {}, { video: { voiceoverTts: false } }), false);
  const sb = { narration: { present: true }, shots: [{ start: 0, end: 5, vision: { faceVisible: true } }], speaker: { talking: false } }, S = { cfg: { video: {} } };
  assert.equal(voiceoverWork(S, { settings: {}, storyboard: sb }), true); assert.equal(voiceoverWork(S, { settings: { speechMode: 'tts' }, storyboard: sb }), false);
});

test('D107-25 定妆照：先出人最清楚的一张，后面的人跟它、同一个地方的背景也跟第一张；没换对要重出', () => {
  const vis = (scale) => ({ faceVisible: true, scale });
  const sb = { shots: GF_SHOTS.map((x, i) => ({ ...x, vision: vis(['全景', '全景', '近景', '近景', '全景'][i]) })), speechScene: { parts: [{ from: 0, to: 2.9, scene: '山', k: 0 }, { from: 2.9, to: 5.65, scene: '广场', k: 1 }, { from: 5.65, to: 12.7, scene: '水边', k: 2 }, { from: 12.7, to: 16.022, scene: '广场', k: 1 }] } };
  const rows = planShotChunks(GF_SHOTS, 16.022).map((x, i) => ({ id: `s${i}`, start: x.start, end: x.end, ref_start: x.refStart ?? null, ref_end: x.refEnd ?? null }));
  const { list, base } = anchorPlan(sb, rows);
  assert.deepEqual(list.map((x) => [x.seg, x.k]), [['s0', 0], ['s1', 1], ['s2', 2], ['s3', 2], ['s4', 1]]);
  assert.equal(base.seg, 's2'); assert.ok(list.every((x, i) => x.at > rows[i].start && x.at < rows[i].end));
  assert.deepEqual(anchorPlan({ shots: sb.shots }, rows, '场景').list.map((x) => x.scene), Array(5).fill('场景'));
  const first = speechAnchorPrompt({ scene: 'x', voiceover: true, hair: '深棕色长卷发，中分', doing: '闭眼双手合十' });
  assert.match(first, /发型和发色（深棕色长卷发，中分）以图1、图2为准/); assert.match(first, /头被灰块挡住了/); assert.match(first, /这一刻的动作：闭眼双手合十/);
  assert.match(speechAnchorPrompt({ scene: 'x', sameNo: 4, placeNo: 5 }), /图5拍的就是这个地方/); assert.match(speechAnchorPrompt({ scene: 'x', sameNo: 4, placeNo: 4 }), /图4拍的就是这个地方/); assert.doesNotMatch(speechAnchorPrompt({ scene: 'x', sameNo: 4, placeNo: 4 }), /背景也不采用/);
  // 12-25 真机：这句里带着「叠化」，定妆照就画出一个半透明的人
  assert.equal(doingOf('女性身穿黑色传统服饰，手持蓝色念珠，在户外山景（背景有金色佛像）前从左侧向右侧行走（或站立），尾帧画面出现叠化效果，叠加了该女性双手合十持念珠的半透明影像。'), '女性身穿黑色传统服饰，手持蓝色念珠，在户外山景前从左侧向右侧行走');
  assert.equal(doingOf('女子双手合十持念珠，闭目祈祷/冥想，镜头从侧面中景推至正面近景。'), '女子双手合十持念珠，闭目祈祷/冥想');
  assert.match(PROMPTS.anchorCheck.build({ sceneChange: true, scene: '青石牌坊' }).user, /要换成的是：「青石牌坊」/);
  assert.equal(hairOf({ description: '{"hair":"深棕色长卷发"}' }), '深棕色长卷发'); assert.equal(hairOf({ description: null }), '');
  assert.deepEqual(anchorProblems({ person: 'model', hair: 'unsure', scene: 'new' }, { sceneChange: true }), []);
  assert.equal(anchorProblems({ person: 'original', hair: 'original', scene: 'original', broken: true }, { sceneChange: true }).length, 4); assert.equal(anchorProblems({ person: 'model', hair: 'model', scene: 'original' }, { sceneChange: false }).length, 0);
});

test('D107-26 旁白作品的画面提示词不带文案；字幕按每句配音的时间出，不参与画面时间换算', async () => {
  const p = speechPrompt({ text: '', person: { mode: 'anchor' }, voiceover: true, plain: true, scene: '古塔', sceneMode: 'similar' });
  assert.doesNotMatch(p, /旁白|口播|改成/); assert.match(p, /从头到尾不说话/); assert.match(p, /背景：照@图片1里的场景——古塔/);
  const plan = await buildTextPlan({ width: 1080, height: 1920, duration: 16, segs: [{ from: 0, to: 8, newStart: 0, newDur: 8, plan: { subs: [], others: [{ kind: '标题', orig: '旧标题', text: '新标题', action: 'replace', from: 0, to: 3 }] } }, { from: 8, to: 16, newStart: 8, newDur: 8, plan: { subs: [] } },
    { capsOnly: true, from: 6, to: 10, newStart: 6, newDur: 4, text: '每一份福气背后，都藏着温柔。', plan: { subs: [{ text: '每一份福气背后' }, { text: '都藏着温柔' }] } }], tracks: [{ kind: '标题', text: '旧标题', box: [0.2, 0.1, 0.8, 0.2], start: 0, end: 3 }] });
  const subs = plan.items.filter((x) => x.type === 'subtitle'); assert.equal(subs.length, 2); assert.ok(subs[0].start >= 6 && subs[1].end <= 10.5 && subs[0].end <= subs[1].start + 0.01);
  const t = plan.items.find((x) => x.type === 'title'); assert.equal(t.text, '新标题'); assert.ok(t.start < 0.1 && Math.abs(t.end - 3) < 0.1);
});

test('D107-27 旁白没选声音：按原片旁白的性别挑，念得慢的放慢一点；客户选了就用客户的；别的类型不变', () => {
  const voices = [{ id: 'f1', name: 'Vivi（女）' }, { id: 'm1', name: '云舟（男）' }], S = { cfg: { video: {} }, providers: { tts: { voices } } };
  assert.equal(defaultVoiceId(voices, '男'), 'm1'); assert.equal(defaultVoiceId(voices, ''), 'f1'); assert.equal(defaultVoiceId([], '男'), undefined);
  const sb = (talking) => ({ narration: { present: true, gender: '男', charsPerSec: 2.4 }, shots: [{ start: 0, end: 5, vision: { faceVisible: true } }], speaker: { talking } });
  assert.deepEqual(voiceParams(S, { settings: {}, storyboard: sb(false) }), { voiceId: 'm1', speed: 0.88 });
  assert.deepEqual(voiceParams(S, { settings: { voiceId: 'f1', voiceSpeed: 1.1 }, storyboard: sb(false) }), { voiceId: 'f1', speed: 1.1 });
  assert.deepEqual(voiceParams(S, { settings: {}, storyboard: sb(true) }), { voiceId: 'f1', speed: 1 });
});

test('D107-28 「没换对」的问题单独复核：看错的去掉、属实的和拿不准的留下、复核没做成就照原样提醒', async () => {
  const { confirmMustFix } = await import('../src/pipeline/render.js');
  const frames = [1, 2, 3].map((i) => ({ url: `new${i}` })), origs = [{ url: 'old1' }, { url: 'old2' }], persons = [{ url: 'model' }];
  const scene = { frame: 1, type: 'scene', severity: 'high', issue: '金色雕像还在' }, person = { frame: 2, type: 'person', severity: 'high', issue: '脸还是原来的人' }, small = { frame: 2, type: 'defect', severity: 'medium', issue: '手有点糊' };
  const calls = [];
  const mk = (out) => ({ cfg: { vision: { qcModel: 'q' } }, llm: async (_c, id, args, o) => { calls.push({ id, args, labels: o.images.map((x) => x.label), urls: o.images.map((x) => x.url) }); if (out instanceof Error) throw out; return out; } });
  const ctx = { log() {}, warn() {} };
  const run = (issues, out, extra = {}) => confirmMustFix(mk(out), ctx, { productScore: 1, faceScore: 0.3, defectScore: 1, hardFail: true, issues, summary: '没换好', ...extra }, { frames, origs, persons, n: 1 });
  const a = await run([scene, small], { items: [{ no: 1, seen: '红色钟楼', real: false }] });
  assert.deepEqual(a.issues, [small]); assert.equal(a.hardFail, false); assert.equal(a.faceScore, 0.3);
  assert.deepEqual(calls[0].urls, ['new1', 'new2', 'new3', 'old1', 'old2']); // 新视频在前，原片排后面、标清楚
  assert.match(calls[0].labels[3], /图4：原视频/);
  const b = await run([scene, person], { items: [{ no: 1, real: true }, { no: 2, real: false }] });
  assert.deepEqual(b.issues, [scene]); assert.equal(b.hardFail, true); assert.equal(b.faceScore, 0.85);
  assert.equal(calls[1].urls.at(-1), 'model');
  assert.deepEqual((await run([scene], { items: [] })).issues, [scene]);        // 没答的留下
  assert.deepEqual((await run([scene], new Error('断网'))).issues, [scene]);     // 复核没做成的留下
  const n = calls.length; const q = { issues: [small] };
  assert.equal(await confirmMustFix(mk({}), ctx, q, { frames }), q); assert.equal(calls.length, n); // 没有「没换对」的不多花一次
});
