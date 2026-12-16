import crypto from 'node:crypto';
import type { LibraryItem, MediaRegion, MediaType } from '../../types/cloudsub.ts';
import { classifyMediaCategory } from '../matcher.ts';
import { UA_WEB } from './common.ts';
import { validateServiceUrl } from './urlSafety.ts';

export interface LibraryTotalEpsSubHint {
  tmdb_id: number;
  media_type: MediaType;
  total_eps: number;
  aired_eps?: number;
  title?: string;
  official?: string;
}

/**
 * Resolves a media library card's `total_eps` from its linked subscription (preferring `sub.total_eps`,
 * then `Math.max(sub.aired_eps, regularCount)`), or falls back to `Math.max(airedEpsHint, regularCount)`
 * when unsubscribed. `have_eps` always remains the actual owned episode count in the library.
 */
export function resolveLibraryItemTotalEps(params: {
  mediaType: MediaType;
  haveEps: number;
  linkedSub?: Pick<LibraryTotalEpsSubHint, 'media_type' | 'total_eps' | 'aired_eps'>;
  airedEpsHint?: number;
  existingTotalEps?: number;
}): number {
  const regularCount = Math.max(0, Math.floor(Number(params.haveEps || 0)));
  if (params.mediaType === 'movie') {
    return 1;
  }
  const sub = params.linkedSub;
  if (sub) {
    if (typeof sub.total_eps === 'number' && Number.isFinite(sub.total_eps) && sub.total_eps > 0) {
      return Math.floor(sub.total_eps);
    }
    if (typeof sub.aired_eps === 'number' && Number.isFinite(sub.aired_eps) && sub.aired_eps > 0) {
      return Math.max(Math.floor(sub.aired_eps), regularCount);
    }
    return regularCount;
  }
  const airedHint =
    typeof params.airedEpsHint === 'number' && Number.isFinite(params.airedEpsHint) && params.airedEpsHint > 0
      ? Math.floor(params.airedEpsHint)
      : 0;
  const existingHint =
    typeof params.existingTotalEps === 'number' && Number.isFinite(params.existingTotalEps) && params.existingTotalEps > 0
      ? Math.floor(params.existingTotalEps)
      : 0;
  return Math.max(airedHint, existingHint, regularCount);
}

// ============================================================================
// 5. Emby Real Media Library Reader & Auto Refresh Driver
// ============================================================================
async function getEmbyAdminUid(embyUrl: string, apiKey: string): Promise<string | null> {
  const base = embyUrl.trim().replace(/\/+$/, '');
  const res = await fetch(`${base}/emby/Users?api_key=${encodeURIComponent(apiKey)}`, {
    headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return null;
  const users = (await res.json().catch(() => [])) as Array<{
    Id?: string;
    Policy?: { IsAdministrator?: boolean };
  }>;
  const admin = users.find((u) => u.Policy?.IsAdministrator) || users[0];
  return admin?.Id || null;
}

export async function fetchEmbyLibraryReal(params: {
  embyUrl: string;
  apiKey: string;
  subs?: LibraryTotalEpsSubHint[];
}): Promise<{ ok: boolean; items: LibraryItem[]; warning?: string; error?: string }> {
  const base = (params.embyUrl || '').trim().replace(/\/+$/, '');
  const key = (params.apiKey || '').trim();
  if (!base || !key) {
    return { ok: false, items: [], error: '未配置 Emby 地址或 API Key' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, items: [], error: `Emby 地址无效：${chk.reason}` };

  try {
    interface RawEmbyTitle {
      Id?: string;
      Name?: string;
      Type?: string;
      ProductionYear?: number;
      Path?: string;
      Genres?: string[];
      ProviderIds?: Record<string, string>;
      RecursiveItemCount?: number;
      ChildCount?: number;
      DateCreated?: string;
      MediaSources?: Array<{ Size?: number; Name?: string }>;
      ImageTags?: { Primary?: string };
    }

    const warnings: string[] = [];
    const rawItems: RawEmbyTitle[] = [];
    const TITLE_PAGE_SIZE = 500;
    const MAX_TITLES = 20000;
    let titleStart = 0;
    let reportedTitleTotal = 0;
    let titlePagesOk = true;
    while (titleStart < MAX_TITLES) {
      const qs = new URLSearchParams({
        api_key: key,
        Recursive: 'true',
        IncludeItemTypes: 'Movie,Series',
        Fields: 'Path,ProductionYear,ProviderIds,Genres,ChildCount,RecursiveItemCount,DateCreated,MediaSources',
        SortBy: 'DateCreated',
        SortOrder: 'Descending',
        StartIndex: String(titleStart),
        Limit: String(TITLE_PAGE_SIZE),
      });
      const res = await fetch(`${base}/emby/Items?${qs.toString()}`, {
        headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) {
        if (rawItems.length === 0) {
          return { ok: false, items: [], error: `Emby Items API HTTP ${res.status}` };
        }
        titlePagesOk = false;
        break;
      }
      const json = (await res.json()) as {
        Items?: RawEmbyTitle[];
        TotalRecordCount?: number;
      };
      const page = Array.isArray(json.Items) ? json.Items : [];
      rawItems.push(...page);
      const totalRecords = Number(json.TotalRecordCount || 0);
      if (totalRecords > reportedTitleTotal) reportedTitleTotal = totalRecords;
      titleStart += page.length;
      if (page.length === 0 || (totalRecords > 0 && titleStart >= totalRecords) || page.length < TITLE_PAGE_SIZE) {
        break;
      }
    }
    if (!titlePagesOk || (reportedTitleTotal > 0 && rawItems.length < reportedTitleTotal)) {
      warnings.push(
        `Emby 影视主列表拉取不完整（已获取 ${rawItems.length} / 服务端上报 ${reportedTitleTotal} 部）`
      );
    }

    const hasSeries = rawItems.some((it) => it.Type === 'Series');
    const seriesRegularEps = new Map<string, Set<string>>();
    const seriesSpecialEps = new Map<string, Set<string>>();
    const seriesTotalEpFiles = new Map<string, number>();
    let realEpisodeQueryOk = false;
    let reportedEpisodeTotal = 0;
    let fetchedEpisodeRows = 0;

    if (hasSeries) {
      try {
        const EP_PAGE_SIZE = 2000;
        const MAX_EPISODES = 250000;
        let epStart = 0;
        let allPagesOk = true;
        while (epStart < MAX_EPISODES) {
          const epQs = new URLSearchParams({
            api_key: key,
            Recursive: 'true',
            IncludeItemTypes: 'Episode',
            IsMissing: 'false',
            IsVirtualUnaired: 'false',
            Fields: 'ParentIndexNumber,IndexNumber,SeriesId,Path,LocationType',
            StartIndex: String(epStart),
            Limit: String(EP_PAGE_SIZE),
          });
          // Use global /emby/Items endpoint (avoids Emby /Users/{uid}/Items user-scoped episode truncation)
          const epRes = await fetch(`${base}/emby/Items?${epQs.toString()}`, {
            headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
            signal: AbortSignal.timeout(30000),
          });
          if (!epRes.ok) {
            allPagesOk = false;
            break;
          }
          const epJson = (await epRes.json()) as {
            Items?: Array<{
              Id?: string;
              SeriesId?: string;
              ParentIndexNumber?: number;
              IndexNumber?: number;
              Path?: string;
              LocationType?: string;
            }>;
            TotalRecordCount?: number;
          };
          const epPage = Array.isArray(epJson.Items) ? epJson.Items : [];
          fetchedEpisodeRows += epPage.length;
          for (const ep of epPage) {
            if (String(ep.LocationType || '').toLowerCase() === 'virtual') continue;
            const sid = String(ep.SeriesId || '');
            if (!sid) continue;
            seriesTotalEpFiles.set(sid, (seriesTotalEpFiles.get(sid) || 0) + 1);
            const seasonNum =
              typeof ep.ParentIndexNumber === 'number' && Number.isFinite(ep.ParentIndexNumber)
                ? ep.ParentIndexNumber
                : 1;
            const epNum =
              typeof ep.IndexNumber === 'number' && Number.isFinite(ep.IndexNumber)
                ? ep.IndexNumber
                : null;
            const dedupKey =
              epNum !== null
                ? `S${seasonNum}E${epNum}`
                : `ID:${String(ep.Id || ep.Path || Math.random())}`;
            if (seasonNum === 0) {
              let set = seriesSpecialEps.get(sid);
              if (!set) {
                set = new Set<string>();
                seriesSpecialEps.set(sid, set);
              }
              set.add(dedupKey);
            } else {
              let set = seriesRegularEps.get(sid);
              if (!set) {
                set = new Set<string>();
                seriesRegularEps.set(sid, set);
              }
              set.add(dedupKey);
            }
          }
          const totalEpRecords = Number(epJson.TotalRecordCount || 0);
          if (totalEpRecords > reportedEpisodeTotal) reportedEpisodeTotal = totalEpRecords;
          epStart += epPage.length;
          if (
            epPage.length === 0 ||
            (totalEpRecords > 0 && epStart >= totalEpRecords) ||
            epPage.length < EP_PAGE_SIZE
          ) {
            break;
          }
        }
        realEpisodeQueryOk = allPagesOk;
        if (!allPagesOk || (reportedEpisodeTotal > 0 && fetchedEpisodeRows < reportedEpisodeTotal)) {
          warnings.push(
            `Emby 剧集分集拉取不完整（已获取 ${fetchedEpisodeRows} / 服务端上报 ${reportedEpisodeTotal} 集）`
          );
        }
      } catch {
        realEpisodeQueryOk = false;
        warnings.push('Emby 剧集分集查询超时或中断，已临时回退至剧集汇总计数');
      }
    }

    const subByTmdbKey = new Map<string, LibraryTotalEpsSubHint>();
    if (Array.isArray(params.subs)) {
      for (const s of params.subs) {
        if (s && s.tmdb_id > 0) {
          subByTmdbKey.set(`${s.media_type}:${s.tmdb_id}`, s);
        }
      }
    }

    const out: LibraryItem[] = [];
    for (const raw of rawItems) {
      const id = String(raw.Id || '');
      if (!id) continue;
      const mediaType: MediaType = raw.Type === 'Movie' ? 'movie' : 'tv';
      const title = String(raw.Name || '').trim() || `Emby #${id}`;
      const tmdbId = Number(raw.ProviderIds?.Tmdb || raw.ProviderIds?.tmdb || 0);
      const genres = Array.isArray(raw.Genres) ? raw.Genres : [];
      const libPath = String(raw.Path || '');

      let region: MediaRegion = '其他';
      if (/华语|国产|中国|港台/i.test(libPath)) region = '华语';
      else if (/日韩|日本|韩国|日漫/i.test(libPath)) region = '日韩';
      else if (/欧美|美剧|海外/i.test(libPath)) region = '欧美';

      const cls = classifyMediaCategory({
        mediaType,
        genres,
        region,
        title,
        note: libPath,
      });

      const regularCount =
        mediaType === 'movie'
          ? 1
          : realEpisodeQueryOk
            ? (seriesRegularEps.get(id)?.size ?? 0)
            : Math.max(0, Number(raw.RecursiveItemCount || raw.ChildCount || 0));
      const specialCount =
        mediaType === 'movie'
          ? 0
          : realEpisodeQueryOk
            ? (seriesSpecialEps.get(id)?.size ?? 0)
            : 0;
      const movieSourceCount =
        mediaType === 'movie' && Array.isArray(raw.MediaSources) && raw.MediaSources.length > 0
          ? raw.MediaSources.length
          : 1;
      const fileCount =
        mediaType === 'movie'
          ? movieSourceCount
          : realEpisodeQueryOk
            ? (seriesTotalEpFiles.get(id) ?? regularCount + specialCount)
            : regularCount;
      const sourceName = raw.MediaSources?.[0]?.Name || libPath;
      const qualityParts: string[] = [];
      if (/4K|2160/i.test(sourceName)) qualityParts.push('4K');
      else if (/1080/i.test(sourceName)) qualityParts.push('1080P');
      if (/REMUX/i.test(sourceName)) qualityParts.push('REMUX');
      if (/DV|Dolby|杜比/i.test(sourceName)) qualityParts.push('Dolby Vision');
      else if (/HDR/i.test(sourceName)) qualityParts.push('HDR');
      if (qualityParts.length === 0) qualityParts.push('1080P · WEB-DL');

      const sizeBytes = Number(raw.MediaSources?.[0]?.Size || 0);
      const sizeGb = sizeBytes > 0 ? Number((sizeBytes / 1024 ** 3).toFixed(1)) : 0;
      const updatedAt = raw.DateCreated
        ? Math.floor(new Date(raw.DateCreated).getTime() / 1000) || Math.floor(Date.now() / 1000)
        : Math.floor(Date.now() / 1000);

      const linkedSub = tmdbId > 0 ? subByTmdbKey.get(`${mediaType}:${tmdbId}`) : undefined;
      const totalEps = resolveLibraryItemTotalEps({
        mediaType,
        haveEps: regularCount,
        linkedSub,
      });

      out.push({
        id: `emby_${id}`,
        tmdb_id: tmdbId,
        title,
        year: raw.ProductionYear ? String(raw.ProductionYear) : '',
        media_type: mediaType,
        category: cls.category,
        sub_category: cls.subCategory,
        poster: raw.ImageTags?.Primary ? `/api/emby/image/${encodeURIComponent(id)}` : '',
        library_path: libPath || `Emby/${cls.category}/${cls.subCategory}/${title}`,
        quality: qualityParts.join(' · '),
        have_eps: regularCount,
        total_eps: totalEps,
        special_eps: specialCount,
        file_count: fileCount,
        size_gb: sizeGb,
        emby_item_id: id,
        updated_at: updatedAt,
      });
    }

    return {
      ok: true,
      items: out,
      warning: warnings.length > 0 ? warnings.join('；') : undefined,
    };
  } catch (err) {
    return { ok: false, items: [], error: (err as Error).message };
  }
}

export interface EmbyPlayableEpisodeSource {
  embyId: string;
  name: string;
  overview: string;
  seasonNumber: number;
  episodeNumber: number;
  path: string;
  mediaSources: Array<{
    path: string;
    name: string;
    sizeBytes: number;
  }>;
}

/**
 * Queries Emby Server directly for a Movie or Series' playable MediaSources/Episodes.
 * Used as a fallback in Proxy / Emby STRM mode when local STRM directory scanning cannot
 * locate the `.strm` files directly (e.g., Emby mounted on another host or custom folder layout).
 */
export async function fetchEmbyItemPlayableSourcesReal(params: {
  embyUrl: string;
  apiKey: string;
  embyItemId: string;
  mediaType: 'movie' | 'tv';
}): Promise<{ ok: boolean; episodes: EmbyPlayableEpisodeSource[]; error?: string }> {
  const base = (params.embyUrl || '').trim().replace(/\/+$/, '');
  const key = (params.apiKey || '').trim();
  const itemId = (params.embyItemId || '').trim();
  if (!base || !key || !itemId) {
    return { ok: false, episodes: [], error: '缺少 Emby 配置或媒体项 ID' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, episodes: [], error: `Emby 地址无效：${chk.reason}` };

  try {
    const uid = await getEmbyAdminUid(base, key);
    if (!uid) {
      return { ok: false, episodes: [], error: '无法获取 Emby 管理员用户' };
    }

    type RawMediaSource = { Path?: string; Name?: string; Size?: number };
    type RawEmbyItem = {
      Id?: string;
      Name?: string;
      Overview?: string;
      Path?: string;
      LocationType?: string;
      ParentIndexNumber?: number;
      IndexNumber?: number;
      MediaSources?: RawMediaSource[];
    };

    const normalizeSources = (item: RawEmbyItem): Array<{ path: string; name: string; sizeBytes: number }> => {
      const list: Array<{ path: string; name: string; sizeBytes: number }> = [];
      for (const ms of item.MediaSources || []) {
        const p = String(ms.Path || '').trim();
        if (!p) continue;
        list.push({
          path: p,
          name: String(ms.Name || '').trim(),
          sizeBytes: typeof ms.Size === 'number' && Number.isFinite(ms.Size) ? ms.Size : 0,
        });
      }
      if (list.length === 0 && item.Path) {
        list.push({ path: String(item.Path).trim(), name: String(item.Name || '').trim(), sizeBytes: 0 });
      }
      return list;
    };

    if (params.mediaType === 'tv') {
      const qs = new URLSearchParams({
        UserId: uid,
        api_key: key,
        Fields: 'Path,MediaSources,Overview',
        IsMissing: 'false',
        IsVirtualUnaired: 'false',
      });
      const res = await fetch(`${base}/emby/Shows/${encodeURIComponent(itemId)}/Episodes?${qs.toString()}`, {
        headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) {
        return { ok: false, episodes: [], error: `Emby Episodes API HTTP ${res.status}` };
      }
      const json = (await res.json()) as { Items?: RawEmbyItem[] };
      const out: EmbyPlayableEpisodeSource[] = [];
      for (let i = 0; i < (json.Items || []).length; i += 1) {
        const ep = json.Items![i];
        if (String(ep.LocationType || '').toLowerCase() === 'virtual') continue;
        const seasonNumber =
          typeof ep.ParentIndexNumber === 'number' && Number.isFinite(ep.ParentIndexNumber)
            ? ep.ParentIndexNumber
            : 1;
        const episodeNumber =
          typeof ep.IndexNumber === 'number' && Number.isFinite(ep.IndexNumber)
            ? ep.IndexNumber
            : i + 1;
        const mediaSources = normalizeSources(ep);
        if (mediaSources.length === 0 && !ep.Path) continue;
        out.push({
          embyId: String(ep.Id || `${itemId}_s${seasonNumber}e${episodeNumber}`),
          name: String(ep.Name || `第 ${episodeNumber} 集`),
          overview: String(ep.Overview || ''),
          seasonNumber,
          episodeNumber,
          path: String(ep.Path || ''),
          mediaSources,
        });
      }
      return { ok: true, episodes: out };
    }

    // Movie (or single playable item)
    const qs = new URLSearchParams({
      api_key: key,
      Fields: 'Path,MediaSources,Overview',
    });
    const res = await fetch(
      `${base}/emby/Users/${encodeURIComponent(uid)}/Items/${encodeURIComponent(itemId)}?${qs.toString()}`,
      {
        headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!res.ok) {
      return { ok: false, episodes: [], error: `Emby Item API HTTP ${res.status}` };
    }
    const item = (await res.json()) as RawEmbyItem;
    let mediaSources = normalizeSources(item);

    // Some Emby setups only expose expanded .strm URLs on PlaybackInfo
    const hasInlineUrl = mediaSources.some((s) => /^https?:\/\//i.test(s.path));
    if (!hasInlineUrl) {
      try {
        const pbRes = await fetch(
          `${base}/emby/Items/${encodeURIComponent(itemId)}/PlaybackInfo?UserId=${encodeURIComponent(uid)}&api_key=${encodeURIComponent(key)}`,
          {
            headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
            signal: AbortSignal.timeout(10000),
          }
        );
        if (pbRes.ok) {
          const pbJson = (await pbRes.json()) as { MediaSources?: RawMediaSource[] };
          const pbSources = normalizeSources({ MediaSources: pbJson.MediaSources });
          if (pbSources.length > 0) {
            mediaSources = [...pbSources, ...mediaSources];
          }
        }
      } catch (err) {
        // Fallback to item.MediaSources, but surface the upstream Emby PlaybackInfo fetch failure.
        console.warn(`[CloudSub:emby] PlaybackInfo fetch failed (itemId=${itemId}), falling back to item.MediaSources:`, err);
      }
    }

    if (mediaSources.length === 0 && !item.Path) {
      return { ok: true, episodes: [] };
    }
    return {
      ok: true,
      episodes: [
        {
          embyId: String(item.Id || itemId),
          name: String(item.Name || '正片'),
          overview: String(item.Overview || ''),
          seasonNumber: 1,
          episodeNumber: 1,
          path: String(item.Path || ''),
          mediaSources,
        },
      ],
    };
  } catch (err) {
    return { ok: false, episodes: [], error: (err as Error).message };
  }
}

const embyAuthBackoff = {
  keySig: '',
  until: 0,
};

export async function triggerEmbyRefreshReal(params: {
  embyUrl: string;
  apiKey: string;
  paths?: string[];
}): Promise<{ ok: boolean; skipped?: boolean; msg: string }> {
  const base = (params.embyUrl || '').trim().replace(/\/+$/, '');
  const key = (params.apiKey || '').trim();
  if (!base || !key) {
    return { ok: false, msg: '未配置 Emby 地址或 API Key' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, msg: `Emby 地址无效：${chk.reason}` };

  const keySig = crypto.createHash('sha1').update(`${base}|${key}`).digest('hex');
  if (embyAuthBackoff.keySig === keySig && Date.now() < embyAuthBackoff.until) {
    return {
      ok: false,
      skipped: true,
      msg: 'Emby 鉴权冷却中（最近返回 HTTP 401，请更新有效 API Key 后自动恢复）',
    };
  }

  try {
    // Optional fast targeted path notification (Emby Library/Media/Updated) before full incremental scan
    const targetPaths = (params.paths || []).map((p) => String(p || '').trim()).filter(Boolean);
    if (targetPaths.length > 0) {
      try {
        await fetch(`${base}/emby/Library/Media/Updated?api_key=${encodeURIComponent(key)}`, {
          method: 'POST',
          headers: {
            'User-Agent': UA_WEB,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            Updates: targetPaths.map((p) => ({ Path: p, UpdateType: 'Modified' })),
          }),
          signal: AbortSignal.timeout(10000),
        });
      } catch (err) {
        // Fallback to standard Library/Refresh below, but log the targeted update request failure.
        console.warn('[CloudSub:emby] Library/Media/Updated request failed, falling back to Library/Refresh:', err);
      }
    }

    const res = await fetch(`${base}/emby/Library/Refresh?api_key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'User-Agent': UA_WEB },
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok || res.status === 204) {
      if (embyAuthBackoff.keySig === keySig) embyAuthBackoff.until = 0;
      return {
        ok: true,
        msg: targetPaths.length > 0 ? '已向 Emby 发送定向路径更新与增量刷新指令' : '已向 Emby 发送全库增量刷新指令',
      };
    }
    if (res.status === 401) {
      embyAuthBackoff.keySig = keySig;
      embyAuthBackoff.until = Date.now() + 3 * 60 * 1000;
      return { ok: false, msg: 'Emby 刷新返回 HTTP 401（API Key 无效或 Emby 尚未初始化）' };
    }
    return { ok: false, msg: `Emby 刷新返回 HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, msg: (err as Error).message };
  }
}

export async function fetchEmbyViewsWithPostersReal(params: {
  embyUrl: string;
  apiKey: string;
  sortBy?: 'random' | 'latest' | 'rating';
}): Promise<{
  ok: boolean;
  views: Array<{
    id: string;
    name: string;
    collectionType: string;
    itemCount: number;
    currentCoverUrl: string;
    posters: Array<{
      id: string;
      title: string;
      year: string;
      posterUrl: string;
      backdropUrl?: string;
    }>;
  }>;
  error?: string;
}> {
  const base = (params.embyUrl || '').trim().replace(/\/+$/, '');
  const key = (params.apiKey || '').trim();
  if (!base || !key) {
    return { ok: false, views: [], error: '未配置 Emby 地址或 API Key' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, views: [], error: `Emby 地址无效：${chk.reason}` };

  try {
    const uid = await getEmbyAdminUid(base, key);
    if (!uid) {
      return { ok: false, views: [], error: '无法获取 Emby 管理员用户（请核对 Emby 地址与 API Key）' };
    }

    const viewsRes = await fetch(
      `${base}/emby/Users/${encodeURIComponent(uid)}/Views?api_key=${encodeURIComponent(key)}`,
      {
        headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!viewsRes.ok) {
      return { ok: false, views: [], error: `Emby Views API HTTP ${viewsRes.status}` };
    }
    const viewsJson = (await viewsRes.json().catch(() => null)) as {
      Items?: Array<{
        Id?: string;
        Name?: string;
        CollectionType?: string;
        ImageTags?: { Primary?: string };
      }>;
    } | null;

    const rawViews = (viewsJson?.Items || []).filter((v) => {
      const ct = String(v.CollectionType || '').toLowerCase();
      return Boolean(v.Id && v.Name) && ct !== 'livetv' && ct !== 'playlists' && ct !== 'boxsets';
    });

    const sortParam =
      params.sortBy === 'latest'
        ? 'DateCreated'
        : params.sortBy === 'rating'
          ? 'CommunityRating'
          : 'Random';

    const out: Array<{
      id: string;
      name: string;
      collectionType: string;
      itemCount: number;
      currentCoverUrl: string;
      posters: Array<{
        id: string;
        title: string;
        year: string;
        posterUrl: string;
        backdropUrl?: string;
      }>;
    }> = [];

    for (const view of rawViews.slice(0, 16)) {
      const libId = String(view.Id || '');
      const libName = String(view.Name || '').trim();
      const collectionType = String(view.CollectionType || 'mixed').trim();
      const currentCoverUrl = view.ImageTags?.Primary
        ? `/api/emby/image/${encodeURIComponent(libId)}?type=Primary&maxWidth=720&tag=${encodeURIComponent(view.ImageTags.Primary)}`
        : '';

      const qs = new URLSearchParams({
        api_key: key,
        ParentId: libId,
        Recursive: 'true',
        IncludeItemTypes: 'Movie,Series',
        SortBy: sortParam,
        SortOrder: 'Descending',
        Limit: '14',
        Fields: 'ProductionYear',
        ImageTypes: 'Primary',
      });
      const itemsRes = await fetch(
        `${base}/emby/Users/${encodeURIComponent(uid)}/Items?${qs.toString()}`,
        {
          headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
          signal: AbortSignal.timeout(15000),
        }
      ).catch(() => null);

      const itemsJson = itemsRes?.ok
        ? ((await itemsRes.json().catch(() => null)) as {
            TotalRecordCount?: number;
            Items?: Array<{
              Id?: string;
              Name?: string;
              ProductionYear?: number;
              ImageTags?: { Primary?: string };
              BackdropImageTags?: string[];
            }>;
          } | null)
        : null;

      const posters = (itemsJson?.Items || [])
        .filter((it) => Boolean(it.Id && it.ImageTags?.Primary))
        .slice(0, 12)
        .map((it) => {
          const itemId = String(it.Id || '');
          const hasBackdrop = Array.isArray(it.BackdropImageTags) && it.BackdropImageTags.length > 0;
          return {
            id: itemId,
            title: String(it.Name || '').trim() || '未命名影片',
            year: it.ProductionYear ? String(it.ProductionYear) : '',
            posterUrl: `/api/emby/image/${encodeURIComponent(itemId)}?type=Primary&maxWidth=520`,
            backdropUrl: hasBackdrop
              ? `/api/emby/image/${encodeURIComponent(itemId)}?type=Backdrop&maxWidth=1280`
              : undefined,
          };
        });

      out.push({
        id: libId,
        name: libName,
        collectionType,
        itemCount: Number(itemsJson?.TotalRecordCount ?? posters.length),
        currentCoverUrl,
        posters,
      });
    }

    return { ok: true, views: out };
  } catch (err) {
    return { ok: false, views: [], error: (err as Error).message };
  }
}

export async function uploadEmbyLibraryCoverReal(params: {
  embyUrl: string;
  apiKey: string;
  libraryId: string;
  imageBase64: string;
  mimeType?: string;
}): Promise<{ ok: boolean; msg: string }> {
  const base = (params.embyUrl || '').trim().replace(/\/+$/, '');
  const key = (params.apiKey || '').trim();
  const libId = (params.libraryId || '').trim();
  if (!base || !key) {
    return { ok: false, msg: '未配置 Emby 地址或 API Key，无法上传封面' };
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(libId)) {
    return { ok: false, msg: '无效的 Emby 媒体库 ID' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, msg: `Emby 地址无效：${chk.reason}` };

  const cleanMime = params.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  const pureBase64 = params.imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').replace(/\s+/g, '');
  if (!pureBase64 || !/^[A-Za-z0-9+/=]+$/.test(pureBase64)) {
    return { ok: false, msg: '封面图像 Base64 数据格式无效' };
  }
  if (pureBase64.length > 10 * 1024 * 1024) {
    return { ok: false, msg: '封面图像过大（上限 7.5MB）' };
  }

  try {
    // Emby / Jellyfin image upload endpoint expects raw Base64 text with Content-Type: image/png or image/jpeg
    const res = await fetch(
      `${base}/emby/Items/${encodeURIComponent(libId)}/Images/Primary?api_key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': cleanMime,
          'User-Agent': UA_WEB,
        },
        body: pureBase64,
        signal: AbortSignal.timeout(25000),
      }
    );
    if (res.ok || res.status === 204) {
      return { ok: true, msg: '封面已成功上传至 Emby 媒体库并即时生效' };
    }
    const errText = (await res.text().catch(() => '')).slice(0, 160);
    return { ok: false, msg: `Emby 封面上传失败 (HTTP ${res.status}${errText ? `: ${errText}` : ''})` };
  } catch (err) {
    return { ok: false, msg: (err as Error).message };
  }
}

/**
 * Lightweight probe for Emby /System/Info (used by one-click environment diagnostics).
 */
export async function checkEmbyConnectionReal(params: {
  embyUrl: string;
  apiKey: string;
}): Promise<{ ok: boolean; serverName?: string; version?: string; msg: string }> {
  const base = params.embyUrl.trim().replace(/\/+$/, '');
  const key = params.apiKey.trim();
  if (!base || !key) {
    return { ok: false, msg: '未配置 Emby 地址或 API Key' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, msg: `Emby 地址无效：${chk.reason}` };

  try {
    const res = await fetch(`${base}/emby/System/Info?api_key=${encodeURIComponent(key)}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { ok: false, msg: `Emby 返回 HTTP ${res.status}（请检查 API Key 权限）` };
    }
    const json = (await res.json().catch(() => null)) as {
      ServerName?: string;
      Version?: string;
    } | null;
    const serverName = String(json?.ServerName || 'Emby');
    const version = String(json?.Version || '');
    return {
      ok: true,
      serverName,
      version,
      msg: `已连接 ${serverName}${version ? ` v${version}` : ''}`,
    };
  } catch (err) {
    return { ok: false, msg: `无法连接 Emby：${(err as Error).message}` };
  }
}
