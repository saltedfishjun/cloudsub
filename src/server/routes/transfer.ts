import type { Express } from 'express';
import { fetchTmdbDetail, isValidMagnetUrl, runWith115Priority } from '../drivers.ts';
import { isSafeExternalUrlAsync } from '../store.ts';
import type { MediaRegion } from '../../types/cloudsub.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerTransferRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store } = deps;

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
    const isMagnet = isValidMagnetUrl(url);
    if (!isMagnet) {
      const urlCheck = await isSafeExternalUrlAsync(url);
      if (!url || !urlCheck.ok) {
        res.status(400).json({ ok: false, msg: urlCheck.reason || '分享链接无效' });
        return;
      }
    }
    const cloud: '115' | 'aliyun' =
      !isMagnet && (req.body?.cloud === 'aliyun' || /alipan\.com|aliyundrive\.com/i.test(url))
        ? 'aliyun'
        : '115';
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
      !isMagnet &&
      ((!sub && (!resolvedTmdbId || !resolvedTitle)) ||
        bundleMode === 'split_pending' ||
        bundleMode === 'archive_all');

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

    const explicitSource =
      req.body?.source === 'mikan'
        ? 'mikan'
        : req.body?.source === 'pansou'
          ? 'pansou'
          : undefined;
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
        source: explicitSource,
        url,
        pw,
        note: rawNote || `${resolvedTitle}${resolvedYear ? ` (${resolvedYear})` : ''} 手动喂链`,
        score: Number(req.body?.score || 0.96),
        allowDeadRetry: true,
      })
    );
    if (!result.ok) {
      res.status(502).json({ ok: false, msg: result.msg });
      return;
    }
    res.json({ ok: true, msg: result.msg, record: result.record });
  });
}
