// 客户端本地处理：下载后探测、切镜头、抽关键帧、切生成段（默认 ≤12 秒，SEGMENT_MAX_SEC）、上传对象存储。
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { probe, detectShots, extractKeyframes, cutSegment, extractFrame } from '@lj/media';
import { planSegments, SEGMENT_MAX_SEC, SEGMENT_MIN_SEC } from '@lj/shared';

export async function prepVideo(file, { workDir, segment = { max: SEGMENT_MAX_SEC, min: SEGMENT_MIN_SEC }, onProgress = () => {} }) {
  mkdirSync(workDir, { recursive: true });
  onProgress({ stage: 'probe', text: '读取视频信息' });
  const meta = await probe(file);
  onProgress({ stage: 'shots', text: '识别镜头切换' });
  const shots = await detectShots(file, { duration: meta.duration });
  onProgress({ stage: 'keyframes', text: `抽取 ${shots.length} 个镜头的关键帧` });
  const kfs = await extractKeyframes(file, shots, join(workDir, 'keyframes'));
  const cover = await extractFrame(file, Math.min(0.5, meta.duration / 2), join(workDir, 'cover.jpg'), { width: 720 });
  const segs = planSegments(shots, { max: segment.max, min: segment.min, total: meta.duration });
  const clips = [];
  for (const s of segs) {
    onProgress({ stage: 'segments', text: `切分生成段 ${s.index + 1}/${segs.length}` });
    clips.push(await cutSegment(file, s.start, s.end, join(workDir, 'segments', `seg_${String(s.index).padStart(2, '0')}.mp4`)));
  }
  return { meta, shots: shots.map((s, i) => ({ ...s, keyframes: kfs[i] })), segments: segs.map((s, i) => ({ ...s, clip: clips[i] })), cover };
}

/** 把 prep 结果的本地文件上传，返回带存储 key 的清单 */
export async function uploadPrep(prep, { source, prefix, upload, onProgress = () => {} }) {
  const files = [{ key: `${prefix}/source.mp4`, file: source }, { key: `${prefix}/cover.jpg`, file: prep.cover }];
  for (const s of prep.shots) for (const [k, f] of Object.entries(s.keyframes)) files.push({ key: `${prefix}/keyframes/${basename(f)}`, file: f, shot: s.index, kind: k });
  for (const s of prep.segments) files.push({ key: `${prefix}/segments/${basename(s.clip)}`, file: s.clip, seg: s.index });
  let done = 0;
  const total = files.reduce((a, f) => a + statSync(f.file).size, 0);
  let sent = 0;
  // 单线程顺序上传（稳）
  for (const f of files) {
    await upload(f.key, readFileSync(f.file));
    sent += statSync(f.file).size;
    done++;
    onProgress({ stage: 'upload', text: `上传 ${done}/${files.length}`, ratio: sent / total });
  }
  const keyOf = (file) => files.find((x) => x.file === file)?.key;
  return {
    sourceKey: `${prefix}/source.mp4`, coverKey: `${prefix}/cover.jpg`, meta: prep.meta,
    shots: prep.shots.map((s) => ({ index: s.index, start: s.start, end: s.end, duration: s.duration, keyframes: Object.fromEntries(Object.entries(s.keyframes).map(([k, f]) => [k, keyOf(f)])) })),
    segments: prep.segments.map((s) => ({ index: s.index, shotIndexes: s.shotIndexes, start: s.start, end: s.end, duration: s.duration, clipKey: keyOf(s.clip) })),
  };
}
