// 24 多任务胶囊：一排胶囊显示正在做的事（找爆款 / 第几段 / 暂停 / 刚好了）。
// 点胶囊弹一张小卡：「回到这条的进度」「暂停这一条」（暂停中的给「继续做」）。数据全部来自 /api/works。
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { Search, Pause, Play, ArrowRight, RotateCcw, AlertTriangle } from 'lucide-react';
import { post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';

const MAX = 4;

export function capsOf(works) {
  const now = Date.now();
  return (works || [])
    .filter((w) => {
      if (w.state === 'finding') return true;
      if (w.status?.credits) return true;
      if (w.state === 'done') return now - (w.updatedAt || 0) < 10 * 60e3;
      // 制作中途失败：state 仍是 making，单独兜一层，别漏掉
      if (w.status?.key === 'failed') return true;
      return ['making', 'finalizing', 'ready', 'choosing'].includes(w.state) && w.status?.key !== 'done';
    })
    .map((w) => {
      if (w.state === 'finding') return { ...w, kind: 'find', st: '', title: '找爆款' };
      if (w.state === 'done') return { ...w, kind: 'done', st: '好了', title: w.name };
      // 没做下去（在此之前会被当成「已暂停」）：单独一类，能不能重试看 status.retryable
      if (w.status?.key === 'failed') return { ...w, kind: 'failed', st: '没做下去', title: w.name };
      if (w.status?.credits || w.status?.key === 'paused') return { ...w, kind: 'paused', st: '已暂停', title: w.name };
      if (w.status?.looks) return { ...w, kind: 'paused', st: '等你选', title: w.name };
      const seg = String(w.status?.text || '').match(/第\s*(\d+)\/(\d+)\s*段/);
      const st = seg ? `第 ${seg[1]}/${seg[2]} 段` : ({ choosing: '等你挑', ready: '等你确认', finalizing: '合成中', making: '制作中' }[w.state] || '制作中');
      return { ...w, kind: 'run', st, title: w.name };
    });
}

/**
 * mode：'all' 完整一排（制作 / 成片页）｜'find' 只显示当前这条「找爆款 n/5」（06、07）｜'hide' 不显示（03、08、09、09b）
 * current：当前这条作品的精简信息（找爆款页用来显示进度）
 */
export default function TaskCaps({ works = [], mode = 'all', current = null }) {
  const nav = useNavigate();
  const loc = useLocation();
  const { toastError, toast } = useApp();
  const [openId, setOpenId] = useState(null);
  const [anchor, setAnchor] = useState(null);
  const wrap = useRef(null);
  // Esc 关闭（点空白处的监听挂在 document 上；这是键盘的那一半）
  useEffect(() => {
    if (!openId) return;
    const onKey = (e) => { if (e.key === 'Escape' || e.key === 'Esc') { setOpenId(null); setAnchor(null); } };
    const onClick = (e) => { if (!(e.target instanceof Element)) return; if (!e.target.closest('.cap-pop') && !e.target.closest('.cap')) setOpenId(null); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onClick);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('click', onClick); };
  }, [openId]);
  if (mode === 'hide') return <div className="caps" />;
  if (mode === 'find' && current) {
    const fp = current.findProgress || {};
    const n = Math.min(fp.picked || 0, fp.target || 5);
    return (
      <div className="caps">
        <span className="cap find cur">
          <span className="cv"><Search size={14} style={{ color: 'var(--lav)' }} /></span>
          <span>找爆款</span>
          <span className="st tnum">{n}/{fp.target || 5}</span>
          <span className="bar"><i style={{ width: `${Math.round((n / (fp.target || 5)) * 100)}%` }} /></span>
        </span>
      </div>
    );
  }
  const all = capsOf(works);
  const caps = all.slice(0, MAX);
  const rest = all.length - caps.length;
  const curId = (loc.pathname.match(/^\/works\/([^/]+)/) || [])[1];
  if (!caps.length) return <div className="caps" />;
  const cur = caps.find((c) => c.id === openId);
  const go = (id) => { setOpenId(null); nav(`/works/${id}`); };
  const togglePause = async (c, resume) => {
    try { await post(`/api/projects/${c.id}/${resume ? 'resume' : 'pause'}`); toast({ kind: 'success', title: resume ? '接着做' : '已暂停这一条' }); setOpenId(null); }
    catch (e) { toastError(e); }
  };
  const retryOne = async (c) => {
    try { await post(`/api/projects/${c.id}/resume`); toast({ kind: 'success', title: '正在重试' }); setOpenId(null); }
    catch (e) { toastError(e); }
  };
  return (
    <div className="caps">
      {caps.map((c) => (
        <button key={c.id} type="button" className={`cap ${c.kind} ${curId === c.id ? 'cur' : ''} ${openId === c.id ? 'open' : ''}`}
          onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setAnchor({ left: r.left, top: r.bottom + 8 }); setOpenId(openId === c.id ? null : c.id); }} title={c.title}>
          <span className="cv">
            {c.kind === 'find' ? <Search size={14} style={{ color: 'var(--lav)' }} />
              : c.kind === 'failed' && !c.cover ? <AlertTriangle size={14} style={{ color: 'var(--gold)' }} />
                : c.cover ? <img src={c.cover} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.replaceWith(Object.assign(document.createElement('span'), { className: 'cap-noimg' })); }} /> : <span className="spin" />}
          </span>
          <span className="ellipsis" style={{ maxWidth: 110 }}>{c.kind === 'find' ? '找爆款' : c.title}</span>
          {c.st && <span className="st">{c.st}</span>}
          {(c.kind === 'run' || c.kind === 'find') && <span className="spin" />}
        </button>
      ))}
      {rest > 0 && <span className="cap more"><span className="st">+{rest}</span></span>}
      {cur && anchor && createPortal(
        <div className="cap-pop" style={{ position: 'fixed', left: Math.min(anchor.left, window.innerWidth - 280), top: anchor.top }} ref={wrap}>
          <div className="cap-pop-h"><b className="ellipsis grow">{cur.title}</b><span className={`st ${cur.kind === 'paused' || cur.kind === 'failed' ? 'gold' : cur.kind === 'done' ? 'ok' : 'run'}`}>{cur.st || cur.status?.text}</span></div>
          <button type="button" className="cap-pop-i" onClick={() => go(cur.id)}><ArrowRight size={15} />回到这条的进度</button>
          {cur.kind === 'run' && cur.state === 'making' && <button type="button" className="cap-pop-i" onClick={() => togglePause(cur, false)}><Pause size={15} />暂停这一条</button>}
          {cur.kind === 'paused' && <button type="button" className="cap-pop-i" onClick={() => togglePause(cur, true)}><Play size={15} />继续做</button>}
          {cur.kind === 'failed' && cur.status?.retryable !== false && <button type="button" className="cap-pop-i" onClick={() => retryOne(cur)}><RotateCcw size={15} />重试</button>}
        </div>, document.body)}
    </div>
  );
}
