// 素材软提醒（补充说明 2 §4）：不合格当场温和提示，用户坚持也能保存——这里只给提示，从不拦截。
import { probe } from '@lj/media';

export const LIMITS = { person: 10, product: 30, material: 200, selfie: 200, voice: 10, bgm: 30 }; // MB，超过只提醒

export async function assetTips(kind, file, size) {
  const tips = [];
  let info = null;
  try { info = await probe(file); } catch (_) {}
  const mb = size / 1024 / 1024;
  if (kind === 'person') {
    if (mb > 10) tips.push('照片超过 10MB，可以压缩一下再传');
    if (info && Math.min(info.width, info.height) < 1080) tips.push('照片有点小，短边 1080 像素以上效果最好');
  }
  if (kind === 'product' && info && Math.min(info.width, info.height) < 1080) tips.push('产品图有点小，短边 1080 像素以上效果最好');
  if (kind === 'selfie' && info) {
    if (info.duration < 15 || info.duration > 30) tips.push(`视频 ${Math.round(info.duration)} 秒，建议 15~30 秒，一镜到底`);
    if (Math.min(info.width, info.height) < 1080) tips.push('建议手机竖屏 1080p 拍摄');
    if (info.width > info.height) tips.push('建议竖屏拍');
    if (info.fps && info.fps < 29) tips.push('建议 30 帧以上');
    if (mb > 200) tips.push('视频超过 200MB，可以剪短一点');
  }
  if (kind === 'voice' && info) {
    if (info.duration < 15 || info.duration > 30) tips.push(`录音 ${Math.round(info.duration)} 秒，建议 15~30 秒`);
    if (mb > 10) tips.push('录音超过 10MB');
  }
  return { tips, info: info ? { width: info.width, height: info.height, duration: info.duration } : null };
}

/** 人物整体的提醒（照片张数等） */
export function personTips({ photos = 0 }) {
  const tips = [];
  if (photos < 3) tips.push('人物照片建议 3~4 张：1 张正脸 + 2~3 张不同角度，每张都要和别的不一样');
  if (photos > 4) tips.push('人物照片 3~4 张就够了');
  return tips;
}
