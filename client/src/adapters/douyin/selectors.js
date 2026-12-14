// 抖音网页版的接口路径与页面选择器。页面改版时只需改这里（Mac 实测时校准，见 docs/MAC_TEST_PLAN.md）。
export const HOME = 'https://www.douyin.com/';
export const ENDPOINTS = {
  search: /\/aweme\/v1\/web\/(search\/item|general\/search\/single|search\/single)\//,
  detail: /\/aweme\/v1\/web\/aweme\/detail\//,
  comments: /\/aweme\/v1\/web\/comment\/list\//,
  user: /\/aweme\/v1\/web\/(query\/user|user\/profile\/self)\//,
};
export const SEL = {
  searchInput: ['input[data-e2e="searchbar-input"]', 'input[placeholder*="搜索"]', 'header input[type="text"]'],
  searchButton: ['button[data-e2e="searchbar-button"]', '[data-e2e="searchbar-button"]'],
  videoTab: ['text=视频', '[data-key="video"]'],
  filterButton: ['text=筛选', 'span:has-text("筛选")'],
  sortOption: { most_liked: 'text=最多点赞', latest: 'text=最新发布', general: 'text=综合排序' },
  timeOption: { day: 'text=一天内', week: 'text=一周内', half_year: 'text=半年内', all: 'text=不限' },
  durationOption: { under_1m: 'text=1分钟以下', '1m_5m': 'text=1-5分钟', all: 'text=不限' },
  cardById: (id) => [`a[href*="/video/${id}"]`, `[data-aweme-id="${id}"]`, `li:has(a[href*="${id}"])`],
  commentButton: ['[data-e2e="feed-comment-icon"]', '[data-e2e="video-player-comment"]', 'text=评论'],
  closeDetail: ['[data-e2e="video-detail-close"]', '.close-btn', 'svg[class*="close"]'],
  captcha: ['#captcha_container', '.captcha_verify_container', 'iframe[src*="verifycenter"]', '[class*="captcha"]', '#captcha-verify-image'],
  loginPanel: ['[id^="login-pannel"]', '[class*="login-guide"]', '[data-e2e="login-panel"]'],
  loginQr: ['[class*="qrcode"] img', 'img[aria-label*="二维码"]', '[id^="login-pannel"] canvas', '[id^="login-pannel"] img'],
  loginButton: ['[data-e2e="login-button"]', 'button:has-text("登录")'],
};
export const LOGIN_COOKIES = ['sessionid', 'sessionid_ss', 'sid_tt'];
