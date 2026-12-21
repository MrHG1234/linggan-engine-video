// 27 设置（按《理想成品流程图》）：我的行业 / 抖音账号 / 成片保存文件夹 / 人物 / 信任模式 / 修改密码 / 这台电脑。
// 每一行都有真实去处或明确置灰；不允许「点了没反应」。
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Briefcase, Smartphone, FolderOpen, Users, ShieldCheck, KeyRound, Monitor, LogOut, ChevronRight, Plus } from 'lucide-react';
import { get, post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { AsyncButton, Button } from '../components/ui.jsx';
import { Tag } from '../components/kit.jsx';

function Row({ icon: I, title, desc, onClick, right, disabled }) {
  return (
    <button type="button" className={`set-row ${disabled ? 'is-off' : ''}`} onClick={disabled ? undefined : onClick} disabled={disabled}>
      <span className="set-i"><I size={16} /></span>
      <span className="grow" style={{ textAlign: 'left', minWidth: 0 }}>
        <b className="sm">{title}</b>
        {desc && <span className="xs faint ellipsis" style={{ display: 'block' }}>{desc}</span>}
      </span>
      {right || (!disabled && <ChevronRight size={15} className="faint" />)}
    </button>
  );
}

export default function Settings() {
  const { account, client, logout, toast, toastError } = useApp();
  const nav = useNavigate();
  const [pw, setPw] = useState({ oldPassword: '', newPassword: '' });
  const [openPw, setOpenPw] = useState(false);
  const [persons, setPersons] = useState(null);
  const native = !!window.ljClient;
  const load = useCallback(() => get('/api/portraits').then((r) => setPersons(r.portraits || [])).catch(() => setPersons([])), []);
  useEffect(() => { load(); }, [load]);
  const dy = client?.platforms?.douyin?.accounts || [];
  const unverified = (persons || []).filter((x) => !x.verified).length;
  return (
    <div className="set">
      <div className="h2" style={{ fontSize: 24 }}>设置</div>
      <div className="set-card">
        <div className="set-me"><span className="avatar" style={{ width: 44, height: 44, fontSize: 16 }}>{(account?.name || '我')[0]}</span>
          <div><b>{account?.name}</b><div className="xs faint">{account?.email || account?.phone}</div></div>
        </div>
      </div>

      <div className="set-card">
        <Row icon={Briefcase} title="我的行业" onClick={() => nav('/industry')}
          desc={`${(account?.industries || []).join('、') || '还没选'} · 没 @ 产品时按这里找`}
          right={<span className="row" style={{ gap: 6 }}>{(account?.industries || []).slice(0, 2).map((x) => <Tag key={x} tone="lav">{x}</Tag>)}</span>} />
        <Row icon={Smartphone} title="抖音账号" onClick={() => nav('/devices')}
          desc={dy.length ? `${dy.length} 个账号 · 只用来找同行爆款` : '还没连 · 第一次找爆款会自动让你连'} />
        {dy.map((a) => (
          <div key={a.id} className="set-sub">
            <span className={`dot ${a.state === 'ok' || a.loggedIn ? 'on' : ''}`} />
            <span className="grow ellipsis sm">{a.nickname || a.name}</span>
            <span className="xs faint">{a.isDefault ? '默认 · ' : ''}{a.state === 'ok' || a.loggedIn ? '正常' : '登录过期了'}</span>
            <Button size="sm" variant="ghost" onClick={() => nav('/devices')}>{a.state === 'ok' || a.loggedIn ? '换一个号' : '重新扫码'}</Button>
          </div>
        ))}
        <Row icon={Plus} title="再添加一个抖音号" desc="多一个号，找爆款时能换着用" onClick={() => nav('/devices')} />
      </div>

      <div className="set-card">
        <Row icon={FolderOpen} title="成片保存文件夹" desc={native ? '客户端会自动把成片存一份到这里' : '仅电脑客户端可用'}
          disabled={!native} onClick={() => window.ljClient?.openSaveDir?.()} />
        <Row icon={Users} title="人物" desc={!persons?.length ? '还没有人物 · 不加也行，做视频时默认用原视频里的人' : unverified ? `${unverified} 个人物还没认证 · 认证后换出来的脸更像` : `${persons.length} 个人物，都已认证`} onClick={() => nav('/settings/people')}
          right={unverified ? <Tag tone="hard">发起认证</Tag> : null} />
        <Row icon={ShieldCheck} title="信任模式" desc="即将开放：每段都好了自动合成" disabled />
        <Row icon={KeyRound} title="修改密码" onClick={() => setOpenPw((x) => !x)} desc="建议定期换一次" />
        {openPw && (
          <div className="set-pw">
            <input className="login-in" type="password" placeholder="原密码" value={pw.oldPassword} onChange={(e) => setPw({ ...pw, oldPassword: e.target.value })} />
            <input className="login-in" type="password" placeholder="新密码（至少 8 位）" value={pw.newPassword} onChange={(e) => setPw({ ...pw, newPassword: e.target.value })} />
            <AsyncButton variant="primary" size="sm" onClick={async () => { try { await post('/api/me/password', pw); toast({ kind: 'success', title: '密码已改' }); setPw({ oldPassword: '', newPassword: '' }); setOpenPw(false); } catch (e) { toastError(e); } }}>保存</AsyncButton>
          </div>
        )}
        <Row icon={Monitor} title="这台电脑" desc={native ? `灵感引擎·短视频版 ${window.ljClient?.version || ''} · 检查更新` : '仅电脑客户端可用'}
          disabled={!native} onClick={() => window.ljClient?.checkUpdate?.()} />
      </div>

      <div className="set-card">
        <Row icon={LogOut} title="退出登录" onClick={() => logout()} right={<span />} />
      </div>
    </div>
  );
}
