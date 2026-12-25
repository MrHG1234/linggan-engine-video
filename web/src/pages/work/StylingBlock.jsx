// 卡点变装整条生成（2026-12-18 D94）：造型方案 + 每套一张定妆照，出好直接做视频，不用确认（D102）；有哪张没出来才停下来。
// 每套的造型文字（发型 / 妆容 / 发饰 / 鞋子）可以改了再出这张；背景改动和开头动作的文字也能改（只影响视频，没有图）。
import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Sparkles, Loader2 } from 'lucide-react';
import { post, put } from '../../lib/api.js';
import { useApp } from '../../lib/store.jsx';
import { AsyncButton } from '../../components/ui.jsx';

export default function StylingBlock({ p, reload, finalizing, defaultOpen = true }) {
  const { toast, toastError } = useApp();
  const S = p.styling;
  const [open, setOpen] = useState(defaultOpen);
  const [draft, setDraft] = useState({});
  const [scene, setScene] = useState('');
  const [opening, setOpening] = useState('');
  useEffect(() => { setScene(S?.scene || ''); setOpening(S?.opening || ''); }, [S?.scene, S?.opening]);
  useEffect(() => { if (S?.waiting) setOpen(true); }, [S?.waiting]);
  if (!S) return null;

  if (!S.looks?.length) {
    return (
      <div className="sec looks">
        <div className="row" style={{ gap: 10 }}>
          <Sparkles size={15} style={{ color: 'var(--lav)' }} />
          <b style={{ fontSize: 15 }}>造型方案（定妆照）</b>
          <span className="tag lav">{S.busy ? '正在出' : '等开始'}</span>
        </div>
        <div className="xs faint" style={{ marginTop: 6 }}>卡点变装会整条一次生成：先按每套衣服配好发型、妆容、发饰和鞋子，出一张定妆照，出好直接开始做视频。</div>
      </div>
    );
  }

  const ready = S.looks.every((x) => x.imageStatus === 'ready');
  const busyN = S.looks.filter((x) => x.imageStatus === 'pending' || x.imageStatus === 'generating').length;
  const textOf = (x) => (draft[x.lookId] ?? x.styleText ?? '');
  const regen = async (x) => {
    try { await post(`/api/projects/${p.id}/styling/looks/${x.lookId}`, { styleText: textOf(x) }); setDraft((d) => { const n = { ...d }; delete n[x.lookId]; return n; }); reload(); toast({ kind: 'success', title: `${x.label}的定妆照正在重出` }); }
    catch (e) { toastError(e); }
  };
  const saveText = async () => {
    try { const r = await put(`/api/projects/${p.id}/styling`, { scene, opening }); reload(); toast({ kind: 'success', title: r.videoStarted ? '已保存；视频已经开始做了，要生效请在分段上点「重做这段」' : '已保存，生成视频时按这个做' }); }
    catch (e) { toastError(e); }
  };
  const confirm = async () => {
    if (scene !== (S.scene || '') || opening !== (S.opening || '')) await put(`/api/projects/${p.id}/styling`, { scene, opening });
    try { await post(`/api/projects/${p.id}/styling/confirm`, {}); reload(); toast({ kind: 'success', title: '好的，开始生成视频' }); }
    catch (e) { toastError(e); }
  };
  const status = S.waiting ? <span className="tag hard">等你看一下</span>
    : S.confirmed ? <span className="tag easy">已用上</span>
      : busyN ? <span className="tag lav">正在出 {busyN} 张</span> : null;
  const textChanged = scene !== (S.scene || '') || opening !== (S.opening || '');

  return (
    <div className={`${open ? 'sec looks' : 'sec-c'} ${S.waiting ? 'looks-wait' : ''}`} onClick={open ? undefined : () => setOpen(true)}>
      <div className="row" style={{ gap: 10 }}>
        <Sparkles size={15} style={{ color: 'var(--lav)' }} />
        <b style={{ fontSize: 15 }}>造型方案（定妆照）</b>
        {status}
        <span className="more" onClick={(e) => { e.stopPropagation(); setOpen(!open); }}>{open ? '收起' : '展开'}{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
      </div>
      {open && <>
        <div className="xs faint" style={{ margin: '6px 0 10px' }}>
          {S.confirmed ? '视频按这套造型在做。改了文字或重出了定妆照，要在分段上点「重做这段」才会用上。'
            : '整条视频只换三样：开头的动作、每套的衣服和妆造、背景的细节；镜头、走位、节奏和转场都照原视频。每套的造型文字都能改，改了点「按这个重出」（每张约 0.25 元）。都出好会自动开始做视频。'}
        </div>
        <div className="styl-text">
          <label className="xs faint">背景的小改动（空间和明暗照原视频，只改这些细节）</label>
          <textarea className="textarea" rows={2} value={scene} disabled={finalizing} onChange={(e) => setScene(e.target.value)} />
          <label className="xs faint">开头动作（只换这一段的动作，镜头和位置照原视频）</label>
          <textarea className="textarea" rows={3} value={opening} disabled={finalizing} onChange={(e) => setOpening(e.target.value)} />
          {textChanged && <div className="row" style={{ justifyContent: 'flex-end' }}><AsyncButton size="sm" onClick={saveText}>保存文字</AsyncButton></div>}
        </div>
        <div className="styl-grid">
          {S.looks.map((x) => {
            const going = x.imageStatus === 'pending' || x.imageStatus === 'generating';
            const edited = draft[x.lookId] !== undefined && draft[x.lookId] !== x.styleText;
            return (
              <div key={x.lookId} className="styl-card">
                <div className="styl-img">
                  {x.imageUrl && <img src={x.imageUrl} alt="" referrerPolicy="no-referrer" style={going ? { opacity: 0.35 } : undefined} />}
                  {going && <div className="styl-mask"><Loader2 size={18} style={{ animation: 'spin .8s linear infinite' }} /><span className="xs">正在出</span></div>}
                  {x.imageStatus === 'failed' && !going && <div className="styl-mask"><span className="xs" style={{ color: 'var(--red, #f87171)' }}>没出来，改一下再出</span></div>}
                </div>
                <div className="sm"><b>{x.label}</b> <span className="xs faint">{x.outfit}</span></div>
                <textarea className="textarea xs" rows={4} value={textOf(x)} disabled={finalizing || going} onChange={(e) => setDraft((d) => ({ ...d, [x.lookId]: e.target.value }))} />
                <AsyncButton size="sm" variant={edited ? 'primary' : undefined} disabled={finalizing || going} onClick={() => regen(x)}>{edited ? '按这个重出' : '重出这张'}</AsyncButton>
              </div>
            );
          })}
        </div>
        {S.waiting && <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 10 }}>
          {!ready && <span className="xs faint">没出来的改一下再出，都出好会自动接着做</span>}
          <AsyncButton size="sm" variant="primary" disabled={!ready || finalizing} onClick={confirm}>就用这些，开始做视频</AsyncButton>
        </div>}
      </>}
    </div>
  );
}
