// 11 / 12 产品引导：左边产品图 + 「AI 认出来的」；右边按品类问三件事（质感 / 卖点 / 不能变的地方），点标签快速填。
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ChevronLeft, Sparkles, Check } from 'lucide-react';
import { get, patch } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { Button, AsyncButton, Skeleton } from '../components/ui.jsx';

const TAGS = {
  粉底液: [['texture', ['奶油质地', '轻薄水润', '半哑光', '上脸不假白', '一泵够全脸']], ['sellingPoint', ['持妆 8 小时', '不卡粉', '黄皮可用', '遮瑕够', '控油']], ['immutable', ['瓶身是磨砂玻璃', '泵头按压', '金色瓶盖', 'logo 位置']]],
  口红: [['texture', ['丝绒', '水光', '哑光', '不拔干']], ['sellingPoint', ['显白', '不沾杯', '日常色', '素颜能涂']], ['immutable', ['方管', '黑金配色', '膏体切面']]],
  香薰蜡烛: [['texture', ['大豆蜡', '木芯', '磨砂杯', '棉芯']], ['sellingPoint', ['扩香持久', '不呛', '助眠', '送礼好看']], ['immutable', ['玻璃杯形状', '木盖', '标签位置']]],
  床品: [['texture', ['天丝', '纯棉', '水洗棉', '凉感']], ['sellingPoint', ['不起球', '不掉色', '贴身不闷', '四季可用']], ['immutable', ['四件套件数', '包边工艺', '品牌织标']]],
  和田玉手镯: [['texture', ['油润', '细糯', '通透', '天然纹理']], ['sellingPoint', ['显白', '衬肤色', '日常能戴', '有收藏感']], ['immutable', ['圈口尺寸', '镯型', '颜色分布', '证书']]],
  其他: [['texture', ['质感好', '做工细']], ['sellingPoint', ['便宜好用', '有特色', '送人有面']], ['immutable', ['外观形状', 'logo 位置']]],
};
const pickTags = (cat) => TAGS[cat] || TAGS['其他'];

export default function ProductGuide() {
  const { id } = useParams();
  const nav = useNavigate();
  const { toast, toastError } = useApp();
  const [p, setP] = useState(null);
  const [form, setForm] = useState({ texture: '', sellingPoint: '', immutable: '' });
  const load = () => get('/api/products').then((r) => {
    const x = (r.products || []).find((y) => y.id === id);
    setP(x || null);
    if (x) setForm({ texture: x.texture || '', sellingPoint: x.sellingPoint || '', immutable: x.immutable || '' });
  }).catch(() => {});
  useEffect(() => { load(); }, [id]);
  if (!p) return <div className="col gap-4"><Skeleton h={30} w={200} /><Skeleton h={320} /></div>;
  const cat = p.category || '';
  const blocks = [
    { key: 'texture', title: '1 材质质感', hint: '画面里看得到的手感、质地' },
    { key: 'sellingPoint', title: '2 卖点', hint: '这条视频要讲清的三个好处' },
    { key: 'immutable', title: '3 不能变的地方', hint: '换成你的产品时要保住的细节' },
  ];
  const addTag = (key, t) => setForm((f) => ({ ...f, [key]: f[key] ? `${f[key]}，${t}` : t }));
  return (
    <div className="guide">
      <div className="guide-head">
        <button type="button" className="link-btn row gap-1" onClick={() => nav('/library')}><ChevronLeft size={15} />素材库</button>
        <span className="h2" style={{ fontSize: 22 }}>{p.name}</span>
        {cat ? <span className="tag lav">{cat}专属引导</span> : <span className="tag grey">通用引导</span>}
        {p.filledAt && <span className="row xs" style={{ color: 'var(--green)', gap: 4 }}><Check size={12} />已补充</span>}
      </div>
      <div className="guide-body">
        <div className="guide-l">
          <div className="vf guide-img">{p.images?.[0] ? <img src={p.images[0].url} alt="" /> : null}</div>
          <div className="guide-thumbs">
            {(p.images || []).slice(1, 3).map((x) => <div key={x.id} className="guide-th"><img src={x.url} alt="" /></div>)}
            {(!p.images || p.images.length < 3) && <div className="guide-th guide-th-add">加一张侧面</div>}
          </div>
          <div className="guide-tip">再加 1 张侧面照会更稳；不加也能用。</div>
          <div className="guide-ai">
            <div className="row xs" style={{ gap: 6 }}><Sparkles size={12} />AI 认出来的</div>
            {(p.attrs || []).length ? (
              <div className="guide-attrs">{(p.attrs || []).map((a) => <div key={a.k} className="guide-attr"><span>{a.k}</span><b>{a.v}</b></div>)}</div>
            ) : <div className="xs faint" style={{ marginTop: 6 }}>{p.recognizing ? '正在认这张图…' : p.recognizeError ? '没认出来，可以重试' : '还没认：保存后会自动认一次'}</div>}
          </div>
        </div>
        <div className="guide-r">
          {blocks.map((b) => (
            <div key={b.key} className="guide-block">
              <div className="row" style={{ gap: 8 }}><b className="sm">{b.title}</b><span className="xs faint">{b.hint}</span></div>
              <input className="login-in" style={{ height: 38, marginTop: 8 }} value={form[b.key]} onChange={(e) => setForm({ ...form, [b.key]: e.target.value })} placeholder="写一句，或者点下面的标签" />
              <div className="guide-tags">{pickTags(cat).find(([k]) => k === b.key)[1].map((t) => <button key={t} type="button" className="chip" onClick={() => addTag(b.key, t)}>{t}</button>)}</div>
            </div>
          ))}
          <div className="guide-foot">
            <Button onClick={() => nav('/library')}>以后再填</Button>
            <AsyncButton variant="primary" onClick={async () => {
              try { await patch(`/api/products/${p.id}/guide`, form); toast({ kind: 'success', title: '保存好了' }); nav('/library'); }
              catch (e) { toastError(e); }
            }}>保存</AsyncButton>
          </div>
        </div>
      </div>
    </div>
  );
}
