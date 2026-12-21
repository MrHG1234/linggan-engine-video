// D85：选背景音乐（制作页合成前 / 成片页只换音乐重新合成 共用）。
// 三个选项：用原片音乐 / 用我自己的音乐（上传）/ 不要音乐。原片音乐分不干净时说清楚原因，让客户自己决定还用不用。
import { useEffect, useState } from 'react';
import { Check, AlertTriangle } from 'lucide-react';
import { post } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { AsyncButton } from './ui.jsx';
import { ModalV } from './kit.jsx';
import { RightsUpload } from './AssetModals.jsx';

/** 原片音乐这一项下面的说明 */
export function originalMusicNote(m) {
  if (!m) return '';
  if (m.plan === 'original' && m.whole) return '原片没有人说话，整段原声直接当背景音乐';
  if (m.plan === 'original' && m.residue) return '用从原片分出来的背景音乐（你已确认里面残留的说话声可以接受）';
  if (m.plan === 'original') return '用从原片分出来的背景音乐';
  return m.askText || '';
}

export default function MusicModal({ open, onClose, project, onSaved, title = '选背景音乐', sub, saveText = '就用这个', successText = '音乐选好了' }) {
  const { toast, toastError } = useApp();
  const m = project?.music || {};
  const [mode, setMode] = useState(m.mode === 'licensed' ? 'original' : m.mode || 'original');
  const [accept, setAccept] = useState(!!m.acceptResidue);
  const [asset, setAsset] = useState(m.assetId ? { id: m.assetId, name: m.assetName } : null);
  const [rights, setRights] = useState(false);
  useEffect(() => {
    if (!open) return;
    setMode(m.mode === 'licensed' ? 'original' : m.mode || 'original');
    setAccept(!!m.acceptResidue);
    setAsset(m.assetId ? { id: m.assetId, name: m.assetName } : null);
  }, [open]);
  const originalBlocked = mode === 'original' && m.plan === 'ask' && !accept;
  const save = async () => {
    if (mode === 'upload' && !asset) return toastError(new Error('先上传一段音乐'));
    if (originalBlocked) return toastError(new Error(m.canAccept ? '原片音乐有问题：勾选「仍然用」，或者换一个选项' : '原片音乐这次用不了，换一个选项'));
    try {
      const r = await post(`/api/projects/${project.id}/bgm`, { mode, ...(mode === 'upload' ? { assetId: asset.id } : {}), ...(mode === 'original' && accept ? { acceptResidue: true } : {}) });
      toast({ kind: 'success', title: successText });
      onSaved?.(r);
      onClose?.();
    } catch (e) { toastError(e); }
  };
  const Opt = ({ k, label, children }) => (
    <div className={`rc-tier ${mode === k ? 'on' : ''}`} style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, cursor: 'pointer' }} onClick={() => setMode(k)}>
      <div className="row" style={{ gap: 8 }}><span className="rc-radio" />{label}{mode === k && <Check size={14} style={{ marginLeft: 'auto', color: 'var(--accent)' }} />}</div>
      {mode === k && children}
    </div>
  );
  return (
    <ModalV open={open} onClose={onClose} title={title} sub={sub} width={520}>
      <div className="col" style={{ gap: 10 }}>
        <Opt k="original" label="用原片音乐">
          {m.plan === 'ask'
            ? (
              <div className="col" style={{ gap: 6 }} onClick={(e) => e.stopPropagation()}>
                <div className="xs" style={{ color: 'var(--gold, #b7791f)' }}><AlertTriangle size={12} style={{ verticalAlign: -2 }} /> {m.askText}</div>
                {m.canAccept
                  ? <label className="checkbox xs"><input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} /><span>我知道里面还有原来的说话声，仍然用这段</span></label>
                  : <div className="xs faint">这一项这次用不了，选下面两项之一。</div>}
              </div>
            )
            : <div className="xs faint">{originalMusicNote(m)}</div>}
        </Opt>
        <Opt k="upload" label="用我自己的音乐">
          <div onClick={(e) => e.stopPropagation()}>
            {asset && <div className="xs" style={{ marginBottom: 6 }}>已选：{asset.name || '我上传的音乐'}</div>}
            <RightsUpload kind="bgm" accept="audio/*,.mp3,.m4a,.wav,.aac" multiple={false} title={asset ? '换一段音乐' : '拖入音乐文件，或点击选择'} hint="MP3 / M4A / WAV，需是你有权使用的音乐"
              rights={rights} setRights={setRights} onUploaded={(a) => { const x = a?.[0]; if (x) setAsset({ id: x.id || x, name: x.name || '我上传的音乐' }); }} />
          </div>
        </Opt>
        <Opt k="none" label="不要音乐"><div className="xs faint">成片只有配音（原片没有口播的话就是无声）</div></Opt>
      </div>
      <div className="modalv-f"><AsyncButton variant="primary" onClick={save}>{saveText}</AsyncButton></div>
    </ModalV>
  );
}
