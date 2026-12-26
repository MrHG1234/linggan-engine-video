// 配置：只从环境变量读取（启动时加载项目根目录或 server/ 下的 .env，若存在）。绝不在日志中打印密钥。
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(__dirname, '..', '..');

/** 解析 .env 的一行 → [键, 值]；注释行 / 空行返回 null */
export function parseDotEnvLine(line) {
  const m = String(line).match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (!m || String(line).trim().startsWith('#')) return null;
  // 「KEY=      # 说明」这种只有注释的行按空值处理（以前会把「# 说明」当成值，比如 FFMPEG_PATH 变成一串注释，服务端 ffmpeg 全部起不来）
  let v = m[2].startsWith('#') ? '' : m[2].replace(/\s+#.*$/, '');
  if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
  return [m[1], v];
}

function loadDotEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const kv = parseDotEnvLine(line);
    if (kv && process.env[kv[0]] === undefined) process.env[kv[0]] = kv[1];
  }
}
if (!process.env.LJ_SKIP_DOTENV) { loadDotEnv(resolve(ROOT, '.env')); loadDotEnv(resolve(ROOT, 'server', '.env')); }

const env = (k, d = '') => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const bool = (k, d = false) => { const v = env(k, ''); return v === '' ? d : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase()); };
const int = (k, d) => { const n = parseInt(env(k, ''), 10); return Number.isFinite(n) ? n : d; };
const float = (k, d) => { const n = parseFloat(env(k, '')); return Number.isFinite(n) ? n : d; };

function benchmarkProvider(mock) {
  const explicit = env('BENCHMARK_PROVIDER', '').toLowerCase();
  const hasKey = !!env('REDFOX_API_KEY');
  if (explicit === 'client') return 'client';
  if (explicit === 'redfox') return hasKey ? 'redfox' : 'client';
  return !mock && hasKey ? 'redfox' : 'client';
}

/** 抖音找对标是否还要求客户在电脑客户端里扫码登录抖音（红狐通道开着就不用） */
export const douyinLoginRequired = (cfg) => cfg?.benchmark?.provider !== 'redfox';

export function loadConfig(overrides = {}) {
  const mode = env('PROVIDER_MODE', 'mock');
  const mock = mode === 'mock';
  const pick = (k, real) => (mock ? 'mock' : env(k, real));
  const dataDir = resolve(ROOT, env('DATA_DIR', './.data'));
  // 每段直出清晰度：SEGMENT_RESOLUTION > FINAL_RESOLUTION > SEEDANCE_RESOLUTION > 720p
  const segmentResolution = env('SEGMENT_RESOLUTION', env('FINAL_RESOLUTION', env('SEEDANCE_RESOLUTION', '720p')));
  const cfg = {
    port: int('PORT', 8790),
    host: env('HOST', '0.0.0.0'),
    publicUrl: env('PUBLIC_URL', `http://127.0.0.1:${int('PORT', 8790)}`),
    dataDir,
    appSecret: env('APP_SECRET', ''),
    providerMode: mode,
    embeddedMockClient: bool('EMBEDDED_MOCK_CLIENT', mock),
    workerConcurrency: int('WORKER_CONCURRENCY', 4),
    role: env('ROLE', 'all'), // all | api | worker
    adminEmails: env('ADMIN_EMAILS', 'admin@example.com').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    // 余额 ×10 迁移（W-6）默认关：只有显式打开 MIGRATE_CREDIT_X10=1 才跑，保护真实数据
    migrateCreditX10: bool('MIGRATE_CREDIT_X10', false),
    // 客户不能自己注册（账号由专属顾问开通）；mock / e2e 里默认开着，测试照旧能注册
    allowSelfRegister: bool('ALLOW_SELF_REGISTER', mock),
    signupBonus: int('SIGNUP_BONUS_CREDITS', mock ? 200000 : 2000),
    creditPerYuan: float('BILLING_CREDIT_PER_YUAN', 100),
    billing: {
      creditPerYuan: float('BILLING_CREDIT_PER_YUAN', 100),  // 2026-12-09 拍板：1 元 = 100 积分（扣费同口径）
      markup: float('BILLING_MARKUP', 2),                     // 按真实成本 × 2 扣积分（毛利 50%），以后可调低
      maxCreditsPerVideo: int('BILLING_MAX_CREDITS_PER_VIDEO', 0), // 单条上限（0=关闭；补充说明 2：不报价、不冻结，只逐笔查余额）
    },
    // 充值（不接在线支付）：档位金额、起充金额、默认顾问
    recharge: {
      tiersYuan: env('RECHARGE_TIERS_YUAN', '3800,6800,9800').split(',').map((x) => Number(String(x).trim())).filter((n) => Number.isFinite(n) && n > 0),
      minYuan: int('RECHARGE_MIN_YUAN', 100),
      advisor: { name: env('ADVISOR_NAME', '专属顾问'), qr: env('ADVISOR_QR', ''), phone: env('ADVISOR_PHONE', '') },
    },
    ffmpegPath: env('FFMPEG_PATH', ''),
    ffprobePath: env('FFPROBE_PATH', ''),
    fontFile: env('SUBTITLE_FONT_FILE', ''),
    findMode: env('FIND_MODE', 'loop'),
    // 抖音找对标 / 无水印下载走哪条通道：redfox = 服务端直连红狐数据（客户不用扫码登录抖音）；client = 客户电脑上的抖音浏览器
    // 真实模式：配了 REDFOX_API_KEY 且没显式写 client 就默认 redfox；mock 模式只有显式写 redfox 才走红狐（测试不花钱、不联网）
    benchmark: { provider: benchmarkProvider(mock) },
    redfox: {
      apiKey: env('REDFOX_API_KEY'),
      baseUrl: env('REDFOX_BASE_URL', 'https://redfox.hk'),
      searchPool: env('REDFOX_SEARCH_POOL', 'quality') === 'broad' ? 'broad' : 'quality',
    },
    // 导出剪映工程（D98）：跑 server/tools/jianying/make_draft.py 的 Python（装了 pyJianYingDraft；服务器上是 /opt/linggan/pyenv）
    jianying: { python: env('JIANYING_PYTHON', existsSync('/opt/linggan/pyenv/bin/python') ? '/opt/linggan/pyenv/bin/python' : 'python3') },
    videoTypeAuto: bool('VIDEO_TYPE_AUTO', true), // 确认页自动识别视频类型（D100，平台承担约 1~2 分钱/条）
    trustMode: bool('TRUST_MODE', false),          // 信任模式（后台预留，界面不上）：每段都好了直接合成成片
    autoFinalize: bool('AUTO_FINALIZE', true),      // 每段都好了自动合成成片（默认开；背景音乐要用户选时仍留给用户点按钮）
    retentionDays: int('WORK_RETENTION_DAYS', 15), // 作品在服务器保存天数
    remindBeforeDays: int('WORK_REMIND_BEFORE_DAYS', 3),
    llm: {
      provider: pick('LLM_PROVIDER', 'qwen'),
      apiKey: env('DASHSCOPE_API_KEY'),
      baseUrl: env('DASHSCOPE_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
      models: {
        keyword: env('LLM_KEYWORD_MODEL', 'qwen-plus'), find: env('LLM_FIND_MODEL', 'qwen-plus'), review: env('LLM_REVIEW_MODEL', 'qwen-plus'),
        analysis: env('LLM_ANALYSIS_MODEL', 'qwen-plus'), script: env('LLM_SCRIPT_MODEL', 'qwen-plus'),
      },
      stallTimeoutMs: int('LLM_STALL_TIMEOUT_MS', 300000),
    },
    vision: {
      provider: pick('VISION_PROVIDER', 'qwen-vl'),
      model: env('VISION_MODEL', 'qwen3.7-plus'), qcModel: env('VISION_QC_MODEL', 'qwen3.7-plus'),
      ocrModel: env('OCR_MODEL', 'qwen3.5-ocr'), // 精确读字的位置（D98：看原视频记下原片每条字的框，擦字 / 系统加字用）
      doubaoModel: env('DOUBAO_VISION_MODEL', 'doubao-1-5-vision-pro-32k-250115'),
      faceDetector: mock ? 'mock' : env('FACE_DETECTOR', 'vision'),
      // 送给 AI 看的帧数（客户电脑照旧抽 3 张，这里只决定送几张给 AI 看）：auto | 3 | 2 | 1，其他值当 auto
      shotFrames: ['3', '2', '1'].includes(env('SHOT_VISION_FRAMES', 'auto')) ? env('SHOT_VISION_FRAMES', 'auto') : 'auto',
      // 全片风格锚抽几帧看（3~10）
      styleFrames: Math.max(3, Math.min(10, int('STYLE_ANCHOR_FRAMES', 6))),
      // 逐镜头看图 / 逐帧标字的并发（2026-12-21 提速）：原来是串行，镜头多的片子线性变慢。
      // 线上上游限流就把它调小（1 = 恢复旧的串行行为），不用改代码。
      shotConcurrency: Math.max(1, Math.min(6, int('SHOT_VISION_CONCURRENCY', 3))),
      // 「看原视频」里逐帧标字的并发（2026-12-21 提速）：视觉分批 / OCR 逐帧都在这里压峰值。
      // 原来是视觉串行、OCR 4 并发；现在默认视觉 3 批、OCR 6 帧同时跑。上游限流就往小调。
      overlayConcurrency: Math.max(1, Math.min(8, int('OVERLAY_CONCURRENCY', 3))),
      // 变装视频「看穿搭」（2026-12-17）：off 关掉整步；最多送几帧；AI 把握低于多少就当不是变装
      looks: env('LOOKS_DETECT', 'on') !== 'off',
      looksMaxFrames: Math.max(6, Math.min(48, int('LOOKS_MAX_FRAMES', 32))),
      looksMinConfidence: Math.max(0, Math.min(1, Number(env('LOOKS_MIN_CONFIDENCE', '0.6')) || 0.6)),
    },
    // 火山 AI MediaKit（对口型 + 音乐分轨共用一个 Key）
    mediakit: { apiKey: env('MEDIAKIT_API_KEY'), baseUrl: env('MEDIAKIT_BASE_URL', 'https://mediakit.cn-beijing.volces.com') },
    ark: { apiKey: env('ARK_API_KEY'), baseUrl: env('ARK_BASE_URL', 'https://ark.cn-beijing.volces.com/api/v3') },
    video: {
      providers: mock ? ['mock'] : env('VIDEO_PROVIDERS', 'happywan') /* 2026-12-18 用户定：全部走万相（HappyWan），不再用 Seedance */.split(',').map((s) => s.trim()).filter(Boolean),
      stylingConcurrency: Math.max(1, Math.min(10, int('STYLING_CONCURRENCY', 6))), // 定妆照同时出几张（D103，原来固定 3）；上游限流就调小
      seedanceModel: env('SEEDANCE_MODEL', 'doubao-seedance-2-5-260628'),
      resolution: env('SEEDANCE_RESOLUTION', '720p'),
      seedancePrice: float('SEEDANCE_PRICE_PER_SEC_YUAN', 1.83),
      // 各清晰度单价（元/秒，含参考视频计价，按方舟价目估算，真实联调后按账单校准）
      priceBySize: { '480p': float('SEEDANCE_PRICE_480P', 0.9), '720p': float('SEEDANCE_PRICE_720P', float('SEEDANCE_PRICE_PER_SEC_YUAN', 1.83)), '1080p': float('SEEDANCE_PRICE_1080P', 4.1) },
      // 每段直出成片画面的清晰度（不再有低清小样 → 升高清两跑）；finalResolution 是它的别名，给 estimateYuan 的默认参数用
      segmentResolution,
      finalResolution: segmentResolution,
      klingEnabled: bool('KLING_ENABLED', false),
      kling: { accessKey: env('KLING_ACCESS_KEY'), secretKey: env('KLING_SECRET_KEY'), baseUrl: env('KLING_BASE_URL', 'https://api-beijing.klingai.com'), price: float('KLING_PRICE_PER_SEC_YUAN', 0.6) },
      // 阿里云百炼 HappyWan：真人素材兜底引擎（Seedance 的 edit 会因 PrivacyInformation 拒收真人参考视频）。
      // 必须用业务空间专属域名，公共 dashscope 域名不支持这个模型。默认 720P。
      happywan: {
        apiKey: env('DASHSCOPE_API_KEY'),
        // 没单独填就复用 DASHSCOPE_BASE_URL：剥掉 /compatible-mode/v1 后缀得到业务空间根域名
        baseUrl: env('DASHSCOPE_HAPPYWAN_BASE_URL') || String(env('DASHSCOPE_BASE_URL') || '').replace(/\/compatible-mode\/v\d+\/?$/, '').replace(/\/+$/, ''),
        model: env('HAPPYWAN_MODEL', 'happywan'),
        resolution: '720p',
        pricePerSec: float('HAPPYWAN_PRICE_PER_SEC_YUAN', 0.6),
        // 遇到真人隐私拒收时自动换到它；关掉则只在 VIDEO_PROVIDERS 显式包含时才用
        fallbackOnPrivacy: bool('HAPPYWAN_FALLBACK_ON_PRIVACY', true),
        // 提示词里怎么指代素材（D83）：at = @视频1 / @图片N（万相3.0 口径，HappyWan 同一形态，默认）；plain = 参考视频 / 参考图N（D80 旧写法）
        refStyle: env('HAPPYWAN_REF_STYLE', 'at') === 'plain' ? 'plain' : 'at',
      },
      candidates: int('PREVIEW_CANDIDATES', int('CANDIDATES_PER_SEGMENT', 1)), // 每段出几版候选（不满意单段重做）
      relay: bool('RELAY', true),
      // 2026-12-18：第 1 段做好后其余段同时提交（不再一段等一段）；背景要换成相近场景时，用第 1 段的画面当各段的背景参考图
      parallel: bool('SEGMENT_PARALLEL', true),
      segmentConcurrency: int('SEGMENT_CONCURRENCY', 3), // 同时生成几段
      outfitWhole: bool('OUTFIT_WHOLE', true), // 卡点变装整条一次生成（2026-12-18 D94）
      // 出片后逐套核对衣服，换错的那一截自动重做一次再接回去，费用平台承担、不扣客户积分（2026-12-25 D106）；超过 outfitFixMaxSec 秒只提示、不自动做
      outfitFix: bool('OUTFIT_FIX', true),
      outfitFixMaxSec: float('OUTFIT_FIX_MAX_SEC', 6),
      // 商品换物整条一次生成、不分段（2026-12-23 D100）；原片超过 productWholeMaxSec 按镜头切换点切成尽量少的几大段（万相一次最长 45 秒）
      productWhole: bool('PRODUCT_WHOLE', true),
      productWholeMaxSec: Math.max(5, Math.min(45, float('PRODUCT_WHOLE_MAX_SEC', 45))),
      voiceoverTts: bool('VIDEO_VOICEOVER_TTS', true), // 画外旁白：系统配音 + 原片音乐，画面按镜头分段做（D107）；false = 让视频模型自己念
      speechAi: bool('SPEECH_BY_MODEL_AI', true), // AI 改写的口播也让人物照原片开口说（D95）
      speechChunkMaxSec: float('SPEECH_CHUNK_MAX_SEC', 15), // 12-20 实测：一次生成超过 20 秒口播明显变乱
      // 用自己口播稿的口播作品画面里的字：plan = 生成无字版、系统照原片加字（D98 默认）；model = 交给视频模型画
      speechTextMode: env('SPEECH_TEXT_MODE', 'plan') === 'model' ? 'model' : 'plan', // 口播作品：相邻段合并成不超过这么长的一大段（0 = 不合并）
      minGenSec: float('MIN_GEN_SEC', 2), // 视频模型一次至少生成几秒：更短的段从原片多取一截当参考，生成后剪回这一段
      scenePlate: bool('SCENE_PLATE', true), // 背景参考图先用生图模型去掉人和字（只留空房间），失败就直接用那一帧
      mockLatencyMs: int('MOCK_VIDEO_LATENCY_MS', 1500),
      mockFailFirst: bool('MOCK_VIDEO_FAIL_FIRST', false),
    },
    image: { provider: pick('IMAGE_PROVIDER', 'seedream'), model: env('SEEDREAM_MODEL', 'doubao-seedream-5-0-pro-260628') },
    volc: { ak: env('VOLC_ACCESS_KEY_ID'), sk: env('VOLC_SECRET_ACCESS_KEY'), region: env('VOLC_REGION', 'cn-beijing') },
    portrait: { provider: pick('PORTRAIT_PROVIDER', 'volc'), libraryEnabled: mock ? true : bool('VOLC_PORTRAIT_LIBRARY_ENABLED', true) },
    storage: {
      provider: env('STORAGE_PROVIDER', 'local'),
      bucket: env('TOS_BUCKET'), endpoint: env('TOS_ENDPOINT', 'tos-cn-beijing.volces.com'), region: env('TOS_REGION', 'cn-beijing'),
      expires: int('STORAGE_PRESIGN_EXPIRES', 7200),
    },
    asr: { provider: pick('ASR_PROVIDER', 'paraformer'), paraformerModel: env('PARAFORMER_MODEL', 'paraformer-v2'), volcAppId: env('VOLC_SPEECH_APPID'), volcToken: env('VOLC_SPEECH_TOKEN') },
    tts: {
      concurrency: Math.max(1, Math.min(6, int('TTS_CONCURRENCY', 3))), // 同时配几句（D103，原来一句一句配）；1 = 恢复旧做法
      provider: pick('TTS_PROVIDER', 'volc'), volcCluster: env('VOLC_TTS_CLUSTER', 'volcano_tts'), volcVoice: env('VOLC_TTS_VOICE', 'zh_female_vv_uranus_bigtts'),
      volcResourceId: env('VOLC_TTS_RESOURCE_ID', 'seed-tts-2.0'), // 豆包语音合成 2.0
      // 照参考声音念稿子（人物有说话视频时的配音，D96）：火山方舟 Seed-Audio-1.5「音频参考」；官方价格未公布，按第三方约 1 元/分钟保守记 1.2
      seedAudio: { model: env('SEED_AUDIO_MODEL', 'doubao-seed-audio-1-5-261128'), speechRate: int('SEED_AUDIO_SPEECH_RATE', 20), pricePerMin: float('SEED_AUDIO_PRICE_PER_MIN_YUAN', 1.2) },
      aliyunModel: env('ALIYUN_TTS_MODEL', 'qwen3-tts-flash'), aliyunVoice: env('ALIYUN_TTS_VOICE', 'Cherry'),
      clonePriceYuan: float('VOICE_CLONE_PRICE_YUAN', 5),  // 声音复刻一次性费用（估算，联调后按账单校准）
      cloneSpeakerIds: env('VOLC_TTS_SPEAKER_IDS', '').split(',').map((x) => x.trim()).filter(Boolean), // 火山控制台预先申请的音色 ID 池
    },
    // 对口型 v1 必备、默认开启：mock 模式用直通模拟；真实模式默认火山 AI MediaKit（共用 MEDIAKIT_API_KEY）。设 none 可关闭。
    lipsync: { provider: mock ? (env('LIPSYNC_PROVIDER', 'mock') === 'none' ? 'none' : 'mock') : env('LIPSYNC_PROVIDER', 'volc-mediakit'), pricePerSec: float('LIPSYNC_PRICE_PER_SEC_YUAN', 0.0167) }, // 1 元/分钟
    moderation: { provider: mock ? 'local' : env('MODERATION_PROVIDER', 'local') },
    // 形象预览（老板 2026-12-08 拍板：默认关）：确认短页没有原片画面、制作页没有展示位，它也不是视频生成的输入
    lookbook: { enabled: bool('LOOKBOOK_ENABLED', false) },
    // 字幕与花字两条渲染路径：overlay（默认）= 模型出干净画面（参考帧先擦字）+ 代码叠字；model = 视频模型按提示词直接在画面里写字
    textRenderMode: env('TEXT_RENDER_MODE', 'overlay') === 'model' ? 'model' : 'overlay',
    // 合成成片（D84，不卡顿）：interp = mci 运动插帧（默认）| blend 相邻帧混合 | none 重复帧；
    // maxStretch = 生成段时长对不上原段时最多均匀变速多少；seamFade = 同一镜头被切开的接缝交叉淡化秒数（0 关掉）
    compose: {
      interp: ['mci', 'blend', 'none'].includes(env('COMPOSE_INTERP', 'mci')) ? env('COMPOSE_INTERP', 'mci') : 'mci',
      maxStretch: Math.max(0, Math.min(0.3, float('COMPOSE_MAX_STRETCH', 0.15))),
      seamFade: Math.max(0, Math.min(0.5, float('COMPOSE_SEAM_FADE', 0.2))),
    },
    // 发给视频模型的提示词（D83）：代码只拼一份「画布式」短草稿，再连同引擎对应的 skill 交给 LLM 优化后才提交
    videoPrompt: {
      optimize: bool('VIDEO_PROMPT_OPTIMIZE', true),
      model: env('LLM_PROMPT_OPT_MODEL', env('LLM_SCRIPT_MODEL', 'qwen-plus')),
      // 背景：keep = 背景不变（默认，与画布常规写法一致，成功率高）；similar = 换成同类型、氛围相近的场景（D43 旧口径）
      // 2026-12-17：没选背景图时默认换成同类型、氛围相近的场景；EDIT_SCENE_MODE=keep 退回保持原背景
      sceneMode: env('EDIT_SCENE_MODE', 'similar') === 'keep' ? 'keep' : 'similar',
      maxLen: int('VIDEO_PROMPT_MAX_LEN', 500),
      // 2026-12-18 口播作品：每段让 LLM 挑出容易念错的地方（多音字 / 数字 / 符号 / 英文缩写）标拼音，加在提示词最后
      speechReading: bool('SPEECH_READING', true),
      optimizeSpeech: bool('VIDEO_PROMPT_OPTIMIZE_SPEECH', false), // 口播模板默认不交给 skill 改写
    },
    // 原片音乐分轨（2026-12-08 拍板 P3）：真实环境默认火山 AI MediaKit（volc-mediakit，没配 MEDIAKIT_API_KEY 就视为未启用）；ark-audio 留作备份，成片用节奏相近的音乐
    audioSep: {
      provider: mock ? env('AUDIO_SEPARATION_PROVIDER', 'mock') : env('AUDIO_SEPARATION_PROVIDER', 'volc-mediakit'),
      endpoint: env('AUDIO_SEPARATION_ENDPOINT'),
      token: env('AUDIO_SEPARATION_TOKEN'),
      model: env('AUDIO_SEPARATION_MODEL', 'doubao-seed-audio-1-5-261128'),
      pricePerMin: float('AUDIO_SEPARATION_PRICE_PER_MIN_YUAN', 0.07), // volc-mediakit 0.07 元/分钟
    },
    // 擦掉参考视频里的字（2026-12-25，D107）：真实环境用火山 AI MediaKit 精细化擦除（和对口型 / 分轨共用一个 Key），约 1 元/分钟；local = 退回 ffmpeg 抹糊
    textErase: { provider: mock ? env('TEXT_ERASE_PROVIDER', 'local') : env('TEXT_ERASE_PROVIDER', 'volc-mediakit'), pricePerMin: float('TEXT_ERASE_PRICE_PER_MIN_YUAN', 1) },
    // 听声音分辨「念的旁白」和「唱的歌」（D107）：off = 只按转出来的文字判断
    voiceKind: { provider: mock || env('VOICE_KIND_PROVIDER', 'qwen-omni') === 'off' ? 'none' : 'qwen-omni', model: env('VOICE_KIND_MODEL', 'qwen3-omni-flash') },
    qc: { passScore: float('QC_PASS_SCORE', 0.75), maxRerender: int('QC_MAX_RERENDER', 0) }, // 12-14 老板拍板：默认不自动重做（每段只生成 1 版直接给客户看，要不要再抽一次由客户点「重做这段」）；设 ≥1 才会检查不达标时自动再做
    // 分段：每段 ≤12 秒（如 0–5 秒、5–12 秒…），逐段返回给客户检查；不满意的段单独重做
    // 每段 3~5 秒（补充说明 2）：上限 5 秒；下限 4 秒（视频编辑引擎要求 ≥4 秒）
    segment: { maxSec: float('SEGMENT_MAX_SEC', 5), minSec: float('SEGMENT_MIN_SEC', 4), cutConcurrency: Math.max(1, Math.min(4, int('SEGMENT_CUT_CONCURRENCY', 3))) }, // 2026-12-22：按内容切段原来逐段串行，改成限并发
    // 「看原视频」的等待上限（2026-12-21 提速）：原来两处都是硬写 20 分钟，线上慢大多卡在这。
    //   waitSavedSec：等确认页/后台预取把原视频存好的最长时间，等不到就当场自己下（默认 90 秒）
    //   clientPrepSec：走电脑客户端下载+预处理的最长时间；客户端不在线会直接报错，不再干等（默认 10 分钟）
    analyze: {
      reuse: env('ANALYZE_REUSE', 'on') !== 'off', // 「再做一条」直接用上一条看过的原片和结果（D103）
      waitSavedSec: Math.max(0, Math.min(600, int('ANALYZE_WAIT_SAVED_SEC', 90))),
      clientPrepSec: Math.max(60, Math.min(1800, int('ANALYZE_CLIENT_PREP_SEC', 600))),
    },
    // D-c：隐式 AI 元数据照写；画面角标永远不叠（visibleLabel 保留常量只为兼容读配置的地方）
    aigc: { producer: env('AIGC_PRODUCER_ID', 'lingjing-video'), visibleLabel: false },
    ...overrides,
  };
  mkdirSync(cfg.dataDir, { recursive: true });
  // 老配置项已废弃：配了也只提示一句，不打印任何环境变量的值
  if (process.env.PREVIEW_RESOLUTION) console.warn('PREVIEW_RESOLUTION 已废弃：每段直接按 SEGMENT_RESOLUTION 生成');
  if (!cfg.appSecret) {
    // 没配 APP_SECRET 时生成一个并持久化在数据目录（仅开发便利；生产必须显式配置）
    const f = resolve(cfg.dataDir, '.app-secret');
    if (existsSync(f)) cfg.appSecret = readFileSync(f, 'utf8').trim();
    else { cfg.appSecret = randomBytes(32).toString('hex'); import('node:fs').then((fs) => fs.writeFileSync(f, cfg.appSecret, { mode: 0o600 })); }
  }
  return cfg;
}

/** 给后台展示用：只显示是否配置，不显示值 */
export function configSummary(cfg) {
  const has = (v) => (v ? '已配置' : '未配置');
  return {
    providerMode: cfg.providerMode,
    llm: `${cfg.llm.provider}（DASHSCOPE_API_KEY ${has(cfg.llm.apiKey)}）`,
    vision: cfg.vision.provider,
    billing: `1 元 = ${cfg.billing.creditPerYuan} 积分 × ${cfg.billing.markup}；单条上限 ${cfg.billing.maxCreditsPerVideo || '关闭'}；每笔向上取整`,
    video: `${cfg.video.providers.join(' → ')}（每段直出 ${cfg.video.segmentResolution}）（ARK_API_KEY ${has(cfg.ark.apiKey)}；Kling ${cfg.video.klingEnabled ? '开' : '关'}）`,
    image: cfg.image.provider, asr: cfg.asr.provider, tts: cfg.tts.provider, lipsync: `${cfg.lipsync.provider}${cfg.lipsync.provider === 'volc-mediakit' ? `（MEDIAKIT_API_KEY ${has(cfg.mediakit?.apiKey)}）` : ''}`,
    portrait: `${cfg.portrait.provider}（人像库权益 ${cfg.portrait.libraryEnabled ? '开' : '关'}）`,
    // 只显示有没有配，绝不输出地址/令牌的值
    audioSep: `${cfg.audioSep.provider}（${cfg.audioSep.provider === 'volc-mediakit' ? `MEDIAKIT_API_KEY ${has(cfg.mediakit?.apiKey)}${cfg.mediakit?.apiKey ? '' : ' → 成片用节奏相近的音乐'}` : cfg.audioSep.provider === 'mock' || cfg.audioSep.endpoint ? '已配置' : '未配置 → 成片用节奏相近的音乐'}）`,
    storage: `${cfg.storage.provider}${cfg.storage.provider === 'tos' ? `（bucket ${cfg.storage.bucket || '未配置'}）` : ''}`,
    embeddedMockClient: cfg.embeddedMockClient,
    benchmark: cfg.benchmark?.provider === 'redfox' ? `redfox 红狐数据（${cfg.redfox?.searchPool === 'broad' ? '广域库' : '优质库'}；REDFOX_API_KEY ${has(cfg.redfox?.apiKey)}）` : 'client（客户电脑上的抖音）',
  };
}
