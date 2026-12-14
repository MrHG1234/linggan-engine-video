// 外部 HTTP 调用公共层：超时、重试（只对 5xx/网络错误）、错误映射、日志脱敏。
import { AppError, ERR, retry } from '@lj/shared';

export function redact(o) {
  if (Array.isArray(o)) return o.map(redact);
  if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, /key|token|secret|authorization/i.test(k) ? '***' : redact(v)]));
  if (typeof o === 'string' && o.startsWith('data:')) return `${o.slice(0, 30)}…[${Math.round(o.length / 1024)}KB]`;
  return o;
}

export async function httpJson(url, { method = 'POST', headers = {}, body, timeoutMs = 120000, retries = 2, fetchImpl = fetch, label = '模型服务' } = {}) {
  return retry(async () => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    let r;
    try {
      r = await fetchImpl(url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), signal: ac.signal });
    } catch (e) {
      throw new AppError(ERR.PROVIDER_ERROR, `${label}网络错误：${e.name === 'AbortError' ? '超时' : e.message}`, { retryable: true });
    } finally { clearTimeout(t); }
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 500) }; }
    if (!r.ok) {
      const msg = data?.error?.message || data?.message || data?.raw || `HTTP ${r.status}`;
      const code = data?.error?.code || data?.code || '';
      const err = new AppError(mapErrorCode(code, msg, r.status), `${label}返回错误（${r.status}${code ? ' ' + code : ''}）：${String(msg).slice(0, 300)}`, { retryable: r.status >= 500 || r.status === 429, details: { status: r.status, code } });
      throw err;
    }
    return data;
  }, { retries, baseMs: 2000, shouldRetry: (e) => e.retryable });
}

export function mapErrorCode(code, msg, status) {
  const s = `${code} ${msg}`;
  if (/InputVideoSensitiveContentDetected\.PrivacyInformation/i.test(s)) return ERR.PRIVACY_VIDEO;
  if (/InputImageSensitiveContentDetected\.PrivacyInformation/i.test(s)) return ERR.PRIVACY_IMAGE;
  if (/SensitiveContent|content_filter|DataInspectionFailed|risk/i.test(s)) return ERR.CONTENT_BLOCKED;
  if (status === 401 || status === 403 || /InvalidApiKey|AuthenticationError|Unauthorized/i.test(s)) return ERR.PROVIDER_CONFIG;
  if (status === 402 || /Arrearage|InsufficientBalance|AccountOverdue/i.test(s)) return ERR.PROVIDER_CONFIG;
  return ERR.PROVIDER_ERROR;
}

export const needKey = (v, name) => { if (!v) throw new AppError(ERR.PROVIDER_CONFIG, `缺少环境变量 ${name}`); return v; };

/** 把 URL / file:// / dataURL 读成 Buffer */
export async function fetchBuffer(url, { fetchImpl = fetch } = {}) {
  if (url.startsWith('data:')) return Buffer.from(url.split(',')[1], 'base64');
  if (url.startsWith('file://')) { const { readFileSync } = await import('node:fs'); const { fileURLToPath } = await import('node:url'); return readFileSync(fileURLToPath(url)); }
  const r = await fetchImpl(url);
  if (!r.ok) throw new AppError(ERR.PROVIDER_ERROR, `下载失败 HTTP ${r.status}`, { retryable: r.status >= 500 });
  return Buffer.from(await r.arrayBuffer());
}

// 价格表（元 / 千 tokens），用于成本估算；以官网为准，可在此调整
export const TEXT_PRICES = {
  'qwen-plus': [0.0008, 0.002], 'qwen-max': [0.0024, 0.0096], 'qwen-turbo': [0.0003, 0.0006], 'qwen-flash': [0.00015, 0.0015],
  'qwen-vl-max': [0.003, 0.009], 'qwen-vl-plus': [0.0015, 0.0045], 'doubao-1-5-vision-pro-32k-250115': [0.003, 0.009],
};
export function textCost(model, inTok, outTok) {
  const key = Object.keys(TEXT_PRICES).find((k) => String(model).startsWith(k));
  const [pi, po] = TEXT_PRICES[key] || [0.002, 0.006];
  return (inTok / 1000) * pi + (outTok / 1000) * po;
}
