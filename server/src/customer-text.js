// 界面用词铁律（老板决策 §七）：客户只看到客户能看懂、且无法反推实现方式的词。
// 所有会出现在客户界面的服务端文案（任务进度、动态、错误、通知、质检说明）都过一遍 scrub()。
// 开发文档与后台（管理员）不受限制。
import { ERROR_TEXT } from '@lj/shared';

// 顺序有讲究：长词在前
const REPLACE = [
  [/InputVideoSensitiveContentDetected\.?PrivacyInformation|InputImageSensitiveContentDetected\.?PrivacyInformation|PrivacyInformation/gi, '画面安全检查'],
  [/Seedance\s*[\d.]*|Seedream\s*[\d.]*|Kling\s*[\d.]*|可灵\s*[\d.]*|豆包视觉|豆包|通义千问|Qwen[-\w.]*|Paraformer|MediaKit|DashScope|OmniHuman/gi, 'AI'],
  [/火山方舟|火山引擎|火山|方舟|\bArk\b|\bARK\b|阿里云|百炼/g, ''],
  [/高级创作权益包|权益包/g, '人像服务'],
  [/私域人像库|人像库/g, '人像认证'],
  [/asset:\/\/\S*/g, ''],
  [/眼部黑条|上半脸遮挡/g, '画面处理'],
  [/打码/g, '画面处理'],
  [/修改合同/g, '分段生成要求'],
  [/末帧接力/g, '镜头衔接'],
  [/视觉模型|大模型|模型/g, 'AI'],
  [/\btokens?\b|令牌/gi, ''],
  [/\bAPI\b|接口/g, '服务'],
  [/\bffmpeg\b/gi, ''],
  [/预计成本约?\s*[\d.]+\s*元/g, ''],
  // 补充说明 2 §0.2：分数、阈值/及格线、自检/质检、成本、报价、去重、拆解、关键词/搜索词都不对客户说
  [/[（(]\s*[≥>]=?\s*\d+\s*分(?!钟)\s*[)）]/g, ''],
  [/[（(]?\s*自动检查\s*\d+\s*分(?!钟)\s*[)）]?[:：]?/g, ''],
  [/(产品|人物|画面|质检|检查)\s*\d+\s*(分(?!钟))?/g, ''],
  [/\d+\s*分(?!钟)/g, ''],
  [/自动检查没(达标|过)|没过标|没达标/g, '不够满意'],
  [/自动检查|质检|自检/g, '检查'],
  [/及格线|阈值/g, ''],
  [/预估积分|报价/g, ''],
  [/成本/g, ''],
  [/去重/g, ''],
  [/拆解/g, '理解'],
  [/搜索词|关键词/g, '方向'],
  [/定妆图/g, '形象预览'],
  [/[（(]\s*[)）]/g, ''],
  [/AI\s*AI/g, 'AI'],
  [/  +/g, ' '],
];

export function scrub(text) {
  if (text === null || text === undefined) return text;
  let s = String(text);
  for (const [re, to] of REPLACE) s = s.replace(re, to);
  return s.trim();
}

/** 任务类型 → 客户看到的名字 */
export const CUSTOMER_JOB_LABELS = {
  recognize_asset: '识别素材', detect_video_type: '识别视频类型',
  plan_keywords: '准备找爆款', find_benchmarks: '找爆款', fetch_source: '准备原视频', prefetch_benchmark: '准备原视频', analyze_benchmark: '看原视频', lookbook: '形象预览', styling: '定妆照', portrait: '本人认证', voice_clone: '声音定制',
  write_script: '写文案', voice: '配音', render: '分段制作', render_segment: '做一段', segment_post: '对口型', make: '制作', finalize: '合成成片', compose: '合成成片',
  retention: '作品保存提醒', save_local: '存到本地',
};

/** 错误给客户看：有错误码的用大白话，没有的去掉实现细节 */
export function customerError(code, message) {
  if (!message && !code) return null;
  // 上游拒收一律用大白话：报文里必然带上游厂商名、参数名、模型名（400 InvalidParameter / content[4] / doubao-seedance-2-5），不能给客户看
  if (code === 'PROVIDER_REJECT') return ERROR_TEXT[code];
  // 服务配置缺口是平台侧的问题：具体缺哪个环境变量只给管理员看，客户一律看到大白话
  if (code === 'PROVIDER_CONFIG') return ERROR_TEXT[code];
  if (code && ERROR_TEXT[code] && (!message || /PrivacyInformation|Seedance|Kling|火山|方舟|模型|API|token|ECONN|fetch|HTTP|\b[45]\d\d\b|stack|undefined|null/i.test(message))) return ERROR_TEXT[code];
  const s = scrub(message);
  if (/ECONN|ETIMEDOUT|socket|fetch failed|TypeError|ReferenceError|SyntaxError|Cannot read|undefined is not/i.test(s)) return '处理时遇到网络或系统问题，系统会自动重试；如果一直不行请联系我们';
  return s;
}
