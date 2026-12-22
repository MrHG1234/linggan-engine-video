// 背景和人物（2026-12-17，所有视频）：背景换成哪张图、人物换成谁。
// 背景不选 = 换成相近的场景（默认）；也可以选「保持原视频的背景」。人物不选 = 用原视频里的人。
// 还没开始做视频前随时能改；已经开始做的段，改了会先问一下，再按新设置重做那几段（按视频重新扣积分）。
import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Image as ImageIcon, Film, UserRound, Sparkles } from 'lucide-react';
import Picker from '../../components/Picker.jsx';
import { get, put } from '../../lib/api.js';
import { useApp } from '../../lib/store.jsx';
import { AsyncButton, Button, Modal } from '../../components/ui.jsx';

const KEEP = '';
const SCENE_KEEP = '__keep'; // 背景：保持原视频的（默认是换成相近场景）
const NEW = '__new';

export default function RefsBlock({ p, reload, bridge, finalizing, defaultOpen = true }) {
  const { toast, toastError } = useApp();
  const [open, setOpen] = useState(defaultOpen);
  const [lists, setLists] = useState({ scenes: [], persons: [] });
  const cur = { scene: p.sceneRef?.assetId || (p.sceneKeep ? SCENE_KEEP : KEEP), person: p.person?.id || KEEP };
  const [draft, setDraft] = useState(cur);
  const [ask, setAsk] = useState(null);
  const load = () => get('/api/mentions').then((r) => setLists({ scenes: r.scenes || [], persons: r.persons || [] })).catch(() => {});
  useEffect(() => { load(); }, []);
  useEffect(() => { setDraft(cur); }, [cur.scene, cur.person]);

  const bm = (p.benchmarks || []).find((b) => b.id === p.selectedBenchmarkId);
  const cover = p.storyboard?.source?.cover || bm?.saved?.coverUrl || bm?.item?.cover || null;
  const started = (p.segments || []).filter((s) => !['todo', 'paused', 'credits'].includes(s.view.key));
  const changed = ['scene', 'person'].filter((k) => draft[k] !== cur[k]);
  const pick = (k, v) => {
    if (v === NEW) {
      bridge.current?.open(k === 'scene' ? 'scene' : 'person', (x) => { load(); setDraft((d) => ({ ...d, [k]: x.id })); });
      return;
    }
    setDraft((d) => ({ ...d, [k]: v }));
  };
  const save = async (redo = false) => {
    const body = Object.fromEntries(changed.map((k) => [k, draft[k] === SCENE_KEEP ? 'keep' : draft[k] || null]));
    try {
      const r = await put(`/api/projects/${p.id}/refs`, { ...body, ...(redo ? { redo: true } : {}) });
      setAsk(null); reload();
      toast({ kind: 'success', title: r.redo ? `好的，已经做好的 ${r.redo} 段按新设置重做` : '好了，按这个做', body: r.busy ? '正在做的那一段会按原来的做完，做完可以单独重做。' : undefined });
    } catch (e) { toastError(e); }
  };
  const onSave = () => (started.length ? setAsk(started.length) : save(false));

  const sceneItem = lists.scenes.find((x) => x.id === draft.scene);
  const personItem = lists.persons.find((x) => x.id === draft.person);
  const sceneOwn = draft.scene && draft.scene !== SCENE_KEEP;
  const sceneThumb = sceneOwn ? (sceneItem?.thumb || (draft.scene === cur.scene ? p.sceneRef?.url : null)) : cover;
  const personThumb = draft.person ? (personItem?.thumb || (draft.person === cur.person ? (p.person?.images?.[0]?.url || p.person?.cover) : null)) : cover;
  const summary = `背景：${sceneOwn ? (sceneItem?.name || p.sceneRef?.name || '你的背景图') : draft.scene === SCENE_KEEP ? '原视频的' : '相近的场景'} · 人物：${draft.person ? (personItem?.name || p.person?.name || '你的人物') : '原视频里的人'}`;

  return (
    <div className={open ? 'sec looks' : 'sec-c'} onClick={open ? undefined : () => setOpen(true)}>
      <div className="row" style={{ gap: 10 }}>
        <ImageIcon size={15} style={{ color: 'var(--lav)' }} />
        <b style={{ fontSize: 15 }}>背景和人物</b>
        <span className="xs faint ellipsis">{summary}</span>
        <span className="more" onClick={(e) => { e.stopPropagation(); setOpen(!open); }}>{open ? '收起' : '展开'}{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
      </div>
      {open && <>
        <div className="xs faint" style={{ margin: '6px 0 10px' }}>背景不选就换成和原视频相近的场景，人物不选就用原视频里的人。{started.length ? '已经开始做了，改了会重做已经做好的段。' : '开始做视频前随时能改。'}</div>
        <div className="looks-list">
          <div className="looks-row">
            <div className="looks-thumb">{sceneThumb ? <img src={sceneThumb} alt="" referrerPolicy="no-referrer" /> : null}</div>
            <div className="looks-mid">
              <div className="sm"><b>背景</b></div>
              <div className="xs faint">{sceneOwn ? '背景换成这张图里的场景，人物站位和机位照原视频' : draft.scene === SCENE_KEEP ? '背景保持原视频的不变' : '换成和原视频同类型、氛围相近的场景'}</div>
            </div>
            <div className="looks-pick">
              <Picker value={draft.scene} disabled={finalizing} onChange={(v) => pick('scene', v)}
                options={[{ value: KEEP, label: '换成相近的场景', sub: '默认 · 同类型、氛围相近', icon: Sparkles },
                  { value: SCENE_KEEP, label: '保持原视频的背景', sub: '背景不换', icon: Film, thumb: cover },
                  ...lists.scenes.map((x) => ({ value: x.id, label: x.name || '背景图', sub: '素材库 · 场景', thumb: x.thumb })),
                  ...(sceneOwn && !sceneItem ? [{ value: draft.scene, label: p.sceneRef?.name || '已选的背景图', thumb: p.sceneRef?.url }] : [])]}
                actions={[{ value: NEW, label: '上传一张背景图' }]} />
            </div>
          </div>
          <div className="looks-row">
            <div className="looks-thumb">{personThumb ? <img src={personThumb} alt="" referrerPolicy="no-referrer" /> : null}</div>
            <div className="looks-mid">
              <div className="sm"><b>人物</b></div>
              <div className="xs faint">{draft.person ? '人物换成这个人，动作和神态照原视频' : '用原视频里的人'}</div>
            </div>
            <div className="looks-pick">
              <Picker value={draft.person} disabled={finalizing} onChange={(v) => pick('person', v)}
                options={[{ value: KEEP, label: '用原视频里的人', sub: '人物不换', icon: UserRound, thumb: cover },
                  ...lists.persons.map((x) => ({ value: x.id, label: x.name, sub: '我的人物', thumb: x.thumb })),
                  ...(draft.person && !personItem ? [{ value: draft.person, label: p.person?.name || '已选的人物', thumb: p.person?.images?.[0]?.url || p.person?.cover }] : [])]}
                actions={[{ value: NEW, label: '新加一个人物' }]} />
            </div>
          </div>
        </div>
        {changed.length > 0 && <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 10 }}>
          <Button size="sm" variant="ghost" onClick={() => setDraft(cur)}>不改了</Button>
          <AsyncButton size="sm" variant="primary" disabled={finalizing} onClick={onSave}>保存</AsyncButton>
        </div>}
      </>}
      <Modal open={!!ask} onClose={() => setAsk(null)} title={`要重做已经做好的 ${ask || 0} 段`} subtitle="已经做好的段会按新的背景 / 人物重新做，按视频重新扣积分。"
        footer={<><Button variant="ghost" onClick={() => { setAsk(null); setDraft(cur); }}>先不改</Button><AsyncButton variant="primary" onClick={() => save(true)}>重做这几段</AsyncButton></>} />
    </div>
  );
}
