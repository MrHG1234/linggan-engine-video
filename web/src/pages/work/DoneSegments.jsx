// 22 成片页 · 分段区：合成好以后，底下每一小段都能单独看、单独重做。
// 重做后会回到制作进度（?view=making），等这一段好了再合成。
import { useEffect, useState } from 'react';
import { Play, RotateCcw } from 'lucide-react';
import { post } from '../../lib/api.js';
import { useApp } from '../../lib/store.jsx';
import { Button, Modal } from '../../components/ui.jsx';
import { mmss, rangeText } from '../../lib/format.js';

const RUN = ['making', 'redo', 'queued'];
const STATE_TEXT = { making: '制作中…', redo: '重做中…', queued: '排队中…', failed: '没做出来', paused: '已暂停', credits: '等充值后继续', todo: '还没开始' };
const STATE_TONE = { failed: 'var(--danger)', paused: 'var(--gold)', credits: 'var(--gold)', making: 'var(--lav)', queued: 'var(--lav)' };

export default function DoneSegments({ p, reload, onMaking }) {
  const { toast, toastError } = useApp();
  const segs = p.segments || [];
  const [openId, setOpenId] = useState(null);
  const [mode, setMode] = useState('gen');
  const [ask, setAsk] = useState('');
  const [busyId, setBusyId] = useState(null);
  const cur = segs.find((s) => s.id === openId) || null;
  const previewOf = (s) => (s?.previews || []).find((c) => c.id === s.chosenId) || (s?.previews || [])[0] || null;
  const curPv = previewOf(cur);
  const hasGen = !!curPv?.videoUrl;
  const hasClip = !!cur?.clipUrl;
  useEffect(() => {
    if (!openId) return;
    const s = segs.find((x) => x.id === openId);
    const pv = (s?.previews || []).find((c) => c.id === s.chosenId) || (s?.previews || [])[0] || null;
    setMode(pv?.videoUrl ? 'gen' : 'orig');
    setAsk('');
  }, [openId]);
  if (!segs.length) return null;
  const redo = async (s, text = '', fromModal = false) => {
    if (!s) return;
    setBusyId(s.id);
    try {
      await post(`/api/projects/${p.id}/segments/${s.id}/rerender`, { extraPrompt: String(text || '').trim() });
      toast({ kind: 'success', title: '这一段的修改已经排上了', body: '马上开始重做，好了会通知你' });
      if (fromModal) { setOpenId(null); setAsk(''); }
      try { await reload?.(); } catch (_) {}
      onMaking?.();
    } catch (e) { toastError(e); } finally { setBusyId(null); }
  };
  return (
    <div style={{ marginTop: 18 }}>
      <div className="row" style={{ gap: 8, alignItems: 'baseline', marginBottom: 10 }}>
        <b style={{ fontSize: 15 }}>分段</b>
        <span className="xs faint">每一小段都能单独看，不满意可以单独重做</span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(118px, 1fr))', gap: 10 }}>
        {segs.map((s) => {
          const v = previewOf(s);
          const k = s.view?.key || 'todo';
          const canOpen = !!(v?.videoUrl || s.clipUrl);
          const dur = Number(s.duration || ((s.end || 0) - (s.start || 0))) || 0;
          const busy = busyId === s.id;
          return (
            <div key={s.id} style={{ minWidth: 0 }}>
              <div className="vf" style={{ borderRadius: 10, cursor: canOpen ? 'pointer' : 'default' }} onClick={canOpen ? () => setOpenId(s.id) : undefined}>
                {v?.thumbUrl
                  ? <img src={v.thumbUrl} alt="" referrerPolicy="no-referrer" />
                  : s.clipUrl
                    ? <video className="poster-frame" src={`${s.clipUrl}#t=0.1`} preload="metadata" muted playsInline />
                    : <div className="vf-nocover">第 {(s.index ?? 0) + 1} 段</div>}
                {canOpen && <button type="button" className="ov play" style={{ width: 34, height: 34, margin: '-17px 0 0 -17px' }} aria-label={`播放第 ${(s.index ?? 0) + 1} 段`}
                  onClick={(e) => { e.stopPropagation(); setOpenId(s.id); }}><Play size={14} /></button>}
                {dur > 0 && <span className="ov dur">{mmss(dur)}</span>}
                {RUN.includes(k) && (
                  <span style={{ position: 'absolute', inset: 0, zIndex: 2, display: 'grid', placeItems: 'center', background: 'rgba(11,11,16,.55)', fontSize: 11.5, color: '#fff' }}>
                    <span className="row" style={{ gap: 6, justifyContent: 'center' }}><span className="spin" />{STATE_TEXT[k]}</span>
                  </span>
                )}
              </div>
              <div className="row xs" style={{ justifyContent: 'space-between', marginTop: 6 }}>
                <b>第 {(s.index ?? 0) + 1} 段</b><span className="faint tnum">{rangeText(s.start || 0, s.end || 0)}</span>
              </div>
              {STATE_TEXT[k] && !RUN.includes(k) && <div className="xs" style={{ color: STATE_TONE[k] || 'var(--text-3)', marginTop: 2 }}>{STATE_TEXT[k]}</div>}
              <div className="row" style={{ gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
                {canOpen && <button type="button" className="link-btn xs" onClick={() => setOpenId(s.id)}><Play size={11} style={{ verticalAlign: -1 }} /> 播放</button>}
                <button type="button" className="link-btn xs" disabled={busy || k === 'making'} style={{ opacity: busy || k === 'making' ? 0.5 : 1 }}
                  onClick={() => redo(s)}><RotateCcw size={11} style={{ verticalAlign: -1 }} /> {busy ? '正在排…' : '重做这段'}</button>
              </div>
            </div>
          );
        })}
      </div>
      <Modal open={!!cur} onClose={() => setOpenId(null)} wide title={cur ? `第 ${cur.index + 1} 段` : ''} subtitle={cur ? rangeText(cur.start || 0, cur.end || 0) : ''}
        footer={<>
          <Button variant="ghost" onClick={() => setOpenId(null)}>关闭</Button>
          <Button variant="primary" icon={RotateCcw} loading={!!cur && busyId === cur.id} onClick={() => redo(cur, ask, true)}>重做这段</Button>
        </>}>
        {cur && (
          <div className="col gap-2">
            {hasGen && hasClip && (
              <div className="row" style={{ gap: 6 }}>
                {[['gen', '做好的这段'], ['orig', '原片这段'], ['both', '并排看']].map(([key, label]) => (
                  <button key={key} type="button" className={`chip ${mode === key ? 'on' : ''}`} onClick={() => setMode(key)}>{label}</button>
                ))}
              </div>
            )}
            <div className={`segpv-stage ${mode === 'both' && hasClip && hasGen ? 'both' : ''}`}>
              {mode === 'gen' && hasGen && <div className="segpv-col"><video key={`gen-${cur.id}`} src={curPv.videoUrl} controls autoPlay playsInline className="segpv-v" /></div>}
              {(mode === 'orig' || !hasGen) && hasClip && <div className="segpv-col"><video key={`orig-${cur.id}`} src={cur.clipUrl} controls autoPlay playsInline className="segpv-v" /></div>}
              {mode === 'both' && hasClip && hasGen && <>
                <div className="segpv-col"><video key={`g2-${cur.id}`} src={curPv.videoUrl} controls playsInline className="segpv-v" /><div className="xs faint segpv-lab">做好的这段</div></div>
                <div className="segpv-col"><video key={`o2-${cur.id}`} src={cur.clipUrl} controls playsInline className="segpv-v" /><div className="xs faint segpv-lab">原片这段</div></div>
              </>}
            </div>
            {!hasGen && !hasClip && <div className="xs faint">这一段还没有可以播放的视频。</div>}
            {!hasGen && hasClip && <div className="segpv-tip">这一段还没做好，上面是原片里的这一段。</div>}
            <div className="sm" style={{ marginTop: 4 }}>想怎么改？可以不填，直接重做</div>
            <input className="login-in" style={{ height: 38 }} value={ask} onChange={(e) => setAsk(e.target.value)} placeholder="比如：产品拿近一点（可以不填）" />
          </div>
        )}
      </Modal>
    </div>
  );
}
