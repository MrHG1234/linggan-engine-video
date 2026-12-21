// 通用组件（B0）：Tag、Chip、Tabs、SegTabs、Banner、EmptyState、VideoCard、BackPill、ModalV、QrCode。
// 样式与《理想成品流程图》flow.css:313-400 一致；后面各批都用这一套，不再各写一套。
import { useEffect, useMemo } from 'react';
import { X, Play } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { qrMatrix } from '../lib/qr.js';

export function Tag({ tone = 'grey', children, style }) {
  return <span className={`tag ${tone}`} style={style}>{children}</span>;
}

export function Chip({ on = false, children, className = '', ...rest }) {
  return <button type="button" className={`chip ${on ? 'on' : ''} ${className}`} {...rest}>{children}</button>;
}

/** 页签（素材库五个页签这种胶囊页签）；tabs: [{ key, label, n }] */
export function Tabs({ tabs, value, onChange, className = '' }) {
  return (
    <div className={`tabs ${className}`} role="tablist">
      {tabs.map((t) => (
        <button key={t.key} role="tab" aria-selected={t.key === value} className={t.key === value ? 'on' : ''} onClick={() => onChange(t.key)}>
          {t.label}{t.n != null && <em className="n">{t.n}</em>}
        </button>
      ))}
    </div>
  );
}

/** 「针对」分段选择器：整条 / 文案 / 配音 / 第 n 段 ▾ */
export function SegTabs({ options, value, onChange }) {
  return (
    <div className="seg-tabs" role="tablist">
      {options.map((o) => (
        <button key={o.value} role="tab" aria-selected={o.value === value} className={o.value === value ? 'on' : ''} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}

/** 横幅：gold（暂停 / 余额 / 需要验证）、red（断网等）、green（好了） */
export function Banner({ tone = 'gold', icon, title, children, actions, className = '' }) {
  return (
    <div className={`banner ${tone} ${className}`} role="status">
      {icon}
      <div className="grow banner-main">
        {title && <b className="banner-t">{title}</b>}
        {children && <span className="banner-tx">{children}</span>}
      </div>
      {actions && <div className="row gap-2">{actions}</div>}
    </div>
  );
}

/** 空状态 / 异常（26 屏八块共用）：图标方块 + 一句标题 + 一句说明 + 按钮 */
export function EmptyState({ icon, title, desc, actions, className = '' }) {
  return (
    <div className={`es ${className}`}>
      {icon && <div className="es-i">{icon}</div>}
      <b>{title}</b>
      {desc && <p>{desc}</p>}
      {actions && <div className="row gap-2 mt-4">{actions}</div>}
    </div>
  );
}

function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * 9:16 视频卡（找爆款 06 / 08、最近作品、分段卡共用外框）
 * props: cover, durationSec, likes, tag, tagTone, title, author, comments, collects,
 *        corner（左上角标，如「刚找到」）, pending（还没找到：闪光）, dim（半透明）, children（底部按钮区）
 */
export function VideoCard({ cover, durationSec, likes, tag, tagTone = 'easy', tagBelow = false, title, author, comments, collects, corner, pending, dim, onClick, onPlay, selected, children, className = '' }) {
  return (
    <div className={`vcard2k ${selected ? 'on' : ''} ${className}`} onClick={onClick}>
      <div className={`vf ${dim ? 'dim' : ''} ${pending ? 'pending' : ''}`}>
        {!pending && <span className="vf-nocover">{cover ? '封面暂时加载不出来' : '暂无封面'}</span>}
        {cover && !pending && <img src={cover} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
        {pending && <span className="shimmer" />}
        {corner && <span className="ov badge-tl">{corner}</span>}
        {tag && !tagBelow && <span className="ov badge-tr"><Tag tone={tagTone}>{tag}</Tag></span>}
        {!pending && onPlay && <button type="button" className="ov play" onClick={(e) => { e.stopPropagation(); onPlay(); }} aria-label="在站内播放原视频" title="在站内播放"><Play size={18} /></button>}
        {!pending && durationSec != null && <span className="ov dur">{fmtDur(durationSec)}</span>}
        {!pending && likes != null && <span className="ov likes">{likes}</span>}
      </div>
      {(title || author || children) && (
        <div className="vbody">
          {title && <div className="vtitle clamp-2">{title}</div>}
          {tagBelow && tag && <div className="row" style={{ gap: 8, alignItems: 'center' }}><Tag tone={tagTone}>{tag}</Tag>{author && <span className="xs faint ellipsis">{author}</span>}</div>}
          {(author || comments != null || collects != null) && (
            <div className="vmeta">
              {author && !tagBelow && <span className="ellipsis">{author}</span>}
              {comments != null && <span>评 {comments}</span>}
              {collects != null && <span>藏 {collects}</span>}
            </div>
          )}
          {children}
        </div>
      )}
    </div>
  );
}

/** 顶部返回胶囊 */
export function BackPill({ label = '返回', to }) {
  const nav = useNavigate();
  return <button type="button" className="back" onClick={() => nav(to || -1)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="15" height="15"><path d="M15 18l-6-6 6-6" /></svg>{label}</button>;
}

/** 流程图弹窗：居中、圆角 20、遮罩 rgba(6,6,10,.7)；children 自己排版，footer 传按钮 */
export function ModalV({ open, onClose, title, sub, children, footer, width = 460, dismissable = true }) {
  useEffect(() => {
    if (!open || !dismissable) return;
    const h = (e) => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [open, onClose, dismissable]);
  if (!open) return null;
  return (
    <div className="overlay" onMouseDown={(e) => { if (dismissable && e.target === e.currentTarget) onClose?.(); }}>
      <div className="modalv" role="dialog" aria-modal="true" style={{ width: `min(${width}px, 100%)` }}>
        {dismissable && <button className="modalv-x" onClick={onClose} aria-label="关闭"><X size={16} /></button>}
        {title && <div className="modalv-h">{title}</div>}
        {sub && <div className="modalv-sub">{sub}</div>}
        <div className="modalv-b">{children}</div>
        {footer && <div className="modalv-f">{footer}</div>}
      </div>
    </div>
  );
}

/** 二维码（真实可扫；无第三方依赖，见 lib/qr.js） */
export function QrCode({ text, size = 168, className = '', alt = '二维码' }) {
  const m = useMemo(() => { try { return qrMatrix(text || ''); } catch { return null; } }, [text]);
  if (!m) return <div className={`qr ${className}`} style={{ width: size, height: size }} aria-label={alt} data-text={text || ''} />;
  const n = m.length;
  return (
    <div className={`qr ${className}`} style={{ width: size, height: size }} aria-label={alt} data-text={text || ''}>
      <svg viewBox={`-2 -2 ${n + 4} ${n + 4}`} shapeRendering="crispEdges">
        {m.map((row, r) => row.map((on, c) => (on ? <rect key={`${r}-${c}`} x={c} y={r} width="1" height="1" fill="#111" /> : null)))}
      </svg>
    </div>
  );
}
