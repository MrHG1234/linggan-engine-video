// 02 首次选行业（只出现一次）：10 张大卡片 5 列、可多选；之后在「设置 · 我的行业」里改。
import { useState } from 'react';
import { post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { AsyncButton } from '../components/ui.jsx';
import { IndustryPicker } from '../components/IndustryCards.jsx';

export default function Welcome() {
  const { account, refreshMe } = useApp();
  const [inds, setInds] = useState(account?.industries || []);
  const [about, setAbout] = useState(account?.about || '');
  return (
    <div className="welcome2">
      <div className="welcome2-h">欢迎，{account?.name || ''}</div>
      <p className="welcome2-s">先告诉我们你做哪一行，我们就去找你这一行的同行爆款（可以多选）</p>
      <IndustryPicker value={inds} onChange={setInds} />
      <div className="welcome2-about">
        <div className="welcome2-label">说说你卖什么（选填）</div>
        <input className="login-in" style={{ height: 48 }} value={about} onChange={(e) => setAbout(e.target.value)} placeholder="例如：粉底液、气垫这些底妆，还有自己牌子的香薰蜡烛和四件套" />
      </div>
      <div className="welcome2-foot">
        <span className="faint sm">已选 {inds.length} 个行业 · 以后可以在「设置」里改</span>
        <AsyncButton variant="primary" size="lg" style={{ width: 220 }} disabled={!inds.length} onClick={async () => { await post('/api/me/onboarding', { industries: inds, about }); await refreshMe(); }}>开始使用</AsyncButton>
      </div>
    </div>
  );
}
