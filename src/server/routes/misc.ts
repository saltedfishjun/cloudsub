import type { Express } from 'express';
import {
  clean115EmptyDirsReal,
  detectTmdbCrossFormatConflictReal,
} from '../drivers.ts';
import {
  classifyMediaCategory,
  evaluateMatchAndNaming,
  parseWordsReplaceText,
  WORDS_REPLACE_DEFAULT,
} from '../matcher.ts';
import type {
  LogLevel,
  MediaCategory,
  MediaRegion,
} from '../../types/cloudsub.ts';
import type { BaseRouteDeps } from './types.ts';
import { formatScheduleWarmSummary } from '../store/subscription.ts';

export function registerMiscRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store } = deps;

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
      } else if (key === 'offline_sync') {
        const offRes = await store.pollOfflineTasksReal({ triggerArchive: true });
        job.last_status = offRes.ok ? 'ok' : 'warn';
        job.last_summary = offRes.msg;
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
      } else if (key === 'schedule_warm') {
        if (!store.secrets.tmdb_api_key.trim()) {
          job.last_status = 'warn';
          job.last_summary = '未配置 TMDB API Key，跳过排期缓存预热';
        } else {
          const warmRes = await store.runScheduleWarmBatch({ force: false, maxSubs: 10 });
          job.last_status = warmRes.failed > 0 && warmRes.refreshed === 0 ? 'warn' : 'ok';
          job.last_summary = formatScheduleWarmSummary(warmRes);
        }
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
}
