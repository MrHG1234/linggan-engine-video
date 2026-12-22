// 23 我的作品（按《理想成品流程图》）：页签带数量、两列横卡（左缩略图右信息 + 按状态给按钮）、到期提示。
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Download, Copy, RotateCcw, Play, Pause, HardDriveDownload, Film } from 'lucide-react';
import { get, post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { Button, Empty, Skeleton } from '../components/ui.jsx';
import { Tabs } from '../components/kit.jsx';
import { ago } from '../lib/format.js';

const TONE = { done: 'ok', paused: 'gold', failed: 'gold', making: 'run', waiting: 'wait', expired: 'wait' };

function WorkRow({ w, onChanged }) {
  const { toast, toastError } = useApp();
  const nav = useNavigate();
  const k = w.status?.key;
  const [busy, setBusy] = useState(false);
  const open = () => nav(`/works/${w.id}`);
  const failed = k === 'failed' || w.status?.failed === true;
  const pause = async () => { setBusy(true); try { await post(`/api/projects/${w.id}/pause`); toast({ kind: 'success', title: '已暂停这一条' }); onChanged?.(); } catch (e) { toastError(e); } finally { setBusy(false); } };
  const resume = async () => { setBusy(true); try { await post(`/api/projects/${w.id}/resume`); toast({ kind: 'success', title: '接着做' }); onChanged?.(); } catch (e) { toastError(e); } finally { setBusy(false); } };
  const again = async () => { try { const r = await post(`/api/projects/${w.id}/again`); nav(`/works/${r.projectId}`); } catch (e) { toastError(e); } };
  return (
    <div className="wrow">
      <button type="button" className="vf wrow-vf" onClick={open}>
        {w.cover ? <><img src={w.cover} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none'; }} />{w.duration ? <span className="wrow-dur">{Math.round(w.duration)}s</span> : null}</> : <Film size={20} />}
      </button>
      <div className="wrow-b">
        <div className="wrow-t ellipsis">{w.name}</div>
        <div className={`wrow-s ${TONE[w.status?.credits || w.status?.looks ? 'paused' : k] || 'run'}`}>
          {k === 'making' && !w.status?.credits && !w.status?.looks && <span className="spin" />}
          {w.status?.text}
        </div>
        <div className="row xs faint" style={{ gap: 10 }}>
          <span>{ago(w.updatedAt)}</span>
          {w.localSaved && <span className="row gap-1"><HardDriveDownload size={12} />已存到本地</span>}
          {w.daysLeft != null && w.state === 'done' && <span style={{ color: w.daysLeft <= 3 ? 'var(--gold)' : undefined }}>还有 {w.daysLeft} 天到期</span>}
        </div>
        <div className="row wrap" style={{ gap: 8, marginTop: 8 }}>
          {w.status?.credits && <Button size="sm" variant="primary" onClick={() => nav('/credits')}>去充值</Button>}
          {k === 'making' && !w.status?.credits && <Button size="sm" variant="primary" onClick={open}>{w.status?.looks ? '去选产品' : '继续看进度'}</Button>}
          {w.state === 'making' && !w.status?.credits && k !== 'paused' && !failed && <Button size="sm" loading={busy} icon={Pause} onClick={pause}>暂停这条</Button>}
          {k === 'paused' && !failed && !w.status?.credits && <Button size="sm" variant="primary" loading={busy} icon={Play} onClick={resume}>继续做</Button>}
          {failed && w.status?.retryable !== false && <Button size="sm" variant="primary" loading={busy} icon={RotateCcw} onClick={resume}>重试</Button>}
          {k === 'done' && w.state !== 'expired' && w.downloadUrl && <a className="btn sm primary" href={w.downloadUrl}><Download size={14} />下载</a>}
          {k === 'done' && w.title && <Button size="sm" icon={Copy} onClick={() => navigator.clipboard.writeText(w.title).then(() => toast({ kind: 'success', title: '标题已复制' }))}>复制标题</Button>}
          {(w.state === 'done' || w.state === 'expired') && <Button size="sm" icon={RotateCcw} onClick={again}>再做一条</Button>}
          {w.state === 'expired' && <span className="xs faint">服务器上的已经清理了</span>}
        </div>
      </div>
    </div>
  );
}

export default function Works() {
  const [filter, setFilter] = useState('all');
  const [list, setList] = useState(null);
  const load = useCallback(() => get('/api/works').then((r) => setList(r.works || [])).catch(() => setList([])), []);
  useEffect(() => { load(); const t = setInterval(load, 8000); return () => clearInterval(t); }, [load]);
  const all = list || [];
  const byKey = (k) => all.filter((w) => (k === 'paused' ? w.status?.key === 'paused' || w.status?.key === 'failed' || w.status?.failed || w.status?.credits : w.status?.key === k));
  const tabs = [
    { key: 'all', label: '全部', n: all.length },
    { key: 'making', label: '制作中', n: byKey('making').length },
    { key: 'done', label: '已完成', n: byKey('done').length },
    { key: 'paused', label: '已暂停', n: byKey('paused').length },
  ];
  const shown = filter === 'all' ? all : byKey(filter);
  return (
    <div className="works3">
      <div className="row" style={{ gap: 12, alignItems: 'center' }}>
        <div className="h2" style={{ fontSize: 24 }}>我的作品</div>
        <Tabs tabs={tabs} value={filter} onChange={setFilter} />
        <span className="xs faint" style={{ marginLeft: 'auto' }}>{shown.length} 条</span>
      </div>
      <div className="works3-note">作品在服务器保存 15 天，到期前 3 天会提醒你下载；电脑客户端会自动存一份到本地。</div>
      {!list ? <div className="works3-grid">{[0, 1, 2, 3].map((i) => <div key={i} className="wrow"><div className="vf wrow-vf skeleton" /><div className="wrow-b"><Skeleton w="60%" /><Skeleton w="40%" h={12} /></div></div>)}</div>
        : !shown.length ? (
          <div className="works-empty">
            <div className="works-empty-i">🎬</div>
            <b>{filter === 'all' ? '还没有作品' : '这一类暂时没有'}</b>
            <span className="xs faint">{filter === 'all' ? '说说想做什么，一条视频从找爆款到成片几分钟就好。' : '切到「全部」看看其他作品。'}</span>
            <Link to="/" className="btn primary lg" style={{ marginTop: 8 }}>一键找爆款</Link>
          </div>
        )
          : <div className="works3-grid">{shown.map((w) => <WorkRow key={w.id} w={w} onChanged={load} />)}</div>}
    </div>
  );
}
