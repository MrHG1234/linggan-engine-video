// 01 登录（按《理想成品流程图》01 屏重写）：只能登录，没有注册入口；账号由专属顾问开通。
import { useState } from 'react';
import { Zap, ChevronRight, Check } from 'lucide-react';
import { post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';

/** 左侧两张斜放的示意卡（纯色卡 + 文字，不用真人照片） */
function DemoCard({ tone, lines, label, width, rotate, strong }) {
  return (
    <div style={{ width, transform: `rotate(${rotate}deg)` }}>
      <div className={`vf demo ${tone}`} style={{ width, boxShadow: strong ? '0 30px 60px -20px rgba(124,108,255,.6)' : undefined }}>
        <div className="demo-tx">
          {lines.map((l) => <span key={l}>{l}</span>)}
        </div>
      </div>
      <div className={`xs demo-cap ${strong ? 'on' : ''}`}>{label}</div>
    </div>
  );
}

export default function Auth() {
  const { setAccount, refreshMe, toast } = useApp();
  const [f, setF] = useState({ login: '', password: '' });
  const [remember, setRemember] = useState(true);
  const [err, setErr] = useState('');
  const [hint, setHint] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault(); setErr(''); setBusy(true);
    try { const r = await post('/api/auth/login', { ...f, remember }); setAccount(r.account); refreshMe(); }
    catch (x) { setErr(x.message); } finally { setBusy(false); }
  };
  const forgot = () => {
    const t = '请联系你的专属顾问重置密码';
    setHint(t);
    toast(t);
  };
  return (
    <div className="login">
      <section className="login-l">
        <div className="row" style={{ gap: 12 }}>
          <span className="mark"><Zap size={22} /></span>
          <div><b style={{ fontSize: 18 }}>灵感引擎</b><div className="login-sub">短视频版</div></div>
        </div>
        <div className="login-h1">一键做出<br />你的爆款视频</div>
        <p className="login-sub2">找同行爆款，换成你的人和产品</p>
        <div className="login-demo">
          <DemoCard tone="a" lines={['早八伪素颜', '一瓶搞定']} label="同行爆款" width={150} rotate={-4} />
          <ChevronRight size={34} className="login-arrow" />
          <DemoCard tone="b" lines={['通勤伪素颜', '一瓶就够']} label="你的成片" width={178} rotate={2} strong />
        </div>
      </section>
      <section className="login-r">
        <form className="login-card" onSubmit={submit}>
          <div className="login-card-h">欢迎回来</div>
          <div className="login-card-s">登录你的短视频版账号</div>
          <label className="login-label">账号</label>
          <input className="login-in" value={f.login} onChange={(e) => setF({ ...f, login: e.target.value })} placeholder="手机号或邮箱" autoComplete="username" autoFocus />
          <label className="login-label">密码</label>
          <input className="login-in" type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} placeholder="密码" autoComplete="current-password" />
          <div className="login-row">
            <button type="button" className="login-remember" onClick={() => setRemember((x) => !x)} aria-pressed={remember}>
              <span className={`check ${remember ? 'on' : ''}`}>{remember && <Check size={12} />}</span>在这台电脑上记住我
            </button>
            <button type="button" className="login-forgot" onClick={forgot}>忘记密码？</button>
          </div>
          {hint && <div className="login-hint">{hint}</div>}
          {err && <div className="login-err">{err}</div>}
          <button type="submit" className="btn primary lg login-btn" disabled={busy}>{busy ? '正在登录…' : '登录'}</button>
          <div className="login-foot">还没有账号？请联系你的专属顾问开通</div>
          <div className="login-legal">《用户协议》《隐私政策》</div>
        </form>
      </section>
    </div>
  );
}
