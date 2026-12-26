// OpenAI 兼容 chat/completions（DashScope compatible-mode、火山方舟 chat 都兼容）。
// 流式 + 「静默超时」：只要还在持续收到数据就不打断（沿用灵感引擎 openai.js 的思路），连续无数据才判定卡死。
import { AppError, ERR, parseJson, retry } from '@lj/shared';
import { mapErrorCode, needKey, textCost } from '../http.js';

export function makeOpenAICompatible({ baseUrl, apiKey, keyName, stallTimeoutMs = 300000, label = '大模型', fetchImpl = fetch, providerName }) {
  async function once({ model, messages, json, temperature = 0.7, maxTokens }) {
    needKey(apiKey, keyName);
    const ac = new AbortController();
    let last = Date.now();
    const timer = setInterval(() => { if (Date.now() - last > stallTimeoutMs) ac.abort(); }, 5000);
    try {
      const body = { model, messages, stream: true, stream_options: { include_usage: true }, temperature };
      if (json) body.response_format = { type: 'json_object' };
      if (maxTokens) body.max_tokens = maxTokens;
      let r;
      try {
        r = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
      } catch (e) { throw new AppError(ERR.PROVIDER_ERROR, `${label}网络错误：${e.name === 'AbortError' ? '长时间无响应' : e.message}`, { retryable: true }); }
      if (!r.ok) {
        const t = await r.text();
        let d = {}; try { d = JSON.parse(t); } catch (_) {}
        const code = d?.error?.code || d?.code || '';
        throw new AppError(mapErrorCode(code, d?.error?.message || t, r.status), `${label}返回错误（${r.status}）：${String(d?.error?.message || t).slice(0, 300)}`, { retryable: r.status >= 500 || r.status === 429 });
      }
      let text = '', usage = null, buf = '';
      const dec = new TextDecoder();
      for await (const chunk of r.body) {
        last = Date.now();
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          try {
            const j = JSON.parse(data);
            const d = j.choices?.[0]?.delta;
            if (d?.content) text += d.content;
            if (j.usage) usage = j.usage;
          } catch (_) {}
        }
      }
      const inTok = usage?.prompt_tokens || 0, outTok = usage?.completion_tokens || 0;
      return { text, usage: { inputTokens: inTok, outputTokens: outTok }, cost: { provider: providerName, model, yuan: textCost(model, inTok, outTok), usage: { inTok, outTok } } };
    } finally { clearInterval(timer); }
  }

  return {
    name: providerName,
    /** chat({ system, user, images?, json, model }) → { text, data?, usage, cost } */
    async chat({ system, user, images = [], json = false, model, temperature, maxTokens }) {
      const content = images.length
        ? [{ type: 'text', text: user }, ...images.flatMap((im, i) => [{ type: 'text', text: `\n【${im.label || `图${i + 1}`}】` }, { type: 'image_url', image_url: { url: im.url || im } }])]
        : user;
      const messages = [{ role: 'system', content: system }, { role: 'user', content }];
      const res = await retry(() => once({ model, messages, json, temperature, maxTokens }), { retries: 2, baseMs: 3000, shouldRetry: (e) => e.retryable });
      if (json) {
        try { res.data = parseJson(res.text); }
        catch (e) {
          // JSON 不合法：带着错误再要一次（模型偶尔输出被截断/多余文字）
          const again = await once({ model, messages: [...messages, { role: 'assistant', content: res.text.slice(0, 4000) }, { role: 'user', content: '上面的输出不是合法 JSON。请只输出符合要求格式的 JSON，不要任何其他文字。' }], json, temperature: 0.2 });
          again.data = parseJson(again.text);
          again.cost.yuan += res.cost.yuan;
          return again;
        }
      }
      return res;
    },
  };
}
