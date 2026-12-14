// 全局状态：账号、客户端状态、通知、验证交互、SSE 事件分发。
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { get, post } from './api.js';

const Ctx = createContext(null);
export const useApp = () => useContext(Ctx);

export function AppProvider({ children }) {
  const [account, setAccount] = useState(undefined); // undefined=加载中, null=未登录
  const [client, setClient] = useState({ online: false, platforms: {} });
  const [meta, setMeta] = useState(null);
  const [notifications, setNotifications] = useState([]);
  const [interactions, setInteractions] = useState([]);
  const [toasts, setToasts] = useState([]);
  const [theme, setThemeState] = useState(() => document.documentElement.dataset.theme || 'dark');
  const listeners = useRef(new Set());
  // 客户端连接状态防闪烁：断开要持续 8 秒才显示「未连接」，连上立刻显示
  const offTimer = useRef(null);
  const setClientStable = useCallback((c) => {
    if (c?.online) { clearTimeout(offTimer.current); offTimer.current = null; setClient(c); return; }
    if (offTimer.current) return;
    offTimer.current = setTimeout(() => { offTimer.current = null; setClient(c); }, 8000);
  }, []);

  const recentToast = useRef({});
  const toast = useCallback((t) => {
    const id = Math.random().toString(36).slice(2);
    const item = typeof t === 'string' ? { kind: 'info', title: t } : { kind: 'info', ...t };
    // 同一条提示 2 秒内只弹一次（余额不足这类会被多处同时触发）
    const key = `${item.kind}|${item.title}|${item.body || ''}`;
    const now = Date.now();
    if (recentToast.current[key] && now - recentToast.current[key] < 2000) return;
    recentToast.current[key] = now;
    setToasts((x) => [...x.slice(-3), { id, ...item }]);
    setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), item.duration || 4200);
  }, []);
  const toastError = useCallback((e) => toast({ kind: 'error', title: e?.message || String(e) }), [toast]);

  const refreshMe = useCallback(async () => {
    try { const r = await get('/api/me'); setAccount(r.account); setClientStable(r.client); return r.account; } catch { setAccount(null); return null; }
  }, []);
  useEffect(() => { refreshMe(); get('/api/meta').then(setMeta).catch(() => {}); }, [refreshMe]);

  // SSE：断线自动重连
  useEffect(() => {
    if (!account) return;
    let es, retry = 0, closed = false;
    const open = () => {
      es = new EventSource('/api/events', { withCredentials: true });
      es.onopen = () => { retry = 0; };
      es.onmessage = (m) => {
        let ev; try { ev = JSON.parse(m.data); } catch { return; }
        if (ev.type === 'hello' || ev.type === 'client') setClientStable(ev.client);
        if (ev.type === 'credits') setAccount((a) => (a ? { ...a, credits: (a.credits || 0) + (ev.delta || 0) } : a));
        if (ev.type === 'notification') {
          setNotifications((x) => [ev.notification, ...x].slice(0, 50));
          if (['done', 'action', 'risk'].includes(ev.notification.kind)) {
            if (ev.notification.kind === 'done') window.dispatchEvent(new CustomEvent('lj:work-done', { detail: ev.notification }));
            toast({ kind: ev.notification.kind === 'risk' ? 'error' : ev.notification.kind === 'done' ? 'success' : 'info', title: ev.notification.title, body: ev.notification.body, duration: 6500 });
            if (document.hidden && 'Notification' in window && Notification.permission === 'granted') new Notification(ev.notification.title, { body: ev.notification.body, icon: '/logo.svg' });
          }
        }
        if (ev.type === 'interaction') setInteractions((x) => { const o = x.filter((i) => i.id !== ev.interaction.id); return ev.interaction.status === 'open' ? [...o, ev.interaction] : o.concat([{ ...ev.interaction, closing: true }]); });
        for (const l of listeners.current) l(ev);
      };
      es.onerror = () => { es.close(); if (closed) return; retry++; setTimeout(open, Math.min(15000, 1000 * 2 ** retry)); };
    };
    open();
    get('/api/notifications').then((r) => setNotifications(r.notifications)).catch(() => {});
    get('/api/interactions').then((r) => setInteractions(r.interactions)).catch(() => {});
    if ('Notification' in window && Notification.permission === 'default') setTimeout(() => Notification.requestPermission().catch(() => {}), 4000);
    return () => { closed = true; es?.close(); };
  }, [account?.id, toast]);

  const subscribe = useCallback((fn) => { listeners.current.add(fn); return () => listeners.current.delete(fn); }, []);
  const setTheme = (t) => { document.documentElement.dataset.theme = t; localStorage.setItem('lj-theme', t); setThemeState(t); };
  const logout = async () => { await post('/api/auth/logout').catch(() => {}); setAccount(null); };
  const dismissInteraction = (id) => setInteractions((x) => x.filter((i) => i.id !== id));

  const value = useMemo(() => ({ account, setAccount, refreshMe, client, setClient, meta, notifications, setNotifications, interactions, dismissInteraction, toasts, toast, toastError, subscribe, theme, setTheme, logout }),
    [account, refreshMe, client, meta, notifications, interactions, toasts, toast, toastError, subscribe, theme]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** 订阅项目相关事件并节流刷新；另外每 5 秒轮询兜底（漏收推送也不会卡住，补充说明 2 §8.1） */
export function useProjectLive(projectId, reload, { poll = 5000 } = {}) {
  const { subscribe } = useApp();
  useEffect(() => {
    if (!projectId || !poll) return;
    const t = setInterval(() => { if (!document.hidden) reload(); }, poll);
    return () => clearInterval(t);
  }, [projectId, reload, poll]);
  useEffect(() => {
    if (!projectId) return;
    let t = null;
    const kick = () => { clearTimeout(t); t = setTimeout(reload, 350); };
    const off = subscribe((ev) => {
      const pid = ev.projectId || ev.job?.projectId;
      if (pid === projectId && ['project', 'job', 'segment', 'script', 'find_progress', 'portrait', 'credits'].includes(ev.type)) kick();
      if (ev.type === 'portrait') kick();
    });
    return () => { off(); clearTimeout(t); };
  }, [projectId, reload, subscribe]);
}
