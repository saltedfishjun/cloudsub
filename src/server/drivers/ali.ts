import crypto from 'node:crypto';
import type { CloudDirItem } from '../../types/cloudsub.ts';
import { sleep, UA_WEB } from './common.ts';

// ============================================================================
// 4. Aliyunpan Global Rate Limiter, Real Token Refresh & Directory Browser
// ============================================================================
const ALI_MIN_GAP_MS = 450;
const ALI_JITTER_MS = 180;
const ALI_SHARE_SCAN_COOLDOWN_SEC = 5;
let aliQueueChain: Promise<void> = Promise.resolve();
let aliLastReqAt = 0;
let aliBackoffUntil = 0;
let aliRiskHits = 0;
let aliShareScanBackoffUntil = 0;

const ALI_RISK_CODES = new Set([
  'TooManyRequests',
  'TooManyRequest',
  'RateLimitExceeded',
  'RequestLimitExceeded',
  'UserRequestLimitExceeded',
  'ShareLinkTooManyRequests',
  'AccountRateLimit',
  'ExceedRateLimit',
  'ForbiddenFileInTheSameTime',
]);
const ALI_RISK_MSG_RE = /too\s*many|rate\s*limit|频繁|限流|风控|请求过多|操作过于频繁|请稍后再试/i;

type AliAlertKind = 'risk_backoff' | 'auth_expired';
let aliAlertHook: ((kind: AliAlertKind, detail: string) => void) | null = null;

export function setAliAlertHook(fn: (kind: AliAlertKind, detail: string) => void): void {
  aliAlertHook = fn;
}

function emitAliAlert(kind: AliAlertKind, detail: string): void {
  try {
    aliAlertHook?.(kind, detail);
  } catch (err) {
    // Non-fatal to the Aliyunpan driver, but log so broken alert delivery/persistence is visible.
    console.warn(`[CloudSub:ali] Alert listener failed (${kind}):`, err);
  }
}

export function getAliRateLimitState(): { backoffRemainingSec: number; riskHits: number } {
  const rem = Math.max(0, Math.ceil((aliBackoffUntil - Date.now()) / 1000));
  return { backoffRemainingSec: rem, riskHits: aliRiskHits };
}

export function resetAliRateLimitState(): void {
  aliLastReqAt = 0;
  aliBackoffUntil = 0;
  aliRiskHits = 0;
  aliShareScanBackoffUntil = 0;
}

function triggerAliRiskBackoff(
  reason: string,
  retryAfterSec?: number,
  scope: 'transfer' | 'share_scan' = 'transfer'
): { ok: false; rateLimited: true; error: string } {
  if (scope === 'share_scan') {
    aliShareScanBackoffUntil = Date.now() + ALI_SHARE_SCAN_COOLDOWN_SEC * 1000;
    const msg = `阿里云盘扫分享触发限流（${reason}），已短暂停顿 ${ALI_SHARE_SCAN_COOLDOWN_SEC} 秒后重试（不影响秒传通道）`;
    return {
      ok: false,
      rateLimited: true,
      error: msg,
    };
  }
  aliRiskHits = Math.min(4, aliRiskHits + 1);
  const baseSec = aliRiskHits === 1 ? 60 : aliRiskHits === 2 ? 180 : 600;
  const headerSec =
    retryAfterSec && Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.min(900, Math.ceil(retryAfterSec))
      : 0;
  const cooldownSec = Math.max(baseSec, headerSec);
  aliBackoffUntil = Date.now() + cooldownSec * 1000;
  const msg = `阿里云盘触发风控/限流保护（${reason}），已自动暂停阿里云盘请求 ${cooldownSec} 秒以防封禁`;
  emitAliAlert('risk_backoff', msg);
  return {
    ok: false,
    rateLimited: true,
    error: msg,
  };
}

export async function aliFetchJsonGuarded<T extends Record<string, unknown>>(
  url: string,
  init: RequestInit,
  opts?: { minGapMs?: number; scope?: 'transfer' | 'share_scan' }
): Promise<{ ok: true; status: number; json: T | null } | { ok: false; rateLimited?: boolean; error: string }> {
  const scope = opts?.scope || 'transfer';
  const getScopeBackoffUntil = () => (scope === 'share_scan' ? aliShareScanBackoffUntil : aliBackoffUntil);

  const nowCheck = Date.now();
  const activeBackoff = getScopeBackoffUntil();
  if (nowCheck < activeBackoff) {
    const remSec = Math.max(1, Math.ceil((activeBackoff - nowCheck) / 1000));
    return {
      ok: false,
      rateLimited: true,
      error:
        scope === 'share_scan'
          ? `阿里云盘扫分享冷却中（剩余 ${remSec} 秒），稍后自动恢复`
          : `阿里云盘频率保护冷却中（剩余 ${remSec} 秒），已跳过本次请求以防触发限流`,
    };
  }

  const gap = Math.max(200, opts?.minGapMs ?? ALI_MIN_GAP_MS);
  const waitSlot = aliQueueChain.then(async () => {
    const now = Date.now();
    if (now < getScopeBackoffUntil()) return;
    const jitter = Math.floor(Math.random() * ALI_JITTER_MS);
    const waitMs = aliLastReqAt + gap + jitter - now;
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    aliLastReqAt = Date.now();
  });
  aliQueueChain = waitSlot.catch(() => {});
  await waitSlot;

  // Re-check backoff after waiting in queue in case an earlier queued call tripped risk control
  const queuedBackoff = getScopeBackoffUntil();
  if (Date.now() < queuedBackoff) {
    const remSec = Math.max(1, Math.ceil((queuedBackoff - Date.now()) / 1000));
    return {
      ok: false,
      rateLimited: true,
      error:
        scope === 'share_scan'
          ? `阿里云盘扫分享冷却中（剩余 ${remSec} 秒），稍后自动恢复`
          : `阿里云盘频率保护冷却中（剩余 ${remSec} 秒），已自动中止后续请求`,
    };
  }

  try {
    const reqInit: RequestInit = init.signal ? init : { ...init, signal: AbortSignal.timeout(25_000) };
    const res = await fetch(url, reqInit);
    if (res.status === 429 || res.status === 405 || res.status === 503) {
      const retryAfterRaw = res.headers.get('retry-after');
      const retryAfterNum = retryAfterRaw ? Number(retryAfterRaw) : NaN;
      return triggerAliRiskBackoff(
        `HTTP ${res.status}`,
        Number.isFinite(retryAfterNum) ? retryAfterNum : undefined,
        scope
      );
    }

    const json = res.status === 204 ? null : ((await res.json().catch(() => null)) as T | null);
    if (!res.ok && json) {
      const code = String(json.code ?? '');
      const message = String(json.message ?? json.error ?? '');
      if (ALI_RISK_CODES.has(code) || ALI_RISK_MSG_RE.test(code) || ALI_RISK_MSG_RE.test(message)) {
        return triggerAliRiskBackoff(message || code || `HTTP ${res.status}`, undefined, scope);
      }
    }

    if ((res.ok || res.status === 204 || res.status === 202) && scope === 'transfer') {
      aliRiskHits = 0;
    }
    return { ok: true, status: res.status, json };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

const aliTokenCache: {
  rtHash: string;
  accessToken: string;
  driveId: string;
  userId: string;
  deviceId: string;
  nickName: string;
  expAt: number;
} = {
  rtHash: '',
  accessToken: '',
  driveId: '',
  userId: '',
  deviceId: '',
  nickName: '',
  expAt: 0,
};

export async function refreshAliTokenReal(
  refreshToken: string,
  onRotatedToken?: (newRt: string) => void
): Promise<{
  ok: boolean;
  accessToken?: string;
  driveId?: string;
  userId?: string;
  deviceId?: string;
  nickName?: string;
  fatalAuth?: boolean;
  rateLimited?: boolean;
  msg: string;
}> {
  const rt = refreshToken.trim();
  if (!rt) return { ok: false, msg: '未配置阿里云盘 refresh_token' };

  const hash = crypto.createHash('sha1').update(rt).digest('hex');
  if (
    aliTokenCache.rtHash === hash &&
    aliTokenCache.accessToken &&
    aliTokenCache.userId &&
    Date.now() < aliTokenCache.expAt
  ) {
    return {
      ok: true,
      accessToken: aliTokenCache.accessToken,
      driveId: aliTokenCache.driveId,
      userId: aliTokenCache.userId,
      deviceId: aliTokenCache.deviceId,
      nickName: aliTokenCache.nickName,
      msg: `阿里云盘已登录：${aliTokenCache.nickName || '有效会话'}`,
    };
  }

  const req = await aliFetchJsonGuarded<{
    access_token?: string;
    refresh_token?: string;
    default_drive_id?: string;
    resource_drive_id?: string;
    user_id?: string;
    device_id?: string;
    nick_name?: string;
    user_name?: string;
    expires_in?: number;
    code?: string;
    message?: string;
  }>(
    'https://auth.aliyundrive.com/v2/account/token',
    {
      method: 'POST',
      headers: { 'User-Agent': UA_WEB, 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: rt }),
      signal: AbortSignal.timeout(15000),
    },
    { minGapMs: 500 }
  );

  if (!req.ok) {
    return {
      ok: false,
      fatalAuth: false,
      rateLimited: req.rateLimited,
      msg: req.error,
    };
  }

  const json = req.json;
  if (req.status < 200 || req.status >= 300 || !json?.access_token) {
    const code = String(json?.code || '');
    const fatal =
      req.status === 400 ||
      req.status === 401 ||
      code.includes('RefreshToken') ||
      code.includes('InvalidToken');
    const msg = json?.message || `阿里云盘刷新令牌失败 (HTTP ${req.status})`;
    if (fatal) {
      emitAliAlert('auth_expired', msg);
    }
    return {
      ok: false,
      fatalAuth: fatal,
      msg,
    };
  }

  const nextRt = json.refresh_token && json.refresh_token !== rt ? json.refresh_token : rt;
  if (nextRt !== rt && onRotatedToken) {
    onRotatedToken(nextRt);
  }

  const userId = String(json.user_id || '');
  const deviceId =
    String(json.device_id || '').trim() ||
    crypto
      .createHash('sha256')
      .update(`cloudsub-ali-dev:${userId || json.default_drive_id || nextRt.slice(0, 12)}`)
      .digest('hex')
      .slice(0, 24);

  aliTokenCache.rtHash = crypto.createHash('sha1').update(nextRt).digest('hex');
  aliTokenCache.accessToken = json.access_token;
  aliTokenCache.driveId = String(json.default_drive_id || json.resource_drive_id || '');
  aliTokenCache.userId = userId;
  aliTokenCache.deviceId = deviceId;
  aliTokenCache.nickName = String(json.nick_name || json.user_name || '');
  aliTokenCache.expAt = Date.now() + Math.max(600, Number(json.expires_in || 7200) - 300) * 1000;

  return {
    ok: true,
    accessToken: aliTokenCache.accessToken,
    driveId: aliTokenCache.driveId,
    userId: aliTokenCache.userId,
    deviceId: aliTokenCache.deviceId,
    nickName: aliTokenCache.nickName,
    msg: `阿里云盘已登录：${aliTokenCache.nickName || '已验证'}`,
  };
}

export async function listAliDirsReal(
  refreshToken: string,
  parentId: string,
  onRotatedToken?: (newRt: string) => void
): Promise<{ ok: boolean; dirs: CloudDirItem[]; rateLimited?: boolean; error?: string }> {
  const auth = await refreshAliTokenReal(refreshToken, onRotatedToken);
  if (!auth.ok || !auth.accessToken || !auth.driveId) {
    return { ok: false, dirs: [], rateLimited: auth.rateLimited, error: auth.msg };
  }

  const req = await aliFetchJsonGuarded<{
    items?: Array<{ file_id?: string; name?: string }>;
    message?: string;
  }>('https://api.alipan.com/adrive/v3/file/list', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      'Content-Type': 'application/json',
      'User-Agent': UA_WEB,
      Referer: 'https://www.alipan.com/',
      Origin: 'https://www.alipan.com',
    },
    body: JSON.stringify({
      drive_id: auth.driveId,
      parent_file_id: parentId || 'root',
      limit: 100,
      type: 'folder',
      order_by: 'name',
      order_direction: 'ASC',
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!req.ok) {
    return { ok: false, dirs: [], rateLimited: req.rateLimited, error: req.error };
  }
  if (req.status < 200 || req.status >= 300 || !req.json?.items) {
    return { ok: false, dirs: [], error: req.json?.message || `HTTP ${req.status}` };
  }
  return {
    ok: true,
    dirs: req.json.items.map((x) => ({
      cid: String(x.file_id || ''),
      name: String(x.name || ''),
      count: 0,
    })),
  };
}
