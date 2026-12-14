// 账号与设备：电脑客户端连接、抖音多账号管理（扫码、设为默认、改名、移除、状态）
import { useEffect, useState } from 'react';
import { MonitorSmartphone, Plus, Star, Trash2, QrCode, Download, KeyRound, Copy, CheckCircle2, Clock, AlertTriangle, LogIn, Pencil } from 'lucide-react';
import { post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { Button, AsyncButton, Badge, Empty, Alert, Modal, Field, useCountdown } from '../components/ui.jsx';
import { ago } from '../lib/format.js';

/** 成片自动保存到本地的文件夹（只在电脑客户端里可设置） */
function SaveFolder() {
  const [dir, setDir] = useState(null);
  useEffect(() => { window.ljClient?.saveDir?.().then(setDir).catch(() => {}); }, []);
  return (
    <div className="card mt-6">
      <div className="card-head"><div className="h4">成片自动保存到</div></div>
      {window.ljClient?.saveDir ? <div className="row"><div className="code grow">{dir || '…'}</div><Button onClick={async () => setDir(await window.ljClient.pickSaveDir())}>换个文件夹</Button><Button variant="ghost" onClick={() => window.ljClient.openSaveDir()}>打开</Button></div>
        : <div className="small muted">在电脑客户端里打开时，成片做好会自动存一份到你电脑上；这里可以改保存位置。</div>}
    </div>
  );
}

function AccountState({ a }) {
  const { text } = useCountdown(a.risk?.cooldownUntil);
  if (a.state === 'cooldown') return <Badge tone="warning" dot><Clock size={11} />冷却中 · {text}</Badge>;
  if (a.state === 'paused_verify') return <Badge tone="warning" dot>等你完成验证</Badge>;
  if (a.state === 'need_login' || a.state === 'paused_login') return <Badge tone="danger" dot>需要扫码登录</Badge>;
  return <Badge tone="success" dot>正常</Badge>;
}

export default function Devices() {
  const { client, toastError, toast, meta } = useApp();
  const [token, setToken] = useState(null);
  const [rename, setRename] = useState(null);
  const accts = client?.platforms?.douyin?.accounts || [];
  const act = async (body) => { try { await post('/api/client/accounts', { platform: 'douyin', ...body }); } catch (e) { toastError(e); } };
  const isClient = !!window.ljClient;
  return (
    <div className="page">
      <div className="page-head"><div className="grow"><div className="h2">账号与设备</div><p className="muted">找爆款用你电脑上的抖音号在后台悄悄找，最安全、也最像真人在刷。小建议：可以专门用一个小号来找，不影响主号平时刷到的内容。</p></div></div>
      <div className="grid grid-2">
        <div className="card">
          <div className="card-head"><MonitorSmartphone size={18} color="var(--brand)" /><div className="h4">电脑客户端</div>{client?.online ? <Badge tone="success" dot live>已连接</Badge> : <Badge dot>未连接</Badge>}</div>
          {client?.online ? <dl className="kv"><dt>设备</dt><dd>{client.agent?.name}</dd><dt>系统</dt><dd>{{ darwin: 'macOS', win32: 'Windows' }[client.agent?.os] || client.agent?.os}</dd><dt>版本</dt><dd>{client.agent?.version}</dd><dt>最近心跳</dt><dd>{ago(client.agent?.lastSeen)}</dd></dl> : (
            <div className="col gap-4">
              <div className="muted small" style={{ lineHeight: 1.8 }}>1. 下载并安装「灵感引擎·短视频版」客户端（Mac / Windows）<br />2. 打开客户端，用同一个账号登录，会自动连接<br />3. 在下方添加你的抖音号，扫码登录一次即可长期使用</div>
              <div className="row wrap"><a className="btn primary" href="#" onClick={(e) => { e.preventDefault(); toast({ title: '安装包由管理员分发', body: '请联系我们获取 Mac / Windows 安装包' }); }}><Download />下载客户端</a>
                <AsyncButton icon={KeyRound} onClick={async () => { const r = await post('/api/client/pair-token'); setToken(r); }}>获取配对码</AsyncButton></div>
              {token && <div className="col gap-2"><div className="xs muted">客户端没有自动连上时，在客户端托盘菜单「连接设置」里点「手动配对」，粘贴这串配对码：</div><div className="code" style={{ wordBreak: 'break-all' }}>{token.token}</div><div><Button size="sm" icon={Copy} onClick={() => navigator.clipboard.writeText(token.token).then(() => toast({ kind: 'success', title: '已复制配对码' }))}>复制配对码</Button></div></div>}
            </div>)}
          {meta?.embeddedMockClient && <Alert tone="info" title="演示模式">现在用的是演示用的电脑客户端（不访问真实抖音），用来体验完整流程。</Alert>}
        </div>
        <div className="card">
          <div className="card-head"><QrCode size={18} color="var(--brand)" /><div className="h4">抖音账号</div><AsyncButton size="sm" icon={Plus} disabled={!client?.online} onClick={() => act({ action: 'add' })}>添加抖音号</AsyncButton></div>
          {!client?.online ? <div className="muted small">连上电脑客户端后可以管理抖音号。</div> : !accts.length ? <Empty icon={QrCode} title="还没有绑定抖音号" desc="点「添加抖音号」，在弹出的窗口里用抖音 App 扫码登录。登录信息只保存在你自己的电脑上。" /> : (
            <div className="col gap-2">{accts.map((a) => (
              <div key={a.id} className="row" style={{ padding: '10px 12px', borderRadius: 12, background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
                <div className="avatar">{a.nickname.slice(-1)}</div>
                <div className="grow"><div className="row"><b>{a.nickname}</b>{a.isDefault && <Badge tone="brand"><Star size={11} />默认</Badge>}</div><div className="mt-2"><AccountState a={a} /></div></div>
                {(a.state === 'need_login' || a.loggedIn === false) && <AsyncButton size="sm" icon={LogIn} onClick={() => post('/api/client/login', { accountId: a.id }).catch(toastError)}>扫码</AsyncButton>}
                {!a.isDefault && <Button size="sm" variant="ghost" icon={Star} onClick={() => act({ action: 'setDefault', accountId: a.id })} className="tip" data-tip="设为默认" />}
                <Button size="sm" variant="ghost" icon={Pencil} onClick={() => setRename(a)} />
                {isClient && <Button size="sm" variant="ghost" icon={MonitorSmartphone} onClick={() => window.ljClient.showPlatformWindow({ platform: 'douyin', accountId: a.id })} className="tip" data-tip="打开浏览器窗口" />}
                <Button size="sm" variant="ghost" icon={Trash2} onClick={() => confirm(`移除「${a.nickname}」？会删除这台电脑上它的登录信息。`) && act({ action: 'remove', accountId: a.id })} />
              </div>))}</div>)}
          <div className="divider" />
          <div className="xs muted" style={{ lineHeight: 1.8 }}><CheckCircle2 size={12} color="var(--success)" style={{ verticalAlign: -2 }} /> 每个抖音号有独立的浏览器资料和防风控节奏　<AlertTriangle size={12} color="var(--warning)" style={{ verticalAlign: -2 }} /> 抖音让歇一会儿时，你可以换另一个号继续（系统不会自动换号）</div>
        </div>
      </div>
      <SaveFolder />
      <Modal open={!!rename} onClose={() => setRename(null)} title="修改备注名" footer={<AsyncButton variant="primary" onClick={async () => { await act({ action: 'rename', accountId: rename.id, nickname: rename.nickname }); setRename(null); }}>保存</AsyncButton>}>
        {rename && <Field label="备注名"><input className="input" value={rename.nickname} onChange={(e) => setRename({ ...rename, nickname: e.target.value })} /></Field>}
      </Modal>
    </div>
  );
}
