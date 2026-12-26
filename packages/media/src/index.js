// ffmpeg 封装（客户端与服务端共用）。所有函数只依赖 ffmpeg/ffprobe 可执行文件。
// 路径优先级：显式 setBinaries() > 环境变量 FFMPEG_PATH/FFPROBE_PATH > ffmpeg-static/ffprobe-static。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, statSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { platform, tmpdir } from 'node:os';

// eslint-disable-next-line no-undef
const req = typeof require === 'function' ? require : createRequire(import.meta.url); // 兼容 esbuild 打包成 CJS（Electron 主进程）
let FFMPEG = process.env.FFMPEG_PATH || '';
let FFPROBE = process.env.FFPROBE_PATH || '';

function fixAsar(p) { return p ? p.replace('app.asar' + (platform() === 'win32' ? '\\' : '/'), 'app.asar.unpacked' + (platform() === 'win32' ? '\\' : '/')) : p; }

export function setBinaries({ ffmpeg, ffprobe } = {}) { if (ffmpeg) FFMPEG = ffmpeg; if (ffprobe) FFPROBE = ffprobe; }
export function ffmpegPath() {
  if (!FFMPEG) { try { FFMPEG = fixAsar(req('ffmpeg-static')); } catch { FFMPEG = 'ffmpeg'; } }
  return FFMPEG;
}
export function ffprobePath() {
  if (!FFPROBE) { try { FFPROBE = fixAsar(req('ffprobe-static').path); } catch { FFPROBE = 'ffprobe'; } }
  return FFPROBE;
}

export class MediaError extends Error { constructor(msg, stderr) { super(msg); this.code = 'MEDIA_ERROR'; this.stderr = stderr; } }

/** 运行进程，返回 { stdout, stderr }；失败抛 MediaError（附 stderr 末尾） */
export function run(bin, args, { timeoutMs = 30 * 60e3, onStderr, input } = {}) {
  return new Promise((resolvePromise, reject) => {
    const p = spawn(bin, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { const s = d.toString(); err += s; if (err.length > 2e6) err = err.slice(-1e6); onStderr?.(s); });
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new MediaError(`ffmpeg 超时（${Math.round(timeoutMs / 1000)}s）`, err.slice(-2000))); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(t); reject(new MediaError(`无法启动 ${bin}：${e.message}`)); });
    p.on('close', (code) => {
      clearTimeout(t);
      if (code === 0) resolvePromise({ stdout: out, stderr: err });
      else reject(new MediaError(`${bin.split(/[\\/]/).pop()} 退出码 ${code}：${err.trim().split('\n').slice(-3).join(' | ')}`, err.slice(-4000)));
    });
    if (input) { p.stdin.end(input); }
  });
}
export const ffmpeg = (args, opts) => run(ffmpegPath(), ['-hide_banner', '-nostdin', '-y', ...args], opts);

const ensureDir = (f) => mkdirSync(dirname(f), { recursive: true });
const r3 = (x) => Math.round(x * 1000) / 1000;

/** 探测：时长/分辨率/帧率/音轨 */
export async function probe(file) {
  try {
    const { stdout } = await run(ffprobePath(), ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { timeoutMs: 60e3 });
    const j = JSON.parse(stdout);
    const v = (j.streams || []).find((s) => s.codec_type === 'video');
    const a = (j.streams || []).filter((s) => s.codec_type === 'audio');
    const [n, d] = String(v?.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : v?.r_frame_rate || '30/1').split('/').map(Number);
    let w = v?.width || 0, h = v?.height || 0;
    const rot = Math.abs(Number(v?.tags?.rotate || v?.side_data_list?.find?.((x) => x.rotation !== undefined)?.rotation || 0));
    if (rot === 90 || rot === 270) [w, h] = [h, w];
    return { duration: r3(Number(j.format?.duration || v?.duration || 0)), width: w, height: h, fps: d ? r3(n / d) : 30, hasAudio: a.length > 0, codec: v?.codec_name || '', size: Number(j.format?.size || 0), bitrate: Number(j.format?.bit_rate || 0) };
  } catch (e) {
    // ffprobe 不可用时用 ffmpeg -i 兜底解析
    const r = await run(ffmpegPath(), ['-hide_banner', '-i', file], { timeoutMs: 60e3 }).catch((x) => ({ stderr: x.stderr || '' }));
    const s = r.stderr || '';
    const dm = s.match(/Duration: (\d+):(\d+):(\d+\.\d+)/);
    const vm = s.match(/Video: .*?, (\d{2,5})x(\d{2,5})/);
    const fm = s.match(/(\d+(?:\.\d+)?) fps/);
    if (!dm) throw new MediaError('无法读取视频信息：' + e.message);
    return { duration: r3(+dm[1] * 3600 + +dm[2] * 60 + +dm[3]), width: vm ? +vm[1] : 0, height: vm ? +vm[2] : 0, fps: fm ? +fm[1] : 30, hasAudio: /Audio:/.test(s), codec: '', size: 0, bitrate: 0 };
  }
}

/**
 * 镜头检测：ffmpeg scene 分数 > threshold 的帧作为切点；过短镜头并入前一个。
 * @returns {{index,start,end,duration}[]}
 */
export async function detectShots(file, { threshold = 0.18, minLen = 0.6, duration } = {}) {
  const dur = duration ?? (await probe(file)).duration;
  const { stderr } = await ffmpeg(['-i', file, '-an', '-sn', '-vf', `scale=320:-2,select='gt(scene,${threshold})',showinfo`, '-f', 'null', '-'], { timeoutMs: 20 * 60e3 }).catch((e) => ({ stderr: e.stderr || '' }));
  const hard = [...stderr.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1])).filter((t) => t > 0.05 && t < dur - 0.05);
  // 叠化（前后两个画面慢慢混过去）不是突变，上面那种办法认不出来：另外找一遍，叠化正中当换镜头的地方（D107）
  const fades = await detectDissolves(file).catch(() => []);
  const cuts = [...hard.filter((t) => !fades.some((f) => t > f.from - 0.1 && t < f.to + 0.1)), ...fades.map((f) => f.at)].sort((a, b) => a - b);
  return shotsFromCuts(cuts, dur, minLen).map((s) => { const f = fades.find((x) => Math.abs(x.at - s.start) < 0.02); return f ? { ...s, fade: [f.from, f.to] } : s; });
}

/**
 * 找叠化转场（D107）：叠化进行到一半时，画面正好约等于前后两个画面的平均；运镜、人物动作、硬切都没有这个特征。
 * 12-25 国风那条实测：3 处叠化这个比值 0.09~0.26，其余地方都在 0.43 以上。返回 [{ at, from, to }]（秒）。
 */
export async function detectDissolves(file, { fps = 10, minDiff = 40, maxRatio = 0.32 } = {}) {
  const w = 36, h = 64, size = w * h * 3;
  const dir = mkdtempSync(join(tmpdir(), 'fade-'));
  const raw = join(dir, 'f.rgb');
  try {
    await ffmpeg(['-i', file, '-an', '-sn', '-vf', `fps=${fps},scale=${w}:${h}:flags=area,format=rgb24`, '-f', 'rawvideo', raw], { timeoutMs: 20 * 60e3 });
    const buf = readFileSync(raw);
    return dissolvesOf((i) => buf.subarray(i * size, (i + 1) * size), Math.floor(buf.length / size), { fps, minDiff, maxRatio });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
export function dissolvesOf(frame, n, { fps = 10, minDiff = 40, maxRatio = 0.32 } = {}) {
  const at = (i, d) => {
    if (i - d < 0 || i + d >= n) return null;
    const a = frame(i - d), b = frame(i + d), m = frame(i);
    let diff = 0, off = 0;
    for (let k = 0; k < a.length; k++) { diff += Math.abs(a[k] - b[k]); off += Math.abs(m[k] - (a[k] + b[k]) / 2); }
    return { diff: diff / a.length, ratio: off / Math.max(1, diff) };
  };
  const wide = [Math.round(fps * 0.5), Math.round(fps * 0.8)], near = Math.max(1, Math.round(fps * 0.3));
  const best = Array.from({ length: n }, (_, i) => {
    const r = wide.map((d) => at(i, d)).filter((x) => x && x.diff >= minDiff && x.ratio <= maxRatio);
    return r.length ? Math.min(...r.map((x) => x.ratio)) : null;
  });
  const out = [];
  for (let i = 0; i < n; i++) {
    if (best[i] == null) continue;
    let j = i;
    while (j + 1 < n && best[j + 1] != null) j++;
    // 一处叠化连着好几帧都像：最像的那一帧是正中；两头到「和前后 0.3 秒的平均对不上」为止
    let c = i;
    for (let k = i; k <= j; k++) if (best[k] < best[c]) c = k;
    const mixed = (k) => { const x = at(k, near); return !!x && x.diff >= minDiff * 0.5 && x.ratio <= 0.36; };
    let a = c, b = c;
    while (a - 1 >= 0 && mixed(a - 1)) a--;
    while (b + 1 < n && mixed(b + 1)) b++;
    // 只有 1 帧像的是硬切 / 闪一下，不算
    if (b - a >= 2) out.push({ at: r3((a + b) / 2 / fps), from: r3(Math.max(0, (a - 1) / fps)), to: r3((b + 1) / fps) });
    i = Math.max(j, b);
  }
  return out;
}

export function shotsFromCuts(cuts, dur, minLen = 0.6) {
  const bounds = [0];
  for (const c of cuts) if (c - bounds[bounds.length - 1] >= minLen) bounds.push(c);
  if (dur - bounds[bounds.length - 1] < minLen && bounds.length > 1) bounds.pop();
  bounds.push(dur);
  const shots = [];
  for (let i = 0; i < bounds.length - 1; i++) shots.push({ index: i, start: r3(bounds[i]), end: r3(bounds[i + 1]), duration: r3(bounds[i + 1] - bounds[i]) });
  return shots;
}

/** 抽一帧（t 秒）。末帧可能超出流末尾，自动回退 */
export async function extractFrame(file, t, out, { width = 720 } = {}) {
  ensureDir(out);
  for (const back of [0, 0.1, 0.3, 0.6, 1.0]) {
    try {
      await ffmpeg(['-ss', String(Math.max(0, t - back).toFixed(3)), '-i', file, '-frames:v', '1', '-vf', `scale='min(${width},iw)':-2,format=yuvj420p`, '-q:v', '2', '-strict', 'unofficial', out], { timeoutMs: 60e3 });
      if (existsSync(out) && statSync(out).size > 0) return out;
    } catch (_) {}
  }
  throw new MediaError(`抽帧失败 t=${t}`);
}

/**
 * 按固定间隔批量抽帧（2026-12-21 提速）：一次 ffmpeg 解码出全部帧，替代「一帧起一个进程」。
 * 「看原视频」里的逐帧看图原来每帧要起 2 个 ffmpeg（抽帧 + 缩放），一条 60 秒的片子就是 240 个进程，
 * 重头戏全耗在进程启动上。这里用一次解码 + split 同时产出多套尺寸，进程数从 2N 降到 1。
 * 返回按时间升序的 [{ t, [variant.name]: 文件路径 }]，t 与「从 start 起每 step 秒一帧」严格对齐。
 * @param {{start?:number, step?:number, variants?:{name:string,width:number,height?:number}[]}} opts
 *   variants 里不给 height 就按宽度等比（高度取偶数）；给了就强制这个高度（OCR 要 28 的整数倍）。
 */
export async function extractFrameStrip(file, outDir, { start = 0, step = 0.5, variants = [{ name: 'f', width: 540 }] } = {}) {
  if (!(step > 0)) throw new MediaError('抽帧间隔必须大于 0');
  if (!variants.length) throw new MediaError('至少要一档尺寸');
  mkdirSync(outDir, { recursive: true });
  const fps = `fps=${(1 / step).toFixed(6)}`;
  const names = variants.map((v, i) => `v${i}`);
  const chains = [`[0:v]${fps},split=${variants.length}${names.map((n) => `[${n}in]`).join('')}`];
  for (const [i, v] of variants.entries()) {
    const scale = v.height ? `scale=${v.width}:${v.height}` : `scale='min(${v.width},iw)':-2`;
    chains.push(`[${names[i]}in]${scale},format=yuvj420p[${names[i]}out]`);
  }
  const args = ['-ss', String(Math.max(0, start).toFixed(3)), '-i', file, '-an', '-sn', '-filter_complex', chains.join(';')];
  for (const [i, v] of variants.entries()) {
    args.push('-map', `[${names[i]}out]`, '-q:v', '2', '-strict', 'unofficial', join(outDir, `${v.name}_%05d.jpg`));
  }
  await ffmpeg(args, { timeoutMs: 10 * 60e3 });
  const lists = variants.map((v) => {
    const re = new RegExp(`^${v.name}_(\\d{5})\\.jpg$`);
    return readdirSync(outDir).map((f) => ({ f, m: re.exec(f) })).filter((x) => x.m).sort((a, b) => Number(a.m[1]) - Number(b.m[1])).map((x) => x.f);
  });
  const n = Math.min(...lists.map((l) => l.length));
  if (!n) throw new MediaError(`批量抽帧失败：一帧都没出来（${file}）`);
  return Array.from({ length: n }, (_, i) => {
    const row = { t: r3(start + i * step) };
    for (const [k, v] of variants.entries()) row[v.name] = join(outDir, lists[k][i]);
    return row;
  });
}

/**
 * 屏幕某块区域随时间的缩略灰度图（看花字/标题什么时候出现、什么时候消失用）：
 * 从 start 到 end 每 step 秒取一帧，裁出 box（0~1 相对坐标），缩成 w×h 灰度。返回 { start, step, w, h, frames: Buffer[] }。
 */
export async function regionSamples(file, { start = 0, end, box, step = 0.5, w = 48, h = 16, out }) {
  ensureDir(out);
  const c = (v) => Math.max(0, Math.min(1, Number(v) || 0));
  const bx = { x: c(box.x), y: c(box.y), w: Math.max(0.02, Math.min(1 - c(box.x), c(box.w))), h: Math.max(0.02, Math.min(1 - c(box.y), c(box.h))) };
  const crop = `crop=trunc(iw*${bx.w.toFixed(4)}/2)*2:trunc(ih*${bx.h.toFixed(4)}/2)*2:trunc(iw*${bx.x.toFixed(4)}):trunc(ih*${bx.y.toFixed(4)})`;
  await ffmpeg(['-ss', Math.max(0, start).toFixed(3), '-t', Math.max(step, end - start).toFixed(3), '-i', file, '-an', '-vf', `fps=${(1 / step).toFixed(4)},${crop},scale=${w}:${h}:flags=area,format=gray`, '-f', 'rawvideo', out], { timeoutMs: 10 * 60e3 });
  const buf = readFileSync(out);
  const n = Math.floor(buf.length / (w * h));
  return { start, step, w, h, frames: Array.from({ length: n }, (_, i) => buf.subarray(i * w * h, (i + 1) * w * h)) };
}


// —— 量转场（2026-12-19）：卡点变装把换装点对齐到原片真实的转场帧 ——

/**
 * 找转场：缩成 96×170 灰度逐帧算帧差，峰值 > peak 且相隔 > minGap 秒的算一次转场（切点 = 峰值那一帧）。
 * swipe：切点前约 0.17 秒里有没有明显的甩动（帧差 > max(2.5, 中位帧差×4)）——原片和模型做得好的都有，硬切没有。
 */
export async function detectCuts(file, { peak = 6, minGap = 0.25, out } = {}) {
  const info = await probe(file);
  const fps = info.fps || 30;
  const W = 96, H = 170, N = W * H;
  const raw = out || `${file}.cuts.gray`;
  await ffmpeg(['-i', file, '-an', '-vf', `scale=${W}:${H},format=gray`, '-f', 'rawvideo', raw], { timeoutMs: 10 * 60e3 });
  const b = readFileSync(raw);
  try { (await import('node:fs')).unlinkSync(raw); } catch (_) {}
  const n = Math.floor(b.length / N);
  const d = [0];
  for (let i = 1; i < n; i++) { let sum = 0; for (let k = 0; k < N; k++) sum += Math.abs(b[i * N + k] - b[(i - 1) * N + k]); d.push(sum / N); }
  const base = [...d].sort((x, y) => x - y)[Math.floor(n / 2)] || 0;
  const cuts = [];
  for (let i = 2; i < n - 1; i++) {
    if (d[i] > peak && d[i] >= d[i - 1] && d[i] >= d[i + 1] && (!cuts.length || i - cuts.at(-1).frame > fps * minGap)) {
      const pre = d.slice(Math.max(1, i - Math.round(fps * 0.17)), i);
      cuts.push({ frame: i, t: i / fps, peak: d[i], swipe: Math.max(0, ...pre) > Math.max(2.5, base * 4) });
    }
  }
  return { fps, frames: n, duration: info.duration, base, cuts };
}

// —— 口播（2026-12-19，D95）：声音响度曲线（找句间停顿）、字幕区什么时候换字 ——

/** 声音响度曲线：每 step 秒一个 dB 值（单声道 16k）；没有声音返回 [] */
export async function audioEnvelope(file, { step = 0.05, out } = {}) {
  const raw = out || `${file}.env.pcm`;
  try { await ffmpeg(['-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', raw], { timeoutMs: 10 * 60e3 }); }
  catch (_) { return []; }
  const b = readFileSync(raw);
  try { (await import('node:fs')).unlinkSync(raw); } catch (_) {}
  const n = Math.floor(b.length / 2), w = Math.max(1, Math.round(16000 * step)), env = [];
  for (let s = 0; s + w <= n; s += w) {
    let e = 0; for (let i = 0; i < w; i++) { const v = b.readInt16LE((s + i) * 2) / 32768; e += v * v; }
    env.push(Math.round(10 * Math.log10(e / w + 1e-12) * 10) / 10);
  }
  return env;
}

/**
 * 字幕区（画面纵向 y0~y1 这一横条）什么时候换字：逐帧比这一条的变化，跳得明显的那一帧算一次切换。
 * 只看 [start, end]；返回切换时刻（秒，绝对时间）。相邻两次至少隔 minGap 秒（一句字幕不会不到半秒就换）。
 */
export async function bandSwitches(file, { y0 = 0.72, y1 = 0.88, start = 0, end, thr = 14, minGap = 0.5, out } = {}) {
  const W = 160, H = 24, N = W * H;
  const raw = out || `${file}.band.gray`;
  const dur = end != null ? Math.max(0.1, end - start) : null;
  const yy0 = Math.max(0, Math.min(0.98, y0)), hh = Math.max(0.02, Math.min(1 - yy0, y1 - y0));
  await ffmpeg(['-ss', String(start), '-i', file, ...(dur ? ['-t', String(dur)] : []), '-an', '-vf', `crop=iw*0.9:ih*${hh.toFixed(4)}:iw*0.05:ih*${yy0.toFixed(4)},scale=${W}:${H},format=gray`, '-f', 'rawvideo', raw], { timeoutMs: 10 * 60e3 });
  const info = await probe(file);
  const fps = info.fps || 30;
  const b = readFileSync(raw);
  try { (await import('node:fs')).unlinkSync(raw); } catch (_) {}
  const n = Math.floor(b.length / N), out2 = [];
  for (let i = 1; i < n; i++) {
    let s = 0; for (let k = 0; k < N; k++) s += Math.abs(b[i * N + k] - b[(i - 1) * N + k]);
    const d = s / N, t = start + i / fps;
    if (d > thr && (!out2.length || t - out2.at(-1) >= minGap)) out2.push(Math.round(t * 1000) / 1000);
  }
  return out2;
}

/**
 * 口播分段的接缝（2026-12-19 D96）：各段同时生成、直接硬拼会跳一下（人的姿势、位置差一点点）。
 * 接缝都在句子之间的停顿上：把前一段最后 k 帧和后一段最前 k 帧换成 2k 帧「变形过渡」——
 * 拿前一段倒数第 k+1 帧和后一段第 k 帧做运动插帧，补出中间的画面（剪辑里的 morph cut）。总帧数不变，声音不用挪。
 * clips：同一尺寸 / 帧率的片段（已经 fitClip 过）；返回 { out, bridged }。
 */
export async function morphJoin(clips, out, { k = 3, fps = 24, tmpDir, hard = [] } = {}) {
  ensureDir(out);
  if (!clips?.length) throw new MediaError('没有片段');
  if (clips.length === 1) { await ffmpeg(['-i', clips[0], '-c', 'copy', out]); return { out, bridged: 0 }; }
  const dir = tmpDir || dirname(out);
  const tag = Date.now();
  const frames = [];
  for (const c of clips) frames.push(Math.round((await probe(c)).duration * fps));
  const enc = ['-an', '-c:v', 'libx264', '-preset', 'fast', '-crf', '17', '-pix_fmt', 'yuv420p', '-r', String(fps)];
  const parts = [];
  let bridged = 0;
  for (let i = 0; i < clips.length; i++) {
    const n = frames[i];
    const cutHead = i > 0 && !hard[i - 1] && frames[i - 1] > 2 * k + 2 && n > 2 * k + 2 ? k : 0;
    // hard[i] = 第 i 和 i+1 段之间原片本来就是镜头切换：照旧硬切，不做过渡
    const ok = (j) => j >= 0 && j < clips.length - 1 && !hard[j] && frames[j] > 2 * k + 2 && frames[j + 1] > 2 * k + 2;
    const cutTail = ok(i) ? k : 0;
    const piece = join(dir, `mj_${tag}_${i}.mp4`);
    await ffmpeg(['-i', clips[i], '-vf', `select='between(n\\,${cutHead}\\,${n - cutTail - 1})',setpts=N/(${fps}*TB)`, ...enc, '-frames:v', String(n - cutHead - cutTail), piece]);
    parts.push(piece);
    if (cutTail) {
      // 过渡：前一段倒数第 k+1 帧 → 后一段第 k 帧，插出 2k 帧
      const a = join(dir, `mj_${tag}_${i}_a.png`), b = join(dir, `mj_${tag}_${i}_b.png`);
      await ffmpeg(['-i', clips[i], '-vf', `select='eq(n\\,${n - k - 1})'`, '-frames:v', '1', a]);
      await ffmpeg(['-i', clips[i + 1], '-vf', `select='eq(n\\,${k})'`, '-frames:v', '1', b]);
      const seq = join(dir, `mj_${tag}_${i}_%d.png`);
      const { copyFileSync } = await import('node:fs');
      // 三帧（a, b, b）：只给两帧时 minterpolate 一帧都不出
      copyFileSync(a, seq.replace('%d', '1')); copyFileSync(b, seq.replace('%d', '2')); copyFileSync(b, seq.replace('%d', '3'));
      const bridge = join(dir, `mj_${tag}_${i}_bridge.mp4`);
      try {
        // 两帧当 1 帧/秒的片子，插到每秒 2k+1 帧：第 1..2k 帧就是中间的过渡画面
        // scd=none：两帧差得多时 minterpolate 会当成换镜头、只重复不插帧
        await ffmpeg(['-framerate', '1', '-i', seq, '-vf', `minterpolate=fps=${2 * k + 1}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1:scd=none,select='between(n\\,1\\,${2 * k})',setpts=N/(${fps}*TB)`, ...enc, '-frames:v', String(2 * k), bridge]);
        bridged++;
      } catch (_) {
        // 插帧失败：两帧之间做 2k 帧的交叉淡化（至少不是硬跳）
        await ffmpeg(['-loop', '1', '-t', String(k / fps), '-i', a, '-loop', '1', '-t', String(k / fps), '-i', b, '-filter_complex', `[0][1]xfade=transition=fade:duration=${(k / fps).toFixed(4)}:offset=0,fps=${fps}`, ...enc, '-frames:v', String(2 * k), bridge]);
      }
      parts.push(bridge);
    }
  }
  await concatClips(parts, out);
  return { out, bridged };
}

/** 每个镜头抽首/中/尾三帧。2026-12-22 A5：多个镜头限并发抽（原来一个镜头接一个镜头串行等 ffmpeg），返回顺序仍与 shots 一致 */
export async function extractKeyframes(file, shots, outDir, { width = 720, concurrency = 3 } = {}) {
  mkdirSync(outDir, { recursive: true });
  const res = new Array(shots.length);
  let next = 0;
  const limit = Math.max(1, Math.min(Number(concurrency) || 3, shots.length || 1));
  const worker = async () => {
    while (next < shots.length) {
      const k = next++;
      const s = shots[k];
      // 两头是叠化的：避开混在一起的那几帧（不然看图会说「人物有重影」，照着写的提示词也跟着错，D107）
      const a = s.fade ? Math.min(s.fade[1], s.end) : s.start, after = shots[k + 1]?.fade, b = after ? Math.max(after[0], a) : s.end, d = b - a;
      const pts = { first: a + Math.min(0.05, d / 4), mid: a + d / 2, last: Math.max(a, b - 0.08) };
      const files = {};
      for (const [name, t] of Object.entries(pts)) files[name] = await extractFrame(file, t, join(outDir, `shot${String(s.index).padStart(2, '0')}_${name}.jpg`), { width });
      res[k] = files;
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return res;
}

/**
 * 产品视频 → 几张清楚、角度不同的产品图（D97，客户在「产品」里上传视频）：
 * 每隔 step 秒取一张 128×128 灰度小图，按时间均分成 count 段，每段取最清楚的一张（拉普拉斯方差最大）；
 * 全黑 / 一片平（没细节）的不要，和已选的太像（平均差 < minDiff）也不要。返回 [{ t, file }]（按时间先后）。
 */
export function frameStats(buf, W, H) {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i];
  const mean = sum / buf.length;
  let s1 = 0, s2 = 0, n = 0;
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      const l = 4 * buf[i] - buf[i - 1] - buf[i + 1] - buf[i - W] - buf[i + W];
      s1 += l; s2 += l * l; n++;
    }
  }
  return { mean, sharp: s2 / n - (s1 / n) ** 2 };
}
export function frameDiff(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}
export async function pickFrames(file, outDir, { count = 6, width = 1080, maxSec = 120, minDiff = 8 } = {}) {
  mkdirSync(outDir, { recursive: true });
  const info = await probe(file);
  const dur = Math.min(maxSec, Number(info.duration) || 0);
  if (!(dur > 0)) throw new MediaError('视频时长读不出来');
  const step = Math.max(0.25, dur / 240);
  const W = 128, H = 128, N = W * H;
  const raw = join(outDir, 'cand.gray');
  await ffmpeg(['-t', dur.toFixed(3), '-i', file, '-vf', `fps=${(1 / step).toFixed(4)},scale=${W}:${H},format=gray`, '-f', 'rawvideo', raw], { timeoutMs: 5 * 60e3 });
  const all = readFileSync(raw);
  const cands = [];
  for (let i = 0; i * N + N <= all.length; i++) {
    const buf = all.subarray(i * N, i * N + N);
    const { mean, sharp } = frameStats(buf, W, H);
    // 全黑、或者一片平（过曝白屏 / 纯色转场）的不要；白底产品图有细节，照样能选
    if (mean < 18 || sharp < 2) continue;
    cands.push({ t: Math.min(dur - 0.05, i * step), buf, sharp });
  }
  if (!cands.length) throw new MediaError('视频里没有能用的画面（太暗或看不清）');
  const k = Math.max(1, Math.min(count, cands.length));
  const picked = [];
  for (let w = 0; w < k; w++) {
    const lo = (dur * w) / k, hi = (dur * (w + 1)) / k;
    const inWin = cands.filter((c) => c.t >= lo && c.t < hi).sort((a, b) => b.sharp - a.sharp);
    const c = inWin.find((x) => picked.every((p) => frameDiff(p.buf, x.buf) >= minDiff));
    if (c) picked.push(c);
  }
  if (!picked.length) picked.push([...cands].sort((a, b) => b.sharp - a.sharp)[0]);
  picked.sort((a, b) => a.t - b.t);
  const out = [];
  for (const [i, c] of picked.entries()) out.push({ t: c.t, file: await extractFrame(file, c.t, join(outDir, `frame_${i}.jpg`), { width }) });
  return out;
}

export async function lastFrame(file, out, { width = 1080 } = {}) {
  const { duration } = await probe(file);
  return extractFrame(file, Math.max(0, duration - 0.05), out, { width });
}

// 源文件帧率缓存：切段时同一文件会被切很多次，没必要每段都 ffprobe 一遍
const fpsCache = new Map();
async function srcFpsOf(file) {
  const hit = fpsCache.get(file);
  if (hit !== undefined) return hit;
  let fps = 0;
  try { fps = (await probe(file)).fps || 0; } catch { fps = 0; }
  if (fpsCache.size > 500) fpsCache.clear();
  fpsCache.set(file, fps);
  return fps;
}

/**
 * 切一段（重编码保证关键帧对齐，CRF16 高质量）。
 * maxFps：输出帧率上限。手机拍的视频常见 60.002 fps，而 Seedance 2.5 的视频编辑要求参考视频 ≤60 fps，
 * 超一点点就 400 InvalidParameter（"video frame rate ... must be less than or equal to 60"），所以这里统一下压。
 * 传 0 / null 表示保留源帧率。
 */
export async function cutSegment(file, start, end, out, { audio = true, maxFps = 60 } = {}) {
  ensureDir(out);
  const fps = maxFps ? await srcFpsOf(file) : 0;
  const args = ['-ss', start.toFixed(3), '-i', file, '-t', (end - start).toFixed(3)];
  if (fps > maxFps) args.push('-r', String(maxFps)); // CFR 化，输出正好 maxFps
  args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p',
    ...(audio ? ['-c:a', 'aac', '-b:a', '128k'] : ['-an']), '-movflags', '+faststart', out);
  await ffmpeg(args);
  return out;
}

/**
 * 帧率兜底：已有片段（存量数据 / 上游给的）帧率超上限时重编码降帧，分辨率与音轨不动。
 * 用途：送 Seedance 前确保参考视频 ≤60 fps，不改分辨率是为了不破坏 ratio=adaptive 的原始比例。
 * @returns {{out:string, changed:boolean, fps:number}}
 */
export async function limitFps(file, out, { maxFps = 60 } = {}) {
  const info = await probe(file);
  if (!(info.fps > maxFps)) return { out: file, changed: false, fps: info.fps };
  ensureDir(out);
  await ffmpeg(['-i', file, '-r', String(maxFps), '-c:v', 'libx264', '-preset', 'fast', '-crf', '17', '-pix_fmt', 'yuv420p',
    '-c:a', 'copy', '-movflags', '+faststart', out]);
  return { out, changed: true, fps: maxFps };
}

/**
 * 人脸打码：boxesTimeline = [{ t, box:{x,y,w,h}（0~1 归一化）}]，按时间分区间画黑条。
 * mode: eyes（眼部黑条，同 mask_face.py：y+0.20h ~ y+0.50h）| upper（上半脸：y-0.10h ~ y+0.58h）
 */
export function maskRects(box, mode) {
  const m = 0.18 * box.w;
  const [y0, y1] = mode === 'upper' ? [box.y - 0.10 * box.h, box.y + 0.58 * box.h] : [box.y + 0.20 * box.h, box.y + 0.50 * box.h];
  const x0 = Math.max(0, box.x - m), x1 = Math.min(1, box.x + box.w + m);
  return { x: x0, y: Math.max(0, y0), w: x1 - x0, h: Math.min(1, y1) - Math.max(0, y0) };
}

export function maskFilter(boxesTimeline, mode, duration) {
  const pts = [...boxesTimeline].filter((b) => b.box).sort((a, b) => a.t - b.t);
  if (!pts.length) return null;
  const parts = [];
  for (let i = 0; i < pts.length; i++) {
    const t0 = i === 0 ? 0 : (pts[i - 1].t + pts[i].t) / 2;
    const t1 = i === pts.length - 1 ? duration + 1 : (pts[i].t + pts[i + 1].t) / 2;
    const r = maskRects(pts[i].box, mode);
    parts.push(`drawbox=x=iw*${r.x.toFixed(4)}:y=ih*${r.y.toFixed(4)}:w=iw*${r.w.toFixed(4)}:h=ih*${r.h.toFixed(4)}:color=black@1:t=fill:enable='between(t,${t0.toFixed(3)},${t1.toFixed(3)})'`);
  }
  return parts.join(',');
}

export async function maskVideo(file, out, boxesTimeline, mode = 'eyes') {
  const { duration } = await probe(file);
  const vf = maskFilter(boxesTimeline, mode, duration);
  ensureDir(out);
  if (!vf) { await ffmpeg(['-i', file, '-c', 'copy', out]); return { out, masked: false }; }
  await ffmpeg(['-i', file, '-vf', vf, '-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p', '-c:a', 'copy', out]);
  return { out, masked: true };
}

/**
 * 擦掉参考视频里的屏幕文字（补充说明 2 §5：默认路径「参考帧先擦字」，让模型出干净画面，文字由代码叠加）。
 * boxes: [{ x, y, w, h (0~1), start, end (秒，相对本段) }]
 */
export async function eraseText(file, out, boxes) {
  ensureDir(out);
  const info = await probe(file);
  const W = info.width, H = info.height;
  const f = (boxes || []).map((b) => {
    const x = Math.max(1, Math.round(b.x * W) - 4), y = Math.max(1, Math.round(b.y * H) - 4);
    const w = Math.max(4, Math.min(W - x - 2, Math.round(b.w * W) + 8)), h = Math.max(4, Math.min(H - y - 2, Math.round(b.h * H) + 8));
    return `delogo=x=${x}:y=${y}:w=${w}:h=${h}:enable='between(t,${Math.max(0, b.start ?? 0).toFixed(2)},${(b.end ?? 9999).toFixed(2)})'`;
  });
  if (!f.length) { await ffmpeg(['-i', file, '-c', 'copy', out]); return out; }
  await ffmpeg(['-i', file, '-vf', f.join(','), '-c:v', 'libx264', '-preset', 'fast', '-crf', '17', '-pix_fmt', 'yuv420p', '-c:a', 'copy', out]);
  return out;
}

/**
 * 片头闪一下的封面（2026-12-25，D107）：有的原片开头一两帧是封面图（别人的脸、别的产品），马上切到正片，
 * 照着它生成，新片开头也会闪一下原片的封面。0.4 秒以内从一张定住的图切到正片 → 返回切换的时间，没有返回 0。
 */
export async function headFlash(file, { maxSec = 0.4, thr = 24 } = {}) {
  const W = 48, H = 84, N = W * H;
  const info = await probe(file);
  if (!(info.duration > 1.5)) return 0;
  const raw = `${file}.head.gray`;
  await ffmpeg(['-i', file, '-t', '1', '-an', '-vf', `scale=${W}:${H},format=gray`, '-f', 'rawvideo', raw]);
  const b = readFileSync(raw);
  try { (await import('node:fs')).unlinkSync(raw); } catch (_) {}
  const n = Math.floor(b.length / N), fps = info.fps || 30;
  const d = [];
  for (let i = 1; i < n; i++) { let s = 0; for (let k = 0; k < N; k++) s += Math.abs(b[i * N + k] - b[(i - 1) * N + k]); d.push(s / N); }
  // 第一次整屏切换：切之前画面是定住的（封面图不会动），切完后面几帧是稳的（还在一直大变 = 快节奏闪切 / 甩镜头，不动）
  const cut = d.findIndex((x) => x > thr);
  const at = cut + 1;
  if (cut < 0 || at / fps > maxSec + 1e-6) return 0;
  if (d.slice(0, cut).some((x) => x > 3) || d.slice(cut + 1, cut + 5).some((x) => x > thr * 0.8)) return 0;
  return Math.round((at / fps) * 1000) / 1000;
}
/** 去掉片头闪的那一下：用正片的第一帧顶上，总时长和声音都不变 */
export async function coverHeadFlash(file, out, sec) {
  ensureDir(out);
  await ffmpeg(['-i', file, '-vf', `trim=start=${(sec + 0.001).toFixed(3)},setpts=PTS-STARTPTS,tpad=start_duration=${sec.toFixed(3)}:start_mode=clone`, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', out]);
  return out;
}

/** 从原声里尽量分出伴奏（模拟用：经典的左右声道相减去人声；单声道时结果近似静音） */
export async function centerCancel(file, out) {
  ensureDir(out);
  await ffmpeg(['-i', file, '-vn', '-af', 'pan=stereo|c0=c0-c1|c1=c1-c0,highpass=f=60,volume=1.5', '-c:a', 'aac', '-b:a', '160k', out]);
  return out;
}

/** 平均音量（dB）：用 ffmpeg volumedetect 的 mean_volume；解析不出来返回 null */
export async function meanVolume(file) {
  try {
    const r = await run(ffmpegPath(), ['-hide_banner', '-nostdin', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { timeoutMs: 120e3 }).catch((x) => ({ stderr: x.stderr || '' }));
    const m = String(r.stderr || '').match(/mean_volume:\s*(-?[\d.]+)\s*dB/);
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

/** 统一分辨率/帧率/像素格式（拼接前） */
export async function normalizeClip(file, out, { width = 1080, height = 1920, fps = 30, duration = null } = {}) {
  ensureDir(out);
  // 生成结果可能比原段略短：末帧定格补齐，保证时间轴与原片一致
  const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps}${duration ? ',tpad=stop_mode=clone:stop_duration=10' : ''},format=yuv420p`;
  const args = ['-i', file, '-vf', vf, '-an', '-c:v', 'libx264', '-preset', 'fast', '-crf', '17'];
  if (duration) args.push('-t', duration.toFixed(3));
  await ffmpeg([...args, out]);
  return out;
}

/**
 * 生成段时长对不上原段时怎么补（纯函数，好测）：
 * 先整段均匀变速（不超过 ±maxStretch，看不出快慢），变速后还差的才定格补齐（只在极端情况下才会有）。
 * 以前是直接把最后一帧定格补齐：4.04 秒的生成段补到 4.4 秒 = 停住 0.37 秒，成片里明显卡一下。
 * @returns {{ factor: number, padSec: number }} factor > 1 表示放慢
 */
export function planFit(srcDur, target, maxStretch = 0.15) {
  if (!(srcDur > 0) || !(target > 0)) return { factor: 1, padSec: 0 };
  const factor = Math.min(1 + maxStretch, Math.max(1 - maxStretch, target / srcDur));
  return { factor: Math.round(factor * 1e6) / 1e6, padSec: r3(Math.max(0, target - srcDur * factor)) };
}

/**
 * 合成前把一段生成画面对齐到原段时长，并统一分辨率 / 帧率（替代 normalizeClip 的「末帧定格补齐」）：
 *   - 时长：planFit() 均匀变速，不定格；
 *   - 帧率：生成模型常出 24 帧，成片 30 帧。用 fps 滤镜转换会每 4 帧重复一帧（全程轻微顿挫），
 *     interp='mci' 时用运动插帧补出中间帧（较慢，约 7 倍实时）；'blend' 用相邻帧混合（快，但快动作会有拖影）；'none' 退回重复帧。
 *     帧率本来就对、也不用变速时不插帧。
 *   - 插帧在原分辨率上做，做完再缩放，省时间。
 * @returns {{ out, factor, padSec, interpolated }}
 */
export async function fitClip(file, out, { width = 1080, height = 1920, fps = 30, duration, interp = 'mci', maxStretch = 0.15 } = {}) {
  ensureDir(out);
  const info = await probe(file);
  const { factor, padSec } = duration ? planFit(info.duration, duration, maxStretch) : { factor: 1, padSec: 0 };
  const effFps = (info.fps || fps) / factor;
  const needInterp = interp !== 'none' && Math.abs(effFps - fps) > 0.01;
  const chain = [];
  if (Math.abs(factor - 1) > 1e-6) chain.push(`setpts=PTS*${factor}`);
  if (needInterp && interp === 'mci') chain.push(`minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`);
  else if (needInterp && interp === 'blend') chain.push(`framerate=fps=${fps}`);
  // 插帧输出的时间戳不规整，不再过一道 fps 的话按时长截会少截 1~2 帧（实测 4.5 秒只出了 4.43 秒）
  chain.push(`fps=${fps}`);
  chain.push(`scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos`, `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`, 'setsar=1');
  // 插帧 / 变速后末尾差 1~2 帧（最后一帧的显示时长），加上 padSec，用定格补齐这一点点（≤ 0.1 秒看不出）
  if (duration) chain.push(`tpad=stop_mode=clone:stop_duration=${r3(padSec + 0.2)}`);
  chain.push('format=yuv420p');
  const args = ['-i', file, '-vf', chain.join(','), '-an', '-c:v', 'libx264', '-preset', 'fast', '-crf', '17', '-r', String(fps)];
  // 按帧数截（比 -t 准）：拼接后的总时长要和原片一帧不差，配音时间轴才对得上
  if (duration) args.push('-frames:v', String(Math.round(duration * fps)));
  await ffmpeg([...args, out], { timeoutMs: 30 * 60e3 });
  return { out, factor, padSec, interpolated: needInterp ? interp : null };
}

/**
 * 按接缝拼接：seams[i] 是第 i 段与第 i+1 段之间的交叉淡化秒数，0 = 硬切。
 * 全是硬切时走无损拼接（和以前一样）；有淡化时整体重新编码（xfade 链）。
 * 调用方负责给需要淡化的相邻两段各多留 seam/2 秒，总时长才不变。
 */
export async function joinClips(files, out, { seams = [] } = {}) {
  if (!seams.some((s) => s > 0)) return concatClips(files, out);
  ensureDir(out);
  const durs = [];
  for (const f of files) durs.push((await probe(f)).duration);
  const inputs = files.flatMap((f) => ['-i', f]);
  const parts = files.map((_, i) => `[${i}:v]settb=AVTB,setpts=PTS-STARTPTS[v${i}]`);
  let acc = 'v0';
  let accLen = durs[0];
  for (let i = 1; i < files.length; i++) {
    const s = Math.max(0, Math.min(seams[i - 1] || 0, durs[i - 1] / 2, durs[i] / 2));
    const o = `x${i}`;
    if (s > 0) { parts.push(`[${acc}][v${i}]xfade=transition=fade:duration=${r3(s)}:offset=${r3(accLen - s)}[${o}]`); accLen += durs[i] - s; }
    else { parts.push(`[${acc}][v${i}]concat=n=2:v=1:a=0[${o}]`); accLen += durs[i]; }
    acc = o;
  }
  await ffmpeg([...inputs, '-filter_complex', parts.join(';'), '-map', `[${acc}]`, '-an', '-c:v', 'libx264', '-preset', 'fast', '-crf', '17', '-pix_fmt', 'yuv420p', out], { timeoutMs: 30 * 60e3 });
  return out;
}

/** 无损拼接（输入已统一编码参数） */
export async function concatClips(files, out) {
  ensureDir(out);
  const list = out + '.txt';
  writeFileSync(list, files.map((f) => `file '${resolve(f).replace(/'/g, "'\\''")}'`).join('\n'));
  await ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', out]);
  return out;
}

/**
 * 配音轨合成：把逐句音频按起始时间放到时间轴上，混入 BGM（人声出现时闪避），响度归一 -16 LUFS。
 * lines: [{ file, start }]
 */
export async function buildAudioTrack({ lines, duration, bgm = null, bgmVolume = 0.18, out }) {
  ensureDir(out);
  const inputs = [];
  const filters = [];
  lines.forEach((l, i) => { inputs.push('-i', l.file); filters.push(`[${i}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${Math.round(l.start * 1000)}|${Math.round(l.start * 1000)}[v${i}]`); });
  const n = lines.length;
  let voice = '';
  if (n) { filters.push(`${lines.map((_, i) => `[v${i}]`).join('')}amix=inputs=${n}:normalize=0:dropout_transition=0,apad,atrim=0:${duration.toFixed(3)}[voice]`); voice = '[voice]'; }
  else { inputs.push('-f', 'lavfi', '-t', duration.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo'); voice = `[${0}:a]`; }
  if (bgm) {
    const bi = n ? n : 1;
    // 背景音乐够长就不循环（对某些 AAC 文件 -stream_loop 会让滤镜图卡住）；不够长才循环
    let bgmDur = 0;
    try { bgmDur = (await probe(bgm)).duration || 0; } catch (_) {}
    if (bgmDur >= duration) inputs.push('-i', bgm); else inputs.push('-stream_loop', '-1', '-i', bgm);
    filters.push(`[${bi}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${bgmVolume},atrim=0:${duration.toFixed(3)},afade=t=out:st=${Math.max(0, duration - 1.5).toFixed(3)}:d=1.5[bgm]`);
    if (n) {
      filters.push(`[voice]asplit=2[vmain][vside]`);
      filters.push(`[bgm][vside]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[ducked]`);
      filters.push(`[vmain][ducked]amix=inputs=2:normalize=0:duration=first[mix]`);
    } else filters.push(`${voice}[bgm]amix=inputs=2:normalize=0:duration=first[mix]`);
  } else filters.push(`${voice}anull[mix]`);
  filters.push(`[mix]loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[out]`);
  await ffmpeg([...inputs, '-filter_complex', filters.join(';'), '-map', '[out]', '-t', duration.toFixed(3), '-c:a', 'aac', '-b:a', '192k', out]);
  return out;
}

/** 合成成片：视频 + 音轨 + 字幕(ASS) + 显式角标 + 元数据 */
export async function muxFinal({ video, audio, ass = null, fontsDir = null, labelText = null, fontFile = null, metadataArgs = [], out }) {
  ensureDir(out);
  const vf = [];
  if (ass) vf.push(`subtitles=${escapeFilterPath(ass)}${fontsDir ? `:fontsdir=${escapeFilterPath(fontsDir)}` : ''}`);
  if (labelText && fontFile) vf.push(`drawtext=fontfile=${escapeFilterPath(fontFile)}:text='${labelText}':x=w-tw-28:y=36:fontsize=h/48:fontcolor=white@0.85:box=1:boxcolor=black@0.35:boxborderw=10`);
  const args = ['-i', video];
  if (audio) args.push('-i', audio);
  if (vf.length) args.push('-vf', vf.join(','));
  args.push('-map', '0:v:0');
  if (audio) args.push('-map', '1:a:0', '-c:a', 'aac', '-b:a', '192k');
  args.push('-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-shortest', ...metadataArgs);
  if (!metadataArgs.includes('-movflags')) args.push('-movflags', '+faststart');
  else { const i = args.lastIndexOf('-movflags'); args[i + 1] = args[i + 1] + '+faststart'; }
  await ffmpeg([...args, out]);
  return out;
}

/** 截取一段音频（不足时补静音），用于按段对口型、给小样配上本段的配音 */
export async function sliceAudio(file, start, duration, out) {
  ensureDir(out);
  // 按扩展名定编码：.mp3 出 mp3（HappyWan 的参考音频只认 mp3 / wav，12-19 真机 m4a 报 Unsupported audio format），其余 aac
  const codec = /\.mp3$/i.test(out) ? ['-c:a', 'libmp3lame', '-b:a', '160k'] : /\.wav$/i.test(out) ? ['-c:a', 'pcm_s16le'] : ['-c:a', 'aac', '-b:a', '160k'];
  await ffmpeg(['-ss', Math.max(0, start).toFixed(3), '-i', file, '-t', duration.toFixed(3), '-af', `apad,atrim=0:${duration.toFixed(3)}`, ...codec, out]);
  return out;
}

/** 小样：画面 + 本段配音（快速编码，便于在网页里直接试看试听） */
export async function muxPreview({ video, audio, out, duration }) {
  ensureDir(out);
  const args = ['-i', video];
  if (audio) args.push('-i', audio);
  args.push('-map', '0:v:0');
  if (audio) args.push('-map', '1:a:0', '-c:a', 'aac', '-b:a', '128k');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
  if (duration) args.push('-t', duration.toFixed(3));
  await ffmpeg([...args, out]);
  return out;
}

// 冒号要转义两层（滤镜图一层、选项值一层）：写成 `C\\:`。只转一层的 `C\:` 在 Windows 盘符路径上会被 ffmpeg 拆坏
// （ffmpeg 9 实测：subtitles= 报 original_size 不合法、drawtext 报解析失败）；macOS / Linux 路径里没有冒号，不受影响。
export function escapeFilterPath(p) {
  return String(p).replace(/\\/g, '/').replace(/:/g, '\\\\:').replace(/'/g, "\\'").replace(/,/g, '\\,').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

/** 读取 MP4 元数据（验证 AIGC 标识写入） */
export async function readMetadata(file) {
  try {
    const { stdout } = await run(ffprobePath(), ['-v', 'error', '-print_format', 'json', '-show_format', file], { timeoutMs: 30e3 });
    return JSON.parse(stdout).format?.tags || {};
  } catch {
    const r = await run(ffmpegPath(), ['-hide_banner', '-i', file, '-f', 'ffmetadata', '-'], { timeoutMs: 30e3 });
    const tags = {};
    for (const line of r.stdout.split('\n')) { const m = line.match(/^([^=;#]+)=(.*)$/); if (m) tags[m[1]] = m[2]; }
    return tags;
  }
}

/** 查找可用的中文字体文件（字幕/角标） */
export function findCjkFont(explicit) {
  const cands = [explicit, process.env.SUBTITLE_FONT_FILE,
    '/System/Library/Fonts/Hiragino Sans GB.ttc', '/System/Library/Fonts/PingFang.ttc', '/System/Library/Fonts/STHeiti Medium.ttc', '/System/Library/Fonts/STHeiti Light.ttc',
    'C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/msyhbd.ttc', 'C:/Windows/Fonts/simhei.ttf',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc', '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc', '/usr/share/fonts/wqy-microhei/wqy-microhei.ttc'];
  for (const c of cands) if (c && existsSync(c)) return c;
  return null;
}
export const fontFamilyOf = (fontFile) => {
  const n = String(fontFile || '').toLowerCase();
  if (n.includes('hiragino')) return 'Hiragino Sans GB';
  if (n.includes('pingfang')) return 'PingFang SC';
  if (n.includes('stheiti')) return 'Heiti SC';
  if (n.includes('msyh')) return 'Microsoft YaHei';
  if (n.includes('simhei')) return 'SimHei';
  if (n.includes('noto')) return 'Noto Sans CJK SC';
  if (n.includes('wqy')) return 'WenQuanYi Micro Hei';
  return 'Sans';
};

/** '#RRGGBB' → ASS 颜色 &H00BBGGRR */
export function assColor(hex, alpha = 0) {
  const m = String(hex || '').match(/^#?([0-9a-f]{6})$/i);
  const h = m ? m[1] : 'FFFFFF';
  return `&H${alpha.toString(16).padStart(2, '0').toUpperCase()}${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`.toUpperCase();
}

/**
 * 花字（屏幕文字）→ ASS 事件。位置/大小/颜色/描边/底框/动效由调用方给出（2026-12-08 拍板 P7：全片统一按风格锚排版，不再逐处照抄原片）。
 * item: { text, start, end, box:{x,y,w,h}(0~1), color, stroke, bg, bold, exact?: 照框反推字号（可多行）, anim: none|pop|zoom|fade|slide|typewriter }
 */
export function overlayEvents(items, { width = 1080, height = 1920, font = '' } = {}) {
  const ts = (s) => { const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60; return `${h}:${String(m).padStart(2, '0')}:${sec.toFixed(2).padStart(5, '0')}`; };
  const esc = (t) => String(t).replace(/\\/g, '＼').replace(/[{}]/g, '').replace(/\n/g, '\\N');
  const out = [];
  for (const it of items || []) {
    if (!it.text || !(it.end > it.start)) continue;
    const b = it.box || { x: 0.1, y: 0.08, w: 0.8, h: 0.06 };
    const cx = Math.round((b.x + b.w / 2) * width), cy = Math.round((b.y + b.h / 2) * height);
    // 字号：按原框高，且一行放得下（字数多时缩小），保证不出画
    const n = Math.max(1, [...String(it.text)].length);
    let fs = Math.max(24, Math.min(Math.round(b.h * height * 0.82), Math.round((b.w * width) / n * 0.95), Math.round(height / 12)));
    let bord = Math.max(2, Math.round(fs / 14));
    // exact：照原片的框放回去（可以有多行）。字号 fs 的中文字实际宽 = k·fs（思源黑体 0.69、微软雅黑 0.76）、行距 = fs，按框反推，大小才和原片一样
    if (it.exact) {
      const k = /yahei|雅黑/i.test(font) ? 0.76 : 0.69;
      const rows = String(it.text).split('\n'); const em = Math.max(1, ...rows.map((r) => [...r].reduce((s, c) => s + (c.codePointAt(0) < 0x2000 ? 0.55 : 1), 0)));
      fs = Math.max(24, Math.round(Math.min((b.h * height) / (rows.length - 0.28), (b.w * width) / (em * k), height / 12)));
      bord = Math.max(2, Math.round((fs * k) / 18));
    }
    const base = `\\an5\\pos(${cx},${cy})\\fs${fs}\\c${assColor(it.color || '#FFFFFF')}\\3c${assColor(it.stroke || '#000000')}\\bord${it.stroke === 'none' ? 0 : bord}${it.bold === false ? '' : '\\b1'}`;
    const style = it.bg ? 'Box' : 'Flower';
    const bgTag = it.bg ? `\\3c${assColor(it.bg)}` : '';
    const anim = {
      pop: '\\fscx0\\fscy0\\t(0,140,\\fscx115\\fscy115)\\t(140,240,\\fscx100\\fscy100)',
      zoom: '\\fscx160\\fscy160\\t(0,300,\\fscx100\\fscy100)',
      fade: '\\fad(200,200)',
      slide: `\\move(${cx - Math.round(width * 0.35)},${cy},${cx},${cy},0,260)`,
    }[it.anim] || '';
    if (it.anim === 'typewriter') {
      // 逐字出现：每多一个字一条事件，在前 min(1 秒, 一半时长) 内打完
      const chars = [...String(it.text)];
      const span = Math.min(1, (it.end - it.start) / 2) / chars.length;
      chars.forEach((_, k) => {
        const a = it.start + k * span, e = k === chars.length - 1 ? it.end : it.start + (k + 1) * span;
        out.push(`Dialogue: 1,${ts(a)},${ts(e)},${style},,0,0,0,,{${base}${bgTag}}${esc(chars.slice(0, k + 1).join(''))}`);
      });
      continue;
    }
    out.push(`Dialogue: 1,${ts(it.start)},${ts(it.end)},${style},,0,0,0,,{${base}${bgTag}${anim.replace('\\pos', '')}}${esc(it.text)}`);
  }
  return out;
}

/** 生成 ASS：配音字幕（底部，或按全片统一的位置）+ 花字叠加。subtitleStyle 不传时和原来逐字节一致 */
export function buildAss(cues, { width = 1080, height = 1920, font = 'Sans', fontSize = 64, overlays = [], subtitleY = null, subtitleStyle = null } = {}) {
  const marginV = subtitleY != null ? Math.max(40, Math.round((1 - subtitleY) * height)) : Math.round(height * 0.18);
  const ev = overlayEvents(overlays, { width, height, font });
  return buildAssRaw(cues, { width, height, font, fontSize, marginV, extra: ev, subtitleStyle });
}

function buildAssRaw(cues, { width, height, font, fontSize, marginV, extra = [], subtitleStyle = null }) {
  const ts = (s) => { const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60; return `${h}:${String(m).padStart(2, '0')}:${sec.toFixed(2).padStart(5, '0')}`; };
  const esc = (t) => String(t).replace(/\\/g, '＼').replace(/[{}]/g, '').replace(/\n/g, '\\N');
  // 字幕样式（P7）：颜色/描边/加粗按全片统一的风格锚；没传就保持原来的白色 + 深灰描边 + 加粗
  const hex6 = (v) => (/^#[0-9A-Fa-f]{6}$/.test(String(v || '').trim()) ? String(v).trim() : null);
  const sub = { style: { color: assColor(hex6(subtitleStyle?.color) || '#FFFFFF'), stroke: assColor(hex6(subtitleStyle?.stroke) || '#141414'), bold: subtitleStyle?.bold === false ? 0 : 1 } };
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${width}\nPlayResY: ${height}\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,${font},${fontSize},${sub.style.color},&H00FFFFFF,${sub.style.stroke},&H64000000,${sub.style.bold},0,0,0,100,100,1,0,1,4,1,2,90,90,${marginV},1\nStyle: Flower,${font},${fontSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,1,0,0,0,100,100,1,0,1,4,0,5,20,20,20,1\nStyle: Box,${font},${fontSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,1,0,0,0,100,100,1,0,3,10,0,5,20,20,20,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${cues.filter((c) => c.text && c.end > c.start).map((c) => `Dialogue: 0,${ts(c.start)},${ts(c.end)},Default,,0,0,0,,${esc(c.text)}`).join('\n')}${extra.length ? '\n' + extra.join('\n') : ''}\n`;
}

export function buildSrt(cues) {
  const ts = (s) => { const ms = Math.round(s * 1000); const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), sec = Math.floor((ms % 60000) / 1000), x = ms % 1000; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(x).padStart(3, '0')}`; };
  return cues.filter((c) => c.text && c.end > c.start).map((c, i) => `${i + 1}\n${ts(c.start)} --> ${ts(c.end)}\n${c.text}\n`).join('\n');
}

/** 把长句按字数切成适合一屏显示的字幕片段（每屏 ≤ maxChars），时间按字数比例分配 */
export function splitCue({ text, start, end }, maxChars = 14) {
  const t = String(text || '').trim();
  if (!t) return [];
  const pieces = [];
  let buf = '';
  for (const ch of t) {
    buf += ch;
    if ((/[，。！？、；,.!?;]/.test(ch) && buf.length >= 4) || buf.length >= maxChars) { pieces.push(buf); buf = ''; }
  }
  if (buf) pieces.push(buf);
  const clean = pieces.map((p) => p.replace(/[，。、；,.;]$/, '')).filter(Boolean);
  const total = clean.reduce((s, p) => s + p.length, 0) || 1;
  let cur = start;
  return clean.map((p) => { const d = ((end - start) * p.length) / total; const c = { text: p, start: r3(cur), end: r3(cur + d) }; cur += d; return c; });
}

/** 调整音频时长（atempo 0.5~2 链式），用于把配音塞进原句时长 */
export async function fitAudio(file, out, ratio) {
  ensureDir(out);
  const chain = [];
  let r = ratio;
  while (r > 2) { chain.push('atempo=2'); r /= 2; }
  while (r < 0.5) { chain.push('atempo=0.5'); r /= 0.5; }
  chain.push(`atempo=${r.toFixed(4)}`);
  await ffmpeg(['-i', file, '-filter:a', chain.join(','), '-ar', '48000', out]);
  return out;
}

export async function audioDuration(file) { return (await probe(file)).duration; }

// —— 合成测试素材（mock 与测试用，不调用任何外部服务）——

/**
 * 合成一条多镜头测试视频：每个镜头一种底色/图案 + 文字，带一个椭圆「人脸」和一个圆环「产品」。
 * scenes: [{ dur, color, text, face?:bool, product?:string(color) }]
 */
export async function synthVideo(out, { scenes, width = 720, height = 1280, fps = 30, audio = 'tone', fontFile = findCjkFont() } = {}) {
  ensureDir(out);
  const parts = [];
  const tmpDir = out + '.parts';
  mkdirSync(tmpDir, { recursive: true });
  for (let i = 0; i < scenes.length; i++) {
    const s = scenes[i];
    const p = join(tmpDir, `s${i}.mp4`);
    const vf = [];
    if (s.face) vf.push(`drawbox=x=iw*0.36:y=ih*0.16:w=iw*0.28:h=ih*0.17:color=0xE8C4A8@1:t=fill`, `drawbox=x=iw*0.40:y=ih*0.21:w=iw*0.06:h=ih*0.015:color=0x302020@1:t=fill`, `drawbox=x=iw*0.54:y=ih*0.21:w=iw*0.06:h=ih*0.015:color=0x302020@1:t=fill`);
    if (s.product) vf.push(`drawbox=x=iw*0.30:y=ih*0.55:w=iw*0.40:h=ih*0.12:color=${s.product}@1:t=18`);
    if (s.text && fontFile) vf.push(`drawtext=fontfile=${escapeFilterPath(fontFile)}:text='${String(s.text).replace(/[':\\]/g, '')}':x=(w-tw)/2:y=h*0.06:fontsize=h/26:fontcolor=white:box=1:boxcolor=black@0.4:boxborderw=12`);
    vf.push(`noise=alls=3:allf=t`, 'format=yuv420p');
    const src = s.pattern === 'grad' ? `gradients=s=${width}x${height}:d=${s.dur}:r=${fps}:c0=${s.color || 'navy'}:c1=black:speed=0.02` : `color=c=${s.color || 'gray'}:s=${width}x${height}:d=${s.dur}:r=${fps}`;
    await ffmpeg(['-f', 'lavfi', '-i', src, '-vf', vf.join(','), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-t', String(s.dur), p]);
    parts.push(p);
  }
  const silent = out + '.v.mp4';
  await concatClips(parts, silent);
  const total = scenes.reduce((a, s) => a + s.dur, 0);
  if (audio === 'tone') {
    await ffmpeg(['-i', silent, '-f', 'lavfi', '-t', String(total), '-i', `sine=f=220:sample_rate=48000,volume=0.25,tremolo=f=3:d=0.7`, '-c:v', 'copy', '-c:a', 'aac', '-shortest', out]);
  } else await ffmpeg(['-i', silent, '-c', 'copy', out]);
  return out;
}

/** 模拟一段「说话」音频（mock TTS）：时长按字数估算，带音高起伏 */
export async function synthSpeech(out, { text, charsPerSec = 4.5, seed = 0 }) {
  ensureDir(out);
  const n = String(text || '').replace(/\s/g, '').length;
  const dur = Math.max(0.6, n / charsPerSec);
  const f = 180 + (seed % 5) * 20;
  await ffmpeg(['-f', 'lavfi', '-t', dur.toFixed(3), '-i', `sine=f=${f}:sample_rate=48000`, '-af', `volume=0.5,tremolo=f=5.5:d=0.85,vibrato=f=4:d=0.4,afade=t=in:d=0.05,afade=t=out:st=${Math.max(0, dur - 0.08).toFixed(3)}:d=0.08`, '-ac', '1', '-ar', '48000', out]);
  return { file: out, duration: dur };
}

/** 内置氛围 BGM（无版权风险，ffmpeg 合成的柔和和弦） */
export async function synthAmbientBgm(out, { duration = 30, bpm = 96 } = {}) {
  ensureDir(out);
  await ffmpeg(['-f', 'lavfi', '-t', String(duration), '-i', 'sine=f=261.63:sample_rate=48000', '-f', 'lavfi', '-t', String(duration), '-i', 'sine=f=329.63:sample_rate=48000', '-f', 'lavfi', '-t', String(duration), '-i', 'sine=f=392.00:sample_rate=48000',
    '-filter_complex', `[0:a][1:a][2:a]amix=inputs=3:normalize=1,volume=0.6,tremolo=f=${(bpm / 60).toFixed(2)}:d=0.35,aecho=0.8:0.7:120:0.25,afade=t=in:d=2`, '-ac', '2', out]);
  return out;
}

/** 合成一张测试图（人物/产品参考图 mock） */
export async function synthImage(out, { color = 'white', text = '', width = 768, height = 1024, shape = 'none', fontFile = findCjkFont() } = {}) {
  ensureDir(out);
  const vf = [];
  if (shape === 'face') vf.push('drawbox=x=iw*0.3:y=ih*0.15:w=iw*0.4:h=ih*0.3:color=0xE8C4A8@1:t=fill', 'drawbox=x=iw*0.2:y=ih*0.48:w=iw*0.6:h=ih*0.5:color=0x6A5ACD@1:t=fill');
  if (shape === 'ring') vf.push('drawbox=x=iw*0.2:y=ih*0.35:w=iw*0.6:h=ih*0.3:color=0x2E8B57@1:t=40');
  if (text && fontFile) vf.push(`drawtext=fontfile=${escapeFilterPath(fontFile)}:text='${String(text).replace(/[':\\]/g, '')}':x=(w-tw)/2:y=h*0.88:fontsize=h/18:fontcolor=black`);
  await ffmpeg(['-f', 'lavfi', '-i', `color=c=${color}:s=${width}x${height}:d=1`, ...(vf.length ? ['-vf', vf.join(',')] : []), '-frames:v', '1', '-q:v', '2', out]);
  return out;
}

/** 图片拼接（mock 定妆图：人物 + 产品并排） */
export async function composeImages(files, out, { width = 1080, height = 1920 } = {}) {
  ensureDir(out);
  const n = files.length;
  const args = [];
  files.forEach((f) => args.push('-i', f));
  const cellH = Math.floor(height / Math.max(1, n));
  const scaled = files.map((_, i) => `[${i}:v]scale=${width}:${cellH}:force_original_aspect_ratio=decrease,pad=${width}:${cellH}:(ow-iw)/2:(oh-ih)/2:color=white[c${i}]`);
  const stack = n > 1 ? `${files.map((_, i) => `[c${i}]`).join('')}vstack=inputs=${n}[o]` : `[c0]null[o]`;
  await ffmpeg([...args, '-filter_complex', [...scaled, stack].join(';'), '-map', '[o]', '-frames:v', '1', '-q:v', '2', out]);
  return out;
}

/** 视频转色（mock 生成：模拟「换了人和产品」的视觉差异） */
/** 一张图 → N 秒视频（缓慢推近）；给模拟引擎做「首帧续拍」用。图为空时用灰底 */
export async function stillToVideo(img, out, { duration = 3, width = 720, height = 1280, fps = 24 } = {}) {
  ensureDir(out);
  const d = Math.max(1, Number(duration) || 3);
  const frames = Math.round(d * fps);
  const src = img ? ['-loop', '1', '-i', img] : ['-f', 'lavfi', '-i', `color=c=gray:s=${width}x${height}:r=${fps}`];
  const vf = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},zoompan=z='min(zoom+0.0008,1.06)':d=${frames}:s=${width}x${height}:fps=${fps},format=yuv420p`;
  await ffmpeg([...src, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', d.toFixed(3), '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', out]);
  return out;
}

export async function recolorVideo(file, out, { hue = 40, saturation = 1.1, label = '', fontFile = findCjkFont(), maskBars = false, height } = {}) {
  ensureDir(out);
  const vf = [`hue=h=${hue}:s=${saturation}`, 'eq=contrast=1.04:brightness=0.01'];
  if (height) vf.unshift(`scale=-2:${height}`);
  if (maskBars) vf.push('drawbox=x=iw*0.36:y=ih*0.20:w=iw*0.28:h=ih*0.03:color=black@1:t=fill');
  if (label && fontFile) vf.push(`drawtext=fontfile=${escapeFilterPath(fontFile)}:text='${label.replace(/[':\\]/g, '')}':x=24:y=h-th-24:fontsize=h/40:fontcolor=white@0.9:box=1:boxcolor=0x7C5CFF@0.6:boxborderw=8`);
  vf.push('format=yuv420p');
  await ffmpeg(['-i', file, '-vf', vf.join(','), '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', out]);
  return out;
}

/**
 * 从图片文件头读宽高（纯 JS，不启动 ffmpeg）：支持 JPEG / PNG，读不出来返回 null。
 * 2026-12-22 提速：toDataUrl 原来不管图片多小都起一次 ffmpeg 缩放 —— 「看原视频」逐帧看图时
 * 一条 60 秒的视频就是 240 个多余的 ffmpeg 进程。图片本身已经不大于 maxEdge 时直接跳过缩放。
 */
export function imageSize(buf) {
  if (!buf || buf.length < 24) return null;
  // PNG：8 字节签名 + IHDR（宽高在 16..24，大端）
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // JPEG：0xFFD8 起始，逐段找 SOF0..SOF15（排除 DHT/JPG/DAC），段内 5..9 字节是高、宽（大端）
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      if (m === 0xd9 || m === 0xda) break;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      if ((m >= 0xc0 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        const height = buf.readUInt16BE(i + 5), width = buf.readUInt16BE(i + 7);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      i += 2 + len;
    }
  }
  return null;
}

/** JPEG 里有没有 APP1（EXIF/XMP）段：带 EXIF 方向的手机照片要交给 ffmpeg 自动旋转，不能直接透传原图 */
export function jpegHasExif(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return false;
  let i = 2;
  while (i + 4 <= buf.length && buf[i] === 0xff) {
    const m = buf[i + 1];
    if (m === 0xda || m === 0xd9) return false; // 到图像数据 / 结尾还没见到
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) return false;
    if (m === 0xe1) return true;
    i += 2 + len;
  }
  return false;
}

// —— toDataUrl 有界缓存（2026-12-22 A2）——
// 同一张图会被「看原视频 / 逐镜头看图 / 换人物 / 产品定位」等多步反复转 dataURL，每次都读文件甚至起 ffmpeg。
// 这里按 (真实路径, mtimeMs, size, maxEdge) 做 LRU：文件被覆盖（mtime/size 变）自然换成新 key 失效；
// 并发相同调用共用同一个 in-flight Promise（只编码一次）；失败不缓存；条数和总字节都设上限防内存涨。
export const DATA_URL_CACHE_MAX = 400;
const DATA_URL_CACHE_BYTES_MAX = 64 * 1024 * 1024;
const dataUrlCache = new Map(); // key → { url, bytes }（Map 的插入顺序当 LRU 队列，命中挪到队尾）
const dataUrlInflight = new Map(); // key → Promise（并发去重）
let dataUrlCacheBytes = 0;

function dataUrlKeyOf(file, maxEdge) {
  let real = String(file);
  try { real = realpathSync(file); } catch (_) { real = resolve(String(file)); }
  const st = statSync(file); // 文件不存在 / 读不到 stat 时抛错，调用方走不缓存的原逻辑
  return `${real}|${st.mtimeMs}|${st.size}|${maxEdge ?? ''}`;
}
function dataUrlCacheGet(key) {
  const hit = dataUrlCache.get(key);
  if (hit === undefined) return undefined;
  dataUrlCache.delete(key); dataUrlCache.set(key, hit);
  return hit.url;
}
function dataUrlCacheSet(key, url) {
  const bytes = url.length * 2; // JS 字符串按 UTF-16 粗算
  if (bytes > DATA_URL_CACHE_BYTES_MAX) return; // 单条过大不缓存
  const old = dataUrlCache.get(key);
  if (old) { dataUrlCache.delete(key); dataUrlCacheBytes -= old.bytes; }
  dataUrlCache.set(key, { url, bytes }); dataUrlCacheBytes += bytes;
  while (dataUrlCache.size > DATA_URL_CACHE_MAX || dataUrlCacheBytes > DATA_URL_CACHE_BYTES_MAX) {
    const first = dataUrlCache.entries().next().value;
    if (!first) break;
    dataUrlCache.delete(first[0]); dataUrlCacheBytes -= first[1].bytes;
  }
}
/** 清空 toDataUrl 缓存（测试 / 内存紧张时用） */
export function clearDataUrlCache() {
  dataUrlCache.clear(); dataUrlInflight.clear(); dataUrlCacheBytes = 0;
}
/** 当前缓存状态（条数 / 粗算字节数 / 进行中的编码数），测试与排查用 */
export function dataUrlCacheInfo() {
  return { size: dataUrlCache.size, bytes: dataUrlCacheBytes, inflight: dataUrlInflight.size, max: DATA_URL_CACHE_MAX, maxBytes: DATA_URL_CACHE_BYTES_MAX };
}

/** 图片转 dataURL（已经不超过 maxEdge 的 JPEG/PNG 不再起 ffmpeg，直接读原图；带 EXIF 的 JPEG 仍交给 ffmpeg） */
export async function toDataUrl(file, { maxEdge = 1280 } = {}) {
  let key = null;
  try { key = dataUrlKeyOf(file, maxEdge); } catch (_) { key = null; }
  if (key) {
    const hit = dataUrlCacheGet(key);
    if (hit !== undefined) return hit;
    const fly = dataUrlInflight.get(key);
    if (fly) return fly;
  }
  const job = (async () => {
    const { readFileSync } = await import('node:fs');
    const mimeOf = (p) => ({ png: 'image/png', webp: 'image/webp' })[p.split('.').pop().toLowerCase()] || 'image/jpeg';
    if (maxEdge) {
      try {
        const raw = readFileSync(file);
        const sz = imageSize(raw);
        // 已经够小：直接用原图，省掉一次 ffmpeg 进程（带 EXIF 的 JPEG 例外：里面可能有方向标记，交给 ffmpeg 转正）
        const isJpeg = raw[0] === 0xff && raw[1] === 0xd8;
        if (sz && sz.width <= maxEdge && sz.height <= maxEdge && !(isJpeg && jpegHasExif(raw))) return `data:${mimeOf(file)};base64,${raw.toString('base64')}`;
      } catch (_) {}
      const tmp = file + `.${maxEdge}.jpg`;
      try { await ffmpeg(['-i', file, '-vf', `scale='if(gt(iw,ih),min(${maxEdge},iw),-2)':'if(gt(iw,ih),-2,min(${maxEdge},ih))'`, '-q:v', '3', '-frames:v', '1', tmp], { timeoutMs: 60e3 }); return `data:image/jpeg;base64,${readFileSync(tmp).toString('base64')}`; } catch (_) {}
    }
    return `data:${mimeOf(file)};base64,${readFileSync(file).toString('base64')}`;
  })();
  if (!key) return job;
  let tracked;
  tracked = job.then(
    (url) => { if (dataUrlInflight.get(key) === tracked) { dataUrlInflight.delete(key); dataUrlCacheSet(key, url); } return url; },
    (e) => { if (dataUrlInflight.get(key) === tracked) dataUrlInflight.delete(key); throw e; },
  );
  dataUrlInflight.set(key, tracked);
  return tracked;
}
