// 口播长度适配的提示条（确认页 / 制作页文案块共用）
/** 秒数说成人话：48 秒 / 1 分 30 秒 */
export const secText = (x) => { const v = Math.round(Number(x) || 0); return v >= 60 ? `${Math.floor(v / 60)} 分${v % 60 ? ` ${v % 60} 秒` : ''}` : `${v} 秒`; };

/** 口播长度适配（2026-12-17）：@ 了自己的口播稿 → 成片多长、截还是续拍 */
export default function ScriptPlanTip({ sp, compact = false }) {
  const head = `你的口播稿${sp.name ? `《${sp.name}》` : ''} ${sp.chars} 字，约 ${secText(sp.estSec)}；原片 ${secText(sp.origSec)}`;
  const body = sp.mode === 'extend' ? `成片约 ${secText(sp.outSec)}：前面照原片做，片尾从最后一段接着续拍约 ${secText(sp.tailSec)}（续拍按秒计费）`
    : sp.mode === 'cut' ? `只用原片前 ${secText(sp.cutAt || sp.outSec)}（截在一句话的末尾），后面的不做、不花钱；原片结尾的引导画面不会出现`
      : '和原片差不多长，照原片做';
  const warn = sp.warn === 'max' ? `片尾续拍最多 60 秒，超出的约 ${secText(sp.overSec)} 不会生成：建议删掉约 ${Math.ceil(sp.overSec * 5)} 字，或换一条更长的对标`
    : sp.warn === 'long' ? `片尾要续拍 ${secText(sp.tailSec)}，越长越容易走样：建议删掉约 ${Math.ceil((sp.tailSec - 30) * 5)} 字，或换一条更长的对标`
      : sp.warn === 'short' ? `成片偏短，只有约 ${secText(sp.outSec)}：建议补到 ${Math.ceil(6 * 5)} 字以上` : '';
  return (
    <div className={`confirm2-plan ${warn ? 'warn' : ''} ${compact ? 'compact' : ''}`}>
      <b>{head}</b>
      <span className="xs">{body}{sp.basis === 'estimate' ? '（按 5 字/秒估，配音好后按真实时长算）' : ''}</span>
      {warn && <span className="xs confirm2-plan-w">{warn}</span>}
    </div>
  );
}
