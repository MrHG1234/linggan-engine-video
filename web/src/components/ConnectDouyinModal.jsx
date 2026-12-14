// 05 连接你的抖音号（首次）：二维码位置放抖音登录页的实时画面（客户端里是把浏览器窗口摆进框里）。
// 只用来找同行爆款，不会帮客户发视频；登录信息只存在这台电脑上。
import { useEffect, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { ModalV } from './kit.jsx';
import { Button, Skeleton } from './ui.jsx';
import { post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';

export default function ConnectDouyinModal({ open, onClose, onConnected }) {
  const { client, interactions, toastError } = useApp();
  const [src, setSrc] = useState(null);
  const [busy, setBusy] = useState(false);
  const stage = useRef(null);
  const accounts = client?.platforms?.douyin?.accounts || [];
  const login = interactions.find((i) => i.kind === 'login' && i.status === 'open');
  const native = !!window.ljClient?.verifyView;

  // 客户端：把抖音登录窗口摆进左边这块（网页端：拉实时画面）
  useEffect(() => {
    if (!open || !native) return;
    const place = () => { const r = stage.current?.getBoundingClientRect(); if (r) window.ljClient.verifyView({ action: 'show', rect: { x: r.left, y: r.top, width: r.width, height: r.height } }); };
    place();
    const t = setInterval(place, 1500);
    return () => { clearInterval(t); window.ljClient.verifyView({ action: 'hide' }); };
  }, [open, native]);
  useEffect(() => {
    if (!open || native || !login) { setSrc(null); return; }
    let alive = true, last = null;
    const tick = async () => {
      try { const r = await fetch(`/api/interactions/${login.id}/frame?t=${Date.now()}`, { credentials: 'include' }); if (r.status === 200) { const u = URL.createObjectURL(await r.blob()); if (alive) { setSrc(u); if (last) URL.revokeObjectURL(last); last = u; } } } catch (_) {}
      if (alive) setTimeout(tick, 350);
    };
    tick();
    return () => { alive = false; if (last) URL.revokeObjectURL(last); };
  }, [open, native, login?.id]);
  // 连上了就自己关掉，并接着开始找
  useEffect(() => {
    if (!open) return;
    if (accounts.some((a) => a.state === 'ok' || a.loggedIn === true)) { onConnected?.(); }
  }, [open, accounts.length, accounts.map((a) => a.state).join(',')]);

  const start = async () => {
    setBusy(true);
    try { await post('/api/client/accounts', { action: 'add', platform: 'douyin' }); }
    catch (e) { toastError(e); } finally { setBusy(false); }
  };
  // 打开就自动拉起抖音登录页（以前要等客户手动点，客户端里那个按钮还是隐藏的，结果一直停在「正在打开抖音登录页…」）
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!open) { autoStarted.current = false; return; }
    if (autoStarted.current || login) return;
    if (accounts.some((a) => a.state === 'ok' || a.loggedIn === true)) return;
    autoStarted.current = true;
    start();
  }, [open, login?.id]);
  return (
    <ModalV open={open} onClose={onClose} title="连接你的抖音号" width={640}
      sub={<>只用来找同行爆款，<b style={{ color: '#fff' }}>不会帮你发视频</b>，也不会动你的作品、私信和粉丝。</>}>
      <div className="cd-row">
        <div className="cd-left">
          <div className="cd-stage" ref={stage}>
            {native ? <span className="muted sm">正在打开抖音登录页…</span>
              : src ? <img src={src} alt="抖音登录页" draggable={false} />
                : <div className="col" style={{ width: '100%', padding: 12 }}><Skeleton h={150} r={10} /><div className="muted xs" style={{ textAlign: 'center', marginTop: 6 }}>正在打开抖音登录页…</div></div>}
          </div>
          <div className="xs faint" style={{ textAlign: 'center', marginTop: 10 }}>二维码 2 分钟内有效 · <button type="button" className="link-btn" disabled={busy} onClick={start}>刷新</button></div>
        </div>
        <div className="grow">
          {[
            ['打开手机上的抖音 App', '用你平时找灵感的号就行，建议不是主力带货号'],
            ['点左上角「扫一扫」', '对准左边的二维码'],
            ['在手机上点「确认登录」', '扫完这个窗口会自己关掉，马上开始找'],
          ].map(([t, d], i) => (
            <div className="cd-step" key={t}>
              <span className="tag lav cd-no">{i + 1}</span>
              <div><b>{t}</b><div className="sm faint">{d}</div></div>
            </div>
          ))}
          <div className="cd-note"><ShieldCheck size={16} /><span>登录信息只存在这台电脑上，不上传。你可以随时在「设置 · 抖音账号」里退出或换号。</span></div>
          {!login && <div className="row" style={{ marginTop: 14 }}><Button size="sm" loading={busy} onClick={start}>{autoStarted.current ? '没弹出来？再试一次' : '开始连接'}</Button></div>}
        </div>
      </div>
    </ModalV>
  );
}
