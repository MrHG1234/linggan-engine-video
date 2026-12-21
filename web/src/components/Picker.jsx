// 下拉选择（替代原生 <select>，2026-12-17）：深色玻璃面板、带缩略图和一行说明、「+ 新加」单独一组。
// 面板挂在 body 上（fixed 定位），不会被滚动容器裁掉；离底部太近就往上弹。支持 ↑↓ / Enter / Esc、点外面关闭。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Plus } from 'lucide-react';

/**
 * @param {{ value: string, onChange: (v: string) => void,
 *   options: { value: string, label: string, sub?: string, thumb?: string|null, icon?: any }[],
 *   actions?: { value: string, label: string, icon?: any }[], placeholder?: string, disabled?: boolean,
 *   width?: number, size?: 'sm'|'md', className?: string, showThumb?: boolean }} props
 */
export default function Picker({ value, onChange, options = [], actions = [], placeholder = '请选择', disabled = false, width = 230, popWidth = 0, size = 'md', className = '', showThumb = true }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const [hi, setHi] = useState(-1);
  const btn = useRef(null);
  const pop = useRef(null);
  const byKey = useRef(false); // 只有键盘上下选时才把高亮项滚进视野（鼠标移动不滚，否则面板一滚就乱跳）
  const all = [...options, ...actions];
  const cur = options.find((o) => o.value === value);

  /** 按下拉框现在的位置摆面板：下面放得下就往下，放不下且上面更宽敞就往上（往上时用 bottom 定位，不用先知道面板多高） */
  const place = () => {
    const r = btn.current?.getBoundingClientRect();
    if (!r) return;
    // 下拉框整个滚出屏幕了：收起（面板留在半空没意义）
    if (r.bottom < 0 || r.top > window.innerHeight) { setOpen(false); return; }
    const want = 12 + options.reduce((a, o) => a + (o.sub ? 52 : 42), 0) + actions.length * 42 + (actions.length ? 11 : 0);
    const below = window.innerHeight - r.bottom - 14;
    const above = r.top - 14;
    const up = want > below && above > below;
    const w = Math.max(r.width, popWidth || width);
    setPos({ left: Math.max(8, Math.min(r.left, window.innerWidth - w - 8)), width: w, up,
      ...(up ? { bottom: window.innerHeight - r.top + 6 } : { top: r.bottom + 6 }), maxHeight: Math.max(120, Math.min(want, up ? above : below, 440)) });
  };
  useLayoutEffect(() => { if (open) place(); }, [open, options.length, actions.length]);
  useEffect(() => {
    if (!open) return undefined;
    setHi(Math.max(0, all.findIndex((o) => o.value === value)));
    const away = (e) => { if (!pop.current?.contains(e.target) && !btn.current?.contains(e.target)) setOpen(false); };
    // 面板里面自己滚动不算；外面页面滚动 / 窗口变大小时，面板跟着下拉框走
    const onScroll = (e) => { if (pop.current && (e.target === pop.current || pop.current.contains(e.target))) return; place(); };
    document.addEventListener('mousedown', away);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    return () => { document.removeEventListener('mousedown', away); window.removeEventListener('resize', place); window.removeEventListener('scroll', onScroll, true); };
  }, [open]);
  useEffect(() => { if (byKey.current) pop.current?.querySelector('.pk-opt.hi')?.scrollIntoView({ block: 'nearest' }); byKey.current = false; }, [hi]);

  const choose = (v) => { setOpen(false); if (v !== value) onChange(v); btn.current?.focus(); };
  const onKey = (e) => {
    if (disabled) return;
    if (!open && ['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) { e.preventDefault(); setOpen(true); return; }
    if (!open) return;
    if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); byKey.current = true; setHi((i) => (i + 1) % all.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); byKey.current = true; setHi((i) => (i - 1 + all.length) % all.length); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (all[hi]) choose(all[hi].value); }
    else if (e.key === 'Tab') setOpen(false);
  };
  const thumb = (o) => {
    if (!showThumb) return null;
    if (o?.thumb) return <img className="pk-thumb" src={o.thumb} alt="" referrerPolicy="no-referrer" />;
    const Ico = o?.icon;
    return Ico ? <span className="pk-thumb pk-ico"><Ico size={14} /></span> : <span className="pk-thumb pk-empty" />;
  };

  return (
    <>
      <button ref={btn} type="button" className={`pk-btn pk-${size} ${open ? 'on' : ''} ${cur ? '' : 'ph'} ${className}`} style={{ width }} disabled={disabled}
        aria-haspopup="listbox" aria-expanded={open} onClick={() => !disabled && setOpen((o) => !o)} onKeyDown={onKey}>
        {cur && thumb(cur)}
        <span className="pk-label">{cur ? cur.label : placeholder}</span>
        <ChevronDown size={14} className="pk-caret" />
      </button>
      {open && pos && createPortal(
        <div ref={pop} className={`pk-pop ${pos.up ? 'up' : ''}`} role="listbox" style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: pos.width, maxHeight: pos.maxHeight }} onKeyDown={onKey}>
          {options.map((o, i) => (
            <div key={o.value || '__empty'} role="option" aria-selected={o.value === value} className={`pk-opt ${o.value === value ? 'sel' : ''} ${hi === i ? 'hi' : ''}`}
              onMouseEnter={() => setHi(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(o.value)}>
              {thumb(o)}
              <span className="pk-txt"><span className="pk-l">{o.label}</span>{o.sub && <span className="pk-s">{o.sub}</span>}</span>
              {o.value === value && <Check size={14} className="pk-check" />}
            </div>
          ))}
          {actions.length > 0 && <div className="pk-sep" />}
          {actions.map((a, j) => {
            const i = options.length + j;
            const Ico = a.icon || Plus;
            return (
              <div key={a.value} role="option" className={`pk-opt pk-act ${hi === i ? 'hi' : ''}`} onMouseEnter={() => setHi(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(a.value)}>
                <span className="pk-thumb pk-ico act"><Ico size={14} /></span><span className="pk-txt"><span className="pk-l">{a.label}</span></span>
              </div>
            );
          })}
        </div>, document.body)}
    </>
  );
}
