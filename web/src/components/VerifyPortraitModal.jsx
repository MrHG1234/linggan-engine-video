// 14 屏 ②：本人认证扫码弹窗。二维码内容 = verifyUrl（还没出来时显示骨架）；
// 一直轮询这个人：通过了关窗并提示，没通过显示原因、可以重新认证。「稍后再说」只关窗，不影响使用。
import { useEffect, useRef, useState } from 'react';
import { get, post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { Button, AsyncButton, Skeleton } from './ui.jsx';
import { ModalV, QrCode } from './kit.jsx';

/** 人物卡上的认证状态：标签、按钮（start＝先发起再弹窗；open＝直接弹窗，不重新排任务）、没通过的原因 */
export function verifyInfo(x) {
  if (x.verified) return { tone: 'easy', tag: '已认证', ok: true };
  if (x.status === 'failed') return { tone: 'hard', tag: '没通过', action: 'start', label: '重新认证', error: x.error || '' };
  if (x.kind === 'virtual') return x.status === 'text_only' ? { tone: 'hard', tag: '未认证 · 可以用', action: 'start', label: '发起认证' } : { tone: 'hard', tag: '生效中' };
  if (x.status === 'pending' || x.status === 'liveness_pending') return { tone: 'hard', tag: '认证中 · 等扫码', action: 'open', label: '继续认证' };
  if (x.status === 'uploading') return { tone: 'hard', tag: '认证中' };
  return { tone: 'hard', tag: '未认证 · 可以用', action: 'start', label: '发起认证' };
}

/** 卡片按钮：发起 / 重新认证 → 排任务后弹窗；继续认证 → 直接弹窗。虚拟人物不用扫码，只提示。 */
export function useVerifyAction(load) {
  const { toast } = useApp();
  const [ver, setVer] = useState(null);
  const act = async (x) => {
    const info = verifyInfo(x);
    if (info.action === 'open') { setVer(x); return; }
    const r = await post(`/api/portraits/${x.id}/verify`);
    load?.();
    if (x.kind === 'real') setVer(r.portrait || x);
    else toast({ kind: 'success', title: '已提交，稍等一会儿就生效' });
  };
  return { ver, setVer, act };
}

export default function VerifyPortraitModal({ portrait, onClose, onChanged }) {
  const { toast } = useApp();
  const [cur, setCur] = useState(portrait);
  const last = useRef(portrait?.status);
  const id = portrait?.id;
  useEffect(() => { setCur(portrait); last.current = portrait?.status; }, [id]);
  useEffect(() => {
    if (!id) return undefined;
    let stop = false;
    let t;
    const tick = async () => {
      try {
        const x = (await get('/api/portraits')).portraits?.find((p) => p.id === id);
        if (stop) return;
        if (!x) { onClose?.(); return; }
        setCur(x);
        const changed = x.status !== last.current;
        last.current = x.status;
        if (x.status === 'active') { toast({ kind: 'success', title: `${x.name}已认证` }); onChanged?.(); onClose?.(); return; }
        if (changed) onChanged?.();
      } catch (_) { /* 网络抖一下：下一轮再拉 */ }
      if (!stop) t = setTimeout(tick, 1500);
    };
    tick();
    return () => { stop = true; clearTimeout(t); };
  }, [id]);
  if (!portrait) return null;
  const name = cur?.name || portrait.name || '本人';
  const failed = cur?.status === 'failed';
  // 只认这一次认证的链接：重新认证时旧链接还在库里，等新的出来再显示
  const url = cur?.status === 'liveness_pending' ? cur.verifyUrl : null;
  const retry = async () => {
    const r = await post(`/api/portraits/${portrait.id}/verify`);
    last.current = r.portrait?.status;
    if (r.portrait) setCur(r.portrait);
    onChanged?.();
  };
  return (
    <ModalV open onClose={onClose} title={`给${name}做本人认证`} width={540}
      footer={<><Button variant="ghost" onClick={onClose}>稍后再说</Button>{failed && <AsyncButton variant="primary" onClick={retry}>重新认证</AsyncButton>}</>}>
      <div className="row" style={{ gap: 20, alignItems: 'flex-start' }}>
        <div className="col" style={{ alignItems: 'center', gap: 8, flex: 'none' }}>
          {url ? <QrCode text={url} size={168} alt="认证二维码" /> : <Skeleton w={168} h={168} r={12} />}
          {url && <a className="xs" href={url} target="_blank" rel="noreferrer">在这台电脑上打开</a>}
        </div>
        <div className="col gap-3 grow" style={{ minWidth: 0 }}>
          <div className="sm" style={{ lineHeight: 1.7 }}>让{name}用自己的手机扫码，对着镜头眨眨眼、转转头，约 1 分钟。认证后每一段里的脸更稳。</div>
          {failed
            ? <div className="xs" style={{ color: 'var(--gold)', lineHeight: 1.7 }}>{cur.error || '这次没通过，可以重新认证'}</div>
            : <div className="row xs muted" style={{ gap: 8 }}><span className="spinner" />等{name}扫码…</div>}
        </div>
      </div>
    </ModalV>
  );
}
