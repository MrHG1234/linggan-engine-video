// 成片实际用的背景音乐 → 给客户看的说法（M10：按 renders.options.bgmUsed 说真话，不写死「沿用原片」）
const LABELS = { original: '沿用原片音乐', ambient: '节奏相近的音乐', licensed: '节奏相近的音乐', upload: '你上传的音乐', none: '这一版没有音乐' };
export function bgmUsedLabel(kind) {
  return LABELS[kind] || '已配好背景音乐';
}
