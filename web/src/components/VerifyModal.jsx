// 07 抖音验证（按《理想成品流程图》重做）：**不是遮罩弹窗**。
// ① 找爆款页顶部金色横幅（见 pages/work/Find.jsx）② 主界面右侧一个仿浏览器小窗，里面是抖音实时画面，可直接操作。
// 客户端里：把这个窗口的位置告诉主进程，把真实抖音浏览器窗口摆进这块（verifyView）。
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { CheckCircle2, ShieldAlert } from 'lucide-react';
import { useApp } from '../lib/store.jsx';
import { post } from '../lib/api.js';

function Interaction({ it }) {
  const { dismissInteraction } = useApp();
  const [src, setSrc] = useState(null);
  const stage = useRef(null);
  const imgRef = useRef(null);
  const queue = useRef([]);
  const down = useRef(false);
  const native = !!window.ljClient?.verifyView;
  const open = it.status === 'open';
  const isLogin = it.kind === 'login';

  // 客户端：把真实抖音窗口摆到右侧这块（位置固定：距右 40、距顶 236、470×430）
  useEffect(() => {
    if (!native) return;
    if (!open) { window.ljClient.verifyView({ action: 'hide' }); return; }
    const place = () => { const r = stage.current?.getBoundingClientRect(); if (r) window.ljClient.verifyView({ action: 'show', rect: { x: r.left, y: r.top, width: r.width, height: r.height } }); };
    place();
    const t = setInterval(place, 1500);
    window.addEventListener('resize', place);
    return () => { clearInterval(t); window.removeEventListener('resize', place); window.ljClient.verifyView({ action: 'hide' }); };
  }, [native, open]);
  // 网页 / mock：拉实时画面
  useEffect(() => {
    if (native || !open) return;
    let alive = true, last = null;
    const tick = async () => {
      try { const r = await fetch(`/api/interactions/${it.id}/frame?t=${Date.now()}`, { credentials: 'include' }); if (r.status === 200) { const u = URL.createObjectURL(await r.blob()); if (alive) { setSrc(u); if (last) URL.revokeObjectURL(last); last = u; } } } catch (_) {}
      if (alive) setTimeout(tick, 320);
    };
    tick();
    return () => { alive = false; if (last) URL.revokeObjectURL(last); };
  }, [native, open, it.id]);
  useEffect(() => { if (native) return; const t = setInterval(() => { if (!queue.current.length) return; post(`/api/interactions/${it.id}/input`, { events: queue.current.splice(0) }).catch(() => {}); }, 70); return () => clearInterval(t); }, [it.id, native]);
  useEffect(() => { if (it.closing) { const t = setTimeout(() => dismissInteraction(it.id), it.status === 'resolved' ? 1800 : 300); return () => clearTimeout(t); } }, [it.closing, it.status, it.id, dismissInteraction]);

  const pos = (e) => { const r = imgRef.current.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }; };
  if (it.status === 'resolved') return <div className="vt-toast"><CheckCircle2 size={16} />{isLogin ? '抖音已连接' : '验证通过，继续为你找'}</div>;
  if (!open) return null;
  return (
    <div className="bw7" role="dialog" aria-label="抖音验证">
      <div className="bw7-tb">
        <span className="lights"><i /><i /><i /></span>
        <span className="url">🔒 www.douyin.com</span>
      </div>
      <div className="bw7-body" ref={stage}>
        {native ? <span className="muted sm">正在打开抖音验证…</span>
          : src ? <img ref={imgRef} src={src} alt="抖音验证" draggable={false}
            onPointerDown={(e) => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); down.current = true; queue.current.push({ type: 'down', ...pos(e) }); }}
            onPointerMove={(e) => { if (down.current) queue.current.push({ type: 'move', ...pos(e) }); }}
            onPointerUp={(e) => { if (!down.current) return; down.current = false; queue.current.push({ type: 'up', ...pos(e) }); }} />
            : <span className="muted sm">正在连接抖音…</span>}
      </div>
    </div>
  );
}

/** 不在那条作品的页面时：顶部一条细横幅，点了回那条作品 */
function Elsewhere({ it, projectId }) {
  const nav = useNavigate();
  if (!projectId) return null;
  return <button type="button" className="vt-bar" onClick={() => nav(`/works/${projectId}`)}>
    <ShieldAlert size={15} />抖音需要你验证一下，完成后会自动继续
  </button>;
}

export default function VerifyModals() {
  const { interactions } = useApp();
  const loc = useLocation();
  const it = interactions[interactions.length - 1];
  if (!it) return null;
  const onItsPage = it.projectId && loc.pathname.includes(it.projectId);
  return <>
    {!onItsPage && <Elsewhere it={it} projectId={it.projectId} />}
    {onItsPage && <Interaction key={it.id} it={it} />}
  </>;
}
