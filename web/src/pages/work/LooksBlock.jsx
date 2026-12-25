// 变装视频（2026-12-17）：原视频换了几套衣服，客户给每一套选穿哪件。
// 开头那套是变装前，和原视频穿得一样，不占你选的衣服（D104）；后面的按 @ 的顺序自动对好（这里可以改）；衣服不够就只做前几套（L.trim），少到看不出换装才停下来等这里选。
// 第一段开始做视频后锁住：再改某一套，只重做穿这一套的那几段（按视频重新扣积分，先问一下）。
import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Shirt } from 'lucide-react';
import Picker from '../../components/Picker.jsx';
import { get, put } from '../../lib/api.js';
import { useApp } from '../../lib/store.jsx';
import { AsyncButton, Button, Modal } from '../../components/ui.jsx';
import { rangeText } from '../../lib/format.js';

const PLAIN = '__plain';
const NEW = '__new';
const valOf = (b, suggest) => (b?.kind === 'plain' ? PLAIN : b?.kind === 'product' ? b.productId : suggest === 'plain' ? PLAIN : suggest || '');

export default function LooksBlock({ p, reload, bridge, finalizing, defaultOpen = null }) {
  const { toast, toastError } = useApp();
  const L = p.looks;
  const [open, setOpen] = useState(() => (defaultOpen == null ? !L?.locked : defaultOpen));
  const [draft, setDraft] = useState({});
  const [prods, setProds] = useState([]);
  const [ask, setAsk] = useState(null);
  const serverVals = useMemo(() => Object.fromEntries((L?.items || []).map((x) => [String(x.id), valOf(x.binding, x.suggest)])), [JSON.stringify(L?.items?.map((x) => [x.binding, x.suggest]))]);
  const loadProds = () => get('/api/mentions').then((r) => setProds(r.products || [])).catch(() => {});
  useEffect(() => { if (L) loadProds(); }, [!!L]);
  useEffect(() => { setDraft({}); }, [serverVals]);
  useEffect(() => { if (L?.waiting) setOpen(true); }, [L?.waiting]);
  if (!L) return null;

  const vals = { ...serverVals, ...draft };
  const changed = Object.keys(vals).filter((k) => vals[k] !== serverVals[k]);
  const missing = L.items.filter((x) => !vals[String(x.id)]);
  const chosen = Object.values(vals).filter((v) => v && v !== PLAIN);
  const sameAll = chosen.length > 1 && new Set(chosen).size === 1;
  const noneProduct = !chosen.length;
  const before = L.items[0]?.role === '变装前';
  const extra = before && L.confirmed && !L.trim ? L.have - L.need : 0;
  // 锁定后改了哪几套 → 要重做哪几段（只算已经开始做过的段）
  const redoSegs = (p.segments || []).filter((s) => (s.looks || []).some((x) => changed.includes(String(x.id))) && s.view.key !== 'todo');

  const pick = (id, v) => {
    if (v === NEW) {
      bridge.current?.open('product', (np) => { loadProds(); setDraft((d) => ({ ...d, [id]: np.id })); });
      return;
    }
    setDraft((d) => ({ ...d, [id]: v }));
  };
  const body = (keys) => ({ items: Object.fromEntries(keys.map((k) => [k, vals[k] === PLAIN ? { kind: 'plain' } : { kind: 'product', productId: vals[k] }])) });
  const save = async (redo = false) => {
    const keys = L.confirmed ? changed : Object.keys(vals);
    if (!keys.length) { setOpen(false); return; }
    try { await put(`/api/projects/${p.id}/looks`, { ...body(keys), ...(redo ? { redo: true } : {}) }); setAsk(null); setDraft({}); reload(); toast({ kind: 'success', title: redo ? `好的，穿这几套的 ${redoSegs.length} 段会重做` : '好了，按这个做' }); }
    catch (e) { toastError(e); }
  };
  const onSave = () => {
    if (missing.length) { toast({ kind: 'warning', title: `第 ${missing.map((x) => x.id).join('、')} 套还没选` }); return; }
    if (noneProduct) { toast({ kind: 'warning', title: '至少要有一套穿你的产品' }); return; }
    if (L.locked && redoSegs.length) { setAsk(redoSegs.length); return; }
    return save(L.locked);
  };
  const useOne = async () => {
    const id = chosen[0] || p.product?.productId || prods[0]?.id;
    if (!id) { bridge.current?.open('product', async (np) => { await put(`/api/projects/${p.id}/looks`, { allSame: np.id }); reload(); }); return; }
    try { await put(`/api/projects/${p.id}/looks`, { allSame: id }); reload(); } catch (e) { toastError(e); }
  };

  const status = L.waiting ? <span className="tag hard">等你选</span>
    : L.locked ? <span className="tag lav">已开始做</span>
      : L.source === 'auto' ? <span className="tag lav">已按你 @ 的顺序对好 · 可以改</span>
        : <span className="tag easy">已选好</span>;
  return (
    <div className={`${open ? 'sec looks' : 'sec-c'} ${L.waiting ? 'looks-wait' : ''}`} onClick={open ? undefined : () => setOpen(true)}>
      <div className="row" style={{ gap: 10 }}>
        <Shirt size={15} style={{ color: 'var(--lav)' }} />
        <b style={{ fontSize: 15 }}>{L.trim ? `原视频换了 ${L.trim.from} 套，只做前 ${L.trim.to} 套` : `这条视频换了 ${L.items.length} 套衣服`}</b>
        {status}
        <span className="more" onClick={(e) => { e.stopPropagation(); setOpen(!open); }}>{open ? '收起' : '展开'}{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
      </div>
      {open && <>
        <div className="xs faint" style={{ margin: '6px 0 10px' }}>
          {L.waiting ? `原视频要 ${L.need} 件，你选了 ${L.have} 件。给每一套选好穿哪件再继续；还没开始做视频，不会扣做视频的积分。`
            : L.locked ? '换某一套：在这里改了再保存，只重做穿这一套的那几段。'
              : '每一套穿哪件，开始做视频前都能改。'}
        </div>
        {before && <div className="xs faint" style={{ marginBottom: 10 }}>开头那套和原视频穿得一样，从第一次转场开始换成你选的衣服。{extra > 0 ? `这条后面只换 ${L.need} 套，你选的 ${L.have} 件里最后 ${extra} 件没用上。` : ''}</div>}
        {L.trim && <div className="xs faint" style={{ marginBottom: 10 }}>{L.trim.capped ? `一条视频最多换 ${L.need} 套你的衣服` : '你选的衣服不够换完整条'}，所以只用原视频前 {L.trim.cutAt.toFixed(1)} 秒，后面的不做。{L.trim.capped ? '' : '想做更多套，多 @ 几件再做一条。'}</div>}
        <div className="looks-list">
          {L.items.map((x) => {
            const id = String(x.id);
            const v = vals[id] || '';
            const prod = prods.find((y) => y.id === v);
            return (
              <div key={id} className="looks-row">
                <div className="looks-thumb">{x.thumbUrl ? <img src={x.thumbUrl} alt="" referrerPolicy="no-referrer" /> : null}</div>
                <div className="looks-mid">
                  <div className="sm"><b>第 {x.id} 套</b>{x.role === '变装前' && <span className="tag grey" style={{ marginLeft: 6 }}>变装前</span>}</div>
                  <div className="xs faint tnum">{x.ranges.map(([a, b]) => rangeText(a, b)).join('、')}{x.approx ? '（大约）' : ''}</div>
                  <div className="xs faint ellipsis" title={x.desc}>原视频：{x.desc}</div>
                </div>
                <div className="looks-pick">
                  <Picker value={v} disabled={finalizing} placeholder="选一件" onChange={(nv) => pick(id, nv)}
                    options={[...prods.map((y) => ({ value: y.id, label: y.name, sub: '我的产品', thumb: y.thumb })),
                      ...(v && v !== PLAIN && !prod ? [{ value: v, label: x.binding?.name || '已选的产品', thumb: x.binding?.coverUrl }] : []),
                      x.role === '变装前' ? { value: PLAIN, label: '和原视频一样', sub: '第一次转场前先穿这套', icon: Shirt } : { value: PLAIN, label: '保持普通衣服', sub: '这一套不是要卖的', icon: Shirt }]}
                    actions={[{ value: NEW, label: '新加一个产品' }]} />
                </div>
              </div>
            );
          })}
        </div>
        {sameAll && <div className="xs" style={{ color: 'var(--gold)', marginTop: 8 }}>几套选的是同一件，成片看不出换装效果。</div>}
        <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 10 }}>
          {L.waiting && L.have > 0 && <AsyncButton size="sm" onClick={useOne}>全部用这一件做</AsyncButton>}
          {(!L.confirmed || changed.length > 0) && <AsyncButton size="sm" variant="primary" disabled={finalizing} onClick={onSave}>{L.waiting ? '选好了，继续做' : L.locked ? '保存' : '就按这个做'}</AsyncButton>}
        </div>
      </>}
      <Modal open={!!ask} onClose={() => setAsk(null)} title={`要重做穿这几套的 ${ask || 0} 段`} subtitle="已经做好的这几段会按新选的产品重新做，按视频重新扣积分；其他段不动。"
        footer={<><Button variant="ghost" onClick={() => { setAsk(null); setDraft({}); }}>先不改</Button><AsyncButton variant="primary" onClick={() => save(true)}>重做这几段</AsyncButton></>} />
    </div>
  );
}
