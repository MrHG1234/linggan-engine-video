// 从补充需求里取出 @ 到的名字（标题副行用：「照着 @小鹿 的爆款做 · 主播小雅 · 小金瓶」）
const TOKEN = /@\[([^\]\n]{1,40})\]\((product|person|voice|scene|script):([\w:.-]{1,80})\)/g;

export function briefMentions(raw) {
  return [...new Set([...String(raw || '').matchAll(TOKEN)].map((m) => m[1]))].slice(0, 3);
}
