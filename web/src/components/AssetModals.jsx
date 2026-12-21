// 上传窗（补充说明 2 §4）：权利声明勾选在上传区「上方」；要求全是软提醒——不合格当场温和提示，坚持也能保存。
import { useEffect, useRef, useState } from 'react';
import { Mic, Square, Video, Image as ImageIcon, CheckCircle2, Info } from 'lucide-react';
import { api, post, put, patch, upload } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { Modal, Button, AsyncButton, Field, Dropzone, Alert, Segmented } from './ui.jsx';

export const REQ = {
  person: ['1 张正脸 + 2~3 张不同角度（左右侧脸约 45°、半身或全身各一张），每张都要和别的不一样', '光线明亮均匀，脸上没有大块阴影，不要逆光', '只拍本人一个人；不戴墨镜、口罩、帽檐压脸，头发别挡眼睛', '不要美颜滤镜，不要大幅修图', '背景越简单越好；衣服避开大 LOGO、大字和密集花纹', 'JPG / PNG，单张不超过 10MB，短边 1080 像素以上效果最好'],
  selfie: ['5 秒左右就够（长了自动只取中间 5 秒），手机竖屏、一镜到底', '正对镜头自然说话，说什么都行；脸清楚、光线亮，拍到胸口以上', '画面里只有这一个人；不要字幕、贴纸、水印，不要背景音乐', '衣服上最好不要有印字、徽章、logo（会被照着画进视频里）', '口播作品会拿这段视频当模特参考；没单独上传声音样本时，也用视频里的声音', 'MP4 / MOV，不超过 200MB'],
  voice: ['15~30 秒，只有你一个人的声音', '安静的房间，嘴离麦克风 50 厘米以内；不要背景音乐、回声、风扇声', '用平时口播的语气，吐字清楚，别刻意压嗓子，也别念得太平', '录完听一遍，把口误、咳嗽、杂音剪掉或重录', 'WAV 最好，MP3 / M4A 也行，不超过 10MB'],
  product: ['最好拍一段产品视频：手机对着产品慢慢转一圈（或转动产品），10~30 秒，系统会自动截出多个角度的产品图', '也可以传图：正面、侧面、背面各一张，再加 1~2 张细节特写（LOGO、刻字、接口、质地）', '最好再来 1 张拿在手上或正在使用的图', '白底或干净的背景，对焦清楚，不反光、不过曝', '颜色要真实，不加滤镜', '填一句不能变的地方，比如「瓶身蓝色、LOGO 在正中」', '图片 JPG / PNG，短边 1080 像素以上；视频 MP4 / MOV'],
};
const READ_SCRIPT = '大家好，今天给大家分享一个我自己一直在用的好东西。它最打动我的地方，是用起来特别顺手，细节也做得很用心。如果你也在找类似的，不妨先收藏起来，有问题可以在评论区问我。';

export function Requirements({ kind, title }) {
  return <details className="reqs" open={kind !== 'voice'}><summary><Info size={13} />{title || '怎么拍效果最好'}</summary><ul>{REQ[kind].map((t) => <li key={t}>{t}</li>)}</ul></details>;
}
export function Tips({ tips }) { return tips?.length ? <div className="soft-tips">{tips.map((t) => <div key={t}>· {t}</div>)}<div className="xs subtle">只是建议，不改也能保存。</div></div> : null; }

/** 权利声明（放在上传区上方）+ 上传区 */
export function RightsUpload({ kind, accept, multiple = true, title, hint, rights, setRights, voiceRights, setVoiceRights, onUploaded, onBusy }) {
  const { meta, toastError } = useApp();
  const [busy, setBusy] = useState(false);
  const [pct, setPct] = useState(0);
  /** 带进度的上传（XHR 才能拿到 progress） */
  const send = (fd) => new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/assets');
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) setPct(Math.round((e.loaded / e.total) * 100)); };
    xhr.onload = () => { try { const d = JSON.parse(xhr.responseText || '{}'); if (xhr.status >= 200 && xhr.status < 300) resolve(d); else reject(new Error(d?.error?.message || '上传失败')); } catch (err) { reject(err); } };
    xhr.onerror = () => reject(new Error('网络断了，重试一下'));
    xhr.send(fd);
  });
  const go = async (files) => {
    if (!rights) return toastError(new Error('先勾选上面的「我确认这些素材是我本人的，或已获得授权」'));
    if (kind === 'voice' && !voiceRights) return toastError(new Error('先勾选「这是我本人的声音，或已获本人授权」'));
    setBusy(true); onBusy?.(true); setPct(0);
    try {
      const fd = new FormData(); fd.append('rights', 'true'); fd.append('kind', kind); if (kind === 'voice') fd.append('voiceRights', 'true');
      for (const f of files) fd.append('file', f, f.name || `录音.webm`);
      const r = await send(fd);
      onUploaded(r.assets, Object.values(r.tips || {}).flat());
    } catch (e) { toastError(e); } finally { setBusy(false); onBusy?.(false); setPct(0); }
  };
  return (
    <div className="col gap-2">
      <label className="checkbox"><input type="checkbox" checked={rights} onChange={(e) => setRights(e.target.checked)} /><span>{meta?.rightsText || '我确认这些素材是我本人的，或已获得授权。'}</span></label>
      {kind === 'voice' && <label className="checkbox"><input type="checkbox" checked={voiceRights} onChange={(e) => setVoiceRights(e.target.checked)} /><span>{meta?.voiceRightsText || '这是我本人的声音，或已获本人授权。'}</span></label>}
      <Dropzone onFiles={go} accept={accept} multiple={multiple} title={busy ? `上传中 ${pct}%` : title} hint={busy ? '别关窗口，马上就好' : hint} />
    </div>
  );
}

/** 现场录一段（给朗读稿） */
function Recorder({ onDone }) {
  const [rec, setRec] = useState(null);
  const [sec, setSec] = useState(0);
  const { toastError } = useApp();
  useEffect(() => { if (!rec) return; const t = setInterval(() => setSec((s) => s + 1), 1000); return () => clearInterval(t); }, [rec]);
  const start = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mr = new MediaRecorder(stream); const chunks = [];
      mr.ondataavailable = (e) => chunks.push(e.data);
      mr.onstop = () => { stream.getTracks().forEach((t) => t.stop()); onDone(new File([new Blob(chunks, { type: mr.mimeType })], `现场录音.${/mp4/.test(mr.mimeType) ? 'm4a' : 'webm'}`, { type: mr.mimeType })); };
      mr.start(); setSec(0); setRec(mr);
    } catch (e) { toastError(new Error('没拿到麦克风权限，可以直接上传录好的文件')); }
  };
  return (
    <div className="recorder">
      <div className="xs subtle">朗读稿（照着念，用平时口播的语气）：</div>
      <div className="read-script">{READ_SCRIPT}</div>
      {rec ? <Button icon={Square} onClick={() => { rec.stop(); setRec(null); }}>录好了（{sec} 秒）</Button> : <Button icon={Mic} onClick={start}>现场录一段</Button>}
    </div>
  );
}

/** 背景图（场景）：一张图，传好就能当背景参考用（2026-12-17）；存进素材库 · 场景 */
export function SceneModal({ open, onClose, onSaved }) {
  const [rights, setRights] = useState(false);
  return (
    <Modal open={open} onClose={onClose} title="上传一张背景图" subtitle="成片的背景会换成这张图里的场景，人物的站位和机位照原视频。">
      <div className="col gap-2">
        <div className="xs subtle">· 拍一张没有人的场景，横竖都行，光线和原视频接近效果最好<br />· 会存进素材库的「场景」，下次可以直接选</div>
        <RightsUpload kind="scene" accept="image/*" multiple={false} title="点这里或把图拖进来" hint="jpg / png" rights={rights} setRights={setRights}
          onUploaded={(assets) => { const a = assets?.[0]; if (a) { onSaved?.({ id: a.id, name: a.name || '背景图' }); onClose?.(); } }} />
      </div>
    </Modal>
  );
}

/** 我的产品：产品图 3~8 张 + 名称 + 一句卖点 + 一句不能变的地方 */
export function ProductModal({ open, onClose, product, onSaved }) {
  const { toast } = useApp();
  const [f, setF] = useState({ name: '', sellingPoint: '', immutable: '', images: [] });
  const [rights, setRights] = useState(false);
  const [tips, setTips] = useState([]);
  const [uploading, setUploading] = useState(false);
  useEffect(() => { if (open) { setF(product ? { name: product.name, sellingPoint: product.sellingPoint, immutable: product.immutable, images: product.images } : { name: '', sellingPoint: '', immutable: '', images: [] }); setTips([]); } }, [open, product?.id]);
  const save = async () => {
    const body = { name: f.name, sellingPoint: f.sellingPoint, immutable: f.immutable, assetIds: f.images.map((x) => x.id) };
    const r = product ? await put(`/api/products/${product.id}`, body) : await post('/api/products', body);
    if (r.tips?.length) toast({ title: '已保存', body: r.tips.join('；') });
    onSaved?.(r.product); onClose();
  };
  return (
    <Modal open={open} onClose={onClose} wide title={product ? '改一下这个产品' : '新加一个产品'}
      footer={<><Button variant="ghost" onClick={onClose}>取消</Button><AsyncButton variant="primary" disabled={!f.name.trim() || uploading} onClick={save}>{uploading ? '上传中…' : '保存'}</AsyncButton></>}>
      <div className="col gap-4">
        <div className="grid grid-2">
          <Field label="名称"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="例如：和田玉手镯" /></Field>
          <Field label="一句卖点"><input className="input" value={f.sellingPoint} onChange={(e) => setF({ ...f, sellingPoint: e.target.value })} placeholder="例如：白玉温润细腻，圈口可选" /></Field>
        </div>
        <Field label="一句不能变的地方"><input className="input" value={f.immutable} onChange={(e) => setF({ ...f, immutable: e.target.value })} placeholder="比如「瓶身蓝色、LOGO 在正中」" /></Field>
        <div className="label">产品图或产品视频（图片 3~8 张；视频会自动截出多个角度）</div>
        <Alert tone="brand">若要保持高产品还原度，请尽可能上传产品视频或多角度图片</Alert>
        <Requirements kind="product" />
        <div className="thumb-grid">{f.images.map((a) => <div key={a.id} className="thumb selected"><img src={a.url} alt="" /><button className="x" onClick={() => setF({ ...f, images: f.images.filter((x) => x.id !== a.id) })}>×</button></div>)}</div>
        {f.images.length > 0 && f.images.length < 3 && <div className="soft-tips">· 再补几个角度（侧面、背面、细节），产品会还原得更准。不补也能保存。</div>}
        <Tips tips={tips} />
        <RightsUpload kind="product" accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime" title="拖入产品图或产品视频，或点击选择" hint="视频上传后会自动截出几张不同角度的产品图" rights={rights} setRights={setRights} onBusy={setUploading}
          onUploaded={(assets, t) => { setF((x) => ({ ...x, images: [...x.images, ...assets].slice(0, 8) })); setTips(t); }} />
      </div>
    </Modal>
  );
}

/** 我的人物：照片 3~4 张或一段 5 秒说话视频（至少一样）+ 声音样本（选填）+ 本人认证（推荐，可跳过） */
export function PersonModal({ open, onClose, person, onSaved, onVerify, focus }) {
  const { meta, toast, toastError } = useApp();
  const [kind, setKind] = useState('real');
  const [name, setName] = useState('');
  const [signer, setSigner] = useState('');
  const [photos, setPhotos] = useState([]);
  const [video, setVideo] = useState(null);
  const [voice, setVoice] = useState(null);
  const [rights, setRights] = useState(false);
  const [voiceRights, setVoiceRights] = useState(false);
  const [consent, setConsent] = useState(false);
  const [tips, setTips] = useState([]);
  const [uploading, setUploading] = useState(false);
  useEffect(() => { if (open) { setKind(person?.kind || 'real'); setName(person?.name || ''); setPhotos(person?.images || []); setVideo(person?.video || null); setVoice(person?.voice || null); setTips([]); setConsent(!!person); } }, [open, person?.id]);
  const uploadVoiceFile = async (file) => {
    if (!rights || !voiceRights) return toastError(new Error('先勾选上面两条声明'));
    const fd = new FormData(); fd.append('rights', 'true'); fd.append('voiceRights', 'true'); fd.append('kind', 'voice'); fd.append('file', file, file.name);
    try { const r = await api('/api/assets', { method: 'POST', form: fd }); setVoice(r.assets[0]); setTips(Object.values(r.tips || {}).flat()); } catch (e) { toastError(e); }
  };
  const save = async (verify) => {
    const media = { videoAssetId: video?.id || null, ...(voice && voice.id !== person?.voice?.id ? { voiceAssetId: voice.id } : {}) };
    let r;
    if (person) r = await patch(`/api/portraits/${person.id}`, { name, assetIds: photos.map((x) => x.id), ...media });
    else r = await post('/api/portraits', { kind, name, signerName: signer, assetIds: photos.map((a) => a.id), consent, aigcDeclared: consent, verify, ...media });
    if (r.tips?.length) toast({ title: '已保存', body: r.tips.join('；') });
    onSaved?.(r.portrait); onClose();
    // 「保存并做本人认证」：交给上层弹扫码窗（没开通认证时服务端直接记成 text_only，不弹）
    if (verify && !person && kind === 'real' && r.portrait && r.portrait.status !== 'text_only') onVerify?.(r.portrait);
  };
  // 照片和说话视频至少有一样（2026-12-19 D95：只传一段说话视频也能当模特）
  const ready = (photos.length > 0 || !!video) && name.trim() && (person || (consent && (kind === 'virtual' || signer)));
  return (
    <Modal open={open} onClose={onClose} wide title={person ? `改一下「${person.name}」` : '新加一个人物'} subtitle="视频里的人会换成这个人。@ 这个人时会带出他的脸、动作和声音。"
      footer={<><Button variant="ghost" onClick={onClose}>取消</Button>
        {!person && kind === 'real' && <AsyncButton disabled={!ready} onClick={() => save(false)}>先不认证，直接用</AsyncButton>}
        <AsyncButton variant="primary" disabled={!ready} onClick={() => save(true)}>{!person && kind === 'real' ? '保存并做本人认证' : '保存'}</AsyncButton></>}>
      <div className="col gap-4">
        {!person && <Segmented value={kind} onChange={setKind} options={[{ value: 'real', label: '真人（我本人 / 已授权的人）' }, { value: 'virtual', label: '虚拟模特（AI 形象）' }]} />}
        <div className="grid grid-2">
          <Field label="名字"><input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：店主阿珍" /></Field>
          {!person && kind === 'real' && <Field label="授权人姓名（本人签）"><input className="input" value={signer} onChange={(e) => setSigner(e.target.value)} /></Field>}
        </div>
        <label className="checkbox"><input type="checkbox" checked={rights} onChange={(e) => setRights(e.target.checked)} /><span>{meta?.rightsText}</span></label>

        <div className="asset-sec">
          <div className="row"><ImageIcon size={16} /><b>人物照片（3~4 张，必填）</b></div>
          <Requirements kind="person" />
          <div className="thumb-grid">{photos.map((a) => <div key={a.id} className="thumb selected"><img src={a.url} alt="" /><button className="x" onClick={() => setPhotos(photos.filter((x) => x.id !== a.id))}>×</button></div>)}</div>
          {photos.length > 0 && photos.length < 3 && <div className="soft-tips">· 建议 3~4 张：1 张正脸 + 2~3 张不同角度。不补也能保存。</div>}
          <RightsUpload kind="person" accept="image/jpeg,image/png,image/webp" title="拖入人物照片" rights={rights} setRights={setRights} onUploaded={(a, t) => { setPhotos((x) => [...x, ...a].slice(0, 6)); setTips(t); }} />
        </div>

        <div className="asset-sec">
          <div className="row"><Video size={16} /><b>说话视频（选填，推荐：模特最像）</b>{video && <span className="xs" style={{ color: 'var(--success)' }}><CheckCircle2 size={12} /> 已上传</span>}</div>
          <Requirements kind="selfie" title="怎么拍" />
          {video?.url && <video src={video.url} controls style={{ width: 160, borderRadius: 10 }} />}
          <RightsUpload kind="selfie" accept="video/mp4,video/quicktime" multiple={false} title="拖入说话视频" rights={rights} setRights={setRights} onUploaded={(a, t) => { setVideo(a[0]); setTips(t); }} />
        </div>

        <div className="asset-sec">
          <div className="row"><Mic size={16} /><b>声音样本（选填）</b>{voice && <span className="xs" style={{ color: 'var(--success)' }}><CheckCircle2 size={12} /> 已上传</span>}{person?.voiceStatus === 'ready' && <span className="xs subtle">「{person.name}的声音」已可用</span>}</div>
          <div className="xs muted">用来做出你自己的声音，配音时 @ 就能选（可以用 A 的脸配 B 的声音）。</div>
          <Requirements kind="voice" title="怎么录" />
          <label className="checkbox"><input type="checkbox" checked={voiceRights} onChange={(e) => setVoiceRights(e.target.checked)} /><span>{meta?.voiceRightsText || '这是我本人的声音，或已获本人授权。'}</span></label>
          {voice?.url && <audio src={voice.url} controls />}
          <div className="row top wrap gap-4">
            <div className="grow"><RightsUpload kind="voice" accept="audio/*" multiple={false} title="拖入录音文件" rights={rights} setRights={setRights} voiceRights={voiceRights} setVoiceRights={setVoiceRights} onUploaded={(a, t) => { setVoice(a[0]); setTips(t); }} /></div>
            <Recorder onDone={uploadVoiceFile} />
          </div>
        </div>
        <Tips tips={tips} />

        {!person && (kind === 'real' ? <>
          <div className="code" style={{ maxHeight: 110 }}>{meta?.portraitConsentText}</div>
          <label className="checkbox"><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /><span>我已阅读并同意《肖像使用授权书》</span></label>
          <Alert tone="brand" title="推荐：做一次本人认证，换脸效果更稳">约 1 分钟，用手机扫码。赶时间也可以「先不认证，直接用」，之后随时补。</Alert>
        </> : <label className="checkbox"><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /><span>我确认这是 AI 形象，不对应任何真实存在的人</span></label>)}
      </div>
    </Modal>
  );
}

/** 素材库：店铺环境、LOGO、场景等图片或视频片段 */
export function MaterialUpload({ onUploaded }) {
  const [rights, setRights] = useState(false);
  return <RightsUpload kind="material" accept="image/*,video/*" title="拖入图片或视频片段（店铺环境、LOGO、场景…）" rights={rights} setRights={setRights} onUploaded={onUploaded} />;
}
