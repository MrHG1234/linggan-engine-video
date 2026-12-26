// 一条作品的全部过程（补充说明 2 §1.3~1.6；2026-12-08 拍板 P4）：找爆款 → 用这条做（确认短页，确认前不花钱）
// → 就按这个做（看原视频 → 文案 → 配音 → 一段段做，边做边改）→ 合成成片 → 成片。
// 界面只讲结果和下一步，不讲正在怎么做；刷新 / 重开后状态完整恢复（数据全在服务端，推送 + 轮询兜底）。
import ScriptPlanTip from '../components/ScriptPlanTip.jsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { Heart, Clock, Play, Pause, Check, Wand2, RefreshCw, ListChecks, Download, Copy, RotateCcw, HardDriveDownload, FolderOpen, Volume2, ChevronDown, ChevronRight, Coins, Clapperboard, X } from 'lucide-react';
import { get, post, put, patch } from '../lib/api.js';
import { useApp, useProjectLive } from '../lib/store.jsx';
import { Button, AsyncButton, Badge, Modal, Drawer, Empty, ErrorState, Skeleton, Progress, Alert } from '../components/ui.jsx';
import Composer, { briefText } from '../components/Composer.jsx';
import NewAssetBridge from '../components/NewAssetBridge.jsx';
import RechargeModal from '../components/RechargeModal.jsx';
import Find from './work/Find.jsx';
import Making from './work/Making.jsx';
import Done from './work/Done.jsx';
import { count, secs } from '../lib/format.js';

const active = (p, types) => p.jobs.some((j) => types.includes(j.type) && ['queued', 'running', 'waiting'].includes(j.status));

const VIDEO_TYPES = [
  { key: 'outfit', label: '卡点变装', desc: '音乐卡点换多套衣服' },
  { key: 'talk', label: '出镜口播', desc: '真人露脸说，讲干货或带货' },
  { key: 'voice', label: '画外旁白', desc: '人出镜但不开口，声音是旁白' },
  { key: 'product', label: '商品换物', desc: '只换产品或不露脸展示' },
];

export default function Work() {
  const { id } = useParams();
  const loc = useLocation();
  const navigate = useNavigate();
  const [p, setP] = useState(null);
  const [err, setErr] = useState(null);
  const load = useCallback(() => get(`/api/projects/${id}`).then((r) => { setP(r.project); setErr(null); }).catch(setErr), [id]);
  useEffect(() => { setP(null); load(); }, [load]);
  useProjectLive(id, load);
  const view = new window.URLSearchParams(loc.search).get('view');
  const finalizingNow = p?.state === 'finalizing' || (p?.jobs || []).some((j) => ['finalize', 'compose'].includes(j.type) && ['queued', 'running', 'waiting'].includes(j.status));
  const everFinalizing = useRef(false);
  // 从成片页 ?view=making 过来：重新合成完（重新走了一次「合成成片」）就自动回到成片页，不停在制作页
  useEffect(() => {
    if (view !== 'making') { everFinalizing.current = false; return; }
    if (finalizingNow) { everFinalizing.current = true; return; }
    if (everFinalizing.current && p?.state === 'done') { everFinalizing.current = false; navigate(`/works/${id}`, { replace: true }); }
  }, [view, finalizingNow, p?.state, id, navigate]);
  if (err) return <ErrorState error={err} onRetry={load} />;
  if (!p) return <div className="col"><Skeleton h={40} w={320} /><Skeleton h={420} /></div>;
  const props = { p, reload: load };
  if (p.state === 'finding' || p.state === 'choosing' || !p.state) return <Find {...props} />;
  if (p.state === 'ready') return <Confirm {...props} />;
  if (p.state === 'done' || p.state === 'expired') {
    // 成片页里点了「重做这段」：同一屏切回制作进度，看它一段段重做、再合成
    if (p.state === 'done' && view === 'making') return <Making {...props} />;
    return <Done {...props} />;
  }
  return <Making {...props} />;
}

function OriginalVideo({ p }) {
  const sb = p.storyboard;
  const bm = p.benchmarks.find((b) => b.id === p.selectedBenchmarkId) || p.benchmarks[0];
  // 优先用自己转存的封面（抖音 CDN 封面签名会过期返回 403，直接放原封面会黑掉）
  const bmCover = bm?.saved?.coverUrl || bm?.item?.cover || '';
  return (
    <div className="orig-col">
      <div className="player">{sb?.source?.url ? <video src={sb.source.url} poster={sb.source.cover} controls playsInline /> : <div className="orig-wait">{bmCover && <img src={bmCover} alt="" referrerPolicy="no-referrer" />}<span className="small"><span className="spinner" style={{ width: 14, height: 14 }} />正在看原视频…</span></div>}</div>
      <div className="xs subtle">原视频{bm?.item?.title ? `：${bm.item.title}` : ''}</div>
    </div>
  );
}

/** 09b 确认要求：左边只放封面（不播、不下载），右边写一句就能改；进这一屏才在后台把原视频存下来。 */
function Confirm({ p, reload }) {
  const { toast, toastError } = useApp();
  const [brief, setBrief] = useState(p.briefRaw || '');
  const [pay, setPay] = useState(false);
  const [ask, setAsk] = useState('');
  const bridge = useRef(null);
  const saveT = useRef(null);
  const lbBusy = active(p, ['lookbook']);
  const lb = p.lookbook;
  const bm = p.benchmarks.find((b) => b.id === p.selectedBenchmarkId) || p.benchmarks.find((b) => b.status === 'selected') || p.benchmarks[0];
  const url = bm?.item?.url || '';
  // 优先用自己转存的封面（抖音 CDN 封面签名会过期返回 403，直接放原封面会黑掉）
  const cover = bm?.saved?.coverUrl || bm?.item?.cover || '';
  const [gaveUp, setGaveUp] = useState(false); // 存了 3 次都没成：不再给「过会儿再试」，开始做时会重新下载
  const saved = bm?.saved?.status || 'none';
  const parsing = saved === 'none' || saved === 'downloading';
  // 视频类型四选一（D100、D107）：原视频存好后系统自动识别并选好，用户点了就以用户为准；点一下立刻存
  const auto = bm?.videoTypeAuto || null;
  const detecting = !!p.videoTypeDetecting || (parsing && !auto);
  const [vt, setVtState] = useState(p.videoType || '');
  const vtRef = useRef(p.videoType || '');
  const vtSeq = useRef(0);
  const setVt = (v) => { vtRef.current = v; setVtState(v); };
  const shownVt = vt || auto?.key || '';
  const chooseVt = async (key) => {
    const prev = vtRef.current;
    // 系统已经选好一个时，点卡片就是改选（不会变成「都不选」）；还没识别出来时再点一次可以取消
    const next = auto ? key : prev === key ? '' : key;
    const seq = ++vtSeq.current;
    setVt(next);
    try { await put(`/api/projects/${p.id}/video-type`, { videoType: next }); }
    catch (e) { if (vtSeq.current === seq) { setVt(prev); toastError(e); } }
  };
  // 进入确认要求页：排一次下载（幂等），开工时直接用这份
  useEffect(() => {
    if (!bm?.id) return;
    post(`/api/projects/${p.id}/benchmarks/${bm.id}/fetch-source`).then(() => reload()).catch(() => {});
  }, [bm?.id]);
  useEffect(() => () => clearTimeout(saveT.current), []);
  const onBrief = (v) => { setBrief(v); clearTimeout(saveT.current); saveT.current = setTimeout(() => put(`/api/projects/${p.id}/brief`, { brief: v }).then(reload).catch(() => {}), 800); };
  const len = briefText(brief).length;
  // 变装视频的免费提示（只看标题 / 话题 / 音乐名）：@ 的产品不到 2 件时提醒一下，不拦「就按这个做」
  const prodCount = new Set([...String(brief || '').matchAll(/\]\(product:([\w:.-]+)\)/g)].map((m) => m[1])).size;
  // 已经定成口播 / 商品换物（系统识别或用户选的）就不再提示像换装
  const outfitTip = !!bm?.outfitHint && prodCount < 2 && (!shownVt || shownVt === 'outfit');
  const cap = saved === 'ready' ? '原视频已经存好，开始做时直接用，不用再下载'
    : saved === 'failed' ? '这条原视频暂时打不开：可能被作者删了或设成了私密。还没开始花积分，建议换一条。'
      : '正在把原视频存下来，存好后开始做时直接用';
  return (
    <div className="confirm2">
      <div className="confirm2-l">
        <div className="vf confirm2-cover">
          {cover ? <><span className="vf-nocover">封面暂时加载不出来</span><img src={cover} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none'; }} /></> : <div className="pick-nocover">暂无封面</div>}
          {parsing && (
            <div style={{ position: 'absolute', inset: 0, zIndex: 3, display: 'grid', placeItems: 'center', textAlign: 'center', background: 'rgba(11,11,16,.58)' }}>
              <div>
                <span className="spinner" />
                <div className="sm" style={{ marginTop: 8 }}>正在解析视频…</div>
              </div>
            </div>
          )}
        </div>
        <div className="confirm2-lrow">
          <span className="sm ellipsis">选中的爆款{bm?.item?.title ? ` · ${bm.item.title}` : ''}</span>
          {url && <a className="btn sm" href={url} target="_blank" rel="noreferrer no-referrer" referrerPolicy="no-referrer">去抖音看原视频</a>}
        </div>
        <div className="xs faint" style={{ lineHeight: 1.7 }}>{cap}</div>
        {saved === 'failed' && <div className="row" style={{ gap: 8 }}>
          <AsyncButton size="sm" variant="primary" onClick={async () => { await post(`/api/projects/${p.id}/unuse`); reload(); }}>换一条</AsyncButton>
          {gaveUp ? <span className="xs faint">这次存不下来，点「就按这个做」时会重新下载</span>
            : <AsyncButton size="sm" onClick={async () => { const r = await post(`/api/projects/${p.id}/benchmarks/${bm?.id}/fetch-source`); if (r?.saved?.status === 'failed') setGaveUp(true); else setTimeout(reload, 1200); }}>过会儿再试</AsyncButton>}
        </div>}
      </div>
      <div className="confirm2-r">
        <div className="h3">确认一下要求</div>
        <div className="xs muted">要改就写一句，打 @ 选产品 / 人物 / 声音；不改就按这个做。</div>
        <div>
          <div className="sm" style={{ fontWeight: 600 }}>这条对标的视频类型</div>
          <div className="xs faint vt-hint">
            {auto && !vt ? <>系统识别为「{auto.label}」{auto.reason ? `：${auto.reason}` : ''}，不对可以点一下改</>
              : auto && vt && vt !== auto.key ? <>你改成了「{VIDEO_TYPES.find((x) => x.key === vt)?.label}」（系统识别的是「{auto.label}」）</>
                : vt ? '按你选的类型做'
                  : detecting ? <><span className="spinner" style={{ width: 12, height: 12 }} />原视频存好后系统会自动识别，也可以先自己选</>
                    : '选了会更快，不选也行'}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8, marginTop: 8 }}>
            {VIDEO_TYPES.map((v) => {
              const on = shownVt === v.key;
              return (
                <button key={v.key} type="button" aria-pressed={on} onClick={() => chooseVt(v.key)}
                  style={{ textAlign: 'left', padding: '10px 12px', borderRadius: 12, cursor: 'pointer', background: on ? 'rgba(124,108,255,.18)' : 'rgba(255,255,255,.03)', border: `1px solid ${on ? 'rgba(124,108,255,.75)' : 'var(--border)'}`, color: 'var(--text)' }}>
                  <div className="row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    <b className="sm" style={{ whiteSpace: 'nowrap' }}>{v.label}</b>
                    {on && <Check size={14} style={{ color: 'var(--lav)' }} />}
                    {auto?.key === v.key && <span className="vt-auto">系统识别</span>}
                  </div>
                  <div className="xs faint" style={{ marginTop: 3, lineHeight: 1.5 }}>{v.desc}</div>
                </button>
              );
            })}
          </div>
        </div>
        <div className="confirm2-box">
          <Composer value={brief} onChange={onBrief} onNew={(k, ins) => bridge.current?.open(k, ins)} placeholder="要改就写一句，打 @ 选产品 / 人物 / 声音。不改就按这个做。" />
          <div className="confirm2-bar">
            <span className="xs faint">ⓘ 小标签点 × 就能删；不写也能直接开始</span>
            <span className="xs faint" style={{ marginLeft: 'auto' }}>{len} / 300</span>
          </div>
        </div>
        {(lb?.url || lbBusy) && <div className="look">
          <div className="look-img">{lbBusy ? <div className="skeleton" style={{ aspectRatio: '9/16' }} /> : <img src={lb.url} alt="形象预览" />}</div>
          <div className="col gap-2 grow"><b>形象预览</b><div className="xs muted">{lbBusy ? '形象预览正在出，好了就能开始' : '换好后的人和产品大概是这个样子。不满意就说一句重出。'}</div>
            {!lbBusy && <div className="row"><input className="input" value={ask} onChange={(e) => setAsk(e.target.value)} placeholder="比如：笑容自然一点" /><AsyncButton icon={RefreshCw} onClick={async () => { await post(`/api/projects/${p.id}/lookbook`, { instruction: ask }); setAsk(''); reload(); }}>重出</AsyncButton></div>}</div>
        </div>}
        {outfitTip && <div className="confirm2-tip">
          <b>这条像是换装视频</b>
          <span className="xs">原视频可能换了好几套衣服。开头那套和原视频穿得一样，之后每转场一次换一件你的产品。可以在上面按出场顺序 @ 好几件，选了几件就换几套，后面的不做。</span>
        </div>}
        {p.scriptPlan && <ScriptPlanTip sp={p.scriptPlan} />}
        <div className="xs muted">{shownVt === 'product' ? '确认后开始：先看原视频，再把整条视频里的产品一次换好，不分段。'
          : shownVt === 'outfit' ? '确认后开始：先看原视频、认清换了几套衣服；开头穿和原视频一样的，之后每次转场换成你的产品。衣服不够就只做前几套。'
            : '确认后开始：先看原视频，再写文案、配音，一段一段做出来。'}</div>
        <div className="confirm2-foot">
          <span className="xs faint">这一步不扣积分；开始做以后按实际用量扣</span>
          <div className="row" style={{ gap: 10 }}>
            <AsyncButton size="lg" onClick={async () => { await post(`/api/projects/${p.id}/unuse`); reload(); }}>换一条</AsyncButton>
            <AsyncButton variant="primary" size="lg" onClick={async () => {
              clearTimeout(saveT.current);
              try { await post(`/api/projects/${p.id}/start`, { brief, videoType: vtRef.current || auto?.key || '' }); reload(); }
              catch (e) { if (e.code === 'INSUFFICIENT_CREDITS' || e.status === 402) { setPay(true); toast({ kind: 'warning', title: '积分不够，充值后再开始' }); } else toastError(e); }
            }}>就按这个做</AsyncButton>
          </div>
        </div>
      </div>
      <NewAssetBridge ref={bridge} />
      <RechargeModal open={pay} onClose={() => setPay(false)} />
    </div>
  );
}


