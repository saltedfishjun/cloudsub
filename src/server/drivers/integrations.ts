import { validateServiceUrl } from './urlSafety.ts';

// ============================================================================
// 6. OpenAI-Compatible LLM Driver
// ============================================================================
export async function callLlmReal(params: {
  base: string;
  model: string;
  apiKey: string;
  prompt: string;
}): Promise<{ ok: boolean; reply: string }> {
  const cleanBase = (params.base || '').trim().replace(/\/+$/, '');
  if (!cleanBase) return { ok: false, reply: '未配置 LLM 接口基址' };
  const chk = validateServiceUrl(cleanBase, { allowLan: true });
  if (!chk.ok) return { ok: false, reply: `LLM 地址校验失败：${chk.reason}` };

  const endpoint = cleanBase.endsWith('/chat/completions') ? cleanBase : `${cleanBase}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (params.apiKey.trim()) {
    headers.Authorization = `Bearer ${params.apiKey.trim()}`;
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: params.model || 'qwen3.5-9b',
        messages: [{ role: 'user', content: params.prompt }],
        temperature: 0,
        max_tokens: 512,
      }),
      signal: AbortSignal.timeout(30000),
    });
    const json = (await res.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
      error?: { message?: string };
    } | null;

    if (!res.ok) {
      return { ok: false, reply: json?.error?.message || `LLM HTTP ${res.status}` };
    }
    const msg = json?.choices?.[0]?.message;
    const text = (msg?.content || msg?.reasoning_content || '').trim();
    return { ok: Boolean(text), reply: text || '模型返回内容为空' };
  } catch (err) {
    return { ok: false, reply: (err as Error).message };
  }
}

// ============================================================================
// 7. WeCom (Enterprise WeChat) Real Notification Driver
// ============================================================================
const wecomTokenCache = { key: '', token: '', expAt: 0 };

export async function sendWecomTextReal(params: {
  corpid: string;
  secret: string;
  agentid: string;
  touser: string;
  proxy?: string;
  title: string;
  text: string;
}): Promise<{ ok: boolean; msg: string }> {
  if (!params.corpid.trim() || !params.secret.trim()) {
    return { ok: false, msg: '未配置企业微信 corpid 或 secret' };
  }
  const base = (params.proxy || 'https://qyapi.weixin.qq.com').trim().replace(/\/+$/, '');
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, msg: `企微接口地址无效：${chk.reason}` };

  try {
    const cacheKey = `${base}|${params.corpid}|${params.secret.slice(0, 6)}`;
    let token = '';
    if (wecomTokenCache.key === cacheKey && wecomTokenCache.token && Date.now() < wecomTokenCache.expAt) {
      token = wecomTokenCache.token;
    } else {
      const qs = new URLSearchParams({ corpid: params.corpid.trim(), corpsecret: params.secret.trim() });
      const tkRes = await fetch(`${base}/cgi-bin/gettoken?${qs.toString()}`, {
        signal: AbortSignal.timeout(15000),
      });
      const tkJson = (await tkRes.json().catch(() => null)) as {
        errcode?: number;
        errmsg?: string;
        access_token?: string;
        expires_in?: number;
      } | null;
      if (!tkJson?.access_token) {
        return { ok: false, msg: `获取企微 token 失败：${tkJson?.errmsg || `errcode=${tkJson?.errcode}`}` };
      }
      token = tkJson.access_token;
      wecomTokenCache.key = cacheKey;
      wecomTokenCache.token = token;
      wecomTokenCache.expAt = Date.now() + Math.max(300, Number(tkJson.expires_in || 7200) - 300) * 1000;
    }

    const sendRes = await fetch(`${base}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        touser: params.touser.trim() || '@all',
        msgtype: 'text',
        agentid: Number(params.agentid || 0),
        text: { content: `${params.title}\n${params.text}` },
      }),
      signal: AbortSignal.timeout(15000),
    });
    const sendJson = (await sendRes.json().catch(() => null)) as { errcode?: number; errmsg?: string } | null;
    if (sendJson?.errcode === 0) {
      return { ok: true, msg: `企业微信推送成功（接收人：${params.touser || '@all'}）` };
    }
    return { ok: false, msg: `企业微信推送失败：${sendJson?.errmsg || `errcode=${sendJson?.errcode}`}` };
  } catch (err) {
    return { ok: false, msg: (err as Error).message };
  }
}
