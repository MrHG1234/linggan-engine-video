// 09 对标详情（按《理想成品流程图》2026-12-09 19:19 更正）：整页，左边只放封面，不下载、不在线播原片。
// 「用这条做」→ 进入 09b 确认要求页（那时才在后台把原视频存下来）。
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Heart, MessageSquare, Star, Clock, Music, ExternalLink } from 'lucide-react';
import { get, post } from '../../lib/api.js';
import { useApp } from '../../lib/store.jsx';
import { AsyncButton, Button, ErrorState, Skeleton } from '../../components/ui.jsx';
import { Tag } from '../../components/kit.jsx';
import { count, secs } from '../../lib/format.js';

const avatarOf = (name) => { const s = String(name || '').replace(/^@/, '').replace(/^用户/, ''); return s[0] || '抖'; };

export default function Pick() {
  const { id, bid } = useParams();
  const { toastError } = useApp();
  const nav = useNavigate();
  const [p, setP] = useState(null);
  const [err, setErr] = useState(null);
  const heldRef = useRef({ id: null, url: null });
  useEffect(() => { get(`/api/projects/${id}`).then((r) => setP(r.project)).catch(setErr); }, [id, bid]);
  if (err) return <ErrorState error={err} />;
  if (!p) return <div className="col gap-4"><Skeleton h={40} w={320} /><Skeleton h={420} /></div>;
  const b = (p.benchmarks || []).find((x) => x.id === bid);
  if (!b) return <ErrorState error={{ message: '这条视频不在结果里，回列表重新挑一条' }} />;
  const it = b.item || {};
  const author = it.author?.nickname ? `@${it.author.nickname}` : '';
  // 轮询刷新出来的预签名 URL 可能变化；同一对标锁定首次拿到的地址，避免 <video> 被重载（播几秒自动重播、拖不动）
  if (heldRef.current.id !== b.id) heldRef.current = { id: b.id, url: null };
  if (!heldRef.current.url && b.saved?.url) heldRef.current.url = b.saved.url;
  const videoUrl = heldRef.current.url;
  const cover = b.saved?.coverUrl || it.cover || null;
  const use = async () => { try { await post(`/api/projects/${id}/use`, { benchmarkId: bid }); nav(`/works/${id}`); } catch (e) { toastError(e); } };
  const back = () => nav(`/works/${id}`);
  return (
    <div className="pick">
      <div className="pick-l">
        <div className="vf pick-cover">
          {videoUrl ? (
            <video className="pick-video" src={videoUrl} poster={cover || undefined} controls playsInline preload="metadata" />
          ) : (
            <>
              <div className="pick-nocover">{cover ? '封面暂时加载不出来' : '这条只放了封面'}</div>
              {cover && <img src={cover} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
            </>
          )}
        </div>
        {videoUrl ? <div className="xs faint pick-cap">已经存好，直接在站内看原视频，不用跳去抖音。</div>
          : b.saved?.status === 'downloading' ? <div className="xs faint pick-cap">原视频正在准备，马上就能在站内看。</div>
          : it.url ? <a className="btn sm" href={it.url} target="_blank" rel="noreferrer no-referrer" referrerPolicy="no-referrer"><ExternalLink size={14} />去抖音看原视频</a>
          : <span className="xs faint pick-cap">这条没有原视频地址</span>}
      </div>
      <div className="pick-r">
        <div className="pick-title">{it.title || '（无标题）'}</div>
        <div className="pick-meta">
          {author && <span>{author}</span>}
          {it.author?.followers != null && <span>粉丝 {count(it.author.followers)}</span>}
          {it.createTime && <span>{fmtDate(it.createTime)}</span>}
          <Tag tone={b.label === '好上手' ? 'easy' : 'hard'}>{b.label}</Tag>
        </div>
        <div className="pick-stats">
          <div><Heart size={15} /><b>{count(it.stats?.likes)}</b><span>点赞</span></div>
          <div><MessageSquare size={15} /><b>{it.stats?.comments != null ? count(it.stats.comments) : '—'}</b><span>评论</span></div>
          <div><Star size={15} /><b>{it.stats?.collects != null ? count(it.stats.collects) : '—'}</b><span>收藏</span></div>
          <div><Clock size={15} /><b>{secs(it.durationSec)}</b><span>时长</span></div>
        </div>
        <div className="pick-kv">
          {author && <div className="kv-row"><span>作者</span><b>{author}</b></div>}
          {it.music?.title && <div className="kv-row"><span>音乐</span><b><Music size={13} />{it.music.title} · 做的时候尽量保留这首</b></div>}
          {it.createTime && <div className="kv-row"><span>发布时间</span><b>{fmtDate(it.createTime)}</b></div>}
          {b.reason && <div className="kv-row"><span>为什么推荐</span><b style={{ fontWeight: 400 }}>{b.reason}</b></div>}
        </div>
        {(it.commentSample || []).length > 0 && (
          <div className="pick-comments">
            <div className="h4" style={{ fontSize: 14 }}>热门评论</div>
            {it.commentSample.slice(0, 3).map((c, i) => {
              const who = c.user?.nickname || (typeof c.user === 'string' ? c.user : c.nickname) || '网友';
              return (
                <div className="pick-c" key={i}>
                  <span className="pick-cav">{avatarOf(who)}</span>
                  <div className="grow" style={{ minWidth: 0 }}>
                    <div className="pick-ct">{who}</div>
                    <div className="pick-cx">{c.text}</div>
                  </div>
                  <span className="xs faint">赞 {count(c.likes ?? c.digg_count ?? 0)}</span>
                </div>
              );
            })}
          </div>
        )}
        <div className="pick-foot">
          <div className="pick-tip">先确认一下要求，再开始做：照着它的节奏、镜头，人和产品换成你的。</div>
          <div className="row" style={{ gap: 10 }}>
            <Button onClick={back}>换一条看看</Button>
            <AsyncButton variant="primary" size="lg" onClick={use}>用这条做</AsyncButton>
          </div>
        </div>
      </div>
    </div>
  );
}

function fmtDate(t) {
  const n = Number(t) || 0;
  const d = new Date(n > 1e12 ? n : n * 1000);
  if (!n) return '';
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日发布`;
}
