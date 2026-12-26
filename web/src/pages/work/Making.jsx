// 15～21 制作页（按《理想成品流程图》）：四步步骤条 + 左边一直是原视频 + 右边 文案 / 配音 / 分段 / 说一句 / 合成成片。
// 保留 R9-6 的三处口径：① 点合成前先把在途和在输入框里改过的句子都存下去 ② 配音 / 对口型还在更新时合成按钮置灰
// ③ 合成中文案只读、不能再改。状态全部来自服务端，刷新 / 重开都能接着看。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Play, Pause, Check, RefreshCw, ChevronDown, ChevronRight, Coins, Clapperboard, Send, RotateCcw, Volume2, Music, UserRound } from 'lucide-react';
import { post, patch } from '../../lib/api.js';
import { useApp } from '../../lib/store.jsx';
import { AsyncButton, Button, Modal, Progress } from '../../components/ui.jsx';
import { Banner } from '../../components/kit.jsx';
import Composer, { briefText } from '../../components/Composer.jsx';
import RechargeModal from '../../components/RechargeModal.jsx';
import NewAssetBridge from '../../components/NewAssetBridge.jsx';
import MusicModal, { originalMusicNote } from '../../components/MusicModal.jsx';
import { briefMentions } from './briefInfo.js';
import LooksBlock from './LooksBlock.jsx';
import StylingBlock from './StylingBlock.jsx';
import RefsBlock from './RefsBlock.jsx';
import Picker from '../../components/Picker.jsx';
import ScriptPlanTip from '../../components/ScriptPlanTip.jsx';
import { mmss, rangeText } from '../../lib/format.js';

const active = (p, types) => p.jobs.some((j) => types.includes(j.type) && ['queued', 'running', 'waiting'].includes(j.status));

/** 四步：1 文案 → 2 配音 → 3 分段 → 4 合成成片 */
function StepBand({ cur }) {
  const steps = ['文案', '配音', '分段', '合成成片'];
  return (
    <div className="band">
      {steps.map((s, i) => {
        const n = i + 1;
        const done = n < cur;
        return (
          <span key={s} style={{ display: 'contents' }}>
            <span className={`bstep ${done ? 'done' : n === cur ? 'cur' : ''}`}><i>{done ? <Check size={12} /> : n}</i>{s}</span>
            {i < steps.length - 1 && <span className={`bbar ${done ? 'done' : ''}`} />}
          </span>
        );
      })}
    </div>
  );
}

function PlayAll({ voice }) {
  const [on, setOn] = useState(false);
  const timers = useRef([]); const auds = useRef([]);
  const stop = () => { timers.current.forEach(clearTimeout); auds.current.forEach((a) => a.pause()); setOn(false); };
  useEffect(() => stop, []);
  const play = () => {
    stop();
    const t0 = voice.lines[0]?.start || 0;
    auds.current = voice.lines.map((v) => { const a = new Audio(v.url); timers.current.push(setTimeout(() => a.play().catch(() => {}), (v.start - t0) * 1000)); return a; });
    timers.current.push(setTimeout(() => setOn(false), (Math.max(...voice.lines.map((v) => v.start + v.duration)) - t0) * 1000 + 300));
    setOn(true);
  };
  return <button type="button" className="vplay big" onClick={(e) => { e.stopPropagation(); on ? stop() : play(); }} title={on ? '停止' : '试听'}>{on ? <Pause size={18} /> : <Play size={18} />}</button>;
}

/** 文案块：每句 原 / 新 对照，点一下直接改 */
function CopyBlock({ p, open, onToggle, lines, setLines, saveLine, finalizing, sc, curStep, noNarration }) {
  const ok = !!sc;
  const busy = !sc && active(p, ['write_script', 'analyze_benchmark', 'make']) ? '正在写' : null;
  const ranges = useMemo(() => lines.map((l, i) => {
    const start = Number(l.start) || 0;
    const end = Number(l.end) || Number(lines[i + 1]?.start) || (start + (Number(l.dur) || 0));
    return rangeText(start, end || start);
  }), [lines]);
  return (
    <div className={open ? 'sec' : 'sec-c'} onClick={open ? undefined : onToggle}>
      <div className="row" style={{ gap: 10 }}>
        <b style={{ fontSize: 15 }}>文案</b>
        {noNarration ? <span className="st ok"><Check size={12} />不用文案</span> : ok ? <span className="st ok"><Check size={12} />好了</span> : busy ? <span className="st run"><span className="spin" />{busy}</span> : <span className="st wait">还没开始</span>}
        <span className="xs faint">{noNarration ? '这条视频没有人讲话，成片只配背景音乐' : ok && lines.some((l) => l.custom) ? `你自己的口播稿 · ${lines.length} 句 · 原样念，可直接改字` : ok ? `${lines.length} 句 · 可展开对照原文、直接改字` : busy === '正在写' ? '正在看原视频，马上写文案…' : '写好会自动配好音'}</span>
        {!noNarration && <span className="more" onClick={(e) => { e.stopPropagation(); onToggle(); }}>{open ? '收起' : '展开'}{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>}
      </div>
      {open && noNarration && (
        <div className="xs faint" style={{ marginTop: 10, lineHeight: 1.7 }}>
          这条对标视频只有背景音乐、没有人讲话（{p.storyboard?.narration?.reason || '识别不到口播'}），所以不写文案、不配音，成片直接配背景音乐。
        </div>
      )}
      {open && !noNarration && p.scriptPlan && <ScriptPlanTip sp={p.scriptPlan} compact />}
      {open && !noNarration && sc && p.textMode === 'model' && <div className="xs faint" style={{ margin: '6px 0 2px' }}>字幕和花字是视频里直接画出来的（样式照原片）：已经做好的段改了字，要在那段上点「重做这段」字幕才会跟着变。</div>}
      {open && !noNarration && sc && (
        <div className="lines">
          {lines.map((l, i) => (
            <div key={i} className="line">
              <div className="lt tnum">第 {i + 1} 句<br /><span className="faint">{ranges[i]}</span></div>
              <div className="grow" style={{ minWidth: 0 }}>
                {l.original && <div className="lo">原：{l.original}</div>}
                <textarea className="ln-edit" rows={1} value={l.text} readOnly={finalizing} placeholder="（这一段没有口播）"
                  onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                  onBlur={(e) => saveLine(i, e.target.value)} />
              </div>
              {sc.lines[i]?.pendingVoice ? <span className="tag hard">待重配</span> : null}
            </div>
          ))}
        </div>
      )}
      {open && !sc && !noNarration && (
        <div className="xs faint" style={{ marginTop: 10, lineHeight: 1.7 }}>
          {curStep === 1 ? '正在看原视频，马上写文案。照着原片一句一句改写，产品换成你的。可以先离开去做别的，好了会提醒你。' : '文案好了会显示在这里。'}
        </div>
      )}
    </div>
  );
}

/** 配音块：换声音 / 语速 / 整段试听 / 逐句试听 */
function VoiceBlock({ p, open, onToggle, onVoice, noNarration }) {
  const sc = p.script;
  const ok = !!sc?.voice && !active(p, ['voice']);
  const busy = active(p, ['voice']) ? '正在配音' : null;
  const lines = sc?.voice?.lines || [];
  const total = lines.length ? Math.max(...lines.map((v) => v.start + v.duration)) : 0;
  return (
    <div className={open ? 'sec' : 'sec-c'} onClick={open ? undefined : onToggle}>
      <div className="row" style={{ gap: 10 }}>
        <b style={{ fontSize: 15 }}>配音</b>
        {noNarration ? <span className="st ok"><Check size={12} />不用配音</span> : ok ? <span className="st ok"><Check size={12} />好了</span> : busy ? <span className="st run"><span className="spin" />{busy}…</span> : <span className="st wait">还没开始</span>}
        <span className="xs faint">{noNarration ? '这条视频没有人讲话，成片只配背景音乐' : ok ? `${p.voiceName || '默认声音'} · ${mmss(total)}` : `用「${p.voiceName || '默认'}」`}</span>
        {!noNarration && <span className="more" onClick={(e) => { e.stopPropagation(); onToggle(); }}>{open ? '收起' : '展开'}{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>}
      </div>
      {open && noNarration && (
        <div className="xs faint" style={{ marginTop: 10, lineHeight: 1.7 }}>
          这条对标视频只有背景音乐、没有人讲话，成片不配音，直接配背景音乐（分不出来就配节奏相近的）。
        </div>
      )}
      {open && !noNarration && (
        <>
          <div className="voice-card">
            <div className="voice-chip">
              <span className="avatar">雅</span>
              <div><b className="sm">{p.voiceName || '默认声音'}</b><div className="xs faint">{p.voiceSpeed && p.voiceSpeed !== 1 ? `语速 ${p.voiceSpeed} 倍` : '正常语速'}</div></div>
              <Button size="sm" icon={Volume2} onClick={onVoice}>换声音</Button>
            </div>
            {/* 口播作品人物自己开口说（D92 / D95）：不再对口型 */}
            <div className="row gap-2"><span className="chip on">{p.voiceover ? '画外旁白 · 人物不开口' : p.speechByModel ? '人物直接开口说 · 不对口型' : '对口型 · 默认开'}</span></div>
          </div>
          {ok && lines.length > 0 && (
            <>
              <div className="row panel-2" style={{ marginTop: 12, padding: '12px 14px', gap: 14, background: 'var(--surface-2)', borderRadius: 12, border: '1px solid var(--border)' }}>
                <PlayAll voice={sc.voice} />
                <div><b className="sm">整段试听</b><div className="xs faint tnum">{mmss(total)} · {lines.length} 句</div></div>
              </div>
              <div style={{ marginTop: 8 }}>
                {sc.lines.map((l, i) => {
                  const v = lines.find((x) => x.index === i);
                  return (
                    <div className="vrow" key={i}>
                      <button type="button" className="vplay sm" onClick={() => v?.url && new Audio(v.url).play().catch(() => {})}><Play size={12} /></button>
                      <span className="xs faint tnum" style={{ width: 44 }}>第 {i + 1} 段</span>
                      <span className="grow sm ellipsis">{l.text}</span>
                      <span className="wave dim">{Array.from({ length: 12 }).map((_, j) => <i key={j} style={{ height: `${20 + ((i * 7 + j * 13) % 60)}%` }} />)}</span>
                      <span className="xs faint tnum">{v ? mmss(v.duration) : '—'}</span>
                    </div>
                  );
                })}
              </div>
            </>
          )}
          {!ok && <div className="xs faint" style={{ marginTop: 8 }}>文案好了会自动开始配音，配好就能一句一句试听。</div>}
        </>
      )}
    </div>
  );
}

/** 分段预览弹窗：应用内直接播放（不下载），可切到原片这一段或并排对照；点遮罩 / 按 ESC 关闭
 *  2026-12-15：之前必须「已生成视频」才能打开，还没做 / 没做出来的段连原片那一段都看不了。
 *  现在只要这段切出了原片片段（clipUrl）就能打开：没有生成视频时默认播原片，并说明这段还没做。 */
function SegPreview({ seg, video, onClose, onRedo, finalizing }) {
  const hasClip = !!seg?.clipUrl;
  const hasGen = !!video?.videoUrl;
  const [mode, setMode] = useState(hasGen ? 'gen' : 'orig');
  useEffect(() => { setMode(video?.videoUrl ? 'gen' : 'orig'); }, [seg?.id, !!video?.videoUrl]);
  if (!seg || (!video && !hasClip)) return null;
  const vid = (src, label) => (
    <div className="segpv-col">
      <video key={src} src={src} controls autoPlay playsInline className="segpv-v" />
      {label && <div className="xs faint segpv-lab">{label}</div>}
    </div>
  );
  return (
    <Modal open onClose={onClose} wide title={`第 ${seg.index + 1} 段`} subtitle={rangeText(seg.start || 0, seg.end || 0)}
      footer={<>
        <Button variant="ghost" onClick={onClose}>关闭</Button>
        <Button variant="primary" icon={RotateCcw} disabled={finalizing} onClick={() => { onClose(); onRedo(seg); }}>重做这段</Button>
      </>}>
      {hasClip && hasGen && (
        <div className="segpv-tabs">
          {[['gen', '生成的这段'], ['orig', '原片这段'], ['both', '并排对照']].map(([k, t]) => (
            <button key={k} type="button" className={`segpv-tab ${mode === k ? 'on' : ''}`} onClick={() => setMode(k)}>{t}</button>
          ))}
        </div>
      )}
      <div className={`segpv-stage ${mode === 'both' && hasClip && hasGen ? 'both' : ''}`}>
        {mode === 'gen' && hasGen && vid(video.videoUrl)}
        {(mode === 'orig' || !hasGen) && hasClip && vid(seg.clipUrl, hasGen ? undefined : '原片这一段')}
        {mode === 'both' && hasClip && hasGen && <>{vid(video.videoUrl, '生成的这段')}{vid(seg.clipUrl, '原片这段')}</>}
      </div>
      {!hasGen && <div className="segpv-tip">这一段还没生成，上面是原片里的这一段（第 {seg.index + 1} 段）{seg.view?.text ? ` · ${seg.view.text}` : ''}。点「重做这段」可以马上开始做。</div>}
      {video?.tip && <div className="segpv-tip">{video.tip}</div>}
    </Modal>
  );
}

/** 分段块：6 列卡片 + 时间轴 + 重做这段 */
function SegBlock({ p, open, onToggle, onRedo, finalizing }) {
  const [pvId, setPvId] = useState(null);
  const segs = p.segments || [];
  const ready = p.readyCount || 0;
  const allReady = segs.length > 0 && ready === segs.length;
  const cur = segs.find((s) => ['making', 'redo'].includes(s.view.key)) || segs.find((s) => s.view.key === 'todo');
  const total = segs.length ? Math.max(...segs.map((s) => s.end || 0)) : 0;
  const preview = (s) => s.previews.find((c) => c.id === s.chosenId) || s.previews[0] || null;
  return (
    <div className={open ? 'sec' : 'sec-c'} onClick={open ? undefined : onToggle}>
      <div className="row" style={{ gap: 10 }}>
        <b style={{ fontSize: 15 }}>分段</b>
        {segs.length ? <span className="tag lav tnum">已好 {ready}/{segs.length}</span> : <span className="st wait">还没开始</span>}
        {!segs.length && <span className="xs faint">配音好了自动开始</span>}
        {p.scriptPlan?.mode === 'cut' && <span className="xs faint">原片 {Math.round(p.scriptPlan.cutAt || p.scriptPlan.outSec)} 秒之后不做（口播稿只有约 {Math.round(p.scriptPlan.estSec)} 秒）</span>}
        {segs.some((s) => s.kind === 'tail') && <span className="xs seg-tail">含片尾续拍 {segs.filter((s) => s.kind === 'tail').reduce((a, s) => a + (s.duration || 0), 0).toFixed(1)} 秒</span>}
        {segs.length > 0 && p.looks?.waiting && <span className="xs" style={{ color: 'var(--gold)' }}>等你给每套衣服选好产品再开始</span>}
        {segs.length > 0 && cur && !allReady && !p.looks?.waiting && <span className="xs faint">第 {cur.index + 1} 段{cur.view.key === 'redo' ? '重做中' : '制作中'}</span>}
        <span className="more" onClick={(e) => { e.stopPropagation(); onToggle(); }}>{open ? '收起' : '展开'}{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
      </div>
      {open && (
        <>
          <div className="segs">
            {segs.map((s) => {
              const v = preview(s);
              const k = s.view.key;
              // 只要这段切出了原片片段就能点开看（不要求已经生成）：还没做 / 没做出来的段也能先看原片这一段
              const canOpen = !!s.clipUrl || !!v?.videoUrl;
              return (
                <div key={s.id} className={`segc s-${k}`}>
                  <div className={`vf ${['making', 'redo', 'queued'].includes(k) ? 'dim' : ''} ${canOpen ? 'segpv-open' : ''}`} onClick={canOpen ? () => setPvId(s.id) : undefined}>
                    {/* 重做中 / 排队重做：上一版照旧显示（压暗），别看起来像没做过（12-20 用户反馈） */}
                    {v?.thumbUrl && <img src={v.thumbUrl} alt="" referrerPolicy="no-referrer" />}
                    {/* 没有候选缩略图（还没做 / 没做出来）时，用原片片段的首帧当封面，别留黑块 */}
                    {!v?.thumbUrl && s.clipUrl && !['making', 'redo'].includes(k) && <video className="poster-frame" src={`${s.clipUrl}#t=0.1`} preload="metadata" muted playsInline />}
                    {v?.videoUrl && ['done', 'new'].includes(k) && <button type="button" className="ov play" style={{ width: 34, height: 34, margin: '-17px 0 0 -17px' }} onClick={(e) => { e.stopPropagation(); setPvId(s.id); }} aria-label="播放这段"><Play size={14} /></button>}
                    {k === 'new' && <span className="ov badge-tl" style={{ background: 'var(--accent)' }}>新出炉</span>}
                    {['making', 'redo'].includes(k) && <span className="segmask">{k === 'redo' && s.extraPrompt ? <><span className="spin" style={{ borderTopColor: '#ff8aa0' }} /><div className="xs" style={{ marginTop: 6 }}>{s.extraPrompt}</div></> : <span className="spin" />}</span>}
                    {k === 'todo' && <span className="segmask" style={{ background: 'rgba(11,11,16,.35)', color: 'var(--text-3)' }}>还没开始{canOpen ? ' · 点开看原片这段' : ''}</span>}
                    {k === 'queued' && <span className="segmask" style={{ background: 'rgba(11,11,16,.45)', color: 'var(--text-2)' }}>排队中<br />前面的段做完就开始</span>}
                    {k === 'credits' && <span className="segmask" style={{ color: 'var(--gold)' }}>等充值后继续</span>}
                    {k === 'failed' && <span className="segmask" style={{ color: '#ffb3b3', background: 'rgba(60,10,16,.7)', padding: 6, fontSize: 11 }}>没做出来{canOpen ? ' · 点开看原片这段' : ''}</span>}
                    {k === 'paused' && <span className="segmask" style={{ color: 'var(--gold)' }}>已暂停</span>}
                  </div>
                  <div className="row xs" style={{ justifyContent: 'space-between', marginTop: 6 }}>
                    <b>第 {s.index + 1} 段</b><span className="faint tnum">{rangeText(s.start || 0, s.end || 0)}</span>
                  </div>
                  {/* 这一段在原片里是什么角色（钩子 / 产品展示 / 引导收藏…）：由 AI 看懂内容后定的，
                      客户一眼能看出分段是按内容切的，不是按秒数硬切 */}
                  {s.part && <div className={`xs ${s.kind === 'tail' ? 'seg-tail' : 'faint'}`} style={{ marginTop: 2 }} title={s.purpose || ''}>{s.kind === 'tail' ? `片尾续拍 · ${(s.duration || 0).toFixed(1)}s` : s.part}</div>}
                  {/* 变装视频：这一段穿的是第几套、换成哪件 */}
                  {(s.looks || []).length > 0 && <div className="xs seg-looks" title={s.looks.map((x) => `${x.label}：${x.name || '还没选'}`).join('；')}>{s.looks.map((x) => `${x.label}${x.name ? ` · ${x.name}` : ''}`).join(' → ')}</div>}
                  <div className={`st ${({ done: 'ok', new: 'new', making: 'run', redo: 'redo', queued: 'wait', credits: 'gold', paused: 'gold', todo: 'wait' })[k] || 'wait'}`}>
                    {['making', 'redo'].includes(k) && <span className="spin" style={{ borderTopColor: k === 'redo' ? '#ff8aa0' : undefined }} />}
                    {k === 'done' && <Check size={12} />}{s.view.text}
                  </div>
                  {k === 'failed' && <div className="segfail">第 {s.index + 1} 段没做出来{s.refunded ? ` · 已退回 ${s.refunded} 积分` : ''} · <button type="button" className="link-btn" onClick={() => onRedo(s)}>重做这段</button> / <button type="button" className="link-btn" onClick={() => onRedo(s)}>说一句再重做</button></div>}
                  {v?.tip && ['done', 'new'].includes(k) && <button type="button" className="segtip" title={v.tip} onClick={() => setPvId(s.id)}>可能有小瑕疵，点开看看</button>}
                  <div className="segact">
                    {canOpen && !v?.videoUrl && !['making'].includes(k) && <button type="button" className="redo" onClick={() => setPvId(s.id)}><Play size={12} />看原片这段</button>}
                    {!['making'].includes(k) && k !== 'failed' && <button type="button" className={`redo ${finalizing ? 'dis' : ''}`} onClick={() => onRedo(s)}><RotateCcw size={12} />重做这段</button>}
                  </div>
                </div>
              );
            })}
          </div>
          {pvId && (() => { const ps = segs.find((x) => x.id === pvId); return <SegPreview seg={ps} video={ps ? preview(ps) : null} onClose={() => setPvId(null)} onRedo={onRedo} finalizing={finalizing} />; })()}
          {segs.length > 0 && (
            <>
              <div className="tl">{segs.map((s) => <i key={s.id} className={`t-${s.view.key === 'done' ? 'ok' : s.view.key}`} />)}</div>
              <div className="row xs faint tnum" style={{ justifyContent: 'space-between', marginTop: 4 }}><span>0:00</span><span>{mmss(total)}</span></div>
            </>
          )}
        </>
      )}
    </div>
  );
}

/** 21 合成成片：四步清单 */
function FinalizeList({ p, syncing }) {
  const fj = p.jobs.find((j) => j.type === 'finalize');
  const compose = p.jobs.find((j) => j.type === 'compose');
  const r = (p.renders || [])[0];
  const rows = [
    { t: '补齐最新配音', done: !syncing && !p.script?.voiceStale, run: syncing },
    { t: `按最新文案重做受影响的段`, done: !p.script?.voiceStale && !syncing, run: false },
    // 只看这一次合成：合成子任务做完才算「好了」；文件要等整个合成任务做完（不拿上一版成片充数）
    { t: '合成画面、字幕和音乐', done: compose?.status === 'succeeded', run: !!compose && ['queued', 'running'].includes(compose.status) },
    { t: '生成可以发布的文件（同时存一份到你的电脑）', done: fj?.status === 'succeeded' && r?.status === 'succeeded', run: !!fj && ['queued', 'running', 'waiting'].includes(fj.status) },
  ];
  const per = fj?.progress || 0;
  return (
    <div className="fin-list">
      <div className="row" style={{ gap: 10 }}><b style={{ fontSize: 15 }}>合成成片</b><span className="xs faint">{p.state === 'finalizing' ? '在后台进行，可以离开页面，好了会通知你' : '每段都好了，正在合成'}</span></div>
      {p.state === 'finalizing' && <Progress value={per} />}
      {rows.map((x, i) => (
        <div key={x.t} className={`fin-row ${x.done ? 'done' : x.run ? 'run' : ''}`}>
          <span className="fin-no">{x.done ? <Check size={12} /> : i + 1}</span>
          <span>{x.t}</span>
          <span className={`st ${x.done ? 'ok' : x.run ? 'run' : 'wait'}`}>{x.done ? '好了' : x.run ? <><span className="spin" />进行中</> : '等着'}</span>
        </div>
      ))}
    </div>
  );
}

export default function Making({ p, reload }) {
  const { toast, toastError } = useApp();
  const nav = useNavigate();
  const sc = p.script;
  const segs = p.segments || [];
  const ready = p.readyCount || 0;
  const allReady = segs.length > 0 && ready === segs.length;
  const finalizing = p.state === 'finalizing';
  const syncing = active(p, ['voice', 'segment_post']);
  const voiceBusy = active(p, ['voice']);
  // 这条视频有没有人讲话（只有背景音乐的视频：文案 / 配音两步直接跳过，不显示「还没开始配音」）
  const noNarration = p.storyboard?.narration?.present === false && !sc?.lines?.some((l) => l.text);
  const curStep = noNarration ? (allReady ? 4 : 3) : !sc ? 1 : !sc.voice || voiceBusy ? 2 : !allReady ? 3 : 4;
  const [open, setOpen] = useState(() => ({ copy: curStep === 1 || curStep === 2 && false, voice: curStep === 2, segs: curStep >= 3 }));
  // 2026-12-22 等待态（quiet）：制作中默认只显示进度和「想改哪里？」，
  // 原视频 / 文案 / 配音 / 分段 / 背景人物 / 说一句都收进「详情」，点对应入口才展开，用户可以直接等结果。
  const [detail, setDetail] = useState(false);
  const [focus, setFocus] = useState(''); // 从快捷入口进详情时默认展开哪一块
  const [target, setTarget] = useState('all');
  const [musicOpen, setMusicOpen] = useState(false);
  const [say, setSay] = useState('');
  const [pvId, setPvId] = useState(null); // 等待态里点小段缩略图打开的预览（复用 SegPreview）
  const [lines, setLines] = useState(sc?.lines || []);
  const [askRedo, setAskRedo] = useState(0);
  const [pay, setPay] = useState(false);
  const bridge = useRef(null);
  const comp = useRef(null);
  const saving = useRef(new Map());

  useEffect(() => { setLines(sc?.lines || []); }, [sc?.id, JSON.stringify(sc?.lines?.map((l) => l.text))]);
  // 换了一条作品：回到等待态，不把上一条的详情展开带过来
  useEffect(() => { setDetail(false); setFocus(''); setPvId(null); }, [p.id]);
  // 步骤往前走时自动展开对应的块（客户手动收起的不会被反复拉开）
  const autoRef = useRef(curStep);
  useEffect(() => {
    if (curStep === autoRef.current) return;
    autoRef.current = curStep;
    setOpen((o) => ({ ...o, ...(curStep === 1 ? { copy: true } : curStep === 2 ? { voice: true } : curStep === 3 ? { segs: true } : {}) }));
  }, [curStep]);

  const send = async () => {
    if (finalizing) { toast({ kind: 'warning', title: '正在合成，合好再改' }); return; }
    try {
      const body = target.startsWith('seg:') ? { target: 'segment', segmentId: target.slice(4), text: say } : { target, text: say };
      const r = await post(`/api/projects/${p.id}/revise`, body);
      if (target === 'all' && r.askRedo) setAskRedo(r.askRedo);
      setSay(''); comp.current?.clear(); reload();
    } catch (e) { toastError(e); }
  };
  const saveLine = useCallback(async (i, text) => {
    if (text === sc?.lines[i]?.text) return;
    const pr = patch(`/api/projects/${p.id}/script/lines/${i}`, { text }).then(() => reload()).catch((e) => toastError(e));
    saving.current.set(i, pr);
    try { await pr; } finally { if (saving.current.get(i) === pr) saving.current.delete(i); }
  }, [p.id, sc]);
  /** 点合成成片：先等在途的保存，再把本地改了没保存的句子逐句存下去，最后才合成（R9-6 ①） */
  const finalizeNow = async () => {
    // D85：原片音乐用不了（分不干净 / 选了上传还没传）→ 先让客户选音乐，不直接开始合成
    if (p.music?.plan === 'ask') { setMusicOpen(true); toast({ kind: 'warning', title: '先选一下背景音乐', body: p.music.askText }); return; }
    await Promise.all([...saving.current.values()]);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].text === sc.lines[i]?.text) continue;
      try { await patch(`/api/projects/${p.id}/script/lines/${i}`, { text: lines[i].text }); } catch (e) { toastError(e); return; }
    }
    await post(`/api/projects/${p.id}/finalize`);
    reload();
  };
  // bm 要在 musicLine 之前定义：音乐用原片时 musicLine 会读 bm（以前写在后面，制作页直接崩成黑屏）
  const bm = (p.benchmarks || []).find((b) => b.id === p.selectedBenchmarkId);
  const m = p.music || {};
  const musicLine = m.mode === 'none' ? '成片不要音乐'
    : m.mode === 'upload' ? `用你上传的音乐${m.assetName ? `《${m.assetName}》` : ''}`
    : m.mode === 'licensed' ? '节奏相近的音乐'
    : m.plan === 'ask' ? '原片音乐要你选一下'
    : `${bm?.item?.music?.title ? `原声《${bm.item.music.title}》 · ` : ''}${originalMusicNote(m) || '用原片音乐'}`;
  const redoSeg = (s) => { if (finalizing) { toast({ kind: 'warning', title: '正在合成，合好再改' }); return; } setTarget(`seg:${s.id}`); comp.current?.focus(); };
  const mentions = briefMentions(p.briefRaw);
  const author = bm?.item?.author?.nickname;
  const curSeg = segs.find((s) => ['done', 'new', 'making', 'redo'].includes(s.view.key));
  const src = p.storyboard?.source;

  // —— 等待态（2026-12-22）——
  const quiet = !detail;
  const openDetail = (k) => {
    setOpen({ copy: k === 'copy', voice: k === 'voice', segs: k === 'segs' });
    setFocus(k);
    setDetail(true);
    if (k === 'say') requestAnimationFrame(() => comp.current?.focus());
  };
  const fj = p.jobs.find((j) => j.type === 'finalize');
  const segPv = (s) => (s.previews || []).find((c) => c.id === s.chosenId) || (s.previews || [])[0] || null;
  const curMaking = segs.find((s) => ['making', 'redo'].includes(s.view.key));
  const askMusic = p.music?.plan === 'ask';
  // 进度优先用后台 make 任务的真实进度（0~1）；拿不到（或还是 0）就退回按阶段 / 已好段数的估算，取两者大的避免倒退
  const makeJob = (p.jobs || []).find((j) => j.type === 'make' && ['queued', 'running', 'waiting'].includes(j.status));
  // 还有 make 任务在跑 = 后端会在全部段好了之后自动合成；没有 make 任务（比如从成片页回来「重做这段」）就要手动点「合成成片」
  const autoCompose = allReady && !finalizing && !askMusic && !!makeJob;
  const waitTitle = finalizing ? '正在合成成片'
    : allReady ? (askMusic ? '每段都好了，就差选背景音乐' : autoCompose ? '每段都好了，正在合成成片…' : '每段都好了，可以合成成片')
      : curStep === 1 ? '正在看原视频、写文案…'
        : curStep === 2 ? '正在配音…'
          : segs.length ? `正在做第 ${Math.min((curMaking?.index ?? ready) + 1, segs.length)} 段` : '正在准备分段…';
  const waitSub = finalizing ? '在后台进行，可以离开页面，好了会通知你'
    : allReady ? (askMusic ? '选好背景音乐就开始合成' : autoCompose ? '正在自动合成成片，马上就好' : '点右下角「合成成片」马上出成片')
      : segs.length ? `已好 ${ready}/${segs.length} 段` : '好了会自动接着往下做';
  const makeProg = Number(makeJob?.progress);
  const realPct = Number.isFinite(makeProg) && makeProg > 0 ? Math.min(makeProg, 0.99) : 0;
  const estPct = curStep === 1 ? 0.08
    : curStep === 2 ? 0.25
      : allReady ? 0.95
        : 0.3 + 0.6 * (segs.length ? ready / segs.length : 0);
  const waitPct = finalizing ? (fj?.progress || 0) : Math.max(estPct, realPct);
  // 需要用户处理 / 了解的状态永远放在最上面，不会被折叠
  const canRetry = p.failed?.retryable !== false;
  const banners = (<>
    {p.failed && !finalizing && (canRetry
      ? <Banner tone="gold" title="这一条没做下去"
          actions={<AsyncButton size="sm" variant="primary" onClick={async () => { await post(`/api/projects/${p.id}/resume`); reload(); }}>重试</AsyncButton>}>
          {p.failed.error} 已经做好的都保留着，点重试会从这里接着做。
        </Banner>
      : <Banner tone="gold" title="这一条没做下去"
          actions={<Button size="sm" variant="primary" onClick={() => nav('/')}>回首页</Button>}>
          {p.failed.error} 已经做好的都保留着，不用反复重试。
        </Banner>)}
    {p.music?.plan === 'ask' && !finalizing && <Banner tone="gold" title="背景音乐要你选一下"
      actions={<Button size="sm" variant="primary" onClick={() => setMusicOpen(true)}>选音乐</Button>}>
      {p.music.askText}。可以仍然用原片的、换成你自己的音乐，或者不要音乐。
    </Banner>}
    {p.paused && !finalizing && <Banner tone="gold" title="已全部暂停"
      actions={<AsyncButton size="sm" variant="primary" onClick={async () => { await post(`/api/projects/${p.id}/resume`); reload(); }}>继续</AsyncButton>}>
      正在做的那一段会做完，后面的不再开始。已经好的都不动。
    </Banner>}
    {p.needCredits && <Banner tone="gold" title="余额不足，充值后继续"
      actions={<Button size="sm" variant="primary" onClick={() => setPay(true)}>去充值</Button>}>
      已经做好的都保留着，充值后会从这里自动接着做。
    </Banner>}
    {finalizing && <Banner tone="green" title="正在合成成片">在后台进行，可以离开页面，好了会通知你。</Banner>}
  </>);

  return (
    <div className="wk">
      <div className="wk-head">
        <div style={{ minWidth: 0 }}>
          <div className="wk-title ellipsis">{p.name}</div>
          <div className="xs faint ellipsis" style={{ marginTop: 2 }}>
            照着{author ? ` @${author} ` : '你选的这条'}的爆款做{mentions.length ? ` · ${mentions.join(' · ')}` : ''}
          </div>
        </div>
        {!quiet && <StepBand cur={curStep} />}
        <div className="row" style={{ marginLeft: 'auto', gap: 8 }}>
          {detail && <Button size="sm" icon={ChevronDown} onClick={() => setDetail(false)}>收起详情，只看进度</Button>}
          {!finalizing && (p.paused
            ? <AsyncButton icon={Play} onClick={async () => { await post(`/api/projects/${p.id}/resume`); reload(); }}>继续</AsyncButton>
            : <AsyncButton icon={Pause} onClick={async () => { await post(`/api/projects/${p.id}/pause`); reload(); }}>全部暂停</AsyncButton>)}
        </div>
      </div>

      <div className={`wk-body ${quiet ? 'wk-body-quiet' : ''}`}>
        {!quiet && (
          <div className="wk-orig">
            <div className="row" style={{ justifyContent: 'space-between' }}><span className="sm" style={{ fontWeight: 600 }}>原视频</span><span className="xs faint">一直在这里，方便对照</span></div>
            {src?.url
              ? <video src={src.url} poster={src.cover} controls playsInline />
              : <div className="vf">{src?.cover ? <img src={src.cover} alt="" referrerPolicy="no-referrer" /> : null}<span className="segmask"><span className="spin" /><span className="xs" style={{ marginTop: 6 }}>正在看原视频…</span></span></div>}
            {curSeg && <span className="tag lav" style={{ alignSelf: 'flex-start' }}>对照第 {curSeg.index + 1} 段</span>}
            <div className="xs faint" style={{ lineHeight: 1.6 }}>
              <Music size={13} style={{ verticalAlign: -2 }} /> {musicLine}
              {' '}<button type="button" className="link-btn" onClick={() => setMusicOpen(true)}>换音乐</button>
            </div>
          </div>
        )}

        <div className="wk-right">
          {banners}

          {/* 等你给每套衣服选产品时，这张卡是唯一要你处理的事：放最前面（卡片本身是金色描边，不再另挂一条横幅） */}
          {p.looks?.waiting && <LooksBlock p={p} reload={reload} bridge={bridge} finalizing={finalizing} />}
          {/* 卡点变装：有定妆照没出来、等你处理时同样放最前面 */}
          {p.styling?.waiting && <StylingBlock p={p} reload={reload} finalizing={finalizing} />}

          {quiet ? (
            <>
              {/* 等待态（2026-12-22）：只看进度 + 想改哪里，用户可以直接等结果 */}
              <div className="wk-wait">
                <div className="row" style={{ gap: 10 }}>
                  {!finalizing && !askMusic && (!allReady || autoCompose) && <span className="spin" />}
                  <b style={{ fontSize: 16 }}>{waitTitle}</b>
                  <span className="xs faint">{waitSub}</span>
                </div>
                <Progress value={waitPct} />
                {!finalizing && !allReady && <div className="xs faint">好了会提醒你，可以先离开页面去做别的。</div>}
                {/* 出来一段冒一段：每做好一段就把缩略图显示出来，点开能看这一段（数据随实时刷新自动更新） */}
                {segs.length > 0 && (
                  <div className="wk-segs" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(104px, 1fr))', gap: 10, marginTop: 12 }}>
                    {segs.map((s) => {
                      const k = s.view?.key;
                      const pv = segPv(s);
                      const isDone = ['done', 'new'].includes(k);
                      const busySeg = ['making', 'redo', 'queued'].includes(k);
                      const ph = ({ making: '正在做', redo: '重做中', queued: '排队中', failed: '没做出来', paused: '已暂停', credits: '等充值后继续', todo: '还没开始' })[k] || '还没开始';
                      return (
                        <button key={s.id} type="button" className={`wk-seg s-${k}`} disabled={!isDone}
                          onClick={isDone ? () => setPvId(s.id) : undefined}
                          title={isDone ? `第 ${s.index + 1} 段 · 点开看看` : `第 ${s.index + 1} 段 · ${ph}`}
                          style={{ position: 'relative', width: '100%', aspectRatio: '9 / 16', padding: 0, border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden', background: 'var(--surface-2)', cursor: isDone ? 'pointer' : 'default', opacity: isDone ? 1 : 0.6 }}>
                          {isDone && pv?.thumbUrl && <img src={pv.thumbUrl} alt="" referrerPolicy="no-referrer" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />}
                          {isDone && !pv?.thumbUrl && s.clipUrl && <video src={`${s.clipUrl}#t=0.1`} preload="metadata" muted playsInline style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />}
                          {!isDone && (busySeg
                            ? <span style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}><span className="spin" /></span>
                            : <span className="xs faint" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', textAlign: 'center', padding: 4 }}>{ph}</span>)}
                          <span className="xs" style={{ position: 'absolute', left: 6, bottom: 6, padding: '1px 6px', borderRadius: 6, background: 'rgba(11,11,16,.65)', color: '#fff' }}>第 {s.index + 1} 段</span>
                          {k === 'new' && <span className="ov badge-tl" style={{ background: 'var(--accent)' }}>新出炉</span>}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
              {pvId && (() => { const ps = segs.find((x) => x.id === pvId); return ps ? <SegPreview seg={ps} video={segPv(ps)} onClose={() => setPvId(null)} onRedo={(s) => { setPvId(null); openDetail('segs'); redoSeg(s); }} finalizing={finalizing} /> : null; })()}
              <div className="wk-quick">
                <span className="xs faint" style={{ marginRight: 2 }}>想改哪里？</span>
                <Button size="sm" icon={UserRound} disabled={finalizing} onClick={() => openDetail('refs')}>换人物 / 背景</Button>
                <Button size="sm" icon={Volume2} disabled={finalizing} onClick={() => openDetail('voice')}>换配音</Button>
                <Button size="sm" icon={Music} disabled={finalizing} onClick={() => setMusicOpen(true)}>换音乐</Button>
                <Button size="sm" icon={RefreshCw} disabled={finalizing} onClick={() => openDetail('copy')}>改文案</Button>
                <Button size="sm" icon={Clapperboard} disabled={finalizing} onClick={() => openDetail('segs')}>看分段</Button>
                <Button size="sm" icon={Send} disabled={finalizing} onClick={() => openDetail('say')}>说一句</Button>
                <button type="button" className="link-btn xs" style={{ marginLeft: 'auto' }} onClick={() => openDetail('all')}>全部详情</button>
              </div>
            </>
          ) : (
            <>
              <RefsBlock p={p} reload={reload} bridge={bridge} finalizing={finalizing} defaultOpen={focus === 'refs'} />
              {!p.looks?.waiting && <LooksBlock p={p} reload={reload} bridge={bridge} finalizing={finalizing} defaultOpen={false} />}
              {p.styling && !p.styling.waiting && <StylingBlock p={p} reload={reload} finalizing={finalizing} defaultOpen={false} />}
              <CopyBlock p={p} sc={sc} curStep={curStep} noNarration={noNarration} open={open.copy} onToggle={() => setOpen((o) => ({ ...o, copy: !o.copy }))}
                lines={lines} setLines={setLines} saveLine={saveLine} finalizing={finalizing} />
              <VoiceBlock p={p} noNarration={noNarration} open={open.voice} onToggle={() => setOpen((o) => ({ ...o, voice: !o.voice, copy: o.voice ? o.copy : false }))} onVoice={() => { setTarget('voice'); comp.current?.focus(); }} />
              <SegBlock p={p} open={open.segs} onToggle={() => setOpen((o) => ({ ...o, segs: !o.segs }))} onRedo={redoSeg} finalizing={finalizing} />

              {finalizing && <FinalizeList p={p} syncing={syncing} />}

              <div className={`say ${finalizing ? 'is-off' : ''}`}>
                  <span className="xs faint">针对</span>
                  <div className="seg-tabs">
                    {[['all', '整条'], ['script', '文案'], ['voice', '配音']].map(([k, l]) => (
                      <button key={k} type="button" className={target === k ? 'on' : ''} onClick={() => setTarget(k)}>{l}</button>
                    ))}
                    <Picker size="sm" width={104} popWidth={230} showThumb={false} placeholder="第 n 段" value={target.startsWith('seg:') ? target : ''} onChange={(v) => setTarget(v || 'all')}
                      options={segs.map((s) => ({ value: `seg:${s.id}`, label: `第 ${s.index + 1} 段`, sub: `${rangeText(s.start || 0, s.end || 0)}${s.part ? ` · ${s.part}` : ''}` }))} />
                  </div>
                  <div className="say-in">
                    <Composer ref={comp} value={say} onChange={setSay} minRows={1} onNew={(k, ins) => bridge.current?.open(k, ins)} onSubmit={send}
                      placeholder={{ all: '想改哪里，说一句。比如「语速快一点」「第 2 段笑得自然些」', script: '文案想怎么改？比如：第 2 句说得更口语一点', voice: '换个 @声音，或者说「语速快一点」' }[target] || '这一段想怎么改？比如：产品拿近一点'} />
                  </div>
                <AsyncButton variant="primary" className="say-send" disabled={finalizing || !briefText(say).trim()} onClick={send}><Send size={16} /></AsyncButton>
              </div>
            </>
          )}

          <div className="wk-foot">
            <span className="sm faint grow">
              {finalizing ? '正在合成成片 · 好了会通知你'
                : target.startsWith('seg:') ? '只重做这一段，其他段不动'
                  : allReady ? `每段都好了（${ready}/${segs.length}），可以合成成片`
                    : `每段都好了才能合成成片 · 已好 ${ready}/${segs.length || '-'}`}
            </span>
            {(allReady || finalizing) && (
              <AsyncButton size="lg" variant="primary" icon={Clapperboard} className="wk-fin" disabled={finalizing || syncing} onClick={finalizeNow}>
                {finalizing ? '合成中…' : syncing ? '配音更新中，好了就能合成' : '合成成片'}
              </AsyncButton>
            )}
            {!allReady && !finalizing && <span className="btn dis lg" style={{ width: 200 }}>合成成片</span>}
          </div>
        </div>
      </div>

      <Modal open={askRedo > 0} onClose={() => setAskRedo(0)} title={`已经好的 ${askRedo} 段也按这句重做吗？`} subtitle="还没开始的段都会按新要求做。"
        footer={<><Button variant="ghost" onClick={() => setAskRedo(0)}>不用，保持现在的</Button><AsyncButton variant="primary" onClick={async () => { await post(`/api/projects/${p.id}/revise/redo-done`); setAskRedo(0); reload(); }}>也重做</AsyncButton></>} />
      <RechargeModal open={pay} onClose={() => setPay(false)} />
      <MusicModal open={musicOpen} onClose={() => setMusicOpen(false)} project={p} onSaved={() => reload()} sub="合成成片时用这里选的音乐。" />
      <NewAssetBridge ref={bridge} />
    </div>
  );
}
