export const WEB_AUTH_FALLBACK_TOKEN_KEY = 'cloudsub_web_auth_token_v1';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface AuthStorageEnv {
  local?: StorageLike | null;
  session?: StorageLike | null;
}

export interface AuthStatusPayload {
  authRequired: boolean;
  authenticated: boolean;
}

export type AuthCarrierMode = 'cookie' | 'storage';

function safeBrowserStorage(kind: 'localStorage' | 'sessionStorage'): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window[kind] ?? null;
  } catch {
    return null;
  }
}

export function getDefaultAuthStorageEnv(): AuthStorageEnv {
  return {
    local: safeBrowserStorage('localStorage'),
    session: safeBrowserStorage('sessionStorage'),
  };
}

export function readStoredFallbackToken(
  env: AuthStorageEnv = getDefaultAuthStorageEnv()
): { token: string; scope: 'session' | 'local' } | null {
  try {
    const sess = env.session?.getItem(WEB_AUTH_FALLBACK_TOKEN_KEY)?.trim() || '';
    if (sess) return { token: sess, scope: 'session' };
  } catch {
    // ignore restricted storage access
  }
  try {
    const loc = env.local?.getItem(WEB_AUTH_FALLBACK_TOKEN_KEY)?.trim() || '';
    if (loc) return { token: loc, scope: 'local' };
  } catch {
    // ignore restricted storage access
  }
  return null;
}

export function clearStoredFallbackToken(env: AuthStorageEnv = getDefaultAuthStorageEnv()): void {
  try {
    env.session?.removeItem(WEB_AUTH_FALLBACK_TOKEN_KEY);
  } catch {
    // ignore
  }
  try {
    env.local?.removeItem(WEB_AUTH_FALLBACK_TOKEN_KEY);
  } catch {
    // ignore
  }
}

export function writeStoredFallbackToken(
  token: string,
  remember: boolean,
  env: AuthStorageEnv = getDefaultAuthStorageEnv()
): boolean {
  const clean = String(token || '').trim();
  clearStoredFallbackToken(env);
  if (!clean) return false;

  const primary = remember ? env.local : env.session;
  const secondary = remember ? env.session : env.local;
  try {
    if (primary) {
      primary.setItem(WEB_AUTH_FALLBACK_TOKEN_KEY, clean);
      return true;
    }
  } catch {
    // fall through to secondary storage if primary is blocked
  }
  try {
    if (secondary) {
      secondary.setItem(WEB_AUTH_FALLBACK_TOKEN_KEY, clean);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * Bootstraps web auth state using Cookie-first detection.
 * - If Cookie auth succeeds (or auth is disabled), any stale fallback token in
 *   localStorage/sessionStorage is scrubbed so same-origin never retains tokens in JS storage.
 * - Only when Cookie auth reports unauthenticated does it check for a previously saved
 *   fallback token and validate it via Authorization: Bearer.
 */
export async function resolveInitialAuthState(opts: {
  checkStatus: (bearerToken?: string) => Promise<AuthStatusPayload>;
  setBearerToken: (token: string) => void;
  storage?: AuthStorageEnv;
}): Promise<{ authRequired: boolean; authenticated: boolean; mode: AuthCarrierMode }> {
  const storage = opts.storage ?? getDefaultAuthStorageEnv();
  opts.setBearerToken('');

  const cookieStatus = await opts.checkStatus();
  if (!cookieStatus.authRequired) {
    clearStoredFallbackToken(storage);
    opts.setBearerToken('');
    return { authRequired: false, authenticated: true, mode: 'cookie' };
  }
  if (cookieStatus.authenticated) {
    clearStoredFallbackToken(storage);
    opts.setBearerToken('');
    return { authRequired: true, authenticated: true, mode: 'cookie' };
  }

  const stored = readStoredFallbackToken(storage);
  if (!stored?.token) {
    return { authRequired: true, authenticated: false, mode: 'cookie' };
  }

  const bearerStatus = await opts.checkStatus(stored.token);
  if (!bearerStatus.authRequired) {
    clearStoredFallbackToken(storage);
    opts.setBearerToken('');
    return { authRequired: false, authenticated: true, mode: 'cookie' };
  }
  if (bearerStatus.authenticated) {
    opts.setBearerToken(stored.token);
    return { authRequired: true, authenticated: true, mode: 'storage' };
  }

  clearStoredFallbackToken(storage);
  opts.setBearerToken('');
  return { authRequired: true, authenticated: false, mode: 'cookie' };
}

/**
 * Called immediately after POST /api/auth/login succeeds.
 * Probes GET /api/auth/status without an Authorization header to verify whether the
 * HttpOnly Cookie was accepted and sent back by the browser:
 * - Same-origin (Cookie works): never writes token to localStorage/sessionStorage.
 * - Cross-origin / Cookie blocked: persists token to localStorage (remember=true) or
 *   sessionStorage (remember=false) and activates Authorization: Bearer mode.
 */
export async function finalizeLoginCarrier(opts: {
  token: string;
  remember: boolean;
  checkStatus: (bearerToken?: string) => Promise<AuthStatusPayload>;
  setBearerToken: (token: string) => void;
  storage?: AuthStorageEnv;
}): Promise<{ mode: AuthCarrierMode; authenticated: boolean }> {
  const storage = opts.storage ?? getDefaultAuthStorageEnv();
  opts.setBearerToken('');

  let cookieProbe: AuthStatusPayload;
  try {
    cookieProbe = await opts.checkStatus();
  } catch {
    cookieProbe = { authRequired: true, authenticated: false };
  }

  if (!cookieProbe.authRequired || cookieProbe.authenticated) {
    clearStoredFallbackToken(storage);
    opts.setBearerToken('');
    return { mode: 'cookie', authenticated: true };
  }

  const cleanToken = String(opts.token || '').trim();
  if (!cleanToken) {
    clearStoredFallbackToken(storage);
    opts.setBearerToken('');
    return { mode: 'cookie', authenticated: false };
  }

  writeStoredFallbackToken(cleanToken, opts.remember, storage);
  opts.setBearerToken(cleanToken);
  return { mode: 'storage', authenticated: true };
}
