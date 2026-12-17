import type { Express } from 'express';
import {
  extractMagnetInfoHash,
  isValidCloudShareUrl,
  isValidMagnetUrl,
  runWith115Priority,
  searchTmdb,
  verifyShareLinkAliveReal,
} from '../drivers.ts';
import { sendJsonWithEtag } from '../httpCompression.ts';
import {
  buildCompanionTmdbQueries,
  isGenericCompanionContainerFolder,
  parseWordsReplaceText,
  scoreCompanionTmdbCandidate,
} from '../matcher.ts';
import type { Subscription } from '../../types/cloudsub.ts';
import type { BaseRouteDeps } from './types.ts';
import { parseReviewSourceFilter, resolvePendingItemSource } from '../../lib/reviewSource.ts';

export function registerPendingRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store } = deps;

  app.get('/api/pending', (req, res) => {
    const source = parseReviewSourceFilter(req.query.source);
    sendJsonWithEtag(req, res, {
      items: store.getPendingWaitItems({ source }),
      history: store.getPendingHistoryItems(150, { source }),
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
      const isMagnet = isValidMagnetUrl(String(item.url || '').trim());
      // Reuse recent live-check result (<= 24h) so background-verified pending items transfer immediately without redundant re-check
      if (!item.from_staging && !isMagnet) {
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

        const resolvedSub = await store.resolveOrCreateSubscriptionWithSpecialMerge({
          tmdb_id: item.tmdb_id || 700000 + item.id,
          media_type: item.media_type,
          title: item.title,
          year: item.year,
          poster: item.poster,
          fileNameOnly: item.staging_files?.find((f) => !f.isSubtitle)?.name,
          parentHint: item.source_sub_title || undefined,
        });
        const sub = resolvedSub.sub;
        if (!resolvedSub.mergedToMainTv) {
          await store.enrichSubscriptionMetadata(sub);
        }
        item.sub_id = sub.id;
        if (resolvedSub.mergedToMainTv) {
          item.tmdb_id = sub.tmdb_id;
          item.media_type = 'tv';
        }

        if (item.from_staging && store.secrets.cookie115.trim()) {
          const outcome = await tryDirectStagingArchive(sub, !resolvedSub.mergedToMainTv);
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
          source: resolvePendingItemSource(item),
          url: item.url,
          pw: item.pw,
          note: item.note,
          score: item.score,
          prelistedAliFiles,
          targetFolderHint: aliTargetFolderHint,
          allowDeadRetry: true,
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
          msg: result.offlineQueued
            ? `已订阅《${sub.official || sub.title}》并提交 115 云下载：${result.msg}`
            : `已订阅《${sub.official || sub.title}》并完成归档：${result.record?.archive_path || ''}`,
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
        source: resolvePendingItemSource(item),
        url: item.url,
        pw: item.pw,
        note: item.note,
        score: item.score,
        prelistedAliFiles,
        targetFolderHint: aliTargetFolderHint,
        allowDeadRetry: true,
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
    const source = parseReviewSourceFilter(req.query.source);
    sendJsonWithEtag(req, res, { items: store.getEnrichedSuspects({ source }) });
  });

  app.post('/api/suspect/clear', (req, res) => {
    const id = Number(req.body?.id || 0);
    const idx = store.suspects.findIndex((s) => s.id === id || s.sub_id === id);
    if (idx === -1) {
      res.status(404).json({ ok: false, msg: '未找到对应疑似误判记录' });
      return;
    }
    const [removed] = store.suspects.splice(idx, 1);
    store.clearSubscriptionSuspect(removed.sub_id, true);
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
    const slice = rows.slice(off, off + lim);
    // Live backfill legacy magnet FoundRecord rows missing explicit `source` via offlineTasks BTIH lookup
    let offlineSourceByHash: Map<string, 'mikan' | 'pansou' | 'manual'> | null = null;
    const enriched = slice.map((r) => {
      if (r.source || !isValidMagnetUrl(r.url)) return r;
      if (!offlineSourceByHash) {
        offlineSourceByHash = new Map<string, 'mikan' | 'pansou' | 'manual'>();
        for (const task of store.offlineTasks) {
          const h = (task.info_hash || extractMagnetInfoHash(task.magnet || '')).toLowerCase();
          if (!h || offlineSourceByHash.has(h)) continue;
          offlineSourceByHash.set(
            h,
            task.source === 'mikan'
              ? 'mikan'
              : task.source === 'pansou'
                ? 'pansou'
                : 'manual'
          );
        }
      }
      const h = extractMagnetInfoHash(r.url).toLowerCase();
      const inferred = h ? offlineSourceByHash.get(h) : undefined;
      return inferred ? { ...r, source: inferred } : r;
    });
    res.json({
      total: rows.length,
      items: enriched,
    });
  });
}
