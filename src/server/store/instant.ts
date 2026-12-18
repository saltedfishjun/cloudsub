import path from 'node:path';
import type {
  CloudKind,
  InstantIngestTask,
  MediaCategory,
  MediaRegion,
  MediaType,
  PanSouItem,
  Subscription,
} from '../../types/cloudsub.ts';
import {
  delete115Real,
  fetchTmdbAlternativeTitles,
  fetchTmdbDetail,
  isValidCloudShareUrl,
  receiveAndArchive115Real,
  runWith115Priority,
  smartResolveTmdbCandidate,
  triggerEmbyRefreshReal,
  verifyShareLinkAliveReal,
} from '../drivers.ts';
import {
  classifyMediaCategory,
  evaluateMatchAndNaming,
  extractSafeTmdbAliases,
  inferSmartRegion,
  mergeAliasStrings,
  parseWordsReplaceText,
} from '../matcher.ts';
import { aliShareRapidTransferTo115Real } from '../rapid115.ts';
import { embyProxyManager } from '../embyProxy.ts';
import type { VirtualPlayOutcome } from '../embyVirtual.ts';
import { isSyntheticExternalId } from '../externalRankings.ts';
import {
  cleanupTempStrmSubdir,
  deleteLocalStrmRelPaths,
  extractEpisodeKeyFromMediaName,
  sanitizeFsSegment,
  writeStrmFile,
} from '../strm.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods, nowSec } from './helpers.ts';

export interface InstantStoreMethods {
  triggerInstantIngestReal(params: {
    query: string;
    source: 'emby_search' | 'api' | 'ui';
    autoSubscribe?: boolean;
  }): { ok: boolean; deduplicated?: boolean; task?: InstantIngestTask; msg: string };
  setPanSouSearchCache(kw: string, items: PanSouItem[], checkedLinks?: boolean, maxItems?: number): void;
  getPanSouSearchCache(
    kw: string,
    maxAgeMs?: number): { items: PanSouItem[]; checkedLinks: boolean; cachedAt: number } | null;
  /** @internal */
  executeInstantIngestTask(
    taskId: number,
    autoSubscribeOverride?: boolean,
    opts?: {
      tmdbId?: number;
      mediaType?: MediaType;
      targetSeason?: number;
      targetEpisode?: number;
      trialOnly?: boolean;
      isVirtualPlay?: boolean;
      autoSubscribeOnNoResource?: boolean;
      existingShare?: {
        cloud: CloudKind;
        url: string;
        pw?: string;
        note?: string;
      };
      prefetchedCandidates?: PanSouItem[];
      onEarlyOutcome?: (outcome: VirtualPlayOutcome) => void;
    }
  ): Promise<void>;
  cleanupExpiredInstantTempReal(forceTaskId?: number): Promise<{
    ok: boolean;
    cleanedTasks: number;
    removedFiles: number;
    msg: string;
  }>;
  rejectInstantTaskReal(params: {
    taskId: number;
    deleteCloud?: boolean;
    removeSub?: boolean;
  }): Promise<{ ok: boolean; msg: string }>;
  deleteInstantTaskRecord(taskId: number): { ok: boolean; msg: string };
  clearInstantTaskRecords(scope?: 'finished' | 'failed' | 'all'): {
    ok: boolean;
    removed: number;
    msg: string;
  };
}

declare module '../store.ts' {
  interface CloudSubStore extends InstantStoreMethods {}
}

export function applyInstantMethods(Target: typeof CloudSubStore): void {
  class InstantStoreMixin extends Target {
    /**
     * Emby Instant Ingest ("搜索即时入库 + 边看边归档 + 自动加入已完成订阅洗版 + 定时清理临时目录"):
     * Starts immediately (non-blocking), writes temporary STRM into <strm_dir>/_temp right after 115 receive
     * so Emby can play in seconds, then completes formal rename/move/STRM archiving seamlessly in background.
     */
    triggerInstantIngestReal(params: {
      query: string;
      source: 'emby_search' | 'api' | 'ui';
      autoSubscribe?: boolean;
    }): { ok: boolean; deduplicated?: boolean; task?: InstantIngestTask; msg: string } {
      const cleanQuery = String(params.query || '')
        .replace(/[\r\n\t]+/g, ' ')
        .trim()
        .slice(0, 80);
      if (cleanQuery.length < 2) {
        return { ok: false, msg: '搜索片名至少需要 2 个字符' };
      }
      if (!this.secrets.cookie115.trim()) {
        return { ok: false, msg: '未登录 115 网盘，无法执行即时点播入库' };
      }
      if (!this.cfg.pansou_url.trim()) {
        return { ok: false, msg: '未配置 PanSou 搜索地址，无法自动检索网盘资源' };
      }

      const now = nowSec();
      const normQ = cleanQuery.toLowerCase().replace(/\s+/g, ' ');
      const inFlight = this.instantTasks.find(
        (t) =>
          t.query.toLowerCase().replace(/\s+/g, ' ') === normQ &&
          (t.status === 'searching' || t.status === 'temp_ready') &&
          now - t.created_at < 300
      );
      if (inFlight) {
        return {
          ok: true,
          deduplicated: true,
          task: inFlight,
          msg: `「${cleanQuery}」正在处理中（${inFlight.stage_msg}）`,
        };
      }

      const ttlHours = Math.max(1, Math.min(720, Number(this.cfg.instant_temp_ttl_hours || 24)));
      const task: InstantIngestTask = {
        id: ++this.nextInstantId,
        query: cleanQuery,
        source: params.source,
        title: cleanQuery,
        year: '',
        poster: '',
        status: 'searching',
        stage_msg: '正在检索 TMDB 与 PanSou 网盘资源…',
        file_count: 0,
        expires_at: now + ttlHours * 3600,
        created_at: now,
        updated_at: now,
      };

      this.instantTasks.unshift(task);
      if (this.instantTasks.length > 120) this.instantTasks.length = 120;
      const srcLabel =
        params.source === 'emby_search' ? 'Emby搜索' : params.source === 'api' ? '外部API' : '面板触发';
      this.addLog('INFO', '即时点播', `[${srcLabel}] 收到即时入库请求：「${cleanQuery}」`);
      this.persist();

      void this.executeInstantIngestTask(task.id, params.autoSubscribe);

      return {
        ok: true,
        task,
        msg: `已启动「${cleanQuery}」即时入库（约 10–25 秒出现在 Emby 临时点播库，并自动边看边归档）`,
      };
    }

    /**
     * Resolves a user clicking Play on a TMDB virtual item injected into Emby (port 8095).
     * - If the target movie/episode already has a local `.strm` (formal or temp), returns its 115 pickCode in 0ms.
     * - Otherwise searches PanSou & live-verifies candidates:
     *   - Resource found -> starts high-priority transfer & returns `stream` as soon as target pickCode is ready (<=22s),
     *     or `processing` if still transferring in background.
     *   - No resource found -> automatically adds the TMDB item to CloudSub subscriptions ("另类订阅") and returns `subscribed`.
     */
    private normalizePanSouCacheKey(kw: string): string {
      return String(kw || '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
    }

    setPanSouSearchCache(kw: string, items: PanSouItem[], checkedLinks = false, maxItems = 60): void {
      const key = this.normalizePanSouCacheKey(kw);
      if (!key) return;
      const cap = Math.max(1, Math.min(200, Math.floor(maxItems || 60)));
      const cloned = items.slice(0, cap).map((it) => ({ ...it }));
      this.pansouSearchCache.set(key, {
        items: cloned,
        checkedLinks,
        cachedAt: Date.now(),
      });
      if (this.pansouSearchCache.size > 80) {
        const oldestKey = this.pansouSearchCache.keys().next().value;
        if (oldestKey) this.pansouSearchCache.delete(oldestKey);
      }
    }

    getPanSouSearchCache(
      kw: string,
      maxAgeMs = 10 * 60 * 1000
    ): { items: PanSouItem[]; checkedLinks: boolean; cachedAt: number } | null {
      const key = this.normalizePanSouCacheKey(kw);
      if (!key) return null;
      const hit = this.pansouSearchCache.get(key);
      if (!hit) return null;
      if (Date.now() - hit.cachedAt > maxAgeMs) {
        this.pansouSearchCache.delete(key);
        return null;
      }
      return {
        items: hit.items.map((it) => ({ ...it })),
        checkedLinks: hit.checkedLinks,
        cachedAt: hit.cachedAt,
      };
    }

    async executeInstantIngestTask(
      taskId: number,
      autoSubscribeOverride?: boolean,
      opts?: {
        tmdbId?: number;
        mediaType?: MediaType;
        targetSeason?: number;
        targetEpisode?: number;
        trialOnly?: boolean;
        isVirtualPlay?: boolean;
        autoSubscribeOnNoResource?: boolean;
        existingShare?: {
          cloud: CloudKind;
          url: string;
          pw?: string;
          note?: string;
        };
        prefetchedCandidates?: PanSouItem[];
        onEarlyOutcome?: (outcome: VirtualPlayOutcome) => void;
      }
    ): Promise<void> {
      const getTask = () => this.instantTasks.find((t) => t.id === taskId);
      const updateTask = (patch: Partial<InstantIngestTask>) => {
        const t = getTask();
        if (!t) return;
        Object.assign(t, patch, { updated_at: nowSec() });
        this.persist();
      };

      const task = getTask();
      if (!task) return;

      try {
        // 1. Resolve canonical TMDB metadata (exact by tmdbId when invoked via virtual item, else search)
        const yearHintMatch = task.query.match(/\b((?:19|20)\d{2})\b/);
        const hintYear = yearHintMatch ? yearHintMatch[1] : '';
        const searchTitle = task.query.replace(/\b(?:19|20)\d{2}\b/g, '').trim() || task.query;

        let tmdbId = opts?.tmdbId || 0;
        let mediaType: MediaType = opts?.mediaType || 'movie';
        let title = searchTitle;
        let year = hintYear;
        let poster = '';
        let overview = '';
        let originalTitle = '';
        let genres: string[] = [];
        let region: MediaRegion = '其他';
        let totalEps = mediaType === 'movie' ? 1 : 0;
        let seasonMap: Subscription['season_map'] = undefined;
        let tmdbStatus = '';
        let airedEps: number | undefined = undefined;

        if (this.secrets.tmdb_api_key.trim()) {
          if (tmdbId > 0) {
            const detailRes = await fetchTmdbDetail({
              tmdbId,
              mediaType,
              apiKey: this.secrets.tmdb_api_key,
              base: this.cfg.tmdb_base,
              includeAiredSeasonCounts: mediaType === 'tv',
            });
            const detail = detailRes.ok ? detailRes.item : undefined;
            if (detail) {
              title = detail.title || title;
              year = detail.year || year;
              poster = detail.poster || poster;
              overview = detail.overview || overview;
              originalTitle = detail.original_title || originalTitle;
              genres = detail.genres?.length ? detail.genres : genres;
              region = detail.region || inferSmartRegion({ title, alias: originalTitle, overview });
              totalEps = detail.episodes || totalEps;
              seasonMap = detail.season_map;
              tmdbStatus = detail.tmdb_status || '';
              airedEps = detail.aired_episodes;
            }
          } else {
            const resolvedTmdb = await smartResolveTmdbCandidate({
              query: searchTitle,
              hintYear,
              preferMediaType: mediaType === 'tv' || mediaType === 'movie' ? mediaType : 'any',
              apiKey: this.secrets.tmdb_api_key,
              base: this.cfg.tmdb_base,
              minSim: 0.72,
            });
            const best = resolvedTmdb.item;
            if (best) {
              tmdbId = best.tmdb_id;
              mediaType = best.media_type;
              title = best.title || searchTitle;
              year = best.year || hintYear;
              poster = best.poster || '';
              overview = best.overview || '';
              originalTitle = best.original_title || '';
              genres = best.genres || [];
              region = best.region || inferSmartRegion({ title, alias: originalTitle, overview });
              totalEps = best.episodes || 1;

              const detailRes = await fetchTmdbDetail({
                tmdbId,
                mediaType,
                apiKey: this.secrets.tmdb_api_key,
                base: this.cfg.tmdb_base,
                includeAiredSeasonCounts: mediaType === 'tv',
              });
              const detail = detailRes.ok ? detailRes.item : undefined;
              if (detail) {
                title = detail.title || title;
                year = detail.year || year;
                poster = detail.poster || poster;
                overview = detail.overview || overview;
                originalTitle = detail.original_title || originalTitle;
                genres = detail.genres?.length ? detail.genres : genres;
                region = detail.region || region;
                totalEps = detail.episodes || totalEps;
                seasonMap = detail.season_map;
                tmdbStatus = detail.tmdb_status || '';
                airedEps = detail.aired_episodes;
              }
            }
          }
        }

        const handleNoResource = async (reason: string) => {
          if (opts?.autoSubscribeOnNoResource && tmdbId > 0) {
            const existingSub = this.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
            let linkedSub = existingSub;
            let created = false;
            if (!linkedSub) {
              linkedSub = this.addSubscription({
                tmdb_id: tmdbId,
                media_type: mediaType,
                title,
                year,
                poster,
                overview,
                alias: originalTitle,
                genres,
                region,
                sub_source: 'emby_no_source',
              });
              if (totalEps > 0) {
                linkedSub.total_eps = Math.max(linkedSub.total_eps, totalEps);
                linkedSub.missing_eps = Math.max(0, linkedSub.total_eps - linkedSub.have_eps);
              }
              if (seasonMap && seasonMap.length > 0) linkedSub.season_map = seasonMap;
              if (tmdbStatus) linkedSub.tmdb_status = tmdbStatus;
              if (typeof airedEps === 'number' && Number.isFinite(airedEps) && airedEps >= 0) {
                linkedSub.aired_eps = Math.floor(airedEps);
              }
              linkedSub.status = 'active';
              linkedSub.state = 'tracking';
              linkedSub.state_detail = 'Emby 点播无源 · 已自动加入追更';
              created = true;
            }
            const subMsg = created
              ? `${reason}，已自动加入 CloudSub 追更订阅 (#${linkedSub.id})`
              : `${reason}，该片已在 CloudSub 追更订阅中 (#${linkedSub.id})`;
            updateTask({
              status: 'subscribed',
              sub_id: linkedSub.id,
              sub_created: created,
              stage_msg: subMsg,
            });
            this.addLog('INFO', 'Emby虚拟订阅', `《${title}${year ? ` (${year})` : ''}》${subMsg}`);
            if (created && this.cfg.wecom_corpid && this.secrets.wecom_secret) {
              void this.sendWecomNotice({
                kind: 'companion',
                badge: 'Emby 点播自动订阅',
                title: `${title}${year ? ` (${year})` : ''}`,
                subtitle: '当前暂无可用网盘资源，已为您自动加入追更队列',
                posterUrl: poster,
                jumpUrl: this.cfg.public_url || `https://www.themoviedb.org/${mediaType}/${tmdbId}`,
                btnText: '查看订阅',
                fields: [
                  { label: '触发来源', value: 'Emby 虚拟条目点击播放', icon: '🎬', highlight: true },
                  { label: '原因说明', value: reason, icon: '🔎' },
                  { label: '追更状态', value: `已加入订阅 #${linkedSub.id}，后续有源将自动入库`, icon: '📌' },
                ],
                overview: overview.slice(0, 140),
                footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
              });
            }
            opts.onEarlyOutcome?.({
              outcome: 'subscribed',
              subId: linkedSub.id,
              message: subMsg,
            });
            return;
          }
          if (opts?.isVirtualPlay) {
            const hintMsg = `${reason}（未开启无源自动订阅，可在 Emby 点 ❤️ 收藏加入追更）`;
            updateTask({ status: 'failed', stage_msg: hintMsg });
            this.addLog('INFO', 'Emby虚拟点播', `《${title}》${hintMsg}`);
            opts.onEarlyOutcome?.({ outcome: 'no_source', message: hintMsg });
            return;
          }
          updateTask({ status: 'failed', stage_msg: reason });
          this.addLog('WARN', '即时点播', `《${title}》${reason}`);
          opts?.onEarlyOutcome?.({ outcome: 'error', message: reason });
        };

        updateTask({
          tmdb_id: tmdbId || undefined,
          media_type: mediaType,
          title,
          year,
          poster,
          stage_msg: `已识别《${title}${year ? ` (${year})` : ''}》，正在搜索并验活网盘资源…`,
        });

        // 2. Search PanSou & score + live-verify top candidates (or reuse existingShare during promotion)
        const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
        let chosenCloud: CloudKind = '115';
        let chosenUrl = '';
        let chosenPw = '';
        let chosenNote = '';
        let chosenScore = 0.9;
        let chosenTagString = '原画直连';

        if (opts?.existingShare?.url) {
          chosenCloud = opts.existingShare.cloud;
          chosenUrl = opts.existingShare.url;
          chosenPw = opts.existingShare.pw || '';
          chosenNote = opts.existingShare.note || title;
        } else {
          const canAli = Boolean(this.secrets.ali_refresh_token.trim() && !this.cfg.ali_auth_circuit_open);
          const matchedSubForAlias = this.subs.find(
            (s) => (tmdbId > 0 && s.tmdb_id === tmdbId && s.media_type === mediaType) || (s.official || s.title) === title
          );
          const instantTmdbAltTitles =
            tmdbId > 0 && !isSyntheticExternalId(tmdbId) && tmdbId < 9000000 && this.secrets.tmdb_api_key.trim()
              ? await fetchTmdbAlternativeTitles({
                  base: this.cfg.tmdb_base,
                  apiKey: this.secrets.tmdb_api_key,
                  mediaType,
                  tmdbId,
                })
              : [];
          const instantAlias = mergeAliasStrings(
            matchedSubForAlias?.alias,
            extractSafeTmdbAliases({
              primaryTitle: title,
              tmdbAltTitles: instantTmdbAltTitles,
              existingAlias: matchedSubForAlias?.alias,
            }),
            8
          );

          const scoreAndPick = async (rawItems: PanSouItem[], skipVerifiedOkCheck: boolean) => {
            const scored = rawItems
              .filter(
                (it) =>
                  it.valid !== 'dead' &&
                  (it.cloud === '115' || (it.cloud === 'aliyun' && canAli)) &&
                  isValidCloudShareUrl(it.url)
              )
              .map((it) => {
                const m = evaluateMatchAndNaming({
                  subTitle: title,
                  alias: instantAlias,
                  subYear: year,
                  tmdbId,
                  mediaType,
                  genres,
                  region,
                  overview,
                  note: it.note,
                  excludeWords: this.cfg.exclude_words,
                  noiseWords: this.cfg.noise_words,
                  minScore: Math.max(0.55, this.cfg.min_score - 0.1),
                  categoryDirs: this.cfg.category_dirs,
                  customReplaceRules: customRules,
                  seasonMap,
                  totalEps,
                  airedEps,
                  tmdbStatus,
                });
                // Prefer 115 slightly over Aliyun for faster instant playback, and prefer already-verified live links
                const rankScore =
                  m.score +
                  (it.cloud === '115' ? 0.06 : 0) +
                  (m.quality_rank >= 40 ? 0.04 : 0) +
                  (it.valid === 'ok' ? 0.03 : 0);
                return { item: it, match: m, rankScore };
              })
              .filter((x) => x.match.score >= Math.max(0.55, this.cfg.min_score - 0.12) && x.match.verdict !== 'rejected')
              .sort((a, b) => b.rankScore - a.rankScore);

            if (scored.length === 0) {
              return { scoredCount: 0, chosen: null as (typeof scored)[number] | null };
            }

            let picked: (typeof scored)[number] | null = null;
            let fallbackUnknown: (typeof scored)[number] | null = null;
            for (const cand of scored.slice(0, 6)) {
              // Reuse fresh liveness result from /api/pansou (checkLinks: true) or prefetched detail modal
              if (skipVerifiedOkCheck && cand.item.valid === 'ok') {
                picked = cand;
                break;
              }
              const v = await verifyShareLinkAliveReal({
                cloud: cand.item.cloud,
                url: cand.item.url,
                pw: cand.item.pw,
                cookie115: this.secrets.cookie115,
              });
              if (v.status === 'ok') {
                cand.item.valid = 'ok';
                picked = cand;
                break;
              }
              if (v.status === 'dead') {
                cand.item.valid = 'dead';
              }
              if (v.status === 'unknown' && !fallbackUnknown) {
                fallbackUnknown = cand;
              }
            }
            return { scoredCount: scored.length, chosen: picked || fallbackUnknown };
          };

          const prefetched = (opts?.prefetchedCandidates || []).filter(
            (it) => it && isValidCloudShareUrl(it.url) && it.valid !== 'dead'
          );
          const cachedHit =
            prefetched.length === 0
              ? this.getPanSouSearchCache(title, 10 * 60 * 1000) ||
                (searchTitle && searchTitle !== title
                  ? this.getPanSouSearchCache(searchTitle, 10 * 60 * 1000)
                  : null)
              : null;

          let chosenResult: Awaited<ReturnType<typeof scoreAndPick>> | null = null;
          let reusedCandidates = false;

          if (prefetched.length > 0) {
            reusedCandidates = true;
            updateTask({
              stage_msg: `已复用刚检索到的 ${prefetched.length} 条网盘候选，正在锁定最佳片源…`,
            });
            this.addLog(
              'INFO',
              '即时点播',
              `《${title}》直接复用详情页已搜到的 ${prefetched.length} 条网盘候选，跳过重复 PanSou 搜索`
            );
            chosenResult = await scoreAndPick(prefetched, true);
          } else if (cachedHit && cachedHit.items.length > 0) {
            reusedCandidates = true;
            updateTask({
              stage_msg: `命中近期 PanSou 搜源缓存（${cachedHit.items.length} 条），正在锁定最佳片源…`,
            });
            this.addLog(
              'INFO',
              '即时点播',
              `《${title}》命中近期 PanSou 搜源缓存（${cachedHit.items.length} 条），跳过重复搜索`
            );
            chosenResult = await scoreAndPick(cachedHit.items, cachedHit.checkedLinks);
          }

          // Fall back to live PanSou multi-alias search only when no prefetched/cached candidates yielded a usable share
          if (!chosenResult?.chosen) {
            if (!this.cfg.pansou_url.trim()) {
              await handleNoResource('未配置 PanSou 搜索地址');
              return;
            }
            if (reusedCandidates) {
              updateTask({
                stage_msg: `缓存候选中未命中可用片源，正在重新检索《${title}》网盘资源…`,
              });
            }
            const psRes = await this.searchPanSouMultiKeywords({
              primaryTitle: title,
              alias: instantAlias,
              tmdbId,
              mediaType,
              region,
              checkLinks: false,
              maxKeywords: 2,
              tmdbAltTitles: instantTmdbAltTitles,
            });
            if (!psRes.ok || psRes.items.length === 0) {
              await handleNoResource(psRes.error || `PanSou 暂未搜到《${title}》的网盘资源`);
              return;
            }
            this.setPanSouSearchCache(title, psRes.items, false);
            chosenResult = await scoreAndPick(psRes.items, false);
            if (chosenResult.scoredCount === 0) {
              await handleNoResource(`搜到 ${psRes.items.length} 条结果，但暂未匹配到符合要求的 115/阿里资源`);
              return;
            }
          }

          const chosen = chosenResult.chosen;
          if (!chosen) {
            await handleNoResource('候选网盘分享链接验活均已失效');
            return;
          }

          chosenCloud = chosen.item.cloud;
          chosenUrl = chosen.item.url;
          chosenPw = chosen.item.pw || '';
          chosenNote = chosen.item.note;
          chosenScore = Number(chosen.match.score.toFixed(2));
          chosenTagString = chosen.match.tag_string || '原画直连';
        }

        updateTask({
          cloud: chosenCloud,
          share_url: chosenUrl,
          share_pw: chosenPw,
          share_note: chosenNote,
          score: chosenScore,
          stage_msg: opts?.trialOnly
            ? `已锁定${chosenCloud === '115' ? ' 115 ' : '阿里云盘'}有效资源，正在临时转存供试看…`
            : `已锁定${chosenCloud === '115' ? ' 115 ' : '阿里云盘'}有效资源，正在高优先级转存并归档…`,
        });

        const targetEpKey =
          mediaType === 'tv' && opts?.targetSeason !== undefined && opts?.targetEpisode !== undefined
            ? `S${String(opts.targetSeason).padStart(2, '0')}E${String(opts.targetEpisode).padStart(2, '0')}`
            : null;
        let streamSignaled = false;
        const emitStreamIfMatched = (pickCode: string, fileName: string, seasonDir?: string, allowFallback = false) => {
          if (streamSignaled || !pickCode || !opts?.onEarlyOutcome) return;
          if (targetEpKey && !allowFallback) {
            const parsed = extractEpisodeKeyFromMediaName(fileName, seasonDir || '');
            if (!parsed || parsed.key !== targetEpKey) return;
          }
          streamSignaled = true;
          opts.onEarlyOutcome({
            outcome: 'stream',
            pickCode,
            fileName,
            message: `已获取 115 原画直链：${fileName}`,
          });
        };

        const tempSub = sanitizeFsSegment(this.cfg.instant_temp_subdir || '_temp');
        const strmRoot = path.resolve(this.cfg.strm_dir || path.resolve(process.cwd(), 'data', 'strm'));
        const tempRootFull = path.resolve(strmRoot, tempSub);
        const cls = classifyMediaCategory({
          mediaType,
          genres,
          region,
          categoryDirs: this.cfg.category_dirs,
          title,
          overview,
        });

        // 3. High-priority transfer + instant temp STRM generation + seamless background formal archiving
        let formalArchivePath = '';
        let archivedFids: string[] = [];
        let formalStrmPaths: string[] = [];
        let receivedCount = 0;

        const promoteMinLabel = Math.max(0, Number(this.cfg.instant_watch_promote_min ?? 5));
        const trialHintSuffix =
          promoteMinLabel > 0
            ? `仅临时试看（未加入订阅），看满 ${promoteMinLabel} 分钟或点 ❤️ 收藏自动转正入库`
            : '仅临时试看（未加入订阅），点 ❤️ 收藏可立即转正入库';

        if (chosenCloud === '115') {
          const recv = await runWith115Priority('high', () =>
            receiveAndArchive115Real({
              cookie: this.secrets.cookie115,
              shareUrl: chosenUrl,
              sharePw: chosenPw,
              stagingCid: this.cfg.cdir_cid || '0',
              libraryRootCid: this.cfg.library_root_cid || '0',
              title,
              year,
              tmdbId,
              mediaType,
              genres,
              region,
              alias: originalTitle || undefined,
              shareNote: chosenNote,
              overview,
              seasonMap,
              totalEps,
              airedEps,
              tmdbStatus,
              excludeWords: this.cfg.exclude_words,
              noiseWords: this.cfg.noise_words,
              allSubs: this.subs,
              customReplaceRules: customRules,
              categoryDirs: this.cfg.category_dirs,
              upgradeDeleteOld: this.cfg.upgrade_delete_old,
              trialOnly: Boolean(opts?.trialOnly),
              strmConfig: {
                enable: true,
                dir: this.cfg.strm_dir,
                baseUrl: this.cfg.strm_base_url,
                secret: this.secrets.strm_secret,
              },
              onVideosReady: async ({ showDirName, archivePath, tempCloudCid, videos }) => {
                // Immediately unblock waiting Emby virtual Play request with the matching 115 pickCode!
                if (videos.length > 0 && opts?.onEarlyOutcome) {
                  for (const v of videos) {
                    emitStreamIfMatched(v.pickCode, v.finalName, v.seasonDir, false);
                  }
                  if (!streamSignaled) {
                    emitStreamIfMatched(videos[0].pickCode, videos[0].finalName, videos[0].seasonDir, true);
                  }
                }

                // Auto-index into Standalone 115 Cloud Library when archiving formally
                if (videos.length > 0 && !opts?.trialOnly) {
                  const cat: MediaCategory = genres.some((g) => /纪录|documentary/i.test(g))
                    ? '纪录片'
                    : genres.some((g) => /动画|动漫|animation/i.test(g))
                      ? '动漫'
                      : mediaType === 'movie'
                        ? '电影'
                        : '剧集';
                  this.recordStandaloneArchivedFiles({
                    title,
                    year,
                    tmdbId: tmdbId || undefined,
                    mediaType,
                    category: cat,
                    poster,
                    overview,
                    genres,
                    folderPath: archivePath || showDirName,
                    files: videos.map((v) => ({
                      pickCode: v.pickCode,
                      fid: v.fid,
                      fileName: v.finalName,
                      relPath: v.seasonDir ? `${archivePath}/${v.seasonDir}/${v.finalName}` : `${archivePath}/${v.finalName}`,
                    })),
                  });
                }

                const safeShowDir = sanitizeFsSegment(showDirName);
                const writtenTempRels: string[] = [];
                for (const v of videos) {
                  const relSegs = [tempSub, safeShowDir, ...(v.seasonDir ? [v.seasonDir] : [])];
                  const wr = writeStrmFile({
                    strmRoot: this.cfg.strm_dir,
                    baseUrl: this.cfg.strm_base_url,
                    secret: this.secrets.strm_secret,
                    relativeSegments: relSegs,
                    mediaFileName: v.finalName,
                    pickCode: v.pickCode,
                  });
                  if (wr.ok && wr.strmPath && wr.strmPath.startsWith(strmRoot + path.sep)) {
                    writtenTempRels.push(path.relative(strmRoot, wr.strmPath).split(path.sep).join('/'));
                  }
                }
                updateTask({
                  status: 'temp_ready',
                  trial_only: Boolean(opts?.trialOnly),
                  temp_dir_rel: `${tempSub}/${safeShowDir}`,
                  temp_strm_paths: writtenTempRels,
                  temp_cloud_cid: tempCloudCid,
                  temp_cloud_fids: videos.map((v) => v.fid),
                  formal_archive_path: archivePath,
                  file_count: videos.length,
                  stage_msg: opts?.trialOnly
                    ? `试看已就绪（${writtenTempRels.length} 个视频）· ${trialHintSuffix}`
                    : `临时点播已就绪（${writtenTempRels.length} 个 STRM），Emby 可立即观看；后台正在边看边归档至正式库…`,
                });
                this.addLog(
                  'INFO',
                  opts?.trialOnly ? 'Emby试看点播' : '即时点播',
                  opts?.trialOnly
                    ? `《${title}》已临时转存 ${writtenTempRels.length} 个视频供试看（未进入正式库）`
                    : `《${title}》已写入 ${writtenTempRels.length} 个临时点播 STRM（${tempSub}/${safeShowDir}），正在刷新 Emby 并异步归档正式库`
                );
                if (this.cfg.emby_url && this.secrets.emby_api_key) {
                  await triggerEmbyRefreshReal({
                    embyUrl: this.cfg.emby_url,
                    apiKey: this.secrets.emby_api_key,
                    paths: [path.resolve(tempRootFull, safeShowDir), tempRootFull],
                  });
                }
              },
            })
          );

          if (!recv.ok) {
            await handleNoResource(`115 转存失败：${recv.msg}`);
            return;
          }
          if (opts?.trialOnly) {
            updateTask({
              status: 'temp_ready',
              trial_only: true,
              temp_cloud_cid: recv.tempCloudCid,
              temp_cloud_fids: recv.tempCloudFids,
              file_count: Math.max(getTask()?.file_count || 0, recv.receivedCount),
              stage_msg: `试看已就绪（${recv.receivedCount} 个视频）· ${trialHintSuffix}`,
            });
            return;
          }
          receivedCount = recv.receivedCount;
          formalArchivePath = recv.archivePath || `${cls.categoryFolder}/${cls.subCategory}/${title}`;
          archivedFids = recv.archivedFids || [];
          formalStrmPaths = recv.formalStrmRelPaths || [];
        } else {
          // Aliyun rapid transfer -> 115 (isolated single-episode temp in trialOnly, full archive otherwise)
          let firstRapidPick: { pickCode: string; fileName: string; seasonDir?: string } | null = null;
          const rapid = await runWith115Priority('high', () =>
            aliShareRapidTransferTo115Real({
              cookie115: this.secrets.cookie115,
              aliRefreshToken: this.secrets.ali_refresh_token,
              onRotatedAliToken: (newRt: string) => {
                this.secrets.ali_refresh_token = newRt;
                this.persist();
              },
              onAliFatalAuth: () => {
                this.cfg.ali_auth_circuit_open = true;
                this.persist();
              },
              aliParentId: this.cfg.ali_parent_id || 'root',
              libraryRootCid: this.cfg.library_root_cid || '0',
              shareUrl: chosenUrl,
              sharePw: chosenPw,
              title,
              year,
              tmdbId,
              mediaType,
              genres,
              region,
              alias: originalTitle || undefined,
              shareNote: chosenNote,
              overview,
              seasonMap,
              totalEps,
              airedEps,
              tmdbStatus,
              excludeWords: this.cfg.exclude_words,
              noiseWords: this.cfg.noise_words,
              allSubs: this.subs,
              customReplaceRules: customRules,
              categoryDirs: this.cfg.category_dirs,
              upgradeDeleteOld: this.cfg.upgrade_delete_old,
              trialMode: opts?.trialOnly
                ? {
                    temp115Cid: this.cfg.cdir_cid || '0',
                    tempSubdir: tempSub,
                    targetSeason: opts.targetSeason,
                    targetEpisode: opts.targetEpisode,
                  }
                : undefined,
              strmConfig: {
                enable: true,
                dir: this.cfg.strm_dir,
                baseUrl: this.cfg.strm_base_url,
                secret: this.secrets.strm_secret,
              },
              onFileRapidReady: (info) => {
                if (!firstRapidPick) firstRapidPick = info;
                emitStreamIfMatched(info.pickCode, info.fileName, info.seasonDir, false);
              },
            })
          );
          if (!rapid.ok) {
            await handleNoResource(`阿里秒传失败：${rapid.msg}`);
            return;
          }
          if (!streamSignaled && firstRapidPick) {
            const p = firstRapidPick as { pickCode: string; fileName: string; seasonDir?: string };
            emitStreamIfMatched(p.pickCode, p.fileName, p.seasonDir, true);
          }
          if (opts?.trialOnly) {
            updateTask({
              status: 'temp_ready',
              trial_only: true,
              temp_cloud_cid: rapid.tempCloudCid,
              temp_dir_rel: rapid.tempDirRel,
              temp_strm_paths: rapid.tempStrmRelPaths,
              file_count: Math.max(1, rapid.rapidCount),
              stage_msg: `试看已就绪（阿里秒传 ${rapid.rapidCount} 集）· ${trialHintSuffix}`,
            });
            this.addLog('INFO', 'Emby试看点播', `《${title}》阿里→115 单集试看秒传完成（未进入正式库）`);
            if (this.cfg.emby_url && this.secrets.emby_api_key) {
              await triggerEmbyRefreshReal({
                embyUrl: this.cfg.emby_url,
                apiKey: this.secrets.emby_api_key,
                paths: [tempRootFull],
              });
            }
            return;
          }
          receivedCount = rapid.rapidCount || 1;
          formalArchivePath = `${cls.categoryFolder}/${cls.subCategory}/${title}${year ? ` (${year})` : ''}`;
        }

        // 4. Refresh Emby formal library & record Ingested ledger
        embyProxyManager.clearMediaCache();
        let embyRefreshed = false;
        if (this.cfg.emby_url && this.secrets.emby_api_key) {
          const rf = await triggerEmbyRefreshReal({
            embyUrl: this.cfg.emby_url,
            apiKey: this.secrets.emby_api_key,
          });
          embyRefreshed = rf.ok;
        }

        const doneAt = nowSec();
        this.ingested.unshift({
          id: ++this.nextIngestId,
          tmdb_id: tmdbId || undefined,
          title,
          media_type: mediaType,
          category: cls.category,
          sub_category: cls.subCategory,
          archive_path: `${this.cfg.library_root_path}/${formalArchivePath}`,
          quality: chosenTagString,
          emby_refresh_status: embyRefreshed ? '自动刷新成功' : '等待下次扫描',
          ts: doneAt,
        });
        if (this.ingested.length > 5000) this.ingested.length = 5000;

        // 5. Reconcile any existing subscription (even when auto-subscribe is off, e.g. virtual-play promotion
        // or emby_no_source), or optionally auto-add a Completed Subscription for future 4K/REMUX upgrading.
        const shouldAutoSub =
          autoSubscribeOverride !== undefined ? autoSubscribeOverride : Boolean(this.cfg.instant_auto_subscribe);
        let linkedSubId: number | undefined;
        let subCreated = false;
        if (tmdbId > 0) {
          const existingSub = this.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
          const syncArchivedSubCounts = (target: Subscription) => {
            if (seasonMap && seasonMap.length > 0 && (!target.season_map || target.season_map.length === 0)) {
              target.season_map = seasonMap;
            }
            if (tmdbStatus && !target.tmdb_status) target.tmdb_status = tmdbStatus;
            if (
              !target.tmdb_episode_group_id &&
              target.aired_eps === undefined &&
              typeof airedEps === 'number' &&
              Number.isFinite(airedEps) &&
              airedEps >= 0
            ) {
              target.aired_eps = Math.floor(airedEps);
            }
            if (totalEps > 0) target.total_eps = Math.max(target.total_eps, totalEps);
            const localReal = this.getRealLocalArchivedCounts(target);
            const effTotal = target.media_type === 'movie' ? Math.max(1, target.total_eps) : target.total_eps;
            if (localReal) {
              target.have_eps = localReal.regularCount;
              target.special_eps = localReal.specialCount;
            } else {
              target.have_eps =
                target.media_type === 'movie'
                  ? receivedCount > 0
                    ? 1
                    : target.have_eps
                  : effTotal > 0
                    ? Math.min(effTotal, Math.max(target.have_eps, receivedCount))
                    : Math.max(target.have_eps, receivedCount);
            }
            target.missing_eps = effTotal > 0 ? Math.max(0, effTotal - target.have_eps) : 0;
            target.last_poll_at = doneAt;
            this.clearSubscriptionSuspect(target.id, true);
            this.applyCompletionPolicy(target);
          };

          if (existingSub) {
            syncArchivedSubCounts(existingSub);
            linkedSubId = existingSub.id;
          } else if (shouldAutoSub) {
            const added = this.addSubscription({
              tmdb_id: tmdbId,
              media_type: mediaType,
              title,
              year,
              poster,
              overview,
              alias: originalTitle,
              genres,
              region,
              sub_source: 'instant',
            });
            syncArchivedSubCounts(added);
            if (added.missing_eps === 0 && added.status === 'done') {
              added.state_detail =
                this.cfg.done_action === 'keep'
                  ? `即时入库·已完成（每 ${Math.max(24, this.cfg.done_poll_hours || 480)} 小时巡检洗版）`
                  : '即时入库·已完成（如需自动洗版请在设置开启「完结后保留低频洗版」）';
            }
            linkedSubId = added.id;
            subCreated = true;
          }
        }

        const subNote = subCreated
          ? '，已自动加入「已完成订阅」供后续洗版'
          : linkedSubId
            ? '，已关联现有订阅'
            : '';
        const ttlHours = Math.max(1, Math.min(720, Number(this.cfg.instant_temp_ttl_hours || 24)));
        updateTask({
          status: 'archived',
          formal_archive_path: formalArchivePath,
          archived_fids: archivedFids,
          formal_strm_paths: formalStrmPaths,
          file_count: Math.max(getTask()?.file_count || 0, receivedCount),
          sub_id: linkedSubId,
          sub_created: subCreated,
          archived_at: doneAt,
          stage_msg: `已完成正式归档（${formalArchivePath}，共 ${Math.max(receivedCount, 1)} 个视频）${subNote}；临时目录将于 ${ttlHours}h 后自动清理`,
        });
        this.addLog(
          'INFO',
          '即时点播',
          `《${title}》边看边归档完成 → 「${formalArchivePath}」（${receivedCount} 个视频${subNote}）`
        );
        this.persist();
      } catch (err) {
        updateTask({
          status: 'failed',
          stage_msg: `即时入库异常：${(err as Error).message}`,
        });
        this.addLog('ERROR', '即时点播', `《${task.title}》即时入库异常：${(err as Error).message}`);
      }
    }

    /**
     * Cleans expired temporary STRM files under <strm_dir>/_temp (never touches formal library or 115 formal files).
     * When forceTaskId is provided, cleans that task's temp STRMs immediately regardless of TTL.
     */
    async cleanupExpiredInstantTempReal(forceTaskId?: number): Promise<{
      ok: boolean;
      cleanedTasks: number;
      removedFiles: number;
      msg: string;
    }> {
      const now = nowSec();
      const tempSub = sanitizeFsSegment(this.cfg.instant_temp_subdir || '_temp');
      let cleanedTasks = 0;
      let removedFiles = 0;

      let cloudCleaned = 0;

      for (const task of this.instantTasks) {
        if (task.cleaned_at) continue;
        const hasLocalTemp = Boolean(task.temp_dir_rel || (task.temp_strm_paths && task.temp_strm_paths.length > 0));
        const hasCloudTemp = Boolean(
          task.trial_only && !task.promoted_at && (task.temp_cloud_cid || (task.temp_cloud_fids && task.temp_cloud_fids.length > 0))
        );
        if (!hasLocalTemp && !hasCloudTemp) continue;
        const isForced = forceTaskId !== undefined && task.id === forceTaskId;
        const isExpired = forceTaskId === undefined && task.expires_at > 0 && task.expires_at <= now;
        if (!isForced && !isExpired) continue;

        if (hasLocalTemp) {
          const res = cleanupTempStrmSubdir({
            strmRoot: this.cfg.strm_dir,
            tempSubdir: tempSub,
            targetDirRel: task.temp_dir_rel,
            targetFileRels: task.temp_strm_paths,
          });
          removedFiles += res.removedFiles;
        }

        // Unpromoted try-watch task: also move its isolated temp 115 staging folder to 115 Recycle Bin
        if (hasCloudTemp && this.secrets.cookie115.trim()) {
          const toDel = task.temp_cloud_cid ? [task.temp_cloud_cid] : task.temp_cloud_fids || [];
          if (toDel.length > 0) {
            const del = await runWith115Priority('normal', () => delete115Real(this.secrets.cookie115, toDel));
            if (del.ok) {
              cloudCleaned += toDel.length;
              task.temp_cloud_cid = undefined;
              task.temp_cloud_fids = undefined;
            }
          }
        }

        cleanedTasks += 1;
        task.cleaned_at = now;
        task.updated_at = now;
      }

      if (cleanedTasks > 0) {
        if (this.cfg.emby_url && this.secrets.emby_api_key) {
          const tempRootFull = path.resolve(this.cfg.strm_dir, tempSub);
          await triggerEmbyRefreshReal({
            embyUrl: this.cfg.emby_url,
            apiKey: this.secrets.emby_api_key,
            paths: [tempRootFull],
          });
        }
        const cloudNote = cloudCleaned > 0 ? `，清理未转正 115 试看暂存 ${cloudCleaned} 项` : '';
        const msg = `已清理 ${cleanedTasks} 项过期临时点播（移除 ${removedFiles} 个临时 STRM${cloudNote}），正式媒体库文件已保留`;
        this.addLog('INFO', '临时点播清理', msg);
        this.persist();
        return { ok: true, cleanedTasks, removedFiles, msg };
      }

      return { ok: true, cleanedTasks: 0, removedFiles: 0, msg: '当前没有需要清理的过期临时点播目录' };
    }

    /**
     * One-click reject for an unsatisfactory instant-ingested title:
     * Removes temp STRMs + formal STRMs, optionally moves archived/trial 115 files to 115 Recycle Bin
     * and removes the auto-created subscription.
     */
    async rejectInstantTaskReal(params: {
      taskId: number;
      deleteCloud?: boolean;
      removeSub?: boolean;
    }): Promise<{ ok: boolean; msg: string }> {
      const task = this.instantTasks.find((t) => t.id === params.taskId);
      if (!task) return { ok: false, msg: '未找到该即时点播记录' };

      const tempSub = sanitizeFsSegment(this.cfg.instant_temp_subdir || '_temp');
      const tempRemoved = cleanupTempStrmSubdir({
        strmRoot: this.cfg.strm_dir,
        tempSubdir: tempSub,
        targetDirRel: task.temp_dir_rel,
        targetFileRels: task.temp_strm_paths,
      }).removedFiles;

      const formalRemoved =
        task.formal_strm_paths && task.formal_strm_paths.length > 0
          ? deleteLocalStrmRelPaths(this.cfg.strm_dir, task.formal_strm_paths)
          : 0;

      let cloudRemoved = 0;
      let cloudErr = '';
      const cloudFidsToDelete = Array.from(
        new Set([
          ...(task.archived_fids || []),
          ...(task.temp_cloud_cid ? [task.temp_cloud_cid] : task.temp_cloud_fids || []),
        ])
      );
      if (params.deleteCloud !== false && cloudFidsToDelete.length > 0 && this.secrets.cookie115.trim()) {
        const del = await runWith115Priority('high', () =>
          delete115Real(this.secrets.cookie115, cloudFidsToDelete)
        );
        if (del.ok) {
          cloudRemoved = cloudFidsToDelete.length;
          task.temp_cloud_cid = undefined;
          task.temp_cloud_fids = undefined;
        } else {
          cloudErr = del.error || '115 删除失败';
        }
      }

      let subRemoved = false;
      if (params.removeSub !== false && task.sub_created && task.sub_id) {
        const idx = this.subs.findIndex((s) => s.id === task.sub_id);
        if (idx >= 0 && this.subs[idx].sub_source !== 'manual') {
          this.subs.splice(idx, 1);
          subRemoved = true;
        }
      }

      const now = nowSec();
      task.status = 'rejected';
      task.cleaned_at = now;
      task.updated_at = now;
      const parts: string[] = [];
      if (tempRemoved > 0) parts.push(`删除临时 STRM ${tempRemoved} 个`);
      if (formalRemoved > 0) parts.push(`删除正式 STRM ${formalRemoved} 个`);
      if (cloudRemoved > 0) parts.push(`115 文件移入回收站 ${cloudRemoved} 个`);
      if (subRemoved) parts.push('移除自动创建的已完成订阅');
      if (cloudErr) parts.push(`云盘删除提示：${cloudErr}`);
      task.stage_msg = `已剔除不满意资源（${parts.join('，') || '已清理记录'}）`;

      embyProxyManager.clearMediaCache();
      if (this.cfg.emby_url && this.secrets.emby_api_key) {
        await triggerEmbyRefreshReal({
          embyUrl: this.cfg.emby_url,
          apiKey: this.secrets.emby_api_key,
        });
      }

      this.addLog('INFO', '即时点播剔除', `《${task.title}》${task.stage_msg}`);
      this.persist();
      return { ok: true, msg: task.stage_msg };
    }

    /**
     * Deletes a single on-demand playback task history record without touching formal 115 media files or subscriptions.
     */
    deleteInstantTaskRecord(taskId: number): { ok: boolean; msg: string } {
      const idx = this.instantTasks.findIndex((t) => t.id === taskId);
      if (idx === -1) {
        return { ok: false, msg: '未找到对应的点播记录' };
      }
      const task = this.instantTasks[idx];
      if (task.status === 'searching') {
        return { ok: false, msg: '该任务正在搜片处理中，请稍候完成后再删除记录' };
      }
      this.instantTasks.splice(idx, 1);
      this.persist();
      return { ok: true, msg: `已删除点播记录《${task.title || task.query}》` };
    }

    /**
     * Batch clears non-running on-demand playback task records (leaves cloud files & subscriptions untouched).
     */
    clearInstantTaskRecords(scope: 'finished' | 'failed' | 'all' = 'finished'): {
      ok: boolean;
      removed: number;
      msg: string;
    } {
      const before = this.instantTasks.length;
      this.instantTasks = this.instantTasks.filter((t) => {
        if (t.status === 'searching') return true;
        if (scope === 'all') return false;
        if (scope === 'failed') {
          return t.status !== 'failed' && t.status !== 'rejected';
        }
        // scope === 'finished': remove archived, subscribed, failed, rejected, or already-cleaned temp_ready
        if (t.status === 'temp_ready' && !t.cleaned_at) return true;
        return false;
      });
      const removed = before - this.instantTasks.length;
      if (removed > 0) {
        this.persist();
      }
      const label =
        scope === 'all' ? '全部可清理' : scope === 'failed' ? '未成功/已剔除' : '已完成/失效';
      return {
        ok: true,
        removed,
        msg: removed > 0 ? `已清理 ${removed} 条${label}点播记录` : `没有可清理的${label}点播记录`,
      };
    }
  }
  mountPrototypeMethods(Target, InstantStoreMixin);
}
