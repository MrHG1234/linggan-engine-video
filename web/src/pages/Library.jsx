// 素材库（10 / 13 / 14 屏）：五个页签 产品 / 人物 / 场景 / 文案 / 声音，各带数量。
// 产品、人物沿用原上传窗；场景上传后自动排识别（扣积分，明细「识别场景」）；文案是口播稿库，@文案 用。
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Package, UserRound, Image as ImageIcon, FileText, Mic, Plus, Trash2, Sparkles, Upload, Check } from 'lucide-react';
import { get, post, patch, del, upload } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { Button, AsyncButton, Empty, Skeleton } from '../components/ui.jsx';
import { Tabs, ModalV, Tag } from '../components/kit.jsx';
import { ProductModal, PersonModal } from '../components/AssetModals.jsx';
import LowCreditModal from '../components/LowCreditModal.jsx';
import VerifyPortraitModal, { verifyInfo, useVerifyAction } from '../components/VerifyPortraitModal.jsx';

const TAB_KEY = { product: 'product', person: 'person', scene: 'scene', script: 'script', voice: 'voice' };

function Card({ children, onClick, className = '' }) {
  return <div className={`lib-card ${className}`} onClick={onClick}>{children}</div>;
}

function AddCard({ icon: I, label, hint, onClick }) {
  return (
    <button type="button" className="lib-add" onClick={onClick}>
      <span className="lib-add-i"><I size={20} /></span>
      <b>{label}</b>
      {hint && <span className="xs faint">{hint}</span>}
    </button>
  );
}

export default function Library() {
  const { toast, toastError, subscribe, account } = useApp();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const tab = TAB_KEY[sp.get('tab')] || 'product';
  const [data, setData] = useState({ products: null, persons: null, scenes: null, scripts: null, voices: null });
  const [pm, setPm] = useState(false);      // 产品上传
  const [per, setPer] = useState(false);    // 人物上传
  const [sc, setSc] = useState(false);      // 文案新增
  const [form, setForm] = useState({ name: '', text: '' });
  const file = useRef(null);
  const [rights, setRights] = useState(false);
  const [editP, setEditP] = useState(null);
  const [editPer, setEditPer] = useState(null);
  const [pay, setPay] = useState(false);
  const upScene = useRef(null);
  const load = useCallback(() => {
    get('/api/products').then((r) => setData((d) => ({ ...d, products: r.products }))).catch(() => {});
    get('/api/portraits').then((r) => setData((d) => ({ ...d, persons: r.portraits }))).catch(() => {});
    get('/api/scenes').then((r) => setData((d) => ({ ...d, scenes: r.scenes }))).catch(() => {});
    get('/api/scripts').then((r) => setData((d) => ({ ...d, scripts: r.scripts }))).catch(() => {});
    get('/api/mentions?q=').then((r) => setData((d) => ({ ...d, voices: r.voices }))).catch(() => {});
  }, []);
  useEffect(() => { load(); }, [load]);
  const { ver, setVer, act } = useVerifyAction(load);
  // 识别结果 / 素材变动：服务端会推 asset 事件，收到就刷新（P0-9）
  useEffect(() => subscribe((ev) => { if (['asset', 'project'].includes(ev.type)) load(); }), [subscribe, load]);
  useEffect(() => { const busy = data.scenes?.some((x) => x.recognizing) || data.products?.some((x) => x.recognizing); if (!busy) return; const t = setTimeout(load, 2000); return () => clearTimeout(t); }, [data.scenes, data.products, load]);
  const go = (k) => setSp({ tab: k });
  const onScene = async (f) => {
    if (!f) return;
    if (!rights) { toast({ kind: 'warning', title: '先勾选上面的授权，再上传' }); return; }
    try {
      const r = await upload([f], { kind: 'scene', rights: true });
      const id = r.assets?.[0]?.id;
      toast({ kind: 'success', title: '场景已上传' });
      if (id) {
        try { await post(`/api/scenes/${id}/recognize`); toast({ kind: 'success', title: '正在认这张图' }); }
        catch (e) { if (/余额|积分/.test(e.message || '')) { setPay(true); toast({ kind: 'warning', title: '积分不够，充值后会自动认' }); } else toastError(e); }
      }
      load();
    } catch (e) { toastError(e); }
  };
  const recognizeProduct = async (id) => {
    try { await post(`/api/products/${id}/recognize`); toast({ kind: 'success', title: 'AI 正在认产品图' }); setTimeout(load, 2500); }
    catch (e) { if (/余额|积分/.test(e.message || '')) setPay(true); else if (!/还没|没有图/.test(e.message || '')) toastError(e); }
  };
  const counts = { product: data.products?.length || 0, person: data.persons?.length || 0, scene: data.scenes?.length || 0, script: data.scripts?.length || 0, voice: data.voices?.length || 0 };
  const tabs = [
    { key: 'product', label: '产品', n: counts.product }, { key: 'person', label: '人物', n: counts.person },
    { key: 'scene', label: '场景', n: counts.scene }, { key: 'script', label: '文案', n: counts.script }, { key: 'voice', label: '声音', n: counts.voice },
  ];
  return (
    <div className="lib">
      <div className="row" style={{ gap: 12, alignItems: 'center' }}>
        <div className="h2" style={{ fontSize: 24 }}>素材库</div>
        <Tabs tabs={tabs} value={tab} onChange={go} />
        <span className="xs faint" style={{ marginLeft: 'auto' }}>这里的东西在首页打 @ 就能用进句子</span>
      </div>

      <label className="lib-rights">
        <input type="checkbox" checked={rights} onChange={(e) => setRights(e.target.checked)} />
        <span>我确认这些素材是我本人的，或已获得授权{rights ? '' : '（勾选后才能上传产品 / 人物 / 场景）'}</span>
      </label>

      {tab === 'product' && (!data.products ? <Skeleton h={160} /> : (
        <div className="lib-grid">
          <AddCard icon={Upload} label="上传产品图" hint="1~8 张，越清楚越好" onClick={() => setPm(true)} />
          {data.products.map((p) => (
            <Card key={p.id}>
              <button type="button" className="lib-th lib-th-btn" onClick={() => nav(`/library/products/${p.id}`)}>
                {p.images?.[0] ? <img src={p.images[0].url} alt="" /> : <Package size={20} />}
              </button>
              <div className="lib-n ellipsis">{p.name}</div>
              <div className="xs faint clamp-2">{p.sellingPoint || '还没写卖点'}</div>
              <div className="row xs faint" style={{ marginTop: 4, gap: 6 }}>
                <Tag tone="grey">{p.images?.length || 0} 张图</Tag>
                {p.recognizing ? <Tag tone="lav">AI 识别中…</Tag>
                  : p.category ? <Tag tone="easy">刚识别好 · {p.category}</Tag>
                    : p.recognizeError ? <Tag tone="hard">没认出来，可重试</Tag> : null}
                {p.filledAt && <Tag tone="easy">已补充</Tag>}
              </div>
              <div className="lib-acts">
                <Button size="sm" variant="ghost" onClick={() => nav(`/library/products/${p.id}`)}>补几句</Button>
                <Button size="sm" variant="ghost" onClick={() => setEditP(p)}>编辑</Button>
                <Button size="sm" variant="ghost" onClick={async () => { if (!window.confirm(`删掉「${p.name}」？已经做过的作品不受影响。`)) return; await del(`/api/products/${p.id}`); toast({ kind: 'success', title: '已删除' }); load(); }}>删除</Button>
              </div>
            </Card>
          ))}
          {!data.products.length && <div className="lib-empty"><b>还没有产品</b><div className="xs faint" style={{ margin: '6px 0 10px' }}>传几张产品图，起个名字，做视频时打 @ 就能用。</div><Button variant="primary" onClick={() => setPm(true)}>上传一个产品</Button></div>}
        </div>
      ))}

      {tab === 'person' && (!data.persons ? <Skeleton h={160} /> : (
        <>
        <div className="lib-four">
          <section className="lib-block">
            <div className="lib-block-h"><b>人物</b><Button size="sm" variant="ghost" onClick={() => setPer(true)}>新加人物</Button></div>
            <div className="lib-block-b">
              {data.persons.slice(0, 4).map((x) => (
                <div key={x.id} className="lib-mini">
                  <div className="lib-mini-img">{x.images?.[0] ? <img src={x.images[0].url} alt="" /> : <UserRound size={16} />}{x.verified && <span className="lib-mini-ok">已认证</span>}</div>
                  <span className="xs ellipsis">{x.name}</span>
                </div>
              ))}
              <button type="button" className="lib-mini lib-mini-add" onClick={() => setPer(true)}><Plus size={16} /><span className="xs">新加</span></button>
            </div>
          </section>
          <section className="lib-block">
            <div className="lib-block-h"><b>声音</b><span className="xs faint">{data.voices?.length || 0} 个</span></div>
            <div className="lib-block-b col">
              {(data.voices || []).slice(0, 3).map((v) => (
                <div key={v.id} className="row" style={{ gap: 8 }}><span className="avatar" style={{ width: 26, height: 26, fontSize: 11 }}>{(v.name || '声')[0]}</span><span className="grow sm ellipsis">{v.name}</span>
                  {v.sampleUrl && <Button size="sm" variant="ghost" onClick={() => new Audio(v.sampleUrl).play().catch(() => {})}>试听</Button>}</div>
              ))}
              <div className="xs faint">「用我自己的声音」即将开放</div>
            </div>
          </section>
          <section className="lib-block">
            <div className="lib-block-h"><b>场景</b><Button size="sm" variant="ghost" onClick={() => upScene.current?.click()}>加场景</Button></div>
            <div className="lib-block-b">
              {(data.scenes || []).slice(0, 4).map((x) => (
                <div key={x.id} className="lib-mini"><div className="lib-mini-img">{x.url ? <img src={x.url} alt="" /> : <ImageIcon size={16} />}</div><span className="xs ellipsis">{x.name}</span></div>
              ))}
              <button type="button" className="lib-mini lib-mini-add" onClick={() => upScene.current?.click()}><Plus size={16} /><span className="xs">加场景</span></button>
            </div>
          </section>
          <section className="lib-block">
            <div className="lib-block-h"><b>文案</b><Button size="sm" variant="ghost" onClick={() => { setForm({ name: '', text: '' }); setSc(true); }}>新增</Button></div>
            <div className="lib-block-b col">
              {(data.scripts || []).slice(0, 3).map((x) => <div key={x.id} className="row" style={{ gap: 8 }}><FileText size={13} className="faint" /><span className="grow sm ellipsis">{x.name}</span></div>)}
              {!data.scripts?.length && <div className="xs faint">还没有文案</div>}
            </div>
          </section>
        </div>
        <div className="lib-grid">
          <AddCard icon={UserRound} label="加一个人物" hint="自拍视频 → 本人认证 → 定制声音" onClick={() => setPer(true)} />
          {data.persons.map((x) => { const vi = verifyInfo(x); return (
            <Card key={x.id}>
              <div className="lib-th">{x.images?.[0] ? <img src={x.images[0].url} alt="" /> : <UserRound size={20} />}</div>
              <div className="lib-n ellipsis">{x.name}</div>
              <div className="row xs" style={{ gap: 6, marginTop: 2 }}>
                {vi.ok ? <Tag tone="easy"><Check size={11} />已认证</Tag> : <Tag tone={vi.tone}>{vi.tag}</Tag>}
                {x.voiceStatus === 'ready' && <Tag tone="lav">有定制声音</Tag>}
              </div>
              {vi.error && <div className="xs" style={{ color: 'var(--gold)', marginTop: 4, lineHeight: 1.6 }}>{vi.error}</div>}
              <div className="lib-acts">
                {vi.action && <AsyncButton size="sm" onClick={async () => { try { await act(x); } catch (e) { toastError(e); } }}>{vi.label}</AsyncButton>}
                <Button size="sm" variant="ghost" onClick={() => setEditPer(x)}>编辑</Button>
                <Button size="sm" variant="ghost" onClick={async () => { if (!window.confirm(`删掉「${x.name}」？已经做过的作品不受影响。`)) return; await del(`/api/portraits/${x.id}`); toast({ kind: 'success', title: '已删除' }); load(); }}>删除</Button>
              </div>
            </Card>
          ); })}
          {!data.persons.length && <div className="lib-empty">还没有人物：加一个，做视频时换成他出镜。</div>}
        </div>
        </>
      ))}

      {tab === 'scene' && (!data.scenes ? <Skeleton h={160} /> : (
        <div className="lib-grid">
          <AddCard icon={ImageIcon} label="上传场景图" hint="卧室、餐桌、门店都行" onClick={() => upScene.current?.click()} />
          {data.scenes.map((s) => (
            <Card key={s.id}>
              <div className="lib-th lib-th-wide">{s.url ? <img src={s.url} alt="" /> : <ImageIcon size={20} />}</div>
              <div className="lib-n ellipsis">{s.name}</div>
              <div className="xs faint clamp-2">{s.recognizing ? '正在认这张图…' : s.desc || (s.recognizeError === 'INSUFFICIENT_CREDITS' ? '积分不够，充值后会自动认' : '还没认：点右边按钮认一下')}</div>
              <div className="lib-acts">
                {!s.desc && !s.recognizing && <AsyncButton size="sm" icon={Sparkles}
                  onClick={async () => { try { await post(`/api/scenes/${s.id}/recognize`); toast({ kind: 'success', title: '正在认这张图' }); setTimeout(load, 2500); } catch (e) { if (/余额/.test(e.message || '')) setPay(true); else toastError(e); } }}>认一下</AsyncButton>}
                <Button size="sm" variant="ghost" onClick={async () => { if (!window.confirm('删掉这张场景图？@ 里也会一起消失。')) return; await del(`/api/scenes/${s.id}`); toast({ kind: 'success', title: '已删除' }); load(); }}>删除</Button>
              </div>
            </Card>
          ))}
          <input ref={upScene} type="file" accept="image/*" hidden onChange={(e) => onScene(e.target.files?.[0])} />
        </div>
      ))}

      {tab === 'script' && (!data.scripts ? <Skeleton h={160} /> : (
        <div className="lib-list">
          <button type="button" className="lib-add lib-add-row" onClick={() => { setForm({ name: '', text: '' }); setSc(true); }}>
            <span className="lib-add-i"><FileText size={18} /></span><b>新增一段口播文案</b><span className="xs faint">打 @文案 时按你的意思改，不照抄</span>
          </button>
          {data.scripts.map((s) => (
            <div key={s.id} className="lib-row">
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="lib-n ellipsis">{s.name}</div>
                <div className="xs faint clamp-2">{s.text}</div>
              </div>
              <Button size="sm" variant="ghost" icon={Trash2} onClick={async () => { if (!window.confirm('删掉这段文案？')) return; await del(`/api/scripts/${s.id}`); load(); }}>删除</Button>
            </div>
          ))}
          {!data.scripts.length && <div className="lib-empty">还没有文案：把你自己写的口播稿贴进来，做视频时打 @ 就能用。</div>}
        </div>
      ))}

      {tab === 'voice' && (!data.voices ? <Skeleton h={160} /> : (
        <div className="lib-list">
          {data.voices.map((v) => (
            <div key={v.id} className="lib-row">
              <span className="avatar" style={{ width: 34, height: 34 }}>{(v.name || '声')[0]}</span>
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="lib-n ellipsis">{v.name}</div>
                <div className="xs faint">{v.kind === 'system' ? '系统声音' : '用你的人物定制的'}</div>
              </div>
              {v.sampleUrl && <Button size="sm" variant="ghost" onClick={() => new Audio(v.sampleUrl).play().catch(() => {})}>试听</Button>}
            </div>
          ))}
          {!data.voices.length && <div className="lib-empty">声音在「人物」里做：上传自拍视频和声音样本，认证好就能用。</div>}
        </div>
      ))}

      <ProductModal open={pm} onClose={() => setPm(false)} onSaved={async (prod) => { setPm(false); load(); if (prod?.id) await recognizeProduct(prod.id); }} />
      <ProductModal open={!!editP} product={editP} onClose={() => setEditP(null)} onSaved={() => { setEditP(null); load(); }} />
      <PersonModal open={per} onClose={() => setPer(false)} onSaved={() => { setPer(false); load(); }} onVerify={setVer} />
      <VerifyPortraitModal portrait={ver} onClose={() => setVer(null)} onChanged={load} />
      <PersonModal open={!!editPer} person={editPer} onClose={() => setEditPer(null)} onSaved={() => { setEditPer(null); load(); }} />
      <LowCreditModal open={pay} onClose={() => setPay(false)} credits={null} onRecharge={() => setPay(false)} />
      <ModalV open={sc} onClose={() => setSc(false)} title="新增口播文案" sub="这里只是备着；做视频时打 @文案 才会用到，句子仍按原片节奏改。"
        footer={<AsyncButton variant="primary" disabled={!form.text.trim()} onClick={async () => {
          try { await post('/api/scripts', form); setSc(false); setForm({ name: '', text: '' }); load(); } catch (e) { toastError(e); }
        }}>存起来</AsyncButton>}>
        <input className="login-in" placeholder="起个名字（例如：我的开场白）" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <textarea className="login-in" style={{ height: 140, marginTop: 8, padding: '10px 12px', resize: 'vertical' }} placeholder="把你的口播稿贴进来" value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })} />
      </ModalV>
    </div>
  );
}
