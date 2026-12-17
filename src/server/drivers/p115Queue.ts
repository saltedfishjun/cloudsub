import { AsyncLocalStorage } from 'node:async_hooks';
import { sleep } from './common.ts';

// Global 115 API 2-tier priority rate limiter & risk-control exponential backoff
// Interactive user clicks ('high') always jump ahead of background scheduler jobs ('normal').
const P115_MIN_GAP_MS = 850;
const P115_HIGH_GAP_MS = 520;
const P115_JITTER_MS = 200;
const p115PriorityStore = new AsyncLocalStorage<'high' | 'normal'>();

interface P115QueueTicket {
  gap: number;
  priority: 'high' | 'normal';
  resolve: () => void;
}
const p115HighQueue: P115QueueTicket[] = [];
const p115NormalQueue: P115QueueTicket[] = [];
let p115Draining = false;
let p115LastReqAt = 0;
let p115BackoffUntil = 0;
let p115RiskHits = 0;

export function runWith115Priority<T>(priority: 'high' | 'normal', fn: () => Promise<T>): Promise<T> {
  return p115PriorityStore.run(priority, fn);
}

export function get115QueueStats(): {
  highQueued: number;
  normalQueued: number;
  backoffRemainingSec: number;
} {
  return {
    highQueued: p115HighQueue.length,
    normalQueued: p115NormalQueue.length,
    backoffRemainingSec: Math.max(0, Math.ceil((p115BackoffUntil - Date.now()) / 1000)),
  };
}

async function drainP115Queue(): Promise<void> {
  if (p115Draining) return;
  p115Draining = true;
  try {
    while (p115HighQueue.length > 0 || p115NormalQueue.length > 0) {
      const ticket = p115HighQueue.shift() || p115NormalQueue.shift();
      if (!ticket) break;
      const now = Date.now();
      // Fast-drain queued tickets immediately when backoff is active so callers bail out without stalling the queue
      if (now < p115BackoffUntil) {
        ticket.resolve();
        continue;
      }
      const jitter = Math.floor(
        Math.random() * (ticket.priority === 'high' ? Math.floor(P115_JITTER_MS / 2) : P115_JITTER_MS)
      );
      const waitMs = p115LastReqAt + ticket.gap + jitter - now;
      if (waitMs > 0) {
        await sleep(waitMs);
      }
      p115LastReqAt = Date.now();
      ticket.resolve();
    }
  } finally {
    p115Draining = false;
    if (p115HighQueue.length > 0 || p115NormalQueue.length > 0) {
      void drainP115Queue();
    }
  }
}

const P115_RISK_ERRNOS = new Set([990001, 990002, 50038, 405, 429]);
const P115_RISK_MSG_RE = /频繁|风控|异常访问|人机验证|安全验证|请稍后再试|too\s*many|rate\s*limit/i;
export const P115_COOKIE_EXPIRED_RE = /未登录|重新登录|登录已失效|登录过期|请先登录/i;

export type P115AlertKind = 'risk_backoff' | 'cookie_expired';
let p115AlertHook: ((kind: P115AlertKind, detail: string) => void) | null = null;

export function set115AlertHook(fn: (kind: P115AlertKind, detail: string) => void): void {
  p115AlertHook = fn;
}

export function emit115Alert(kind: P115AlertKind, detail: string): void {
  try {
    p115AlertHook?.(kind, detail);
  } catch (err) {
    // Non-fatal to the 115 queue/driver, but log so broken alert delivery/persistence is visible.
    console.warn(`[CloudSub:p115Queue] Alert listener failed (${kind}):`, err);
  }
}

export function get115RateLimitState(): { backoffRemainingSec: number; riskHits: number } {
  const rem = Math.max(0, Math.ceil((p115BackoffUntil - Date.now()) / 1000));
  return { backoffRemainingSec: rem, riskHits: p115RiskHits };
}

export function reset115RateLimitState(): void {
  p115LastReqAt = 0;
  p115BackoffUntil = 0;
  p115RiskHits = 0;
}

export function notify115ExternalRateLimit(reason: string): void {
  trigger115RiskBackoff(reason);
}

function trigger115RiskBackoff(reason: string): { ok: false; rateLimited: true; error: string } {
  p115RiskHits = Math.min(4, p115RiskHits + 1);
  const cooldownSec = p115RiskHits === 1 ? 60 : p115RiskHits === 2 ? 180 : 600;
  p115BackoffUntil = Date.now() + cooldownSec * 1000;
  const msg = `115 触发风控/限流保护（${reason}），已自动暂停 115 请求 ${cooldownSec} 秒以防封禁`;
  emit115Alert('risk_backoff', msg);
  return {
    ok: false,
    rateLimited: true,
    error: msg,
  };
}

export async function p115FetchJsonGuarded<T extends Record<string, unknown>>(
  url: string,
  init: RequestInit,
  opts?: { minGapMs?: number; priority?: 'high' | 'normal' }
): Promise<{ ok: true; status: number; json: T | null } | { ok: false; rateLimited?: boolean; error: string }> {
  const nowCheck = Date.now();
  if (nowCheck < p115BackoffUntil) {
    const remSec = Math.max(1, Math.ceil((p115BackoffUntil - nowCheck) / 1000));
    return {
      ok: false,
      rateLimited: true,
      error: `115 频率保护冷却中（剩余 ${remSec} 秒），已跳过本次请求以防触发风控`,
    };
  }

  const priority = opts?.priority || p115PriorityStore.getStore() || 'normal';
  const defaultGap = priority === 'high' ? P115_HIGH_GAP_MS : P115_MIN_GAP_MS;
  const gap = Math.max(250, opts?.minGapMs ?? defaultGap);

  await new Promise<void>((resolve) => {
    const ticket: P115QueueTicket = { gap, priority, resolve };
    if (priority === 'high') {
      p115HighQueue.push(ticket);
    } else {
      p115NormalQueue.push(ticket);
    }
    void drainP115Queue();
  });

  // Re-check backoff after waiting in queue in case an earlier queued call tripped risk control
  if (Date.now() < p115BackoffUntil) {
    const remSec = Math.max(1, Math.ceil((p115BackoffUntil - Date.now()) / 1000));
    return {
      ok: false,
      rateLimited: true,
      error: `115 频率保护冷却中（剩余 ${remSec} 秒），已自动中止后续请求`,
    };
  }

  try {
    const reqInit: RequestInit = init.signal ? init : { ...init, signal: AbortSignal.timeout(25_000) };
    const res = await fetch(url, reqInit);
    if (res.status === 405 || res.status === 429 || res.status === 503) {
      return trigger115RiskBackoff(`HTTP ${res.status}`);
    }
    const json = (await res.json().catch(() => null)) as T | null;
    if (json) {
      const errno = Number(json.errno ?? json.errNo ?? json.code ?? 0);
      const errText = String(json.error ?? json.error_msg ?? json.message ?? '');
      const stateFlag = json.state;
      if (stateFlag === false && (P115_RISK_ERRNOS.has(errno) || P115_RISK_MSG_RE.test(errText))) {
        return trigger115RiskBackoff(errText || `errno=${errno}`);
      }
      if (stateFlag === false && (errno === 99 || P115_COOKIE_EXPIRED_RE.test(errText))) {
        emit115Alert('cookie_expired', `115 Cookie 可能已过期或失效（${errText || `errno=${errno}`}），请重新扫码登录`);
      }
    }
    if (res.ok) {
      p115RiskHits = 0;
    }
    return { ok: true, status: res.status, json };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
