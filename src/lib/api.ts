import type { SafeConfig } from '../types/cloudsub';

let authBearerToken = '';

export function setAuthToken(token: string): void {
  authBearerToken = token.trim();
}

export function getAuthToken(): string {
  return authBearerToken;
}

export interface ApiRequestOptions extends RequestInit {
  timeoutMs?: number;
  skipAuthHeader?: boolean;
}

const LONG_TASK_API_RE =
  /^\/api\/(?:strm\/sync|lib\/sync|run|transfer|rectify\/|emby\/standalone\/(?:scan-115|enrich)|emby\/cover\/|audit\/|pending\/|library\/manage\/|sub\/[^/]+\/rectify|mikan\/bangumi\/)/i;

export function resolveDefaultApiTimeoutMs(url: string): number {
  return LONG_TASK_API_RE.test(String(url || '')) ? 120_000 : 30_000;
}

export async function apiRequest<T>(url: string, options?: ApiRequestOptions): Promise<T> {
  const { timeoutMs, skipAuthHeader, signal: externalSignal, ...restOptions } = options || {};
  const method = String(restOptions.method || 'GET').toUpperCase();
  const headers: Record<string, string> = {
    ...((restOptions.headers as Record<string, string>) || {}),
  };
  if (
    (restOptions.body !== undefined || (method !== 'GET' && method !== 'HEAD')) &&
    !headers['Content-Type'] &&
    !headers['content-type']
  ) {
    headers['Content-Type'] = 'application/json';
  }
  if (!skipAuthHeader && authBearerToken && !headers.Authorization) {
    headers.Authorization = `Bearer ${authBearerToken}`;
  }

  const effectiveTimeout =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : resolveDefaultApiTimeoutMs(url);

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeout);

  let res: Response;
  try {
    res = await fetch(url, {
      credentials: restOptions.credentials ?? 'same-origin',
      ...restOptions,
      headers,
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error('请求超时，后台可能仍在处理中，请稍后刷新查看') as Error & {
        isTimeout?: boolean;
      };
      timeoutErr.isTimeout = true;
      throw timeoutErr;
    }
    if (externalSignal?.aborted) {
      throw err;
    }
    const rawMsg = (err as Error)?.message || '';
    if (/failed to fetch|load failed|networkerror/i.test(rawMsg)) {
      throw new Error('网络连接失败，请检查 CloudSub 服务是否正常运行');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      typeof data?.error === 'string'
        ? data.error
        : typeof data?.msg === 'string'
          ? data.msg
          : `HTTP ${res.status}`;
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data as T;
}

function toEpochSec(ts: number): number {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return 0;
  return ts > 1e11 ? Math.floor(ts / 1000) : Math.floor(ts);
}

export function formatTime(ts: number): string {
  const sec = toEpochSec(ts);
  if (!sec) return '—';
  const d = new Date(sec * 1000);
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

export function formatDateTime(ts: number): string {
  const sec = toEpochSec(ts);
  if (!sec) return '—';
  const d = new Date(sec * 1000);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${m}-${day} ${hh}:${mm}`;
}

export function formatDateTimeWithSec(ts: number): string {
  const sec = toEpochSec(ts);
  if (!sec) return '—';
  const d = new Date(sec * 1000);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${m}-${day} ${hh}:${mm}:${ss}`;
}

export function formatRelative(ts: number): string {
  const sec = toEpochSec(ts);
  if (!sec) return '未运行';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - sec);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

export function formatNextRelative(ts: number): string {
  const sec = toEpochSec(ts);
  if (!sec) return '—';
  const diff = sec - Math.floor(Date.now() / 1000);
  if (diff <= 30) return '即将执行';
  if (diff < 3600) return `${Math.ceil(diff / 60)} 分钟后`;
  const h = Math.floor(diff / 3600);
  const m = Math.round((diff % 3600) / 60);
  if (h < 24) return m > 0 ? `${h} 小时 ${m} 分后` : `${h} 小时后`;
  return `${Math.floor(h / 24)} 天后`;
}

export function isSafeHttpHref(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

const HHMM_24H_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/**
 * Validates critical Settings form fields on the client before submitting to /api/settings,
 * returning a clear Chinese validation error or null if all values are valid.
 */
export function validateSettingsForm(form: Partial<SafeConfig>): string | null {
  if (form.emby_proxy_enable) {
    const port = Number(form.emby_proxy_port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      return 'Emby 代理端口必须在 1024–65535 之间';
    }
  }

  const urlChecks: Array<[string | undefined, string]> = [
    [form.emby_url, 'Emby 地址'],
    [form.strm_base_url, 'STRM 播放地址前缀'],
    [form.tmdb_base, 'TMDB 接口地址'],
    [form.pansou_url, 'PanSou 搜索地址'],
    [form.mikan_base_url, 'Mikan 蜜柑地址'],
    [form.llm_base, 'AI 接口地址'],
    [form.public_url, '外部访问地址'],
  ];
  for (const [val, label] of urlChecks) {
    const trimmed = String(val || '').trim();
    if (trimmed && !isSafeHttpHref(trimmed)) {
      return `${label}格式无效，请以 http:// 或 https:// 开头`;
    }
  }

  if (form.min_score !== undefined) {
    const score = Number(form.min_score);
    if (!Number.isFinite(score) || score < 0.1 || score > 1) {
      return '最低匹配分数阈值需在 0.10–1.00 之间';
    }
  }

  if (form.poll_interval_min !== undefined) {
    const poll = Number(form.poll_interval_min);
    if (!Number.isFinite(poll) || poll < 1 || poll > 10080) {
      return '巡检间隔需在 1–10080 分钟之间';
    }
  }

  if (form.mikan_max_results !== undefined) {
    const maxR = Number(form.mikan_max_results);
    if (!Number.isFinite(maxR) || maxR < 10 || maxR > 200) {
      return 'Mikan 每次搜索最大候选数需在 10–200 之间';
    }
  }

  if (form.mikan_html_timeout_sec !== undefined) {
    const htmlSec = Number(form.mikan_html_timeout_sec);
    if (!Number.isFinite(htmlSec) || htmlSec < 15 || htmlSec > 300) {
      return 'Mikan 番组页面超时需在 15–300 秒之间';
    }
  }

  if (form.poll_max_shares_per_run !== undefined) {
    const v = Number(form.poll_max_shares_per_run);
    if (!Number.isFinite(v) || v < 1 || v > 10) {
      return '单轮网盘分享转存上限需在 1–10 之间';
    }
  }

  if (form.poll_max_offline_per_run !== undefined) {
    const v = Number(form.poll_max_offline_per_run);
    if (!Number.isFinite(v) || v < 1 || v > 30) {
      return '单轮磁力云下载上限需在 1–30 之间';
    }
  }

  if (form.poll_max_pending_per_run !== undefined) {
    const v = Number(form.poll_max_pending_per_run);
    if (!Number.isFinite(v) || v < 1 || v > 10) {
      return '单轮待确认入队上限需在 1–10 之间';
    }
  }

  if (form.done_upgrade_max_days !== undefined) {
    const days = Number(form.done_upgrade_max_days);
    if (!Number.isFinite(days) || days < 0 || days > 3650) {
      return '完结洗版最长生命周期需在 0–3650 天之间（0 表示不限）';
    }
  }

  if (form.strm_cache_min !== undefined) {
    const cacheMin = Number(form.strm_cache_min);
    if (!Number.isFinite(cacheMin) || cacheMin < 1 || cacheMin > 1440) {
      return '直链缓存时长需在 1–1440 分钟之间';
    }
  }

  if (form.job_daily_at !== undefined) {
    const t = String(form.job_daily_at || '').trim();
    if (t && !HHMM_24H_RE.test(t)) {
      return '每日定时任务时间格式需为 HH:MM（如 04:30）';
    }
  }

  if (form.checkin_115_enable && form.checkin_115_at !== undefined) {
    const t = String(form.checkin_115_at || '').trim();
    if (t && !HHMM_24H_RE.test(t)) {
      return '115 每日签到时间格式需为 HH:MM（如 08:30）';
    }
  }

  return null;
}
