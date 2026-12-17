import { clean115EmptyDirsReal, hasActive115Receive } from './drivers.ts';
import { evaluateSubscriptionPollingTier } from '../lib/pollingTier.ts';
import { formatScheduleWarmSummary } from './store/subscription.ts';
import { store } from './store.ts';

const SCHEDULER_TICK_MS = 30_000;
const SCHEDULER_STARTUP_DELAY_MS = 10_000;

/**
 * Per-job maximum allowed in-flight duration before the stale-lock watchdog
 * reclaims the lock so a permanently stalled upstream call can never freeze
 * that job (or any other job) forever.
 */
const JOB_MAX_DURATION_SEC: Record<string, number> = {
  watchdog: 45 * 60,
  cloud_scan: 45 * 60,
  strm_sync: 45 * 60,
  emby_sync: 20 * 60,
  staging_auto: 20 * 60,
  offline_sync: 10 * 60,
  ai: 20 * 60,
  cover_auto: 20 * 60,
  clean_empty: 10 * 60,
  skipwatch: 10 * 60,
  instant_cleanup: 10 * 60,
  checkin_115: 10 * 60,
  daily: 10 * 60,
  schedule_warm: 10 * 60,
  specials_merge: 20 * 60,
};

interface ActiveRunMeta {
  startedAt: number;
  runId: number;
}

const activeRuns = new Map<string, ActiveRunMeta>();
const memLastAttempt: Record<string, number> = {};
let nextRunSeq = 1;
let lastLowSpecMaintAt = 0;

function nowSecNow(): number {
  return Math.floor(Date.now() / 1000);
}

function getEffectiveLastRun(key: string): number {
  const persisted = store.jobs.find((j) => j.key === key)?.last_run_at || 0;
  const mem = memLastAttempt[key] || 0;
  return Math.max(persisted, mem);
}

function getShanghaiNow(): { ymd: string; hm: string } {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year')?.value || '';
    const m = parts.find((p) => p.type === 'month')?.value || '';
    const d = parts.find((p) => p.type === 'day')?.value || '';
    const hh = parts.find((p) => p.type === 'hour')?.value || '00';
    const mm = parts.find((p) => p.type === 'minute')?.value || '00';
    if (y && m && d) {
      return { ymd: `${y}-${m}-${d}`, hm: `${hh === '24' ? '00' : hh}:${mm}` };
    }
  } catch {
    // Safe to ignore: Intl.DateTimeFormat('Asia/Shanghai') only throws RangeError on minimal ICU builds without tzdata; fall back to UTC ISO string.
  }
  const iso = new Date().toISOString();
  return { ymd: iso.slice(0, 10), hm: iso.slice(11, 16) };
}

/**
 * Reclaims any in-flight job lock that has exceeded its per-job maximum duration
 * so a stalled upstream call can never leave a job stuck in "running" for hours.
 */
function reclaimStaleRunningJobs(now: number): void {
  let mutated = false;
  for (const job of store.jobs) {
    if (!store.isJobRunning(job.key)) continue;
    const startedAt = store.getJobRunningSince(job.key) || activeRuns.get(job.key)?.startedAt || 0;
    const maxDur = JOB_MAX_DURATION_SEC[job.key] || 20 * 60;
    if (startedAt > 0 && now - startedAt >= maxDur) {
      activeRuns.delete(job.key);
      store.setJobRunning(job.key, null);
      memLastAttempt[job.key] = now;
      const msg = `定时任务「${job.name}」运行超过 ${Math.round(maxDur / 60)} 分钟未返回，已自动释放调度锁并顺延至下个周期`;
      store.addLog('WARN', '后台调度器', msg);
      job.last_run_at = now;
      job.last_status = 'warn';
      job.last_summary = msg;
      mutated = true;
    }
  }
  if (mutated) {
    store.syncJobsWithConfig();
    try {
      store.persist();
    } catch (err) {
      // Non-fatal so the scheduler tick continues, but log the state persistence failure after reclaiming stale jobs.
      console.warn('[CloudSub:scheduler] Failed to persist state after reclaiming stale jobs:', err);
    }
  }
}

/**
 * Launches a single scheduled job independently (non-blocking relative to all
 * other jobs) while guaranteeing:
 * 1. Per-job re-entrancy protection via `store.setJobRunning`.
 * 2. Both success and exception paths update `job.last_run_at`, `last_status`,
 *    `last_summary`, `syncJobsWithConfig()`, and `persist()` so `memLastAttempt`
 *    and `job.last_run_at` never desync.
 */
function launchJob(
  jobKey: string,
  stepName: string,
  fn: () => Promise<void> | void
): Promise<void> {
  const startedAt = nowSecNow();
  const runId = nextRunSeq++;
  activeRuns.set(jobKey, { startedAt, runId });
  store.setJobRunning(jobKey, startedAt);
  memLastAttempt[jobKey] = startedAt;
  store.syncJobsWithConfig();

  const task = (async () => {
    try {
      await fn();
      const doneAt = nowSecNow();
      memLastAttempt[jobKey] = doneAt;
      const job = store.jobs.find((j) => j.key === jobKey);
      if (job && (job.last_run_at || 0) < startedAt) {
        job.last_run_at = doneAt;
      }
    } catch (err) {
      const failedAt = nowSecNow();
      const errMsg = (err as Error)?.message || String(err);
      memLastAttempt[jobKey] = failedAt;
      store.addLog('WARN', '后台调度器', `定时任务「${stepName}」执行异常：${errMsg}`);
      const job = store.jobs.find((j) => j.key === jobKey);
      if (job) {
        job.last_run_at = failedAt;
        job.last_status = 'warn';
        job.last_summary = `后台执行异常：${errMsg}`;
      }
    } finally {
      const cur = activeRuns.get(jobKey);
      if (cur && cur.runId === runId) {
        activeRuns.delete(jobKey);
        store.setJobRunning(jobKey, null);
      }
      store.syncJobsWithConfig();
      try {
        store.persist();
      } catch (err) {
        // Do not throw out of finally (would mask job completion/error), but log the state persistence failure.
        console.warn(`[CloudSub:scheduler] Failed to persist state after job "${jobKey}":`, err);
      }
    }
  })();

  // Attach a no-op catch so non-awaited background launches never emit unhandled rejections
  task.catch(() => {});
  return task;
}

export interface ScheduledTickOptions {
  /** When true, awaits all jobs launched during this tick before resolving (useful for tests). */
  awaitAll?: boolean;
  /** Optional clock override (epoch seconds) for deterministic unit tests. */
  nowSecOverride?: number;
}

export async function runScheduledTick(opts?: ScheduledTickOptions): Promise<string[]> {
  const now = opts?.nowSecOverride ?? nowSecNow();

  // Always run lightweight hourly low-spec memory & SQLite WAL housekeeping (even when polling jobs are paused)
  if (now - lastLowSpecMaintAt >= 3600) {
    lastLowSpecMaintAt = now;
    try {
      store.runLowSpecMaintenance();
    } catch (err) {
      // Non-fatal so scheduled jobs still run, but log hourly low-spec maintenance failures.
      console.warn('[CloudSub:scheduler] Hourly low-spec maintenance failed:', err);
    }
  }

  // Always check stale running locks even if jobs_enable was toggled or interval hasn't elapsed yet
  reclaimStaleRunningJobs(now);

  if (!store.cfg.jobs_enable) return [];

  const launchedKeys: string[] = [];
  const launchedTasks: Promise<void>[] = [];

  const scheduleIfDue = (
    jobKey: string,
    stepName: string,
    isDue: boolean,
    fn: () => Promise<void> | void
  ) => {
    if (!isDue || store.isJobRunning(jobKey)) return;
    launchedKeys.push(jobKey);
    launchedTasks.push(launchJob(jobKey, stepName, fn));
  };

  const isPureStandalone = store.cfg.emby_server_mode === 'pure_standalone';

  // 1. Periodic Emby Library Sync (external Emby in proxy mode; skipped in pure_standalone where cloud_scan is truth)
  const embyInterval = Math.max(5, store.cfg.job_emby_sync_min || 30) * 60;
  scheduleIfDue(
    'emby_sync',
    'Emby 媒体库定时读取',
    !isPureStandalone &&
      Boolean(store.cfg.emby_url.trim() && store.secrets.emby_api_key.trim()) &&
      now - getEffectiveLastRun('emby_sync') >= embyInterval,
    async () => {
      const syncRes = await store.syncEmbyLibraryReal();
      const doneAt = nowSecNow();
      const job = store.jobs.find((j) => j.key === 'emby_sync');
      if (job) {
        job.last_run_at = doneAt;
        job.last_status = syncRes.live ? 'ok' : 'warn';
        job.last_summary = syncRes.msg;
      }
    }
  );

  // 1b. Periodic 115 Cloud Library Scan + Auto Background Batch Enrichment (pure_standalone)
  const cloudScanInterval = Math.max(1, store.cfg.job_cloud_scan_hours || 6) * 3600;
  scheduleIfDue(
    'cloud_scan',
    '115 云端片库巡检与补刮',
    isPureStandalone &&
      Boolean(store.secrets.cookie115.trim()) &&
      now - getEffectiveLastRun('cloud_scan') >= cloudScanInterval,
    async () => {
      const scanRes = await store.scanStandaloneCloudLibrary({
        autoStartEnrich: Boolean(store.cfg.cloud_auto_enrich),
      });
      const doneAt = nowSecNow();
      const job = store.jobs.find((j) => j.key === 'cloud_scan');
      if (job) {
        job.last_run_at = doneAt;
        job.last_status = scanRes.ok ? 'ok' : 'warn';
        job.last_summary = scanRes.msg;
      }
    }
  );

  // 2. Periodic Active Subscription Polling (B1 Tiered Smart Cadence) + Done-Action Long-Cycle Upgrade Polling (B2 Ceiling/Graduation)
  const pollInterval = Math.max(5, store.cfg.poll_interval_min || 30) * 60;
  const hasSearchSource = Boolean(store.cfg.pansou_url.trim() || store.cfg.mikan_enable);
  scheduleIfDue(
    'watchdog',
    '总巡检',
    hasSearchSource && now - getEffectiveLastRun('watchdog') >= pollInterval,
    async () => {
      const activeSubs = store.subs.filter((s) => s.status === 'active');
      const smartEnabled = store.cfg.smart_polling_enable !== false;
      const tickNow = opts?.nowSecOverride ?? nowSecNow();
      let failedCount = 0;
      let polledActive = 0;
      let skippedPanSouCount = 0;
      let tmdbOnlyRefreshed = 0;
      const MAX_TMDB_ONLY_PER_TICK = 10;

      for (const sub of activeSubs) {
        try {
          const decision = evaluateSubscriptionPollingTier({
            sub,
            pollIntervalMin: store.cfg.poll_interval_min || 30,
            nowSec: tickNow,
            lastTmdbRefreshSec: store.getLastTmdbRefreshSec(sub.id),
            smartPollingEnabled: smartEnabled,
          });
          sub.polling_tier = decision.tier;
          sub.next_poll_due_at = decision.nextPollDueAt;

          if (!smartEnabled || decision.shouldPollPanSou) {
            await store.pollSubscriptionReal(sub.id);
            polledActive += 1;
            store.refreshSubscriptionPollingTier(sub, nowSecNow());
          } else {
            skippedPanSouCount += 1;
            if (decision.shouldRefreshTmdb && tmdbOnlyRefreshed < MAX_TMDB_ONLY_PER_TICK) {
              await store.enrichSubscriptionMetadata(sub);
              tmdbOnlyRefreshed += 1;
              store.refreshSubscriptionPollingTier(sub, nowSecNow());
            }
          }
        } catch (err) {
          failedCount += 1;
          store.addLog(
            'WARN',
            '总巡检',
            `订阅《${sub.official || sub.title}》(#${sub.id}) 轮询异常：${(err as Error).message}`
          );
        }
      }

      let donePolled = 0;
      let doneGraduatedSkipped = 0;
      if (store.cfg.done_action === 'keep') {
        const doneIntervalSec = Math.max(24, store.cfg.done_poll_hours || 480) * 3600;
        const nowPoll = opts?.nowSecOverride ?? nowSecNow();
        const doneSubs = store.subs.filter((s) => s.status === 'done');
        for (const sub of doneSubs) {
          store.evaluateAndApplySubscriptionGraduation(sub, { nowSec: nowPoll, preserveManual: true });
          if (sub.upgrade_graduated) {
            doneGraduatedSkipped += 1;
          }
        }
        const dueDoneSubs = doneSubs.filter(
          (s) => !s.upgrade_graduated && nowPoll - (s.last_poll_at || 0) >= doneIntervalSec
        );
        for (const sub of dueDoneSubs.slice(0, 3)) {
          try {
            await store.pollSubscriptionReal(sub.id);
            store.evaluateAndApplySubscriptionGraduation(sub, { nowSec: nowSecNow(), preserveManual: true });
            donePolled += 1;
          } catch (err) {
            failedCount += 1;
            store.addLog(
              'WARN',
              '总巡检',
              `完结洗版订阅《${sub.official || sub.title}》(#${sub.id}) 轮询异常：${(err as Error).message}`
            );
          }
        }
      }

      const doneAt = nowSecNow();
      const job = store.jobs.find((j) => j.key === 'watchdog');
      if (job) {
        job.last_run_at = doneAt;
        job.last_status = failedCount > 0 ? 'warn' : 'ok';
        const parts: string[] = [`已轮询 ${polledActive}/${activeSubs.length} 个追更中订阅`];
        if (skippedPanSouCount > 0) {
          parts.push(`智能跳过 ${skippedPanSouCount} 个（仅刷 TMDB ${tmdbOnlyRefreshed} 个）`);
        }
        if (donePolled > 0) {
          parts.push(`完结洗版 ${donePolled} 个`);
        }
        if (doneGraduatedSkipped > 0) {
          parts.push(`已毕业免洗 ${doneGraduatedSkipped} 个`);
        }
        job.last_summary = `后台自动轮询完成：${parts.join('，')}${
          failedCount > 0 ? `（${failedCount} 个异常已记录）` : ''
        }`;
      }
    }
  );

  // 2b. Periodic SkipWatch (疑似误判复核)
  const skipWatchInterval = Math.max(15, store.cfg.job_skipwatch_min || 60) * 60;
  scheduleIfDue(
    'skipwatch',
    '跳过错漏巡检',
    now - getEffectiveLastRun('skipwatch') >= skipWatchInterval,
    () => {
      store.runSkipWatchReal();
    }
  );

  // 2c. Periodic 115 Staging Auto-Organizer (automatically picks up manually dropped files & async large packs)
  const stagingCid = String(store.cfg.cdir_cid || '').trim();
  const libRootCid = String(store.cfg.library_root_cid || '').trim();
  scheduleIfDue(
    'staging_auto',
    '中转暂存自动整理',
    Boolean(store.secrets.cookie115.trim()) &&
      Boolean(stagingCid && stagingCid !== '0' && stagingCid !== libRootCid) &&
      !hasActive115Receive() &&
      now - getEffectiveLastRun('staging_auto') >= 600,
    async () => {
      const stgRes = await store.archiveStaging115(false, { auto: true });
      const doneAt = nowSecNow();
      const job = store.jobs.find((j) => j.key === 'staging_auto');
      if (job) {
        job.last_run_at = doneAt;
        job.last_status = stgRes.ok ? 'ok' : 'warn';
        job.last_summary = stgRes.msg;
      }
    }
  );

  // 2c-bis. Periodic 115 Offline Cloud Download Status Poller (every 1 min when active; 0 API calls when idle)
  const hasActiveOfflineTasks = store.offlineTasks.some(
    (t) => t.status === 'submitted' || t.status === 'downloading' || t.status === 'completed'
  );
  scheduleIfDue(
    'offline_sync',
    '115 云下载状态巡检',
    Boolean(store.secrets.cookie115.trim()) &&
      hasActiveOfflineTasks &&
      !hasActive115Receive() &&
      now - getEffectiveLastRun('offline_sync') >= 60,
    async () => {
      const offRes = await store.pollOfflineTasksReal({ triggerArchive: true });
      const doneAt = nowSecNow();
      const job = store.jobs.find((j) => j.key === 'offline_sync');
      if (job) {
        job.last_run_at = doneAt;
        job.last_status = offRes.ok ? 'ok' : 'warn';
        job.last_summary = offRes.msg;
      }
    }
  );

  // 2d. Periodic Calendar Episode Schedule Cache Warmup (staggered vs watchdog, rate-limited)
  const scheduleWarmIntervalSec = 45 * 60;
  const scheduleWarmMaxSubs = 10;
  scheduleIfDue(
    'schedule_warm',
    '追更日历排期预热',
    Boolean(store.secrets.tmdb_api_key.trim()) &&
      !store.isJobRunning('watchdog') &&
      !store.isScheduleRefreshRunning() &&
      now - getEffectiveLastRun('schedule_warm') >= scheduleWarmIntervalSec,
    async () => {
      const warmRes = await store.runScheduleWarmBatch({
        force: false,
        maxSubs: scheduleWarmMaxSubs,
        nowSecOverride: opts?.nowSecOverride,
      });
      const doneAt = nowSecNow();
      const job = store.jobs.find((j) => j.key === 'schedule_warm');
      if (job) {
        job.last_run_at = doneAt;
        job.last_status = warmRes.failed > 0 && warmRes.refreshed === 0 ? 'warn' : 'ok';
        job.last_summary = formatScheduleWarmSummary(warmRes);
      }
    }
  );

  // 3. Periodic 115 Empty Directory, 115 Expired Staging & Aliyun Expired Temp Cleanup
  const cleanInterval = Math.max(15, store.cfg.job_clean_empty_min || 60) * 60;
  scheduleIfDue(
    'clean_empty',
    '空目录与暂存清理',
    Boolean(store.secrets.cookie115.trim() || store.secrets.ali_refresh_token.trim()) &&
      now - getEffectiveLastRun('clean_empty') >= cleanInterval,
    async () => {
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
      if (store.secrets.ali_refresh_token.trim() && !store.cfg.ali_auth_circuit_open) {
        const aliClean = await store.cleanAliTempNow();
        parts.push(aliClean.msg);
        if (!aliClean.ok) anyWarn = true;
      }

      const doneAt = nowSecNow();
      const summary = parts.join('；') || '空目录与暂存清理完成';
      const job = store.jobs.find((j) => j.key === 'clean_empty');
      if (job) {
        job.last_run_at = doneAt;
        job.last_status = anyWarn ? 'warn' : 'ok';
        job.last_summary = summary;
      }
      store.addLog(anyWarn ? 'WARN' : 'INFO', '定时清理空目录', summary);
    }
  );

  const { ymd, hm } = getShanghaiNow();

  // 4. Daily Automatic 115 Check-in (at or after configured HH:MM in Asia/Shanghai)
  const checkinTargetHm = /^([01]\d|2[0-3]):[0-5]\d$/.test(store.cfg.checkin_115_at || '')
    ? store.cfg.checkin_115_at
    : '08:30';
  scheduleIfDue(
    'checkin_115',
    '115 每日自动签到',
    Boolean(store.cfg.checkin_115_enable && store.secrets.cookie115.trim()) &&
      store.cfg.checkin_115_last_date !== ymd &&
      hm >= checkinTargetHm &&
      now - (memLastAttempt.checkin_115 || 0) >= 3600,
    async () => {
      await store.checkin115Now();
    }
  );

  // 5. Periodic AI Pending Review (runAiPendingReview handles empty waiting queue with 0 LLM cost)
  const aiInterval = Math.max(30, store.cfg.job_ai_review_min || 180) * 60;
  scheduleIfDue(
    'ai',
    'AI 巡检归纳',
    Boolean(store.cfg.llm_base.trim()) && now - getEffectiveLastRun('ai') >= aiInterval,
    async () => {
      await store.runAiPendingReview();
    }
  );

  // 6. Daily Summary Report (once per day at configured HH:MM in Asia/Shanghai)
  const dailyTargetHm = /^([01]\d|2[0-3]):[0-5]\d$/.test(store.cfg.job_daily_at || '')
    ? store.cfg.job_daily_at
    : '09:00';
  scheduleIfDue(
    'daily',
    '每日日报',
    store.cfg.daily_report_last_date !== ymd &&
      hm >= dailyTargetHm &&
      now - (memLastAttempt.daily || 0) >= 3600,
    async () => {
      await store.runDailyReport();
    }
  );

  // 7. Periodic STRM DB-First Reconciliation & Gap-Fill (upgrades to cloud_full every job_strm_cloud_reconcile_hours)
  const strmInterval = Math.max(1, store.cfg.job_strm_sync_hours || 6) * 3600;
  scheduleIfDue(
    'strm_sync',
    'STRM 定时核对补缺',
    !isPureStandalone &&
      Boolean(store.cfg.strm_enable && store.secrets.cookie115.trim()) &&
      now - getEffectiveLastRun('strm_sync') >= strmInterval,
    async () => {
      const strmRes = await store.syncStrmLibraryReal({
        mode: 'auto',
        cleanOutOfRange: store.cfg.strm_auto_clean_out_of_range !== false,
        nowSecOverride: opts?.nowSecOverride,
      });
      const doneAt = nowSecNow();
      const job = store.jobs.find((j) => j.key === 'strm_sync');
      if (job) {
        job.last_run_at = doneAt;
        job.last_status =
          strmRes.ok && !strmRes.circuitBroken && !(strmRes.outOfRangeResult?.circuitBrokenShows)
            ? 'ok'
            : 'warn';
        job.last_summary = strmRes.msg;
      }
    }
  );

  // 8. Periodic Instant Temp STRM Expiration Cleanup (every 15 minutes)
  scheduleIfDue(
    'instant_cleanup',
    '即时点播临时清理',
    Boolean(store.cfg.instant_enable) && now - getEffectiveLastRun('instant_cleanup') >= 900,
    async () => {
      const cleanRes = await store.cleanupExpiredInstantTempReal();
      const doneAt = nowSecNow();
      const job = store.jobs.find((j) => j.key === 'instant_cleanup');
      if (job) {
        job.last_run_at = doneAt;
        job.last_status = cleanRes.ok ? 'ok' : 'warn';
        job.last_summary = cleanRes.msg;
      }
    }
  );

  // 9. Periodic Automatic Emby Library Cover Refresh (when enabled & Emby configured)
  const coverInterval = Math.max(1, Math.min(720, Number(store.cfg.cover_auto_hours || 24))) * 3600;
  scheduleIfDue(
    'cover_auto',
    '封面工坊定时自动更新',
    Boolean(
      store.cfg.cover_auto_enable &&
        store.cfg.emby_url.trim() &&
        store.secrets.emby_api_key.trim()
    ) && now - getEffectiveLastRun('cover_auto') >= coverInterval,
    async () => {
      await store.runAutoCoverUpdateReal();
    }
  );

  // 10. Periodic Automatic Stock Movie/Theatrical -> Main TV Season 00 Merge (Boss Decision 2 Option B)
  // Controlled by `special_merge_to_tv_s00`, yields to active 115 receive, enforces batch cap & circuit breaker.
  const specialsMergeInterval = 6 * 3600;
  scheduleIfDue(
    'specials_merge',
    '剧场版自动归入主剧S00',
    Boolean(
      store.cfg.special_merge_to_tv_s00 &&
        store.secrets.cookie115.trim() &&
        !hasActive115Receive()
    ) && now - getEffectiveLastRun('specials_merge') >= specialsMergeInterval,
    async () => {
      const mergeRes = await store.runSpecialsMergeToTvS00Real({
        dry: false,
        isAuto: true,
        maxShows: 10,
        maxFiles: 50,
        circuitBreakShows: 20,
      });
      const doneAt = nowSecNow();
      const job = store.jobs.find((j) => j.key === 'specials_merge');
      if (job) {
        job.last_run_at = doneAt;
        job.last_status = mergeRes.ok && !mergeRes.circuitBroken ? 'ok' : 'warn';
        job.last_summary = mergeRes.msg;
      }
    }
  );

  if (opts?.awaitAll && launchedTasks.length > 0) {
    await Promise.allSettled(launchedTasks);
  }
  return launchedKeys;
}

export function resetSchedulerStateForTest(): void {
  activeRuns.clear();
  for (const k of Object.keys(memLastAttempt)) {
    delete memLastAttempt[k];
  }
  for (const j of store.jobs) {
    store.setJobRunning(j.key, null);
  }
  store.resetScheduleRefreshStateForTest();
  lastLowSpecMaintAt = 0;
}

export function startBackgroundScheduler(): () => void {
  const tickSec = Math.round(SCHEDULER_TICK_MS / 1000);
  const startupSec = Math.round(SCHEDULER_STARTUP_DELAY_MS / 1000);
  store.setNextSchedulerTickAt(nowSecNow() + startupSec);

  const startupTimer = setTimeout(() => {
    store.setNextSchedulerTickAt(nowSecNow() + tickSec);
    void runScheduledTick();
  }, SCHEDULER_STARTUP_DELAY_MS);
  startupTimer.unref?.();

  const timer = setInterval(() => {
    store.setNextSchedulerTickAt(nowSecNow() + tickSec);
    void runScheduledTick();
  }, SCHEDULER_TICK_MS);
  timer.unref?.();

  return () => {
    clearTimeout(startupTimer);
    clearInterval(timer);
    store.setNextSchedulerTickAt(0);
  };
}
