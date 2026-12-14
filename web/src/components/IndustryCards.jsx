// 行业大卡片（10 个，照《理想成品流程图》02 屏）：图标是按图自绘的 SVG，选中变红框 + 右上勾。
// 首次登录（Welcome）和「设置 · 我的行业」共用这一套。
import { Check } from 'lucide-react';

const I = ({ children }) => <svg viewBox="0 0 40 40" style={{ width: 40, height: 40 }}>{children}</svg>;

export const INDUSTRY_CARDS = [
  { name: '美妆个护', hint: '粉底、口红、护肤', icon: <I><rect x="15" y="4" width="10" height="7" rx="1.5" fill="#ffc85c" /><rect x="11" y="11" width="18" height="25" rx="4" fill="#ffd9c2" /><rect x="14" y="20" width="12" height="7" rx="1" fill="#fff" opacity=".7" /></I> },
  { name: '家居家纺', hint: '床品、香薰、收纳', icon: <I><rect x="4" y="18" width="32" height="14" rx="3" fill="#9fb29a" /><rect x="6" y="12" width="12" height="8" rx="3" fill="#eef0e8" /><rect x="22" y="12" width="12" height="8" rx="3" fill="#eef0e8" /><rect x="4" y="30" width="3" height="6" fill="#8b6a4e" /><rect x="33" y="30" width="3" height="6" fill="#8b6a4e" /></I> },
  { name: '服饰鞋包', hint: '女装、鞋靴、箱包', icon: <I><path d="M14 6l-8 5 3 7 4-2v18h14V16l4 2 3-7-8-5c-1 3-3 4-6 4s-5-1-6-4z" fill="#8ea3b8" /></I> },
  { name: '珠宝玉石', hint: '翡翠、和田玉、黄金', icon: <I><circle cx="20" cy="22" r="12" fill="none" stroke="#7fc7a6" strokeWidth="5" /><circle cx="20" cy="9" r="4" fill="#ffc85c" /></I> },
  { name: '食品生鲜', hint: '零食、水果、茶饮', icon: <I><path d="M6 20h28a14 14 0 0 1-28 0z" fill="#e9a46a" /><path d="M12 16c0-4 3-8 8-8s8 4 8 8" fill="none" stroke="#f4d39b" strokeWidth="3" /></I> },
  { name: '母婴用品', hint: '奶瓶、童装、玩具', icon: <I><circle cx="20" cy="15" r="8" fill="#f6c7b0" /><rect x="11" y="24" width="18" height="12" rx="6" fill="#f2a7b9" /></I> },
  { name: '数码家电', hint: '小家电、耳机、配件', icon: <I><rect x="6" y="8" width="28" height="18" rx="3" fill="#7c6cff" /><rect x="14" y="28" width="12" height="4" rx="2" fill="#c4bdff" /></I> },
  { name: '运动户外', hint: '瑜伽、露营、骑行', icon: <I><circle cx="20" cy="20" r="13" fill="#34d399" opacity=".8" /><path d="M8 16c8 2 16 2 24 0M8 24c8-2 16-2 24 0M20 7v26" stroke="#0b0b10" strokeWidth="1.6" fill="none" opacity=".5" /></I> },
  { name: '宠物用品', hint: '猫粮、玩具、窝垫', icon: <I><ellipse cx="20" cy="26" rx="9" ry="7" fill="#e0b27c" /><circle cx="10" cy="15" r="3.5" fill="#e0b27c" /><circle cx="17" cy="10" r="3.5" fill="#e0b27c" /><circle cx="24" cy="10" r="3.5" fill="#e0b27c" /><circle cx="31" cy="15" r="3.5" fill="#e0b27c" /></I> },
  { name: '本地生活', hint: '餐饮、美业、门店', icon: <I><path d="M8 34V16l12-9 12 9v18z" fill="#ff8a8a" /><rect x="16" y="22" width="8" height="12" fill="#14141c" /></I> },
];

/** 多选行业大卡片（5 列）；选中：红框 + 右上勾 */
export function IndustryPicker({ value = [], onChange }) {
  const toggle = (x) => onChange(value.includes(x) ? value.filter((y) => y !== x) : [...value, x]);
  return (
    <div className="ind-grid">
      {INDUSTRY_CARDS.map((c) => (
        <button type="button" key={c.name} className={`ind-card ${value.includes(c.name) ? 'on' : ''}`} onClick={() => toggle(c.name)} aria-pressed={value.includes(c.name)}>
          {value.includes(c.name) && <span className="check on ind-check"><Check size={12} /></span>}
          {c.icon}
          <div className="ind-name">{c.name}</div>
          <div className="ind-hint">{c.hint}</div>
        </button>
      ))}
    </div>
  );
}
