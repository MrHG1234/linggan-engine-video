// 03 首页（按《理想成品流程图》）：一句话 + @ 指定方向（人物 / 产品 / 场景 / 文案 / 声音）→ 一键找爆款；
// 也可以直接贴抖音对标链接（粘贴后后台自动识别，认出就跳过去，不用再点按钮）。
// 04 余额不足、05 连接抖音都是这一屏上的弹窗。最近作品 4 张横卡，点进去回到那条作品的进度。
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Search, Film, Mic, Music, Info } from 'lucide-react';
import { api, get, post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import Composer, { briefText } from '../components/Composer.jsx';
import NewAssetBridge from '../components/NewAssetBridge.jsx';
import LowCreditModal from '../components/LowCreditModal.jsx';
import RechargeModal from '../components/RechargeModal.jsx';
import ConnectDouyinModal from '../components/ConnectDouyinModal.jsx';
import { count } from '../lib/format.js';

const MAX = 300;
const LINK_WAIT = 520;

/** 看起来像抖音链接 / 分享口令才发请求（太短、既没 http 也没「复制打开」之类就不发） */
function isLinkLike(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (/https?:\/\/\S{4,}/i.test(s)) return true;
  if (/(复制打开|复制此链接|打开抖音|复制口令|抖音口令|分享口令)/.test(s) && s.length >= 8) return true;
  return false;
}

function RecentCard({ w }) {
  const nav = useNavigate();
  const tone = w.status?.credits || w.status?.looks || w.status?.key === 'paused' || w.status?.key === 'failed' || w.status?.failed ? 'gold' : w.status?.key === 'done' ? 'ok' : 'run';
  return (
    <button type="button" className="recent" onClick={() => nav(`/works/${w.id}`)}>
      <div className="vf recent-vf">
        {w.cover ? <img src={w.cover} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none'; }} /> : <Film size={18} />}
      </div>
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="recent-t ellipsis">{w.name}</div>
        <div className={`recent-s ${tone}`}>{w.status?.key === 'making' && !w.status?.credits && !w.status?.looks ? <span className="spin" /> : null}<span className="ellipsis">{w.status?.text}</span></div>
      </div>
    </button>
  );
}

export default function Home() {
  const { account, client, meta, subscribe, toast, toastError } = useApp();
  const [brief, setBrief] = useState(() => sessionStorage.getItem('lj-brief') || '');
  const [works, setWorks] = useState(null);
  const [low, setLow] = useState(false);
  const [pay, setPay] = useState(false);
  const [connect, setConnect] = useState(false);
  const [tab, setTab] = useState('find');
  const [link, setLink] = useState('');
  const [linkErr, setLinkErr] = useState('');
  const [linkBusy, setLinkBusy] = useState(false);
  const afterConnect = useRef(false);
  const comp = useRef(null);
  const bridge = useRef(null);
  const linkRef = useRef(null);
  const linkTimer = useRef(null);
  const linkSeq = useRef(0);
  const linkAbort = useRef(null);
  const alive = useRef(true);
  const nav = useNavigate();
  const load = useCallback(() => get('/api/works').then((r) => setWorks(r.works)).catch(() => {}), []);
  useEffect(() => { load(); const t = setInterval(load, 8000); return () => clearInterval(t); }, [load]);
  useEffect(() => subscribe((ev) => { if (['project', 'job'].includes(ev.type)) { clearTimeout(window.__homeT); window.__homeT = setTimeout(load, 600); } }), [subscribe, load]);
  useEffect(() => { sessionStorage.setItem('lj-brief', brief); }, [brief]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; clearTimeout(linkTimer.current); linkAbort.current?.abort(); }; }, []);
  useEffect(() => { if (tab === 'link') requestAnimationFrame(() => linkRef.current?.focus()); }, [tab]);

  const text = briefText(brief);
  const len = text.length;
  const industry = account?.industries?.[0] || '你选的行业';
  const hasDy = (client?.platforms?.douyin?.accounts || []).some((a) => a.state === 'ok' || a.loggedIn === true);
  // 服务端走红狐找对标时（douyinLoginRequired === false）不用扫码登录抖音：点了直接开始找
  const needDy = meta?.douyinLoginRequired !== false;

  const create = async () => {
    try { const r = await post('/api/works', { brief }); sessionStorage.removeItem('lj-brief'); nav(`/works/${r.project.id}`); }
    catch (e) {
      if (e.details?.code === 'INSUFFICIENT_CREDITS' || /余额不足/.test(e.message || '')) { setLow(true); return; }
      toastError(e);
    }
  };
  const go = async () => {
    if (len > MAX) { toast('这句话太长了，删到 300 字以内'); return; }
    if (Number(account?.credits || 0) <= 0) { setLow(true); return; }
    if (needDy && !hasDy) { afterConnect.current = true; setConnect(true); return; }
    create();
  };

  // 贴了链接 → 后台认出来是哪个抖音视频 → 认出来直接跳过去（不在这里等）
  const submitLink = useCallback((raw) => {
    const url = String(raw || '').trim();
    const seq = ++linkSeq.current;
    linkAbort.current?.abort();
    linkAbort.current = null;
    if (!url) { setLinkErr(''); setLinkBusy(false); return; }
    if (!isLinkLike(url)) { setLinkErr('先把抖音对标链接贴进来'); setLinkBusy(false); return; }
    const ac = new AbortController();
    linkAbort.current = ac;
    setLinkErr('');
    setLinkBusy(true);
    api('/api/works/from-link', { method: 'POST', body: { url }, signal: ac.signal })
      .then((r) => {
        if (!alive.current || seq !== linkSeq.current) return;
        const pid = r?.project?.id || r?.id;
        if (!pid) { setLinkBusy(false); setLinkErr('这个链接没认出来，换一个完整链接试试'); return; }
        try { sessionStorage.removeItem('lj-brief'); } catch (_) {}
        nav(`/works/${pid}`);
      })
      .catch((e) => {
        if (e?.name === 'AbortError' || !alive.current || seq !== linkSeq.current) return;
        setLinkBusy(false);
        setLinkErr(e?.message || '这个链接暂时认不出来，换个试试');
      });
  }, [nav]);

  const onLink = (v) => {
    setLink(v);
    setLinkErr('');
    clearTimeout(linkTimer.current);
    linkSeq.current += 1;
    linkAbort.current?.abort();
    linkAbort.current = null;
    setLinkBusy(false);
    linkTimer.current = setTimeout(() => submitLink(v), LINK_WAIT);
  };

  return (
    <div className="home2">
      <div className="home2-h">一键做出你的爆款视频</div>
      <p className="home2-s">说说想做什么，打 <b>@</b> 点出你的人、产品和场景，我们去找同行爆款，换成你的</p>
      <div className="tabs" role="tablist" style={{ marginTop: 18 }}>
        {[['find', '一键找爆款'], ['link', '粘贴对标链接']].map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>
      {tab === 'find' ? (
        <div className="home2-box">
          <Composer ref={comp} value={brief} onChange={setBrief} onNew={(k, ins) => bridge.current?.open(k, ins)} onSubmit={go} />
          <div className="home2-bar">
            <span className="home2-hint"><Info size={13} /> 不 @ 就按你注册时选的行业（{industry}）找 · 小标签点 × 就能删</span>
            <span className={`home2-count ${len > MAX ? 'over' : ''}`}>{len} / {MAX}</span>
            <button type="button" className="btn primary lg home2-go" onClick={go}><Search size={18} />一键找爆款</button>
          </div>
        </div>
      ) : (
        <div className="home2-box">
          <textarea ref={linkRef} value={link} onChange={(e) => onLink(e.target.value)} rows={3} spellCheck={false}
            placeholder="粘贴抖音分享口令或链接，比如：4.89 复制打开抖音… https://v.douyin.com/…"
            style={{ display: 'block', width: '100%', minHeight: 78, padding: 0, border: 0, outline: 'none', resize: 'none', background: 'transparent', color: 'var(--text)', fontFamily: 'inherit', fontSize: 15.5, lineHeight: 1.8 }} />
          <div className="home2-bar">
            <span className="home2-hint"><Info size={13} /> 支持分享口令、v.douyin.com 短链接和 douyin.com/video 链接</span>
            {linkBusy
              ? <span className="xs" style={{ color: 'var(--lav)', display: 'inline-flex', alignItems: 'center', gap: 6 }}><span className="spinner" style={{ width: 12, height: 12 }} />正在识别链接…</span>
              : link.trim() ? <span className="xs faint">贴好会自动识别，不用点按钮</span> : null}
          </div>
          {linkErr && <div className="xs" role="alert" style={{ color: 'var(--danger)', marginTop: 6 }}>{linkErr}</div>}
        </div>
      )}
      <div className="home2-points" style={{ opacity: 0.62, marginTop: 10 }}>
        <span><Film size={13} />镜头、节奏照原片</span>
        <span><Mic size={13} />文案换成你的</span>
        <span><Music size={13} />尽量保留原片音乐</span>
      </div>
      {works?.length > 0 && (
        <section className="home2-recent">
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
            <span className="h3">最近作品</span>
            <Link to="/works" className="sm" style={{ color: 'var(--lav)' }}>全部作品</Link>
          </div>
          <div className="recent-grid">{works.slice(0, 4).map((w) => <RecentCard key={w.id} w={w} />)}</div>
        </section>
      )}
      <LowCreditModal open={low} onClose={() => setLow(false)} credits={account?.credits || 0} onRecharge={() => { setLow(false); setPay(true); }} />
      <RechargeModal open={pay} onClose={() => setPay(false)} />
      <ConnectDouyinModal open={connect} onClose={() => setConnect(false)} onConnected={() => {
        setConnect(false);
        if (afterConnect.current) { afterConnect.current = false; toast({ kind: 'success', title: '抖音已连接', body: '正在为你找同行爆款，不用守着' }); create(); }
      }} />
      <NewAssetBridge ref={bridge} />
    </div>
  );
}
