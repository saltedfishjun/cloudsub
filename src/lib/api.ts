let authBearerToken = '';

export function setAuthToken(token: string): void {
  authBearerToken = token.trim();
}

export function getAuthToken(): string {
  return authBearerToken;
}

export async function apiRequest<T>(url: string, options?: RequestInit): Promise<T> {
  const method = String(options?.method || 'GET').toUpperCase();
  const headers: Record<string, string> = {
    ...((options?.headers as Record<string, string>) || {}),
  };
  if (
    (options?.body !== undefined || (method !== 'GET' && method !== 'HEAD')) &&
    !headers['Content-Type'] &&
    !headers['content-type']
  ) {
    headers['Content-Type'] = 'application/json';
  }
  if (authBearerToken && !headers.Authorization) {
    headers.Authorization = `Bearer ${authBearerToken}`;
  }
  const res = await fetch(url, {
    ...options,
    headers,
  });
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
