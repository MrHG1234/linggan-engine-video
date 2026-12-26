// Mock LLM / 视觉模型：按 task 生成结构合理、确定性的结果，让整条流水线在没有密钥时也能端到端跑通。
// 调用方通过 meta 传入生成所需的上下文（真实 provider 忽略 meta）。
import { createHash } from 'node:crypto';
import { goalOf } from '@lj/shared/goals.js';

const h = (s) => parseInt(createHash('md5').update(String(s)).digest('hex').slice(0, 8), 16);
const rnd = (seed) => (h(seed) % 10000) / 10000;

function productWord(meta) {
  const b = String(meta.brief || '');
  const m = b.match(/([一-龥]{2,8}(?:手镯|手串|项链|戒指|耳环|吊坠|玉镯|手链|包|鞋|裙|口红|面霜|精华|茶|杯))/);
  if (m) return m[1];
  const ind = String(meta.industry || '');
  return { 珠宝玉石: '玉手镯', 服饰鞋包: '连衣裙', 美妆个护: '口红', 食品生鲜: '花茶', 家居家纺: '香薰', 母婴用品: '宝宝辅食', 数码家电: '蓝牙耳机', 运动户外: '瑜伽垫', 宠物用品: '猫粮', 本地生活: '探店' }[ind] || (ind.slice(0, 4) || '好物');
}

const generators = {
  keywords(meta) {
    const p = productWord(meta);
    const broad = p.length > 2 ? p.slice(-2) : p;
    const g = goalOf(meta.goal);
    const suffix = { 自然流: ['分享', '推荐', '上手'], 付费流: ['怎么选', '值得买', '好物'], 转私域: ['避坑', '怎么挑', '干货'] }[g.key];
    return {
      routes: [
        { intent: '核心产品词（精准）', keywords: [{ text: `${p}${suffix[0]}`, kind: 'precise' }], note: '紧扣客户产品' },
        { intent: '品类泛化（吃流量）', keywords: [{ text: `${broad}${suffix[1]}`, kind: 'broad' }], note: '往上泛化一层' },
        { intent: '场景泛化', keywords: [{ text: `${broad}${suffix[2]}`, kind: 'broad' }], note: '更宽的大类词' },
      ],
    };
  },

  // 找对标决策：模拟一个「像人一样」的运营：搜词 → 切最多点赞 → 翻页 → 打开详情 → 读评论 → 完成
  findLoop(meta) {
    const s = meta.state || {};
    const kws = meta.keywords || [];
    const used = s.usedKeywords || [];
    const cands = s.candidates || [];
    const opened = cands.filter((c) => c.detailRead);
    if (s.hint && /已经搜过|已读过|已打开/.test(s.hint) && cands.length >= 3) return finishPick(cands);
    if (!used.length) return { action: 'search', keyword: kws[0] || '好物分享' };
    if (!s.sorted) return { action: 'sort', mode: 'most_liked' };
    if (cands.length < 8 && (s.page || 0) < 1) return { action: 'next_page' };
    if (used.length < Math.min(2, kws.length)) return { action: 'search', keyword: kws[used.length] };
    if (used.length === 2 && s.applied?.[`sort:most_liked`] !== 2) return { action: 'sort', mode: 'most_liked' };
    const top = [...cands].sort((a, b) => (b.stats?.likes || 0) - (a.stats?.likes || 0));
    const next = top.find((c) => !c.detailRead);
    if (opened.length < 3 && next) return { action: 'open_detail', id: next.id };
    const unreadComments = top.slice(0, 3).find((c) => c.detailRead && !c.commentsRead);
    if (unreadComments && (s.commentReads || 0) < 1) return { action: 'read_comments', id: unreadComments.id };
    return finishPick(cands);
  },

  reviewFirst(meta) {
    const c = meta.candidates || [];
    return { picks: c.map((x, i) => ({ i, l: x.stats?.likes || 0 })).sort((a, b) => b.l - a.l).slice(0, meta.keep || 6).map((x) => ({ index: x.i + 1 })) };
  },

  reviewFinal(meta) {
    const c = meta.candidates || [];
    const g = goalOf(meta.goal);
    const order = c.map((x, i) => ({ x, i, s: (x.stats?.likes || 0) * 0.5 + (x.stats?.collects || 0) * 2 + (x.stats?.comments || 0) * 3 - Math.abs((x.durationSec || 20) - 20) * 300 }))
      .sort((a, b) => b.s - a.s);
    return {
      picks: order.map(({ x, i }, r) => ({
        index: i + 1,
        reason: `前 3 秒直接${r % 2 ? '抛出痛点' : '亮出产品上手效果'}，${Math.round(x.durationSec || 20)} 秒节奏紧凑，${g.key === '自然流' ? '评论区有人问款式和链接，种草力强' : g.key === '付费流' ? '评论里问价格、求链接的人多，转化信号明确' : '结尾引导评论区扣 1，响应的人不少'}；画面以人物 + 产品为主，换成你的${productWord(meta)}很自然。`,
        hook_strength: Math.round((0.9 - r * 0.07) * 100) / 100,
        replicability: Math.round((0.88 - r * 0.05) * 100) / 100,
        structure_match: r < 2 ? 'match' : 'partial',
        suggested_type: r < 2 ? '' : '自然流',
      })),
    };
  },

  findFeedback(meta) {
    const n = (meta.picks || []).length;
    return `这次按「${goalOf(meta.goal).key}」帮你找到了 ${n} 条好替换的视频，都是人物 + 产品为主、节奏紧凑的结构，换成你的产品很顺。第 1 条钩子最强，建议优先用它；如果想要更高赞的，可以点「换一批」再找一轮。`;
  },

  analysis(meta) {
    const shots = meta.shots || [];
    const tr = meta.transcript || [];
    const n = shots.length || 1;
    const parts = n >= 4
      ? [{ part: '钩子', shotIndexes: [0] }, { part: '痛点 / 展示', shotIndexes: shots.slice(1, Math.ceil(n / 2)).map((s) => s.index) }, { part: '卖点', shotIndexes: shots.slice(Math.ceil(n / 2), n - 1).map((s) => s.index) }, { part: '引导', shotIndexes: [n - 1] }]
      : [{ part: '钩子', shotIndexes: [0] }, { part: '展示与卖点', shotIndexes: shots.slice(1).map((s) => s.index) }];
    const dur = shots.reduce((a, s) => a + s.duration, 0) || Number(meta.durationSec) || (tr.at(-1)?.end ?? 0);
    // 每段必须带 start/end：服务端要按这些时间边界切物理片段（真实模型同样要求），只给 shotIndexes 无法定位
    // 这里按镜头时长比例把全片均分给各段，保证首尾相接且覆盖全片
    const weights = parts.map((p) => Math.max(1, p.shotIndexes.length));
    const totalW = weights.reduce((a, b) => a + b, 0);
    let cursor = 0;
    const withTime = parts.map((p, i) => {
      const start = cursor;
      const end = i === parts.length - 1 ? dur : Math.round((cursor + (dur * weights[i]) / totalW) * 1000) / 1000;
      cursor = end;
      return { ...p, start: Math.round(start * 1000) / 1000, end };
    });
    return {
      narration: { hasSpeech: !!(meta.speechDet?.present ?? (tr.length > 0)), reason: tr.length ? '转写里有人对镜头讲话的内容' : '没有识别到口播' },
      hook: { text: tr[0]?.text || '开场直接展示上手效果', visual: shots[0]?.vision?.action || '人物面对镜头', type: /吗|是不是|？|\?/.test(tr[0]?.text || '') ? '提问' : '结果前置', why: '开口就点中目标人群的真实困扰，同时画面直接给出产品，3 秒内交代「这条和你有关」。' },
      rhythm: { shotCount: n, avgShotSec: Math.round((dur / n) * 10) / 10, description: `共 ${n} 个镜头，平均 ${(dur / n).toFixed(1)} 秒一切；开头快切抓注意力，中段在产品特写上停留更久，结尾干脆收束。` },
      structure: withTime.map((p) => ({ ...p, purpose: { 钩子: '留住人', '痛点 / 展示': '让人对号入座并看到产品', 卖点: '讲清为什么值得', 引导: '给出下一步动作', 展示与卖点: '展示产品并讲清价值' }[p.part] })),
      shotRoles: shots.map((s, i) => ({ index: s.index, role: i === 0 ? '钩子：抛出问题/亮出效果' : i === n - 1 ? '收尾引导' : s.vision?.productVisible ? '产品展示/卖点' : '情绪铺垫' })),
      whyViral: ['钩子与目标人群强相关，前 3 秒留存高', '产品特写镜头多、质感好，评论区追问款式', '时长短、信息密度高，完播率好'],
      styleAnchor: { color: '暖调、低饱和', lighting: '柔和自然光', composition: '竖屏居中、主体占画面 1/2 以上', mood: '温柔、有质感' },
      bizFit: { match: 'match', where: `第 1 个镜头放钩子，中段镜头放卖点，最后 1 个镜头放${goalOf(meta.goal).cta.slice(0, 12)}…` },
      replicateAdvice: { keep: ['开场钩子的句式和画面节奏', '产品特写的运镜'], swap: ['人物', '产品', '背景小道具'], risky: shots.filter((s) => s.vision?.faceVisible).length > 2 ? ['真人口播镜头较多，替换人物时需要更仔细地对口型'] : [] },
    };
  },

  personDescribe() {
    return { gender: '女', ageRange: '28-35', face: '鹅蛋脸，眉眼温和', hair: '黑色及肩中长发', skin: '自然白皙', build: '匀称', style: '温柔知性，常穿浅色针织', promptZh: '一位约 30 岁的东方女性，鹅蛋脸、眉眼温和，黑色及肩中长发，肤色自然白皙，身材匀称，穿浅色针织上衣，气质温柔知性。' };
  },

  // D83：提示词优化。模拟环境原样返回草稿（真实环境由 LLM 按 skill 改写）
  // 卡点变装造型方案：模拟环境给一个固定方案
  outfitStyling(meta) {
    return {
      scene: '墙面换成浅暖灰色，地面换成浅灰木纹地砖，柜子换成浅木色，柜子上的摆件换成一盆绿植',
      opening: '0.0秒侧身站在门口；1.5秒转身面向镜头撩一下头发；3.5秒站定双手插兜看向镜头',
      looks: (meta.looks || []).map((l) => ({ lookId: l.lookId, hair: '长发披肩', makeup: '自然妆', accessories: '细项链', shoes: '小白鞋' })),
    };
  },
  // D106：核对每套衣服——模拟环境默认都对
  outfitCheck(meta) { return { frames: (meta.expect || []).map((look, i) => ({ frame: i + 1, look })) }; },
  // D98：原片上的字（模拟：每帧一条字幕 + 开头一个标题 + 一个标签 + 一个箭头）
  overlayLocate(meta) {
    return { frames: (meta.times || []).map((t) => ({ t, items: [
      { kind: '字幕', text: '模拟字幕', box: [150, 820, 850, 870], color: '#FFFFFF', stroke: '#000000' },
      ...(t < 1 ? [{ kind: '标题', text: '哈喽！', box: [520, 160, 940, 290], color: '#FFFFFF', stroke: '#000000' }] : []),
      { kind: '标签', text: '原品牌 原产品', box: [440, 620, 900, 700], color: '#FFE15A', stroke: '' },
      ...(t > 1 && t < 3 ? [{ kind: '箭头', text: '', box: [780, 280, 900, 390], color: '#E81C24', stroke: '' }] : []),
    ] })) };
  },
  overlayOcr() { return [{ bbox_2d: [150, 822, 850, 868], text: '模拟字幕' }, { bbox_2d: [520, 630, 700, 660], text: '原品牌' }, { bbox_2d: [520, 666, 900, 692], text: '原产品' }]; },
  productLocate() { return { box: [300, 500, 600, 700] }; },
  speechScene(meta) { return { scenes: [{ images: Array.from({ length: meta.count || 1 }, (_, i) => i + 1), scene: '明亮的现代办公室休息区，浅暖色墙面，人物身后是一排浅木色书架和几盆绿植，顶上是暖白色筒灯，背景自然虚化' }] }; },
  // D107：看嘴——模拟环境都当在说
  qcConfirm() { return { items: [] }; },
  anchorCheck() { return { person: 'model', hair: 'model', scene: 'new', broken: false, reason: '' }; },
  speakerCheck(meta) { return { groups: (meta.times || []).map((_, i) => ({ n: i + 1, mouth: 'talking' })) }; },
  // 口播一段的字幕花字计划：按字幕段把新口播等分（只验证流程）
  speechSegPlan(meta) {
    const n = Math.max(1, (meta.intervals || []).length);
    const t = [...String(meta.speech || '').replace(/[，。！？、,.!?]/g, '')];
    const per = Math.ceil(t.length / n) || 1;
    const subs = (meta.intervals || []).length ? Array.from({ length: n }, (_, i) => ({ from: i + 1, to: i + 1, orig: `原字幕${i + 1}`, origHighlight: '', text: t.slice(i * per, (i + 1) * per).join(''), highlight: '' })).filter((x) => x.text) : [];
    return { subtitles: subs, subtitleStyle: '白色粗体、细黑描边', highlightStyle: '亮黄色、大一号的粗体', subtitlePos: '整行居中，在画面约 78% 高度处', others: [{ orig: '旧品牌 旧产品', kind: '产品标签', style: '黄色字', where: '产品旁边', from: 0.5, to: 3, action: 'replace', text: meta.product?.name || '新产品' }], stickers: '', hasProduct: true, oldProduct: '原来的产品', show: '照原视频的拿法展示' };
  },
  // 口播读音提示：模拟环境把数字和英文字母挑出来（读音随便给，只验证流程）
  speechReading(meta) {
    const t = String(meta.text || '');
    const items = [...new Set(t.match(/[A-Za-z]+|\d+%?/g) || [])].slice(0, 12).map((x) => ({ text: x, pinyin: /^[A-Za-z]+$/.test(x) ? x.toUpperCase().split('').join(' ') : 'mock' }));
    return { items, chars: (meta.polyphones || []).map((x) => ({ n: x.n, pinyin: 'mock' })) };
  },
  videoPromptOptimize(meta) {
    return { prompt: String(meta.draft || ''), notes: '模拟：原样返回草稿' };
  },
  segmentContract(meta) {
    const p = meta.productName || '产品';
    return {
      segments: (meta.segments || []).map((s) => ({
        index: s.index,
        original_objects: ['人物', '商品', '背景场景'],
        preserve: '原片的动作、运镜、构图、景别、节奏、光线与背景布局',
        change: `场景换成相近的同类场景；人物换成参考人物（五官发型一致，表情动作照原片）；产品换成${p}（款式材质 100% 还原）`,
        existing_objects: ['桌面', '背景墙'],
        remove: ['画面花字字幕', '贴纸', '原产品残影'],
        edit_prompt: `把视频中的人物替换为{{PERSON_REFS}}中的同一个人（保持五官、发型、肤色一致，表情、口型、手势照原视频），把视频中的商品替换为{{PRODUCT_REFS}}中的${p}{{RELAY_REF}}；背景换成同类型、氛围相近的场景。几乎一比一还原原视频的动作、运镜、构图、节奏和光线；去掉画面上的花字字幕；${p}的形状、材质、纹理、颜色、比例严格以参考图为准，不得增减细节，不得出现文字或 LOGO。`,
      })),
    };
  },

  script(meta) {
    const g = goalOf(meta.goal);
    const p = meta.productName || '这款';
    const sents = meta.sentences || [];
    const lines = sents.map((s, i) => {
      const dur = s.end - s.start;
      const want = Math.max(4, Math.round(dur * 4.5));
      let text;
      if (!s.text) text = '';
      else if (i === 0) text = `${p}到底怎么挑？今天一次说清楚`;
      else if (i === sents.length - 1) text = g.ctaExamples[0];
      else text = [`先看上手，${p}的质感一眼就出来了`, `日常通勤戴着也不挑衣服`, `细节做得很用心，经得起近看`, `送妈妈送自己都很合适`, `颜色温润，越戴越有味道`][i % 5];
      if (text.length > want * 1.3) text = text.slice(0, Math.ceil(want * 1.2));
      return { index: i, original: s.text, text, role: i === 0 ? '钩子' : i === sents.length - 1 ? '引导' : '卖点' };
    });
    return { lines, title: `${p}怎么挑？看完少走弯路`, hashtags: [`#${p}`, '#好物分享', '#新手必看'], fogg: { motivation: '送礼/犒劳自己', ability: '挑选方法简单', prompt: '节日临近', covered: 3 }, cta: g.ctaExamples[0] };
  },

  textContract(meta) {
    const p = meta.productName || '这款';
    // 模拟改写：标题换成客户产品、保留原意；「关注」类引导保留；原字幕删除（成片按新配音出字幕）
    const swap = { 你是不是也挑不到合适的: `${p}总挑不对？`, 先看上手效果: '先看上手效果', 近看细节: `${p}细节`, 再看光泽: '再看质感', 日常怎么搭: '日常这样搭', 喜欢就关注我: '喜欢就关注我' };
    return { items: (meta.texts || []).map((t) => (t.style === '字幕' ? { id: t.id, action: 'delete', text: '' } : /关注|收藏|看到最后|上手效果/.test(t.text) ? { id: t.id, action: 'keep', text: t.text } : { id: t.id, action: 'replace', text: swap[t.text] || `${p}${t.text.slice(-4)}` })) };
  },

  scriptRevise(meta) {
    const lines = meta.lines || [];
    const m = String(meta.instruction || '').match(/第\s*(\d+)\s*句/);
    const i = Math.min(lines.length - 1, m ? Number(m[1]) - 1 : lines.findIndex((l) => l.text));
    if (i < 0) return { lines: [], note: '没有需要改的' };
    const ask = String(meta.instruction || '').replace(/^(把|帮我|请|第\s*\d+\s*句)+/, '').replace(/[，。！!]/g, '').slice(0, 10);
    return { lines: [{ index: i, text: `${ask}，${String(lines[i].text || '').slice(0, 8)}` }], note: `按你的意思改了第 ${i + 1} 句` };
  },

  scriptLine(meta) {
    return { text: `${String(meta.current || '').replace(/[。！!]$/, '')}，真的很适合你`.slice(0, Math.max(6, Math.round((meta.durationSec || 2) * 5))), note: '换成更口语的说法' };
  },

  shotVision(meta) {
    const s = meta.shot || {};
    const i = s.index || 0;
    const face = meta.hasFace ?? (i % 2 === 0);
    // 只在这几个帧里出现（调用方按镜头长短只送 1~3 张）；哪张都没命中就按送出去的都算
    const sent = Array.isArray(meta.framesSent) && meta.framesSent.length ? meta.framesSent : ['first', 'mid', 'last'];
    const pick = (wanted) => { const f = wanted.filter((k) => sent.includes(k)); return f.length ? f : sent.slice(); };
    return {
      shotType: face ? (meta.hasProduct ? '手持佩戴' : '口播人物') : '产品特写',
      scale: ['近景', '特写', '中景'][i % 3], camera: ['固定', '推', '手持晃动'][i % 3],
      action: face ? '人物面对镜头说话，抬手展示手腕上的产品' : '产品在手腕上缓慢转动，展示质感',
      subjects: face ? ['女性主播', '手镯'] : ['手镯', '手腕'],
      productVisible: true, productDesc: '浅色玉质宽版手镯', faceVisible: face, facePosition: face ? '画面上方居中' : '', outfit: face ? '浅色针织上衣' : '', outfitChangeInShot: false,
      textOverlay: meta.text || '', lighting: '柔和暖光',
      // 模拟：与 mock 浏览器合成的对标视频一致——每个镜头顶部居中一条标题花字；第 2 个镜头底部另有一条原字幕
      texts: [{ text: ['你是不是也挑不到合适的', '先看上手效果', '近看细节', '再看光泽', '日常怎么搭', '喜欢就关注我'][i % 6], box: { x: 0.1, y: 0.045, w: 0.8, h: 0.055 }, style: i === 0 ? '标题' : '标签', frames: pick(['first', 'mid', 'last']) },
        ...(i === 1 ? [{ text: '今天教你三秒看出好坏', box: { x: 0.15, y: 0.78, w: 0.7, h: 0.05 }, style: '字幕', frames: pick(['first', 'mid']) }] : [])], swapTargets: { person: face, product: true }, replicability: 0.82, risk: face ? '真人口播镜头，替换后要对口型' : '',
    };
  },

  // 全片风格锚：给一套完整、可用的统一设计（和默认值略有不同：标题用 zoom 入场）
  styleAnchor() {
    return {
      look: { quality: '手机实拍、清晰、略暖', color: '暖调、低饱和', lighting: '柔和自然光', composition: '竖屏居中、主体占画面 1/2 以上', mood: '温柔、有质感' },
      editing: { pace: '中', transitions: '硬切为主', note: '节奏紧凑，信息密度高' },
      layout: { titleY: 0.1, subtitleY: 0.74, emphasisZone: 'middle', align: 'center' },
      textStyle: {
        title: { color: '#FFFFFF', stroke: '#000000', bg: '', size: 'large', bold: true, anim: 'zoom' },
        subtitle: { color: '#FFFFFF', stroke: '#000000', bg: '', size: 'medium', bold: true },
        emphasis: { color: '#FFE14D', stroke: '#000000', bg: '', size: 'medium', bold: true, anim: 'pop' },
      },
    };
  },

  // 识别视频类型（D100）：标题像换装 → 卡点变装；转写像在说话 → 出镜口播；其他 → 商品换物
  videoTypeDetect(meta) {
    if (/变装|换装/.test(String(meta.title || ''))) return { type: 'outfit', faceOnCamera: true, talkingToCamera: false, outfitCount: 2, reason: '画面里换了两套衣服' };
    if (meta.speech?.present) return { type: 'talk', faceOnCamera: true, talkingToCamera: true, outfitCount: 1, reason: '画面里有人对着镜头讲解' };
    return { type: 'product', faceOnCamera: false, talkingToCamera: false, outfitCount: 1, reason: '没人说话，以展示产品为主' };
  },

  // 看穿搭：标题里有「变装 / 换装」的对标 → 前一半帧是第 1 套、后一半是第 2 套；其他一律「只有一套」
  looks(meta) {
    const frames = Array.isArray(meta.frames) ? meta.frames : [];
    if (!/变装|换装/.test(String(meta.title || '')) || frames.length < 2) return { isOutfitChange: false, kind: '无', confidence: 0.9, looks: [{ id: 1, desc: '浅色针织上衣', role: '主推' }], frames: frames.map((f) => ({ label: f.label, look: 1 })), unsure: [] };
    const half = Math.ceil(frames.length / 2);
    return {
      isOutfitChange: true, kind: '卡点变装', confidence: 0.88,
      looks: [{ id: 1, desc: '米白针织开衫+蕾丝长裙', role: '主推' }, { id: 2, desc: '黑色吊带短裙', role: '主推' }],
      frames: frames.map((f, i) => ({ label: f.label, look: i < half ? 1 : 2 })), unsure: [],
    };
  },

  qc(meta) {
    const seed = rnd(meta.candidateId || Math.random());
    const bars = !!meta.maskBarsDrawn;
    const product = bars ? 0.8 : 0.72 + seed * 0.26;
    const face = meta.hasPerson ? 0.7 + rnd((meta.candidateId || '') + 'f') * 0.28 : 0.9;
    const defect = 0.75 + rnd((meta.candidateId || '') + 'd') * 0.24;
    const issues = [];
    if (bars) issues.push({ frame: 2, type: 'mask_bar', severity: 'high', issue: '人物眼部出现黑色长条' });
    if (product < 0.78) issues.push({ frame: 3, type: 'product', severity: 'medium', issue: '手镯宽度比参考图略窄' });
    return { productScore: r2(product), faceScore: r2(face), defectScore: r2(defect), hardFail: bars, issues, summary: bars ? '人物眼部出现黑色长条，需要重做' : issues.length ? '整体可用，产品宽度略有偏差' : '产品、人物、画面均符合要求' };
  },

  faceDetect(meta) {
    return { faces: meta.hasFace === false ? [] : [{ x: 0.36, y: 0.16, w: 0.28, h: 0.17, confidence: 0.92 }] };
  },
};

function finishPick(cands) {
  const top = [...cands].sort((a, b) => (b.detailRead ? 1 : 0) - (a.detailRead ? 1 : 0) || (b.stats?.likes || 0) - (a.stats?.likes || 0)).slice(0, 3);
  return { action: 'finish', picks: top.map((c) => ({ id: c.id, reason: '高赞、时长合适、人物 + 产品为主，好替换' })) };
}
const r2 = (x) => Math.round(x * 100) / 100;

export function makeMockLLM({ name = 'mock', latencyMs = 30 } = {}) {
  return {
    name,
    async chat({ task, json, meta = {}, model = 'mock' }) {
      // R8：识别场景 / 产品也要有 mock（第一轮只覆盖了带 promptId 的任务）
      if (task === 'recognizeScene') { const t = '暖光卧室里的木质梳妆台，米色窗帘，画面柔和'; return { text: t, data: json ? { desc: t } : undefined, usage: { inputTokens: 0, outputTokens: 0 }, cost: { provider: name, model, yuan: 0.02, usage: {} } }; }
      if (task === 'recognizeProduct') { const d = { category: '粉底液', attrs: [{ k: '颜色', v: '自然色' }, { k: '瓶身', v: '磨砂玻璃' }] }; return { text: JSON.stringify(d), data: json ? d : undefined, usage: { inputTokens: 0, outputTokens: 0 }, cost: { provider: name, model, yuan: 0.02, usage: {} } }; }
      await new Promise((r) => setTimeout(r, latencyMs));
      const g = generators[task];
      if (!g) throw new Error(`mock LLM 不认识的任务：${task}`);
      const out = g(meta);
      const text = typeof out === 'string' ? out : JSON.stringify(out);
      return { text, data: json ? out : undefined, usage: { inputTokens: 0, outputTokens: 0 }, cost: { provider: name, model, yuan: 0, usage: {} } };
    },
  };
}
