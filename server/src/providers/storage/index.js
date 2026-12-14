// 对象存储：local（本地目录 + HMAC 签名 URL）与 tos（火山 TOS，V4 预签名）。
// Seedance 参考视频只接受网络 URL：真实生成时必须用 tos（或其他公网可达存储）。
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import * as fs_ from 'node:fs';
import { mkdirSync, existsSync, createReadStream, createWriteStream, statSync, unlinkSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, resolve, normalize, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { AppError, ERR } from '@lj/shared';

export const MIME = { mp4: 'video/mp4', mov: 'video/quicktime', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', srt: 'text/plain; charset=utf-8', txt: 'text/plain; charset=utf-8', json: 'application/json', ass: 'text/plain; charset=utf-8' };
export const mimeOf = (key) => MIME[String(key).split('.').pop().toLowerCase()] || 'application/octet-stream';

export function safeKey(key) {
  const k = String(key || '').replace(/^\/+/, '');
  if (!k || k.includes('..') || k.includes('\\') || /[\0\r\n]/.test(k)) throw new AppError(ERR.BAD_INPUT, '非法的存储路径');
  return k;
}

export function makeLocalStorage(cfg) {
  const root = resolve(cfg.dataDir, 'storage');
  mkdirSync(root, { recursive: true });
  const pathOf = (key) => {
    const p = normalize(resolve(root, safeKey(key)));
    if (!p.startsWith(root + sep)) throw new AppError(ERR.BAD_INPUT, '非法的存储路径');
    return p;
  };
  const sign = (key, exp, method) => createHmac('sha256', cfg.appSecret).update(`${method}\n${key}\n${exp}`).digest('base64url');
  const url = (key, expires, method) => {
    const exp = Math.floor(Date.now() / 1000) + expires;
    return `${cfg.publicUrl.replace(/\/$/, '')}/files/${encodeURI(safeKey(key))}?exp=${exp}&m=${method}&sig=${sign(safeKey(key), exp, method)}`;
  };
  return {
    kind: 'local',
    publicForModels: false,
    pathOf,
    async put(key, src, { contentType } = {}) {
      const p = pathOf(key);
      mkdirSync(dirname(p), { recursive: true });
      if (Buffer.isBuffer(src) || typeof src === 'string' && !existsSync(src)) writeFileSync(p, src);
      else if (typeof src === 'string') copyFileSync(src, p);
      else await pipeline(src, createWriteStream(p));
      return { key, size: statSync(p).size, contentType: contentType || mimeOf(key) };
    },
    async getBuffer(key) { return readFileSync(pathOf(key)); },
    async download(key, dest) { mkdirSync(dirname(dest), { recursive: true }); copyFileSync(pathOf(key), dest); return dest; },
    async exists(key) { try { return existsSync(pathOf(key)); } catch { return false; } },
    async remove(key) { try { unlinkSync(pathOf(key)); } catch (_) {} },
    removePrefix(prefix) { const { rmSync } = fs_; rmSync(pathOf(prefix), { recursive: true, force: true }); },
    async presignGet(key, expires = cfg.storage.expires) { return url(key, expires, 'GET'); },
    async presignPut(key, expires = cfg.storage.expires) { return url(key, expires, 'PUT'); },
    /** 校验签名（files 路由用） */
    verify(key, exp, method, sig) {
      if (!exp || Number(exp) < Date.now() / 1000) return false;
      const want = Buffer.from(sign(key, Number(exp), method));
      const got = Buffer.from(String(sig || ''));
      return want.length === got.length && timingSafeEqual(want, got);
    },
    stat(key) { try { return statSync(pathOf(key)); } catch { return null; } },
    stream(key, opts) { return createReadStream(pathOf(key), opts); },
  };
}

// —— 火山 TOS（V4 签名，TOS4-HMAC-SHA256）——
// 文档：https://www.volcengine.com/docs/6349/74839 （签名机制）。实现参照 tos_util.py 的 bucket/endpoint 用法。
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const hmac = (k, m) => createHmac('sha256', k).update(m).digest();
const sha256hex = (m) => createHash('sha256').update(m).digest('hex');

export function tosPresign({ ak, sk, region, endpoint, bucket, key, method = 'GET', expires = 3600, date = new Date(), extraQuery = {} }) {
  const host = `${bucket}.${endpoint}`;
  const xdate = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const d = xdate.slice(0, 8);
  const scope = `${d}/${region}/tos/request`;
  const q = {
    ...extraQuery,
    'X-Tos-Algorithm': 'TOS4-HMAC-SHA256',
    'X-Tos-Credential': `${ak}/${scope}`,
    'X-Tos-Date': xdate,
    'X-Tos-Expires': String(expires),
    'X-Tos-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join('&');
  const uri = '/' + safeKey(key).split('/').map(enc).join('/');
  const canonical = [method, uri, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const sts = ['TOS4-HMAC-SHA256', xdate, scope, sha256hex(canonical)].join('\n');
  const kSign = hmac(hmac(hmac(hmac(sk, d), region), 'tos'), 'request');
  const sig = createHmac('sha256', kSign).update(sts).digest('hex');
  return `https://${host}${uri}?${canonicalQuery}&X-Tos-Signature=${sig}`;
}

export function makeTosStorage(cfg, { fetchImpl = fetch } = {}) {
  const { ak, sk } = cfg.volc;
  const { bucket, endpoint, region } = cfg.storage;
  const need = () => { if (!ak || !sk || !bucket) throw new AppError(ERR.PROVIDER_CONFIG, 'TOS 未配置：需要 VOLC_ACCESS_KEY_ID / VOLC_SECRET_ACCESS_KEY / TOS_BUCKET'); };
  const presign = (key, method, expires) => { need(); return tosPresign({ ak, sk, region, endpoint, bucket, key, method, expires }); };
  return {
    kind: 'tos',
    publicForModels: true,
    async put(key, src, { contentType } = {}) {
      const body = Buffer.isBuffer(src) ? src : typeof src === 'string' ? readFileSync(src) : Buffer.concat(await src.toArray());
      const r = await fetchImpl(presign(key, 'PUT', 600), { method: 'PUT', body, headers: { 'Content-Type': contentType || mimeOf(key) } });
      if (!r.ok) throw new AppError(ERR.PROVIDER_ERROR, `TOS 上传失败 HTTP ${r.status}`, { retryable: r.status >= 500 });
      return { key, size: body.length, contentType };
    },
    async getBuffer(key) {
      const r = await fetchImpl(presign(key, 'GET', 600));
      if (!r.ok) throw new AppError(ERR.PROVIDER_ERROR, `TOS 下载失败 HTTP ${r.status}`, { retryable: r.status >= 500 });
      return Buffer.from(await r.arrayBuffer());
    },
    async download(key, dest) {
      const r = await fetchImpl(presign(key, 'GET', 600));
      if (!r.ok) throw new AppError(ERR.PROVIDER_ERROR, `TOS 下载失败 HTTP ${r.status}`, { retryable: r.status >= 500 });
      mkdirSync(dirname(dest), { recursive: true });
      await pipeline(Readable.fromWeb(r.body), createWriteStream(dest));
      return dest;
    },
    async exists(key) { const r = await fetchImpl(presign(key, 'HEAD', 600), { method: 'HEAD' }); return r.ok; },
    async remove(key) { await fetchImpl(presign(key, 'DELETE', 600), { method: 'DELETE' }); },
    async presignGet(key, expires = cfg.storage.expires) { return presign(key, 'GET', expires); },
    async presignPut(key, expires = cfg.storage.expires) { return presign(key, 'PUT', expires); },
  };
}

export function makeStorage(cfg) {
  return cfg.storage.provider === 'tos' ? makeTosStorage(cfg) : makeLocalStorage(cfg);
}
