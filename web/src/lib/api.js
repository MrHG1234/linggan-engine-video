// API 客户端：统一错误处理（把服务端错误码翻译成大白话）。
export class ApiError extends Error { constructor(msg, code, status) { super(msg); this.code = code; this.status = status; } }

export async function api(path, { method = 'GET', body, form, signal } = {}) {
  let r;
  try {
    r = await fetch(path, { method, credentials: 'include', signal, headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined, body: form || (body !== undefined ? JSON.stringify(body) : undefined) });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ApiError('网络连接不稳定，请检查网络后重试', 'NETWORK', 0);
  }
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!r.ok) throw new ApiError(data?.error?.message || `请求失败（${r.status}）`, data?.error?.code || 'HTTP', r.status);
  return data;
}

export const get = (p, o) => api(p, o);
export const post = (p, body) => api(p, { method: 'POST', body: body ?? {} });
export const put = (p, body) => api(p, { method: 'PUT', body });
export const patch = (p, body) => api(p, { method: 'PATCH', body });
export const del = (p) => api(p, { method: 'DELETE' });

export async function upload(files, { kind, angle = '', rights = true } = {}) {
  const fd = new FormData();
  fd.append('rights', String(!!rights));
  fd.append('kind', kind);
  fd.append('angle', angle);
  for (const f of files) fd.append('file', f, f.name);
  return api('/api/assets', { method: 'POST', form: fd });
}
