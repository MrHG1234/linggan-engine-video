# 导出剪映工程（D98）：按「字幕花字计划」（成片烧字用的同一份）生成剪映草稿，打成 zip
#   画面 = 无字版（带人物说话的声音）；每条字幕 / 标题花字 / 产品标签 / 箭头 / 产品小图标 / 彩带特效都是单独一层，可以改
#   素材放在草稿文件夹自己的 materials 里；草稿里的素材路径改成客户电脑上「剪映草稿位置」下的路径（剪映按这个路径找素材）
# 用法：python make_draft.py --plan plan.json --video clean.mp4 --fx-dir assets/overlay --name 草稿名 --root 客户的草稿位置 --work 临时目录 --out 输出.zip
# 2026-12-20 在本机剪映专业版 11.9 上验证过：程序生成的（不加密的）草稿能打开、字幕能改、彩带特效和图片层都在
import argparse, json, os, re, shutil, sys

import pyJianYingDraft as draft
from pyJianYingDraft import trange, ClipSettings, TextStyle, TextBorder
from pyJianYingDraft.track import TrackSpec

ap = argparse.ArgumentParser()
for k in ['plan', 'video', 'fx-dir', 'name', 'root', 'work', 'out']: ap.add_argument('--' + k, required=True)
a = ap.parse_args()
plan = json.load(open(a.plan, encoding='utf-8'))
W, H = int(plan['width']), int(plan['height'])
PX_PER_SIZE = 0.0031  # 剪映字号 1 ≈ 字高占画面高 0.31%（估算；客户截图后再校准）

drafts = os.path.abspath(os.path.join(a.work, 'drafts'))
os.makedirs(drafts, exist_ok=True)
folder = draft.DraftFolder(drafts)
script = folder.create_draft(a.name, W, H, fps=30, allow_replace=True)
root = os.path.join(drafts, a.name)
mat = os.path.join(root, 'materials'); os.makedirs(mat, exist_ok=True)
def keep(src, name):
    dst = os.path.join(mat, name); shutil.copy(src, dst); return dst

for tt, nm in [(draft.TrackType.video, '画面'), (draft.TrackType.video, '箭头'), (draft.TrackType.video, '标签图标'),
               (draft.TrackType.text, '字幕'), (draft.TrackType.text, '标题花字'), (draft.TrackType.text, '产品标签'), (draft.TrackType.effect, '特效')]:
    script.append_track(TrackSpec(tt, nm))

vm = draft.VideoMaterial(keep(a.video, 'video.mp4'))
dur = vm.duration / 1e6
script.add_segment(draft.VideoSegment(vm, trange('0s', f'{dur:.3f}s')), '画面')

hex2 = lambda h: tuple(int(str(h or '#FFFFFF').lstrip('#')[i:i + 2], 16) / 255 for i in (0, 2, 4))
FONTS = {'思源黑体 Bold': draft.FontType.SourceHanSansCN_Bold}
pos = lambda cx, cy: dict(transform_x=(cx - 0.5) * 2, transform_y=(0.5 - cy) * 2)
hl_of = {}
n_icon = n_arrow = 0
for x in plan.get('items', []):
    t0, t1 = float(x['start']), min(float(x['end']), dur)
    if t1 - t0 < 0.05: continue
    tr = trange(f'{t0:.3f}s', f'{t1 - t0:.3f}s')
    typ = x.get('type')
    if typ in ('title', 'subtitle', 'label', 'huazi'):
        track = {'subtitle': '字幕', 'label': '产品标签'}.get(typ, '标题花字')
        seg = draft.TextSegment(x['text'], tr, font=FONTS.get(x.get('font'), draft.FontType.SourceHanSansCN_Bold),
                                style=TextStyle(size=round(float(x['size']) / PX_PER_SIZE, 1), bold=True, color=hex2(x.get('color')), align=1),
                                border=TextBorder(color=hex2(x.get('stroke', '#000000')), width=min(100, float(x.get('strokeW', 0.1)) * 400)),
                                clip_settings=ClipSettings(rotation=float(x.get('rot', 0) or 0), **pos(float(x['cx']), float(x['cy']))))
        if x.get('anim') == 'pop':
            try: seg.add_animation(draft.TextIntro.弹入)
            except Exception: pass
        try: script.add_segment(seg, track)
        except Exception as e: print('跳过一条字（和别的重叠）：', x.get('text'), e, file=sys.stderr); continue
        if x.get('hl'): hl_of[seg.material_id] = (x['hl'], hex2(x.get('hlColor', '#FFDC00')), float(x.get('hlScale', 1.2)))
        ic = x.get('icon')
        if typ == 'label' and ic and ic.get('file') and os.path.exists(ic['file']):
            n_icon += 1
            im = draft.VideoMaterial(keep(ic['file'], f'icon_{n_icon}.png'))
            s = float(ic['w']) * W / max(1, im.width)
            try: script.add_segment(draft.VideoSegment(im, tr, clip_settings=ClipSettings(scale_x=s, scale_y=s, **pos(float(ic['cx']), float(ic['cy'])))), '标签图标')
            except Exception as e: print('跳过一个图标：', e, file=sys.stderr)
    elif typ == 'arrow':
        n_arrow += 1
        am = draft.VideoMaterial(keep(os.path.join(a.fx_dir, 'arrow.png'), f'arrow_{n_arrow}.png'))
        s = float(x['w']) * W / max(1, am.width)
        try: script.add_segment(draft.VideoSegment(am, tr, clip_settings=ClipSettings(scale_x=s, scale_y=s, **pos(float(x['cx']), float(x['cy'])))), '箭头')
        except Exception as e: print('跳过一个箭头：', e, file=sys.stderr)
    elif typ == 'effect':
        eff = getattr(draft.VideoSceneEffectType, x.get('name', '彩带'), None)
        if eff is not None:
            try: script.add_effect(eff, tr, track_name='特效')
            except Exception as e: print('跳过一个特效：', e, file=sys.stderr)
script.save()

# 字幕里的高亮词：剪映富文本（同一条字幕分几段样式）
p = os.path.join(root, 'draft_content.json')
dc = json.load(open(p, encoding='utf-8'))
for m in dc['materials']['texts']:
    if m['id'] not in hl_of: continue
    hl, col, sc = hl_of[m['id']]
    c = json.loads(m['content']); b = c['styles'][0]; i = c['text'].find(hl)
    if i < 0: continue
    out = []
    for s0, s1, on in [(0, i, False), (i, i + len(hl), True), (i + len(hl), len(c['text']), False)]:
        if s0 >= s1: continue
        st = json.loads(json.dumps(b)); st['range'] = [s0, s1]
        if on: st['fill']['content']['solid']['color'] = list(col); st['size'] = b['size'] * sc
        out.append(st)
    c['styles'] = out; m['content'] = json.dumps(c, ensure_ascii=False)

# 素材路径改成客户电脑上的路径：<草稿位置>/<草稿名>/materials/…（Windows 的草稿位置用反斜杠接后面）
target = a.root.rstrip('/\\')
win = bool(re.match(r'^[A-Za-z]:', target))
sep = '\\' if win else '/'
work_roots = sorted({drafts, drafts.replace('\\', '/'), drafts.replace('/', '\\')}, key=len, reverse=True)
def fix(v):
    if isinstance(v, str):
        for w in work_roots:
            if v.startswith(w):
                rest = v[len(w):].lstrip('/\\').replace('/', sep).replace('\\', sep)
                return target + sep + rest
        return v
    if isinstance(v, list): return [fix(x) for x in v]
    if isinstance(v, dict): return {k: fix(x) for k, x in v.items()}
    return v
json.dump(fix(dc), open(p, 'w', encoding='utf-8'), ensure_ascii=False)
mp = os.path.join(root, 'draft_meta_info.json')
meta = json.load(open(mp, encoding='utf-8'))
meta = fix(meta)
meta['draft_name'] = a.name
meta['draft_root_path'] = target
meta['draft_fold_path'] = target + sep + a.name
json.dump(meta, open(mp, 'w', encoding='utf-8'), ensure_ascii=False)

base = a.out[:-4] if a.out.endswith('.zip') else a.out
shutil.make_archive(base, 'zip', drafts, a.name)
print(json.dumps({'ok': True, 'zip': base + '.zip', 'texts': len(dc['materials']['texts']), 'icons': n_icon, 'arrows': n_arrow}, ensure_ascii=False))
