// 外壳（按《理想成品流程图》还原）：左侧 224 玻璃侧栏（品牌 / 五项导航 / 抖音状态 / 积分）+ 右侧主区
// （顶部 46 工具条：返回胶囊、多任务胶囊、铃铛、头像）。头像菜单保留现有入口，只删掉浅色 / 深色切换。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NavLink, useLocation, useNavigate, Link } from 'react-router-dom';
import { Home, Search, Clapperboard, Box, Settings, Bell, LogOut, Shield, CheckCircle2, AlertTriangle, Sparkles, Coins, Zap, ChevronLeft } from 'lucide-react';
import { useApp } from '../lib/store.jsx';
import { Button } from './ui.jsx';
import { ago } from '../lib/format.js';
import { get, post } from '../lib/api.js';
import TaskCaps from './TaskCaps.jsx';

const NAV = [
  { to: '/', label: '首页', icon: Home, key: 'home' },
  { to: '/find', label: '找爆款', icon: Search, key: 'find' },
  { to: '/works', label: '我的作品', icon: Clapperboard, key: 'works' },
  { to: '/library', label: '素材库', icon: Box, key: 'library' },
  { to: '/settings', label: '设置', icon: Settings, key: 'settings' },
];

/** 顶部返回胶囊：按路由给文字和去处（流程图：返回列表 / 素材库 / 设置 / 我的作品） */
function backOf(path) {
  if (/^\/works\/[^/]+\/pick\//.test(path)) return { label: '返回列表', to: `/works/${path.split('/')[2]}` };
  if (/^\/works\/[^/]+$/.test(path)) return { label: '返回列表', to: '/works' };
  if (/^\/library\/products\//.test(path)) return { label: '返回素材库', to: '/library' };
  if (/^\/settings\/people/.test(path)) return { label: '返回设置', to: '/settings' };
  return null;
}

function AvatarMenu() {
  const { account, logout } = useApp();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const nav = useNavigate();
  useEffect(() => { const h = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); }; document.addEventListener('mousedown', h); return () => document.removeEventListener('mousedown', h); }, []);
  const go = (to) => { setOpen(false); nav(to); };
  const items = [
    ['/works', Clapperboard, '我的作品'], ['/library?tab=person', Box, '素材与人物'], ['/library?tab=product', Box, '我的产品'],
    ['/credits', Coins, '积分明细'], ['/settings', Settings, '设置'],
  ];
  return (
    <div className="avatar-menu" ref={ref}>
      <button className="avatar-btn" onClick={() => setOpen((x) => !x)} aria-label="我的"><span className="avatar">{(account?.name || '我')[0]}</span></button>
      {open && (
        <div className="menu-pop">
          <div className="menu-head"><b className="ellipsis">{account?.name}</b><span className="xs subtle ellipsis">{account?.email || account?.phone}</span></div>
          {items.map(([to, I, label]) => <button key={to} className="menu-item" onClick={() => go(to)}><I size={16} />{label}</button>)}
          {account?.role === 'admin' && <button className="menu-item" onClick={() => go('/admin')}><Shield size={16} />运营后台</button>}
          <div className="menu-sep" />
          <button className="menu-item" onClick={() => { setOpen(false); logout(); }}><LogOut size={16} />退出登录</button>
        </div>
      )}
    </div>
  );
}

function Notifications() {
  const { notifications, setNotifications } = useApp();
  const [open, setOpen] = useState(false);
  const nav = useNavigate();
  const unread = notifications.filter((n) => !n.read).length;
  const icon = (k) => (k === 'done' ? CheckCircle2 : k === 'risk' ? AlertTriangle : k === 'action' ? Sparkles : Bell);
  // 打开 4 秒自动收起（避免一直挡着 08 的按钮）
  useEffect(() => { if (!open) return; const t = setTimeout(() => setOpen(false), 4000); return () => clearTimeout(t); }, [open]);
  return (
    <div className="bell" onMouseLeave={() => setOpen(false)}>
      <button type="button" className="icon-btn" onClick={() => setOpen((x) => !x)} aria-label="消息"><Bell />{unread > 0 && <i className="badge" />}</button>
      {open && <div className="notif-panel">
        <div className="row" style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)' }}><div className="h4 grow">消息</div><Button size="sm" variant="ghost" onClick={async () => { await post('/api/notifications/read'); setNotifications((x) => x.map((n) => ({ ...n, read: 1 }))); }}>全部已读</Button></div>
        {!notifications.length && <div className="muted small" style={{ padding: 28, textAlign: 'center' }}>还没有消息</div>}
        {notifications.map((n) => { const I = icon(n.kind); const pid = n.project_id || n.projectId; return (
          <div key={n.id} className={`notif ${n.read ? '' : 'unread'}`} style={{ cursor: pid ? 'pointer' : 'default' }} onClick={() => { if (pid) { nav(`/works/${pid}`); setOpen(false); } }}>
            <div className="ic"><I /></div><div className="grow"><div style={{ fontWeight: 500 }}>{n.title}</div>{n.body && <div className="muted xs mt-2">{n.body}</div>}<div className="subtle xs mt-2">{ago(n.created_at || n.createdAt)}</div></div>
          </div>); })}
      </div>}
    </div>
  );
}

export default function Shell({ children }) {
  const { account, client, meta, subscribe } = useApp();
  const nav = useNavigate();
  const loc = useLocation();
  const [works, setWorks] = useState([]);
  const [net, setNet] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  useEffect(() => {
    const on = () => setNet(true); const off = () => setNet(false);
    window.addEventListener('online', on); window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);
  const load = useCallback(() => get('/api/works').then((r) => setWorks(r.works || [])).catch(() => {}), []);
  useEffect(() => { load(); const t = setInterval(load, 10000); return () => clearInterval(t); }, [load]);
  useEffect(() => {
    let timer = null;
    return subscribe((ev) => {
      if (!['project', 'job', 'segment', 'find_progress'].includes(ev.type)) return;
      clearTimeout(timer); timer = setTimeout(load, 700);
    });
  }, [subscribe, load]);

  const accounts = client?.platforms?.douyin?.accounts || [];
  const clientLoading = !client; // 客户端还没上报：先显示「连接中…」，避免先闪一下「未连接」
  const ok = accounts.filter((a) => a.state === 'ok' || a.loggedIn === true);
  const needVerify = accounts.some((a) => a.risk && a.risk.state && a.risk.state !== 'normal');
  const dy = { on: ok.length > 0 && !needVerify, warn: needVerify, text: '', act: '', to: '/devices' };
  if (dy.on) { dy.text = '抖音已连接'; dy.to = '/settings#douyin'; }
  else if (meta?.douyinLoginRequired === false) { dy.on = true; dy.text = '找爆款已就绪'; dy.act = ''; dy.to = '/settings'; } // 红狐通道：不用连接抖音
  else if (needVerify) { dy.text = '抖音需要验证'; dy.act = '去验证'; dy.to = '/devices'; }
  else if (clientLoading) { dy.text = '连接中…'; dy.act = ''; dy.to = '/devices'; }
  else { dy.text = '抖音未连接'; dy.act = '连接'; dy.to = '/devices'; }

  const credits = Number(account?.credits || 0);
  const low = credits <= 0;
  const making = works.filter((w) => ['finding', 'choosing', 'ready', 'making', 'finalizing'].includes(w.state)).length;
  // 高亮（按图）：找爆款中 / 对标列表 / 对标详情 / 确认要求页都算「找爆款」；我的作品列表、制作页、成片页算「我的作品」
  const segs = loc.pathname.split('/').filter(Boolean);
  const pid = segs[0] === 'works' && segs[1] && segs[1] !== undefined ? segs[1] : null;
  const isPick = segs[0] === 'works' && segs[2] === 'pick';
  const why = pid ? works.find((w) => w.id === pid) : null;
  const pstate = why?.state || null;
  const findFamily = isPick || (pid && ['finding', 'choosing', 'ready'].includes(pstate));
  const active = segs.length === 0 ? 'home' : segs[0] === 'find' ? 'find' : segs[0] === 'works' ? (findFamily ? 'find' : 'works') : segs[0] === 'library' ? 'library' : segs[0] === 'settings' ? 'settings' : '';
  // 胶囊：03 首页 / 08 列表 / 09 详情 / 09b 确认页不显示；06、07 只显示当前这条「找爆款 n/5」
  const capsMode = segs.length === 0 || isPick || (pid && ['choosing', 'ready'].includes(pstate)) ? 'hide'
    : pid && pstate === 'finding' ? 'find' : 'all';
  const [curProj, setCurProj] = useState(null);
  useEffect(() => {
    if (capsMode !== 'find' || !pid) { setCurProj(null); return; }
    let alive = true;
    get(`/api/projects/${pid}`).then((r) => alive && setCurProj(r.project)).catch(() => {});
    const t = setInterval(() => get(`/api/projects/${pid}`).then((r) => alive && setCurProj(r.project)).catch(() => {}), 5000);
    return () => { alive = false; clearInterval(t); };
  }, [capsMode, pid]);
  const back = backOf(loc.pathname);

  return (
    <div className="shell">
      <nav className="rail">
        <Link to="/" className="brand">
          <span className="mark"><Zap size={18} /></span>
          <div><b>灵感引擎</b><small className="ellipsis">短视频版 · {account?.name || ''}</small></div>
        </Link>
        <div className="nav">
          {NAV.map(({ to, label, icon: I, key }) => (
            <NavLink key={to} to={to} className={active === key ? 'on' : ''} end={to === '/'}>
              <I /><span>{label}</span>
              {key === 'works' && works.length > 0 && <span className={`n ${making ? 'live' : ''}`}>{works.length}</span>}
            </NavLink>
          ))}
        </div>
        <div className="sp" />
        <div className="stat" role="button" tabIndex={0} onClick={() => nav(dy.to)} title={dy.text}>
          <span className={`dot ${dy.on ? 'on' : needVerify ? 'warn' : ''}`} />{dy.text}<span className="r">{dy.act}</span>
        </div>
        <div className={`stat ${low ? 'low' : ''}`} role="button" tabIndex={0} onClick={() => nav('/credits')} title="积分明细">
          <Coins />积分 <b>{Math.round(credits).toLocaleString('en-US')}</b><span className="r">明细</span>
        </div>
      </nav>
      <div className="maincol">
        {!net && <div className="net-bar">网络断了，正在重连…（已经做好的都保留着，恢复后自动继续）</div>}
      <div className="top">
          {back && <button type="button" className="back" onClick={() => nav(back.to)}><ChevronLeft size={15} />{back.label}</button>}
          <TaskCaps works={works} mode={capsMode} current={curProj} />
          <div className="right"><Notifications /><AvatarMenu /></div>
        </div>
        <div className="pg">{children}</div>
      </div>
    </div>
  );
}

/** 各页统一页头（后续批次逐步换成流程图的自定义头部） */
export function PageHead({ title, desc, action }) {
  return <div className="page-head"><div className="grow"><div className="h2">{title}</div>{desc && <p className="muted">{desc}</p>}</div>{action}</div>;
}
