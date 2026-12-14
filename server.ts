import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listP115Devices,
  poll115QrStatus,
  pollAliQrStatus,
  start115Qr,
  startAliQr,
} from './src/server/cloudAuth.ts';
import {
  callLlmReal,
  clean115EmptyDirsReal,
  detectTmdbCrossFormatConflictReal,
  fetchEmbyViewsWithPostersReal,
  fetchTmdbDetail,
  fetchTmdbRankings,
  isValidCloudShareUrl,
  list115DirsReal,
  listAliDirsReal,
  refreshAliTokenReal,
  resetAliRateLimitState,
  runWith115Priority,
  searchTmdb,
  triggerEmbyRefreshReal,
  uploadEmbyLibraryCoverReal,
  validateServiceUrl,
  verifyShareLinkAliveReal,
} from './src/server/drivers.ts';
import { embyProxyManager } from './src/server/embyProxy.ts';
import { hashStandalonePassword, hydrateSeasonEpisodesOnDemand } from './src/server/embyStandalone.ts';
import {
  fetchTmdbRichDetailCached,
  getVirtualLibraryCatalogStatus,
  normalizeVirtualViewKeys,
  refreshVirtualLibraryCatalog,
  VIRTUAL_VIEWS,
} from './src/server/embyVirtual.ts';
import {
  clearExternalRankingsCache,
  fetchUnifiedRankingsPage,
  isSyntheticExternalId,
  normalizeCompareTitle,
  resolveExternalToTmdb,
  searchDomesticExternal,
  wrapPosterForWebProxy,
} from './src/server/externalRankings.ts';
import {
  clearPosterCache,
  getPosterCacheStats,
  serveOptimizedPosterResponse,
} from './src/server/posterCache.ts';
import {
  createExpressCompressionMiddleware,
  createPrecompressedStaticMiddleware,
  sendJsonWithEtag,
} from './src/server/httpCompression.ts';
import {
  buildCompanionTmdbQueries,
  classifyMediaCategory,
  evaluateMatchAndNaming,
  isGenericCompanionContainerFolder,
  parseWordsReplaceText,
  scoreCompanionTmdbCandidate,
  WORDS_REPLACE_DEFAULT,
} from './src/server/matcher.ts';
import { startBackgroundScheduler } from './src/server/scheduler.ts';
import { isSafeExternalUrlAsync, store } from './src/server/store.ts';
import {
  isAllowed115HlsHost,
  isSafeRedirectCdnUrl,
  resolve115DirectUrlReal,
  resolve115ProDirectUrlReal,
  resolve115VideoPlayReal,
  rewrite115M3u8ToProxy,
  sanitizeClientUserAgent,
  sanitizeFsSegment,
  signHlsTargetUrl,
  signPickCode,
  UA_115_PLAY,
  verifyHlsTargetUrl,
  verifyPickCodeSig,
} from './src/server/strm.ts';
import { convertSubtitleToWebVtt, decodeSubtitleBuffer } from './src/server/subtitleVtt.ts';
import {
  buildTmdbImageUrl,
  extractTmdbImageRelPathSafe,
  getTmdbNetworkConfig,
  maskProxyUrlForDisplay,
  tmdbFetch,
  validateTmdbImageBase,
  validateTmdbProxyUrl,
} from './src/server/tmdbHttp.ts';
import {
  buildSampleArchiveNotice,
  sendWecomRichReal,
  WECOM_STYLE_LABELS,
} from './src/server/wecom.ts';
import type {
  LogLevel,
  MediaCategory,
  MediaRegion,
  PanSouItem,
  RankingCategoryKey,
  RankingItem,
  RankingSourceMode,
  Subscription,
  WecomMsgStyle,
} from './src/types/cloudsub.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production' || process.argv.includes('--prod');

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(createExpressCompressionMiddleware());
  app.use('/api/emby/covers/upload', express.json({ limit: '10mb' }));
  app.use(express.json({ limit: '256kb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // =========================================================================
  // Optional Web Panel Password Protection (CLOUDSUB_WEB_PASSWORD)
  // Uses server-verified HMAC Bearer tokens held only in client JS memory.
  // =========================================================================
  const sessionSignKey = crypto.randomBytes(32);
  const revokedSessions = new Set<string>();
  const loginFailures = new Map<string, { count: number; resetAt: number }>();

  const isWebAuthRequired = () => Boolean((process.env.CLOUDSUB_WEB_PASSWORD || '').trim());

  const verifyWebPassword = (candidate: string): boolean => {
    const expected = (process.env.CLOUDSUB_WEB_PASSWORD || '').trim();
    if (!expected) return true;
    const a = crypto.createHash('sha256').update(candidate, 'utf8').digest();
    const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
  };

  const issueWebSessionToken = (): string => {
    const payload = Buffer.from(
      JSON.stringify({
        jti: crypto.randomBytes(12).toString('hex'),
        exp: Math.floor(Date.now() / 1000) + 7 * 86400,
      }),
      'utf8'
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', sessionSignKey).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  };

  const extractBearerToken = (req: express.Request): string => {
    const auth = String(req.headers.authorization || '').trim();
    if (/^Bearer\s+/i.test(auth)) {
      return auth.replace(/^Bearer\s+/i, '').trim();
    }
    return '';
  };

  const verifyWebSessionToken = (token: string): { ok: boolean; jti?: string } => {
    if (!token || !token.includes('.')) return { ok: false };
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return { ok: false };
    const expected = crypto.createHmac('sha256', sessionSignKey).update(payload).digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false };
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        jti?: string;
        exp?: number;
      };
      if (!parsed.jti || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
        return { ok: false };
      }
      if (revokedSessions.has(parsed.jti)) return { ok: false };
      return { ok: true, jti: parsed.jti };
    } catch {
      return { ok: false };
    }
  };

  app.get('/api/auth/status', (req, res) => {
    const authRequired = isWebAuthRequired();
    if (!authRequired) {
      res.json({ authRequired: false, authenticated: true });
      return;
    }
    const token = extractBearerToken(req);
    const verified = verifyWebSessionToken(token);
    res.json({ authRequired: true, authenticated: verified.ok });
  });

  app.post('/api/auth/login', (req, res) => {
    if (!isWebAuthRequired()) {
      res.json({ ok: true, token: '' });
      return;
    }
    const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
    const nowMs = Date.now();
    const rec = loginFailures.get(ip);
    if (rec && nowMs < rec.resetAt && rec.count >= 8) {
      res.status(429).json({ ok: false, error: '密码错误次数过多，请 10 分钟后再试' });
      return;
    }
    const password = String(req.body?.password || '');
    if (!verifyWebPassword(password)) {
      const nextCount = rec && nowMs < rec.resetAt ? rec.count + 1 : 1;
      loginFailures.set(ip, { count: nextCount, resetAt: nowMs + 10 * 60 * 1000 });
      if (loginFailures.size > 120) {
        for (const [k, v] of loginFailures.entries()) {
          if (v.resetAt <= nowMs) loginFailures.delete(k);
        }
      }
      res.status(401).json({ ok: false, error: '管理密码错误' });
      return;
    }
    loginFailures.delete(ip);
    const token = issueWebSessionToken();
    res.json({ ok: true, token });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = extractBearerToken(req);
    const verified = verifyWebSessionToken(token);
    if (verified.ok && verified.jti) {
      revokedSessions.add(verified.jti);
      while (revokedSessions.size > 500) {
        const oldest = revokedSessions.values().next().value;
        if (!oldest) break;
        revokedSessions.delete(oldest);
      }
    }
    res.json({ ok: true });
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      status: 'healthy',
      uptime_sec: Math.floor(process.uptime()),
    });
  });

  app.use('/api', (req, res, next) => {
    if (!isWebAuthRequired()) {
      next();
      return;
    }
    const p = req.path || '';
    if (
      p === '/health' ||
      p.startsWith('/auth/') ||
      p.startsWith('/ext') ||
      p === '/strm/play' ||
      p === '/strm/hls' ||
      p === '/web-play/subtitle' ||
      (req.method === 'GET' && (p.startsWith('/emby/image/') || p === '/emby/poster-proxy'))
    ) {
      next();
      return;
    }
    const token = extractBearerToken(req);
    if (!verifyWebSessionToken(token).ok) {
      res.status(401).json({ ok: false, error: '需要输入管理密码登录后访问' });
      return;
    }
    next();
  });

  // =========================================================================
  // External API v1 (/api/ext/*) — constant-time token auth, ro_/rw scopes
  // =========================================================================
  const extCorsAllowlist = new Set(
    String(process.env.CLOUDSUB_EXT_CORS_ORIGINS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const isAllowedExtOrigin = (req: express.Request, origin: string): boolean => {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      if (extCorsAllowlist.has(parsed.origin.toLowerCase())) return true;
      const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
        .split(',')[0]
        .trim()
        .toLowerCase();
      return Boolean(reqHost && parsed.host.toLowerCase() === reqHost);
    } catch {
      return false;
    }
  };

  app.use('/api/ext', (req, res, next) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (origin && isAllowedExtOrigin(req, origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CloudSub-Token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    const token = String(req.headers['x-cloudsub-token'] || req.query.token || '');
    const verdict = store.verifyExtToken(token);
    if (!verdict.ok) {
      res.status(401).json({ error: verdict.error || 'unauthorized' });
      return;
    }
    res.locals.extPerm = verdict.perm;
    next();
  });

  app.get('/api/ext/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'cloudsub',
      subs: store.subs.length,
      pending: store.pending.filter((p) => p.state === 'wait').length,
      library_titles: store.library.length,
      library_files: store.getLibraryFileTotal(),
      db_ready: true,
      perm: res.locals.extPerm,
    });
  });

  app.get('/api/ext/rankings', async (req, res) => {
    const kindRaw = String(req.query.kind || 'tv');
    const kind = kindRaw === 'movie' || kindRaw === 'tv' ? kindRaw : 'all';
    if (store.secrets.tmdb_api_key.trim()) {
      const live = await fetchTmdbRankings({
        base: store.cfg.tmdb_base,
        apiKey: store.secrets.tmdb_api_key,
        kind,
        feed: 'trending',
      });
      if (live.ok && live.items.length > 0) {
        res.json({ items: live.items, count: live.items.length, source: 'tmdb' });
        return;
      }
    }
    const items = store.rankings.filter((r) => (kind === 'all' ? true : r.media_type === kind));
    res.json({ items, count: items.length, source: 'cache' });
  });

  app.get('/api/ext/search', async (req, res) => {
    const kw = String(req.query.kw || '').trim();
    if (!kw) {
      res.status(400).json({ error: 'kw required' });
      return;
    }
    if (store.cfg.pansou_url.trim()) {
      const live = await store.searchPanSouMultiKeywords({
        primaryTitle: kw,
        checkLinks: false,
        maxKeywords: 2,
      });
      if (live.ok) {
        const items = live.items.map((x) => ({
          cloud: x.cloud,
          url: x.url,
          pw: x.pw,
          note: x.note,
          datetime: x.datetime,
          state: x.valid,
        }));
        res.json({ items, source: 'pansou', searched_keywords: live.keywords });
        return;
      }
    }
    const items = store.getPanSouCandidates(kw).map((x) => ({
      cloud: x.cloud,
      url: x.url,
      pw: x.pw,
      note: x.note,
      datetime: x.datetime,
      state: x.valid,
    }));
    res.json({ items, source: 'cloudsub' });
  });

  app.get('/api/ext/subscriptions', (_req, res) => {
    res.json({ items: store.subs, count: store.subs.length });
  });

  app.get('/api/ext/pending', (_req, res) => {
    const items = store.pending.filter((p) => p.state === 'wait');
    res.json({ items, count: items.length });
  });

  app.post('/api/ext/transfer', async (req, res) => {
    if (res.locals.extPerm !== 'rw') {
      res.status(403).json({ error: 'read-only token cannot trigger transfers' });
      return;
    }
    const url = String(req.body?.url || '').trim();
    const pw = String(req.body?.pw || '').trim();
    const note = String(req.body?.note || '外部 API 转存任务').trim();
    const subId = Number(req.body?.sub_id || 0);
    const urlCheck = await isSafeExternalUrlAsync(url);
    if (!url || !urlCheck.ok || !isValidCloudShareUrl(url)) {
      res.status(400).json({ error: urlCheck.reason || '仅支持合法的 115 / 阿里云盘分享链接' });
      return;
    }
    let cloud: '115' | 'aliyun' = 'aliyun';
    try {
      const parsedHost = new URL(url).hostname.toLowerCase();
      if (/(?:^|\.)(?:115\.com|115cdn\.com|anxia\.com)$/i.test(parsedHost)) {
        cloud = '115';
      }
    } catch {
      cloud = 'aliyun';
    }
    const sub = store.subs.find((s) => s.id === subId);
    const result = await store.executeTransferReal({
      subId: sub?.id || 0,
      tmdbId: sub?.tmdb_id,
      mediaType: sub?.media_type,
      subTitle: sub?.official || sub?.title || '外部单次转存',
      year: sub?.year,
      genres: sub?.genres,
      region: sub?.region,
      cloud,
      url,
      pw,
      note,
      score: 0.92,
    });
    if (!result.ok) {
      res.status(502).json({ ok: false, error: result.msg });
      return;
    }
    res.json({
      ok: true,
      msg: result.msg,
      record_id: result.record?.id,
      archive_path: result.record?.archive_path,
    });
  });

  app.get('/api/ext/instant', (_req, res) => {
    const items = store.instantTasks.slice(0, 50);
    res.json({ ok: true, items, count: items.length });
  });

  app.post('/api/ext/instant', (req, res) => {
    if (res.locals.extPerm !== 'rw') {
      res.status(403).json({ error: 'read-only token cannot trigger instant ingest' });
      return;
    }
    const query = String(req.body?.query || '').trim();
    const autoSubscribe =
      typeof req.body?.auto_subscribe === 'boolean' ? req.body.auto_subscribe : undefined;
    const result = store.triggerInstantIngestReal({
      query,
      source: 'api',
      autoSubscribe,
    });
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    res.status(result.deduplicated ? 200 : 202).json(result);
  });

  // =========================================================================
  // Internal Panel API (/api/*)
  // =========================================================================
  app.get('/api/state', (req, res) => {
    const slim = String(req.query.slim || '') === '1' || String(req.query.slim || '').toLowerCase() === 'true';
    const transferredCount = store.found.filter((f) => f.transferred).length;
    const stablePayload = {
      cfg: store.getSafeConfig(),
      subs: store.subs,
      found: slim ? [] : store.found.slice(0, 50),
      logs: slim ? [] : store.logs.filter((l) => l.level !== 'DEBUG').slice(0, 120),
      pending_count: store.pending.filter((p) => p.state === 'wait').length,
      suspect_count: store.suspects.length,
      library_count: store.getLibraryFileTotal(),
      transferred_count: transferredCount,
      push_fail: store.pushFail,
    };
    sendJsonWithEtag(
      req,
      res,
      {
        ...stablePayload,
        now: Math.floor(Date.now() / 1000),
      },
      stablePayload
    );
  });

  const VALID_RANK_CATEGORIES = new Set<RankingCategoryKey>([
    'all',
    'movie',
    'tv',
    'anime',
    'chinese',
    'variety',
    'top_rated',
    'documentary',
    'upcoming',
  ]);

  const cacheRankingsInStore = (items: RankingItem[]) => {
    for (const item of items) {
      const idx = store.rankings.findIndex(
        (r) => r.tmdb_id === item.tmdb_id && r.media_type === item.media_type
      );
      if (idx < 0) {
        store.rankings.push(item);
      } else if (!store.rankings[idx].poster && item.poster) {
        store.rankings[idx] = item;
      }
    }
    if (store.rankings.length > 600) {
      store.rankings.splice(0, store.rankings.length - 600);
    }
  };

  const prepareForWebRanking = (item: RankingItem): RankingItem => ({
    ...item,
    poster: wrapPosterForWebProxy(item.poster, store.cfg.poster_delivery_mode),
  });

  app.get('/api/rankings', async (req, res) => {
    const sourceRaw = String(req.query.source || 'domestic').trim().toLowerCase();
    const sourceMode: RankingSourceMode = sourceRaw === 'tmdb' ? 'tmdb' : 'domestic';

    const catRaw = String(req.query.category || req.query.kind || 'all').trim().toLowerCase() as RankingCategoryKey;
    const category: RankingCategoryKey = VALID_RANK_CATEGORIES.has(catRaw) ? catRaw : 'all';

    const sortRaw = String(req.query.sort || req.query.feed || 'trending').trim().toLowerCase();
    const sort: 'trending' | 'popular' | 'rating' | 'latest' =
      sortRaw === 'rating' || sortRaw === 'popular'
        ? sortRaw === 'popular'
          ? 'popular'
          : 'rating'
        : sortRaw === 'latest'
          ? 'latest'
          : 'trending';

    const page = Math.max(1, Math.min(50, Math.floor(Number(req.query.page || 1) || 1)));
    const pageSize = Math.max(12, Math.min(30, Math.floor(Number(req.query.page_size || 20) || 20)));
    const genre = String(req.query.genre || '').trim();
    const year = String(req.query.year || '').trim();
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

    if (forceRefresh) {
      clearExternalRankingsCache();
    }

    const result = await fetchUnifiedRankingsPage({
      sourceMode,
      category,
      page,
      pageSize,
      genre,
      year,
      sort,
      tmdbBase: store.cfg.tmdb_base,
      tmdbApiKey: store.secrets.tmdb_api_key,
      fallbackCacheItems: store.rankings,
      forceRefresh,
    });

    const webItems = result.items.map(prepareForWebRanking);
    cacheRankingsInStore(webItems);

    res.json({
      items: webItems,
      page: result.page,
      page_size: result.pageSize,
      total_pages: result.totalPages,
      has_more: result.hasMore,
      source: result.source,
      source_mode: sourceMode,
      source_label: result.sourceLabel,
      fallback_used: Boolean(result.fallbackUsed),
    });
  });

  app.get('/api/tmdb', async (req, res) => {
    const tid = Number(req.query.id || 0);
    const reqType = req.query.type === 'movie' ? 'movie' : req.query.type === 'tv' ? 'tv' : null;
    const rank = store.rankings.find((r) => r.tmdb_id === tid && (!reqType || r.media_type === reqType));
    const sub = store.subs.find((s) => s.tmdb_id === tid && (!reqType || s.media_type === reqType));
    const lib = store.library.find((l) => l.tmdb_id === tid && (!reqType || l.media_type === reqType));

    // Handle synthetic Douban/Bangumi entries gracefully without querying TMDB /{type}/{syntheticId}
    if (isSyntheticExternalId(tid)) {
      if (rank) {
        res.json({ item: prepareForWebRanking(rank), source: rank.source || 'douban' });
        return;
      }
      const rich = await fetchTmdbRichDetailCached({
        base: store.cfg.tmdb_base,
        apiKey: store.secrets.tmdb_api_key,
        mediaType: reqType || 'tv',
        tmdbId: tid,
      });
      if (rich?.item) {
        const prepared = prepareForWebRanking(rich.item);
        cacheRankingsInStore([prepared]);
        res.json({ item: prepared, source: prepared.source || 'douban' });
        return;
      }
    }

    if (store.secrets.tmdb_api_key.trim() && tid > 0 && !isSyntheticExternalId(tid) && !rank) {
      const tryTypes: Array<'tv' | 'movie'> = reqType ? [reqType] : [sub?.media_type || 'tv', 'movie'];
      for (const mediaType of Array.from(new Set(tryTypes))) {
        const detail = await fetchTmdbDetail({
          base: store.cfg.tmdb_base,
          apiKey: store.secrets.tmdb_api_key,
          mediaType,
          tmdbId: tid,
        });
        if (detail.ok && detail.item) {
          cacheRankingsInStore([detail.item]);
          res.json({ item: detail.item, source: 'tmdb' });
          return;
        }
      }
    }

    if (rank) {
      res.json({ item: prepareForWebRanking(rank) });
      return;
    }
    if (sub || lib) {
      const ref = sub || lib!;
      res.json({
        item: {
          tmdb_id: ref.tmdb_id,
          media_type: ref.media_type,
          title: (sub?.official || ref.title || '').trim() || `TMDB #${ref.tmdb_id}`,
          year: ref.year,
          poster: wrapPosterForWebProxy(ref.poster, store.cfg.poster_delivery_mode),
          vote: 8.5,
          popularity: 75,
          overview: sub?.overview || `Emby 媒体库已收录条目（归档目录：${lib?.library_path || '—'}）。`,
          genres: sub?.genres || [lib?.category || '剧集'],
          region: sub?.region || '华语',
          episodes: ref.total_eps,
          res: { total: 10, by: { '115': 6, aliyun: 4 } },
        },
      });
      return;
    }
    res.status(404).json({ error: '未找到该影视条目' });
  });

  app.get('/api/search', async (req, res) => {
    const rawKw = String(req.query.kw || '').trim();
    const kw = rawKw.toLowerCase();
    const kindRaw = String(req.query.kind || 'multi');
    const kind = kindRaw === 'movie' || kindRaw === 'tv' ? kindRaw : 'multi';
    const sourceRaw = String(req.query.source || 'domestic').trim().toLowerCase();

    if (!rawKw) {
      res.json({ items: store.rankings.slice(0, 30).map(prepareForWebRanking) });
      return;
    }

    // If explicitly TMDB mode and TMDB Key is configured, search TMDB first
    if (sourceRaw === 'tmdb' && store.secrets.tmdb_api_key.trim()) {
      const live = await searchTmdb({
        base: store.cfg.tmdb_base,
        apiKey: store.secrets.tmdb_api_key,
        kw: rawKw,
        kind,
      });
      if (live.ok) {
        cacheRankingsInStore(live.items);
        res.json({ items: live.items, source: 'tmdb', source_label: 'TMDB 全库检索' });
        return;
      }
    }

    // Domestic zero-key search (Douban + Bangumi)
    const dom = await searchDomesticExternal({ kw: rawKw, kind });
    if (dom.ok && dom.items.length > 0) {
      const webItems = dom.items.map(prepareForWebRanking);
      cacheRankingsInStore(webItems);
      res.json({
        items: webItems,
        source: dom.source,
        source_label: dom.source === 'bangumi' ? 'Bangumi 检索' : '豆瓣 / 番剧检索',
      });
      return;
    }

    // Fallback to TMDB if key configured
    if (store.secrets.tmdb_api_key.trim()) {
      const live = await searchTmdb({
        base: store.cfg.tmdb_base,
        apiKey: store.secrets.tmdb_api_key,
        kw: rawKw,
        kind,
      });
      if (live.ok) {
        cacheRankingsInStore(live.items);
        res.json({ items: live.items, source: 'tmdb', source_label: 'TMDB 全库检索' });
        return;
      }
    }

    let items = store.rankings.filter((r) => {
      const hay = `${r.title} ${r.original_title || ''} ${r.year} ${r.tmdb_id} ${r.genres.join(' ')}`.toLowerCase();
      return hay.includes(kw);
    });
    if (kind === 'movie' || kind === 'tv') {
      items = items.filter((r) => r.media_type === kind);
    }
    if (items.length === 0) {
      const syntheticId = 800000000 + 50000000 + (kw.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0) % 900000);
      items = [
        {
          tmdb_id: syntheticId,
          media_type: kind === 'movie' ? 'movie' : 'tv',
          title: rawKw,
          year: String(new Date().getFullYear()),
          poster: '',
          vote: 0,
          popularity: 60,
          overview: '通过关键字快速创建的自定义影视条目，可直接检索 PanSou 网盘资源并订阅追更。',
          genres: [kind === 'movie' ? '电影' : '剧集'],
          region: '华语',
          episodes: kind === 'movie' ? 1 : 24,
          source: 'cache',
          res: { total: 0, by: {} },
        },
      ];
    }
    res.json({ items: items.map(prepareForWebRanking), source: 'cache', source_label: '本地缓存' });
  });

  app.get('/api/pansou', async (req, res) => {
    const kw = String(req.query.kw || '').trim();
    const showAll = req.query.all === '1';
    const forceRefresh = req.query.refresh === '1';
    const tmdbId = Number(req.query.tmdb_id || 0);
    const mediaType: 'movie' | 'tv' = req.query.media_type === 'movie' ? 'movie' : 'tv';
    const reqAlias = String(req.query.alias || '').trim();

    const matchedSub = store.subs.find(
      (s) =>
        (tmdbId > 0 && s.tmdb_id === tmdbId && s.media_type === mediaType) ||
        (kw && (s.official || s.title).trim().toLowerCase() === kw.toLowerCase())
    );
    const effectiveTmdbId = tmdbId > 0 ? tmdbId : matchedSub?.tmdb_id || 0;
    const effectiveMediaType = tmdbId > 0 ? mediaType : matchedSub?.media_type || mediaType;
    const effectiveAlias = [reqAlias, matchedSub?.alias || ''].filter(Boolean).join(', ');
    const cacheKey = `${kw}|${effectiveTmdbId}|${effectiveAlias}`;

    let items = store.getPanSouCandidates(kw);
    let source = 'demo';
    let searchedKeywords: string[] = kw ? [kw] : [];

    if (store.cfg.pansou_url.trim() && kw) {
      const cached = !forceRefresh ? store.getPanSouSearchCache(cacheKey, 5 * 60 * 1000) : null;
      if (cached && cached.checkedLinks) {
        items = cached.items;
        source = 'pansou';
      } else {
        const live = await store.searchPanSouMultiKeywords({
          primaryTitle: kw,
          alias: effectiveAlias,
          tmdbId: effectiveTmdbId,
          mediaType: effectiveMediaType,
          region: matchedSub?.region,
          checkLinks: true,
          maxKeywords: 3,
        });
        if (live.ok) {
          items = live.items;
          source = 'pansou';
          searchedKeywords = live.keywords;
          store.setPanSouSearchCache(cacheKey, live.items, true);
          store.setPanSouSearchCache(kw, live.items, true);
        } else {
          store.addLog('WARN', 'PanSou搜源', `实时搜源「${kw}」失败：${live.error}`);
        }
      }
    }

    if (!showAll) {
      const noise = `${store.cfg.exclude_words},${store.cfg.noise_words}`
        .split(/[,，]/)
        .map((w) => w.trim().toLowerCase())
        .filter(Boolean);
      items = items.filter((x) => !noise.some((w) => x.note.toLowerCase().includes(w)));
    }
    res.json({ items, source, searched_keywords: searchedKeywords });
  });

  app.post('/api/subscriptions', async (req, res) => {
    const title = String(req.body?.title || req.body?.official || '').trim();
    let tmdb_id = Number(req.body?.tmdb_id || 0);
    let media_type: 'movie' | 'tv' = req.body?.media_type === 'movie' ? 'movie' : 'tv';
    let year = String(req.body?.year || '').trim();
    let poster = String(req.body?.poster || '');
    let overview = String(req.body?.overview || '');
    const alias = String(req.body?.alias || '');
    if (!title || !tmdb_id) {
      res.status(400).json({ ok: false, msg: '缺少片名或条目标识' });
      return;
    }

    // Silently bridge Douban/Bangumi synthetic ID to canonical TMDB ID when TMDB Key is configured
    if (isSyntheticExternalId(tmdb_id) && store.secrets.tmdb_api_key.trim()) {
      const bridged = await resolveExternalToTmdb({
        title,
        originalTitle: alias,
        year,
        mediaType: media_type,
        tmdbBase: store.cfg.tmdb_base,
        tmdbApiKey: store.secrets.tmdb_api_key,
      });
      if (bridged.resolved && bridged.tmdbId) {
        tmdb_id = bridged.tmdbId;
        if (bridged.mediaType) media_type = bridged.mediaType;
        if (!year && bridged.item?.year) year = bridged.item.year;
        if (!poster && bridged.item?.poster) poster = bridged.item.poster;
        if ((!overview || overview.includes('来自豆瓣') || overview.includes('Bangumi')) && bridged.item?.overview) {
          overview = bridged.item.overview;
        }
      }
    }

    const sub = store.addSubscription({
      tmdb_id,
      media_type,
      title,
      year,
      poster: wrapPosterForWebProxy(poster, store.cfg.poster_delivery_mode),
      overview,
      alias,
      genres: Array.isArray(req.body?.genres) && req.body.genres.length > 0 ? req.body.genres : undefined,
      region: req.body?.region as MediaRegion | undefined,
    });
    await store.enrichSubscriptionMetadata(sub);
    res.json({ ok: true, item: sub });
  });

  app.get('/api/tmdb/episode_groups', async (req, res) => {
    const tmdbId = Number(req.query.tmdb_id || 0);
    if (!tmdbId || tmdbId <= 0) {
      res.status(400).json({ ok: false, groups: [], msg: '请提供有效的 TMDB 剧集 ID' });
      return;
    }
    const result = await store.listTmdbEpisodeGroupsReal(tmdbId);
    if (!result.ok) {
      res.status(400).json({ ok: false, groups: [], msg: result.error || '拉取 TMDB 剧集组失败' });
      return;
    }
    res.json({ ok: true, groups: result.groups });
  });

  app.post('/api/subscriptions/update', async (req, res) => {
    const id = Number(req.body?.id || 0);
    const sub = store.subs.find((s) => s.id === id);
    if (!sub) {
      res.status(404).json({ ok: false, msg: '订阅不存在' });
      return;
    }
    if (typeof req.body.title === 'string' && req.body.title.trim()) {
      sub.title = req.body.title.trim();
      sub.official = req.body.title.trim();
    }
    if (typeof req.body.alias === 'string') {
      const nextAlias = req.body.alias.trim();
      if (nextAlias !== (sub.alias || '').trim()) {
        store.markSubscriptionAliasManuallyEdited(sub.id);
      }
      sub.alias = nextAlias;
    }
    if (typeof req.body.include_words === 'string') sub.include_words = req.body.include_words.trim();
    if (typeof req.body.exclude_words === 'string') sub.exclude_words = req.body.exclude_words.trim();
    if (typeof req.body.year === 'string') sub.year = req.body.year.trim();
    if (typeof req.body.year_strict === 'boolean') sub.year_strict = req.body.year_strict;
    if (
      req.body.region === '华语' ||
      req.body.region === '日韩' ||
      req.body.region === '欧美' ||
      req.body.region === '其他'
    ) {
      sub.region = req.body.region;
    }
    if (
      req.body.category_override === '' ||
      req.body.category_override === '电影' ||
      req.body.category_override === '剧集' ||
      req.body.category_override === '动漫' ||
      req.body.category_override === '纪录片'
    ) {
      sub.category_override = req.body.category_override as MediaCategory | '';
    }
    if (req.body.status === 'active' || req.body.status === 'paused' || req.body.status === 'done') {
      sub.status = req.body.status;
      if (sub.status === 'paused') sub.state_detail = '已暂停轮询';
      else if (sub.status === 'active') {
        sub.state_detail = sub.missing_eps > 0 ? `追更中 · 缺 ${sub.missing_eps} 集` : '追更中 · 已追平';
      }
    }
    let epGroupMsg = '';
    if (typeof req.body.tmdb_episode_group_id === 'string' && sub.media_type === 'tv') {
      const rawEg = req.body.tmdb_episode_group_id.trim();
      const prevEg = (sub.tmdb_episode_group_id || '').trim();
      if (rawEg !== prevEg) {
        const bindRes = await store.bindSubscriptionEpisodeGroupReal(sub.id, rawEg);
        if (!bindRes.ok) {
          res.status(400).json({ ok: false, msg: bindRes.msg, item: sub });
          return;
        }
        epGroupMsg = bindRes.msg;
      }
    }
    if (!sub.official && sub.title) sub.official = sub.title;
    store.addLog('INFO', '更新订阅', `[#${sub.id} ${sub.official || sub.title}] ${epGroupMsg || '筛选规则或分区已更新'}`);
    store.persist({ immediate: true });
    res.json({ ok: true, item: sub, msg: epGroupMsg || undefined });
  });

  app.post('/api/subscriptions/delete', (req, res) => {
    const id = Number(req.body?.id || 0);
    const idx = store.subs.findIndex((s) => s.id === id);
    if (idx === -1) {
      res.status(404).json({ ok: false, msg: '订阅不存在' });
      return;
    }
    const [removed] = store.subs.splice(idx, 1);
    store.addLog('INFO', '删除订阅', `已移除订阅《${removed.official || removed.title}》(#${removed.id})`);
    store.persist();
    res.json({ ok: true });
  });

  app.post('/api/run', async (req, res) => {
    const id = Number(req.body?.id || 0);
    const sub = store.subs.find((s) => s.id === id);
    if (!sub) {
      res.status(404).json({ ok: false, msg: '订阅不存在' });
      return;
    }
    const result = await runWith115Priority('high', () => store.pollSubscriptionReal(sub.id));
    res.json({ ok: result.ok, msg: result.msg, sub });
  });

  app.post('/api/transfer/inspect', async (req, res) => {
    const url = String(req.body?.url || '').trim();
    const urlCheck = await isSafeExternalUrlAsync(url);
    if (!url || !urlCheck.ok) {
      res.status(400).json({ ok: false, msg: urlCheck.reason || '分享链接无效' });
      return;
    }
    const cloud =
      req.body?.cloud === 'aliyun' || /alipan\.com|aliyundrive\.com/i.test(url) ? 'aliyun' : '115';
    const pw = String(req.body?.pw || '').trim();
    const note = String(req.body?.note || '').trim();
    const result = await store.inspectManualShareReal({ cloud, url, pw, note });
    if (!result.ok) {
      res.status(422).json(result);
      return;
    }
    res.json(result);
  });

  app.post('/api/transfer', async (req, res) => {
    const url = String(req.body?.url || '').trim();
    const urlCheck = await isSafeExternalUrlAsync(url);
    if (!url || !urlCheck.ok) {
      res.status(400).json({ ok: false, msg: urlCheck.reason || '分享链接无效' });
      return;
    }
    const cloud: '115' | 'aliyun' =
      req.body?.cloud === 'aliyun' || /alipan\.com|aliyundrive\.com/i.test(url) ? 'aliyun' : '115';
    const pw = String(req.body?.pw || '').trim();
    const rawNote = String(req.body?.note || '').trim();
    const subId = Number(req.body?.sub_id || 0);
    let sub = store.subs.find((s) => s.id === subId);

    const rawReqTitle = String(req.body?.title || '').trim();
    const isPlaceholderTitle =
      !rawReqTitle ||
      /^(?:手动喂链转存|手动喂链接|手动转存|外部 API 转存任务)$/i.test(rawReqTitle) ||
      /^https?:\/\//i.test(rawReqTitle);

    let resolvedTmdbId = Number(req.body?.tmdb_id || sub?.tmdb_id || 0);
    let resolvedMediaType: 'movie' | 'tv' | undefined =
      req.body?.media_type === 'movie'
        ? 'movie'
        : req.body?.media_type === 'tv'
          ? 'tv'
          : sub?.media_type;
    let resolvedTitle = !isPlaceholderTitle ? rawReqTitle : sub?.official || sub?.title || '';
    let resolvedYear = String(req.body?.year || sub?.year || '').trim();
    let resolvedGenres: string[] | undefined =
      Array.isArray(req.body?.genres) && req.body.genres.length > 0 ? req.body.genres : sub?.genres;
    let resolvedRegion: MediaRegion | undefined =
      (req.body?.region as MediaRegion | undefined) || sub?.region;
    let resolvedPoster = String(req.body?.poster || sub?.poster || '').trim();
    let resolvedOverview = String(req.body?.overview || sub?.overview || '').trim();
    const autoSubscribe = Boolean(req.body?.auto_subscribe);
    const bundleMode = String(req.body?.bundle_mode || '').trim(); // 'split_pending' | 'archive_all' | ''

    // Full-pipeline safeguard: when not bound to a subscription and lacking a real TMDB-identified title
    // (or when explicitly handling a multi-work bundle), ALWAYS inspect the share contents & resolve TMDB first.
    const needsAutoInspect =
      (!sub && (!resolvedTmdbId || !resolvedTitle)) ||
      bundleMode === 'split_pending' ||
      bundleMode === 'archive_all';

    if (needsAutoInspect) {
      const inspected = await store.inspectManualShareReal({
        cloud,
        url,
        pw,
        note: rawNote,
      });
      if (!inspected.ok) {
        res.status(422).json({
          ok: false,
          needsManualTmdb: true,
          msg: `未能读取分享目录以执行全流程识别（${inspected.msg}），已阻止直接以「手动喂链」裸存；请检查链接/提取码或先绑定订阅`,
        });
        return;
      }

      // Multi-work bundle (e.g. 14 One Piece theatrical movies in one Aliyun share!)
      if (inspected.isMultiWorkBundle && inspected.works.length >= 2) {
        if (bundleMode === 'archive_all') {
          const matchedWorks = inspected.works.filter((w) => w.tmdbId && w.tmdbId > 0);
          const unmatchedWorks = inspected.works.filter((w) => !w.tmdbId || w.tmdbId <= 0);
          let archivedCount = 0;
          let failedCount = 0;
          const details: string[] = [];

          await runWith115Priority('high', async () => {
            for (const work of matchedWorks) {
              let workSub =
                (work.matchedSubId ? store.subs.find((s) => s.id === work.matchedSubId) : undefined) ||
                store.subs.find((s) => s.tmdb_id === work.tmdbId && s.media_type === work.mediaType);
              if (!workSub && autoSubscribe && work.tmdbId) {
                workSub = store.addSubscription({
                  tmdb_id: work.tmdbId,
                  media_type: work.mediaType,
                  title: work.tmdbTitle || work.cleanedTitle,
                  year: work.tmdbYear || work.year,
                  poster: work.tmdbPoster || '',
                  overview: work.tmdbOverview || '',
                  genres: work.tmdbGenres,
                  region: work.tmdbRegion,
                });
                await store.enrichSubscriptionMetadata(workSub);
              }
              const r = await store.executeTransferReal({
                subId: workSub?.id || 0,
                tmdbId: work.tmdbId,
                mediaType: work.mediaType,
                subTitle: work.tmdbTitle || work.cleanedTitle,
                year: work.tmdbYear || work.year,
                genres: work.tmdbGenres || workSub?.genres,
                region: work.tmdbRegion || workSub?.region,
                cloud,
                url,
                pw,
                note: `${work.rawFolderName}（来自手动喂链合集：${inspected.shareTitle || rawNote || url}）`,
                score: 0.96,
                prelistedAliFiles: cloud === 'aliyun' ? work.stagingFiles : undefined,
                targetFolderHint: work.rawFolderName,
              });
              if (r.ok) {
                archivedCount += 1;
                details.push(`《${work.tmdbTitle || work.cleanedTitle}》✓`);
              } else {
                failedCount += 1;
                details.push(`《${work.tmdbTitle || work.cleanedTitle}》✗(${r.msg})`);
              }
            }
          });

          // Any unmatched works inside the bundle go safely to Pending for human TMDB selection
          let pendingCount = 0;
          if (unmatchedWorks.length > 0) {
            pendingCount = await store.handleDiscoveredCompanionSeries(
              unmatchedWorks.map((w) => ({
                rawFolderName: w.rawFolderName,
                cleanedTitle: w.cleanedTitle,
                year: w.year || undefined,
                mediaTypeGuess: w.mediaType,
                fileCount: w.fileCount,
                relationReason: `手动喂链合集「${inspected.shareTitle || rawNote}」中未自动锁定 TMDB 的作品`,
                sourceSubId: 0,
                sourceSubTitle: inspected.shareTitle || '手动喂链合集',
                cloud,
                shareUrl: url,
                sharePw: pw,
                fromStaging: false,
                stagingFiles: w.stagingFiles,
              }))
            );
          }

          const msg = `合集全流程处理完成：共 ${inspected.works.length} 部作品，已按 TMDB 规范入库 ${archivedCount} 部${failedCount > 0 ? `，失败 ${failedCount} 部` : ''}${pendingCount > 0 ? `，另有 ${pendingCount} 部未匹配 TMDB 已送入待确认` : ''}`;
          res.json({
            ok: archivedCount > 0 || pendingCount > 0,
            bundleArchived: true,
            archivedCount,
            failedCount,
            pendingCount,
            details,
            msg,
          });
          return;
        }

        // Default safe path for unbound multi-work bundle: split every internal movie/show into TMDB-matched Pending entries!
        const splitCount = await store.handleDiscoveredCompanionSeries(
          inspected.works.map((w) => ({
            rawFolderName: w.rawFolderName,
            cleanedTitle: w.cleanedTitle,
            year: w.year || undefined,
            mediaTypeGuess: w.mediaType,
            fileCount: w.fileCount,
            relationReason: `来自手动喂链多作品合集「${inspected.shareTitle || rawNote || url}」`,
            sourceSubId: 0,
            sourceSubTitle: inspected.shareTitle || '手动喂链合集',
            cloud,
            shareUrl: url,
            sharePw: pw,
            fromStaging: false,
            stagingFiles: w.stagingFiles,
          }))
        );
        res.json({
          ok: true,
          splitBundle: true,
          splitCount,
          totalWorks: inspected.works.length,
          msg:
            splitCount > 0
              ? `检测到多作品合集「${inspected.shareTitle || '网盘分享'}」（共 ${inspected.works.length} 部），已自动按 TMDB 拆分 ${splitCount} 部独立作品进入「待确认」队列（含文件清单，确认即可走全流程入库）`
              : `检测到多作品合集「${inspected.shareTitle || '网盘分享'}」（共 ${inspected.works.length} 部），包内作品均已存在于订阅或待确认队列中`,
        });
        return;
      }

      // Single work detected inside share
      const primary = inspected.primaryWork || inspected.works[0];
      if (!primary || (!primary.tmdbId && !primary.matchedSubId)) {
        res.status(422).json({
          ok: false,
          needsManualTmdb: true,
          inspect: inspected,
          msg: `已扫描到 ${inspected.totalVideos} 个视频（片名线索：${primary?.cleanedTitle || inspected.shareTitle || '未知'}），但未能自动锁定 TMDB 条目；请先在弹窗中手动选定 TMDB 影视作品或绑定订阅，严禁以「手动喂链」直接入库`,
        });
        return;
      }

      if (primary.matchedSubId) {
        sub = store.subs.find((s) => s.id === primary.matchedSubId);
      }
      resolvedTmdbId = primary.tmdbId || sub?.tmdb_id || 0;
      resolvedMediaType = primary.mediaType || sub?.media_type || 'tv';
      resolvedTitle = primary.tmdbTitle || sub?.official || sub?.title || primary.cleanedTitle;
      resolvedYear = primary.tmdbYear || sub?.year || primary.year || '';
      resolvedGenres = primary.tmdbGenres?.length ? primary.tmdbGenres : sub?.genres;
      resolvedRegion = primary.tmdbRegion || sub?.region;
      resolvedPoster = primary.tmdbPoster || sub?.poster || '';
      resolvedOverview = primary.tmdbOverview || sub?.overview || '';
    }

    // Final hard guard: never execute transfer with placeholder title
    if (!resolvedTitle || /^(?:手动喂链转存|手动喂链接|手动转存)$/i.test(resolvedTitle)) {
      res.status(422).json({
        ok: false,
        needsManualTmdb: true,
        msg: '缺少真实片名/TMDB 绑定信息，已阻止以「手动喂链转存」裸存；请先识别或手动选择对应的影视条目',
      });
      return;
    }

    // If user requested auto_subscribe or TMDB matched an unbound work, enrich/create subscription before full pipeline
    if (!sub && resolvedTmdbId > 0) {
      sub = store.subs.find(
        (s) => s.tmdb_id === resolvedTmdbId && s.media_type === (resolvedMediaType || 'tv')
      );
      if (!sub && autoSubscribe) {
        sub = store.addSubscription({
          tmdb_id: resolvedTmdbId,
          media_type: resolvedMediaType || 'tv',
          title: resolvedTitle,
          year: resolvedYear,
          poster: resolvedPoster,
          overview: resolvedOverview,
          genres: resolvedGenres,
          region: resolvedRegion,
        });
        await store.enrichSubscriptionMetadata(sub);
      }
    }

    // Fetch full TMDB metadata (genres/region/season_map) when unbound so category & absolute episode mapping are 100% accurate
    if (!sub && resolvedTmdbId > 0 && resolvedTmdbId < 9000000 && store.secrets.tmdb_api_key.trim()) {
      const detail = await fetchTmdbDetail({
        base: store.cfg.tmdb_base,
        apiKey: store.secrets.tmdb_api_key,
        mediaType: resolvedMediaType || 'tv',
        tmdbId: resolvedTmdbId,
      });
      if (detail.ok && detail.item) {
        if (!resolvedTitle) resolvedTitle = detail.item.title;
        if (!resolvedYear) resolvedYear = detail.item.year;
        if ((!resolvedGenres || resolvedGenres.length === 0) && detail.item.genres.length > 0) {
          resolvedGenres = detail.item.genres;
        }
        if ((!resolvedRegion || resolvedRegion === '其他') && detail.item.region) {
          resolvedRegion = detail.item.region;
        }
      }
    }

    const result = await runWith115Priority('high', () =>
      store.executeTransferReal({
        subId: sub?.id || 0,
        tmdbId: resolvedTmdbId || sub?.tmdb_id || undefined,
        mediaType: resolvedMediaType || sub?.media_type,
        subTitle: resolvedTitle,
        year: resolvedYear,
        genres: resolvedGenres,
        region: resolvedRegion,
        cloud,
        url,
        pw,
        note: rawNote || `${resolvedTitle}${resolvedYear ? ` (${resolvedYear})` : ''} 手动喂链`,
        score: Number(req.body?.score || 0.96),
      })
    );
    if (!result.ok) {
      res.status(502).json({ ok: false, msg: result.msg });
      return;
    }
    res.json({ ok: true, msg: result.msg, record: result.record });
  });

  app.get('/api/pending', (req, res) => {
    sendJsonWithEtag(req, res, {
      items: store.getPendingWaitItems(),
      history: store.getPendingHistoryItems(150),
    });
  });

  app.post('/api/pending/inspect', async (req, res) => {
    const id = Number(req.body?.id || 0);
    if (!id) {
      res.status(400).json({ ok: false, msg: '缺少待确认条目 ID' });
      return;
    }
    const splitCompanions = Boolean(req.body?.splitCompanions);
    const result = await runWith115Priority('high', () =>
      store.inspectPendingItemReal(id, { splitCompanions, actor: 'user' })
    );
    if (!result.ok) {
      res.status(422).json(result);
      return;
    }
    res.json(result);
  });

  app.post('/api/pending/check', async (req, res) => {
    const id = Number(req.body?.id || 0) || undefined;
    const force = Boolean(req.body?.force);
    const autoPruneDead = req.body?.autoPruneDead !== false;
    const result = await store.checkPendingLinksReal({ id, force, autoPruneDead });
    res.json(result);
  });

  app.post('/api/pending/prune_dead', (_req, res) => {
    const result = store.pruneDeadPendingReal();
    res.json(result);
  });

  app.post('/api/pending/act', async (req, res) => {
    const id = Number(req.body?.id || 0);
    const act = String(req.body?.act || '');
    const item = store.pending.find((p) => p.id === id);
    if (!item) {
      res.status(404).json({ ok: false, msg: '待确认条目不存在' });
      return;
    }
    if (act === 'restore') {
      item.state = 'wait';
      item.reviewed_by = undefined;
      item.reviewed_at = undefined;
      item.ai_verdict = item.ai_verdict
        ? `${item.ai_verdict}（已人工恢复至待确认）`
        : '已从历史记录人工恢复至待确认';
      store.addLog('INFO', '待确认恢复', `已将历史条目 #${item.id}《${item.title}》恢复至待确认队列`);
      store.persist();
      res.json({
        ok: true,
        items: store.getPendingWaitItems(),
        history: store.getPendingHistoryItems(150),
        msg: `已将《${item.title}》恢复至待确认队列`,
      });
      return;
    }
    if (act === 'ignore') {
      item.state = 'ignored';
      item.reviewed_by = 'user';
      item.reviewed_at = Math.floor(Date.now() / 1000);
      store.addLog('INFO', '待确认忽略', `已忽略待确认条目 #${item.id}《${item.title}》`);
      store.persist();
      res.json({ ok: true, msg: `已忽略《${item.title}》` });
      return;
    }

    const PENDING_LINK_REUSE_SEC = 24 * 3600;
    const isDeadTransferError = (msg: string) =>
      /链接已失效|分享已取消|分享不存在|分享链接无效|已过期|已取消|提取码错误|访问码错误/.test(msg);

    await runWith115Priority('high', async () => {
      // Reuse recent live-check result (<= 24h) so background-verified pending items transfer immediately without redundant re-check
      if (!item.from_staging) {
        const now = Math.floor(Date.now() / 1000);
        if (item.link_status === 'dead') {
          item.state = 'ignored';
          item.reviewed_by = 'dead_link';
          item.reviewed_at = now;
          store.addLog('INFO', '待确认清理死链', `条目 #${item.id}《${item.title}》链接已失效，已自动剔除`);
          store.persist();
          res.status(410).json({
            ok: false,
            dead: true,
            pruned: true,
            msg: `该分享链接已失效并已自动剔除：${item.link_check_msg || '分享已取消或过期'}`,
          });
          return;
        }
        const canReuseVerifiedOk =
          item.link_status === 'ok' &&
          Boolean(item.link_checked_at) &&
          now - Number(item.link_checked_at || 0) < PENDING_LINK_REUSE_SEC;

        if (!canReuseVerifiedOk) {
          const chk = await verifyShareLinkAliveReal({
            url: item.url,
            pw: item.pw,
            cloud: item.cloud,
            cookie115: store.secrets.cookie115,
            pansouUrl: store.cfg.pansou_url,
          });
          item.link_status = chk.status;
          item.link_check_msg = chk.msg;
          item.link_checked_at = Math.floor(Date.now() / 1000);
          if (chk.status === 'dead') {
            item.state = 'ignored';
            item.reviewed_by = 'dead_link';
            item.reviewed_at = Math.floor(Date.now() / 1000);
            store.addLog(
              'INFO',
              '待确认清理死链',
              `条目 #${item.id}《${item.title}》转存前验活失效（${chk.msg}），已自动剔除`
            );
            store.persist();
            res.status(410).json({
              ok: false,
              dead: true,
              pruned: true,
              msg: `该分享链接已失效并已自动剔除：${chk.msg}`,
            });
            return;
          }
        }
      }

      const hasShareUrl = isValidCloudShareUrl(String(item.url || '').trim());

      const tryDirectStagingArchive = async (
        targetSub: Subscription,
        createdNewSub: boolean
      ): Promise<'handled' | 'fallback_to_share'> => {
        const stgRes = await store.archivePendingStagingItem115(item, targetSub);
        if (stgRes.ok) {
          item.state = 'done';
          item.reviewed_by = 'user';
          item.reviewed_at = Math.floor(Date.now() / 1000);
          store.persist();
          res.json({
            ok: true,
            msg: createdNewSub
              ? `已新增订阅《${targetSub.official || targetSub.title}》并完成归档：${stgRes.msg}`
              : stgRes.msg,
          });
          return 'handled';
        }
        if (stgRes.stagingMissing && hasShareUrl) {
          store.addLog(
            'INFO',
            '待确认回退分享转存',
            `《${targetSub.official || targetSub.title}》暂存文件未命中（${stgRes.msg}），自动回退至原分享链接转存`
          );
          return 'fallback_to_share';
        }
        store.persist();
        res.status(502).json({
          ok: false,
          msg: createdNewSub
            ? `已新增订阅《${targetSub.official || targetSub.title}》，但暂存归档未完成（已保留待确认条以便重试）：${stgRes.msg}`
            : stgRes.msg,
        });
        return 'handled';
      };

      const aliCompanionMatch = item.note.match(/【同系列发现】([^（(]+)/);
      const aliTargetFolderHint =
        item.cloud === 'aliyun' && aliCompanionMatch?.[1] ? aliCompanionMatch[1].trim() : undefined;
      const prelistedAliFiles =
        item.cloud === 'aliyun' &&
        item.staging_files &&
        item.staging_files.length > 0 &&
        item.staging_files.length < 300
          ? item.staging_files
          : undefined;

      if (act === 'sub') {
        const sourceSubHints = [item.source_sub_title || ''].filter(Boolean);
        if (item.source_sub_title) {
          const srcSub = store.subs.find(
            (s) => s.official === item.source_sub_title || s.title === item.source_sub_title
          );
          if (srcSub?.alias) {
            for (const p of srcSub.alias.split(/[,，/｜|;\n]+/)) {
              if (p.trim()) sourceSubHints.push(p.trim());
            }
          }
        }

        // If this pending item was created without a TMDB match, retry resolving a real TMDB entry before subscribing
        if (!item.tmdb_id && store.secrets.tmdb_api_key.trim()) {
          const customRules = parseWordsReplaceText(store.wordsReplaceText).rows;
          const queryPlan = buildCompanionTmdbQueries({
            cleanedTitle: item.title,
            sourceSubTitle: item.source_sub_title || '',
            sourceAliases: sourceSubHints,
            year: item.year,
          });
          const searchKind = item.media_type === 'movie' ? 'movie' : 'multi';
          let bestHit: {
            tmdb_id: number;
            title: string;
            original_title?: string;
            year: string;
            poster: string;
            media_type: 'movie' | 'tv';
          } | null = null;
          let bestSim = 0;
          for (const qObj of queryPlan.queries) {
            let sr = await searchTmdb({
              base: store.cfg.tmdb_base,
              apiKey: store.secrets.tmdb_api_key,
              kw: qObj.kw,
              kind: searchKind,
              year: qObj.year,
            });
            if ((!sr.ok || sr.items.length === 0) && qObj.year) {
              sr = await searchTmdb({
                base: store.cfg.tmdb_base,
                apiKey: store.secrets.tmdb_api_key,
                kw: qObj.kw,
                kind: searchKind,
              });
            }
            if (sr.ok && sr.items.length > 0) {
              for (const candHit of sr.items.slice(0, 8)) {
                const sim = scoreCompanionTmdbCandidate({
                  cleanedTitle: item.title,
                  year: item.year,
                  sourceSubTitle: item.source_sub_title || '',
                  plan: queryPlan,
                  candidate: candHit,
                  customRules,
                });
                if (sim > bestSim) {
                  bestSim = sim;
                  bestHit = candHit;
                }
              }
            }
            if (bestHit && bestSim >= 0.85) break;
          }
          if (bestHit && bestSim >= 0.58) {
            item.tmdb_id = bestHit.tmdb_id;
            item.title = bestHit.title;
            item.year = bestHit.year || item.year;
            item.poster = bestHit.poster || item.poster;
            item.media_type = bestHit.media_type;
          }
        }

        // Prevent creating bogus synthetic 700000+ subscriptions for unmatched movie collection folders
        if (!item.tmdb_id) {
          const stagedVideoCount = item.staging_files
            ? item.staging_files.filter((f) => !f.isSubtitle).length
            : 0;
          const noteCountMatch = item.note.match(/共\s*(\d+)\s*个视频/);
          const notedVideoCount = noteCountMatch ? parseInt(noteCountMatch[1], 10) : 0;
          const isGenericCollectionTitle =
            isGenericCompanionContainerFolder(item.title, sourceSubHints) ||
            (/(?:剧场版|大电影|电影合集|剧场合集)/i.test(item.title) && !/[:：]/.test(item.title));
          if (
            isGenericCollectionTitle ||
            (item.media_type === 'movie' && Math.max(stagedVideoCount, notedVideoCount) >= 3)
          ) {
            res.status(400).json({
              ok: false,
              msg: `「${item.title}」未匹配到真实 TMDB 作品且疑似多片合集目录，已拦截以防创建无效订阅；请忽略该条目或前往搜索页手动订阅具体影片`,
            });
            return;
          }
        }

        const sub = store.addSubscription({
          tmdb_id: item.tmdb_id || 700000 + item.id,
          media_type: item.media_type,
          title: item.title,
          year: item.year,
          poster: item.poster,
        });
        await store.enrichSubscriptionMetadata(sub);
        item.sub_id = sub.id;

        if (item.from_staging && store.secrets.cookie115.trim()) {
          const outcome = await tryDirectStagingArchive(sub, true);
          if (outcome === 'handled') return;
        }

        const result = await store.executeTransferReal({
          subId: sub.id,
          tmdbId: sub.tmdb_id,
          mediaType: sub.media_type,
          subTitle: sub.official || sub.title,
          year: sub.year,
          genres: sub.genres,
          region: sub.region,
          cloud: item.cloud,
          url: item.url,
          pw: item.pw,
          note: item.note,
          score: item.score,
          prelistedAliFiles,
          targetFolderHint: aliTargetFolderHint,
        });
        if (!result.ok) {
          if (isDeadTransferError(result.msg || '')) {
            item.link_status = 'dead';
            item.link_check_msg = result.msg;
            item.link_checked_at = Math.floor(Date.now() / 1000);
            item.state = 'ignored';
            item.reviewed_by = 'dead_link';
            item.reviewed_at = Math.floor(Date.now() / 1000);
            store.persist();
            res.status(410).json({
              ok: false,
              dead: true,
              pruned: true,
              msg: `已新增订阅，但该分享链接已失效并已自动剔除：${result.msg}`,
            });
            return;
          }
          res.status(502).json({ ok: false, msg: result.msg });
          return;
        }
        item.state = 'done';
        item.reviewed_by = 'user';
        item.reviewed_at = Math.floor(Date.now() / 1000);
        store.persist();
        res.json({
          ok: true,
          msg: `已订阅《${sub.official || sub.title}》并完成归档：${result.record?.archive_path || ''}`,
        });
        return;
      }

      const sub = store.subs.find((s) => s.id === item.sub_id);
      if (item.from_staging && sub && store.secrets.cookie115.trim()) {
        const outcome = await tryDirectStagingArchive(sub, false);
        if (outcome === 'handled') return;
      }

      const result = await store.executeTransferReal({
        subId: item.sub_id || 0,
        tmdbId: item.tmdb_id || sub?.tmdb_id,
        mediaType: item.media_type,
        subTitle: item.title,
        year: item.year,
        genres: sub?.genres,
        region: sub?.region,
        cloud: item.cloud,
        url: item.url,
        pw: item.pw,
        note: item.note,
        score: item.score,
        prelistedAliFiles,
        targetFolderHint: aliTargetFolderHint,
      });
      if (!result.ok) {
        if (isDeadTransferError(result.msg || '')) {
          item.link_status = 'dead';
          item.link_check_msg = result.msg;
          item.link_checked_at = Math.floor(Date.now() / 1000);
          item.state = 'ignored';
          item.reviewed_by = 'dead_link';
          item.reviewed_at = Math.floor(Date.now() / 1000);
          store.persist();
          res.status(410).json({
            ok: false,
            dead: true,
            pruned: true,
            msg: `该分享链接已失效并已自动剔除：${result.msg}`,
          });
          return;
        }
        res.status(502).json({ ok: false, msg: result.msg });
        return;
      }
      item.state = 'done';
      item.reviewed_by = 'user';
      item.reviewed_at = Math.floor(Date.now() / 1000);
      store.persist();
      res.json({ ok: true, msg: result.msg });
    });
  });

  app.get('/api/suspect', (req, res) => {
    sendJsonWithEtag(req, res, { items: store.getEnrichedSuspects() });
  });

  app.post('/api/suspect/clear', (req, res) => {
    const id = Number(req.body?.id || 0);
    const idx = store.suspects.findIndex((s) => s.id === id || s.sub_id === id);
    if (idx === -1) {
      res.status(404).json({ ok: false, msg: '未找到对应疑似误判记录' });
      return;
    }
    const [removed] = store.suspects.splice(idx, 1);
    store.addLog('INFO', '疑似误判清除', `已清除《${removed.title}》的连续跳过/未命中标记，下轮将正常重试`);
    store.persist();
    res.json({ ok: true, msg: '标记已清除' });
  });

  app.get('/api/found', (req, res) => {
    const lim = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
    const off = Math.max(0, Number(req.query.offset || 0));
    const sid = Number(req.query.sub_id || 0);
    const only = String(req.query.only || '');
    const kw = String(req.query.q || '').trim().toLowerCase();

    let rows = store.found.slice();
    if (sid) rows = rows.filter((r) => r.sub_id === sid);
    if (only === 'transferred') rows = rows.filter((r) => r.transferred);
    else if (only === 'failed') rows = rows.filter((r) => r.matched && !r.transferred);
    else if (only === 'skipped') rows = rows.filter((r) => !r.matched);
    if (kw) {
      rows = rows.filter(
        (r) =>
          r.note.toLowerCase().includes(kw) ||
          r.msg.toLowerCase().includes(kw) ||
          r.sub_title.toLowerCase().includes(kw)
      );
    }
    res.json({
      total: rows.length,
      items: rows.slice(off, off + lim),
    });
  });

  // =========================================================================
  // Emby Media Library Reader + Image Proxy + Auto Refresh + Ingest Records
  // =========================================================================
  app.get('/api/emby/image/:itemId', async (req, res) => {
    const itemId = String(req.params.itemId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(itemId)) {
      res.status(400).end();
      return;
    }
    const base = store.cfg.emby_url.trim().replace(/\/+$/, '');
    const key = store.secrets.emby_api_key.trim();
    if (!base || !key) {
      res.status(404).end();
      return;
    }
    const chk = validateServiceUrl(base, { allowLan: true });
    if (!chk.ok) {
      res.status(400).end();
      return;
    }
    const imgType = req.query.type === 'Backdrop' ? 'Backdrop' : 'Primary';
    const rawMaxWidth = Number(req.query.maxWidth || 420);
    const maxWidth = Number.isFinite(rawMaxWidth) ? Math.max(120, Math.min(1280, Math.round(rawMaxWidth))) : 420;
    const isFresh = req.query.fresh === '1';
    try {
      const imgRes = await fetch(
        `${base}/emby/Items/${encodeURIComponent(itemId)}/Images/${imgType}?maxWidth=${maxWidth}&quality=90&api_key=${encodeURIComponent(key)}`,
        { signal: AbortSignal.timeout(12000) }
      );
      if (!imgRes.ok) {
        res.status(404).end();
        return;
      }
      const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
      const buf = Buffer.from(await imgRes.arrayBuffer());
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', isFresh ? 'no-store' : 'public, max-age=3600');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  // Strictly allowlisted poster image proxy with persistent disk cache + ETag / 304
  app.get('/api/emby/poster-proxy', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    let rewrittenUrl = rawUrl;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.pathname.startsWith('/t/p/')) {
        const relPath = extractTmdbImageRelPathSafe(parsed.pathname);
        const sizeMatch = parsed.pathname.match(/^\/t\/p\/([A-Za-z0-9_]+)\//);
        if (relPath) {
          rewrittenUrl = buildTmdbImageUrl(sizeMatch?.[1] || 'w342', relPath);
        }
      }
    } catch {
      res.status(400).end();
      return;
    }

    const rawPreset = String(req.query.preset || 'thumb').trim().toLowerCase();
    const preset: 'thumb' | 'poster' | 'backdrop' =
      rawPreset === 'backdrop' ? 'backdrop' : rawPreset === 'poster' ? 'poster' : 'thumb';

    await serveOptimizedPosterResponse({
      rawUrl: rewrittenUrl,
      preset,
      deliveryMode: 'proxy_cache',
      allow302: false,
      req,
      res,
    });
  });

  app.get('/api/poster-cache/stats', (_req, res) => {
    res.json({ ok: true, stats: getPosterCacheStats() });
  });

  app.post('/api/poster-cache/clear', (_req, res) => {
    const cleared = clearPosterCache();
    store.addLog(
      'INFO',
      '海报缓存',
      `已清空本地海报磁盘缓存（共释放 ${cleared.removedFiles} 张，${Math.round((cleared.freedBytes / 1024 / 1024) * 10) / 10} MB）`
    );
    store.persist();
    res.json({ ok: true, ...cleared, stats: getPosterCacheStats() });
  });

  app.get('/api/emby/covers/views', async (req, res) => {
    const rawSort = String(req.query.sort || 'random');
    const sortBy: 'random' | 'latest' | 'rating' =
      rawSort === 'latest' || rawSort === 'rating' ? rawSort : 'random';
    const savedRecipes = store.db.getKv<Record<string, unknown>>('emby_cover_recipes') || {};

    const hasEmby = Boolean(store.cfg.emby_url.trim() && store.secrets.emby_api_key.trim());
    if (hasEmby) {
      const real = await fetchEmbyViewsWithPostersReal({
        embyUrl: store.cfg.emby_url,
        apiKey: store.secrets.emby_api_key,
        sortBy,
      });
      if (real.ok && real.views.length > 0) {
        res.json({
          ok: true,
          connected: true,
          views: real.views,
          recipes: savedRecipes,
          msg: `已从 Emby 读取 ${real.views.length} 个媒体库`,
        });
        return;
      }
    }

    // Fallback preview libraries built from local CloudSub library / subscriptions / rankings so users can design & download immediately
    const configuredImgBase = getTmdbNetworkConfig().imageBase;
    const toCanvasSafePoster = (url: string) => {
      if (!url) return '';
      if (url.startsWith('/')) return url;
      if (url.startsWith('https://image.tmdb.org/t/p/') || url.startsWith(`${configuredImgBase}/t/p/`)) {
        return `/api/emby/poster-proxy?url=${encodeURIComponent(url)}`;
      }
      return '';
    };

    const categories: Array<{ id: string; name: string; collectionType: string; cat: string }> = [
      { id: 'demo_movies', name: store.cfg.category_dirs.movie || '电影', collectionType: 'movies', cat: '电影' },
      { id: 'demo_tv', name: store.cfg.category_dirs.tv || '剧集', collectionType: 'tvshows', cat: '剧集' },
      { id: 'demo_anime', name: store.cfg.category_dirs.anime || '动漫', collectionType: 'tvshows', cat: '动漫' },
      { id: 'demo_doc', name: store.cfg.category_dirs.documentary || '纪录片', collectionType: 'movies', cat: '纪录片' },
    ];

    const fallbackViews = categories.map((c) => {
      const pool: Array<{ id: string; title: string; year: string; posterUrl: string }> = [];
      const seen = new Set<string>();
      for (const item of store.library) {
        if (item.category !== c.cat) continue;
        const safeUrl = toCanvasSafePoster(item.poster);
        if (!safeUrl || seen.has(item.id)) continue;
        seen.add(item.id);
        pool.push({ id: item.id, title: item.title, year: item.year, posterUrl: safeUrl });
      }
      for (const sub of store.subs) {
        const subCat =
          sub.category_override ||
          (sub.genres.includes('Documentary')
            ? '纪录片'
            : sub.genres.includes('Animation')
              ? '动漫'
              : sub.media_type === 'movie'
                ? '电影'
                : '剧集');
        if (subCat !== c.cat) continue;
        const safeUrl = toCanvasSafePoster(sub.poster);
        const key = `sub_${sub.tmdb_id}`;
        if (!safeUrl || seen.has(key)) continue;
        seen.add(key);
        pool.push({ id: key, title: sub.official || sub.title, year: sub.year, posterUrl: safeUrl });
      }
      for (const rk of store.rankings) {
        const rkCat =
          rk.genres.includes('Documentary')
            ? '纪录片'
            : rk.genres.includes('Animation')
              ? '动漫'
              : rk.media_type === 'movie'
                ? '电影'
                : '剧集';
        if (rkCat !== c.cat) continue;
        const safeUrl = toCanvasSafePoster(rk.poster);
        const key = `rk_${rk.tmdb_id}`;
        if (!safeUrl || seen.has(key)) continue;
        seen.add(key);
        pool.push({ id: key, title: rk.title, year: rk.year, posterUrl: safeUrl });
      }
      if (pool.length < 6) {
        for (const rk of store.rankings) {
          const safeUrl = toCanvasSafePoster(rk.poster);
          const key = `rk_any_${rk.tmdb_id}`;
          if (!safeUrl || seen.has(key)) continue;
          seen.add(key);
          pool.push({ id: key, title: rk.title, year: rk.year, posterUrl: safeUrl });
          if (pool.length >= 10) break;
        }
      }

      const libCount = store.library.filter((x) => x.category === c.cat).length;
      return {
        id: c.id,
        name: c.name,
        collectionType: c.collectionType,
        itemCount: libCount || pool.length,
        currentCoverUrl: '',
        posters: pool.slice(0, 12),
        isDemo: true,
      };
    });

    res.json({
      ok: true,
      connected: false,
      views: fallbackViews,
      recipes: savedRecipes,
      msg: hasEmby
        ? '暂时未能连上 Emby（已切换为本地片库/榜单海报预览模式，配置就绪后可直接一键推送）'
        : '尚未配置 Emby 连接（当前为本地预览模式，可自由拼接设计并下载 PNG，配置 Emby 后可一键推送）',
    });
  });

  app.post('/api/emby/covers/recipes', (req, res) => {
    const body = (req.body || {}) as {
      libraryId?: string;
      recipe?: Record<string, unknown>;
      recipes?: Record<string, Record<string, unknown>>;
    };
    const existing = store.db.getKv<Record<string, unknown>>('emby_cover_recipes') || {};
    if (body.recipes && typeof body.recipes === 'object') {
      const merged = { ...existing, ...body.recipes };
      store.db.setKv('emby_cover_recipes', merged);
      res.json({ ok: true, count: Object.keys(merged).length, msg: '已保存全部媒体库封面配方' });
      return;
    }
    const libId = String(body.libraryId || '').trim();
    if (!libId || !body.recipe || typeof body.recipe !== 'object') {
      res.status(400).json({ ok: false, msg: '缺少 libraryId 或 recipe 参数' });
      return;
    }
    existing[libId] = body.recipe;
    store.db.setKv('emby_cover_recipes', existing);
    res.json({ ok: true, msg: '封面拼接方案已持久化保存到本地数据库' });
  });

  app.post('/api/emby/covers/upload', async (req, res) => {
    const body = (req.body || {}) as {
      libraryId?: string;
      libraryName?: string;
      imageBase64?: string;
      mimeType?: string;
    };
    const libId = String(body.libraryId || '').trim();
    const libName = String(body.libraryName || libId).trim();
    const imageBase64 = String(body.imageBase64 || '').trim();
    if (!libId || libId.startsWith('demo_')) {
      res.status(400).json({ ok: false, msg: '当前为预览媒体库，请先在「系统设置」配置 Emby 并刷新真实媒体库后再推送' });
      return;
    }
    if (!imageBase64) {
      res.status(400).json({ ok: false, msg: '缺少封面图像数据' });
      return;
    }
    const result = await uploadEmbyLibraryCoverReal({
      embyUrl: store.cfg.emby_url,
      apiKey: store.secrets.emby_api_key,
      libraryId: libId,
      imageBase64,
      mimeType: body.mimeType,
    });
    store.addLog(
      result.ok ? 'INFO' : 'WARN',
      'Emby封面工坊',
      result.ok ? `已为媒体库「${libName}」上传全新自定义封面` : `媒体库「${libName}」封面上传失败：${result.msg}`
    );
    store.persist();
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/emby/covers/auto-run', async (req, res) => {
    const body = (req.body || {}) as {
      targetLibraryIds?: unknown;
      sort?: unknown;
    };
    const targetLibraryIds = Array.isArray(body.targetLibraryIds)
      ? body.targetLibraryIds
          .map((x) => String(x || '').trim())
          .filter((x) => /^[A-Za-z0-9_-]{1,64}$/.test(x))
      : undefined;
    const sortOverride =
      body.sort === 'random' || body.sort === 'latest' || body.sort === 'rating'
        ? body.sort
        : undefined;
    const result = await store.runAutoCoverUpdateReal({ targetLibraryIds, sortOverride });
    res.status(result.ok || result.updated > 0 ? 200 : 400).json(result);
  });

  app.get('/api/emby/library', (req, res) => {
    const category = String(req.query.category || 'all');
    const quality = String(req.query.quality || 'all');
    const kw = String(req.query.q || '').trim().toLowerCase();

    const visibleLibrary = store.getVisibleLibraryItems();
    let items = visibleLibrary.slice();
    if (category !== 'all') {
      items = items.filter((item) => item.category === category);
    }
    if (quality === '4k') {
      items = items.filter((item) => /4K|2160/i.test(item.quality));
    } else if (quality === 'dv') {
      items = items.filter((item) => /Dolby|DV|HDR/i.test(item.quality));
    } else if (quality === '1080p') {
      items = items.filter((item) => /1080/i.test(item.quality));
    }
    if (kw) {
      items = items.filter((item) => {
        const hay = `${item.title} ${item.year} ${item.tmdb_id} ${item.category} ${item.sub_category} ${item.library_path}`.toLowerCase();
        return hay.includes(kw);
      });
    }

    const counts: Record<string, number> = {
      all: visibleLibrary.length,
      电影: 0,
      剧集: 0,
      动漫: 0,
      纪录片: 0,
    };
    for (const item of visibleLibrary) {
      counts[item.category] = (counts[item.category] || 0) + 1;
    }

    const standaloneSummary =
      store.cfg.emby_server_mode === 'pure_standalone' ? store.getStandaloneStatusSummary() : null;

    res.json({
      items,
      counts,
      total_files: visibleLibrary.reduce((acc, item) => acc + item.file_count, 0),
      emby_url: store.cfg.emby_url,
      emby_server_mode: store.cfg.emby_server_mode,
      enrich_job: standaloneSummary?.enrichJob || null,
      scan_report: standaloneSummary?.scanReport || null,
      dynamic_views: standaloneSummary?.dynamicViews || [],
    });
  });

  app.get('/api/emby/library/files', (req, res) => {
    const id = String(req.query.id || '').trim();
    if (!id) {
      res.status(400).json({ ok: false, msg: '缺少影片 id 参数' });
      return;
    }
    const detail = store.inspectLibraryItemFiles(id);
    if (!detail) {
      res.status(404).json({ ok: false, msg: '未找到对应的媒体库条目' });
      return;
    }
    res.json(detail);
  });

  app.post('/api/emby/library/delete', async (req, res) => {
    const body = (req.body || {}) as {
      itemIds?: unknown;
      fids?: unknown;
      strmRelPaths?: unknown;
      deleteCloud?: unknown;
      deleteStrm?: unknown;
      removeRecord?: unknown;
      triggerEmbyRefresh?: unknown;
    };
    const itemIds = Array.isArray(body.itemIds)
      ? body.itemIds.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 200)
      : [];
    const fids = Array.isArray(body.fids)
      ? body.fids.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 500)
      : undefined;
    const strmRelPaths = Array.isArray(body.strmRelPaths)
      ? body.strmRelPaths.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 500)
      : undefined;

    const result = await store.deleteLibraryResourcesReal({
      itemIds,
      fids,
      strmRelPaths,
      deleteCloud: Boolean(body.deleteCloud),
      deleteStrm: Boolean(body.deleteStrm),
      removeRecord: Boolean(body.removeRecord),
      triggerEmbyRefresh: body.triggerEmbyRefresh !== false,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/emby/library/regenerate-strm', async (req, res) => {
    const body = (req.body || {}) as {
      itemIds?: unknown;
      triggerEmbyRefresh?: unknown;
    };
    const itemIds = Array.isArray(body.itemIds)
      ? body.itemIds.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 100)
      : [];
    const result = await store.regenerateLibraryItemStrmReal(
      itemIds,
      body.triggerEmbyRefresh !== false
    );
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/ingested', (req, res) => {
    sendJsonWithEtag(req, res, {
      items: store.ingested,
      library_titles: store.library.length,
      library_count: store.getLibraryFileTotal(),
    });
  });

  app.post('/api/ingested/delete', (req, res) => {
    const body = (req.body || {}) as { ids?: unknown; clearAll?: unknown };
    if (body.clearAll === true) {
      const out = store.deleteIngestedRecords();
      res.json({ ok: true, ...out, msg: `已清空 ${out.removed} 条入库记录` });
      return;
    }
    const ids = Array.isArray(body.ids)
      ? body.ids.map((x) => Number(x)).filter((n) => Number.isFinite(n))
      : [];
    if (ids.length === 0) {
      res.status(400).json({ ok: false, msg: '请选择需要删除的入库记录' });
      return;
    }
    const out = store.deleteIngestedRecords(ids);
    res.json({ ok: true, ...out, msg: `已删除 ${out.removed} 条入库记录` });
  });

  app.post('/api/lib/sync', async (_req, res) => {
    const result = await store.syncEmbyLibraryReal();
    res.json({ ok: true, titles: result.items, count: result.files, live: result.live, msg: result.msg });
  });

  app.post('/api/emby/refresh', async (_req, res) => {
    let refreshMsg = '';
    if (store.cfg.emby_url.trim() && store.secrets.emby_api_key.trim()) {
      const ref = await triggerEmbyRefreshReal({
        embyUrl: store.cfg.emby_url,
        apiKey: store.secrets.emby_api_key,
      });
      refreshMsg = ref.msg;
      store.addLog(ref.ok ? 'INFO' : 'WARN', 'Emby主动刷新', ref.msg);
    } else {
      refreshMsg = '未配置 Emby 地址或 API Key，仅执行本地索引对账';
      store.addLog('INFO', 'Emby主动刷新', refreshMsg);
    }
    const result = await store.syncEmbyLibraryReal();
    res.json({
      ok: true,
      msg: `${refreshMsg}；${result.msg}`,
      titles: result.items,
      count: result.files,
      live: result.live,
    });
  });

  // =========================================================================
  // Built-in 115 ProAPI Original-Quality 302 Accelerator + Emby 302 Proxy
  // Primary: proapi.115.com/app/chrome/downurl (M115 RSA+XOR) + client UA passthrough -> HTTP 302 (zero bandwidth)
  // Fallback: /files/download (small files) -> /files/video HLS proxy
  // =========================================================================
  const sendRawJson = (res: ServerResponse, statusCode: number, payload: unknown) => {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(payload));
  };

  const getRawProxyOriginPrefix = (req: IncomingMessage): string => {
    const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const proto = xfProto === 'https' ? 'https' : 'http';
    const xfHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const host = xfHost || String(req.headers.host || '').trim();
    if (host) return `${proto}://${host}`;
    return (store.cfg.strm_base_url || '').trim().replace(/\/+$/, '');
  };

  const waitForDrainOrClose = (res: ServerResponse): Promise<boolean> => {
    if (res.destroyed || res.writableEnded) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const cleanup = () => {
        res.off('drain', onDrain);
        res.off('close', onAbort);
        res.off('error', onAbort);
        res.off('finish', onAbort);
      };
      const onDrain = () => {
        cleanup();
        resolve(!res.destroyed && !res.writableEnded);
      };
      const onAbort = () => {
        cleanup();
        resolve(false);
      };
      res.once('drain', onDrain);
      res.once('close', onAbort);
      res.once('error', onAbort);
      res.once('finish', onAbort);
    });
  };

  const streamDirectUrlToClient = async (
    req: IncomingMessage,
    res: ServerResponse,
    targetUrl: string,
    ua: string,
    attachCookie: boolean
  ) => {
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const headers: Record<string, string> = {
        'User-Agent': ua,
        Referer: 'https://115.com/',
      };
      if (attachCookie) {
        headers.Cookie = store.secrets.cookie115;
      }
      if (typeof req.headers.range === 'string' && req.headers.range) {
        headers.Range = req.headers.range;
      }
      const upstream = await fetch(targetUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
        redirect: 'follow',
        signal: controller.signal,
      });
      res.statusCode = upstream.status;
      res.setHeader('Access-Control-Allow-Origin', '*');
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) {
        const val = upstream.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      if (req.method === 'HEAD' || !upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      try {
        while (true) {
          if (res.destroyed || res.writableEnded) break;
          const { done, value } = await reader.read();
          if (done) break;
          if (res.destroyed || res.writableEnded) break;
          if (!res.write(Buffer.from(value))) {
            const canContinue = await waitForDrainOrClose(res);
            if (!canContinue) break;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } catch {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.end();
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    }
  };

  const handleStrmPlay = async (req: IncomingMessage, res: ServerResponse) => {
    const urlObj = new URL(req.url || '/', 'http://localhost');
    const pc = String(urlObj.searchParams.get('pc') || '').trim();
    const sig = String(urlObj.searchParams.get('sign') || '').trim();
    const forceHls = urlObj.searchParams.get('hls') === '1';
    const forceProxy = urlObj.searchParams.get('proxy') === '1';

    if (!verifyPickCodeSig(pc, sig, store.secrets.strm_secret)) {
      sendRawJson(res, 403, { ok: false, error: 'STRM 播放签名无效或已失效' });
      return;
    }
    if (!store.secrets.cookie115.trim()) {
      sendRawJson(res, 503, { ok: false, error: '未登录 115 网盘，请先在系统设置完成 115 扫码登录' });
      return;
    }

    const clientUa = sanitizeClientUserAgent(
      typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : ''
    );
    let proError = '';

    // 1. Primary path: True original-quality 115 ProAPI (/app/chrome/downurl) with client UA passthrough
    //    In 302 mode (default), returns HTTP 302 straight to 115 CDN -> ZERO host video bandwidth!
    //    When proxy=1 is explicitly requested (WebPlayer direct fallback), stream same-origin with Range support.
    if (!forceHls) {
      const proInfo = await resolve115ProDirectUrlReal({
        cookie: store.secrets.cookie115,
        pickCode: pc,
        userAgent: clientUa,
        cacheMin: store.cfg.strm_cache_min,
      });

      if (proInfo.ok && proInfo.url && isSafeRedirectCdnUrl(proInfo.url)) {
        if (store.cfg.strm_redirect_mode === '302' && !forceProxy) {
          res.statusCode = 302;
          res.setHeader('Location', proInfo.url);
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('X-CloudSub-302', proInfo.cached ? '115-proapi-cache' : '115-proapi-live');
          res.end();
          return;
        }
        await streamDirectUrlToClient(req, res, proInfo.url, clientUa, false);
        return;
      }
      proError = proInfo.error || '';

      // 2. Fallback 1: Legacy /files/download (works for smaller files if ProAPI is temporarily unavailable)
      const directFallback = await resolve115DirectUrlReal({
        cookie: store.secrets.cookie115,
        pickCode: pc,
        userAgent: clientUa,
        cacheMin: store.cfg.strm_cache_min,
      });
      if (directFallback.ok && directFallback.url && isSafeRedirectCdnUrl(directFallback.url)) {
        if (store.cfg.strm_redirect_mode === '302' && !forceProxy) {
          res.statusCode = 302;
          res.setHeader('Location', directFallback.url);
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('X-CloudSub-302', '115-download-fallback');
          res.end();
          return;
        }
        await streamDirectUrlToClient(req, res, directFallback.url, clientUa, true);
        return;
      }
    }

    // 3. Fallback 2: 115 Online Play API (/files/video -> master m3u8 + authenticated HLS proxy)
    const videoInfo = await resolve115VideoPlayReal({
      cookie: store.secrets.cookie115,
      pickCode: pc,
      cacheMin: store.cfg.strm_cache_min,
    });

    if (videoInfo.ok && videoInfo.videoUrl) {
      if (req.method === 'HEAD') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-store');
        res.end();
        return;
      }
      try {
        const m3u8Resp = await fetch(videoInfo.videoUrl, {
          headers: {
            Cookie: store.secrets.cookie115,
            'User-Agent': UA_115_PLAY,
            Referer: 'https://115.com/',
            Accept: '*/*',
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(15000),
        });
        if (!m3u8Resp.ok) {
          sendRawJson(res, 502, {
            ok: false,
            error: `拉取 115 HLS 回退播放列表失败 (HTTP ${m3u8Resp.status})`,
          });
          return;
        }
        const m3u8Text = await m3u8Resp.text();
        if (!m3u8Text.includes('#EXTM3U')) {
          sendRawJson(res, 502, {
            ok: false,
            error: '115 回退播放接口未返回有效的 #EXTM3U 列表',
          });
          return;
        }
        const rewritten = rewrite115M3u8ToProxy({
          m3u8Text,
          baseUrl: m3u8Resp.url || videoInfo.videoUrl,
          proxyOriginPrefix: '',
          pickCode: pc,
          pickCodeSig: sig,
          secret: store.secrets.strm_secret,
        });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-store');
        res.end(rewritten);
        return;
      } catch (err) {
        sendRawJson(res, 502, {
          ok: false,
          error: `代理 115 HLS 回退流异常：${(err as Error).message}`,
        });
        return;
      }
    }

    sendRawJson(res, videoInfo.notTranscoded ? 503 : 502, {
      ok: false,
      error:
        proError ||
        videoInfo.error ||
        '无法解析 115 播放直链（请确认 115 登录有效且文件未被删除）',
    });
  };

  const handleStrmHls = async (req: IncomingMessage, res: ServerResponse) => {
    const urlObj = new URL(req.url || '/', 'http://localhost');
    const pc = String(urlObj.searchParams.get('pc') || '').trim();
    const sig = String(urlObj.searchParams.get('sign') || '').trim();
    const encodedUrl = String(urlObj.searchParams.get('u') || '').trim();
    const urlSig = String(urlObj.searchParams.get('us') || '').trim();

    if (!verifyPickCodeSig(pc, sig, store.secrets.strm_secret)) {
      sendRawJson(res, 403, { ok: false, error: 'STRM 播放签名无效' });
      return;
    }
    let targetUrl = '';
    try {
      targetUrl = Buffer.from(encodedUrl, 'base64url').toString('utf8');
    } catch {
      sendRawJson(res, 400, { ok: false, error: '无效的 HLS 分片参数' });
      return;
    }
    if (
      !isAllowed115HlsHost(targetUrl) ||
      !verifyHlsTargetUrl(pc, targetUrl, urlSig, store.secrets.strm_secret)
    ) {
      sendRawJson(res, 403, { ok: false, error: 'HLS 代理地址校验失败' });
      return;
    }

    const controller = new AbortController();
    res.on('close', () => controller.abort());

    try {
      const headers: Record<string, string> = {
        Cookie: store.secrets.cookie115,
        'User-Agent': UA_115_PLAY,
        Referer: 'https://115.com/',
        Accept: '*/*',
      };
      if (typeof req.headers.range === 'string' && req.headers.range) {
        headers.Range = req.headers.range;
      }
      const upstream = await fetch(targetUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
        redirect: 'follow',
        signal: controller.signal,
      });

      const contentType = String(upstream.headers.get('content-type') || '');
      const pathname = (() => {
        try {
          return new URL(upstream.url || targetUrl).pathname.toLowerCase();
        } catch {
          return '';
        }
      })();
      const isPlaylist =
        pathname.endsWith('.m3u8') || /mpegurl|m3u8/i.test(contentType);

      const sendRewrittenPlaylist = (rawText: string) => {
        const rewritten = rewrite115M3u8ToProxy({
          m3u8Text: rawText,
          baseUrl: upstream.url || targetUrl,
          proxyOriginPrefix: '',
          pickCode: pc,
          pickCodeSig: sig,
          secret: store.secrets.strm_secret,
        });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-store');
        res.end(rewritten);
      };

      if (isPlaylist) {
        if (!upstream.ok) {
          res.statusCode = upstream.status;
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.end();
          return;
        }
        if (req.method === 'HEAD') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.end();
          return;
        }
        const text = await upstream.text();
        sendRewrittenPlaylist(text);
        return;
      }

      if (req.method === 'HEAD' || !upstream.body) {
        res.statusCode = upstream.status;
        res.setHeader('Access-Control-Allow-Origin', '*');
        for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) {
          const val = upstream.headers.get(h);
          if (val) res.setHeader(h, val);
        }
        res.end();
        return;
      }

      const reader = upstream.body.getReader();
      const canSniffM3u8 =
        upstream.ok &&
        !/\.(ts|m4s|mp4|mkv|aac|mp3|key)$/i.test(pathname) &&
        !/^(video|audio|image)\//i.test(contentType);
      let firstChunk: Uint8Array | null = null;

      try {
        if (canSniffM3u8) {
          const first = await reader.read();
          if (!first.done && first.value) {
            firstChunk = first.value;
            const headText = Buffer.from(firstChunk.subarray(0, 64)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
            if (headText.startsWith('#EXTM3U')) {
              const chunks: Buffer[] = [Buffer.from(firstChunk)];
              let totalBytes = firstChunk.byteLength;
              while (totalBytes < 2 * 1024 * 1024) {
                const nxt = await reader.read();
                if (nxt.done || !nxt.value) break;
                chunks.push(Buffer.from(nxt.value));
                totalBytes += nxt.value.byteLength;
              }
              sendRewrittenPlaylist(Buffer.concat(chunks).toString('utf8'));
              return;
            }
          } else {
            res.statusCode = upstream.status;
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end();
            return;
          }
        }

        res.statusCode = upstream.status;
        res.setHeader('Access-Control-Allow-Origin', '*');
        for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) {
          const val = upstream.headers.get(h);
          if (val) res.setHeader(h, val);
        }

        if (firstChunk && !res.destroyed && !res.writableEnded) {
          if (!res.write(Buffer.from(firstChunk))) {
            const canContinue = await waitForDrainOrClose(res);
            if (!canContinue) return;
          }
        }

        while (true) {
          if (res.destroyed || res.writableEnded) break;
          const { done, value } = await reader.read();
          if (done) break;
          if (res.destroyed || res.writableEnded) break;
          if (!res.write(Buffer.from(value))) {
            const canContinue = await waitForDrainOrClose(res);
            if (!canContinue) break;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } catch {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.end();
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    }
  };

  const reconcileEmbyProxy = () =>
    embyProxyManager.reconcile({
      enable: Boolean(store.cfg.emby_proxy_enable),
      port: Number(store.cfg.emby_proxy_port || 8095),
      mainPort: PORT,
      getContext: () => ({
        serverMode: store.cfg.emby_server_mode === 'pure_standalone' ? 'pure_standalone' : 'proxy',
        posterDeliveryMode: store.cfg.poster_delivery_mode === 'proxy_cache' ? 'proxy_cache' : 'smart_302',
        standalone: {
          serverId: store.getStandaloneServerId(),
          serverName: store.cfg.emby_standalone_server_name || 'CloudSub Emby',
          username: store.cfg.emby_standalone_username || 'admin',
          passwordHash: store.secrets.emby_standalone_password_hash || '',
          envPasswordOverride: (process.env.CLOUDSUB_EMBY_PASSWORD || '').trim() || undefined,
          apiKey: store.secrets.emby_api_key || '',
          cookie115: store.secrets.cookie115,
          strmCacheMin: store.cfg.strm_cache_min,
          posterDeliveryMode: store.cfg.poster_delivery_mode === 'proxy_cache' ? 'proxy_cache' : 'smart_302',
          virtualLibsEnable: Boolean(store.cfg.instant_virtual_libs_enable),
          virtualSource: store.cfg.instant_virtual_source || 'douban',
          virtualLibs: normalizeVirtualViewKeys(store.cfg.instant_virtual_libs),
          virtualLibSize: Math.max(60, Math.min(300, Number(store.cfg.instant_virtual_lib_size || 200))),
          virtualRefreshHours: Math.max(1, Math.min(72, Number(store.cfg.instant_virtual_refresh_hours || 6))),
          tmdbBase: store.cfg.tmdb_base,
          tmdbApiKey: store.secrets.tmdb_api_key,
          fallbackRankings: store.rankings,
          getCloudTitles: () => store.getStandaloneCloudTitles(),
          saveCloudTitles: (titles) => store.saveStandaloneCloudTitles(titles),
          getWatchStates: () => store.getStandaloneWatchStates(),
          saveWatchState: (itemId, patch) => store.saveStandaloneWatchState(itemId, patch),
          getSessions: () => store.getStandaloneSessions(),
          saveSessions: (sessions) => store.saveStandaloneSessions(sessions),
          isSubscribed: (tmdbId, mediaType) =>
            store.subs.some((s) => s.tmdb_id === tmdbId && s.media_type === mediaType),
          getSubscriptionInfo: (tmdbId, mediaType) => {
            const found = store.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
            return { subscribed: Boolean(found), subSource: found?.sub_source };
          },
          onLog: (level, stage, msg) => store.addLog(level, stage, msg),
        },
        embyUrl: store.cfg.emby_url,
        embyApiKey: store.secrets.emby_api_key,
        cookie115: store.secrets.cookie115,
        strmRoot: store.cfg.strm_dir,
        strmCacheMin: store.cfg.strm_cache_min,
        strmRedirectMode: store.cfg.strm_redirect_mode,
        instantEnable: Boolean(store.cfg.instant_enable),
        virtualLibsEnable: Boolean(store.cfg.instant_virtual_libs_enable),
        virtualSource: store.cfg.instant_virtual_source || 'douban',
        virtualLibs: normalizeVirtualViewKeys(store.cfg.instant_virtual_libs),
        virtualLibSize: Math.max(60, Math.min(300, Number(store.cfg.instant_virtual_lib_size || 200))),
        virtualRefreshHours: Math.max(1, Math.min(72, Number(store.cfg.instant_virtual_refresh_hours || 6))),
        hideInLibrary: Boolean(store.cfg.instant_hide_in_library),
        unfavProtectManual: store.cfg.instant_unfav_protect_manual !== false,
        watchPromoteMin: Number(store.cfg.instant_watch_promote_min ?? 5),
        watchPromotePct: Number(store.cfg.instant_watch_promote_pct ?? 15),
        noSourceAutoSub: Boolean(store.cfg.instant_no_source_auto_sub),
        tmdbBase: store.cfg.tmdb_base,
        tmdbApiKey: store.secrets.tmdb_api_key,
        fallbackRankings: store.rankings,
        isSubscribed: (tmdbId, mediaType) =>
          store.subs.some((s) => s.tmdb_id === tmdbId && s.media_type === mediaType),
        getSubscriptionInfo: (tmdbId, mediaType) => {
          const found = store.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
          return { subscribed: Boolean(found), subSource: found?.sub_source };
        },
        isInLibrary: (tmdbId, mediaType) =>
          store.library.some((l) => l.tmdb_id === tmdbId && l.media_type === mediaType),
        onVirtualPlay: (parsed) =>
          store.resolveVirtualEmbyPlayReal({
            mediaType: parsed.mediaType,
            tmdbId: parsed.tmdbId,
            season: parsed.season,
            episode: parsed.episode,
          }),
        onVirtualProgress: (info) => store.handleVirtualEmbyProgressReal(info),
        onVirtualFavorite: (parsed, isFavorite) =>
          store.handleVirtualEmbyFavoriteReal({ parsed, isFavorite }),
        onLog: (level, stage, msg) => store.addLog(level, stage, msg),
        handleStrmPlay,
        handleStrmHls,
      }),
    });

  app.get('/api/strm/play', handleStrmPlay);
  app.head('/api/strm/play', handleStrmPlay);
  app.get('/api/strm/hls', handleStrmHls);
  app.head('/api/strm/hls', handleStrmHls);

  app.get('/api/emby-proxy/status', (_req, res) => {
    res.json({
      ok: true,
      status: embyProxyManager.getStatus(),
      standalone: store.getStandaloneStatusSummary(),
      poster_cache: getPosterCacheStats(),
    });
  });

  app.get('/api/emby/standalone/status', (_req, res) => {
    res.json({
      ok: true,
      mode: store.cfg.emby_server_mode,
      proxy_status: embyProxyManager.getStatus(),
      standalone: store.getStandaloneStatusSummary(),
    });
  });

  app.post('/api/emby/standalone/scan-115', async (req, res) => {
    const body = (req.body || {}) as { auto_enrich?: boolean };
    const r = await store.scanStandaloneCloudLibrary(
      typeof body.auto_enrich === 'boolean' ? { autoStartEnrich: body.auto_enrich } : undefined
    );
    res.json({
      ...r,
      standalone: store.getStandaloneStatusSummary(),
    });
  });

  app.post('/api/emby/standalone/enrich', async (req, res) => {
    const body = (req.body || {}) as {
      action?: 'start' | 'pause' | 'resume';
      force_all?: boolean;
    };
    const action = body.action || 'start';
    let job;
    if (action === 'pause') {
      job = store.pauseCloudEnrichBackground();
    } else if (action === 'resume') {
      job = store.resumeCloudEnrichBackground();
    } else {
      job = store.startCloudEnrichBackground({ forceAll: Boolean(body.force_all) });
    }
    res.json({
      ok: true,
      enrichJob: job,
      msg: job.lastSummary || '后台补刮任务状态已更新',
      standalone: store.getStandaloneStatusSummary(),
    });
  });

  app.get('/api/strm/nfo/status', (_req, res) => {
    res.json({
      ok: true,
      ...store.getStrmNfoSummary(),
    });
  });

  app.post('/api/strm/nfo/scrape-all', (req, res) => {
    const body = (req.body || {}) as {
      action?: 'start' | 'pause' | 'resume';
      scope?: 'episode_group_only' | 'all';
      force?: boolean;
    };
    const action = body.action || 'start';
    let job;
    if (action === 'pause') {
      job = store.pauseStrmNfoScrapeBackground();
    } else if (action === 'resume') {
      job = store.resumeStrmNfoScrapeBackground();
    } else {
      const scope =
        body.scope === 'all' || body.scope === 'episode_group_only'
          ? body.scope
          : store.cfg.strm_nfo_mode === 'all'
            ? 'all'
            : 'episode_group_only';
      job = store.startStrmNfoScrapeBackground({
        scope,
        force: typeof body.force === 'boolean' ? body.force : undefined,
      });
    }
    res.json({
      ok: true,
      job,
      msg: job.lastSummary || '本地 STRM 刮削任务已更新',
      summary: store.getStrmNfoSummary(),
    });
  });

  app.post('/api/strm/nfo/scrape-show', async (req, res) => {
    const body = (req.body || {}) as {
      sub_id?: number;
      tmdb_id?: number;
      media_type?: 'movie' | 'tv';
      title?: string;
      year?: string;
      rel_dir?: string;
      episode_group_id?: string;
      force?: boolean;
      refresh_emby?: boolean;
    };
    const r = await store.scrapeSingleStrmShowReal({
      subId: body.sub_id ? Number(body.sub_id) : undefined,
      tmdbId: body.tmdb_id ? Number(body.tmdb_id) : undefined,
      mediaType: body.media_type === 'movie' || body.media_type === 'tv' ? body.media_type : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      year: typeof body.year === 'string' ? body.year : undefined,
      relDir: typeof body.rel_dir === 'string' ? body.rel_dir : undefined,
      episodeGroupId: typeof body.episode_group_id === 'string' ? body.episode_group_id : undefined,
      force: body.force !== false,
      refreshEmby: body.refresh_emby !== false,
    });
    res.json(r);
  });

  app.get('/api/emby/standalone/sessions', (_req, res) => {
    res.json({
      ok: true,
      sessions: store.listStandaloneSessionsSafe(),
    });
  });

  app.post('/api/emby/standalone/sessions/revoke', (req, res) => {
    const sessionId = String((req.body as { session_id?: string })?.session_id || '').trim();
    const r = store.revokeStandaloneSession(sessionId);
    res.status(r.ok ? 200 : 404).json({
      ...r,
      sessions: store.listStandaloneSessionsSafe(),
    });
  });

  // ============================================================================
  // Web Cinema Direct Playback, Subtitle WebVTT Proxy & External Player Launcher
  // ============================================================================
  const buildExternalBaseOrigin = (req: express.Request): string => {
    const cfgPub = (store.cfg.public_url || '').trim().replace(/\/+$/, '');
    if (/^https?:\/\//i.test(cfgPub)) return cfgPub;
    const cfgStrm = (store.cfg.strm_base_url || '').trim().replace(/\/+$/, '');
    if (/^https?:\/\//i.test(cfgStrm) && !cfgStrm.includes('127.0.0.1')) return cfgStrm;
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`).split(',')[0].trim();
    return `${proto}://${host}`;
  };

  app.get('/api/web-play/context', async (req, res) => {
    const cloudId = String(req.query.cloud_id || '').trim();
    const embyItemId = String(req.query.emby_item_id || '').trim();
    const tmdbId = Number(req.query.tmdb_id || 0);
    const mediaType = String(req.query.media_type || '') === 'movie' ? 'movie' : String(req.query.media_type || '') === 'tv' ? 'tv' : '';
    const rawTitle = String(req.query.title || '').trim();
    const rawYear = String(req.query.year || '').trim();
    const normQuery = normalizeCompareTitle(rawTitle);

    const cloudTitles = store.getStandaloneCloudTitles();
    const watchStates = store.getStandaloneWatchStates();
    const secret = store.secrets.strm_secret;

    let matched = cloudId ? cloudTitles.find((t) => t.id === cloudId) : undefined;
    if (!matched && tmdbId > 0) {
      matched = cloudTitles.find(
        (t) => t.tmdbId === tmdbId && (!mediaType || t.mediaType === mediaType)
      );
    }
    if (!matched && normQuery) {
      matched = cloudTitles.find(
        (t) =>
          (!mediaType || t.mediaType === mediaType) &&
          (normalizeCompareTitle(t.title) === normQuery ||
            (t.aliases || []).some((a) => normalizeCompareTitle(a) === normQuery))
      );
    }

    const deliveryMode = store.cfg.poster_delivery_mode === 'proxy_cache' ? 'proxy_cache' : 'smart_302';
    const has115Cookie = Boolean(store.secrets.cookie115.trim());

    if (matched) {
      if (matched.mediaType === 'tv' && matched.tmdbId && store.secrets.tmdb_api_key.trim()) {
        const firstSeasons = Array.from(new Set(matched.episodes.map((e) => e.seasonNumber))).slice(0, 2);
        for (const sNum of firstSeasons) {
          await hydrateSeasonEpisodesOnDemand(
            matched,
            sNum,
            {
              tmdbBase: store.cfg.tmdb_base,
              tmdbApiKey: store.secrets.tmdb_api_key,
              saveCloudTitles: (next) => store.saveStandaloneCloudTitles(next),
            },
            cloudTitles
          );
        }
      }
      const episodes = matched.episodes.map((ep) => {
        const stateKey = matched!.mediaType === 'movie' ? matched!.id : ep.id;
        const st = watchStates[stateKey] || watchStates[ep.id];
        const positionSec = st ? Math.floor((st.positionTicks || 0) / 10_000_000) : 0;
        const runtimeSec =
          st && st.runtimeTicks > 0
            ? Math.floor(st.runtimeTicks / 10_000_000)
            : ep.durationSec && ep.durationSec > 0
              ? ep.durationSec
              : 0;
        const subs = (ep.subtitles || [])
          .filter((s) => s.ext !== 'sup' && s.ext !== 'sub')
          .map((s) => {
            const sig = signPickCode(s.pickCode, secret);
            return {
              pickCode: s.pickCode,
              fileName: s.fileName,
              ext: s.ext,
              language: s.language,
              title: s.title,
              vttUrl: `/api/web-play/subtitle?pc=${encodeURIComponent(s.pickCode)}&sign=${encodeURIComponent(sig)}&ext=${encodeURIComponent(s.ext)}`,
            };
          });
        const versions =
          ep.versions && ep.versions.length > 0
            ? ep.versions.map((v) => ({
                pickCode: v.pickCode,
                fileName: v.fileName,
                quality: v.quality,
                sizeBytes: v.sizeBytes,
              }))
            : [
                {
                  pickCode: ep.pickCode,
                  fileName: ep.fileName,
                  quality: ep.quality,
                  sizeBytes: ep.sizeBytes,
                },
              ];
        return {
          id: stateKey,
          pickCode: ep.pickCode,
          seasonNumber: ep.seasonNumber,
          episodeNumber: ep.episodeNumber,
          title: ep.title,
          overview: ep.overview,
          stillUrl: ep.stillPath ? wrapPosterForWebProxy(ep.stillPath, deliveryMode) : undefined,
          fileName: ep.fileName,
          quality: ep.quality,
          sizeBytes: ep.sizeBytes,
          positionSec,
          runtimeSec,
          played: Boolean(st?.played),
          subtitles: subs,
          versions,
        };
      });

      // Pick best episode to resume (most recently played unfinished, or first unplayed, or first)
      let resumeEp = episodes[0];
      let latestPlayedAt = 0;
      for (const ep of episodes) {
        const st = watchStates[ep.id];
        if (st && !st.played && st.positionTicks > 0 && st.lastPlayedAt > latestPlayedAt) {
          latestPlayedAt = st.lastPlayedAt;
          resumeEp = ep;
        }
      }
      if (latestPlayedAt === 0) {
        const firstUnplayed = episodes.find((e) => !e.played);
        if (firstUnplayed) resumeEp = firstUnplayed;
      }

      res.json({
        ok: true,
        found: true,
        source: 'cloud_library',
        titleId: matched.id,
        title: matched.title,
        year: matched.year,
        mediaType: matched.mediaType,
        poster: matched.poster ? wrapPosterForWebProxy(matched.poster, deliveryMode) : '',
        backdrop: matched.backdrop ? wrapPosterForWebProxy(matched.backdrop, deliveryMode) : '',
        overview: matched.overview,
        tmdbId: matched.tmdbId,
        episodes,
        resumeEpisodeId: resumeEp?.id,
        resumePositionSec: resumeEp?.positionSec || 0,
        canTrialPlay: false,
        has115Cookie,
      });
      return;
    }

    // Fallback for Proxy / Hybrid Mode: discover already-archived `.strm` files on local disk
    // or directly from Emby Server MediaSources (handles remote/custom STRM mounts)
    const visibleLib = store.getVisibleLibraryItems();
    const libMatch =
      (embyItemId ? visibleLib.find((l) => l.emby_item_id === embyItemId) : undefined) ||
      (tmdbId > 0 ? visibleLib.find((l) => l.tmdb_id === tmdbId) : undefined) ||
      (normQuery
        ? visibleLib.find((l) => normalizeCompareTitle(l.title) === normQuery)
        : undefined);
    const subMatch =
      (tmdbId > 0 ? store.subs.find((s) => s.tmdb_id === tmdbId) : undefined) ||
      (normQuery
        ? store.subs.find(
            (s) =>
              normalizeCompareTitle(s.official || s.title) === normQuery ||
              normalizeCompareTitle(s.title) === normQuery
          )
        : undefined);

    const aliasCandidates = [
      libMatch?.title,
      subMatch?.official,
      subMatch?.title,
      ...(subMatch?.alias ? subMatch.alias.split(/[,，/|]+/) : []),
    ]
      .map((s) => String(s || '').trim())
      .filter(Boolean);

    const localStrm = store.findLocalStrmPlaybackForMedia({
      tmdbId: tmdbId > 0 ? tmdbId : libMatch?.tmdb_id || subMatch?.tmdb_id,
      title: rawTitle || libMatch?.title || subMatch?.official || '',
      aliases: aliasCandidates,
      year: rawYear || libMatch?.year || subMatch?.year || '',
      mediaType: mediaType || libMatch?.media_type || subMatch?.media_type || '',
      libraryPath: libMatch?.library_path || '',
    });

    let resolvedStrmEpisodes: Array<
      (typeof localStrm.episodes)[number] & { overview?: string }
    > = localStrm.found ? localStrm.episodes : [];

    if (resolvedStrmEpisodes.length === 0) {
      const targetEmbyId = embyItemId || libMatch?.emby_item_id || '';
      if (targetEmbyId) {
        const embyStrm = await store.findEmbyStrmPlaybackForMedia({
          embyItemId: targetEmbyId,
          mediaType: libMatch?.media_type || subMatch?.media_type || mediaType || 'movie',
          title: libMatch?.title || subMatch?.official || rawTitle,
        });
        if (embyStrm.found && embyStrm.episodes.length > 0) {
          resolvedStrmEpisodes = embyStrm.episodes;
        }
      }
    }

    if (resolvedStrmEpisodes.length > 0) {
      const episodes = resolvedStrmEpisodes.map((ep) => {
        const st = watchStates[ep.id];
        const positionSec = st ? Math.floor((st.positionTicks || 0) / 10_000_000) : 0;
        const runtimeSec = st ? Math.floor((st.runtimeTicks || 0) / 10_000_000) : 0;
        return {
          id: ep.id,
          pickCode: ep.pickCode,
          seasonNumber: ep.seasonNumber,
          episodeNumber: ep.episodeNumber,
          title: ep.title,
          overview: ep.overview,
          fileName: ep.fileName,
          quality: ep.quality,
          sizeBytes: ep.sizeBytes,
          positionSec,
          runtimeSec,
          played: Boolean(st?.played),
          subtitles: [],
          versions: ep.versions,
        };
      });

      let resumeEp = episodes[0];
      let latestPlayedAt = 0;
      for (const ep of episodes) {
        const st = watchStates[ep.id];
        if (st && !st.played && st.positionTicks > 0 && st.lastPlayedAt > latestPlayedAt) {
          latestPlayedAt = st.lastPlayedAt;
          resumeEp = ep;
        }
      }
      if (latestPlayedAt === 0) {
        const firstUnplayed = episodes.find((e) => !e.played);
        if (firstUnplayed) resumeEp = firstUnplayed;
      }

      const rawPoster = libMatch?.poster || subMatch?.poster || '';
      res.json({
        ok: true,
        found: true,
        source: 'strm_library',
        titleId: libMatch?.id || `cs_strm_${tmdbId || normQuery || episodes[0].pickCode}`,
        title: libMatch?.title || subMatch?.official || rawTitle || (tmdbId ? `TMDB #${tmdbId}` : '未知影片'),
        year: libMatch?.year || subMatch?.year || rawYear,
        mediaType: libMatch?.media_type || subMatch?.media_type || mediaType || (episodes.length > 1 ? 'tv' : 'movie'),
        poster: rawPoster ? wrapPosterForWebProxy(rawPoster, deliveryMode) : '',
        backdrop: '',
        overview: subMatch?.overview || '',
        tmdbId: libMatch?.tmdb_id || subMatch?.tmdb_id || (tmdbId > 0 ? tmdbId : undefined),
        episodes,
        resumeEpisodeId: resumeEp?.id,
        resumePositionSec: resumeEp?.positionSec || 0,
        canTrialPlay: false,
        has115Cookie,
      });
      return;
    }

    res.json({
      ok: true,
      found: false,
      source: 'none',
      title: rawTitle || (tmdbId ? `TMDB #${tmdbId}` : '未知影片'),
      year: rawYear,
      mediaType: mediaType || 'movie',
      poster: '',
      tmdbId: tmdbId > 0 ? tmdbId : undefined,
      episodes: [],
      canTrialPlay: Boolean(has115Cookie && store.cfg.pansou_url.trim() && tmdbId > 0),
      has115Cookie,
    });
  });

  app.post('/api/web-play/stream', async (req, res) => {
    const body = (req.body || {}) as { pick_code?: string; quality?: string; force_refresh?: boolean };
    const pickCode = String(body.pick_code || '').trim();
    if (!pickCode) {
      res.status(400).json({ ok: false, error: '缺少 pick_code 参数' });
      return;
    }
    if (!store.secrets.cookie115.trim()) {
      res.status(400).json({ ok: false, error: '尚未登录 115 网盘，无法解析播放地址' });
      return;
    }

    // Security check: only allow pickCodes indexed in Cloud Library or active instant-ingest tasks
    const authz = store.findAuthorizedPlayPickCode(pickCode);
    if (!authz.allowed || authz.kind === 'subtitle') {
      res.status(403).json({ ok: false, error: '该文件不在当前 115 片库索引或即时点播任务中，拒绝访问' });
      return;
    }

    const secret = store.secrets.strm_secret;
    const pcSig = signPickCode(pickCode, secret);
    const origin = buildExternalBaseOrigin(req);
    const directPlayUrl = `${origin}/api/strm/play?pc=${encodeURIComponent(pickCode)}&sign=${encodeURIComponent(pcSig)}`;
    const directProxyUrl = `/api/strm/play?pc=${encodeURIComponent(pickCode)}&sign=${encodeURIComponent(pcSig)}&proxy=1`;

    const externalPlayers = {
      infuse: `infuse://x-callback-url/play?url=${encodeURIComponent(directPlayUrl)}`,
      iina: `iina://weblink?url=${encodeURIComponent(directPlayUrl)}`,
      potplayer: `potplayer://${directPlayUrl}`,
      vlc: `vlc://${directPlayUrl}`,
      mpv: `mpv://${directPlayUrl}`,
    };

    const hlsInfo = await resolve115VideoPlayReal({
      cookie: store.secrets.cookie115,
      pickCode,
      cacheMin: store.cfg.strm_cache_min,
      forceRefresh: Boolean(body.force_refresh),
    });

    const wrapSignedHls = (rawHlsUrl: string): string => {
      const cleaned = String(rawHlsUrl || '').trim();
      if (!/^https?:\/\//i.test(cleaned) || !isAllowed115HlsHost(cleaned)) return '';
      const u = Buffer.from(cleaned, 'utf8').toString('base64url');
      const us = signHlsTargetUrl(pickCode, cleaned, secret);
      return `/api/strm/hls?pc=${encodeURIComponent(pickCode)}&sign=${encodeURIComponent(pcSig)}&u=${encodeURIComponent(u)}&us=${encodeURIComponent(us)}`;
    };

    const defLabels: Record<string, string> = {
      '100': '原画转码',
      '5': '4K 超清',
      '4': '1080P 蓝光',
      '3': '720P 超清',
      '2': '标清',
      '1': '流畅',
    };

    const qualities: Array<{ key: string; label: string; url: string }> = [];
    if (hlsInfo.ok && hlsInfo.definitions) {
      const sortedKeys = Object.keys(hlsInfo.definitions).sort((a, b) => Number(b) - Number(a));
      for (const k of sortedKeys) {
        const rawVal = String(hlsInfo.definitions[k] || '').trim();
        if (!/^https?:\/\//i.test(rawVal)) continue;
        const signed = wrapSignedHls(rawVal);
        if (signed) {
          qualities.push({ key: k, label: defLabels[k] || `清晰度 ${k}`, url: signed });
        }
      }
    }

    let primaryHlsUrl = '';
    if (body.quality && qualities.length > 0) {
      primaryHlsUrl = qualities.find((q) => q.key === body.quality)?.url || '';
    }
    if (!primaryHlsUrl && hlsInfo.ok && hlsInfo.videoUrl) {
      primaryHlsUrl = wrapSignedHls(hlsInfo.videoUrl);
    }
    if (!primaryHlsUrl && qualities.length > 0) {
      primaryHlsUrl = qualities[0].url;
    }

    if (!primaryHlsUrl) {
      let hostHint = '';
      if (hlsInfo.videoUrl) {
        try {
          hostHint = ` (upstream=${new URL(hlsInfo.videoUrl).hostname})`;
        } catch {
          hostHint = ' (invalid url)';
        }
      }
      store.addLog(
        'WARN',
        '网页播放',
        `解析 115 在线转码流失败 [pc=${pickCode}]${hostHint}：${hlsInfo.error || '未返回可用 m3u8 地址'}`
      );
    }

    res.json({
      ok: true,
      pickCode,
      fileName: hlsInfo.fileName || authz.fileName || '',
      fileSize: hlsInfo.fileSize || authz.sizeBytes || 0,
      durationSec: hlsInfo.durationSec,
      width: hlsInfo.width,
      height: hlsInfo.height,
      fetchedAt: Date.now(),
      hlsUrl: primaryHlsUrl || undefined,
      qualities,
      directPlayUrl,
      directProxyUrl,
      externalPlayers,
      notTranscoded: Boolean(hlsInfo.notTranscoded || (!primaryHlsUrl && !hlsInfo.ok)),
      error: !primaryHlsUrl ? hlsInfo.error || '115 云端转码流暂不可用，可点击「浏览器直连原画试播」或唤起本地播放器' : undefined,
    });
  });

  app.get('/api/web-play/subtitle', async (req, res) => {
    const pc = String(req.query.pc || '').trim();
    const sig = String(req.query.sign || '').trim();
    const ext = String(req.query.ext || 'srt').trim().toLowerCase();
    if (!pc || !sig || !verifyPickCodeSig(pc, sig, store.secrets.strm_secret)) {
      res.status(403).send('Forbidden');
      return;
    }
    const authz = store.findAuthorizedPlayPickCode(pc);
    if (!authz.allowed || authz.kind !== 'subtitle') {
      res.status(403).send('Forbidden subtitle');
      return;
    }
    if (!store.secrets.cookie115.trim()) {
      res.status(503).send('115 not configured');
      return;
    }
    try {
      const r = await resolve115ProDirectUrlReal({
        cookie: store.secrets.cookie115,
        pickCode: pc,
        userAgent: UA_115_PLAY,
        cacheMin: store.cfg.strm_cache_min,
      });
      const subUrl =
        r.ok && r.url
          ? r.url
          : (
              await resolve115DirectUrlReal({
                cookie: store.secrets.cookie115,
                pickCode: pc,
                userAgent: UA_115_PLAY,
                cacheMin: store.cfg.strm_cache_min,
              })
            ).url;
      if (!subUrl || !isSafeRedirectCdnUrl(subUrl)) {
        res.status(502).send('Failed to resolve subtitle');
        return;
      }
      const upstream = await fetch(subUrl, {
        headers: { 'User-Agent': UA_115_PLAY },
        signal: AbortSignal.timeout(12_000),
      });
      if (!upstream.ok) {
        res.status(502).send('Upstream subtitle error');
        return;
      }
      const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;
      const len = Number(upstream.headers.get('content-length') || 0);
      if (len > MAX_SUBTITLE_BYTES) {
        await upstream.body?.cancel().catch(() => {});
        res.status(413).send('Subtitle too large');
        return;
      }
      let buf: Buffer;
      if (upstream.body) {
        const reader = upstream.body.getReader();
        const chunks: Buffer[] = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            total += value.byteLength;
            if (total > MAX_SUBTITLE_BYTES) {
              await reader.cancel().catch(() => {});
              res.status(413).send('Subtitle too large');
              return;
            }
            chunks.push(Buffer.from(value));
          }
        } finally {
          reader.releaseLock();
        }
        buf = Buffer.concat(chunks, total);
      } else {
        buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.length > MAX_SUBTITLE_BYTES) {
          res.status(413).send('Subtitle too large');
          return;
        }
      }
      const vtt = convertSubtitleToWebVtt(decodeSubtitleBuffer(buf), ext);
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.send(vtt);
    } catch {
      res.status(502).send('Subtitle conversion failed');
    }
  });

  app.post('/api/web-play/progress', (req, res) => {
    const body = (req.body || {}) as {
      item_id?: string;
      position_sec?: number;
      runtime_sec?: number;
      played?: boolean;
    };
    const itemId = String(body.item_id || '').trim();
    if (!itemId || itemId.length > 120) {
      res.status(400).json({ ok: false, error: '无效的 item_id' });
      return;
    }
    const posSec = Math.max(0, Number(body.position_sec || 0));
    const rtSec = Math.max(0, Number(body.runtime_sec || 0));
    const posTicks = Math.round(posSec * 10_000_000);
    const rtTicks = Math.round(rtSec * 10_000_000);
    const isComplete = body.played === true || (rtTicks > 0 && posTicks / rtTicks >= 0.9);
    const prev = store.getStandaloneWatchStates()[itemId];
    const saved = store.saveStandaloneWatchState(itemId, {
      positionTicks: isComplete ? 0 : posTicks,
      runtimeTicks: rtTicks || prev?.runtimeTicks || 0,
      played: isComplete ? true : body.played === false ? false : Boolean(prev?.played),
      playCount: isComplete ? (prev?.playCount || 0) + 1 : prev?.playCount || 0,
      lastPlayedAt: Math.floor(Date.now() / 1000),
    });
    res.json({ ok: true, state: saved });
  });

  app.post('/api/web-play/trial', async (req, res) => {
    const body = (req.body || {}) as {
      tmdb_id?: number;
      media_type?: 'movie' | 'tv';
      season?: number;
      episode?: number;
      prefetched_candidates?: unknown;
    };
    const tmdbId = Number(body.tmdb_id || 0);
    const mediaType = body.media_type === 'tv' ? 'tv' : 'movie';
    if (!tmdbId) {
      res.status(400).json({ ok: false, msg: '缺少影片 TMDB / 豆瓣 ID' });
      return;
    }

    const prefetchedCandidates: PanSouItem[] = [];
    if (Array.isArray(body.prefetched_candidates)) {
      for (const raw of body.prefetched_candidates.slice(0, 30)) {
        if (!raw || typeof raw !== 'object') continue;
        const r = raw as Record<string, unknown>;
        const cloud = r.cloud === '115' || r.cloud === 'aliyun' ? r.cloud : null;
        const url = typeof r.url === 'string' ? r.url.trim().slice(0, 500) : '';
        const valid =
          r.valid === 'ok' || r.valid === 'dead' || r.valid === 'unknown' ? r.valid : 'unknown';
        if (!cloud || !url || valid === 'dead' || !isValidCloudShareUrl(url)) continue;
        prefetchedCandidates.push({
          id: typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 64) : `pf_${prefetchedCandidates.length}`,
          cloud,
          url,
          pw: typeof r.pw === 'string' ? r.pw.trim().slice(0, 32) : '',
          note: typeof r.note === 'string' ? r.note.trim().slice(0, 300) : '',
          datetime: typeof r.datetime === 'string' ? r.datetime.trim().slice(0, 64) : '',
          valid,
          vmsg: typeof r.vmsg === 'string' ? r.vmsg.trim().slice(0, 120) : '',
          score: Number.isFinite(Number(r.score)) ? Number(r.score) : 0,
          size_gb: Number.isFinite(Number(r.size_gb)) ? Number(r.size_gb) : undefined,
          tags: Array.isArray(r.tags)
            ? r.tags.filter((t): t is string => typeof t === 'string').slice(0, 10)
            : [],
        });
      }
    }

    const outcome = await store.resolveVirtualEmbyPlayReal({
      mediaType,
      tmdbId,
      season: body.season ? Number(body.season) : undefined,
      episode: body.episode ? Number(body.episode) : undefined,
      prefetchedCandidates: prefetchedCandidates.length > 0 ? prefetchedCandidates : undefined,
    });
    if (outcome.outcome === 'stream' && outcome.pickCode) {
      const trialItemId = `cs_tmdb_${mediaType}_${tmdbId}${body.season ? `_s${body.season}` : ''}${body.episode ? `_e${body.episode}` : ''}`;
      store.registerAuthorizedTempPickCode(outcome.pickCode, outcome.fileName || '', trialItemId);
      res.json({
        ok: true,
        status: 'ready',
        itemId: trialItemId,
        pickCode: outcome.pickCode,
        fileName: outcome.fileName || '',
        msg: outcome.message,
      });
      return;
    }
    res.json({
      ok: false,
      status: outcome.outcome,
      msg: outcome.message || '未找到可用网盘片源，已按规则处理',
    });
  });

  app.get('/api/instant/tasks', (_req, res) => {
    res.json({
      ok: true,
      items: store.instantTasks,
      virtual_catalog: getVirtualLibraryCatalogStatus(),
    });
  });

  app.get('/api/instant/virtual-libs/status', (_req, res) => {
    res.json({ ok: true, catalog: getVirtualLibraryCatalogStatus() });
  });

  app.post('/api/instant/virtual-libs/refresh', async (_req, res) => {
    const enabledViews = normalizeVirtualViewKeys(store.cfg.instant_virtual_libs);
    clearExternalRankingsCache();
    const catalog = await refreshVirtualLibraryCatalog({
      base: store.cfg.tmdb_base,
      apiKey: store.secrets.tmdb_api_key,
      sourceMode: store.cfg.instant_virtual_source || 'douban',
      fallbackItems: store.rankings,
      enabledViews,
      maxPerView: store.cfg.instant_virtual_lib_size || 200,
      refreshHours: store.cfg.instant_virtual_refresh_hours || 6,
    });
    const status = getVirtualLibraryCatalogStatus();
    const summaryParts = VIRTUAL_VIEWS.filter((v) => enabledViews.includes(v.key)).map(
      (v) => `${v.name.replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+/, '').trim()} ${status.counts[v.key] || 0}`
    );
    const summary = summaryParts.join(' · ');
    store.addLog(
      'INFO',
      '虚拟片库',
      `已刷新 Emby 虚拟片库缓存（${summary}，来源：${catalog.source}）`
    );
    res.json({
      ok: true,
      catalog: status,
      msg: `已刷新虚拟片库缓存（${summary}）`,
    });
  });

  app.post('/api/instant/trigger', (req, res) => {
    const query = String(req.body?.query || '').trim();
    const autoSubscribe =
      typeof req.body?.auto_subscribe === 'boolean' ? req.body.auto_subscribe : undefined;
    const result = store.triggerInstantIngestReal({
      query,
      source: 'ui',
      autoSubscribe,
    });
    res.status(result.ok ? (result.deduplicated ? 200 : 202) : 400).json(result);
  });

  app.post('/api/instant/tasks/:id/promote', async (req, res) => {
    const taskId = Number(req.params.id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      res.status(400).json({ ok: false, msg: '无效的任务 ID' });
      return;
    }
    const result = await store.promoteVirtualTaskToFormalReal({
      taskId,
      reason: 'manual',
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/instant/tasks/:id/clean-temp', async (req, res) => {
    const taskId = Number(req.params.id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      res.status(400).json({ ok: false, msg: '无效的任务 ID' });
      return;
    }
    const result = await store.cleanupExpiredInstantTempReal(taskId);
    res.json(result);
  });

  app.post('/api/instant/tasks/:id/reject', async (req, res) => {
    const taskId = Number(req.params.id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      res.status(400).json({ ok: false, msg: '无效的任务 ID' });
      return;
    }
    const deleteCloud = req.body?.delete_cloud !== false;
    const removeSub = req.body?.remove_sub !== false;
    const result = await store.rejectInstantTaskReal({ taskId, deleteCloud, removeSub });
    res.status(result.ok ? 200 : 404).json(result);
  });

  app.delete('/api/instant/tasks/:id', (req, res) => {
    const taskId = Number(req.params.id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      res.status(400).json({ ok: false, msg: '无效的任务 ID' });
      return;
    }
    const result = store.deleteInstantTaskRecord(taskId);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/instant/tasks/clear', (req, res) => {
    const rawScope = String(req.body?.scope || 'finished');
    const scope: 'finished' | 'failed' | 'all' =
      rawScope === 'all' ? 'all' : rawScope === 'failed' ? 'failed' : 'finished';
    const result = store.clearInstantTaskRecords(scope);
    res.json(result);
  });

  app.post('/api/instant/cleanup-expired', async (_req, res) => {
    const result = await store.cleanupExpiredInstantTempReal();
    res.json(result);
  });

  app.post('/api/strm/sync', async (req, res) => {
    const rawMode = String(req.body?.mode || 'cloud').trim();
    const mode = rawMode === 'db' ? 'db' : rawMode === 'auto' ? 'auto' : 'cloud';
    const result = await store.syncStrmLibraryReal({ mode });
    embyProxyManager.clearMediaCache();
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/logs', (req, res) => {
    const level = String(req.query.level || 'INFO').toUpperCase() as LogLevel;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 200)));
    const weight: Record<LogLevel, number> = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };
    const minWeight = weight[level] ?? 1;
    const items = store.logs.filter((l) => (weight[l.level] ?? 1) >= minWeight).slice(0, limit);
    res.json({ items, level });
  });

  app.get('/api/jobs', (_req, res) => {
    store.syncJobsWithConfig();
    res.json({ items: store.jobs, enabled: store.cfg.jobs_enable });
  });

  app.post('/api/jobs/run', async (req, res) => {
    const key = String(req.body?.name || 'watchdog');
    const job = store.jobs.find((j) => j.key === key);
    if (!job) {
      res.status(404).json({ ok: false, msg: '未知定时任务' });
      return;
    }
    if (store.isJobRunning(key)) {
      res.status(409).json({ ok: false, msg: `任务「${job.name}」正在后台执行中，请稍候刷新状态` });
      return;
    }

    const startedAt = Math.floor(Date.now() / 1000);
    store.setJobRunning(key, startedAt);
    store.syncJobsWithConfig();
    try {
      job.last_status = 'ok';
      if (key === 'emby_sync') {
        const sync = await store.syncEmbyLibraryReal();
        job.last_status = sync.live ? 'ok' : 'warn';
        job.last_summary = sync.msg;
      } else if (key === 'watchdog') {
        const activeSubs = store.subs.filter((s) => s.status === 'active');
        let failed = 0;
        for (const sub of activeSubs.slice(0, 10)) {
          try {
            await store.pollSubscriptionReal(sub.id);
          } catch (err) {
            failed += 1;
            store.addLog(
              'WARN',
              '手动巡检',
              `订阅《${sub.official || sub.title}》(#${sub.id}) 轮询异常：${(err as Error).message}`
            );
          }
        }
        job.last_status = failed > 0 ? 'warn' : 'ok';
        job.last_summary = `手动巡检完成：已处理 ${Math.min(10, activeSubs.length)}/${activeSubs.length} 个追更中订阅${
          failed > 0 ? `（${failed} 个异常）` : ''
        }`;
      } else if (key === 'skipwatch') {
        const sw = store.runSkipWatchReal();
        job.last_status = sw.count > 0 ? 'warn' : 'ok';
        job.last_summary = sw.msg;
      } else if (key === 'strm_sync') {
        const strmRes = await store.syncStrmLibraryReal({ mode: 'auto' });
        job.last_status = strmRes.ok && !strmRes.circuitBroken ? 'ok' : 'warn';
        job.last_summary = strmRes.msg;
      } else if (key === 'cloud_scan') {
        const scanRes = await store.scanStandaloneCloudLibrary({
          autoStartEnrich: Boolean(store.cfg.cloud_auto_enrich),
        });
        job.last_status = scanRes.ok ? 'ok' : 'warn';
        job.last_summary = scanRes.msg;
      } else if (key === 'instant_cleanup') {
        const cleanRes = await store.cleanupExpiredInstantTempReal();
        job.last_status = cleanRes.ok ? 'ok' : 'warn';
        job.last_summary = cleanRes.msg;
      } else if (key === 'clean_empty') {
        const parts: string[] = [];
        let anyWarn = false;
        if (store.secrets.cookie115.trim()) {
          const cleaned = await clean115EmptyDirsReal(store.secrets.cookie115, store.cfg.cdir_cid || '0');
          parts.push(cleaned.msg);
          if (!cleaned.ok) anyWarn = true;

          const expiredClean = await store.clean115ExpiredStagingNow();
          parts.push(expiredClean.msg);
          if (!expiredClean.ok) anyWarn = true;
        }
        if (store.secrets.ali_refresh_token.trim()) {
          const aliClean = await store.cleanAliTempNow();
          parts.push(aliClean.msg);
          if (!aliClean.ok) anyWarn = true;
        }
        job.last_status = anyWarn ? 'warn' : 'ok';
        job.last_summary = parts.length > 0 ? parts.join('；') : '未登录 115 或阿里云盘，跳过清理';
        store.addLog(anyWarn ? 'WARN' : 'INFO', `定时任务:${job.name}`, job.last_summary);
      } else if (key === 'staging_auto') {
        const stgRes = await store.archiveStaging115(false, { auto: false });
        job.last_status = stgRes.ok ? 'ok' : 'warn';
        job.last_summary = stgRes.msg;
      } else if (key === 'checkin_115') {
        const ck = await store.checkin115Now();
        job.last_status = ck.ok ? 'ok' : 'warn';
        job.last_summary = ck.msg;
      } else if (key === 'ai') {
        const aiRes = await store.runAiPendingReview();
        job.last_status = aiRes.ok ? 'ok' : 'warn';
        job.last_summary = aiRes.msg;
      } else if (key === 'cover_auto') {
        const coverRes = await store.runAutoCoverUpdateReal();
        job.last_status = coverRes.ok ? 'ok' : 'warn';
        job.last_summary = coverRes.msg;
      } else if (key === 'daily') {
        const rep = await store.runDailyReport();
        job.last_status = rep.ok ? 'ok' : 'warn';
        job.last_summary = rep.msg;
      } else {
        job.last_summary = `手动触发执行成功（${new Date().toLocaleTimeString('zh-CN', { hour12: false })}）`;
        store.addLog('INFO', `定时任务:${job.name}`, `手动执行「${job.name}」完成：状态正常`);
      }
      job.last_run_at = Math.floor(Date.now() / 1000);
      res.json({ ok: true, job });
    } catch (err) {
      const errMsg = (err as Error)?.message || String(err);
      job.last_run_at = Math.floor(Date.now() / 1000);
      job.last_status = 'warn';
      job.last_summary = `手动执行异常：${errMsg}`;
      store.addLog('WARN', `定时任务:${job.name}`, job.last_summary);
      res.status(500).json({ ok: false, msg: errMsg, job });
    } finally {
      store.setJobRunning(key, null);
      store.syncJobsWithConfig();
      store.persist();
    }
  });

  app.get('/api/words_replace', (_req, res) => {
    const parsed = parseWordsReplaceText(store.wordsReplaceText);
    res.json({
      ok: true,
      text: store.wordsReplaceText,
      file: 'data/words_replace.txt',
      builtin: WORDS_REPLACE_DEFAULT,
      custom: parsed.rows,
      invalid: parsed.invalid,
    });
  });

  app.post('/api/words_replace', (req, res) => {
    const text = String(req.body?.text ?? '');
    const parsed = parseWordsReplaceText(text);
    store.wordsReplaceText = text;
    store.addLog('INFO', '标题纠偏表', `已保存自定义纠偏规则 ${parsed.rows.length} 条（忽略非法行 ${parsed.invalid.length} 条）`);
    store.persist();
    res.json({ ok: true, saved: parsed.rows.length, invalid: parsed.invalid });
  });

  app.post('/api/matcher/test', async (req, res) => {
    const note = String(req.body?.note || '').trim();
    const subId = Number(req.body?.sub_id || 0);
    const sub = store.subs.find((s) => s.id === subId);
    const parsed = parseWordsReplaceText(store.wordsReplaceText);

    const subTitle = String(req.body?.title || sub?.official || sub?.title || '凡人修仙传');
    const subYear = String(req.body?.year || sub?.year || '2020');
    const tmdbId = Number(req.body?.tmdb_id || sub?.tmdb_id || 106449);
    const mediaType: 'movie' | 'tv' =
      req.body?.media_type === 'movie' || sub?.media_type === 'movie' ? 'movie' : 'tv';
    const genres = Array.isArray(req.body?.genres) ? req.body.genres : sub?.genres || [];
    const region = (req.body?.region as MediaRegion) || sub?.region || '其他';
    const categoryOverride =
      typeof req.body?.category_override === 'string'
        ? (req.body.category_override as MediaCategory | '')
        : sub?.category_override;
    const overview = String(req.body?.overview ?? sub?.overview ?? '');
    const alias = String(req.body?.alias ?? sub?.alias ?? '');

    const noteSegments = note.split(/[\\/]/).filter(Boolean);
    const fileNameOnly = noteSegments.length > 1 ? noteSegments[noteSegments.length - 1] : undefined;
    const seasonMap = Array.isArray(req.body?.season_map) ? req.body.season_map : sub?.season_map;

    let hasCrossFormatCounterpart =
      typeof req.body?.has_cross_format_counterpart === 'boolean'
        ? req.body.has_cross_format_counterpart
        : undefined;
    let counterpartYear =
      typeof req.body?.counterpart_year === 'string' ? req.body.counterpart_year : undefined;

    if (hasCrossFormatCounterpart === undefined) {
      const cls = classifyMediaCategory({
        mediaType,
        genres,
        region,
        categoryOverride,
        title: subTitle,
        alias,
        overview,
      });
      const conflict = await detectTmdbCrossFormatConflictReal({
        base: store.cfg.tmdb_base,
        apiKey: store.secrets.tmdb_api_key,
        title: subTitle,
        tmdbId,
        mediaType,
        subCategory: cls.category,
        subYear,
      });
      hasCrossFormatCounterpart = conflict.hasConflict;
      counterpartYear = counterpartYear || conflict.conflictYear;
    }

    const result = evaluateMatchAndNaming({
      subTitle,
      subYear,
      tmdbId,
      mediaType,
      genres,
      region,
      categoryOverride,
      overview,
      libraryRootPath: store.cfg.library_root_path,
      categoryDirs: store.cfg.category_dirs,
      alias,
      includeWords: String(req.body?.include_words ?? sub?.include_words ?? ''),
      excludeWords: String(req.body?.exclude_words ?? sub?.exclude_words ?? store.cfg.exclude_words),
      noiseWords: store.cfg.noise_words,
      yearStrict: Boolean(req.body?.year_strict ?? sub?.year_strict ?? false),
      minScore: store.cfg.min_score,
      note,
      fileNameOnly,
      seasonMap,
      ext: String(req.body?.ext || 'mkv'),
      customReplaceRules: parsed.rows,
      hasCrossFormatCounterpart,
      counterpartYear,
    });

    res.json({ ok: true, result });
  });

  app.get('/api/staging/archive_log', (_req, res) => {
    res.json({ items: store.archiveLedger });
  });

  app.post('/api/staging/archive', async (req, res) => {
    const dry = Boolean(req.body?.dry);
    const result = await runWith115Priority('high', () => store.archiveStaging115(dry));
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/staging/clean_empty', async (_req, res) => {
    const parts: string[] = [];
    let removedTotal = 0;
    let ok = true;

    await runWith115Priority('high', async () => {
      if (store.secrets.cookie115.trim()) {
        const cleaned = await clean115EmptyDirsReal(store.secrets.cookie115, store.cfg.cdir_cid || '0');
        parts.push(cleaned.msg);
        removedTotal += cleaned.removed;
        if (!cleaned.ok) ok = false;

        const expiredClean = await store.clean115ExpiredStagingNow();
        parts.push(expiredClean.msg);
        removedTotal += expiredClean.removed;
        if (!expiredClean.ok) ok = false;
      }
      if (store.secrets.ali_refresh_token.trim()) {
        const aliClean = await store.cleanAliTempNow();
        parts.push(aliClean.msg);
        removedTotal += aliClean.removed;
        if (!aliClean.ok) ok = false;
      }
    });
    if (parts.length === 0) {
      parts.push('未登录 115 或阿里云盘，请先在「网盘与分类路径」扫码登录后执行清理');
    }

    const msg = parts.join('；');
    store.addLog(ok ? 'INFO' : 'WARN', '空目录与暂存清理', msg);
    store.persist();
    res.json({ ok, removed: removedTotal, msg });
  });

  app.post('/api/staging/merge_dupes', async (_req, res) => {
    const result = await runWith115Priority('high', () => store.merge115DuplicateFolders());
    res.status(result.ok ? 200 : 400).json(result);
  });

  const parseRectifyRoots = (rawRoots: unknown) =>
    (Array.isArray(rawRoots) ? rawRoots : [])
      .filter((r: unknown) => r && typeof r === 'object')
      .map((r: { cid?: unknown; path?: unknown }) => ({
        cid: String(r.cid || '').trim(),
        path: String(r.path || '/').trim() || '/',
      }))
      .filter((r: { cid: string }) => Boolean(r.cid))
      .slice(0, 20);

  app.get('/api/library/rectify/status', (_req, res) => {
    res.json({ ok: true, task: store.getLibraryRectifyTaskState() });
  });

  app.post('/api/library/rectify/scan/start', (req, res) => {
    const scope = req.body?.scope === 'local_strm' ? 'local_strm' : 'cloud_115';
    const targetRoots = scope === 'local_strm' ? [] : parseRectifyRoots(req.body?.targetRoots);
    const started = store.startLibraryRectifyScan(
      targetRoots.length > 0 ? targetRoots : undefined,
      scope
    );
    res.json(started);
  });

  app.post('/api/library/rectify/scan-show', async (req, res) => {
    const tmdbId = Number(req.body?.tmdbId ?? req.body?.tmdb_id ?? 0);
    const rawType = req.body?.mediaType ?? req.body?.media_type;
    const mediaType: 'movie' | 'tv' = rawType === 'movie' ? 'movie' : 'tv';
    const title = String(req.body?.title || '').trim();
    const year = String(req.body?.year || '').trim();
    const scope =
      req.body?.scope === 'local_strm' || req.body?.scope === 'cloud_115'
        ? req.body.scope
        : undefined;
    if (!title && (!tmdbId || tmdbId <= 0)) {
      res.status(400).json({ ok: false, started: false, msg: '请提供有效的作品名称或 TMDB 编号' });
      return;
    }
    const result = await store.startShowRectifyScan({
      tmdbId,
      mediaType,
      title,
      year,
      scope,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/library/rectify/apply/start', (req, res) => {
    const scanId = String(req.body?.scanId || '').trim();
    const itemIds = Array.isArray(req.body?.itemIds)
      ? req.body.itemIds.map((x: unknown) => String(x || '').trim()).filter(Boolean)
      : [];
    const started = store.startLibraryRectifyApply(scanId, itemIds);
    res.status(started.ok ? 200 : 400).json(started);
  });

  app.post('/api/library/rectify/cancel', (_req, res) => {
    res.json(store.cancelLibraryRectifyTask());
  });

  app.post('/api/library/rectify/scan', async (req, res) => {
    const scope = req.body?.scope === 'local_strm' ? 'local_strm' : 'cloud_115';
    if (scope === 'local_strm') {
      const result = await store.scanLibraryRectifyLocalStrm();
      res.status(result.ok ? 200 : 400).json(result);
      return;
    }
    const targetRoots = parseRectifyRoots(req.body?.targetRoots);
    const result = await store.scanLibraryRectify115(targetRoots.length > 0 ? targetRoots : undefined);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/library/rectify/apply', async (req, res) => {
    const scanId = String(req.body?.scanId || '').trim();
    const itemIds = Array.isArray(req.body?.itemIds)
      ? req.body.itemIds.map((x: unknown) => String(x || '').trim()).filter(Boolean)
      : [];
    const result = await store.applyLibraryRectify115(scanId, itemIds);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/library/rectify/search-media', async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 80);
    const kindRaw = String(req.query.kind || 'multi');
    const kind = kindRaw === 'tv' || kindRaw === 'movie' ? kindRaw : 'multi';
    const result = await store.searchRectifyMediaCandidates(q, kind);
    res.json(result);
  });

  app.post('/api/library/rectify/override', async (req, res) => {
    const body = req.body || {};
    const seasonRaw = body.seasonNumber;
    const seasonNumber =
      seasonRaw !== undefined && seasonRaw !== null && String(seasonRaw).trim() !== ''
        ? Number(seasonRaw)
        : undefined;
    const result = await store.overrideLibraryRectifyItem({
      scanId: String(body.scanId || '').trim(),
      itemId: String(body.itemId || '').trim(),
      tmdbId: Number(body.tmdbId || 0),
      mediaType: body.mediaType === 'movie' ? 'movie' : 'tv',
      title: typeof body.title === 'string' ? body.title.trim().slice(0, 120) : undefined,
      originalTitle: typeof body.originalTitle === 'string' ? body.originalTitle.trim().slice(0, 160) : undefined,
      year: typeof body.year === 'string' ? body.year.trim().slice(0, 10) : undefined,
      genres: Array.isArray(body.genres) ? body.genres.map((g: unknown) => String(g || '').trim()).filter(Boolean).slice(0, 8) : undefined,
      region: typeof body.region === 'string' ? (body.region as MediaRegion) : undefined,
      poster: typeof body.poster === 'string' ? body.poster.trim().slice(0, 400) : undefined,
      overview: typeof body.overview === 'string' ? body.overview.trim().slice(0, 800) : undefined,
      seasonNumber: typeof seasonNumber === 'number' && Number.isFinite(seasonNumber) ? seasonNumber : undefined,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/library/rectify/manual-add', async (req, res) => {
    const body = req.body || {};
    const scope = body.scope === 'local_strm' ? 'local_strm' : 'cloud_115';
    const result = await store.addManualLibraryRectifyItem({
      scope,
      scanId: typeof body.scanId === 'string' ? body.scanId.trim() : undefined,
      folderCid: typeof body.folderCid === 'string' ? body.folderCid.trim() : undefined,
      parentCid: typeof body.parentCid === 'string' ? body.parentCid.trim() : undefined,
      folderPath: String(body.folderPath || '').trim().slice(0, 300),
      tmdbId: Number(body.tmdbId || 0),
      mediaType: body.mediaType === 'movie' ? 'movie' : 'tv',
      title: typeof body.title === 'string' ? body.title.trim().slice(0, 120) : undefined,
      originalTitle: typeof body.originalTitle === 'string' ? body.originalTitle.trim().slice(0, 160) : undefined,
      year: typeof body.year === 'string' ? body.year.trim().slice(0, 10) : undefined,
      genres: Array.isArray(body.genres) ? body.genres.map((g: unknown) => String(g || '').trim()).filter(Boolean).slice(0, 8) : undefined,
      region: typeof body.region === 'string' ? (body.region as MediaRegion) : undefined,
      poster: typeof body.poster === 'string' ? body.poster.trim().slice(0, 400) : undefined,
      overview: typeof body.overview === 'string' ? body.overview.trim().slice(0, 800) : undefined,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/115/dirs', async (req, res) => {
    const cid = String(req.query.cid || '0');
    if (store.secrets.cookie115.trim()) {
      const live = await runWith115Priority('high', () =>
        list115DirsReal(store.secrets.cookie115, cid)
      );
      if (live.ok) {
        res.json({ ok: true, cid, dirs: live.dirs, live: true });
        return;
      }
      res.status(502).json({ ok: false, cid, dirs: [], live: true, msg: live.error });
      return;
    }
    res.json({ ok: true, cid, dirs: store.dirs115Map[cid] || [], live: false });
  });

  app.get('/api/ali/dirs', async (req, res) => {
    const parent = String(req.query.parent || 'root');
    if (store.secrets.ali_refresh_token.trim()) {
      const live = await listAliDirsReal(store.secrets.ali_refresh_token, parent, (newRt) => {
        store.secrets.ali_refresh_token = newRt;
        store.persist();
      });
      if (live.ok) {
        res.json({ ok: true, parent, dirs: live.dirs, live: true });
        return;
      }
      res.status(502).json({ ok: false, parent, dirs: [], live: true, msg: live.error });
      return;
    }
    res.json({ ok: true, parent, dirs: store.dirsAliMap[parent] || [], live: false });
  });

  app.get('/api/cloud/115/devices', (_req, res) => {
    res.json({ ok: true, devices: listP115Devices() });
  });

  app.get('/api/cloud/115/qrcode', async (req, res) => {
    const appName = String(req.query.app || 'alipaymini').trim();
    const result = await start115Qr(appName);
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    store.addLog('INFO', '115 扫码', `已生成 115 扫码登录二维码（设备端：${result.app_label || result.app}）`);
    res.json(result);
  });

  app.get('/api/cloud/115/qrcode/status', async (req, res) => {
    const uid = String(req.query.uid || '').trim();
    const time = String(req.query.time || '').trim();
    const sign = String(req.query.sign || '').trim();
    const appName = String(req.query.app || 'alipaymini').trim();

    const result = await poll115QrStatus({
      uid,
      time,
      sign,
      app: appName,
      onCookieSaved: (cookie, savedApp) => {
        const masked = store.set115Cookie(cookie, savedApp);
        store.addLog('INFO', '115 登录', `115（${savedApp}）扫码登录成功，凭据已持久化至本地 SQLite（UID ${masked}）`);
        store.persist();
        return masked;
      },
    });
    res.json(result);
  });

  app.post('/api/cloud/115/cookie', (req, res) => {
    const cookie = String(req.body?.cookie || '').trim();
    if (!cookie) {
      res.status(400).json({ ok: false, msg: 'Cookie 不能为空' });
      return;
    }
    const masked = store.set115Cookie(cookie, 'manual');
    store.addLog('INFO', '115 登录', `115 Cookie 已持久化至本地 SQLite（UID ${masked}，界面永不回显明文）`);
    store.persist();
    res.json({ ok: true, msg: '115 Cookie 已保存', uid_masked: masked });
  });

  app.post('/api/cloud/115/logout', (_req, res) => {
    store.secrets.cookie115 = '';
    store.cfg.p115_login_app = '';
    store.cfg.p115_uid_masked = '';
    store.cfg.checkin_115_last_date = '';
    store.cfg.checkin_115_last_msg = '';
    store.addLog('INFO', '115 退出', '已清除服务端保存的 115 网盘登录凭据');
    store.persist();
    res.json({ ok: true, msg: '已清除 115 登录凭据' });
  });

  app.post('/api/cloud/115/checkin', async (_req, res) => {
    const result = await store.checkin115Now();
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/cloud/ali/qrcode', async (_req, res) => {
    const result = await startAliQr();
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    store.addLog('INFO', '阿里云盘扫码', '已生成阿里云盘扫码登录二维码');
    res.json(result);
  });

  app.get('/api/cloud/ali/qrcode/status', async (req, res) => {
    const t = String(req.query.t || '').trim();
    const ck = String(req.query.ck || '').trim();
    const result = await pollAliQrStatus({
      t,
      ck,
      onTokenSaved: (refreshToken) => {
        store.secrets.ali_refresh_token = refreshToken;
        store.cfg.ali_auth_circuit_open = false;
        resetAliRateLimitState();
        store.addLog('INFO', '阿里云盘登录', '阿里云盘扫码登录成功，refresh_token 已持久化至本地 SQLite 并解除熔断');
        store.persist();
      },
    });
    res.json(result);
  });

  app.post('/api/cloud/ali/login', async (req, res) => {
    const rt = String(req.body?.refresh_token || '').trim();
    if (!rt) {
      res.status(400).json({ ok: false, msg: 'refresh_token 不能为空' });
      return;
    }
    store.secrets.ali_refresh_token = rt;
    resetAliRateLimitState();
    const check = await refreshAliTokenReal(rt, (newRt) => {
      store.secrets.ali_refresh_token = newRt;
    });
    store.cfg.ali_auth_circuit_open = Boolean(!check.ok && check.fatalAuth);
    store.addLog(check.ok ? 'INFO' : 'WARN', '阿里云盘登录', check.msg);
    store.persist();
    res.json({ ok: true, msg: check.ok ? check.msg : `已保存，但实时校验返回：${check.msg}` });
  });

  app.post('/api/cloud/ali/logout', (_req, res) => {
    store.secrets.ali_refresh_token = '';
    store.cfg.ali_auth_circuit_open = false;
    resetAliRateLimitState();
    store.addLog('INFO', '阿里云盘退出', '已清除服务端保存的阿里云盘 refresh_token');
    store.persist();
    res.json({ ok: true, msg: '已清除阿里云盘登录凭据' });
  });

  app.post('/api/cloud/ali/retry', async (_req, res) => {
    if (!store.secrets.ali_refresh_token.trim()) {
      res.status(400).json({ ok: false, msg: '尚未保存阿里云盘 refresh_token' });
      return;
    }
    resetAliRateLimitState();
    const check = await refreshAliTokenReal(store.secrets.ali_refresh_token, (newRt) => {
      store.secrets.ali_refresh_token = newRt;
    });
    store.cfg.ali_auth_circuit_open = Boolean(!check.ok && check.fatalAuth);
    store.addLog(check.ok ? 'INFO' : 'WARN', '阿里云盘重连', check.msg);
    store.persist();
    res.json({ ok: check.ok, msg: check.msg });
  });

  app.post('/api/settings', async (req, res) => {
    const body = req.body || {};

    // Self-hosted / NAS services allow LAN/Docker hosts while still blocking cloud metadata
    for (const lanUrlField of [
      'emby_url',
      'tmdb_base',
      'pansou_url',
      'llm_base',
      'llm_search_url',
      'wecom_proxy',
      'strm_base_url',
    ] as const) {
      if (typeof body[lanUrlField] === 'string' && body[lanUrlField].trim() !== '') {
        const chk = validateServiceUrl(body[lanUrlField].trim(), { allowLan: true });
        if (!chk.ok) {
          res.status(400).json({ ok: false, msg: `${lanUrlField} 校验失败：${chk.reason}` });
          return;
        }
      }
    }

    // public_url must be a public http/https URL
    if (typeof body.public_url === 'string' && body.public_url.trim() !== '') {
      const chk = validateServiceUrl(body.public_url.trim(), { allowLan: false });
      if (!chk.ok) {
        res.status(400).json({ ok: false, msg: `public_url 校验失败：${chk.reason}` });
        return;
      }
    }

    // Validate dedicated TMDB-only proxy & image base
    if (typeof body.tmdb_proxy === 'string') {
      const rawProxy = body.tmdb_proxy.trim();
      const maskedCurrent = maskProxyUrlForDisplay(store.cfg.tmdb_proxy || '');
      if (rawProxy !== '' && rawProxy !== maskedCurrent) {
        const chk = validateTmdbProxyUrl(rawProxy);
        if (!chk.ok) {
          res.status(400).json({ ok: false, msg: `TMDB 专用代理校验失败：${chk.reason}` });
          return;
        }
      }
    }
    if (typeof body.tmdb_image_base === 'string' && body.tmdb_image_base.trim() !== '') {
      const chk = validateTmdbImageBase(body.tmdb_image_base.trim());
      if (!chk.ok) {
        res.status(400).json({ ok: false, msg: `TMDB 图片基址校验失败：${chk.reason}` });
        return;
      }
    }

    const numericFields = [
      'poll_interval_min',
      'min_score',
      'done_poll_hours',
      'ali_temp_keep_hours',
      'clean_115_days',
      'clean_ali_days',
      'emby_proxy_port',
      'instant_search_delay_sec',
      'instant_temp_ttl_hours',
      'instant_watch_promote_min',
      'instant_watch_promote_pct',
      'instant_virtual_lib_size',
      'instant_virtual_refresh_hours',
      'strm_cache_min',
      'job_watchdog_min',
      'job_skipwatch_min',
      'job_audit_min',
      'job_clean_empty_min',
      'job_emby_sync_min',
      'job_strm_sync_hours',
      'job_cloud_scan_hours',
      'job_ai_review_min',
      'job_lookback_min',
      'cover_auto_hours',
    ] as const;

    for (const k of numericFields) {
      if (body[k] !== undefined && Number.isFinite(Number(body[k]))) {
        (store.cfg as unknown as Record<string, unknown>)[k] = Number(body[k]);
      }
    }
    store.cfg.instant_search_delay_sec = Math.max(
      0,
      Math.min(30, Math.round(Number(store.cfg.instant_search_delay_sec ?? 5)))
    );
    store.cfg.instant_temp_ttl_hours = Math.max(
      1,
      Math.min(720, Math.round(Number(store.cfg.instant_temp_ttl_hours || 24)))
    );
    store.cfg.instant_watch_promote_min = Math.max(
      0,
      Math.min(60, Math.round(Number(store.cfg.instant_watch_promote_min ?? 5)))
    );
    store.cfg.instant_watch_promote_pct = Math.max(
      0,
      Math.min(90, Math.round(Number(store.cfg.instant_watch_promote_pct ?? 15)))
    );
    store.cfg.instant_virtual_lib_size = Math.max(
      60,
      Math.min(300, Math.round(Number(store.cfg.instant_virtual_lib_size || 200)))
    );
    store.cfg.instant_virtual_refresh_hours = Math.max(
      1,
      Math.min(72, Math.round(Number(store.cfg.instant_virtual_refresh_hours || 6)))
    );
    store.cfg.job_cloud_scan_hours = Math.max(
      1,
      Math.min(168, Math.round(Number(store.cfg.job_cloud_scan_hours || 6)))
    );
    store.cfg.cover_auto_hours = Math.max(
      1,
      Math.min(720, Math.round(Number(store.cfg.cover_auto_hours || 24)))
    );

    const boolFields = [
      'auto_transfer',
      'lib_check',
      'emby_truth',
      'emby_auto_refresh',
      'emby_proxy_enable',
      'instant_enable',
      'instant_auto_subscribe',
      'instant_virtual_libs_enable',
      'instant_no_source_auto_sub',
      'instant_hide_in_library',
      'instant_unfav_protect_manual',
      'strm_enable',
      'strm_prune_orphans',
      'strm_sync_subtitles',
      'strm_delete_cloud_on_missing',
      'strm_nfo_download_images',
      'strm_nfo_lockdata',
      'strm_nfo_overwrite',
      'cloud_auto_enrich',
      'cloud_scan_read_nfo',
      'upgrade_delete_old',
      'checkin_115_enable',
      'jobs_enable',
      'cover_auto_enable',
    ] as const;
    for (const k of boolFields) {
      if (typeof body[k] === 'boolean') {
        (store.cfg as unknown as Record<string, unknown>)[k] = body[k];
      }
    }
    if (
      body.cover_auto_sort === 'random' ||
      body.cover_auto_sort === 'latest' ||
      body.cover_auto_sort === 'rating'
    ) {
      store.cfg.cover_auto_sort = body.cover_auto_sort;
    }

    if (Array.isArray(body.instant_virtual_libs)) {
      store.cfg.instant_virtual_libs = normalizeVirtualViewKeys(body.instant_virtual_libs);
    }
    if (Array.isArray(body.cloud_scan_extra_roots)) {
      const seenCids = new Set<string>();
      const cleanedRoots: Array<{
        cid: string;
        name: string;
        category?: '电影' | '剧集' | '动漫' | '纪录片';
      }> = [];
      for (const item of body.cloud_scan_extra_roots) {
        if (!item || typeof item !== 'object') continue;
        const cid = String((item as { cid?: unknown }).cid || '').trim();
        if (!cid || !/^[0-9A-Za-z_-]{1,64}$/.test(cid) || seenCids.has(cid)) continue;
        seenCids.add(cid);
        const name = String((item as { name?: unknown }).name || cid).trim().slice(0, 80);
        const rawCat = String((item as { category?: unknown }).category || '').trim();
        const category =
          rawCat === '电影' || rawCat === '剧集' || rawCat === '动漫' || rawCat === '纪录片'
            ? rawCat
            : undefined;
        cleanedRoots.push({ cid, name, category });
        if (cleanedRoots.length >= 20) break;
      }
      store.cfg.cloud_scan_extra_roots = cleanedRoots;
    }
    if (
      body.instant_virtual_source === 'douban' ||
      body.instant_virtual_source === 'hybrid' ||
      body.instant_virtual_source === 'tmdb'
    ) {
      store.cfg.instant_virtual_source = body.instant_virtual_source;
    }
    if (
      body.emby_server_mode === 'proxy' ||
      body.emby_server_mode === 'standalone' ||
      body.emby_server_mode === 'pure_standalone'
    ) {
      const normalizedMode = body.emby_server_mode === 'proxy' ? 'proxy' : 'pure_standalone';
      store.cfg.emby_server_mode = normalizedMode;
      if (normalizedMode === 'pure_standalone' && store.getStandaloneCloudTitles().length > 0) {
        store.syncCloudLibraryAsTruthSource();
      }
    }
    if (body.poster_delivery_mode === 'smart_302' || body.poster_delivery_mode === 'proxy_cache') {
      store.cfg.poster_delivery_mode = body.poster_delivery_mode;
    }
    if (
      body.strm_nfo_mode === 'off' ||
      body.strm_nfo_mode === 'episode_group_only' ||
      body.strm_nfo_mode === 'all'
    ) {
      store.cfg.strm_nfo_mode = body.strm_nfo_mode;
    }
    if (typeof body.emby_standalone_server_name === 'string' && body.emby_standalone_server_name.trim()) {
      store.cfg.emby_standalone_server_name = body.emby_standalone_server_name.trim().slice(0, 60);
    }
    if (typeof body.emby_standalone_username === 'string' && body.emby_standalone_username.trim()) {
      const uname = body.emby_standalone_username.trim();
      if (!/^[A-Za-z0-9._-]{2,32}$/.test(uname)) {
        res.status(400).json({ ok: false, msg: '独立 Emby 用户名需为 2-32 位字母、数字或 ._- 字符' });
        return;
      }
      store.cfg.emby_standalone_username = uname;
    }

    if (typeof body.checkin_115_at === 'string' && body.checkin_115_at.trim() !== '') {
      const hm = body.checkin_115_at.trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hm)) {
        res.status(400).json({ ok: false, msg: '115 每日签到时间格式无效，请使用 HH:MM（如 08:30）' });
        return;
      }
      store.cfg.checkin_115_at = hm;
    }

    const requiredStringFields = [
      'done_action',
      'cdir_cid',
      'cdir_path',
      'library_root_cid',
      'library_root_path',
      'ali_parent_id',
      'ali_path',
      'tmdb_base',
      'llm_base',
      'llm_model',
      'wecom_touser',
      'wecom_proxy',
      'strm_dir',
      'strm_base_url',
      'job_daily_at',
    ] as const;

    for (const k of requiredStringFields) {
      if (typeof body[k] === 'string' && body[k].trim() !== '') {
        (store.cfg as unknown as Record<string, unknown>)[k] = body[k].trim();
      }
    }

    store.syncJobsWithConfig();

    if (typeof body.tmdb_proxy === 'string') {
      const rawProxy = body.tmdb_proxy.trim();
      const maskedCurrent = maskProxyUrlForDisplay(store.cfg.tmdb_proxy || '');
      if (rawProxy === '') {
        store.cfg.tmdb_proxy = '';
      } else if (rawProxy !== maskedCurrent) {
        const chk = validateTmdbProxyUrl(rawProxy);
        if (chk.ok) store.cfg.tmdb_proxy = chk.normalized;
      }
    }
    if (typeof body.tmdb_image_base === 'string') {
      const chk = validateTmdbImageBase(body.tmdb_image_base.trim());
      if (chk.ok) store.cfg.tmdb_image_base = chk.normalized;
    }

    if (typeof body.instant_search_prefix === 'string' && body.instant_search_prefix.trim() !== '') {
      const prefix = body.instant_search_prefix.trim();
      if (prefix.length > 8 || /\s/.test(prefix)) {
        res.status(400).json({ ok: false, msg: '搜索触发前缀不能包含空格且不超过 8 个字符（推荐 @ 或 搜:）' });
        return;
      }
      store.cfg.instant_search_prefix = prefix;
    }

    if (typeof body.instant_temp_subdir === 'string' && body.instant_temp_subdir.trim() !== '') {
      const safeSub = sanitizeFsSegment(body.instant_temp_subdir.trim());
      if (!safeSub || safeSub === '.' || safeSub === '..') {
        res.status(400).json({ ok: false, msg: '临时点播子目录名无效（推荐 _temp）' });
        return;
      }
      store.cfg.instant_temp_subdir = safeSub;
    }

    if (body.strm_redirect_mode === '302' || body.strm_redirect_mode === 'proxy') {
      store.cfg.strm_redirect_mode = body.strm_redirect_mode;
    }
    if (
      body.wecom_style === 'news' ||
      body.wecom_style === 'mpnews' ||
      body.wecom_style === 'textcard' ||
      body.wecom_style === 'text'
    ) {
      store.cfg.wecom_style = body.wecom_style;
    }

    if (body.llm_profile_mode === 'auto' || body.llm_profile_mode === 'small' || body.llm_profile_mode === 'large') {
      store.cfg.llm_profile_mode = body.llm_profile_mode;
    }
    if (typeof body.llm_web_search_enable === 'boolean') {
      store.cfg.llm_web_search_enable = body.llm_web_search_enable;
    }
    if (
      body.llm_search_provider === 'builtin' ||
      body.llm_search_provider === 'tavily' ||
      body.llm_search_provider === 'serper' ||
      body.llm_search_provider === 'searxng' ||
      body.llm_search_provider === 'bocha'
    ) {
      store.cfg.llm_search_provider = body.llm_search_provider;
    }

    // Optional fields that users can explicitly clear
    const optionalStringFields = [
      'emby_url',
      'pansou_url',
      'exclude_words',
      'noise_words',
      'cloud_scan_exclude_dirs',
      'llm_search_url',
      'wecom_corpid',
      'wecom_agentid',
      'public_url',
    ] as const;

    for (const k of optionalStringFields) {
      if (typeof body[k] === 'string') {
        (store.cfg as unknown as Record<string, unknown>)[k] = body[k].trim();
      }
    }

    if (body.category_dirs && typeof body.category_dirs === 'object') {
      const cd = body.category_dirs;
      store.cfg.category_dirs = {
        movie: String(cd.movie || store.cfg.category_dirs.movie).trim(),
        tv: String(cd.tv || store.cfg.category_dirs.tv).trim(),
        anime: String(cd.anime || store.cfg.category_dirs.anime).trim(),
        documentary: String(cd.documentary || store.cfg.category_dirs.documentary).trim(),
      };
    }

    if (typeof body.tmdb_api_key === 'string' && body.tmdb_api_key.trim()) {
      store.secrets.tmdb_api_key = body.tmdb_api_key.trim();
    }
    if (typeof body.emby_api_key === 'string' && body.emby_api_key.trim()) {
      store.secrets.emby_api_key = body.emby_api_key.trim();
    }
    if (typeof body.emby_standalone_password === 'string' && body.emby_standalone_password.trim()) {
      const rawPwd = body.emby_standalone_password.trim();
      if (rawPwd.length < 4 || rawPwd.length > 128) {
        res.status(400).json({ ok: false, msg: '独立 Emby 登录密码长度需在 4-128 位之间' });
        return;
      }
      store.secrets.emby_standalone_password_hash = hashStandalonePassword(rawPwd);
      // Invalidate old sessions when password changes
      store.saveStandaloneSessions([]);
    }
    if (typeof body.llm_api_key === 'string' && body.llm_api_key.trim()) {
      store.secrets.llm_api_key = body.llm_api_key.trim();
    }
    if (typeof body.llm_search_api_key === 'string' && body.llm_search_api_key.trim()) {
      store.secrets.llm_search_api_key = body.llm_search_api_key.trim();
    }
    if (typeof body.wecom_secret === 'string' && body.wecom_secret.trim()) {
      store.secrets.wecom_secret = body.wecom_secret.trim();
    }
    if (typeof body.ext_tokens === 'string' && body.ext_tokens.trim()) {
      store.secrets.ext_tokens = body.ext_tokens
        .split(',')
        .map((s: string) => s.trim())
        .filter(Boolean);
    }

    store.syncTmdbNetworkConfig();
    embyProxyManager.clearMediaCache();
    await reconcileEmbyProxy();
    store.addLog('INFO', '保存配置', '系统配置已持久化写入本地 SQLite 数据库');
    store.persist({ immediate: true });
    res.json({ ok: true, cfg: store.getSafeConfig() });
  });

  // Dedicated TMDB connectivity test (verifies API + poster reachability through optional TMDB-only proxy)
  app.post('/api/test/tmdb', async (req, res) => {
    const body = req.body || {};
    const apiKey =
      typeof body.tmdb_api_key === 'string' && body.tmdb_api_key.trim()
        ? body.tmdb_api_key.trim()
        : store.secrets.tmdb_api_key.trim();
    if (!apiKey) {
      res.status(400).json({ ok: false, msg: '请先填写或保存 TMDB API Key' });
      return;
    }

    const base = (typeof body.tmdb_base === 'string' && body.tmdb_base.trim()
      ? body.tmdb_base.trim()
      : store.cfg.tmdb_base || 'https://api.themoviedb.org/3'
    ).replace(/\/+$/, '');
    const baseChk = validateServiceUrl(base, { allowLan: true });
    if (!baseChk.ok) {
      res.status(400).json({ ok: false, msg: `TMDB 接口基址无效：${baseChk.reason}` });
      return;
    }

    let proxyUrl = store.cfg.tmdb_proxy || '';
    if (typeof body.tmdb_proxy === 'string') {
      const rawP = body.tmdb_proxy.trim();
      const maskedCur = maskProxyUrlForDisplay(store.cfg.tmdb_proxy || '');
      if (rawP === '') {
        proxyUrl = '';
      } else if (rawP !== maskedCur) {
        const pChk = validateTmdbProxyUrl(rawP);
        if (!pChk.ok) {
          res.status(400).json({ ok: false, msg: `TMDB 专用代理无效：${pChk.reason}` });
          return;
        }
        proxyUrl = pChk.normalized;
      }
    }

    const imgBaseRaw =
      typeof body.tmdb_image_base === 'string' && body.tmdb_image_base.trim()
        ? body.tmdb_image_base.trim()
        : store.cfg.tmdb_image_base || 'https://image.tmdb.org';
    const imgChk = validateTmdbImageBase(imgBaseRaw);
    if (!imgChk.ok) {
      res.status(400).json({ ok: false, msg: `TMDB 图片基址无效：${imgChk.reason}` });
      return;
    }

    const t0 = Date.now();
    try {
      const u = new URL(`${base}/search/tv`);
      u.searchParams.set('language', 'zh-CN');
      u.searchParams.set('query', '三体');
      u.searchParams.set('page', '1');
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (apiKey.length > 60 && apiKey.includes('.')) {
        headers.Authorization = `Bearer ${apiKey}`;
      } else {
        u.searchParams.set('api_key', apiKey);
      }

      const apiResp = await tmdbFetch(u.toString(), { headers, timeoutMs: 10000 }, proxyUrl);
      const apiMs = Date.now() - t0;
      if (!apiResp.ok) {
        res.json({
          ok: false,
          latencyMs: apiMs,
          msg: `TMDB 接口返回 HTTP ${apiResp.status}${proxyUrl ? `（经代理 ${maskProxyUrlForDisplay(proxyUrl)}）` : ''}`,
        });
        return;
      }
      const json = (await apiResp.json().catch(() => null)) as {
        results?: Array<{ poster_path?: string }>;
      } | null;
      const results = json?.results || [];
      const samplePoster = results.find((r) => typeof r.poster_path === 'string' && r.poster_path)?.poster_path || '';

      let imgNote = '';
      if (samplePoster) {
        const imgUrl = buildTmdbImageUrl('w500', samplePoster, imgChk.normalized);
        try {
          const imgRes = await tmdbFetch(imgUrl, { method: 'HEAD', timeoutMs: 8000 }, proxyUrl);
          imgNote = imgRes.ok ? ' · 海报图床连通正常' : ` · 海报图床 HTTP ${imgRes.status}`;
        } catch (imgErr) {
          imgNote = ` · 海报图床不可达（${(imgErr as Error).message}）`;
        }
      }

      const proxyTag = proxyUrl ? `（仅 TMDB 走代理 ${maskProxyUrlForDisplay(proxyUrl)}）` : '（直连）';
      res.json({
        ok: true,
        latencyMs: apiMs,
        msg: `TMDB 接口连通成功 ${proxyTag} · 延迟 ${apiMs}ms · 命中 ${results.length} 条${imgNote}`,
      });
    } catch (err) {
      res.json({
        ok: false,
        latencyMs: Date.now() - t0,
        msg: `TMDB 连通失败：${(err as Error).message}`,
      });
    }
  });

  app.post('/api/system/clear_demo', (_req, res) => {
    store.clearDemoData();
    res.json({ ok: true, msg: '已清空预置示例数据，当前已切换为纯净生产空库（配置与网盘凭据已保留）' });
  });

  app.get('/api/system/backup', (_req, res) => {
    const backup = store.exportBackup();
    res.setHeader('Content-Disposition', 'attachment; filename="cloudsub-backup.json"');
    res.json(backup);
  });

  app.post('/api/system/backup/restore', (req, res) => {
    const result = store.restoreBackup(req.body);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/llm/test', async (_req, res) => {
    const chk = validateServiceUrl(store.cfg.llm_base, { allowLan: true });
    if (!chk.ok) {
      res.status(400).json({ ok: false, model: store.cfg.llm_model, reply: `地址被安全策略拦截：${chk.reason}` });
      return;
    }
    const result = await callLlmReal({
      base: store.cfg.llm_base,
      model: store.cfg.llm_model,
      apiKey: store.secrets.llm_api_key,
      prompt: '请只回复一行中文：CloudSub 连通正常。',
    });
    store.addLog(result.ok ? 'INFO' : 'WARN', 'LLM 自检', `${store.cfg.llm_model}：${result.reply.slice(0, 120)}`);
    store.persist();
    res.status(result.ok ? 200 : 502).json({
      ok: result.ok,
      model: store.cfg.llm_model,
      base: store.cfg.llm_base,
      reply: result.reply,
    });
  });

  app.post('/api/wecom/notify', async (req, res) => {
    const mode = req.body?.mode === 'all_styles' ? 'all_styles' : 'single';
    const rawStyle = req.body?.style;
    const requestedStyle: WecomMsgStyle =
      rawStyle === 'news' || rawStyle === 'mpnews' || rawStyle === 'textcard' || rawStyle === 'text'
        ? rawStyle
        : store.cfg.wecom_style || 'news';

    const realPoster =
      store.subs.find((s) => s.poster && /^https?:\/\//.test(s.poster))?.poster ||
      store.rankings.find((r) => r.poster && /^https?:\/\//.test(r.poster))?.poster ||
      '';

    const baseSendCfg = {
      corpid: store.cfg.wecom_corpid,
      secret: store.secrets.wecom_secret,
      agentid: store.cfg.wecom_agentid,
      touser: store.cfg.wecom_touser,
      proxy: store.cfg.wecom_proxy,
    };

    if (mode === 'all_styles') {
      const styles: Array<{ key: WecomMsgStyle; short: string }> = [
        { key: 'news', short: '1/4 海报大图' },
        { key: 'mpnews', short: '2/4 详情图文' },
        { key: 'textcard', short: '3/4 极简卡片' },
        { key: 'text', short: '4/4 结构化文本' },
      ];
      const results: Array<{ style: WecomMsgStyle; ok: boolean; actualStyle: WecomMsgStyle; msg: string }> = [];
      for (let i = 0; i < styles.length; i++) {
        const s = styles[i];
        const notice = buildSampleArchiveNotice({
          embyUrl: store.cfg.emby_url,
          publicUrl: store.cfg.public_url,
          styleLabel: s.short,
          posterUrl: realPoster || undefined,
        });
        const r = await sendWecomRichReal({ ...baseSendCfg, style: s.key }, notice);
        results.push({ style: s.key, ...r });
        if (!r.ok && i === 0 && /未配置|token|无效/.test(r.msg)) {
          break;
        }
        if (i < styles.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
      }
      const okCount = results.filter((r) => r.ok).length;
      const summaryMsg =
        okCount === styles.length
          ? '已依次发送全部 4 版微信兼容排版（海报大图 / 详情图文 / 极简卡片 / 结构化文本），请在微信中对比查看'
          : okCount > 0
            ? `已发送 ${okCount}/${styles.length} 版预览：${results.filter((r) => !r.ok).map((r) => r.msg).join('；')}`
            : results[0]?.msg || '发送失败';
      store.addLog(okCount > 0 ? 'INFO' : 'WARN', '企微推送', summaryMsg);
      store.persist();
      res.status(okCount > 0 ? 200 : 400).json({ ok: okCount > 0, results, msg: summaryMsg });
      return;
    }

    const useSample = req.body?.sample !== false;
    const notice = useSample
      ? buildSampleArchiveNotice({
          embyUrl: store.cfg.emby_url,
          publicUrl: store.cfg.public_url,
          styleLabel: WECOM_STYLE_LABELS[requestedStyle].split(' ')[0],
          posterUrl: realPoster || undefined,
        })
      : {
          kind: 'test' as const,
          badge: '通知测试',
          title: String(req.body?.title || '云影订阅测试通知'),
          subtitle: String(req.body?.text || `发送时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`),
          posterUrl: realPoster || undefined,
          jumpUrl: store.cfg.public_url || store.cfg.emby_url,
          btnText: '查看面板',
          fields: [
            { label: '当前风格', value: WECOM_STYLE_LABELS[requestedStyle], icon: '🎨', highlight: true },
            { label: '发送时间', value: new Date().toLocaleString('zh-CN', { hour12: false }), icon: '🕒' },
          ],
          footer: '云影订阅 CloudSub',
        };

    const result = await sendWecomRichReal({ ...baseSendCfg, style: requestedStyle }, notice);
    store.addLog(result.ok ? 'INFO' : 'WARN', '企微推送', result.msg);
    store.persist();
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/system/diagnostics', async (_req, res) => {
    const result = await store.runSystemDiagnosticsReal();
    res.json(result);
  });

  app.get('/api/audit/state', (_req, res) => {
    res.json({ ok: true, ...store.getFunctionalAuditState() });
  });

  app.post('/api/audit/start', (req, res) => {
    const body = req.body || {};
    const result = store.startFunctionalAudit({
      mode: body.mode === 'full' ? 'full' : 'incremental',
      aiEnabled: typeof body.aiEnabled === 'boolean' ? body.aiEnabled : undefined,
      aiScope: body.aiScope === 'all_batches' ? 'all_batches' : 'suspects_only',
      profileOverride:
        body.profileOverride === 'auto' || body.profileOverride === 'small' || body.profileOverride === 'large'
          ? body.profileOverride
          : undefined,
      allowTools: typeof body.allowTools === 'boolean' ? body.allowTools : undefined,
    });
    res.status(result.ok ? 200 : 409).json(result);
  });

  app.post('/api/audit/stop', (_req, res) => {
    res.json(store.stopFunctionalAudit());
  });

  app.post('/api/audit/finding/ignore', (req, res) => {
    const findingId = String(req.body?.findingId || '').trim();
    const ignored = req.body?.ignored !== false;
    if (!findingId) {
      res.status(400).json({ ok: false, msg: '缺少 findingId' });
      return;
    }
    const result = store.ignoreFunctionalAuditFinding(findingId, ignored);
    res.status(result.ok ? 200 : 404).json(result);
  });

  app.post('/api/audit/finding/queue-rectify', async (req, res) => {
    const body = req.body || {};
    const findingId = String(body.findingId || '').trim();
    if (!findingId) {
      res.status(400).json({ ok: false, msg: '缺少 findingId' });
      return;
    }
    const result = await store.queueFunctionalAuditFindingToRectify({
      findingId,
      tmdbId: body.tmdbId !== undefined ? Number(body.tmdbId) : undefined,
      mediaType: body.mediaType === 'movie' || body.mediaType === 'tv' ? body.mediaType : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      year: typeof body.year === 'string' ? body.year : undefined,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/audit/watermarks/reset', (_req, res) => {
    const result = store.resetFunctionalAuditWatermarks();
    res.status(result.ok ? 200 : 409).json(result);
  });

  app.post('/api/audit/test-search', async (req, res) => {
    const query = typeof req.body?.query === 'string' ? req.body.query : undefined;
    const result = await store.testLlmWebSearchReal(query);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/audit/report', async (req, res) => {
    const focusKeyword = typeof req.query.focus === 'string' ? req.query.focus.trim().slice(0, 80) : '';
    const includeDiagnostics = req.query.includeDiagnostics !== '0' && req.query.includeDiagnostics !== 'false';
    const download = req.query.download === '1' || req.query.download === 'true';
    const format = req.query.format === 'json' ? 'json' : 'md';
    try {
      const report = await store.buildReadOnlySelfCheckReportReal({
        focusKeyword,
        includeDiagnostics,
      });
      if (download) {
        const ext = format === 'json' ? 'json' : 'md';
        res.setHeader(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(`${report.fileNameBase}.${ext}`)}`
        );
        if (format === 'json') {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.send(JSON.stringify(report.json, null, 2));
        } else {
          res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
          res.send(report.markdown);
        }
        return;
      }
      res.json({ ok: true, ...report });
    } catch (err) {
      res.status(500).json({ ok: false, msg: `生成只读报告失败：${(err as Error).message}` });
    }
  });

  app.post('/api/settings/ext_tokens/generate', (req, res) => {
    const readonly = Boolean(req.body?.readonly);
    const created = store.generateExtToken(readonly);
    res.json({ ok: true, ...created });
  });

  app.post('/api/settings/ext_tokens/clear', (_req, res) => {
    store.clearExtTokens();
    res.json({ ok: true, msg: '已清空全部对外 API Token' });
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, error: '请求的接口不存在' });
  });

  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const e = err as { status?: number; statusCode?: number; type?: string; message?: string };
    if (e?.type === 'entity.parse.failed' || e?.status === 400) {
      res.status(400).json({ ok: false, error: '请求体 JSON 格式不正确' });
      return;
    }
    if (e?.type === 'entity.too.large' || e?.status === 413) {
      res.status(413).json({ ok: false, error: '请求体大小超出限制' });
      return;
    }
    console.error(`[CloudSub] Unhandled error on ${req.method} ${req.originalUrl}:`, err);
    if (req.path.startsWith('/api')) {
      res.status(500).json({ ok: false, error: '服务器内部处理异常，请查看运行日志' });
      return;
    }
    res.status(500).send('Internal Server Error');
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const distAssetsDir = path.join(distDir, 'assets');
    const assetsImgDir = path.resolve(__dirname, 'src/assets/images');
    if (fs.existsSync(assetsImgDir)) {
      app.use('/src/assets/images', express.static(assetsImgDir, { maxAge: '7d' }));
    }
    if (fs.existsSync(distAssetsDir)) {
      app.use(
        '/assets',
        createPrecompressedStaticMiddleware(distAssetsDir, { maxAgeSec: 30 * 86400, immutable: true }),
        express.static(distAssetsDir, { maxAge: '30d', immutable: true })
      );
    }
    app.use(
      createPrecompressedStaticMiddleware(distDir, { maxAgeSec: 0 }),
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get('*', (req, res, next) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        // Serve pre-compressed index.html if available (0 CPU)
        const pre = createPrecompressedStaticMiddleware(distDir, { maxAgeSec: 0 });
        const origUrl = req.url;
        req.url = '/index.html';
        pre(req, res, () => {
          req.url = origUrl;
          res.setHeader('Cache-Control', 'no-cache');
          res.sendFile(indexHtml);
        });
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
      void next;
    });
  }

  let stopScheduler: (() => void) | null = null;
  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[CloudSub] Server running on http://0.0.0.0:${PORT} (DB: ${store.db.dbPath})`);
    stopScheduler = startBackgroundScheduler();
    reconcileEmbyProxy().catch((err) => {
      console.error('[CloudSub] Emby 302 Proxy init error:', err);
    });
  });

  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[CloudSub] Received ${signal}, stopping scheduler/proxy and flushing SQLite state...`);
    try {
      stopScheduler?.();
    } catch {
      // ignore scheduler stop error
    }
    const finishExit = () => {
      try {
        store.flushPersist();
      } catch (err) {
        console.error('[CloudSub] Error flushing SQLite during shutdown:', err);
      }
      try {
        store.db.close();
      } catch {
        // ignore close error
      }
      process.exit(0);
    };
    // Force exit after 4s in case keep-alive sockets hang
    const forceTimer = setTimeout(finishExit, 4000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();

    Promise.allSettled([
      embyProxyManager.stop(),
      new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      }),
    ]).finally(() => {
      clearTimeout(forceTimer);
      finishExit();
    });
  };

  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('beforeExit', () => {
    store.flushPersist();
  });
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    console.error('[CloudSub] Unhandled promise rejection:', reason);
    try {
      store.addLog('ERROR', '系统异常', `捕获未处理异步异常：${msg.slice(0, 200)}`);
    } catch {
      // ignore secondary log error
    }
  });
}

startServer().catch((err) => {
  console.error('[CloudSub] Failed to start server:', err);
  process.exit(1);
});
