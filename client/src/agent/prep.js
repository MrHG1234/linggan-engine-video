// 客户端本地处理：下载后探测、抽关键帧、上传对象存储。
// 注意（2026-12-15 改造）：这里**不再**按 5 秒机械切生成段。
// 分段必须由 AI 看完内容后按语义决定（见 server/src/pipeline/analyze.js 的 semantic 步骤），
// 这里切出来的段边界和服务端最后要用的段边界对不上，切了也是白编码白上传。
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { probe, detectShots, extractKeyframes, extractFrame } from '@lj/media';

export async function prepVideo(file, { workDir, onProgress = () => {} }) {
  mkdirSync(workDir, { recursive: true });
  onProgress({ stage: 'probe', text: '读取视频信息' });
  const meta = await probe(file);
  onProgress({ stage: 'shots', text: '识别镜头切换' });
  // 2026-12-22 A5：切镜头和抽封面互不依赖（只用 meta），一起起头；关键帧等 shots 出来后再抽（内部多镜头限并发）
  const shotsP = detectShots(file, { duration: meta.duration });
  const coverP = extractFrame(file, Math.min(0.5, meta.duration / 2), join(workDir, 'cover.jpg'), { width: 720 });
  let shots;
  try { shots = await shotsP; } catch (e) { await coverP.catch(() => {}); throw e; }
  onProgress({ stage: 'keyframes', text: `抽取 ${shots.length} 个镜头的关键帧` });
  const [kfs, cover] = await Promise.all([extractKeyframes(file, shots, join(workDir, 'keyframes')), coverP]);
  onProgress({ stage: 'shots', text: `识别到 ${shots.length} 个镜头` });
  // segments 留空：真正的分段在服务端 AI 分析后决定（客户端只管探测和抽帧）
  return { meta, shots: shots.map((s, i) => ({ ...s, keyframes: kfs[i] })), segments: [], cover };
}

/** 把 prep 结果的本地文件上传，返回带存储 key 的清单 */
export async function uploadPrep(prep, { source, prefix, upload, onProgress = () => {}, concurrency = 3 }) {
  const files = [{ key: `${prefix}/source.mp4`, file: source }, { key: `${prefix}/cover.jpg`, file: prep.cover }];
  for (const s of prep.shots) for (const [k, f] of Object.entries(s.keyframes)) files.push({ key: `${prefix}/keyframes/${basename(f)}`, file: f, shot: s.index, kind: k });
  for (const s of prep.segments) files.push({ key: `${prefix}/segments/${basename(s.clip)}`, file: s.clip, seg: s.index });
  const sizeOf = new Map(files.map((f) => [f, statSync(f.file).size]));
  const total = files.reduce((a, f) => a + sizeOf.get(f), 0);
  let done = 0, sent = 0;
  // 2026-12-22 A5：限并发上传（默认 3 路；原来是单线程顺序传，关键帧多时全部排一长队）。
  // 进度按「已传完的字节」累计，只在完成时加，ratio 只增不减。
  const limit = Math.max(1, Math.min(Number(concurrency) || 3, files.length || 1));
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const f = files[next++];
      const buf = readFileSync(f.file);
      await upload(f.key, buf);
      sent += buf.length || sizeOf.get(f);
      done++;
      onProgress({ stage: 'upload', text: `上传 ${done}/${files.length}`, ratio: total > 0 ? Math.min(1, sent / total) : 1 });
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  const keyOf = (file) => files.find((x) => x.file === file)?.key;
  return {
    sourceKey: `${prefix}/source.mp4`, coverKey: `${prefix}/cover.jpg`, meta: prep.meta,
    shots: prep.shots.map((s) => ({ index: s.index, start: s.start, end: s.end, duration: s.duration, ...(s.fade ? { fade: s.fade } : {}), keyframes: Object.fromEntries(Object.entries(s.keyframes).map(([k, f]) => [k, keyOf(f)])) })),
    segments: prep.segments.map((s) => ({ index: s.index, shotIndexes: s.shotIndexes, start: s.start, end: s.end, duration: s.duration, clipKey: keyOf(s.clip) })),
  };
}
