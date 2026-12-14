// R9-6 H2：合成成片前等进行中的配音/对口型、按配音指纹补配、同一版只对一次口型、失败回滚。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { voiceLineHash, voiceParams, staleVoiceLines } from '../src/pipeline/compose.js';
import { segVoiceHash, segmentPostHandler, finalizeHandler } from '../src/pipeline/render.js';
import { makeFlow } from '../src/pipeline/flow.js';

const TTS = { voices: [{ id: 'sys_1' }] };

test('配音指纹：改一句只返回那一句；换声音或语速全部返回；空文字不算', () => {
  const S = { providers: { tts: TTS } };
  const p = { settings: { voiceId: 'sys_1', voiceSpeed: 1 } };
  const text = ['第一句', '第二句', '第三句'];
  const v = { voiceId: 'sys_1', speed: 1 };
  const sc = { lines: text.map((t) => ({ text: t })), voice: { lines: text.map((t, i) => ({ index: i, hash: voiceLineHash(t, v.voiceId, v.speed) })) } };
  assert.deepEqual(staleVoiceLines(S, p, sc), []);
  assert.deepEqual(voiceParams(S, p), { voiceId: 'sys_1', speed: 1 });
  sc.lines[1].text = '第二句改过了';
  assert.deepEqual(staleVoiceLines(S, p, sc), [1], '只补改过的那一句');
  assert.deepEqual(staleVoiceLines(S, { settings: { voiceId: 'sys_2' } }, sc), [0, 1, 2], '换声音要全部重配');
  assert.deepEqual(staleVoiceLines(S, { settings: { voiceId: 'sys_1', voiceSpeed: 1.1 } }, sc), [0, 1, 2], '换语速要全部重配');
  const withEmpty = { lines: [{ text: '' }, { text: '有话' }], voice: { lines: [] } };
  assert.deepEqual(staleVoiceLines(S, p, withEmpty), [1], '空文字的句子不用配');
  assert.deepEqual(staleVoiceLines(S, p, null), []);
});

test('段后处理：这一版已经对好这份配音且有试看文件 → 跳过，不调对口型也不扣费', async () => {
  const seg = { id: 'seg1', idx: 0, start: 0, end: 5, duration: 5, status: 'preview_ready' };
  const sc = { voice: { lines: [{ index: 0, hash: 'h1', start: 0, duration: 5 }] } };
  const vh = segVoiceHash(sc, seg);
  const cand = { id: 'c1', status: 'succeeded', voice_hash: vh, preview_key: 'k/preview.mp4', video_key: 'k/v.mp4' };
  let lip = 0, cost = 0;
  const S = {
    project: () => ({ id: 'p1', account_id: 'a1' }),
    db: {
      get: (sql, a) => (sql.includes('FROM segments') ? seg : sql.includes('FROM scripts') ? sc : null),
      all: (sql) => (sql.includes('FROM candidates') ? [cand] : []),
      run: () => {},
    },
    providers: { tts: TTS, lipsync: { enabled: true, sync: async () => { lip++; return {}; } } },
    recordCost: () => { cost++; },
    emit: () => {},
    tmpDir: () => '/tmp/x',
    rmTmp: () => {},
  };
  const ctx = { payload: { projectId: 'p1', segmentId: 'seg1', candidateId: 'c1' }, progress: () => {} };
  const r = await segmentPostHandler(S).run(ctx);
  assert.equal(r.skipped, true);
  assert.equal(r.reason, '已按最新配音对好');
  assert.equal(lip, 0, '不该再调对口型');
  assert.equal(cost, 0, '不该再扣费');
});

test('同一版已经有进行中的对口型 → flow.segmentPost 返回同一个任务，不重复排', () => {
  const enq = [];
  const S = {
    project: () => ({ id: 'p1', account_id: 'a1' }),
    db: { get: (sql, a) => (a === 'c1' ? { id: 'job_existing' } : null), all: () => [], run: () => {} },
    queue: { enqueue: (x) => { enq.push(x); return { id: 'job_new', ...x }; }, get: (id) => ({ id, status: 'running' }) },
  };
  const flow = makeFlow(S);
  const job = flow.segmentPost('p1', 'seg1', 'c1');
  assert.equal(job.id, 'job_existing');
  assert.equal(enq.length, 0, '没有重复入队');
});

test('合成成片失败（确定性错误）→ 作品回到制作中并通知客户可再点一次', async () => {
  const state = { v: 'making' };
  const updates = [], notifies = [];
  const seg = { id: 'seg1', idx: 0, status: 'preview_ready', chosen_candidate_id: 'c1', start: 0, end: 5, duration: 5, shot_indexes: [], masked_keys: {} };
  const cand = { id: 'c1', status: 'succeeded', voice_hash: 'silent', preview_key: 'k/p.mp4', video_key: 'k/v.mp4', quality: 'preview' };
  const S = {
    cfg: { providerMode: 'mock' },
    providers: { tts: TTS },
    project: () => ({ id: 'p1', account_id: 'a1', state: state.v, settings: {} }),
    updateProject: (id, patch) => { updates.push(patch); if (patch.state) state.v = patch.state; },
    notify: (...a) => notifies.push(a),
    db: {
      get: (sql, a) => (sql.includes('FROM segments') ? seg : sql.includes('FROM candidates') ? cand : null),
      all: (sql, a) => {
        if (sql.includes('FROM segments')) return [{ id: 'seg1' }];
        if (sql.includes('FROM candidates')) return [cand];
        if (sql.includes('FROM jobs')) return []; // 没有进行中的配音 / 对口型
        return [];
      },
      run: () => {},
    },
    queue: { get: () => ({ id: 'compose1', status: 'failed', error: '模拟合成失败', error_code: 'PROVIDER_ERROR' }) },
  };
  const ctx = { job: { id: 'job_fin' }, payload: { projectId: 'p1' }, step: async (k, fn) => fn(), progress: () => {}, log: () => {}, yield: () => {}, enqueueChild: () => ({ id: 'compose1' }), checkCancel: () => {} };
  await assert.rejects(() => finalizeHandler(S).run(ctx), (e) => e.code === 'PROVIDER_ERROR');
  assert.equal(state.v, 'making', '失败后回到制作中，页面上还能再点合成成片');
  assert.equal(notifies.length, 1);
  assert.match(notifies[0][1].title, /合成没完成，可以再点一次「合成成片」/);
});
