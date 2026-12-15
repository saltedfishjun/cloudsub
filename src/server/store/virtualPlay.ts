import type {
  InstantIngestTask,
  MediaRegion,
  MediaType,
  PanSouItem,
  SubSource,
  Subscription,
} from '../../types/cloudsub.ts';
import {
  delete115Real,
  fetchTmdbDetail,
  runWith115Priority,
} from '../drivers.ts';
import { inferSmartRegion } from '../matcher.ts';
import {
  fetchTmdbRichDetailCached,
  type ParsedVirtualItemId,
  type VirtualPlayOutcome,
} from '../embyVirtual.ts';
import {
  isSyntheticExternalId,
  resolveExternalToTmdb,
  wrapPosterForWebProxy,
} from '../externalRankings.ts';
import { findLocalPickCodeForShowEpisode } from '../strm.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods, nowSec } from './helpers.ts';

export interface VirtualPlayStoreMethods {
  resolveVirtualEmbyPlayReal(params: {
    mediaType: MediaType;
    tmdbId: number;
    season?: number;
    episode?: number;
    prefetchedCandidates?: PanSouItem[];
  }): Promise<VirtualPlayOutcome>;
  handleVirtualEmbyProgressReal(params: {
    parsed: ParsedVirtualItemId;
    positionSec: number;
    runtimeSec?: number;
    event: 'start' | 'progress' | 'stop';
  }): Promise<{ promoted: boolean; watchedSec: number; msg: string }>;
  handleVirtualEmbyFavoriteReal(params: {
    parsed: ParsedVirtualItemId;
    isFavorite: boolean;
  }): Promise<{ ok: boolean; isFavorite: boolean; protected?: boolean; subId?: number; msg: string }>;
  promoteVirtualTaskToFormalReal(params: {
    taskId?: number;
    tmdbId?: number;
    mediaType?: MediaType;
    reason: 'watch_progress' | 'favorite' | 'manual';
    watchedSec?: number;
  }): Promise<{ ok: boolean; subId?: number; created?: boolean; msg: string }>;
}

declare module '../store.ts' {
  interface CloudSubStore extends VirtualPlayStoreMethods {}
}

export function applyVirtualPlayMethods(Target: typeof CloudSubStore): void {
  class VirtualPlayStoreMixin extends Target {
    resolveVirtualEmbyPlayReal(params: {
      mediaType: MediaType;
      tmdbId: number;
      season?: number;
      episode?: number;
      prefetchedCandidates?: PanSouItem[];
    }): Promise<VirtualPlayOutcome> {
      const key = `${params.mediaType}:${params.tmdbId}:${params.season ?? 0}:${params.episode ?? 0}`;
      const existing = this.virtualPlayInFlight.get(key);
      if (existing) return existing;

      const promise = this.runVirtualEmbyPlayInternal(params).finally(() => {
        // Keep result briefly (10s) for back-to-back PlaybackInfo + /stream or retry probes, then clear
        setTimeout(() => {
          if (this.virtualPlayInFlight.get(key) === promise) {
            this.virtualPlayInFlight.delete(key);
          }
        }, 10_000);
      });

      this.virtualPlayInFlight.set(key, promise);
      return promise;
    }

    private async runVirtualEmbyPlayInternal(params: {
      mediaType: MediaType;
      tmdbId: number;
      season?: number;
      episode?: number;
      prefetchedCandidates?: PanSouItem[];
    }): Promise<VirtualPlayOutcome> {
      // 1. Instant 0ms hit if this movie or episode already exists on disk (formal archive or _temp)
      if (this.cfg.strm_dir?.trim()) {
        const localHit = findLocalPickCodeForShowEpisode({
          strmRoot: this.cfg.strm_dir,
          tmdbId: params.tmdbId,
          mediaType: params.mediaType,
          season: params.season,
          episode: params.episode,
        });
        if (localHit?.pickCode) {
          return {
            outcome: 'stream',
            pickCode: localHit.pickCode,
            fileName: localHit.fileName,
            message: `命中本地已入库文件：${localHit.fileName}`,
          };
        }
      }

      if (!this.secrets.cookie115.trim()) {
        return {
          outcome: 'error',
          message: '未登录 115 网盘，无法执行虚拟点播',
        };
      }

      // 2. Fetch canonical detail from Virtual cache (supports Douban/Bangumi without TMDB Key) or TMDB API
      let title = `TMDB #${params.tmdbId}`;
      let year = '';
      let poster = '';
      const cachedRich = await fetchTmdbRichDetailCached({
        base: this.cfg.tmdb_base,
        apiKey: this.secrets.tmdb_api_key,
        mediaType: params.mediaType,
        tmdbId: params.tmdbId,
      });
      if (cachedRich?.item) {
        title = cachedRich.item.title || title;
        year = cachedRich.item.year || '';
        poster = wrapPosterForWebProxy(cachedRich.item.poster || '');
      } else if (this.secrets.tmdb_api_key.trim() && !isSyntheticExternalId(params.tmdbId)) {
        const d = await fetchTmdbDetail({
          base: this.cfg.tmdb_base,
          apiKey: this.secrets.tmdb_api_key,
          mediaType: params.mediaType,
          tmdbId: params.tmdbId,
        });
        if (d.ok && d.item) {
          title = d.item.title || title;
          year = d.item.year || '';
          poster = d.item.poster || '';
        }
      }

      const now = nowSec();
      const ttlHours = Math.max(1, Math.min(720, Number(this.cfg.instant_temp_ttl_hours || 24)));
      const epTag =
        params.mediaType === 'tv' && params.season !== undefined && params.episode !== undefined
          ? ` S${String(params.season).padStart(2, '0')}E${String(params.episode).padStart(2, '0')}`
          : '';
      const alreadySubscribed = this.subs.some(
        (s) => s.tmdb_id === params.tmdbId && s.media_type === params.mediaType
      );
      const trialOnly = !alreadySubscribed;

      const task: InstantIngestTask = {
        id: ++this.nextInstantId,
        query: `${title}${epTag}`.trim(),
        source: 'emby_virtual',
        tmdb_id: params.tmdbId,
        media_type: params.mediaType,
        title,
        year,
        poster,
        status: 'searching',
        stage_msg: trialOnly
          ? `Emby 虚拟点播触发试看《${title}${epTag}》，正在检索网盘资源…`
          : `Emby 虚拟点播触发《${title}${epTag}》（已订阅），正在检索网盘资源…`,
        file_count: 0,
        trial_only: trialOnly,
        watched_sec: 0,
        expires_at: now + ttlHours * 3600,
        created_at: now,
        updated_at: now,
      };
      this.instantTasks.unshift(task);
      if (this.instantTasks.length > 120) this.instantTasks.length = 120;
      this.addLog(
        'INFO',
        'Emby虚拟点播',
        `用户点击播放虚拟条目《${title}${epTag}》(TMDB:${params.tmdbId}，${trialOnly ? '临时试看模式' : '已订阅直入库'})，开始检索网盘资源`
      );
      this.persist();

      // 3. Race early outcome (stream ready or no-source/auto-subscribed) against 22s player wait budget
      return await new Promise<VirtualPlayOutcome>((resolve) => {
        let settled = false;
        const finish = (outcome: VirtualPlayOutcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(waitTimer);
          resolve(outcome);
        };

        const waitTimer = setTimeout(() => {
          finish({
            outcome: 'processing',
            taskId: task.id,
            message: `《${title}》已匹配资源并正在后台高速转存，请 15 秒后再次点击播放`,
          });
        }, 22_000);

        void this.executeInstantIngestTask(task.id, alreadySubscribed ? false : undefined, {
          tmdbId: params.tmdbId,
          mediaType: params.mediaType,
          targetSeason: params.season,
          targetEpisode: params.episode,
          trialOnly,
          isVirtualPlay: true,
          autoSubscribeOnNoResource: Boolean(this.cfg.instant_no_source_auto_sub),
          prefetchedCandidates: params.prefetchedCandidates,
          onEarlyOutcome: (out) => finish({ ...out, taskId: task.id }),
        }).then(() => {
          if (!settled) {
            const finalTask = this.instantTasks.find((t) => t.id === task.id);
            if (finalTask?.status === 'subscribed') {
              finish({
                outcome: 'subscribed',
                subId: finalTask.sub_id,
                taskId: task.id,
                message: finalTask.stage_msg,
              });
            } else if (finalTask?.status === 'failed' && !this.cfg.instant_no_source_auto_sub) {
              finish({
                outcome: 'no_source',
                taskId: task.id,
                message: finalTask.stage_msg || '暂未找到可用网盘资源，可点击收藏加入订阅',
              });
            } else {
              finish({
                outcome: 'error',
                taskId: task.id,
                message: finalTask?.stage_msg || '虚拟点播处理未完成',
              });
            }
          }
        });
      });
    }

    /**
     * Handles Emby playback progress / stop callbacks for virtual items (`cs_tmdb_*`).
     * Once watched time >= `instant_watch_promote_min` minutes OR progress >= `instant_watch_promote_pct`%,
     * automatically adds the CloudSub subscription and promotes the trial task into the formal library.
     */
    async handleVirtualEmbyProgressReal(params: {
      parsed: ParsedVirtualItemId;
      positionSec: number;
      runtimeSec?: number;
      event: 'start' | 'progress' | 'stop';
    }): Promise<{ promoted: boolean; watchedSec: number; msg: string }> {
      const posSec = Math.max(0, Math.floor(Number(params.positionSec || 0)));
      const runtimeSec = Math.max(0, Math.floor(Number(params.runtimeSec || 0)));
      const { tmdbId, mediaType } = params.parsed;

      // Ignore very short ticks (such as our 8-second status notice videos)
      if (posSec < 15) {
        return { promoted: false, watchedSec: posSec, msg: '播放时长过短，暂不计入试看进度' };
      }

      const trialTask = this.instantTasks.find(
        (t) =>
          t.tmdb_id === tmdbId &&
          t.media_type === mediaType &&
          t.trial_only &&
          !t.promoted_at &&
          (t.status === 'temp_ready' || t.status === 'searching')
      );

      if (trialTask && posSec > (trialTask.watched_sec || 0)) {
        trialTask.watched_sec = posSec;
        trialTask.updated_at = nowSec();
        this.persist();
      }

      const alreadySubscribed = this.subs.some((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
      if (alreadySubscribed && !trialTask) {
        return { promoted: false, watchedSec: posSec, msg: '该片已订阅且无待转正试看任务' };
      }

      const minMin = Math.max(0, Number(this.cfg.instant_watch_promote_min ?? 5));
      const minPct = Math.max(0, Number(this.cfg.instant_watch_promote_pct ?? 15));
      if (minMin === 0 && minPct === 0) {
        return { promoted: false, watchedSec: posSec, msg: '已关闭观看进度自动转正订阅' };
      }

      const hitTime = minMin > 0 && posSec >= minMin * 60;
      const hitPct = minPct > 0 && runtimeSec > 60 && (posSec / runtimeSec) * 100 >= minPct;
      if (!hitTime && !hitPct) {
        return { promoted: false, watchedSec: posSec, msg: `试看进度 ${posSec}s，未达转正阈值` };
      }

      const res = await this.promoteVirtualTaskToFormalReal({
        taskId: trialTask?.id,
        tmdbId,
        mediaType,
        reason: 'watch_progress',
        watchedSec: posSec,
      });
      return { promoted: res.ok, watchedSec: posSec, msg: res.msg };
    }

    /**
     * Handles native Emby ❤️ Favorite button on virtual TMDB items (`POST|DELETE /Users/:uid/FavoriteItems/cs_tmdb_*`).
     * - Favorite (true): immediately subscribes in CloudSub (tagged `emby_favorite`) and promotes any trial task.
     * - Unfavorite (false): protects CloudSub panel direct subscriptions (`manual` / `instant`) from accidental deletion
     *   when `instant_unfav_protect_manual` is enabled; cleanly deletes Emby-originated subscriptions (`emby_favorite`,
     *   `emby_watch`, `emby_no_source`).
     */
    async handleVirtualEmbyFavoriteReal(params: {
      parsed: ParsedVirtualItemId;
      isFavorite: boolean;
    }): Promise<{ ok: boolean; isFavorite: boolean; protected?: boolean; subId?: number; msg: string }> {
      const { tmdbId, mediaType } = params.parsed;

      if (!params.isFavorite) {
        const idx = this.subs.findIndex((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
        if (idx >= 0) {
          const target = this.subs[idx];
          const isDirectManualSub =
            !target.sub_source || target.sub_source === 'manual' || target.sub_source === 'instant';
          if (this.cfg.instant_unfav_protect_manual !== false && isDirectManualSub) {
            this.addLog(
              'INFO',
              'Emby收藏防误删',
              `已拦截 Emby 取消收藏《${target.title}》(TMDB:${tmdbId})：该条目为 CloudSub 面板直接订阅，已受防误删保护，如需删除请前往 CloudSub 订阅页`
            );
            return {
              ok: true,
              isFavorite: true,
              protected: true,
              subId: target.id,
              msg: `《${target.title}》为 CloudSub 面板直接订阅，已防误删保护`,
            };
          }
          const removed = this.subs.splice(idx, 1)[0];
          this.addLog(
            'INFO',
            'Emby收藏取消订阅',
            `用户在 Emby 取消收藏《${removed.title}》(TMDB:${tmdbId}，来源：${removed.sub_source || 'emby'})，已移除 CloudSub 订阅`
          );
          this.persist();
          return { ok: true, isFavorite: false, msg: `已取消订阅《${removed.title}》` };
        }
        return { ok: true, isFavorite: false, msg: '未找到对应订阅' };
      }

      const trialTask = this.instantTasks.find(
        (t) => t.tmdb_id === tmdbId && t.media_type === mediaType && t.trial_only && !t.promoted_at
      );
      const promoted = await this.promoteVirtualTaskToFormalReal({
        taskId: trialTask?.id,
        tmdbId,
        mediaType,
        reason: 'favorite',
      });
      return {
        ok: promoted.ok,
        isFavorite: true,
        subId: promoted.subId,
        msg: promoted.msg,
      };
    }

    /**
     * Promotes a virtual try-watch item (or any TMDB virtual item) into a formal CloudSub subscription,
     * and if a trial transfer exists, kicks off background formal archiving + cleans up the temp 115 folder.
     */
    async promoteVirtualTaskToFormalReal(params: {
      taskId?: number;
      tmdbId?: number;
      mediaType?: MediaType;
      reason: 'watch_progress' | 'favorite' | 'manual';
      watchedSec?: number;
    }): Promise<{ ok: boolean; subId?: number; created?: boolean; msg: string }> {
      const task =
        params.taskId !== undefined
          ? this.instantTasks.find((t) => t.id === params.taskId)
          : params.tmdbId && params.mediaType
            ? this.instantTasks.find(
                (t) => t.tmdb_id === params.tmdbId && t.media_type === params.mediaType && t.trial_only && !t.promoted_at
              )
            : undefined;

      const tmdbId = params.tmdbId || task?.tmdb_id || 0;
      const mediaType: MediaType = params.mediaType || task?.media_type || 'movie';
      if (!tmdbId) {
        return { ok: false, msg: '缺少 TMDB ID，无法转正订阅' };
      }

      const lockKey = `${mediaType}:${tmdbId}`;
      if (this.promotingVirtualKeys.has(lockKey)) {
        const existing = this.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
        return { ok: true, subId: existing?.id, msg: '该片正在转正处理中' };
      }
      this.promotingVirtualKeys.add(lockKey);

      try {
        let existingSub = this.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
        let subCreated = false;

        if (!existingSub) {
          let title = task?.title || `TMDB #${tmdbId}`;
          let year = task?.year || '';
          let poster = task?.poster || '';
          let overview = '';
          let originalTitle = '';
          let genres: string[] = [];
          let region: MediaRegion = '其他';
          let totalEps = mediaType === 'movie' ? 1 : 0;
          let seasonMap: Subscription['season_map'] = undefined;
          let tmdbStatus = '';
          let airedEps: number | undefined = undefined;

          const cachedRich = await fetchTmdbRichDetailCached({
            base: this.cfg.tmdb_base,
            apiKey: this.secrets.tmdb_api_key,
            mediaType,
            tmdbId,
          });
          if (cachedRich?.item) {
            title = cachedRich.item.title || title;
            year = cachedRich.item.year || year;
            poster = wrapPosterForWebProxy(cachedRich.item.poster || poster);
            overview = cachedRich.item.overview || overview;
            originalTitle = cachedRich.item.original_title || originalTitle;
            genres = cachedRich.item.genres || genres;
            region = cachedRich.item.region || inferSmartRegion({ title, alias: originalTitle, overview });
            totalEps = cachedRich.item.episodes || totalEps;
            seasonMap = cachedRich.item.season_map;
            tmdbStatus = cachedRich.item.tmdb_status || '';
            airedEps = cachedRich.item.aired_episodes;
          }

          let effectiveTmdbId = tmdbId;
          if (this.secrets.tmdb_api_key.trim() && isSyntheticExternalId(tmdbId) && title && !title.startsWith('TMDB #')) {
            const bridged = await resolveExternalToTmdb({
              title,
              originalTitle,
              year,
              mediaType,
              tmdbBase: this.cfg.tmdb_base,
              tmdbApiKey: this.secrets.tmdb_api_key,
            });
            if (bridged.resolved && bridged.tmdbId) {
              const alreadyByReal = this.subs.find(
                (s) => s.tmdb_id === bridged.tmdbId && s.media_type === mediaType
              );
              if (alreadyByReal) {
                existingSub = alreadyByReal;
              } else {
                effectiveTmdbId = bridged.tmdbId;
              }
            }
          }

          if (!existingSub && this.secrets.tmdb_api_key.trim() && !isSyntheticExternalId(effectiveTmdbId)) {
            const d = await fetchTmdbDetail({
              base: this.cfg.tmdb_base,
              apiKey: this.secrets.tmdb_api_key,
              mediaType,
              tmdbId: effectiveTmdbId,
              includeAiredSeasonCounts: mediaType === 'tv',
            });
            if (d.ok && d.item) {
              title = d.item.title || title;
              year = d.item.year || year;
              poster = d.item.poster || poster;
              overview = d.item.overview || overview;
              originalTitle = d.item.original_title || originalTitle;
              genres = d.item.genres || genres;
              region = d.item.region || inferSmartRegion({ title, alias: originalTitle, overview });
              totalEps = d.item.episodes || totalEps;
              seasonMap = d.item.season_map;
              tmdbStatus = d.item.tmdb_status || '';
              airedEps = d.item.aired_episodes;
            }
          }

          if (!existingSub) {
            const promotedSource: SubSource =
              params.reason === 'favorite'
                ? 'emby_favorite'
                : params.reason === 'watch_progress'
                  ? 'emby_watch'
                  : 'instant';
            existingSub = this.addSubscription({
              tmdb_id: effectiveTmdbId,
              media_type: mediaType,
              title,
              year,
              poster,
              overview,
              alias: originalTitle,
              genres,
              region,
              sub_source: promotedSource,
            });
            if (totalEps > 0) {
              existingSub.total_eps = Math.max(existingSub.total_eps, totalEps);
              existingSub.missing_eps = Math.max(0, existingSub.total_eps - existingSub.have_eps);
            }
            if (seasonMap && seasonMap.length > 0) existingSub.season_map = seasonMap;
            if (tmdbStatus) existingSub.tmdb_status = tmdbStatus;
            if (typeof airedEps === 'number' && Number.isFinite(airedEps) && airedEps >= 0) {
              existingSub.aired_eps = Math.floor(airedEps);
            }
            existingSub.status = 'active';
            existingSub.state = 'tracking';
            existingSub.state_detail =
              params.reason === 'watch_progress'
                ? `Emby 试看满 ${Math.max(1, Math.round((params.watchedSec || 0) / 60))} 分钟 · 自动转正追更`
                : params.reason === 'favorite'
                  ? 'Emby 收藏加入追更'
                  : '点播记录手动转正追更';
            subCreated = true;
          }
        }

        const reasonLabel =
          params.reason === 'watch_progress'
            ? `试看满 ${Math.max(1, Math.round((params.watchedSec || 0) / 60))} 分钟自动转正`
            : params.reason === 'favorite'
              ? 'Emby ❤️ 收藏订阅'
              : '手动转正订阅';

        const now = nowSec();
        if (task) {
          const oldTempCloudCid = task.temp_cloud_cid;
          const oldTempCloudFids = task.temp_cloud_fids;
          task.trial_only = false;
          task.promoted_at = now;
          task.sub_id = existingSub.id;
          task.sub_created = subCreated;
          task.updated_at = now;

          if (task.share_url && this.secrets.cookie115.trim()) {
            task.stage_msg = `${reasonLabel}（订阅 #${existingSub.id}），正在后台正式归档全片至媒体库…`;
            this.persist();
            void this.executeInstantIngestTask(task.id, false, {
              tmdbId,
              mediaType,
              trialOnly: false,
              existingShare: {
                cloud: task.cloud || '115',
                url: task.share_url,
                pw: task.share_pw,
                note: task.share_note,
              },
            }).then(async () => {
              // Once formal archiving finishes, clean up old temp 115 folder so no duplicate remains in staging
              const cur = this.instantTasks.find((x) => x.id === task.id);
              if (cur?.status === 'archived' && this.secrets.cookie115.trim()) {
                const toDel = oldTempCloudCid ? [oldTempCloudCid] : oldTempCloudFids || [];
                if (toDel.length > 0) {
                  await runWith115Priority('normal', () => delete115Real(this.secrets.cookie115, toDel));
                  cur.temp_cloud_cid = undefined;
                  cur.temp_cloud_fids = undefined;
                  this.persist();
                }
              }
            });
          } else {
            task.status = 'subscribed';
            task.stage_msg = `${reasonLabel}，已加入订阅 #${existingSub.id}，后台将自动检索并入库`;
            this.persist();
          }
        } else {
          this.persist();
        }

        this.addLog('INFO', 'Emby虚拟订阅', `《${existingSub.title}》${reasonLabel} → 订阅 #${existingSub.id}`);

        if (subCreated && this.cfg.wecom_corpid && this.secrets.wecom_secret) {
          void this.sendWecomNotice({
            kind: 'companion',
            badge: reasonLabel,
            title: `${existingSub.title}${existingSub.year ? ` (${existingSub.year})` : ''}`,
            subtitle: '已自动加入 CloudSub 追更订阅并开始正式归档',
            posterUrl: existingSub.poster,
            jumpUrl: this.cfg.public_url || `https://www.themoviedb.org/${mediaType}/${tmdbId}`,
            btnText: '查看订阅',
            fields: [
              { label: '触发方式', value: reasonLabel, icon: '❤️', highlight: true },
              { label: '订阅编号', value: `#${existingSub.id}`, icon: '📌' },
            ],
            overview: (existingSub.overview || '').slice(0, 140),
            footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
          });
        }

        return {
          ok: true,
          subId: existingSub.id,
          created: subCreated,
          msg: `《${existingSub.title}》${reasonLabel}成功（订阅 #${existingSub.id}）`,
        };
      } finally {
        this.promotingVirtualKeys.delete(lockKey);
      }
    }
  }
  mountPrototypeMethods(Target, VirtualPlayStoreMixin);
}
