// 运营后台：概览、任务、成本、错误、账号
import { useEffect, useState } from 'react';
import { RefreshCw, RotateCw, Square, Table2, BarChart3 } from 'lucide-react';
import { get, post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { Button, AsyncButton, Badge, Drawer, Stat, ErrorState, Skeleton, Segmented } from '../components/ui.jsx';
import { time, yuan, JOB_STATUS } from '../lib/format.js';

const tone = (s) => ({ succeeded: 'success', failed: 'danger', running: 'brand', waiting: 'warning', queued: '', cancelled: '' }[s]);

/** 单系列柱状图：每日成本（悬停显示数值；可切换表格视图） */
function DailyCost({ rows }) {
  const [hover, setHover] = useState(null);
  const [asTable, setAsTable] = useState(false);
  const max = Math.max(0.01, ...rows.map((r) => r.yuan));
  const nice = Math.ceil(max * 1.1 * 10) / 10;
  return (
    <div className="card">
      <div className="card-head"><div className="h4">每日模型成本（元）</div><Button size="sm" variant="ghost" icon={asTable ? BarChart3 : Table2} onClick={() => setAsTable(!asTable)}>{asTable ? '图表' : '表格'}</Button></div>
      {!rows.length ? <div className="muted small">暂无成本记录</div> : asTable ? (
        <table className="table"><thead><tr><th>日期</th><th>成本</th><th>调用次数</th></tr></thead><tbody>{rows.map((r) => <tr key={r.day}><td>{r.day}</td><td className="mono">{yuan(r.yuan)}</td><td className="mono">{r.n}</td></tr>)}</tbody></table>
      ) : (
        <div className="chart">
          {[1, 0.5].map((f) => <div key={f} className="grid-line" style={{ bottom: `${170 * f + 22}px` }}><span>{(nice * f).toFixed(1)}</span></div>)}
          <div className="bars" onMouseLeave={() => setHover(null)}>
            {rows.map((r, i) => <div key={r.day} onMouseEnter={() => setHover(i)}><i style={{ height: `${(r.yuan / nice) * 100}%` }} /></div>)}
          </div>
          <div className="bar-x">{rows.map((r, i) => <span key={r.day}>{i % Math.ceil(rows.length / 7) === 0 ? r.day.slice(5) : ''}</span>)}</div>
          {hover !== null && <div className="chart-tip" style={{ left: `calc(36px + (100% - 36px) * ${(hover + 0.5) / rows.length})`, top: `${170 - (rows[hover].yuan / nice) * 170}px` }}><b>{rows[hover].day}</b>　{yuan(rows[hover].yuan)} · {rows[hover].n} 次</div>}
        </div>
      )}
    </div>
  );
}

function HBars({ title, rows, label, value = (r) => r.yuan }) {
  const max = Math.max(0.01, ...rows.map(value));
  return (
    <div className="card"><div className="h4 mb-4">{title}</div>
      {!rows.length ? <div className="muted small">暂无数据</div> : rows.slice(0, 10).map((r, i) => (
        <div key={i} className="hbar" title={`${label(r)}：${yuan(value(r))}`}><span className="ellipsis">{label(r)}</span><div className="track"><i style={{ width: `${(value(r) / max) * 100}%` }} /></div><span className="mono" style={{ textAlign: 'right' }}>{yuan(value(r))}</span></div>))}
    </div>
  );
}

function JobDrawer({ id, onClose }) {
  const [d, setD] = useState(null);
  const load = () => get(`/api/admin/jobs/${id}`).then(setD);
  useEffect(() => { if (id) load(); }, [id]);
  if (!id) return null;
  const j = d?.job;
  return (
    <Drawer open onClose={onClose} title={j ? `${j.label} · ${JOB_STATUS[j.status]}` : '任务'} actions={j && <>
      {['failed', 'cancelled'].includes(j.status) && <AsyncButton size="sm" icon={RotateCw} onClick={async () => { await post(`/api/jobs/${j.id}/retry`); load(); }}>重试</AsyncButton>}
      {['queued', 'running', 'waiting'].includes(j.status) && <AsyncButton size="sm" variant="danger" icon={Square} onClick={async () => { await post(`/api/jobs/${j.id}/cancel`); load(); }}>取消</AsyncButton>}</>}>
      {!d ? <Skeleton h={200} /> : <div className="col gap-4">
        <dl className="kv"><dt>任务 ID</dt><dd className="mono xs">{j.id}</dd><dt>状态</dt><dd><Badge tone={tone(j.status)} dot>{JOB_STATUS[j.status]}</Badge> {j.waitReason && <span className="xs muted">{j.waitReason}</span>}</dd><dt>重试</dt><dd>{j.attempts} 次</dd><dt>创建</dt><dd>{time(j.createdAt)}</dd><dt>成本</dt><dd className="mono">{yuan(d.costs.reduce((s, c) => s + c.cost_yuan, 0))}（{d.costs.length} 笔）</dd></dl>
        {j.error && <div className="code" style={{ color: 'var(--danger)' }}>{j.errorCode ? `[${j.errorCode}] ` : ''}{j.error}</div>}
        {d.children.length > 0 && <div><div className="h4 mb-4">子任务</div>{d.children.map((c) => <div key={c.id} className="row small"><Badge tone={tone(c.status)} dot>{JOB_STATUS[c.status]}</Badge><span className="mono xs">{c.id}</span><span className="muted ellipsis">{c.progressText}</span></div>)}</div>}
        <div><div className="h4 mb-4">事件日志</div><div className="log-feed" style={{ maxHeight: 400 }}>{d.events.map((e) => <div key={e.id} className={e.level}><span className="t">{new Date(e.created_at).toLocaleTimeString('zh-CN', { hour12: false })}</span><span>{e.message}</span></div>)}</div></div>
        <div><div className="h4 mb-4">参数</div><div className="code">{JSON.stringify(j.payload, null, 2)}</div></div>
      </div>}
    </Drawer>
  );
}

export default function Admin() {
  const { toastError, toast } = useApp();
  const [tab, setTab] = useState('overview');
  const [ov, setOv] = useState(null), [jobs, setJobs] = useState(null), [costs, setCosts] = useState(null), [errs, setErrs] = useState(null), [accts, setAccts] = useState(null);
  const [filter, setFilter] = useState('');
  const [openJob, setOpenJob] = useState(null);
  const [na, setNa] = useState({ login: '', password: '', name: '', credits: '' });
  const [err, setErr] = useState(null);
  const load = () => {
    setErr(null);
    if (tab === 'overview') { get('/api/admin/overview').then(setOv).catch(setErr); get('/api/admin/costs?days=14').then(setCosts).catch(setErr); }
    if (tab === 'jobs') get(`/api/admin/jobs${filter ? `?status=${filter}` : ''}`).then((r) => setJobs(r.jobs)).catch(setErr);
    if (tab === 'costs') get('/api/admin/costs?days=30').then(setCosts).catch(setErr);
    if (tab === 'errors') get('/api/admin/errors').then(setErrs).catch(setErr);
    if (tab === 'accounts') get('/api/admin/accounts').then((r) => setAccts(r.accounts)).catch(setErr);
  };
  useEffect(load, [tab, filter]);
  const jobCount = (s) => ov?.jobs.find((x) => x.status === s)?.n || 0;
  return (
    <div className="page">
      <div className="page-head"><div className="grow"><div className="h2">运营后台</div><p className="muted">任务、成本、错误、账号</p></div><Button icon={RefreshCw} onClick={load}>刷新</Button></div>
      <div className="mb-4"><Segmented value={tab} onChange={setTab} options={[{ value: 'overview', label: '概览' }, { value: 'jobs', label: '任务' }, { value: 'costs', label: '成本' }, { value: 'errors', label: '错误' }, { value: 'accounts', label: '账号' }]} /></div>
      {err && <ErrorState error={err} onRetry={load} />}
      {tab === 'overview' && (ov ? <div className="col gap-4">
        <div className="grid grid-4 stagger">
          <div className="card"><Stat k="今日成本" v={yuan(ov.costToday)} sub={`累计 ${yuan(ov.costTotal)}`} /></div>
          <div className="card"><Stat k="今日任务" v={ov.jobsToday} sub={`今日失败 ${ov.failedToday}`} /></div>
          <div className="card"><Stat k="进行中 / 排队" v={`${jobCount('running')} / ${jobCount('queued')}`} sub={`待人工 ${jobCount('waiting')}`} /></div>
          <div className="card"><Stat k="账号 / 项目" v={`${ov.accounts} / ${ov.projects}`} sub={`在线客户端 ${ov.agentsOnline}`} /></div>
        </div>
        {costs && <div className="grid grid-2"><DailyCost rows={costs.byDay} /><HBars title="按模型服务（近 14 天）" rows={costs.byProvider} label={(r) => `${r.provider} · ${r.kind}`} /></div>}
        <div className="card"><div className="h4 mb-4">当前配置</div><dl className="kv">{Object.entries(ov.config).map(([k, v]) => <div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd className="small">{String(v)}</dd></div>)}</dl></div>
      </div> : <Skeleton h={300} />)}
      {tab === 'jobs' && <div className="card pad-0">
        <div className="row" style={{ padding: 14 }}><Segmented value={filter} onChange={setFilter} options={[{ value: '', label: '全部' }, { value: 'running', label: '进行中' }, { value: 'waiting', label: '待人工' }, { value: 'failed', label: '失败' }, { value: 'succeeded', label: '成功' }]} /></div>
        {!jobs ? <div style={{ padding: 14 }}><Skeleton h={200} /></div> : <table className="table"><thead><tr><th>任务</th><th>状态</th><th>项目 / 账号</th><th>进度</th><th>成本</th><th>创建</th></tr></thead><tbody>
          {jobs.map((j) => <tr key={j.id} className="click" onClick={() => setOpenJob(j.id)}><td><b>{j.label}</b>{j.parentId && <span className="xs subtle"> · 子任务</span>}</td><td><Badge tone={tone(j.status)} dot live={j.status === 'running'}>{JOB_STATUS[j.status]}</Badge></td><td className="small"><div className="ellipsis" style={{ maxWidth: 220 }}>{j.projectName || '-'}</div><div className="xs subtle">{j.account}</div></td><td className="xs muted ellipsis" style={{ maxWidth: 260 }}>{j.status === 'failed' ? <span style={{ color: 'var(--danger)' }}>{j.error}</span> : j.progressText}</td><td className="mono small">{yuan(j.cost)}</td><td className="xs subtle">{time(j.createdAt)}</td></tr>)}
        </tbody></table>}
      </div>}
      {tab === 'costs' && costs && <div className="col gap-4"><DailyCost rows={costs.byDay} /><div className="grid grid-2"><HBars title="按模型服务" rows={costs.byProvider} label={(r) => `${r.provider} · ${r.kind}`} /><HBars title="按账号" rows={costs.byAccount} label={(r) => r.account || r.account_id} /></div><HBars title="按项目" rows={costs.byProject} label={(r) => r.name || r.project_id} /></div>}
      {tab === 'errors' && errs && <div className="col gap-4">
        <div className="card pad-0"><div className="h4" style={{ padding: 16 }}>近 7 天失败（按类型聚合）</div><table className="table"><thead><tr><th>任务类型</th><th>错误码</th><th>次数</th><th>最近</th><th>示例</th></tr></thead><tbody>{errs.grouped.map((g, i) => <tr key={i}><td>{g.type}</td><td><Badge tone="danger">{g.code || '未分类'}</Badge></td><td className="mono">{g.n}</td><td className="xs subtle">{time(g.last)}</td><td className="xs muted ellipsis" style={{ maxWidth: 360 }}>{g.sample}</td></tr>)}</tbody></table></div>
        <div className="card pad-0"><div className="h4" style={{ padding: 16 }}>最近失败</div><table className="table"><tbody>{errs.recent.map((r) => <tr key={r.id} className="click" onClick={() => setOpenJob(r.id)}><td>{r.label}</td><td className="xs muted">{r.error}</td><td className="xs subtle">{time(r.finished_at)}</td></tr>)}</tbody></table></div>
      </div>}
      {tab === 'accounts' && accts && <div className="col gap-4">
        <div className="card"><div className="h4 mb-4">开通账号（客户自己在界面上注册不了）</div>
          <div className="grid grid-4">
            <label className="field"><span className="label">账号（手机号或邮箱）</span><input className="input" value={na.login} onChange={(e) => setNa({ ...na, login: e.target.value })} placeholder="13800136627" /></label>
            <label className="field"><span className="label">初始密码（至少 8 位）</span><input className="input" value={na.password} onChange={(e) => setNa({ ...na, password: e.target.value })} placeholder="至少 8 位" /></label>
            <label className="field"><span className="label">店名</span><input className="input" value={na.name} onChange={(e) => setNa({ ...na, name: e.target.value })} placeholder="阿珍美妆小店" /></label>
            <label className="field"><span className="label">初始积分（可选）</span><input className="input" value={na.credits} onChange={(e) => setNa({ ...na, credits: e.target.value })} placeholder="0" /></label>
          </div>
          <div className="row mt-4"><span className="grow" /><AsyncButton variant="primary" onClick={async () => {
            try { await post('/api/admin/accounts', { ...na, credits: Number(na.credits) || 0 }); toast({ kind: 'success', title: `已开通 ${na.login}` }); setNa({ login: '', password: '', name: '', credits: '' }); load(); } catch (e) { toastError(e); }
          }}>开通账号</AsyncButton></div>
        </div>
        <div className="card pad-0"><table className="table"><thead><tr><th>账号</th><th>角色</th><th>积分</th><th>项目</th><th>累计成本</th><th>注册</th><th /></tr></thead><tbody>{accts.map((a) => <tr key={a.id}><td><b>{a.name}</b><div className="xs subtle">{a.email || a.phone}</div></td><td>{a.role === 'admin' ? <Badge tone="brand">管理员</Badge> : '商家'}</td><td className="mono">{Math.floor(a.credits)}</td><td className="mono">{a.projects}</td><td className="mono">{yuan(a.cost)}</td><td className="xs subtle">{time(a.createdAt)}</td>
        <td><AsyncButton size="sm" onClick={async () => { const v = window.prompt('调整积分（可为负数）', '1000'); if (!v) return; try { await post(`/api/admin/accounts/${a.id}/credits`, { delta: Number(v) }); load(); } catch (e) { toastError(e); } }}>调整积分</AsyncButton></td></tr>)}</tbody></table></div>
      </div>}
      <JobDrawer id={openJob} onClose={() => setOpenJob(null)} />
    </div>
  );
}
