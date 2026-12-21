// 14 人物页（设置 → 人物）：说明 + 列表（认证状态、发起认证、查看）+ 新加人物。
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronLeft, Plus, ShieldCheck, Check } from 'lucide-react';
import { get } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { Button, AsyncButton, Empty, Skeleton } from '../components/ui.jsx';
import { Tag } from '../components/kit.jsx';
import { PersonModal } from '../components/AssetModals.jsx';
import VerifyPortraitModal, { verifyInfo, useVerifyAction } from '../components/VerifyPortraitModal.jsx';
import { ago } from '../lib/format.js';

export default function People2() {
  const nav = useNavigate();
  const { toastError } = useApp();
  const [list, setList] = useState(null);
  const [add, setAdd] = useState(false);
  const load = useCallback(() => get('/api/portraits').then((r) => setList(r.portraits || [])).catch(() => setList([])), []);
  useEffect(() => { load(); }, [load]);
  const { ver, setVer, act } = useVerifyAction(load);
  return (
    <div className="people2">
      <div className="row" style={{ gap: 10, alignItems: 'center' }}>
        <button type="button" className="link-btn row gap-1" onClick={() => nav('/settings')}><ChevronLeft size={15} />设置</button>
        <span className="h2" style={{ fontSize: 22 }}>人物</span>
        <span className="xs faint">换成你本人或同事出镜；认证过的人脸更像</span>
        <Button variant="primary" icon={Plus} style={{ marginLeft: 'auto' }} onClick={() => setAdd(true)}>新加人物</Button>
      </div>
      <div className="people2-note"><ShieldCheck size={15} /><span>建议做一次本人认证：拍一段 3 秒的本人视频，成片里的脸会更稳、更像你。不做也能用。</span></div>
      {!list ? <Skeleton h={180} /> : !list.length ? <div className="card"><Empty title="还没有人物" desc="加一个人物，做视频时打 @ 就能换成他出镜。" action={<Button variant="primary" onClick={() => setAdd(true)}>新加人物</Button>} /></div> : (
        <div className="people2-list">
          {list.map((x) => { const vi = verifyInfo(x); return (
            <div key={x.id} className="people2-row">
              <div className="avatar" style={{ width: 44, height: 44, overflow: 'hidden' }}>{x.images?.[0] || x.cover ? <img src={x.images?.[0]?.url || x.cover} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : (x.name || '人')[0]}</div>
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="row" style={{ gap: 8 }}><b className="sm ellipsis">{x.name}</b>
                  {vi.ok ? <Tag tone="easy"><Check size={11} />已认证</Tag> : <Tag tone={vi.tone}>{vi.tag}</Tag>}
                  {x.voiceStatus === 'ready' && <Tag tone="lav">有定制声音</Tag>}
                </div>
                <div className="xs faint" style={{ marginTop: 2 }}>照片 {x.images?.length || 0} · {x.voiceStatus === 'ready' ? '有声音' : '没声音'} · {ago(x.createdAt)}</div>
                {vi.error ? <div className="xs" style={{ color: 'var(--gold)', marginTop: 4 }}>{vi.error}</div>
                  : !x.verified && vi.action === 'start' && <div className="people2-warn">还没认证：认证过后更像你，也更能保住你的五官。</div>}
              </div>
              <div className="row" style={{ gap: 8 }}>
                {vi.action
                  ? <AsyncButton size="sm" onClick={async () => { try { await act(x); } catch (e) { toastError(e); } }}>{vi.label}</AsyncButton>
                  : vi.ok && <Button size="sm" variant="ghost" onClick={() => setAdd(true)}>查看</Button>}
                <Button size="sm" variant="ghost" onClick={async () => { if (!window.confirm(`删掉「${x.name}」？已经做过的作品不受影响。`)) return; await (await import('../lib/api.js')).del(`/api/portraits/${x.id}`); load(); }}>删除</Button>
              </div>
            </div>
          ); })}
        </div>
      )}
      <PersonModal open={add} onClose={() => setAdd(false)} onSaved={() => { setAdd(false); load(); }} onVerify={setVer} />
      <VerifyPortraitModal portrait={ver} onClose={() => setVer(null)} onChanged={load} />
    </div>
  );
}
