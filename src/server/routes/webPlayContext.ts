import type { Express } from 'express';
import { hydrateSeasonEpisodesOnDemand } from '../embyStandalone.ts';
import { normalizeCompareTitle, wrapPosterForWebProxy } from '../externalRankings.ts';
import { signPickCode } from '../strm.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerWebPlayContextRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store } = deps;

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
}
