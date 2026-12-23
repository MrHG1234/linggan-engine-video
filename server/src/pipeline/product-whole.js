// 商品换物：整条一次生成、不分段（2026-12-23 用户定，D100）
//   用户选了（或系统识别成）「商品换物」：直接按客户给的产品把原视频里对应的产品换掉，整条一次交给万相（HappyWan），
//   不再按内容切成几段、也不再逐段让 AI 写替换要求。万相一次最长 45 秒：更长的原片按镜头切换点切成尽量少的几大段。
//   原片里有人对着镜头说话的不走这里（按口播分段，一次生成超过 15~20 秒口播会乱，见 D98）。
//   背景：照作品设置（默认换成相近场景；选了背景图按图换；选了「保持原视频的背景」就不变）。
//   提示词只写「应该怎样」：用部位说法指原片里要换的东西（「人物身上穿的外套」），不点名原片的产品（点名反而被保留，见 12-19 试做）；
//   产品外观只以参考图为准，不用文字描述产品细节（文字会被放大走样，见 D83）。

/**
 * 整条怎么切：不超过 maxSec 就整条一段；更长的切成 ceil(总长 / maxSec) 段，边界尽量落在镜头切换点、各段尽量一样长。
 * @param {{index:number,start:number,end:number}[]} shots
 * @returns {{start:number,end:number,duration:number,shotIndexes:number[],part:string}[]}
 */
export function planProductChunks(shots, total, { maxSec = 45, minSec = 2 } = {}) {
  const T = Number(total);
  if (!(T > 0)) return [];
  const list = Array.isArray(shots) ? shots : [];
  const idxIn = (s, e) => list.filter((x) => Number(x.end) > s + 0.05 && Number(x.start) < e - 0.05).map((x) => x.index);
  if (T <= maxSec + 0.05) return [{ start: 0, end: T, duration: T, shotIndexes: idxIn(0, T), part: '商品换物（整条一次生成）' }];
  const n = Math.ceil(T / maxSec);
  const cuts = [...new Set(list.map((x) => Number(x.start)).filter((t) => t > 0.05 && t < T - 0.05))].sort((a, b) => a - b);
  const bounds = [0];
  for (let k = 1; k < n; k++) {
    const prev = bounds[bounds.length - 1];
    const ideal = (T * k) / n;
    // 这一刀的可选范围：离上一刀不少于 minSec、不超过 maxSec；剩下的段数还能装下剩下的长度
    const lo = Math.max(prev + minSec, T - maxSec * (n - k));
    const hi = Math.min(prev + maxSec, T - minSec * (n - k));
    const near = cuts.filter((t) => t >= lo - 1e-6 && t <= hi + 1e-6);
    const pick = near.length ? near.reduce((a, b) => (Math.abs(b - ideal) < Math.abs(a - ideal) ? b : a)) : Math.min(hi, Math.max(lo, ideal));
    bounds.push(Math.round(pick * 1000) / 1000);
  }
  bounds.push(T);
  return bounds.slice(0, -1).map((s, i) => {
    const e = bounds[i + 1];
    return { start: s, end: e, duration: e - s, shotIndexes: idxIn(s, e), part: `商品换物（第 ${i + 1}/${n} 大段）` };
  });
}

// 产品名里的词 → 原片里那件东西的部位说法（只说部位、不描述原片的产品）
const WEAR = [
  [/外套|夹克|大衣|风衣|羽绒|棉服|西装|皮衣|开衫|马甲/, '外套'],
  [/连衣裙|裙/, '裙子'],
  [/裤/, '裤子'],
  [/衬衫|t恤|卫衣|毛衣|针织|上衣|吊带|背心|打底/i, '上衣'],
];
const JEWEL = [
  [/手镯|镯/, '人物手腕上戴的手镯'], [/手链|手串/, '人物手腕上戴的手链'], [/戒指|指环/, '人物手上戴的戒指'],
  [/项链|吊坠|锁骨链/, '人物脖子上戴的项链'], [/耳环|耳钉|耳坠|耳饰/, '人物戴的耳饰'], [/发夹|发箍|发饰|头饰/, '人物头上的发饰'],
  [/手表|腕表/, '人物手腕上戴的手表'], [/眼镜|墨镜/, '人物戴的眼镜'], [/帽/, '人物戴的帽子'],
];

/**
 * 原片里要换的那件东西怎么指：{ slot: 「人物身上穿的外套」, follow: 「穿着方式、动作带出的褶皱和摆动」 }
 * 先看产品名，认不出再看行业，都认不出就说「画面里展示的产品」。
 */
export function productSlot(name = '', industry = '') {
  const t = String(name || '');
  for (const [re, slot] of JEWEL) if (re.test(t)) return { slot, follow: '佩戴的位置、角度和光泽变化' };
  // 先认衣服（「包臀裙」「靴裤」是衣服），再认鞋、包
  const wears = [...new Set(WEAR.filter(([re]) => re.test(t)).map((x) => x[1]))];
  const outfit = wears.length > 1 || (wears.length > 0 && /套装|搭配|一身|穿搭|配/.test(t));
  if (outfit) return { slot: '人物身上穿的那身衣服', follow: '穿着方式、动作带出的褶皱和摆动' };
  if (wears.length) return { slot: `人物身上穿的${wears[0]}`, follow: '穿着方式、动作带出的褶皱和摆动' };
  if (/套装|穿搭/.test(t)) return { slot: '人物身上穿的那身衣服', follow: '穿着方式、动作带出的褶皱和摆动' };
  if (/鞋|靴/.test(t)) return { slot: '人物脚上穿的鞋子', follow: '穿着方式和走动时的动态' };
  if (/包/.test(t) && !/包装|包邮|礼包/.test(t)) return { slot: '人物身上的包', follow: '背法、拿法和随动作的晃动' };
  const ind = String(industry || '');
  if (/服饰|服装|女装|男装|童装/.test(ind)) return { slot: '人物身上穿的衣服', follow: '穿着方式、动作带出的褶皱和摆动' };
  if (/珠宝|玉石|首饰/.test(ind)) return { slot: '人物戴的首饰', follow: '佩戴的位置、角度和光泽变化' };
  return { slot: '画面里展示的产品', follow: '手持方式、摆放位置和展示角度' };
}

/**
 * 整条一次生成的提示词（直接提交，不再交给 skill 改写：和卡点变装一样用固定结构，结果稳定、可对比）。
 * productLabels：产品参考图的指代（@图片N）；personLabels：客户人物照片的指代；sceneLabel：背景参考图的指代。
 */
export function wholeProductPrompt({ V = '@视频1', name = '', slot, follow, productLabels = [], personLabels = [], personText = '', sceneLabel = '', sceneMode = 'similar', textLine = '', extra = '' }) {
  const P = productLabels.join('、');
  const nm = String(name || '').trim();
  const swapPerson = personLabels.length > 0 || !!String(personText || '').trim();
  const swapScene = !!sceneLabel || sceneMode === 'similar';
  const what = ['产品', swapPerson ? '人物' : '', swapScene ? '背景' : ''].filter(Boolean).join('、');
  const keep = `${swapPerson ? '人物的表情' : '人物的长相、发型、表情'}、每一个动作和停顿，镜头机位、运动、构图、景别，剪辑节奏和转场时刻`;
  const lines = [`参考${V}生成同一条视频。只换${what}，其他全部与${V}逐帧一致：${keep}。`];
  if (P) lines.push(`产品：${V}里${slot}，从第一帧到最后一帧都换成${P}里的${nm ? `那件（${nm}）` : '产品'}；款式、颜色、材质和细节以${P}为准，${follow}跟随${V}。`);
  else if (nm) lines.push(`产品：${V}里${slot}，从第一帧到最后一帧都换成${nm}，${follow}跟随${V}。`);
  else lines.push(`产品：${V}里${slot}换成同品类、配色和纹样明显不同的另一款，${follow}跟随${V}。`);
  if (personLabels.length) lines.push(`人物：${V}里的人物换成${personLabels.join('、')}里的人物，长相以照片为准，动作和神态照${V}演绎。`);
  else if (swapPerson) lines.push(`人物：${V}里的人物换成这样一位模特：${String(personText).trim()}；动作和神态照${V}演绎。`);
  if (sceneLabel) lines.push(`背景：换成${sceneLabel}中的场景，空间、陈设和色调以${sceneLabel}为准，人物站位、机位和光线方向跟随${V}，人物与新背景的透视和光照融合自然。`);
  else if (sceneMode === 'similar') lines.push(`背景：换成与${V}同类型、氛围相近的场景，空间布局、机位和光线照${V}。`);
  else lines.push(`背景：与${V}完全相同。`);
  lines.push(textLine || '全片画幅保持干净，画面上缘、中部与下缘均为连续场景延伸，纯实拍质感。');
  if (extra) lines.push(`补充要求：${extra}`);
  return lines.join('\n');
}
