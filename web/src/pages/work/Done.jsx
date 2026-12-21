// 22 成片页（按《理想成品流程图》）：同一时间点并排看原片和成片；这一版换了什么；标题能改；打包下载（zip）。
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Download, Copy, RotateCcw, FolderOpen, HardDriveDownload, Music, Subtitles, Pause, Play, Check } from 'lucide-react';
import { post, patch } from '../../lib/api.js';
import { useApp } from '../../lib/store.jsx';
import { AsyncButton, Button, Empty } from '../../components/ui.jsx';
import { ModalV, Tag } from '../../components/kit.jsx';
import { mmss } from '../../lib/format.js';
import { bgmUsedLabel } from '../../lib/bgm.js';
import MusicModal from '../../components/MusicModal.jsx';

/** 两个播放器同步：任一改动（播放 / 暂停 / 拖动）都带着另一边走 */
function TwinPlayers({ srcA, srcB, posterA, posterB, bgmLabel }) {
  const a = useRef(null); const b = useRef(null);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const lock = useRef(false);
  const sync = (from, to) => { if (lock.current || !from || !to) return; lock.current = true; try { if (Math.abs(to.currentTime - from.currentTime) > 0.12) to.currentTime = from.currentTime; } finally { lock.current = false; } };
  const toggle = () => {
    const x = a.current, y = b.current;
    if (!x) return;
    if (x.paused) { x.play().catch(() => {}); y?.play().catch(() => {}); setPlaying(true); } else { x.pause(); y?.pause(); setPlaying(false); }
  };
  return (
    <div className="twin">
      <div className="twin-col">
        <div className="row sm" style={{ justifyContent: 'space-between', marginBottom: 8 }}><b>原片</b><span className="xs faint">同一时间点 {mmss(t)}</span></div>
        <div className="vf twin-vf">
          <video ref={a} src={srcA} poster={posterA} playsInline preload="metadata"
            onTimeUpdate={(e) => { setT(e.currentTarget.currentTime); sync(e.currentTarget, b.current); }}
            onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} />
          <span className="ov badge-tl"><Music size={12} />原声</span>
          {!playing && <button type="button" className="ov play" onClick={toggle}>{playing ? <Pause size={18} /> : <Play size={18} />}</button>}
        </div>
      </div>
      <div className="twin-col">
        <div className="row sm" style={{ justifyContent: 'space-between', marginBottom: 8 }}><b style={{ color: 'var(--lav)' }}>你的成片</b><span className="xs faint">同一时间点 {mmss(t)}</span></div>
        <div className="vf twin-vf on">
          <video ref={b} src={srcB} poster={posterB} playsInline preload="metadata"
            onTimeUpdate={(e) => { if (playing) sync(e.currentTarget, a.current); }}
            onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} />
          <span className="ov badge-tl"><Music size={12} />{bgmLabel}</span>
          {!playing && <button type="button" className="ov play" onClick={toggle}>{playing ? <Pause size={18} /> : <Play size={18} />}</button>}
        </div>
      </div>
    </div>
  );
}

export default function Done({ p, reload }) {
  const { toast, toastError } = useApp();
  const nav = useNavigate();
  const r = (p.renders || []).find((x) => x.status === 'succeeded');
  const sc = p.script;
  const [title, setTitle] = useState(sc?.title || '');
  const [tags, setTags] = useState((sc?.hashtags || []).join(' '));
  const [savingTitle, setSavingTitle] = useState(false);
  const [bgm, setBgm] = useState(false);
  // 导出剪映工程（D98）：要客户电脑上剪映的「草稿位置」，记在本机，下次不用再填
  const [jy, setJy] = useState(false);
  const [jyRoot, setJyRoot] = useState(() => { try { return localStorage.getItem('lj.jianyingRoot') || ''; } catch { return ''; } });
  const [jyDone, setJyDone] = useState(false);
  const src = p.storyboard?.source;
  const bm = (p.benchmarks || []).find((b) => b.id === p.selectedBenchmarkId);
  const author = bm?.item?.author?.nickname;

  if (p.state === 'expired' || !r) {
    return <div className="card"><Empty title="这条已经过期了" desc="服务器只保存 15 天；电脑客户端里自动存的那份还在。"
      action={<AsyncButton variant="primary" icon={RotateCcw} onClick={async () => { try { const x = await post(`/api/projects/${p.id}/again`); nav(`/works/${x.projectId}`); } catch (e) { toastError(e); } }}>再做一条</AsyncButton>} /></div>;
  }
  const saveTitle = async () => {
    setSavingTitle(true);
    try { await patch(`/api/projects/${p.id}/script/title`, { title, hashtags: tags.split(/[\s,，]+/).filter(Boolean) }); await reload(); toast({ kind: 'success', title: '标题已保存' }); }
    catch (e) { toastError(e); } finally { setSavingTitle(false); }
  };
  // 这一版换了什么：只按这条作品的真实数据说（2026-12-17：背景 / 人物不选就是用原视频的；没口播不说「换成新说法」）
  const spoken = (sc?.lines || []).filter((l) => l.text).length;
  const looked = (p.looks?.items || []).filter((x) => x.binding).map((x) => `第 ${x.id} 套 ${x.binding.kind === 'plain' ? '普通衣服' : x.binding.name}`);
  const changed = [
    ['背景', p.sceneRef ? `换成你的背景图${p.sceneRef.name ? `「${p.sceneRef.name}」` : ''}` : p.sceneKeep ? '保持原视频的背景' : '换成和原视频相近的场景'],
    ['人物', p.person?.name ? `换成「${p.person.name}」` : '用原视频里的人'],
    looked.length ? ['衣服', looked.join('；')] : p.product?.productId ? ['产品', p.product.name || '你 @ 的产品'] : null,
    ['文案', spoken ? `${spoken} 句，全部换成新说法` : '原片没有人说话，不用文案'],
    ['字幕花字', p.settings?.subtitles === false ? '花字换成新文案，这一版不加字幕' : '位置不变，文字是新文案'],
    ['音乐', bgmUsedLabel(r.bgmUsed)], // M10：按这一版实际用的音乐说
  ].filter(Boolean);
  return (
    <div className="done3">
      <div className="done3-head">
        <div>
          <div className="h2" style={{ fontSize: 24 }}>成片好了，可以下载了</div>
          <div className="muted sm" style={{ marginTop: 4 }}>这条已自动保存在「我的作品」，随时能回来看。</div>
        </div>
        <div className="row gap-2" style={{ marginLeft: 'auto' }}>
          {r.localSaved && <span className="row gap-1 sm" style={{ color: 'var(--green)' }}><HardDriveDownload size={15} />已存到本地</span>}
          {r.localSaved && window.ljClient?.openSaveDir && <Button size="sm" variant="ghost" icon={FolderOpen} onClick={() => window.ljClient.openSaveDir()}>打开文件夹</Button>}
        </div>
      </div>
      <div className="done3-body">
        <TwinPlayers srcA={src?.url} srcB={r.videoUrl} posterA={src?.cover} posterB={r.coverUrl} bgmLabel={bgmUsedLabel(r.bgmUsed)} />
        <div className="done3-r">
          <div className="panel" style={{ padding: '14px 16px', borderRadius: 14, background: 'rgba(20,20,28,.7)', border: '1px solid var(--gline)' }}>
            <div className="xs faint">这一刻换了什么</div>
            <div className="done3-changed">
              {changed.map(([k, v]) => <span key={k}><i className="kdot" />{k}：{v}</span>)}
            </div>
          </div>
          <div className="panel" style={{ padding: '14px 16px', borderRadius: 14, background: 'rgba(20,20,28,.7)', border: '1px solid var(--gline)' }}>
            <div className="row" style={{ gap: 8 }}><b className="sm">发布标题</b><span className="xs faint">{title ? '已经写好，可以改' : '还没写，可以写一个'}</span></div>
            <input className="login-in" style={{ height: 38, marginTop: 8 }} value={title} onChange={(e) => setTitle(e.target.value)} onBlur={saveTitle} placeholder="写一个标题" />
            <input className="login-in" style={{ height: 32, marginTop: 6, fontSize: 12.5 }} value={tags} onChange={(e) => setTags(e.target.value)} onBlur={saveTitle} placeholder="#话题 #话题" />
          </div>
          <a className="btn primary lg" href={`/api/projects/${p.id}/download.zip`} style={{ width: '100%' }}><Download />下载</a>
          {/* 口播作品（D98）：无字版另外给，方便自己加字 / 进剪映改 */}
          {r?.cleanUrl && <a className="btn lg" href={r.cleanUrl} style={{ width: '100%' }}><Download />下载无字版（画面里没有字）</a>}
          {r?.hasPlan && <Button size="lg" style={{ width: '100%' }} icon={FolderOpen} onClick={() => { setJyDone(false); setJy(true); }}>导出剪映工程（字幕、花字、特效都能改）</Button>}
          <div className="row" style={{ gap: 10 }}>
            <Button style={{ flex: 1 }} icon={Copy} onClick={() => navigator.clipboard.writeText(`${title} ${tags}`.trim()).then(() => toast({ kind: 'success', title: '标题和话题已复制' }))}>复制标题和话题</Button>
            <Button style={{ flex: 1 }} icon={Music} onClick={() => setBgm(true)}>换音乐重新合成</Button>
          </div>
          <div className="xs faint">发布时请在抖音「高级设置」里打开「内容由 AI 生成」。</div>
          <button type="button" className="link-btn" onClick={async () => { try { const x = await post(`/api/projects/${p.id}/again`); nav(`/works/${x.projectId}`); } catch (e) { toastError(e); } }}>用同一条爆款再做一条</button>
        </div>
      </div>

      <ModalV open={jy} onClose={() => setJy(false)} title="导出剪映工程" sub="字幕、标题花字、产品标签、箭头、彩带特效都是单独一层，打开剪映就能改。"
        footer={jyDone ? <Button variant="primary" onClick={() => setJy(false)}>知道了</Button> : <>
          <Button variant="ghost" onClick={() => setJy(false)}>取消</Button>
          <Button variant="primary" disabled={!jyRoot.trim()} onClick={() => { const v = jyRoot.trim(); try { localStorage.setItem('lj.jianyingRoot', v); } catch (_) {} window.location.href = `/api/projects/${p.id}/jianying.zip?render=${r.id}&root=${encodeURIComponent(v)}`; setJyDone(true); }}>下载剪映工程</Button></>}>
        {!jyDone ? <div className="col gap-2">
          <div className="sm">先填一次剪映的<b>草稿位置</b>（以后记住，不用再填）：</div>
          <div className="xs faint">打开剪映专业版 → 右上角「全局设置」→「草稿位置」，把那一串路径复制过来。Windows 一般是：C:/Users/你的用户名/AppData/Local/JianyingPro/User Data/Projects/com.lveditor.draft</div>
          <input className="login-in" style={{ height: 38 }} value={jyRoot} onChange={(e) => setJyRoot(e.target.value)} placeholder="粘贴剪映的草稿位置" />
        </div> : <div className="col gap-2 sm">
          <div>正在下载压缩包。下载好以后：</div>
          <div>1. 把压缩包<b>解压到刚才填的草稿位置文件夹里</b>（解压出来是一个以作品名命名的文件夹）；</div>
          <div>2. 重新打开剪映，草稿列表里就能看到这条作品。</div>
          <div className="xs faint">字体用的是剪映自带的思源黑体，第一次打开剪映会自动下载字体和彩带特效。</div>
        </div>}
      </ModalV>
      <MusicModal open={bgm} onClose={() => setBgm(false)} project={p} onSaved={() => reload()} successText="正在重新合成"
        title="只改音乐，重新合成" sub="画面、分段、文案都不动，只换背景音乐再合成一遍。" saveText="重新合成" />

    </div>
  );
}
