// 25 积分明细（按《理想成品流程图》）：默认「按作品」分组，可切「按时间」；右栏余额 + 充值 + 最近充值 + 说明。
import { useCallback, useEffect, useState } from 'react';
import { Coins, ChevronDown, ChevronRight } from 'lucide-react';
import { get } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { Button, Empty, Skeleton } from '../components/ui.jsx';
import { Tag } from '../components/kit.jsx';
import { ago, time } from '../lib/format.js';
import RechargeModal from '../components/RechargeModal.jsx';

const money = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
const STATE = { done: ['已完成', 'easy'], making: ['制作中', 'lav'], finalizing: ['合成中', 'lav'], ready: ['等你确认', 'grey'], choosing: ['等你挑', 'grey'], finding: ['找爆款中', 'lav'], paused: ['已暂停', 'hard'], expired: ['已过期', 'grey'] };

export default function Credits() {
  const { account } = useApp();
  const [d, setD] = useState(null);
  const [mode, setMode] = useState('project');
  const [openId, setOpenId] = useState('extras');
  const [pay, setPay] = useState(false);
  const load = useCallback(() => get('/api/me/credits').then(setD).catch(() => setD({ balance: 0, ledger: [], groups: [] })), []);
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);
  const rows = d?.ledger || [];
  const groups = d?.groups || [];
  // 「素材与人物」只放扣费 / 退回（看 kind，不看正负）；充值、赠送放右栏「最近充值」
  const itemsOf = (gid) => groups.find((g) => g.id === gid)?.items || rows.filter((x) => (gid === 'extras' ? !x.project_id && ['charge', 'refund'].includes(x.kind) : x.project_id === gid));
  const tops = rows.filter((x) => x.kind === 'grant' && x.delta > 0).slice(0, 3);
  return (
    <div className="cred">
      <div className="row" style={{ gap: 12, alignItems: 'center' }}>
        <div className="h2" style={{ fontSize: 24 }}>积分明细</div>
        <div className="seg-tabs" style={{ marginLeft: 'auto' }}>
          <button type="button" className={mode === 'project' ? 'on' : ''} onClick={() => setMode('project')}>按作品</button>
          <button type="button" className={mode === 'time' ? 'on' : ''} onClick={() => setMode('time')}>按时间</button>
        </div>
      </div>

      <div className="cred-body">
        <div className="cred-main">
          {!d ? <Skeleton h={260} /> : mode === 'time' ? (
            !rows.length ? <div className="card"><Empty title="还没有记录" desc="充值或做第一条视频之后，这里会有每一笔。" /></div> : (
              <div className="cred-list">{rows.map((x) => (
                <div key={x.id} className="cred-row">
                  <span className={`cred-i ${x.delta > 0 ? 'in' : 'out'}`}>{x.delta > 0 ? '+' : '−'}</span>
                  <div className="grow" style={{ minWidth: 0 }}><div className="sm ellipsis">{x.reason || '积分变动'}</div><div className="xs faint">{time(x.created_at)}</div></div>
                  <b className={x.delta > 0 ? 'cred-plus' : ''}>{x.delta > 0 ? '+' : ''}{money(x.delta)}</b>
                  <span className="xs faint" style={{ width: 90, textAlign: 'right' }}>余 {money(x.balance)}</span>
                </div>
              ))}</div>
            )
          ) : !groups.length ? <div className="card"><Empty title="还没有作品的扣费" desc="做一条视频之后，这里会按作品列出来。" /></div> : (
            <div className="cred-groups">
              <div className="cred-ghead"><span>作品</span><span>状态</span><span>扣了</span><span>退了</span></div>
              {groups.map((g) => {
                const [label, tone] = g.id === 'extras' ? ['', 'grey'] : (STATE[g.state] || ['', 'grey']);
                const open = openId === g.id;
                const items = itemsOf(g.id);
                return (
                  <div key={g.id} className="cred-g">
                    <button type="button" className="cred-grow" onClick={() => setOpenId(open ? null : g.id)}>
                      <span className="cred-gname">
                        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        {g.cover ? <img src={g.cover} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none'; }} /> : <span className="cred-gph"><Coins size={13} /></span>}
                        <b className="ellipsis">{g.name}</b>
                      </span>
                      <span>{label ? <Tag tone={tone}>{label}</Tag> : <span className="xs faint">不属于某条作品</span>}</span>
                      <b className="mono">{money(g.charged)}</b>
                      <span className="mono" style={{ color: g.refunded ? 'var(--green)' : 'var(--text-3)' }}>{g.refunded ? `+${money(g.refunded)}` : '—'}</span>
                    </button>
                    {open && (
                      <div className="cred-gitems">
                        {items.length ? items.map((x) => (
                          <div key={x.id} className="cred-row">
                            <span className={`cred-i ${x.delta > 0 ? 'in' : 'out'}`}>{x.delta > 0 ? '+' : '−'}</span>
                            <div className="grow" style={{ minWidth: 0 }}><div className="sm ellipsis">{x.reason}</div><div className="xs faint">{time(x.created_at)}</div></div>
                            <b className={x.delta > 0 ? 'cred-plus' : ''}>{x.delta > 0 ? '+' : ''}{money(x.delta)}</b>
                          </div>
                        )) : <div className="xs faint" style={{ padding: 10 }}>这一条还没有扣费明细。</div>}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <aside className="cred-side">
          <div className="cred-bal"><span className="xs faint"><Coins size={13} /> 现在的积分</span><b>{money(d?.balance ?? account?.credits)}</b><Button variant="primary" onClick={() => setPay(true)}>充值</Button></div>
          <div className="xs faint" style={{ lineHeight: 1.8 }}>联系你的专属顾问充值，到账后停着的作品会自动接着做。</div>
          <div className="cred-side-card">
            <b className="sm">最近充值</b>
            {tops.length ? tops.map((x) => <div key={x.id} className="row xs" style={{ marginTop: 6 }}><span className="grow ellipsis">{x.reason}</span><b className="cred-plus">+{money(x.delta)}</b></div>)
              : <div className="xs faint" style={{ marginTop: 6 }}>还没有充值记录</div>}
          </div>
          <div className="cred-side-card xs muted" style={{ lineHeight: 1.9 }}>
            · 1 元 = 100 积分，按每次实际用量逐笔扣<br />
            · 这一笔没做成，会按上游退的额度自动退回<br />
            · 余额不够时停在那一步，充值到账后自动接着做
          </div>
        </aside>
      </div>
      <RechargeModal open={pay} onClose={() => setPay(false)} />
    </div>
  );
}
