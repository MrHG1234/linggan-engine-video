// 火山 OpenAPI V4 签名（HMAC-SHA256），移植自参考代码 volc_api.py（实测跑通）。
import { createHmac, createHash } from 'node:crypto';
import { httpJson, needKey } from '../http.js';

export function signVolc({ ak, sk, action, version = '2024-01-01', region = 'cn-beijing', service = 'ark', host = 'ark.cn-beijing.volcengineapi.com', body = {}, date = new Date() }) {
  const payload = JSON.stringify(body);
  const xd = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const d = xd.slice(0, 8);
  const ch = createHash('sha256').update(payload).digest('hex');
  const q = `Action=${action}&Version=${version}`;
  const hdrs = `content-type:application/json\nhost:${host}\nx-content-sha256:${ch}\nx-date:${xd}\n`;
  const sh = 'content-type;host;x-content-sha256;x-date';
  const canon = ['POST', '/', q, hdrs, sh, ch].join('\n');
  const scope = `${d}/${region}/${service}/request`;
  const sts = `HMAC-SHA256\n${xd}\n${scope}\n${createHash('sha256').update(canon).digest('hex')}`;
  const h = (k, m) => createHmac('sha256', k).update(m).digest();
  const k = h(h(h(h(sk, d), region), service), 'request');
  const sig = createHmac('sha256', k).update(sts).digest('hex');
  return { url: `https://${host}/?${q}`, payload, headers: { 'Content-Type': 'application/json', Host: host, 'X-Date': xd, 'X-Content-Sha256': ch, Authorization: `HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=${sh}, Signature=${sig}` } };
}

export function makeVolcOpenApi(cfg, { fetchImpl = fetch } = {}) {
  return {
    async call(action, body, opts = {}) {
      const s = signVolc({ ak: needKey(cfg.volc.ak, 'VOLC_ACCESS_KEY_ID'), sk: needKey(cfg.volc.sk, 'VOLC_SECRET_ACCESS_KEY'), region: cfg.volc.region, action, body, ...opts });
      const r = await httpJson(s.url, { headers: s.headers, body: s.payload, fetchImpl, label: `火山 ${action}`, retries: 1 });
      if (r?.ResponseMetadata?.Error) throw Object.assign(new Error(`火山 ${action} 失败：${r.ResponseMetadata.Error.Code} ${r.ResponseMetadata.Error.Message}`), { code: 'PROVIDER_ERROR' });
      return r?.Result ?? r;
    },
  };
}
