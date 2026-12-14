// 流量目标定义 —— 沿用灵感引擎（agents.js generateOriginal 的 bizGoalText、industryToKeywords 的搜索词类型、
// 策略模板-通用版-待审.md 的三种素材类型），改成短视频语境。

export const GOAL_KEYS = ['自然流', '付费流', '转私域'];

export const GOALS = {
  自然流: {
    key: '自然流',
    short: '涨粉种草',
    bizGoalText: '自然流种草：涨粉起号、激发需求（要让人想看完、想收藏、想关注、被种草）',
    keywordType: '分享型词',
    keywordExamples: 'XX分享、XX测评、XX开箱、XX避坑、XX合集、XX上手',
    positioning: '以内容本身的生活价值、经验、观看节奏打动人，靠自然推荐获得曝光，不做硬广。目的是「让还没意识到需求的人，看完产生心动」。',
    adaptFocus: '保留原片的生活价值、经验和节奏，结合当条场景自然带出产品，只突出 1~2 个真实且相关的价值点，不生硬堆砌购买话术。',
    cta: '结尾只引导「点赞/收藏/关注」，不喊下单、不喊私信。',
    ctaExamples: ['喜欢就点个关注，下期带你看更多款', '先收藏，挑的时候对照着看'],
    reviewWeights: [
      '评论区有没有人「求链接/问哪里买/问款式」（最高权重，说明种草力强）',
      '收藏数（干货/实用价值高，利于涨粉沉淀）',
      '完播结构：前 3 秒钩子 + 中段信息密度 + 结尾留存',
      '点赞数作为基础门槛（优先不硬性），时效性优先半年内',
    ],
  },
  付费流: {
    key: '付费流',
    short: '投流转化',
    bizGoalText: '付费投流：带货转化（要让人想点、想买、有下单冲动）',
    keywordType: '决策型词',
    keywordExamples: 'XX好物、XX性价比、XX值得买、XX测评结果、XX怎么买、XX怎么选',
    positioning: '这条视频是拿去投流买曝光的，目标是转化。先分清「种草型」（激活潜在需求）还是「强转化型」（承接已有需求）。',
    adaptFocus: '按「吸引注意 → 激发需求 → 说明产品价值 → 促进行动」组织口播；规格、价格、功能必须来自商家填写的信息，不能虚构。',
    cta: '结尾直接引导下单：点左下角小黄车/购物车、现在下单、库存有限等（不得虚构优惠和价格）。',
    ctaExamples: ['喜欢的姐妹直接点左下角小黄车', '想要同款的现在就可以下单'],
    reviewWeights: [
      '视频是否「塑品 + 引导购买」结构，评论区「问价格/求链接/想买/问参数」的人多不多（最高权重）',
      '评论里有人想入手',
      '前 3 秒钩子是否点出「帮你做购买决策」',
      '点赞/收藏作为基础门槛，权重最低',
    ],
  },
  转私域: {
    key: '转私域',
    short: '获客引流',
    bizGoalText: '转私域：获客引流（要让人想评论、想私信、想加微信/进群）',
    keywordType: '钩子型词',
    keywordExamples: 'XX怎么选、XX避坑指南、XX干货、XX别乱买、评论区扣1、私信领XX',
    positioning: '目标不是当场成交，而是把人从公域引到私域（评论区/私信/粉丝群）。本质是获客型内容。',
    adaptFocus: '三段式：① 戳痛点（你是不是也……）② 分析原因（展示专业、建立信任）③ 给方向 + 行动指引（具体怎么做 → 评论区/私信/粉丝群）。只给方向，不给完整答案。',
    cta: '结尾引导进私域：评论区扣 1 / 私信我领 XX / 进粉丝群（不得出现微信号、二维码等违规导流信息）。',
    ctaExamples: ['想知道自己适合哪种，评论区扣 1 我一个个回', '私信我「手镯」，把挑选清单发你'],
    reviewWeights: [
      '视频/文案是否在引导评论区扣 1、私信、领资料，且评论区真有人响应（最高权重）',
      '是否「戳痛点 → 分析 → 留钩子」的获客结构，结尾只给方向不给答案',
      '评论里有人问怎么买/求联系方式',
      '点赞/收藏作为基础门槛，权重最低',
    ],
  },
};

export function goalOf(key) {
  return GOALS[key] || GOALS['自然流'];
}

/** 行业名单（2026-12-09 按《理想成品流程图》02 屏定稿的 10 个，顺序即界面顺序） */
export const INDUSTRIES = ['美妆个护', '家居家纺', '服饰鞋包', '珠宝玉石', '食品生鲜', '母婴用品', '数码家电', '运动户外', '宠物用品', '本地生活'];

/** 旧名 → 新名（老账号、老数据里存的是下面这些名字） */
const INDUSTRY_ALIAS = { '家居百货': '家居家纺', '食品饮料': '食品生鲜', '3C 数码': '数码家电', '3C数码': '数码家电' };

/** 把任意写法的行业名收敛成名单里的写法；不认识的照原样返回 */
export function normalizeIndustry(x) {
  const v = String(x || '').trim();
  if (!v) return '';
  return INDUSTRY_ALIAS[v] || v;
}

/** 一组行业名：去重、去空、按名单顺序整理（不在名单里的排在后面） */
export function normalizeIndustries(list) {
  const set = new Set((Array.isArray(list) ? list : [list]).map(normalizeIndustry).filter(Boolean));
  const known = INDUSTRIES.filter((x) => set.has(x));
  return [...known, ...[...set].filter((x) => !INDUSTRIES.includes(x))];
}
