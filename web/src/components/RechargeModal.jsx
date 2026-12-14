// 通用充值弹窗（20 屏；04 / 找爆款横幅 / 侧栏积分块 / 积分页共用）。
// 2026-12-09 拍板：档位 3800 / 6800 / 9800 元，1 元 = 100 积分；不接在线支付，只记录意向 + 通知运营。
// 全站只有这个弹窗里出现「¥ / 元」。
import { useEffect, useState } from 'react';
import { Coins, Phone } from 'lucide-react';
import { ModalV, QrCode } from './kit.jsx';
import { AsyncButton } from './ui.jsx';
import { get, post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { count } from '../lib/format.js';

/** 档位金额和积分按流程图写成「3,800」「380,000」（千分位，不用「万」缩写） */
const money = (n) => Number(n || 0).toLocaleString('en-US');

const maskPhone = (p) => String(p || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');

export default function RechargeModal({ open, onClose }) {
  const { toastError } = useApp();
  const [opt, setOpt] = useState(null);
  const [pick, setPick] = useState(null);   // 选中的档位（元）
  const [custom, setCustom] = useState('');
  const [sent, setSent] = useState(null);   // 已提交的意向
  useEffect(() => {
    if (!open) return;
    get('/api/recharge/options').then((r) => { setOpt(r); setPick(r.tiers?.[0]?.yuan ?? null); setSent(null); setCustom(''); }).catch(() => {});
  }, [open]);
  const per = opt?.creditsPerYuan || 100;
  const yuan = custom ? Math.round(Number(custom) || 0) : pick;
  const credits = Math.round((yuan || 0) * per);
  const min = opt?.minYuan || 100;
  const submit = async () => {
    try { const r = await post('/api/recharge/intent', { yuan, tier: custom ? 'custom' : String(pick) }); setSent(r); }
    catch (e) { toastError(e); }
  };
  return (
    <ModalV open={open} onClose={onClose} title="充值积分" width={460}
      sub="选好档位，联系你的专属顾问完成充值；到账后作品会自动接着做。"
      footer={sent ? null : <AsyncButton variant="primary" size="lg" className="rc-submit" disabled={!yuan || yuan < min} onClick={submit}>联系专属顾问充值</AsyncButton>}>
      {!sent ? (
        <div className="rc">
          {(opt?.tiers || []).map((t) => (
            <button type="button" key={t.yuan} className={`rc-tier ${!custom && pick === t.yuan ? 'on' : ''}`} onClick={() => { setCustom(''); setPick(t.yuan); }}>
              <span className="rc-radio" />
              <b>¥{money(t.yuan)} 档</b>
              <span className="rc-credits">到账 {money(t.credits)} 积分</span>
            </button>
          ))}
          <div className={`rc-custom ${custom ? 'on' : ''}`}>
            <div className="row"><span className="muted sm">自定义金额（{min} 元起充）</span><span className="spacer" />
              {custom && Number(custom) >= min && <span className="rc-credits">到账 {money(credits)} 积分</span>}
            </div>
            <div className="row" style={{ marginTop: 8 }}>
              <input className="login-in" style={{ height: 38 }} inputMode="numeric" value={custom} placeholder={`${min} 起`}
                onChange={(e) => { setCustom(e.target.value.replace(/[^\d]/g, '')); }} />
            </div>
          </div>
        </div>
      ) : (
        <div className="rc-ok">
          <div className="rc-advisor">
            <div className="rc-qr">
              {opt?.advisor?.qr && /^https?:|^data:/.test(opt.advisor.qr) ? <img src={opt.advisor.qr} alt="顾问二维码" /> : <QrCode text={opt?.advisor?.qr || 'advisor'} size={132} />}
            </div>
            <div className="col gap-2 grow">
              <b>{opt?.advisor?.name || '专属顾问'}</b>
              {opt?.advisor?.phone && <span className="row gap-1 sm muted"><Phone size={13} />{maskPhone(opt.advisor.phone)}</span>}
              <span className="sm" style={{ color: 'var(--green)' }}>已通知顾问 · 一般 10 分钟内联系你</span>
            </div>
          </div>
          <div className="xs faint" style={{ marginTop: 10 }}>
            <Coins size={12} className="rc-coin" />{`${money(sent.intent.yuan)} 元 · 到账 ${money(sent.intent.credits)} 积分（顾问确认后到账）`}
          </div>
        </div>
      )}
    </ModalV>
  );
}
