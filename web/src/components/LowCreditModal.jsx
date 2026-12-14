// 04 首页 · 余额不足（弹窗，不是横幅）：不写门槛数字、不预估。
import { Coins } from 'lucide-react';
import { ModalV } from './kit.jsx';
import { count } from '../lib/format.js';

export default function LowCreditModal({ open, onClose, credits = 0, onRecharge }) {
  return (
    <ModalV open={open} onClose={onClose} width={420}>
      <div className="lc">
        <div className="lc-i"><Coins size={28} /></div>
        <div className="lc-h">余额不足，充值后继续</div>
        <p className="lc-p">{credits == null ? '余额不够这一笔了。充值到账后会自动接着做，之前做好的都还在。' : <>你现在有 <b>{count(credits)}</b> 积分。充值到账后会自动接着找，之前做的作品都还在。</>}</p>
        <div className="row" style={{ gap: 10, marginTop: 22 }}>
          <button type="button" className="btn" style={{ flex: 1 }} onClick={onClose}>稍后再说</button>
          <button type="button" className="btn primary" style={{ flex: 1.4 }} onClick={onRecharge}>去充值</button>
        </div>
      </div>
    </ModalV>
  );
}
