// 补充需求框（同图文版）：一句话 + 打 @ 选人物 / 产品 / 场景 / 文案 / 声音。
// 弹层分两栏（照《理想成品流程图》03 屏）：左五类带数量，右列表（缩略图 + 名字 + 副标题；已用在这句里的打勾），底部「+ 新加一个 X」。
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Package, UserRound, Mic, Plus, Check, Image as ImageIcon, FileText } from 'lucide-react';
import { get } from '../lib/api.js';

const TOKEN = /@\[([^\]\n]{1,40})\]\((product|person|voice|scene|script):([\w:.-]{1,80})\)/g;
/** 五类（顺序照流程图：人物 / 产品 / 场景 / 文案 / 声音） */
const KINDS = [
  { key: 'person', label: '人物', icon: UserRound, list: 'persons' },
  { key: 'product', label: '产品', icon: Package, list: 'products' },
  { key: 'scene', label: '场景', icon: ImageIcon, list: 'scenes' },
  { key: 'script', label: '文案', icon: FileText, list: 'scripts' },
  { key: 'voice', label: '声音', icon: Mic, list: 'voices' },
];

function chipEl(kind, id, name) {
  const el = document.createElement('span');
  el.className = `mention mention-${kind}`;
  el.contentEditable = 'false';
  el.dataset.kind = kind; el.dataset.id = id; el.dataset.name = name;
  el.textContent = `@${name}`;
  const x = document.createElement('i'); x.textContent = '×'; x.title = '删除'; x.className = 'mention-x';
  el.appendChild(x);
  return el;
}
function renderInto(root, value) {
  root.innerHTML = '';
  let last = 0;
  const v = String(value || '');
  for (const m of v.matchAll(TOKEN)) {
    if (m.index > last) root.appendChild(document.createTextNode(v.slice(last, m.index)));
    root.appendChild(chipEl(m[2], m[3], m[1]));
    root.appendChild(document.createTextNode(' '));
    last = m.index + m[0].length;
  }
  if (last < v.length) root.appendChild(document.createTextNode(v.slice(last)));
}
function serialize(root) {
  let out = '';
  const walk = (n) => {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) out += c.textContent;
      else if (c.dataset?.kind) out += `@[${c.dataset.name}](${c.dataset.kind}:${c.dataset.id})`;
      else if (c.nodeName === 'BR') out += '\n';
      else walk(c);
    }
  };
  walk(root);
  return out.replace(/ /g, ' ');
}

const EMPTY = { products: [], persons: [], voices: [], scenes: [], scripts: [] };

/**
 * props: value, onChange(raw), placeholder, onNew(kind, insert) —— 「+ 新加一个」时打开对应上传窗，建好后调用 insert({id,name})
 */
const Composer = forwardRef(function Composer({ value, onChange, placeholder = '想做什么样的？可以不填；打 @ 选产品', onNew, onSubmit, minRows = 3, autoFocus }, ref) {
  const root = useRef(null);
  const [pop, setPop] = useState(null); // { q, kind, x, y }
  const [items, setItems] = useState(EMPTY);
  const [active, setActive] = useState(0);
  const lastValue = useRef(value);
  const atRange = useRef(null);

  useEffect(() => { if (root.current && value !== lastValue.current) { renderInto(root.current, value); lastValue.current = value; } }, [value]);
  useEffect(() => { if (root.current) { renderInto(root.current, value); if (autoFocus) root.current.focus(); } }, []);
  const emit = useCallback(() => { const v = serialize(root.current); lastValue.current = v; onChange?.(v); }, [onChange]);

  // 找到光标前的 "@xxx"
  const atQuery = () => {
    const sel = window.getSelection();
    if (!sel.rangeCount || !root.current.contains(sel.anchorNode) || sel.anchorNode.nodeType !== 3) return null;
    const text = sel.anchorNode.textContent.slice(0, sel.anchorOffset);
    const m = text.match(/@([^\s@]{0,20})$/);
    if (!m) return null;
    const r = document.createRange();
    r.setStart(sel.anchorNode, sel.anchorOffset - m[0].length);
    r.setEnd(sel.anchorNode, sel.anchorOffset);
    return { q: m[1], range: r };
  };
  const refreshPop = () => {
    const a = atQuery();
    if (!a) { setPop(null); return; }
    atRange.current = a.range;
    const rect = a.range.getBoundingClientRect(), box = root.current.getBoundingClientRect();
    setPop((p) => ({ q: a.q, kind: p?.kind || 'product', x: Math.max(0, rect.left - box.left), y: rect.bottom - box.top + 6 }));
  };
  useEffect(() => {
    if (!pop) return;
    let alive = true;
    const t = setTimeout(() => get(`/api/mentions?q=${encodeURIComponent(pop.q)}`).then((r) => alive && setItems({ ...EMPTY, ...r })).catch(() => {}), 120);
    return () => { alive = false; clearTimeout(t); };
  }, [pop?.q, !!pop]);
  useEffect(() => setActive(0), [pop?.kind, pop?.q]);
  // 点弹层以外的地方就收起来（连续多选时点完里面不会关）
  useEffect(() => {
    if (!pop) return;
    const h = (e) => {
      if (root.current?.contains(e.target)) return;
      if (e.target?.closest?.('.atpop')) return;
      setPop(null);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [!!pop]);

  /** keep=true：鼠标点选时插入但不关弹层，停在插入点后面，方便接着点下一项 */
  const insert = useCallback((kind, it, { keep = false } = {}) => {
    const rootEl = root.current;
    if (!rootEl) return;
    // 已经选过的再点就不重复插（列表里保持打勾）
    if (keep && [...rootEl.querySelectorAll('.mention')].some((e) => e.dataset.kind === kind && e.dataset.id === String(it.id))) return;
    const el = chipEl(kind, it.id, it.name);
    const r = atRange.current;
    const sel = window.getSelection();
    if (r && rootEl.contains(r.startContainer)) { r.deleteContents(); r.insertNode(el); }
    else if (sel?.rangeCount && rootEl.contains(sel.getRangeAt(0).startContainer)) { const cr = sel.getRangeAt(0); cr.deleteContents(); cr.insertNode(el); }
    else rootEl.appendChild(el);
    const sp = document.createTextNode(' ');
    el.after(sp);
    const nr = document.createRange(); nr.setStartAfter(sp); nr.collapse(true);
    if (sel) { sel.removeAllRanges(); sel.addRange(nr); }
    atRange.current = null;
    emit();
    if (!keep) { setPop(null); return; }
    let x = null; let y = null;
    try {
      const rr = nr.getBoundingClientRect(); const box = rootEl.getBoundingClientRect();
      if (rr && (rr.left || rr.top || rr.bottom)) { x = Math.max(0, rr.left - box.left); y = rr.bottom - box.top + 6; }
    } catch (_) {}
    setPop((p) => (p ? { q: '', kind, x: x == null ? p.x : x, y: y == null ? p.y + 34 : y } : null));
  }, [emit]);
  useImperativeHandle(ref, () => ({ insert: (kind, it) => insert(kind, it), focus: () => root.current?.focus(), clear: () => { root.current.innerHTML = ''; emit(); } }), [insert, emit]);

  const kind = KINDS.find((k) => k.key === (pop?.kind || 'product')) || KINDS[1];
  const list = pop ? items[kind.list] || [] : [];
  const usedIds = pop && root.current ? [...root.current.querySelectorAll('.mention')].map((e) => `${e.dataset.kind}:${e.dataset.id}`) : [];
  const subOf = (it) => it.sub || (kind.key === 'voice' ? (it.kind === 'system' ? '系统' : '我的声音') : kind.key === 'person' ? (it.verified ? '已认证' : '可以用') : '');
  return (
    <div className="composer">
      <div ref={root} className="composer-input" contentEditable suppressContentEditableWarning role="textbox" aria-multiline="true" data-placeholder={placeholder} style={{ minHeight: minRows * 26 }}
        onInput={() => { emit(); refreshPop(); }}
        onKeyUp={(e) => { if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Tab'].includes(e.key)) refreshPop(); }}
        onClick={(e) => { if (e.target.classList.contains('mention-x')) { e.target.parentElement.remove(); emit(); } else refreshPop(); }}
        onPaste={(e) => { e.preventDefault(); document.execCommand('insertText', false, e.clipboardData.getData('text/plain')); }}
        onKeyDown={(e) => {
          if (pop) {
            if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(list.length, a + 1)); return; }
            if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); return; }
            if (e.key === 'Tab') { e.preventDefault(); const i = KINDS.indexOf(kind); setPop({ ...pop, kind: KINDS[(i + 1) % KINDS.length].key }); return; }
            if (e.key === 'Escape') { setPop(null); return; }
            if (e.key === 'Enter') { e.preventDefault(); if (active < list.length) insert(kind.key, list[active]); else onNew?.(kind.key, (it) => insert(kind.key, it)); return; }
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onSubmit?.(); }
        }} />
      {pop && (
        <div className="atpop" style={{ left: Math.max(0, Math.min(pop.x, 380)), top: pop.y }} onMouseDown={(e) => e.preventDefault()}>
          <div className="atcats">
            {KINDS.map((k) => (
              <button type="button" key={k.key} className={`atc ${k.key === kind.key ? 'on' : ''}`} onClick={() => setPop({ ...pop, kind: k.key })}>
                <k.icon size={15} /><span className="atc-l">{k.label}</span><span className="atc-n">{(items[k.list] || []).length}</span>
              </button>
            ))}
          </div>
          <div className="atlist">
            {list.length ? list.slice(0, 40).map((it, i) => (
              <button type="button" key={it.id} className={`ati ${i === active ? 'hover' : ''}`} onMouseEnter={() => setActive(i)} onClick={() => insert(kind.key, it, { keep: true })}>
                {it.thumb ? <img className="ati-th" src={it.thumb} alt="" referrerPolicy="no-referrer" /> : <span className="ati-ph"><kind.icon size={15} /></span>}
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="ellipsis">{it.name}</div>
                  {subOf(it) && <div className="xs faint">{usedIds.includes(`${kind.key}:${it.id}`) ? '已用在这句里' : subOf(it)}</div>}
                </div>
                {usedIds.includes(`${kind.key}:${it.id}`) && <Check size={15} style={{ color: 'var(--green)' }} />}
              </button>
            )) : <div className="xs faint" style={{ padding: '10px 12px' }}>{pop.q ? `没有叫「${pop.q}」的${kind.label}` : `还没有${kind.label}`}</div>}
            {onNew && kind.key !== 'script' && (
              <button type="button" className={`ati add ${active === list.length ? 'hover' : ''}`} onClick={() => onNew(kind.key, (it) => insert(kind.key, it))}><Plus size={15} />新加一个{kind.label === '声音' ? '声音' : kind.label}</button>
            )}
          </div>
        </div>
      )}
    </div>
  );
});
export default Composer;

/** 把带 @ 标记的原文变成纯展示文字 */
export const briefText = (raw) => String(raw || '').replace(TOKEN, '@$1');
/** 原文里用了哪些 @（给「用了你的文案」这类标记用） */
export const mentionsOf = (raw) => [...String(raw || '').matchAll(TOKEN)].map((m) => ({ kind: m[2], id: m[3], name: m[1] }));
