// 06 找爆款进行中 / 08 对标列表（按《理想成品流程图》还原）。
// 卡片 9:16：时长、点赞、作者、好上手 / 稍复杂，最新一条带「刚找到」；卡上不再放「用这条做」，点卡片进 09 详情。
// 07 抖音验证不是弹窗：顶部金色横幅 + 主界面右侧浮窗（浮窗见 components/VerifyModal.jsx）。
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { RefreshCw, ListChecks, X, Hand, QrCode } from 'lucide-react';
import { post } from '../../lib/api.js';
import { useApp } from '../../lib/store.jsx';
import { AsyncButton, Button, Progress, Skeleton } from '../../components/ui.jsx';
import { VideoCard, Banner, EmptyState, ModalV } from '../../components/kit.jsx';
import Composer from '../../components/Composer.jsx';
import NewAssetBridge from '../../components/NewAssetBridge.jsx';
import { count } from '../../lib/format.js';
import RechargeModal from '../../components/RechargeModal.jsx';

const active = (p, types) => p.jobs.some((j) => types.includes(j.type) && ['queued', 'running', 'waiting'].includes(j.status));

export default function Find({ p, reload }) {
  const { toast, toastError, interactions, client, meta } = useApp();
  const nav = useNavigate();
  const fp = p.findProgress || {};
  const [batch, setBatch] = useState(null);
  const [brief, setBrief] = useState(p.briefRaw || '');
  const [pay, setPay] = useState(false);
  const [play, setPlay] = useState(null);
  const bridge = useRef(null);
  const finding = active(p, ['plan_keywords', 'find_benchmarks']) && fp.status !== 'later';
  const failed = !finding && fp.status !== 'done' && p.jobs.find((j) => ['find_benchmarks', 'plan_keywords'].includes(j.type) && j.status === 'failed');
  // 抖音这边需要人帮忙时（验证 / 重新登录）都用顶部金色横幅提示，不遮罩、不困住人
  const verify = interactions.find((i) => ['verify', 'captcha', 'login'].includes(i.kind) && i.status === 'open');
  // 26 #2：抖音登录过期（账号状态 expired）也给一张能重新扫码的卡
  // 红狐通道（douyinLoginRequired === false）找对标不用抖音登录：不再提示过期重扫
  const loginExpired = meta?.douyinLoginRequired !== false && (client?.platforms?.douyin?.accounts || []).some((x) => /expired|过期|need_login/.test(String(x.state || '')));
  const isLogin = verify?.kind === 'login';
  const risk = fp.risk;
  const industry = fpIndustry(p.industry);
  const done = fp.status === 'done';
  const target = fp.target || 5;
  const picked = Math.min(fp.picked || 0, target);
  const refind = async () => { try { await post(`/api/projects/${p.id}/refind`); reload(); } catch (e) { toastError(e); } };
  const startBatch = async () => {
    try { const r = await post(`/api/projects/${p.id}/batch`, { benchmarkIds: [...batch], brief }); nav(r.projects.length > 1 ? '/works' : `/works/${r.projects[0]}`); }
    catch (e) { if (e.code === 'INSUFFICIENT_CREDITS' || e.status === 402) { setPay(true); toast({ kind: 'warning', title: '积分不够，充值后再开始' }); } else toastError(e); }
  };
  const choose = async (choice) => { try { await post(`/api/interactions/${verify.id}/choice`, { choice }); } catch (e) { toastError(e); } };
  const cacheSig = (p.benchmarks || []).map((b) => `${b.id}:${b.saved?.status || 'none'}`).join('|');
  // 老作品 / 刚打开列表：还没存到本地的原视频补进后台预取，存好后卡片会出现「站内播放」
  useEffect(() => {
    if (p.state === 'finding') return;
    if (!(p.benchmarks || []).some((b) => b.saved?.status === 'none')) return;
    post(`/api/projects/${p.id}/benchmarks/prefetch`).catch(() => {});
  }, [p.id, p.state, cacheSig]);

  const head = done ? (fp.text || '给你找到几条同行爆款，挑一条喜欢的')
    : finding ? <>正在为你找同行爆款 <span className="tnum" style={{ color: 'var(--lav)' }}>{picked}/{target}</span></>
      : fp.status === 'later' ? '先歇一会儿' : '找爆款';
  const sub = done ? `按「${industry}」找的 · 都是单人出镜、产品看得清、口播为主的`
    : finding ? `按「${industry}」在找 · 已经看过 ${fp.seen || 0} 条，挑出 ${picked} 条好上手的`
      : '';

  return (
    <div className="find3">
      <div className="find3-head">
        <div className="grow">
          <div className="h2" style={{ fontSize: 24 }}>{head}</div>
          {sub && <div className="muted" style={{ marginTop: 6 }}>{sub}</div>}
        </div>
        {(done || batch || finding) && <div className="find-actions">
          {finding && <Button onClick={() => nav('/')}>先去忙别的，找好了提醒我</Button>}
          {done && !batch && <><Button icon={RefreshCw} onClick={refind}>换一批</Button><Button icon={ListChecks} onClick={() => setBatch(new Set())}>批量做（选多条）</Button></>}
          {batch && <Button icon={X} variant="ghost" onClick={() => setBatch(null)}>取消批量</Button>}
        </div>}

      </div>

      {finding && !verify && <Progress value={picked / target} indeterminate={!picked} />}

      {verify && (
        <div className="verify-band">
          <span className="vb-i"><Hand size={18} /></span>
          <div className="vb-main">
            <b>{isLogin ? '抖音需要你扫码登录一下，扫完会自动继续' : '抖音需要你验证一下，完成后会自动继续'}</b>
            <span>{verify.frequent ? '这个号今天用得有点多，建议换个号或晚点再找。'
              : isLogin ? '扫码的窗口已经弹到最前面，扫完接着为你找。'
                : `验证窗口已经弹到最前面，在里面拖一下滑块就行 · 已经找到 ${verify.found || 0} 条`}</span>
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <Button size="sm" onClick={() => choose('finishNow')}>先用已找到的 {verify.found || 0} 条</Button>
              <Button size="sm" onClick={() => choose('later')}>稍后再试</Button>
              <Button size="sm" onClick={() => nav('/settings#douyin')}>换一个抖音号</Button>
            </div>
          </div>
        </div>
      )}
      {loginExpired && !verify && (
        <div className="verify-band">
          <span className="vb-i"><QrCode size={18} /></span>
          <div className="vb-main">
            <b>抖音登录过期了</b>
            <span>用抖音 App 扫一扫就能接着找；已经找到的 {p.benchmarks.length} 条不会丢。</span>
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <Button size="sm" onClick={() => nav('/devices')}>出示二维码重新扫码</Button>
              <Button size="sm" onClick={() => post(`/api/projects/${p.id}/find/choice`, { choice: 'finishNow' }).then(reload).catch(toastError)}>先用已找到的</Button>
            </div>
          </div>
        </div>
      )}
      {risk?.kind === 'cooldown' && <Banner tone="gold" title="抖音让我们歇一会儿"
        actions={<>
          <Button size="sm" onClick={() => post(`/api/projects/${p.id}/find/choice`, { choice: 'finishNow' }).then(reload).catch(toastError)}>先用已找到的 {p.benchmarks.length} 条</Button>
          <Button size="sm" onClick={() => nav('/devices')}>换一个已登录的抖音号</Button>
          <Button size="sm" onClick={() => post(`/api/projects/${p.id}/find/continue`).then(reload).catch(toastError)}>等它自己继续</Button>
        </>}>
        这个号今天用得有点多，到点会自动接着找；也可以换号或先用已找到的。
      </Banner>}
      {risk?.kind === 'offline' && <Banner tone="gold" title="电脑客户端没打开">打开灵感引擎电脑客户端，连上后会自动接着找。</Banner>}
      {p.needCredits && <Banner tone="gold" title="余额不足，充值后继续"
        actions={<Button size="sm" variant="primary" onClick={() => setPay(true)}>去充值</Button>}>
        已经找到的都保留着，充值后会自动接着找。
      </Banner>}
      {fp.status === 'later' && <Banner tone="gold" title="已经停下了，找到的都在"
        actions={<AsyncButton size="sm" variant="primary" onClick={async () => { await post(`/api/projects/${p.id}/find/continue`); reload(); }}>接着找</AsyncButton>}>
        回来点「接着找」就从这里继续。
      </Banner>}
      {failed && <EmptyState title="这次没找到合适的同行爆款" desc="换个产品词、或换一个行业再试试；已经找到的都还在这条作品里。"
        actions={<><Button size="sm" icon={RefreshCw} onClick={refind}>换一批</Button><Button size="sm" onClick={() => nav('/')}>换个产品或行业</Button></>} />}

      <div className="find3-grid">
        {p.benchmarks.map((b, i) => {
          const it = b.item || {};
          const author = it.author?.nickname ? `@${it.author.nickname}` : null;
          const cover = b.saved?.coverUrl || it.cover;
          return (
            <VideoCard key={b.id} cover={cover} durationSec={it.durationSec} likes={count(it.stats?.likes)} tag={b.label} tagTone={b.label === '好上手' ? 'easy' : 'hard'}
              corner={i === 0 && !done ? '刚找到' : null} title={it.title || '（无标题）'} author={author}
              tagBelow
              comments={done && it.stats?.comments != null ? count(it.stats.comments) : null}
              collects={done && it.stats?.collects != null ? count(it.stats.collects) : null}
              dim={!!verify} selected={batch?.has(b.id)}
              onPlay={b.saved?.url ? () => setPlay({ id: b.id, url: b.saved.url, cover: b.saved.coverUrl || it.cover || null, title: it.title || '' }) : undefined}
              onClick={() => (batch ? setBatch(new Set(batch.has(b.id) ? [...batch].filter((x) => x !== b.id) : [...batch, b.id])) : nav(`/works/${p.id}/pick/${b.id}`))}>
              {batch && <div className="row" style={{ justifyContent: 'flex-end' }}>{batch.has(b.id) ? <span className="tag lav">已选</span> : <span className="tag grey">选这条</span>}</div>}
            </VideoCard>
          );
        })}
        {finding && Array.from({ length: Math.max(0, target - p.benchmarks.length) }).map((_, i) => (
          <div key={`ph${i}`} className="find3-ph">
            <div className={`vf ${verify ? 'dim' : ''}`}>
              <span className="shimmer" />
              {verify && <span className="ov find3-wait">等你验证完</span>}
            </div>
            <div className="xs faint" style={{ marginTop: 8 }}>{verify ? '等你验证完' : '正在找…'}</div>
          </div>
        ))}
      </div>

      {batch && (
        <div className="batch-bar">
          <div className="grow"><Composer value={brief} onChange={setBrief} minRows={1} onNew={(k, ins) => bridge.current?.open(k, ins)} placeholder="这几条一起用的要求（可以不填；打 @ 选产品）" /></div>
          <Button variant="primary" size="lg" disabled={!batch.size} onClick={startBatch}>一起开始（{batch.size} 条）</Button>
        </div>
      )}
      <NewAssetBridge ref={bridge} />
      <RechargeModal open={pay} onClose={() => setPay(false)} />
      {play?.url && (
        <ModalV open onClose={() => setPlay(null)} title={play.title || '原视频'} sub="在站内直接看原视频，不用跳去抖音" width={420}>
          <video key={play.id} className="bench-player" src={play.url} poster={play.cover || undefined} controls autoPlay playsInline />
        </ModalV>
      )}
    </div>
  );
}

/** 行业字段可能是 JSON 数组字符串，取第一个 */
function fpIndustry(v) {
  try { const x = JSON.parse(v); if (Array.isArray(x)) return x[0] || ''; } catch (_) {}
  return String(v || '').split(/[、,，]/)[0] || '';
}
