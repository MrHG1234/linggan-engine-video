// 03 首页（按《理想成品流程图》）：一句话 + @ 指定方向（人物 / 产品 / 场景 / 文案 / 声音）→ 一键找爆款。
// 04 余额不足、05 连接抖音都是这一屏上的弹窗。最近作品 4 张横卡，点进去回到那条作品的进度。
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Search, Film, Mic, Music, Info, Coins } from 'lucide-react';
import { get, post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import Composer, { briefText } from '../components/Composer.jsx';
import NewAssetBridge from '../components/NewAssetBridge.jsx';
import LowCreditModal from '../components/LowCreditModal.jsx';
import RechargeModal from '../components/RechargeModal.jsx';
import ConnectDouyinModal from '../components/ConnectDouyinModal.jsx';
import { count } from '../lib/format.js';

const MAX = 300;

function RecentCard({ w }) {
  const nav = useNavigate();
  const tone = w.status?.credits || w.status?.looks || w.status?.key === 'paused' ? 'gold' : w.status?.key === 'done' ? 'ok' : 'run';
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
  const afterConnect = useRef(false);
  const comp = useRef(null);
  const bridge = useRef(null);
  const nav = useNavigate();
  const load = useCallback(() => get('/api/works').then((r) => setWorks(r.works)).catch(() => {}), []);
  useEffect(() => { load(); const t = setInterval(load, 8000); return () => clearInterval(t); }, [load]);
  useEffect(() => subscribe((ev) => { if (['project', 'job'].includes(ev.type)) { clearTimeout(window.__homeT); window.__homeT = setTimeout(load, 600); } }), [subscribe, load]);
  useEffect(() => { sessionStorage.setItem('lj-brief', brief); }, [brief]);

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

  return (
    <div className="home2">
      <div className="home2-h">一键做出你的爆款视频</div>
      <p className="home2-s">说说想做什么，打 <b>@</b> 点出你的人、产品和场景，我们去找同行爆款，换成你的</p>
      <div className="home2-box">
        <Composer ref={comp} value={brief} onChange={setBrief} onNew={(k, ins) => bridge.current?.open(k, ins)} onSubmit={go} />
        <div className="home2-bar">
          <span className="home2-hint"><Info size={13} /> 不 @ 就按你注册时选的行业（{industry}）找 · 小标签点 × 就能删</span>
          <span className={`home2-count ${len > MAX ? 'over' : ''}`}>{len} / {MAX}</span>
          <button type="button" className="btn primary lg home2-go" onClick={go}><Search size={18} />一键找爆款</button>
        </div>
      </div>
      <div className="home2-points">
        <span><Film size={14} />镜头、节奏照原片，字幕花字统一好看</span>
        <span><Mic size={14} />换了文案，嘴型也对上</span>
        <span><Music size={14} />尽量保留原片音乐</span>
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
