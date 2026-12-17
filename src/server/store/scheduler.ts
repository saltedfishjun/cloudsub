import { pruneStandaloneRuntimeCaches } from '../embyStandalone.ts';
import {
  checkin115Real,
  clean115ExpiredStagingReal,
  get115RateLimitState,
  getAliRateLimitState,
  merge115DuplicateFoldersReal,
  triggerEmbyRefreshReal,
} from '../drivers.ts';
import {
  cleanAliTempDirReal,
  pruneExpiredAliShareVideosCache,
  pruneRapid115Caches,
} from '../rapid115.ts';
import { pruneExpiredShareProbeSnapshots } from '../shareProbeCache.ts';
import { pruneExpiredVirtualCaches } from '../embyVirtual.ts';
import { prunePosterHotMemCache } from '../posterCache.ts';
import { addYmdDays } from '../../lib/pollingTier.ts';
import { countStrmFiles, pruneExpiredStreamCaches } from '../strm.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods, nowSec } from './helpers.ts';

export interface SchedulerStoreMethods {
  isJobRunning(key: string): boolean;
  getJobRunningSince(key: string): number;
  setJobRunning(key: string, startedAtSec: number | null): void;
  setNextSchedulerTickAt(epochSec: number): void;
  syncJobsWithConfig(): void;
  checkin115Now(): Promise<{
    ok: boolean;
    alreadyChecked?: boolean;
    points?: number;
    continuousDays?: number;
    msg: string;
  }>;
  runDailyReport(): Promise<{ ok: boolean; pushed: boolean; msg: string; report: string }>;
  clean115ExpiredStagingNow(): Promise<{
    ok: boolean;
    removed: number;
    skippedProtected: number;
    msg: string;
  }>;
  cleanAliTempNow(): Promise<{ ok: boolean; removed: number; msg: string }>;
  merge115DuplicateFolders(): Promise<{
    ok: boolean;
    mergedFolders: number;
    movedItems: number;
    renamedOrphans: number;
    msg: string;
  }>;
  runLowSpecMaintenance(): { prunedEntries: number; walCheckpointed: boolean };
}

declare module '../store.ts' {
  interface CloudSubStore extends SchedulerStoreMethods {}
}

export function applySchedulerMethods(Target: typeof CloudSubStore): void {
  class SchedulerStoreMixin extends Target {
    isJobRunning(key: string): boolean {
      return this.runningJobs.has(key);
    }

    getJobRunningSince(key: string): number {
      return this.runningJobs.get(key) || 0;
    }

    setJobRunning(key: string, startedAtSec: number | null): void {
      if (startedAtSec && startedAtSec > 0) {
        this.runningJobs.set(key, startedAtSec);
      } else {
        this.runningJobs.delete(key);
      }
    }

    setNextSchedulerTickAt(epochSec: number): void {
      this.nextSchedulerTickAt = Math.max(0, Math.floor(epochSec || 0));
    }

    private computeNextDailyShanghaiEpoch(targetHm: string, lastDateYmd?: string): number {
      const safeHm = /^([01]\d|2[0-3]):[0-5]\d$/.test(targetHm) ? targetHm : '09:00';
      const [hh, mm] = safeHm.split(':').map((n) => Number(n));
      const nowMs = Date.now();
      // Asia/Shanghai is fixed UTC+8 (no DST)
      const shOffsetMs = 8 * 3600 * 1000;
      const shNow = new Date(nowMs + shOffsetMs);
      const y = shNow.getUTCFullYear();
      const m = shNow.getUTCMonth();
      const d = shNow.getUTCDate();
      const todayYmd = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      let targetUtcMs = Date.UTC(y, m, d, hh, mm, 0) - shOffsetMs;
      if (lastDateYmd === todayYmd || targetUtcMs <= nowMs) {
        targetUtcMs += 24 * 3600 * 1000;
      }
      return Math.floor(targetUtcMs / 1000);
    }

    /**
     * Keeps every scheduled job's interval_label, enabled state, and next_run_at
     * strictly aligned with `this.cfg` and `this.secrets`.
     */
    syncJobsWithConfig(): void {
      const isPureStandalone = this.cfg.emby_server_mode === 'pure_standalone';
      const pollMin = Math.max(5, Number(this.cfg.poll_interval_min || 30));
      const embyMin = Math.max(5, Number(this.cfg.job_emby_sync_min || 30));
      const skipMin = Math.max(15, Number(this.cfg.job_skipwatch_min || 60));
      const cleanMin = Math.max(15, Number(this.cfg.job_clean_empty_min || 60));
      const strmHours = Math.max(1, Number(this.cfg.job_strm_sync_hours || 6));
      const cloudScanHours = Math.max(1, Number(this.cfg.job_cloud_scan_hours || 6));
      const aiMin = Math.max(30, Number(this.cfg.job_ai_review_min || 180));
      const dailyAt = /^([01]\d|2[0-3]):[0-5]\d$/.test(this.cfg.job_daily_at || '')
        ? this.cfg.job_daily_at
        : '09:00';
      const checkinAt = /^([01]\d|2[0-3]):[0-5]\d$/.test(this.cfg.checkin_115_at || '')
        ? this.cfg.checkin_115_at
        : '08:30';
      const stagingCid = String(this.cfg.cdir_cid || '').trim();
      const libRootCid = String(this.cfg.library_root_cid || '').trim();
      const now = nowSec();
      const schedOn = Boolean(this.cfg.jobs_enable);
      const nextTickFallback =
        this.nextSchedulerTickAt > now ? this.nextSchedulerTickAt : now + 30;

      const nextInterval = (
        lastRun: number,
        intervalSec: number,
        enabled: boolean,
        isRunning: boolean
      ): number | undefined => {
        if (!schedOn || !enabled || isRunning) return undefined;
        if (!lastRun || lastRun <= 0) return nextTickFallback;
        const target = lastRun + intervalSec;
        return target > now ? target : nextTickFallback;
      };

      for (const job of this.jobs) {
        const runningSince = this.runningJobs.get(job.key) || 0;
        const isRunning = runningSince > 0;
        job.running = isRunning;
        job.running_since = isRunning ? runningSince : undefined;

        switch (job.key) {
          case 'watchdog': {
            job.interval_label = `每 ${pollMin} 分钟`;
            job.enabled = Boolean(this.cfg.pansou_url.trim() || this.cfg.mikan_enable);
            job.next_run_at = nextInterval(job.last_run_at, pollMin * 60, job.enabled, isRunning);
            break;
          }
          case 'emby_sync': {
            job.interval_label = `每 ${embyMin} 分钟`;
            job.enabled =
              !isPureStandalone && Boolean(this.cfg.emby_url.trim() && this.secrets.emby_api_key.trim());
            job.next_run_at = nextInterval(job.last_run_at, embyMin * 60, job.enabled, isRunning);
            break;
          }
          case 'skipwatch': {
            job.interval_label = `每 ${skipMin} 分钟`;
            job.enabled = true;
            job.next_run_at = nextInterval(job.last_run_at, skipMin * 60, job.enabled, isRunning);
            break;
          }
          case 'clean_empty': {
            job.interval_label = `每 ${cleanMin} 分钟`;
            job.enabled = Boolean(this.secrets.cookie115.trim() || this.secrets.ali_refresh_token.trim());
            job.next_run_at = nextInterval(job.last_run_at, cleanMin * 60, job.enabled, isRunning);
            break;
          }
          case 'staging_auto': {
            job.interval_label = '每 10 分钟';
            job.enabled = Boolean(
              this.secrets.cookie115.trim() && stagingCid && stagingCid !== '0' && stagingCid !== libRootCid
            );
            job.next_run_at = nextInterval(job.last_run_at, 600, job.enabled, isRunning);
            break;
          }
          case 'offline_sync': {
            const hasActiveOffline = this.offlineTasks.some(
              (t) => t.status === 'submitted' || t.status === 'downloading' || t.status === 'completed'
            );
            job.interval_label = '每 1 分钟';
            job.enabled = Boolean(this.secrets.cookie115.trim() && (this.cfg.mikan_enable || hasActiveOffline));
            job.next_run_at = nextInterval(job.last_run_at, 60, job.enabled, isRunning);
            break;
          }
          case 'strm_sync': {
            job.name = 'STRM 定时核对补缺';
            job.interval_label = `每 ${strmHours} 小时`;
            job.enabled =
              !isPureStandalone && Boolean(this.cfg.strm_enable && this.secrets.cookie115.trim());
            job.next_run_at = nextInterval(job.last_run_at, strmHours * 3600, job.enabled, isRunning);
            break;
          }
          case 'specials_merge': {
            job.name = '剧场版自动归入主剧S00';
            job.interval_label = '每 6 小时';
            job.enabled = Boolean(this.cfg.special_merge_to_tv_s00 && this.secrets.cookie115.trim());
            job.next_run_at = nextInterval(job.last_run_at, 6 * 3600, job.enabled, isRunning);
            break;
          }
          case 'cloud_scan': {
            job.interval_label = `每 ${cloudScanHours} 小时`;
            job.enabled = isPureStandalone && Boolean(this.secrets.cookie115.trim());
            job.next_run_at = nextInterval(job.last_run_at, cloudScanHours * 3600, job.enabled, isRunning);
            break;
          }
          case 'instant_cleanup': {
            job.interval_label = '每 15 分钟';
            job.enabled = Boolean(this.cfg.instant_enable);
            job.next_run_at = nextInterval(job.last_run_at, 900, job.enabled, isRunning);
            break;
          }
          case 'daily': {
            job.interval_label = `每日 ${dailyAt}`;
            job.enabled = true;
            job.next_run_at =
              schedOn && !isRunning
                ? this.computeNextDailyShanghaiEpoch(dailyAt, this.cfg.daily_report_last_date)
                : undefined;
            break;
          }
          case 'checkin_115': {
            job.interval_label = `每日 ${checkinAt}`;
            job.enabled = Boolean(this.cfg.checkin_115_enable && this.secrets.cookie115.trim());
            job.next_run_at =
              schedOn && job.enabled && !isRunning
                ? this.computeNextDailyShanghaiEpoch(checkinAt, this.cfg.checkin_115_last_date)
                : undefined;
            break;
          }
          case 'ai': {
            job.interval_label = `每 ${aiMin} 分钟`;
            job.enabled = Boolean(this.cfg.llm_base.trim());
            job.next_run_at = nextInterval(job.last_run_at, aiMin * 60, job.enabled, isRunning);
            break;
          }
          case 'cover_auto': {
            const coverHours = Math.max(1, Math.min(720, Number(this.cfg.cover_auto_hours || 24)));
            job.interval_label = `每 ${coverHours} 小时`;
            job.enabled = Boolean(
              this.cfg.cover_auto_enable &&
                this.cfg.emby_url.trim() &&
                this.secrets.emby_api_key.trim()
            );
            job.next_run_at = nextInterval(job.last_run_at, coverHours * 3600, job.enabled, isRunning);
            break;
          }
          case 'schedule_warm': {
            job.interval_label = '每 45 分钟';
            job.enabled = Boolean(this.secrets.tmdb_api_key.trim());
            job.next_run_at = nextInterval(job.last_run_at, 45 * 60, job.enabled, isRunning);
            break;
          }
          default:
            break;
        }
      }
    }

    private getShanghaiDateYmd(): string {
      try {
        const parts = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Shanghai',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).formatToParts(new Date());
        const y = parts.find((p) => p.type === 'year')?.value || '';
        const m = parts.find((p) => p.type === 'month')?.value || '';
        const d = parts.find((p) => p.type === 'day')?.value || '';
        if (y && m && d) return `${y}-${m}-${d}`;
      } catch {
        // Safe to ignore: Intl.DateTimeFormat('Asia/Shanghai') only throws RangeError on minimal ICU builds without tzdata; fall back to UTC ISO date.
      }
      return new Date().toISOString().slice(0, 10);
    }

    async checkin115Now(): Promise<{
      ok: boolean;
      alreadyChecked?: boolean;
      points?: number;
      continuousDays?: number;
      msg: string;
    }> {
      const res = await checkin115Real(this.secrets.cookie115, this.cfg.p115_login_app);
      const today = this.getShanghaiDateYmd();
      this.cfg.checkin_115_last_msg = res.msg;
      if (res.ok) {
        this.cfg.checkin_115_last_date = today;
      }

      const job = this.jobs.find((j) => j.key === 'checkin_115');
      if (job) {
        job.last_run_at = nowSec();
        job.last_status = res.ok ? 'ok' : 'warn';
        job.last_summary = res.msg;
        job.interval_label = `每日 ${this.cfg.checkin_115_at || '08:30'}`;
        job.enabled = Boolean(this.cfg.checkin_115_enable);
      }

      this.addLog(res.ok ? 'INFO' : 'WARN', '115每日签到', res.msg);

      if (
        res.ok &&
        !res.alreadyChecked &&
        this.cfg.wecom_corpid &&
        this.secrets.wecom_secret
      ) {
        await this.sendWecomNotice({
          kind: 'checkin',
          badge: '115 签到',
          title: `115 每日签到成功 (${today})`,
          subtitle: res.msg,
          jumpUrl: this.cfg.public_url,
          btnText: '看面板',
          fields: [
            { label: '签到结果', value: res.msg, icon: '✅', highlight: true },
            ...(res.continuousDays
              ? [{ label: '连续签到', value: `已连续 ${res.continuousDays} 天`, icon: '🔥' }]
              : []),
          ],
          footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
        });
      }

      this.persist();
      return res;
    }

    async runDailyReport(): Promise<{ ok: boolean; pushed: boolean; msg: string; report: string }> {
      const now = nowSec();
      const since = now - 86400;
      const today = this.getShanghaiDateYmd();

      const archived24h = this.archiveLedger.filter((a) => a.ts >= since).length;
      const transferred24h = this.found.filter((f) => f.transferred && f.created_at >= since).length;
      const warnErr24h = this.logs.filter(
        (l) => l.ts >= since && (l.level === 'WARN' || l.level === 'ERROR')
      ).length;
      const activeCount = this.subs.filter((s) => s.status === 'active').length;
      const doneCount = this.subs.filter((s) => s.status === 'done').length;
      const waitPending = this.pending.filter((p) => p.state === 'wait').length;
      const strmCount = countStrmFiles(this.cfg.strm_dir);
      const rl = get115RateLimitState();
      const aliRl = getAliRateLimitState();

      const rlNotes: string[] = [];
      if (rl.backoffRemainingSec > 0) rlNotes.push(`115 限流退避剩余 ${rl.backoffRemainingSec}s`);
      if (aliRl.backoffRemainingSec > 0) rlNotes.push(`阿里限流退避剩余 ${aliRl.backoffRemainingSec}s`);

      const visibleLibCount = this.getVisibleLibraryItems().length;
      const calYesterday = addYmdDays(today, -1);
      const calPayload = this.buildCalendarPayload({ fromYmd: calYesterday, toYmd: today });
      const todayAiring = calPayload.items.filter((i) => i.air_date === today);
      const yesterdayMissing = calPayload.items.filter(
        (i) => i.air_date === calYesterday && i.status === 'aired_missing'
      );
      const calSummaryLine = `今日待播：${todayAiring.length} 部${
        todayAiring.length > 0
          ? `（${todayAiring
              .slice(0, 3)
              .map((i) => `${i.title} ${i.ep_label}`)
              .join('、')}${todayAiring.length > 3 ? ' 等' : ''}）`
          : ''
      }${yesterdayMissing.length > 0 ? ` · 昨日已播未入库 ${yesterdayMissing.length} 部` : ''}`;
      const lines = [
        `统计日期：${today}`,
        `近 24h 自动归档：${Math.max(archived24h, transferred24h)} 次`,
        `追更中订阅：${activeCount} 条 · 已完结：${doneCount} 条 · 待确认：${waitPending} 条`,
        calSummaryLine,
        `Emby 片库：${visibleLibCount} 部（${this.getLibraryFileTotal()} 文件）· 本地 STRM：${strmCount} 个`,
        `115 签到状态：${this.cfg.checkin_115_last_date === today ? `今日已签（${this.cfg.checkin_115_last_msg || '成功'}）` : this.cfg.checkin_115_last_msg || '今日未签'}`,
        `近 24h 告警/错误日志：${warnErr24h} 条${rlNotes.length > 0 ? ` · ${rlNotes.join(' · ')}` : ''}`,
      ];
      const report = lines.join('\n');

      let pushed = false;
      let pushNote = '（未配置企微，仅写入本地日志）';
      if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
        const sendRes = await this.sendWecomNotice({
          kind: 'daily',
          badge: '每日简报',
          title: `云影订阅运营日报 (${today})`,
          subtitle: `近 24h 自动归档 ${Math.max(archived24h, transferred24h)} 次 · 待确认 ${waitPending} 条`,
          jumpUrl: this.cfg.public_url || this.cfg.emby_url,
          btnText: '进面板',
          fields: [
            { label: '订阅状态', value: `追更中 ${activeCount} · 已完结 ${doneCount} · 待确认 ${waitPending}`, icon: '📌', highlight: true },
            { label: '追更排期', value: calSummaryLine, icon: '📅' },
            { label: '媒体片库', value: `Emby ${visibleLibCount} 部（${this.getLibraryFileTotal()} 文件）· STRM ${strmCount} 个`, icon: '🎬' },
            {
              label: '115 签到',
              value:
                this.cfg.checkin_115_last_date === today
                  ? `今日已签（${this.cfg.checkin_115_last_msg || '成功'}）`
                  : this.cfg.checkin_115_last_msg || '今日未签',
              icon: '🎁',
            },
            {
              label: '健康状态',
              value: `24h 告警 ${warnErr24h} 条${rlNotes.length > 0 ? ` · ${rlNotes.join(' · ')}` : ' · 一切正常'}`,
              icon: warnErr24h > 0 || rlNotes.length > 0 ? '⚠️' : '✅',
            },
          ],
          footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · 云影订阅 CloudSub`,
        });
        pushed = sendRes.ok;
        pushNote = sendRes.ok ? '（已推送至企业微信）' : `（企微推送失败：${sendRes.msg}）`;
      }

      this.cfg.daily_report_last_date = today;
      const msg = `每日日报已生成：近 24h 归档 ${Math.max(archived24h, transferred24h)} 次，STRM ${strmCount} 个，告警 ${warnErr24h} 条${pushNote}`;
      const job = this.jobs.find((j) => j.key === 'daily');
      if (job) {
        job.last_run_at = now;
        job.last_status = 'ok';
        job.last_summary = msg;
      }
      this.addLog('INFO', '每日日报', msg);
      this.persist();
      return { ok: true, pushed, msg, report };
    }

    async clean115ExpiredStagingNow(): Promise<{
      ok: boolean;
      removed: number;
      skippedProtected: number;
      msg: string;
    }> {
      if (!this.secrets.cookie115.trim()) {
        return { ok: true, removed: 0, skippedProtected: 0, msg: '未登录 115 网盘，跳过暂存过期清理' };
      }
      const protectedNames: string[] = [];
      for (const p of this.pending) {
        if (p.state === 'wait' && p.from_staging) {
          if (p.title) protectedNames.push(p.title);
          const rawMatch = p.note.match(/【同系列发现】([^（(]+)/);
          if (rawMatch?.[1]) protectedNames.push(rawMatch[1].trim());
        }
      }
      const res = await clean115ExpiredStagingReal(
        this.secrets.cookie115,
        this.cfg.cdir_cid || '0',
        this.cfg.clean_115_days || 7,
        protectedNames
      );
      this.addLog(res.ok ? 'INFO' : 'WARN', '115暂存过期清理', res.msg);
      this.persist();
      return res;
    }

    async cleanAliTempNow(): Promise<{ ok: boolean; removed: number; msg: string }> {
      if (!this.secrets.ali_refresh_token.trim()) {
        return { ok: true, removed: 0, msg: '未登录阿里云盘，跳过阿里暂存清理' };
      }
      if (this.cfg.ali_auth_circuit_open) {
        return { ok: false, removed: 0, msg: '阿里云盘认证熔断中，已跳过暂存清理' };
      }
      const aliRl = getAliRateLimitState();
      if (aliRl.backoffRemainingSec > 0) {
        return {
          ok: false,
          removed: 0,
          msg: `阿里云盘频率保护冷却中（剩余 ${aliRl.backoffRemainingSec} 秒），已跳过本次暂存清理`,
        };
      }
      const res = await cleanAliTempDirReal(
        this.secrets.ali_refresh_token,
        this.cfg.ali_parent_id,
        this.cfg.ali_temp_keep_hours || 2,
        (newRt) => {
          this.secrets.ali_refresh_token = newRt;
          this.persist();
        }
      );
      this.addLog(res.ok ? 'INFO' : 'WARN', '阿里暂存清理', res.msg);
      this.persist();
      return res;
    }

    async merge115DuplicateFolders(): Promise<{
      ok: boolean;
      mergedFolders: number;
      movedItems: number;
      renamedOrphans: number;
      msg: string;
    }> {
      if (!this.secrets.cookie115.trim()) {
        const msg = '未登录 115 网盘，请先在「网盘与分类路径」扫码登录后再执行重复目录合并';
        this.addLog('WARN', '合并重复目录', msg);
        this.persist();
        return { ok: false, mergedFolders: 0, movedItems: 0, renamedOrphans: 0, msg };
      }

      const res = await merge115DuplicateFoldersReal(
        this.secrets.cookie115,
        this.cfg.library_root_cid || '0'
      );
      this.addLog(res.ok ? 'INFO' : 'WARN', '合并重复目录', res.msg);

      if (res.ok && (res.mergedFolders > 0 || res.renamedOrphans > 0)) {
        if (this.cfg.strm_enable) {
          await this.syncStrmLibraryReal({ mode: 'cloud' });
        } else if (this.cfg.emby_auto_refresh && this.cfg.emby_url && this.secrets.emby_api_key) {
          await triggerEmbyRefreshReal({
            embyUrl: this.cfg.emby_url,
            apiKey: this.secrets.emby_api_key,
          });
        }
      }

      this.persist();
      return res;
    }

    /**
     * Hourly low-spec 24/7 housekeeping: purges expired entries from all in-memory
     * caches (115 links, virtual TMDB/image buffers, poster hot RAM, auth buckets,
     * temp/STRM pickCode maps, stale rectify scans) and runs a passive SQLite WAL checkpoint.
     */
    runLowSpecMaintenance(): { prunedEntries: number; walCheckpointed: boolean } {
      const now = Date.now();
      let prunedEntries = 0;

      for (const [k, v] of this.authorizedTempPickCodes.entries()) {
        if (v.expiresAt <= now) {
          this.authorizedTempPickCodes.delete(k);
          prunedEntries += 1;
        }
      }
      for (const [k, v] of this.authorizedStrmPickCodes.entries()) {
        if (v.expiresAt <= now) {
          this.authorizedStrmPickCodes.delete(k);
          prunedEntries += 1;
        }
      }
      prunedEntries += this.getLibraryRectifyService().pruneExpiredScanCache(now);

      prunedEntries += pruneExpiredStreamCaches();
      prunedEntries += pruneExpiredVirtualCaches();
      prunedEntries += pruneStandaloneRuntimeCaches();
      prunedEntries += pruneRapid115Caches();
      prunedEntries += pruneExpiredShareProbeSnapshots();
      prunedEntries += pruneExpiredAliShareVideosCache();
      prunedEntries += prunePosterHotMemCache();

      // Crash-residual cleanup: strip heavy file lists from any already-closed pending history items
      let strippedHistoryFiles = 0;
      for (const p of this.pending) {
        if (p.state !== 'wait' && p.staging_files && p.staging_files.length > 0) {
          p.staging_files = undefined;
          strippedHistoryFiles += 1;
        }
      }
      if (strippedHistoryFiles > 0) {
        prunedEntries += strippedHistoryFiles;
        this.persist();
      }

      const dbMaint = this.db.runMaintenance();
      return {
        prunedEntries,
        walCheckpointed: dbMaint.walCheckpointed,
      };
    }
  }
  mountPrototypeMethods(Target, SchedulerStoreMixin);
}
