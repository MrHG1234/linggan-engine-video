// 补充需求里的 @ 提及（产品 / 人物 / 声音）。前端把选中项序列化成 `@[名称](kind:id)` 嵌在句子里。
// 服务端解析出结构化的 mentions，给 AI 的文字里只保留「@名称」。
const RE = /@\[([^\]\n]{1,40})\]\((product|person|voice|scene|script):([\w:.-]{1,80})\)/g;

/** @returns {{ text: string, mentions: { products: {id,name}[], persons: {id,name}[], voices: {id,name}[] } }} */
export function parseBrief(raw) {
  const mentions = { products: [], persons: [], voices: [], scenes: [], scripts: [] };
  const key = { product: 'products', person: 'persons', voice: 'voices', scene: 'scenes', script: 'scripts' };
  const text = String(raw || '').replace(RE, (_m, name, kind, id) => {
    const list = mentions[key[kind]];
    if (!list.some((x) => x.id === id)) list.push({ id, name });
    return `@${name}`;
  }).replace(/\s+/g, ' ').trim();
  return { text, mentions };
}

/** 名称像文件名 / 相机默认名 / 纯数字串：不给模型看（N2） */
export const looksLikeFileName = (name) => {
  const n = String(name || '').trim();
  return !n || /\.(jpe?g|png|webp|heic|gif|mp4|mov|m4a|mp3|wav)$/i.test(n) || /^(IMG|DSC|DSCN|DCIM|VID|MVIMG|WechatIMG|wx_camera|mmexport|Screenshot)[_\-\d]/i.test(n) || /^[\d_\-\s.]+$/.test(n);
};

/**
 * 给模型用的补充需求（N2）：@场景 / @文案 / @声音 整个去掉（各走各的字段）；@产品 / @人物 换成不带 @ 的名称；
 * 文件名式的名称整个不进提示词；手打的「@」也去掉。
 */
export function briefForModel(raw) {
  return String(raw || '')
    .replace(RE, (_m, name, kind) => (['product', 'person'].includes(kind) && !looksLikeFileName(name) ? String(name).trim() : ' '))
    .replace(/@/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export const mentionToken = (kind, id, name) => `@[${String(name).replace(/[\]\n]/g, '')}](${kind}:${id})`;

/** 从补充需求里粗判流量目标（界面不再让客户选目标；DECISIONS D50） */
export function inferGoal(text) {
  const t = String(text || '');
  if (/私域|加微|加v|私信|进群|评论区扣|留资|获客/i.test(t)) return '转私域';
  if (/投流|带货|下单|转化|成交|购物车|卖货|直播间/.test(t)) return '付费流';
  return '自然流';
}

/** 「语速快一点 / 慢一点」→ 语速调整 */
export function speedDelta(text) {
  const t = String(text || '');
  if (/快一?点|快些|加快|语速快|太慢/.test(t)) return 0.1;
  if (/慢一?点|慢些|放慢|语速慢|太快/.test(t)) return -0.1;
  return 0;
}
