import { clean115EmptyDirsReal, hasActive115Receive } from './drivers.ts';
import { store } from './store.ts';

let runningTick = false;
const memLastAttempt: Record<string, number> = {};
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
    // fallback
  }
  const iso = new Date().toISOString();
  return { ymd: iso.slice(0, 10), hm: iso.slice(11, 16) };
}

async function runStep(stepName: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
  } catch (err) {
    store.addLog('WARN', '后台调度器', `定时任务「${stepName}」执行异常：${(err as Error).message}`);
    try {
      store.persist();
    } catch {
      // ignore secondary persist error
    }
  }
}

export async function runScheduledTick(): Promise<void> {
  const tickStart = nowSecNow();

  // Always run lightweight hourly low-spec memory & SQLite WAL housekeeping (even when polling jobs are paused)
  if (tickStart - lastLowSpecMaintAt >= 3600) {
    lastLowSpecMaintAt = tickStart;
    try {
      store.runLowSpecMaintenance();
    } catch {
      // non-fatal housekeeping
    }
  }

  if (!store.cfg.jobs_enable || runningTick) return;
  runningTick = true;

  try {
    // 1. Periodic Emby Library Sync (external Emby in proxy mode; skipped in pure_standalone where cloud_scan is truth)
    const isPureStandalone = store.cfg.emby_server_mode === 'pure_standalone';
    const embyInterval = Math.max(5, store.cfg.job_emby_sync_min || 30) * 60;
    if (
      !isPureStandalone &&
      store.cfg.emby_url &&
      store.secrets.emby_api_key &&
      nowSecNow() - getEffectiveLastRun('emby_sync') >= embyInterval
    ) {
      memLastAttempt.emby_sync = nowSecNow();
      await runStep('Emby 媒体库定时读取', async () => {
        const syncRes = await store.syncEmbyLibraryReal();
        const doneAt = nowSecNow();
        memLastAttempt.emby_sync = doneAt;
        const job = store.jobs.find((j) => j.key === 'emby_sync');
        if (job) {
          job.last_run_at = doneAt;
          job.last_status = syncRes.live ? 'ok' : 'warn';
          job.last_summary = syncRes.msg;
        }
        store.syncJobsWithConfig();
        store.persist();
      });
    }

    // 1b. Periodic 115 Cloud Library Scan + Auto Background Batch Enrichment (pure_standalone)
    const cloudScanInterval = Math.max(1, store.cfg.job_cloud_scan_hours || 6) * 3600;
    if (
      isPureStandalone &&
      store.secrets.cookie115.trim() &&
      nowSecNow() - getEffectiveLastRun('cloud_scan') >= cloudScanInterval
    ) {
      memLastAttempt.cloud_scan = nowSecNow();
      await runStep('115 云端片库巡检与补刮', async () => {
        const scanRes = await store.scanStandaloneCloudLibrary({
          autoStartEnrich: Boolean(store.cfg.cloud_auto_enrich),
        });
        const doneAt = nowSecNow();
        memLastAttempt.cloud_scan = doneAt;
        const job = store.jobs.find((j) => j.key === 'cloud_scan');
        if (job) {
          job.last_run_at = doneAt;
          job.last_status = scanRes.ok ? 'ok' : 'warn';
          job.last_summary = scanRes.msg;
        }
        store.syncJobsWithConfig();
        store.persist();
      });
    }

    // 2. Periodic Active Subscription Polling + Done-Action Long-Cycle Upgrade Polling
    const pollInterval = Math.max(5, store.cfg.poll_interval_min || 30) * 60;
    if (store.cfg.pansou_url && nowSecNow() - getEffectiveLastRun('watchdog') >= pollInterval) {
      memLastAttempt.watchdog = nowSecNow();
      await runStep('总巡检', async () => {
        const activeSubs = store.subs.filter((s) => s.status === 'active');
        for (const sub of activeSubs) {
          await store.pollSubscriptionReal(sub.id);
        }

        let donePolled = 0;
        if (store.cfg.done_action === 'keep') {
          const doneIntervalSec = Math.max(24, store.cfg.done_poll_hours || 480) * 3600;
          const nowPoll = nowSecNow();
          const dueDoneSubs = store.subs.filter(
            (s) => s.status === 'done' && nowPoll - (s.last_poll_at || 0) >= doneIntervalSec
          );
          for (const sub of dueDoneSubs.slice(0, 3)) {
            await store.pollSubscriptionReal(sub.id);
            donePolled += 1;
          }
        }

        const doneAt = nowSecNow();
        memLastAttempt.watchdog = doneAt;
        const job = store.jobs.find((j) => j.key === 'watchdog');
        if (job) {
          job.last_run_at = doneAt;
          job.last_status = 'ok';
          job.last_summary = `后台自动轮询完成：已检查 ${activeSubs.length} 个追更中订阅${
            donePolled > 0 ? `、${donePolled} 个完结洗版订阅` : ''
          }`;
        }
        store.syncJobsWithConfig();
        store.persist();
      });
    }

    // 2b. Periodic SkipWatch (疑似误判复核)
    const skipWatchInterval = Math.max(15, store.cfg.job_skipwatch_min || 60) * 60;
    if (nowSecNow() - getEffectiveLastRun('skipwatch') >= skipWatchInterval) {
      memLastAttempt.skipwatch = nowSecNow();
      await runStep('跳过错漏巡检', () => {
        store.runSkipWatchReal();
        memLastAttempt.skipwatch = nowSecNow();
        store.syncJobsWithConfig();
      });
    }

    // 2c. Periodic 115 Staging Auto-Organizer (automatically picks up manually dropped files & async large packs)
    const stagingCid = String(store.cfg.cdir_cid || '').trim();
    const libRootCid = String(store.cfg.library_root_cid || '').trim();
    if (
      store.secrets.cookie115.trim() &&
      stagingCid &&
      stagingCid !== '0' &&
      stagingCid !== libRootCid &&
      !hasActive115Receive() &&
      nowSecNow() - getEffectiveLastRun('staging_auto') >= 600
    ) {
      memLastAttempt.staging_auto = nowSecNow();
      await runStep('中转暂存自动整理', async () => {
        const stgRes = await store.archiveStaging115(false, { auto: true });
        const doneAt = nowSecNow();
        memLastAttempt.staging_auto = doneAt;
        const job = store.jobs.find((j) => j.key === 'staging_auto');
        if (job) {
          job.last_run_at = doneAt;
          job.last_status = stgRes.ok ? 'ok' : 'warn';
          job.last_summary = stgRes.msg;
        }
        store.syncJobsWithConfig();
        store.persist();
      });
    }

    // 3. Periodic 115 Empty Directory, 115 Expired Staging & Aliyun Expired Temp Cleanup
    const cleanInterval = Math.max(15, store.cfg.job_clean_empty_min || 60) * 60;
    if (
      (store.secrets.cookie115.trim() || store.secrets.ali_refresh_token.trim()) &&
      nowSecNow() - getEffectiveLastRun('clean_empty') >= cleanInterval
    ) {
      memLastAttempt.clean_empty = nowSecNow();
      await runStep('空目录与暂存清理', async () => {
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
        memLastAttempt.clean_empty = doneAt;
        const summary = parts.join('；') || '空目录与暂存清理完成';
        const job = store.jobs.find((j) => j.key === 'clean_empty');
        if (job) {
          job.last_run_at = doneAt;
          job.last_status = anyWarn ? 'warn' : 'ok';
          job.last_summary = summary;
        }
        store.addLog(anyWarn ? 'WARN' : 'INFO', '定时清理空目录', summary);
        store.syncJobsWithConfig();
        store.persist();
      });
    }

    const { ymd, hm } = getShanghaiNow();

    // 4. Daily Automatic 115 Check-in (at or after configured HH:MM in Asia/Shanghai)
    if (store.cfg.checkin_115_enable && store.secrets.cookie115.trim()) {
      const targetHm = /^([01]\d|2[0-3]):[0-5]\d$/.test(store.cfg.checkin_115_at || '')
        ? store.cfg.checkin_115_at
        : '08:30';
      if (
        store.cfg.checkin_115_last_date !== ymd &&
        hm >= targetHm &&
        nowSecNow() - (memLastAttempt.checkin_115 || 0) >= 3600
      ) {
        memLastAttempt.checkin_115 = nowSecNow();
        await runStep('115 每日自动签到', async () => {
          await store.checkin115Now();
          store.syncJobsWithConfig();
        });
      }
    }

    // 5. Periodic AI Pending Review (when waiting items exist and LLM is configured)
    const aiInterval = Math.max(30, store.cfg.job_ai_review_min || 180) * 60;
    if (
      store.cfg.llm_base.trim() &&
      store.pending.some((p) => p.state === 'wait') &&
      nowSecNow() - getEffectiveLastRun('ai') >= aiInterval
    ) {
      memLastAttempt.ai = nowSecNow();
      await runStep('AI 巡检归纳', async () => {
        await store.runAiPendingReview();
        memLastAttempt.ai = nowSecNow();
        store.syncJobsWithConfig();
      });
    }

    // 6. Daily Summary Report (once per day at configured HH:MM in Asia/Shanghai)
    const dailyTargetHm = /^([01]\d|2[0-3]):[0-5]\d$/.test(store.cfg.job_daily_at || '')
      ? store.cfg.job_daily_at
      : '09:00';
    if (
      store.cfg.daily_report_last_date !== ymd &&
      hm >= dailyTargetHm &&
      nowSecNow() - (memLastAttempt.daily || 0) >= 3600
    ) {
      memLastAttempt.daily = nowSecNow();
      await runStep('每日日报', async () => {
        await store.runDailyReport();
        store.syncJobsWithConfig();
      });
    }

    // 7. Periodic STRM DB-First Reconciliation & Gap-Fill (0 115 API calls once indexed; skipped in pure_standalone mode)
    const strmInterval = Math.max(1, store.cfg.job_strm_sync_hours || 6) * 3600;
    if (
      !isPureStandalone &&
      store.cfg.strm_enable &&
      store.secrets.cookie115.trim() &&
      nowSecNow() - getEffectiveLastRun('strm_sync') >= strmInterval
    ) {
      memLastAttempt.strm_sync = nowSecNow();
      await runStep('STRM 定时核对补缺', async () => {
        const strmRes = await store.syncStrmLibraryReal({ mode: 'auto' });
        const doneAt = nowSecNow();
        memLastAttempt.strm_sync = doneAt;
        const job = store.jobs.find((j) => j.key === 'strm_sync');
        if (job) {
          job.last_run_at = doneAt;
          job.last_status = strmRes.ok && !strmRes.circuitBroken ? 'ok' : 'warn';
          job.last_summary = strmRes.msg;
        }
        store.syncJobsWithConfig();
        store.persist();
      });
    }

    // 8. Periodic Instant Temp STRM Expiration Cleanup (every 15 minutes)
    if (store.cfg.instant_enable && nowSecNow() - getEffectiveLastRun('instant_cleanup') >= 900) {
      memLastAttempt.instant_cleanup = nowSecNow();
      await runStep('即时点播临时清理', async () => {
        const cleanRes = await store.cleanupExpiredInstantTempReal();
        const doneAt = nowSecNow();
        memLastAttempt.instant_cleanup = doneAt;
        const job = store.jobs.find((j) => j.key === 'instant_cleanup');
        if (job) {
          job.last_run_at = doneAt;
          job.last_status = cleanRes.ok ? 'ok' : 'warn';
          job.last_summary = cleanRes.msg;
        }
        store.syncJobsWithConfig();
        store.persist();
      });
    }

    // 9. Periodic Automatic Emby Library Cover Refresh (when enabled & Emby configured)
    const coverInterval = Math.max(1, Math.min(720, Number(store.cfg.cover_auto_hours || 24))) * 3600;
    if (
      store.cfg.cover_auto_enable &&
      store.cfg.emby_url.trim() &&
      store.secrets.emby_api_key.trim() &&
      nowSecNow() - getEffectiveLastRun('cover_auto') >= coverInterval
    ) {
      memLastAttempt.cover_auto = nowSecNow();
      await runStep('封面工坊定时自动更新', async () => {
        await store.runAutoCoverUpdateReal();
        memLastAttempt.cover_auto = nowSecNow();
      });
    }
  } finally {
    runningTick = false;
  }
}

export function startBackgroundScheduler(): () => void {
  const timer = setInterval(() => {
    void runScheduledTick();
  }, 60_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
