import { useEffect, useRef, useState } from 'react';
import { X, CheckCircle2, AlertCircle, Info, AlertTriangle, UploadCloud, Inbox, RotateCw } from 'lucide-react';
import { useApp } from '../lib/store.jsx';

export function Button({ variant = '', size = '', loading = false, icon: Icon, children, className = '', ...rest }) {
  return (
    <button className={`btn ${variant} ${size} ${!children ? 'icon' : ''} ${className}`} disabled={loading || rest.disabled} {...rest}>
      {loading ? <span className="spinner" /> : Icon ? <Icon /> : null}
      {children}
    </button>
  );
}

/** 点击后自动处理 loading 与报错 */
export function AsyncButton({ onClick, children, ...rest }) {
  const [busy, setBusy] = useState(false);
  const { toastError } = useApp();
  return <Button {...rest} loading={busy} onClick={async (e) => { setBusy(true); try { await onClick?.(e); } catch (err) { toastError(err); } finally { setBusy(false); } }}>{children}</Button>;
}

export function Field({ label, hint, error, children }) {
  return <div className="field">{label && <label>{label}</label>}{children}{error ? <div className="err">{error}</div> : hint ? <div className="hint">{hint}</div> : null}</div>;
}

export function Badge({ tone = '', dot = false, live = false, children }) {
  return <span className={`badge ${tone}`}>{dot && <i className={`dot ${live ? 'live' : ''}`} />}{children}</span>;
}

export function Progress({ value, indeterminate }) {
  return <div className={`progress ${indeterminate ? 'indeterminate' : ''}`}><i style={{ width: `${Math.round((value || 0) * 100)}%` }} /></div>;
}

export function Skeleton({ w = '100%', h = 14, r, style }) { return <div className="skeleton" style={{ width: w, height: h, borderRadius: r, ...style }} />; }

export function Empty({ icon: Icon = Inbox, title, desc, action }) {
  return <div className="empty anim-rise"><div className="icon-wrap"><Icon /></div><div className="title">{title}</div>{desc && <div className="desc">{desc}</div>}{action && <div className="mt-2">{action}</div>}</div>;
}

export function ErrorState({ error, onRetry }) {
  return <Empty icon={AlertCircle} title="加载失败" desc={error?.message || String(error)} action={onRetry && <Button icon={RotateCw} onClick={onRetry}>重试</Button>} />;
}

export function Alert({ tone = 'info', title, children, icon, action }) {
  const I = icon || { warning: AlertTriangle, danger: AlertCircle, info: Info, brand: Info, success: CheckCircle2 }[tone] || Info;
  return <div className={`alert ${tone}`}><I /><div className="grow">{title && <div className="alert-title">{title}</div>}{children}</div>{action}</div>;
}

export function Modal({ open, onClose, title, subtitle, children, footer, wide, dismissable = true }) {
  useEffect(() => {
    if (!open || !dismissable) return;
    const h = (e) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [open, onClose, dismissable]);
  if (!open) return null;
  return (
    <div className="overlay" onMouseDown={(e) => { if (dismissable && e.target === e.currentTarget) onClose?.(); }}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true">
        <div className="modal-head"><div className="grow"><div className="h3">{title}</div>{subtitle && <div className="muted small mt-2">{subtitle}</div>}</div>{dismissable && <Button variant="ghost" size="sm" icon={X} onClick={onClose} aria-label="关闭" />}</div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function Drawer({ open, onClose, title, children, actions }) {
  useEffect(() => { if (!open) return; const h = (e) => e.key === 'Escape' && onClose?.(); window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [open, onClose]);
  if (!open) return null;
  return (<><div className="drawer-overlay" onClick={onClose} /><aside className="drawer"><div className="drawer-head"><div className="h4 grow">{title}</div>{actions}<Button variant="ghost" size="sm" icon={X} onClick={onClose} aria-label="关闭" /></div><div className="drawer-body">{children}</div></aside></>);
}

export function Toasts() {
  const { toasts } = useApp();
  return <div className="toasts">{toasts.map((t) => { const I = t.kind === 'success' ? CheckCircle2 : t.kind === 'error' ? AlertCircle : Info; return <div key={t.id} className={`toast ${t.kind}`}><I /><div className="grow"><div className="t-title">{t.title}</div>{t.body && <div className="muted">{t.body}</div>}</div></div>; })}</div>;
}

export function Segmented({ value, onChange, options }) {
  return <div className="segmented">{options.map((o) => <button key={o.value} className={value === o.value ? 'on' : ''} onClick={() => onChange(o.value)} type="button">{o.label}</button>)}</div>;
}

export function Dropzone({ onFiles, accept = 'image/*', multiple = true, title = '拖入图片，或点击选择', hint }) {
  const ref = useRef();
  const [over, setOver] = useState(false);
  return (
    <div className={`dropzone ${over ? 'over' : ''}`} onClick={() => ref.current.click()} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); const fs = [...e.dataTransfer.files]; if (fs.length) onFiles(fs); }}>
      <UploadCloud /><div style={{ fontWeight: 500 }}>{title}</div>{hint && <div className="xs subtle">{hint}</div>}
      <input ref={ref} type="file" accept={accept} multiple={multiple} hidden onChange={(e) => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) onFiles(fs); }} />
    </div>
  );
}

export function useCountdown(until) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!until) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [until]);
  const left = Math.max(0, (until || 0) - now);
  const m = Math.floor(left / 60000), s = Math.floor((left % 60000) / 1000);
  return { left, text: left >= 3600e3 ? `${Math.floor(left / 3600e3)} 小时 ${Math.floor((left % 3600e3) / 60000)} 分` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` };
}

/** 环形倒计时 */
export function CountdownRing({ until, total, size = 132 }) {
  const { left, text } = useCountdown(until);
  const r = size / 2 - 8, c = 2 * Math.PI * r;
  const ratio = total ? Math.min(1, left / total) : 0;
  return (
    <div style={{ position: 'relative', width: size, height: size }}>
      <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
        <defs><linearGradient id="cdg" x1="0" x2="1"><stop offset="0" stopColor="#8B6CFF" /><stop offset="1" stopColor="#F472B6" /></linearGradient></defs>
        <circle cx={size / 2} cy={size / 2} r={r} stroke="var(--surface-3)" strokeWidth="6" fill="none" />
        <circle cx={size / 2} cy={size / 2} r={r} stroke="url(#cdg)" strokeWidth="6" fill="none" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - ratio)} style={{ transition: 'stroke-dashoffset 1s linear' }} />
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', textAlign: 'center' }}>
        <div><div className="mono" style={{ fontSize: 24, fontWeight: 700 }}>{text}</div><div className="xs subtle">后自动继续</div></div>
      </div>
    </div>
  );
}

export function Stat({ k, v, sub }) { return <div className="stat"><div className="k">{k}</div><div className="v">{v}</div>{sub && <div className="xs muted">{sub}</div>}</div>; }
