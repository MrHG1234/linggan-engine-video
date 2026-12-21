// Composer 里「+ 新加一个」：打开对应的上传窗，建好后把它 @ 进句子。首页、找爆款批量做、确认页、制作页共用。
import { forwardRef, useImperativeHandle, useState } from 'react';
import { ProductModal, PersonModal, SceneModal } from './AssetModals.jsx';
import VerifyPortraitModal from './VerifyPortraitModal.jsx';

const NewAssetBridge = forwardRef(function NewAssetBridge(_, ref) {
  const [st, setSt] = useState(null);
  const [ver, setVer] = useState(null);
  useImperativeHandle(ref, () => ({ open: (kind, insert) => setSt({ kind, insert }) }), []);
  return <>
    <ProductModal open={st?.kind === 'product'} onClose={() => setSt(null)} onSaved={(p) => st?.insert({ id: p.id, name: p.name })} />
    <PersonModal open={st?.kind === 'person' || st?.kind === 'voice'} onClose={() => setSt(null)} onSaved={(p) => st?.insert(st.kind === 'voice' ? { id: `clone:${p.id}`, name: `${p.name}的声音` } : { id: p.id, name: p.name })} onVerify={setVer} />
    <SceneModal open={st?.kind === 'scene'} onClose={() => setSt(null)} onSaved={(a) => st?.insert({ id: a.id, name: a.name })} />
    <VerifyPortraitModal portrait={ver} onClose={() => setVer(null)} />
  </>;
});

export default NewAssetBridge;
