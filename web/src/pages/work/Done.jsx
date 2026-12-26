// 22 成片页（按《理想成品流程图》）：原片和成片各自能单独播；底下分段能单独看、单独重做；这一版换了什么；标题能改；
// 显眼的主动作只留「下载成片」和「导出到剪映」，其它收进「更多」。导出剪映在桌面客户端里点一下直接放进草稿位置。
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Download, Copy, RotateCcw, FolderOpen, HardDriveDownload, Music, Pause, Play, ChevronDown, ChevronRight } from 'lucide-react';
import { post, patch } from '../../lib/api.js';
import { useApp } from '../../lib/store.jsx';
import { AsyncButton, Button, Empty } from '../../components/ui.jsx';
import { ModalV } from '../../components/kit.jsx';
import { mmss } from '../../lib/format.js';
import { bgmUsedLabel } from '../../lib/bgm.js';
import MusicModal from '../../components/MusicModal.jsx';
import DoneSegments from './DoneSegments.jsx';

/** 原片和成片各自独立播放：每列有自己的播放/暂停键，也能拖进度；想看两边一起走再打开「同步播放」 */
function TwinPlayers({ srcA, srcB, posterA, posterB, bgmLabel }) {
  const a = useRef(null); const b = useRef(null);
  const [pa, setPa] = useState(false), [pb, setPb] = useState(false);
  const [ta, setTa] = useState(0), [tb, setTb] = useState(0);
  const [syncOn, setSyncOn] = useState(false);
  const lock = useRef(false);
  const other = (which) => (which === 'a' ? b.current : a.current);
  const toggle = (which) => {
    const v = which === 'a' ? a.current : b.current;
    if (!v) return;
    if (v.paused) { v.play().catch(() => {}); if (syncOn) other(which)?.play().catch(() => {}); }
    else { v.pause(); if (syncOn) other(which)?.pause(); }
  };
  const sync = (which, from) => {
    if (!syncOn || lock.current || !from) return;
    const to = other(which);
    if (!to) return;
    lock.current = true;
    try { if (Math.abs(to.currentTime - from.currentTime) > 0.2) to.currentTime = from.currentTime; } finally { lock.current = false; }
  };
  const onPlay = (which) => {
    if (which === 'a') setPa(true); else setPb(true);
    if (syncOn) other(which)?.play().catch(() => {});
  };
  const onPause = (which) => {
    if (which === 'a') setPa(false); else setPb(false);
    if (syncOn) other(which)?.pause();
  };
  const turnSync = () => {
    setSyncOn((on) => {
      const next = !on;
      if (next && a.current && b.current) {
        b.current.currentTime = a.current.currentTime;
        if (!a.current.paused) b.current.play().catch(() => {});
      }
      return next;
    });
  };
  return (
    <div>
      <div className="row" style={{ gap: 8, marginBottom: 8 }}>
        <span className="xs faint">{syncOn ? '两边一起播、一起停' : '两边各自播放，互不影响'}</span>
        <button type="button" className={`chip ${syncOn ? 'on' : ''}`} style={{ marginLeft: 'auto' }} onClick={turnSync}>同步播放</button>
      </div>
      <div className="twin">
        <div className="twin-col">
          <div className="row sm" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
            <b>原片</b>
            <div className="row" style={{ gap: 6 }}>
              <span className="xs faint tnum">{mmss(ta)}</span>
              <button type="button" className="btn sm icon" onClick={() => toggle('a')} aria-label={pa ? '暂停原片' : '播放原片'} title={pa ? '暂停原片' : '播放原片'}>{pa ? <Pause size={14} /> : <Play size={14} />}</button>
            </div>
          </div>
          <div className="vf twin-vf">
            <video ref={a} src={srcA} poster={posterA} controls playsInline preload="metadata"
              onTimeUpdate={(e) => { setTa(e.currentTarget.currentTime); sync('a', e.currentTarget); }}
              onPlay={() => onPlay('a')} onPause={() => onPause('a')} />
            <span className="ov badge-tl"><Music size={12} />原声</span>
            {!pa && <button type="button" className="ov play" onClick={() => toggle('a')} aria-label="播放原片"><Play size={18} /></button>}
          </div>
        </div>
        <div className="twin-col">
          <div className="row sm" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
            <b style={{ color: 'var(--lav)' }}>你的成片</b>
            <div className="row" style={{ gap: 6 }}>
              <span className="xs faint tnum">{mmss(tb)}</span>
              <button type="button" className="btn sm icon" onClick={() => toggle('b')} aria-label={pb ? '暂停成片' : '播放成片'} title={pb ? '暂停成片' : '播放成片'}>{pb ? <Pause size={14} /> : <Play size={14} />}</button>
            </div>
          </div>
          <div className="vf twin-vf on">
            <video ref={b} src={srcB} poster={posterB} controls playsInline preload="metadata"
              onTimeUpdate={(e) => { setTb(e.currentTarget.currentTime); sync('b', e.currentTarget); }}
              onPlay={() => onPlay('b')} onPause={() => onPause('b')} />
            <span className="ov badge-tl"><Music size={12} />{bgmLabel}</span>
            {!pb && <button type="button" className="ov play" onClick={() => toggle('b')} aria-label="播放成片"><Play size={18} /></button>}
          </div>
        </div>
      </div>
    </div>
  );
}

const readJyRoot = () => { try { return (localStorage.getItem('lj.jianyingRoot') || '').trim(); } catch (_) { return ''; } };
const guessJyRoot = () => {
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  if (/Mac/i.test(ua)) return '~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft';
  return '';
};

export default function Done({ p, reload }) {
  const { toast, toastError } = useApp();
  const nav = useNavigate();
  const r = (p.renders || []).find((x) => x.status === 'succeeded');
  const sc = p.script;
  const [title, setTitle] = useState(sc?.title || '');
  const [tags, setTags] = useState((sc?.hashtags || []).join(' '));
  const [savingTitle, setSavingTitle] = useState(false);
  const [bgm, setBgm] = useState(false);
  const [more, setMore] = useState(false);
  // 导出到剪映：要客户电脑上剪映的「草稿位置」，记在本机，下次点一下直接导出
  const [jy, setJy] = useState(false);
  const [jyRoot, setJyRoot] = useState(readJyRoot);
  const [jyDone, setJyDone] = useState(false);
  const [jyBusy, setJyBusy] = useState(false);
  const [jyByClient, setJyByClient] = useState(false);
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
  const looked = (p.looks?.items || []).filter((x) => x.binding).map((x) => `第 ${x.id} 套 ${x.binding.kind === 'plain' ? (x.role === '变装前' ? '和原视频一样' : '普通衣服') : x.binding.name}`);
  const changed = [
    ['背景', p.sceneRef ? `换成你的背景图${p.sceneRef.name ? `「${p.sceneRef.name}」` : ''}` : p.sceneKeep ? '保持原视频的背景' : '换成和原视频相近的场景'],
    ['人物', p.person?.name ? `换成「${p.person.name}」` : '用原视频里的人'],
    looked.length ? ['衣服', looked.join('；')] : p.product?.productId ? ['产品', p.product.name || '你 @ 的产品'] : null,
    p.looks?.trim ? ['长度', `原视频换了 ${p.looks.trim.from} 套，${p.looks.trim.capped ? '一条最多' : '按你选的衣服'}做了前 ${p.looks.trim.to} 套`] : null,
    ['文案', spoken ? `${spoken} 句，全部换成新说法` : '原片没有人说话，不用文案'],
    ['字幕花字', p.textsKept ? '照原视频放回去，一字不改' : p.textsErased && !spoken ? '原片上的字去掉了，没有加新的' : p.settings?.subtitles === false ? '花字换成新文案，这一版不加字幕' : '位置不变，文字是新文案'],
    ['音乐', bgmUsedLabel(r.bgmUsed)], // M10：按这一版实际用的音乐说
  ].filter(Boolean);

  /** 真正把剪映工程交出去：桌面客户端里直接放进草稿位置；浏览器里下载压缩包并说明怎么放 */
  const runJy = async (rootRaw, { fromModal = false } = {}) => {
    const root = String(rootRaw || '').trim();
    if (!root) return false;
    setJyBusy(true);
    try {
      if (window.ljClient?.installJianyingDraft) {
        const res = await window.ljClient.installJianyingDraft({ projectId: p.id, renderId: r.id, root });
        if (!res?.ok) { toast({ kind: 'error', title: res?.error || '剪映工程没装进去，稍后再试' }); return false; }
        try { localStorage.setItem('lj.jianyingRoot', root); } catch (_) {}
        if (fromModal) { setJyByClient(true); setJyDone(true); setJy(true); }
        else { setJy(false); toast({ kind: 'success', title: '已经放进剪映的草稿列表', body: '重新打开剪映就能看到这条作品' }); }
        return true;
      }
      try { localStorage.setItem('lj.jianyingRoot', root); } catch (_) {}
      window.location.href = `/api/projects/${p.id}/jianying.zip?render=${encodeURIComponent(r.id)}&root=${encodeURIComponent(root)}`;
      setJyByClient(false); setJyDone(true); setJy(true);
      return true;
    } catch (e) { toastError(e); return false; }
    finally { setJyBusy(false); }
  };
  /** 点「导出到剪映」：记住了草稿位置就直接开始；第一次才弹一下确认位置 */
  const openJianying = async () => {
    const saved = readJyRoot();
    if (saved) { await runJy(saved); return; }
    setJyDone(false);
    setJy(true);
    if (!jyRoot) {
      let d = '';
      try { d = (await window.ljClient?.jianyingDefaultRoot?.()) || ''; } catch (_) { d = ''; }
      setJyRoot(d || guessJyRoot());
    }
  };

  return (
    <div className="done3">
      <div className="done3-head">
        <div>
          <div className="h2" style={{ fontSize: 24 }}>{r.checks?.length ? '成片做好了，有几处可能没换好' : '成片好了，可以下载了'}</div>
          <div className="muted sm" style={{ marginTop: 4 }}>这条已自动保存在「我的作品」，随时能回来看。</div>
          {r.checks?.length > 0 && (
            <div className="sm" role="status" style={{ marginTop: 10, padding: '10px 14px', borderRadius: 12, background: 'rgba(255,200,92,.08)', border: '1px solid rgba(255,200,92,.35)', lineHeight: 1.7 }}>
              <b>发布前先看一眼这几处：</b>
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{r.checks.map((x) => <li key={x}>{x}</li>)}</ul>
              <div className="xs faint" style={{ marginTop: 4 }}>自动检查也会看错，以你看到的为准；确实没换好，可以在下面单独重做那一段。</div>
            </div>
          )}
        </div>
        <div className="row gap-2" style={{ marginLeft: 'auto' }}>
          {r.localSaved && <span className="row gap-1 sm" style={{ color: 'var(--green)' }}><HardDriveDownload size={15} />已存到本地</span>}
        </div>
      </div>
      <div className="done3-body">
        <div style={{ minWidth: 0 }}>
          <TwinPlayers srcA={src?.url} srcB={r.videoUrl} posterA={src?.cover} posterB={r.coverUrl} bgmLabel={bgmUsedLabel(r.bgmUsed)} />
          <DoneSegments p={p} reload={reload} onMaking={() => nav(`/works/${p.id}?view=making`)} />
        </div>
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
          <a className="btn primary lg" href={`/api/projects/${p.id}/download.zip`} style={{ width: '100%' }}><Download />下载成片</a>
          {r?.hasPlan && <Button size="lg" style={{ width: '100%' }} icon={FolderOpen} loading={jyBusy} onClick={openJianying}>导出到剪映</Button>}
          <button type="button" className="link-btn xs" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, alignSelf: 'flex-start' }} onClick={() => setMore((x) => !x)}>
            更多{more ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
          {more && (
            <div className="col gap-2" style={{ alignItems: 'flex-start' }}>
              {r?.cleanUrl && <a className="link-btn sm" href={r.cleanUrl}><Download size={13} style={{ verticalAlign: -2 }} /> 下载无字版（画面里没有字）</a>}
              <button type="button" className="link-btn sm" onClick={() => navigator.clipboard.writeText(`${title} ${tags}`.trim()).then(() => toast({ kind: 'success', title: '标题和话题已复制' }))}><Copy size={13} style={{ verticalAlign: -2 }} /> 复制标题和话题</button>
              <button type="button" className="link-btn sm" onClick={() => setBgm(true)}><Music size={13} style={{ verticalAlign: -2 }} /> 换音乐重新合成</button>
              {r.localSaved && window.ljClient?.openSaveDir && <button type="button" className="link-btn sm" onClick={() => window.ljClient.openSaveDir()}><FolderOpen size={13} style={{ verticalAlign: -2 }} /> 打开文件夹</button>}
              <button type="button" className="link-btn sm" onClick={async () => { try { const x = await post(`/api/projects/${p.id}/again`); nav(`/works/${x.projectId}`); } catch (e) { toastError(e); } }}><RotateCcw size={13} style={{ verticalAlign: -2 }} /> 用同一条爆款再做一条</button>
            </div>
          )}
          <div className="xs faint">发布时请在抖音「高级设置」里打开「内容由 AI 生成」。</div>
        </div>
      </div>

      <ModalV open={jy} onClose={() => setJy(false)} title="导出到剪映" sub="字幕、标题花字、产品标签、箭头、彩带特效都是单独一层，打开剪映就能改。"
        footer={jyDone ? <Button variant="primary" onClick={() => setJy(false)}>知道了</Button> : <>
          <Button variant="ghost" onClick={() => setJy(false)}>取消</Button>
          <Button variant="primary" loading={jyBusy} disabled={!jyRoot.trim()} onClick={async () => { await runJy(jyRoot.trim(), { fromModal: true }); }}>导出到剪映</Button></>}>
        {!jyDone ? <div className="col gap-2">
          <div className="sm">第一次用，先确认剪映的<b>草稿位置</b>（记住以后，以后点一下就能直接导出）：</div>
          <div className="xs faint">打开剪映专业版 → 右上角「全局设置」→「草稿位置」，把那一串路径复制过来。Windows 一般是：C:/Users/你的用户名/AppData/Local/JianyingPro/User Data/Projects/com.lveditor.draft</div>
          <div className="row" style={{ gap: 8 }}>
            <input className="login-in" style={{ height: 38, flex: 1 }} value={jyRoot} onChange={(e) => setJyRoot(e.target.value)} placeholder="粘贴剪映的草稿位置" />
            {window.ljClient?.pickFile && <Button size="sm" icon={FolderOpen} onClick={async () => { const d = await window.ljClient.pickFile({ properties: ['openDirectory', 'createDirectory'], title: '选剪映的草稿位置' }); if (d) setJyRoot(d); }}>选文件夹</Button>}
          </div>
        </div> : <div className="col gap-2 sm">
          {jyByClient
            ? <><div>已经放进剪映的草稿位置了。</div><div>重新打开剪映，草稿列表里就能看到这条作品。</div></>
            : <><div>正在下载压缩包。下载好以后：</div><div>1. 把压缩包<b>解压到刚才填的草稿位置文件夹里</b>（解压出来是一个以作品名命名的文件夹）；</div><div>2. 重新打开剪映，草稿列表里就能看到这条作品。</div></>}
          <div className="xs faint">字体用的是剪映自带的思源黑体，第一次打开剪映会自动下载字体和彩带特效。</div>
        </div>}
      </ModalV>
      <MusicModal open={bgm} onClose={() => setBgm(false)} project={p} onSaved={() => reload()} successText="正在重新合成"
        title="只改音乐，重新合成" sub="画面、分段、文案都不动，只换背景音乐再合成一遍。" saveText="重新合成" />

    </div>
  );
}
