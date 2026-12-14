import { useState } from 'react';
import { post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { AsyncButton } from '../components/ui.jsx';
import { PageHead } from '../components/Shell.jsx';
import { IndustryPicker } from '../components/IndustryCards.jsx';

export default function Industry() {
  const { account, refreshMe, toast } = useApp();
  const [inds, setInds] = useState(account?.industries || []);
  const [about, setAbout] = useState(account?.about || '');
  return (
    <div className="page narrow">
      <PageHead title="我的行业" desc="没 @ 产品时，就按这里找同行爆款。" />
      <div className="card col gap-4"><IndustryPicker value={inds} onChange={setInds} />
        <div className="welcome2-label">说说你卖什么（选填）</div>
        <input className="login-in" value={about} onChange={(e) => setAbout(e.target.value)} placeholder="例如：粉底液、气垫这些底妆" />
        <div><AsyncButton variant="primary" disabled={!inds.length} onClick={async () => { await post('/api/me/onboarding', { industries: inds, about }); await refreshMe(); toast({ kind: 'success', title: '已保存' }); }}>保存</AsyncButton></div></div>
    </div>
  );
}
