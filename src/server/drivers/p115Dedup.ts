import type { MediaCategory, MediaType, QualityCeiling } from '../../types/cloudsub.ts';
import {
  meetsQualityCeiling,
  parseQualityProfile,
  shouldRejectRemuxAboveCeiling,
  type QualityProfile,
} from '../../lib/qualityProfile.ts';
import {
  computeQualityRank,
  extractReleaseTags,
} from '../matcher.ts';
import { removeStrmFilesInFolder } from '../strm.ts';
import { SUBTITLE_EXT_RE, VIDEO_EXT_RE } from './fsUtils.ts';
import {
  delete115Real,
  list115AllFilesReal,
  mutate115FolderCache,
  saveCloud115FolderSnapshot,
  type P115FileEntry,
} from './p115Files.ts';

/**
 * Full real 115 pipeline:
 * 1) Snapshot cdir_cid before receive
 * 2) POST webapi.115.com/share/receive
 * 3) Wait up to 12s for newly landed items (diff vs before-snapshot)
 * 4) Recursively unpack multi-season/nested wrapper folders so raw folders are never moved to cause "(1)" dupes
 * 5) Rename video files to TMDB canonical names via files/batch_rename
 * 6) Ensure 4-category + region + Show (Year) {tmdb-id} [+ Season XX] under library_root_cid (locked & deduplicated)
 * 7) Move renamed items into the final library directory & write .strm
 */
export function extractSubtitleLangAndExt(subFileName: string): { stem: string; suffix: string } {
  const extMatch = subFileName.match(/(\.(?:ass|srt|ssa|sub|sup|vtt))$/i);
  if (!extMatch) return { stem: subFileName, suffix: '.srt' };
  const ext = extMatch[1].toLowerCase();
  const baseNoExt = subFileName.slice(0, subFileName.length - ext.length);
  const langMatch = baseNoExt.match(
    /(\.(?:zh|chs|cht|sc|tc|zh-cn|zh-tw|zh-hans|zh-hant|cn|en|eng|jp|jpn|ja|ko|kor|bi|bilingual|简体|繁体|简繁|双语|特效))$/i
  );
  if (langMatch) {
    return {
      stem: baseNoExt.slice(0, baseNoExt.length - langMatch[1].length),
      suffix: `${langMatch[1]}${ext}`,
    };
  }
  return { stem: baseNoExt, suffix: ext };
}

export function extractEpisodeKeyFromFile(name: string, mediaType: MediaType): string | null {
  // Movies have no episode numbers; returning a shared constant key ('movie') would falsely treat
  // any two distinct video files in the same movie directory as the "same episode" and delete them.
  // Movie deduplication must rely strictly on exact SHA-1 and normalized filename stem/size.
  if (mediaType === 'movie') return null;
  const stripped = stripFileDuplicateSuffix(name).canonicalStem;
  const se = stripped.match(/(?:^|[^a-z0-9])s0*(\d{1,2})\s*[._ -]*e(?:p)?0*(\d{1,4})(?!\d)/i);
  if (se) return `S${Number(se[1])}E${Number(se[2])}`;
  const cnEp = stripped.match(/第\s*0*(\d{1,4})\s*[集话話]/);
  if (cnEp) return `E${Number(cnEp[1])}`;
  const ep = stripped.match(/(?:^|[\s._\-[（(])e(?:p)?0*(\d{1,4})(?![a-z0-9])/i);
  if (ep) return `E${Number(ep[1])}`;
  return null;
}

const FILE_DUP_SUFFIX_RE = /(?:\s*[（(](\d{1,2})[)）]|\s*[-_ ]*副本(?:\s*(\d{1,2}))?)$/;

const MEDIA_OR_STRM_EXT_RE = /\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb|strm|ass|srt|ssa|sub|sup|vtt)$/i;

/**
 * Parses a video or .strm filename to detect 115/OS auto-appended "(1)", "（1）", "(2)", "- 副本"
 * duplicate suffixes right before the file extension (without misclassifying 4-digit years like "(2019)").
 */
export function stripFileDuplicateSuffix(fileName: string): {
  canonicalStem: string;
  cleanFileName: string;
  ext: string;
  isDup: boolean;
  dupIndex: number;
} {
  const trimmed = String(fileName || '').trim();
  const extMatch = trimmed.match(MEDIA_OR_STRM_EXT_RE);
  const ext = extMatch ? extMatch[0] : '';
  let stem = ext ? trimmed.slice(0, trimmed.length - ext.length) : trimmed;
  let isDup = false;
  let dupIndex = 0;

  // Strip one or more trailing "(1)".."(99)" / "（1）" / " - 副本" counters
  for (let i = 0; i < 4; i++) {
    const m = stem.match(FILE_DUP_SUFFIX_RE);
    if (!m) break;
    const rawNum = m[1] || m[2];
    const idx = rawNum ? Number(rawNum) : 1;
    if (idx < 1 || idx > 99) break;
    const nextStem = stem.slice(0, m.index).trim();
    if (!nextStem) break;
    if (!isDup) dupIndex = idx;
    isDup = true;
    stem = nextStem;
  }

  return {
    canonicalStem: stem.toLowerCase(),
    cleanFileName: `${stem}${ext}`,
    ext: ext.toLowerCase(),
    isDup,
    dupIndex,
  };
}

export interface DuplicateEpisodeDeletion {
  candidate: P115FileEntry;
  best: P115FileEntry;
  epKey: string;
  reason: 'exact_sha1' | 'exact_suffix_copy' | 'lower_quality';
  bestRank: number;
  candRank: number;
}

/**
 * Pure duplicate selector for 115 folder videos:
 * 1) ALWAYS flags exact same-SHA1 duplicates (keeping the clean un-suffixed original filename first).
 * 2) ALWAYS flags exact same-canonical-stem "(n)" / "（n）" collision copies (even without SxxExx or with moderate size diff).
 * 3) ALWAYS flags same-episode "(n)" / "（n）" copies when an equal-or-higher-rank clean file exists.
 * 4) Optionally (when deleteLowerQuality=true) flags strictly lower-quality or <85% size same-episode versions.
 *    When deleteLowerQuality=false, genuine multi-version files (e.g., 4K + 1080P with different SHA-1) are preserved.
 */
export function select115DuplicateEpisodeDeletions(
  videos: P115FileEntry[],
  mediaType: MediaType,
  opts?: { deleteLowerQuality?: boolean }
): DuplicateEpisodeDeletion[] {
  if (videos.length < 2) return [];
  const deleteLowerQuality = opts?.deleteLowerQuality !== false;
  const deletions: DuplicateEpisodeDeletion[] = [];
  const deletedFids = new Set<string>();

  const scoreItem = (f: P115FileEntry) => ({
    file: f,
    rank: computeQualityRank(extractReleaseTags(f.name)),
    dup: stripFileDuplicateSuffix(f.name),
  });

  // Sort comparator for identical-content (same SHA-1) files: ALWAYS keep the clean un-suffixed original first!
  const compareSameContent = (
    a: ReturnType<typeof scoreItem>,
    b: ReturnType<typeof scoreItem>
  ): number => {
    if (a.dup.isDup !== b.dup.isDup) return a.dup.isDup ? 1 : -1;
    if (a.dup.dupIndex !== b.dup.dupIndex) return a.dup.dupIndex - b.dup.dupIndex;
    if (b.rank !== a.rank) return b.rank - a.rank;
    if (a.file.name.length !== b.file.name.length) return a.file.name.length - b.file.name.length;
    const ta = a.file.updatedAt ?? Number.MAX_SAFE_INTEGER;
    const tb = b.file.updatedAt ?? Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return a.file.name.localeCompare(b.file.name);
  };

  // Pass 1: Exact same-SHA1 duplicates anywhere in this folder (even if filename lacks SxxExx)
  const shaGroups = new Map<string, P115FileEntry[]>();
  for (const v of videos) {
    const sha = (v.sha1 || '').trim().toUpperCase();
    if (!sha) continue;
    const arr = shaGroups.get(sha) || [];
    arr.push(v);
    shaGroups.set(sha, arr);
  }
  for (const list of shaGroups.values()) {
    if (list.length < 2) continue;
    const scored = list.map(scoreItem).sort(compareSameContent);
    const best = scored[0];
    const epKey = extractEpisodeKeyFromFile(best.file.name, mediaType) || best.dup.canonicalStem;
    for (const cand of scored.slice(1)) {
      deletedFids.add(cand.file.fid);
      deletions.push({
        candidate: cand.file,
        best: best.file,
        epKey,
        reason: 'exact_sha1',
        bestRank: best.rank,
        candRank: cand.rank,
      });
    }
  }

  // Pass 1.5: Exact same canonical-stem "(1)" / "（1）" / "副本" collision copies in the same folder
  // (catches ALL 115 filename-collision duplicates even when SxxExx is missing or encode size differs by >2%)
  const stemGroups = new Map<string, P115FileEntry[]>();
  for (const v of videos) {
    if (deletedFids.has(v.fid)) continue;
    const dup = stripFileDuplicateSuffix(v.name);
    if (!dup.canonicalStem) continue;
    const stemKey = `${dup.canonicalStem}|${dup.ext}`;
    const arr = stemGroups.get(stemKey) || [];
    arr.push(v);
    stemGroups.set(stemKey, arr);
  }
  for (const list of stemGroups.values()) {
    if (list.length < 2) continue;
    const scored = list.map(scoreItem).sort((a, b) => {
      // Keep clean un-suffixed file unless the (n) copy is significantly larger (>15%)
      const maxS = Math.max(a.file.size, b.file.size);
      const sizeClose = maxS === 0 || Math.abs(a.file.size - b.file.size) <= maxS * 0.15;
      if (sizeClose && a.dup.isDup !== b.dup.isDup) return a.dup.isDup ? 1 : -1;
      if (!sizeClose) return b.file.size - a.file.size;
      return compareSameContent(a, b);
    });
    const best = scored[0];
    const epKey = extractEpisodeKeyFromFile(best.file.name, mediaType) || best.dup.canonicalStem;
    for (const cand of scored.slice(1)) {
      if (deletedFids.has(cand.file.fid)) continue;
      if (!cand.dup.isDup && !best.dup.isDup) continue;
      deletedFids.add(cand.file.fid);
      deletions.push({
        candidate: cand.file,
        best: best.file,
        epKey,
        reason: 'exact_suffix_copy',
        bestRank: best.rank,
        candRank: cand.rank,
      });
    }
  }

  // Pass 2: Episode-grouped duplicates on remaining videos (catches cross-name "(n)" copies + lower-quality upgrades)
  const remaining = videos.filter((v) => !deletedFids.has(v.fid));
  const groups = new Map<string, P115FileEntry[]>();
  for (const v of remaining) {
    const key = extractEpisodeKeyFromFile(v.name, mediaType);
    if (!key) continue;
    const list = groups.get(key) || [];
    list.push(v);
    groups.set(key, list);
  }

  for (const [epKey, list] of groups.entries()) {
    if (list.length < 2) continue;
    const scored = list.map(scoreItem);
    scored.sort((a, b) => {
      if (b.rank !== a.rank) return b.rank - a.rank;
      const maxSize = Math.max(a.file.size, b.file.size);
      const sizeSimilar = maxSize === 0 || Math.abs(a.file.size - b.file.size) <= maxSize * 0.15;
      if (sizeSimilar && a.dup.isDup !== b.dup.isDup) return a.dup.isDup ? 1 : -1;
      if (a.dup.canonicalStem === b.dup.canonicalStem && sizeSimilar) {
        return compareSameContent(a, b);
      }
      if (!sizeSimilar) return b.file.size - a.file.size;
      if (a.dup.dupIndex !== b.dup.dupIndex) return a.dup.dupIndex - b.dup.dupIndex;
      return b.file.size - a.file.size || a.file.name.length - b.file.name.length;
    });

    const best = scored[0];
    const kept = [best];

    for (const cand of scored.slice(1)) {
      if (deletedFids.has(cand.file.fid)) continue;

      // Exact "(n)" / "（n）" duplicate of any kept file with same canonical stem (regardless of extension/minor size diff)
      const sameStemKeeper = kept.find((k) => k.dup.canonicalStem === cand.dup.canonicalStem);
      if (sameStemKeeper && (cand.dup.isDup || !sameStemKeeper.dup.isDup)) {
        deletedFids.add(cand.file.fid);
        deletions.push({
          candidate: cand.file,
          best: sameStemKeeper.file,
          epKey,
          reason: 'exact_suffix_copy',
          bestRank: sameStemKeeper.rank,
          candRank: cand.rank,
        });
        continue;
      }

      // Any "(n)" / "（n）" duplicate whose quality rank is <= best (115 collision copy of an already-present episode)
      if (cand.dup.isDup && cand.rank <= best.rank) {
        deletedFids.add(cand.file.fid);
        deletions.push({
          candidate: cand.file,
          best: best.file,
          epKey,
          reason: 'exact_suffix_copy',
          bestRank: best.rank,
          candRank: cand.rank,
        });
        continue;
      }

      // Lower-quality or significantly smaller duplicate (only when deleteLowerQuality is enabled)
      if (
        deleteLowerQuality &&
        (cand.rank < best.rank ||
          (cand.rank === best.rank && best.file.size > 0 && cand.file.size < best.file.size * 0.85))
      ) {
        deletedFids.add(cand.file.fid);
        deletions.push({
          candidate: cand.file,
          best: best.file,
          epKey,
          reason: 'lower_quality',
          bestRank: best.rank,
          candRank: cand.rank,
        });
        continue;
      }

      kept.push(cand);
    }
  }

  return deletions;
}

/**
 * Pre-move deduplication gate: compares incoming staged items against live files already
 * sitting in the target 115 folder so already-archived episodes/identical SHA-1 files are
 * never moved in to trigger 115 "(1)" "(2)" filename collisions.
 */
export interface ClassifyIncoming115Options {
  /** Optional quality ceiling: already-archived episodes that already meet this ceiling are NEVER overwritten. */
  qualityCeiling?: QualityCeiling;
  /** Optional hard protection: reject REMUX/BDMV incoming files for TV/Anime when above ceiling. */
  rejectAboveCeilingRemux?: boolean;
  category?: MediaCategory;
}

export function classifyIncomingAgainstExisting115Folder<
  T extends { file: P115FileEntry; finalName: string; isVideo: boolean },
>(
  incomingItems: T[],
  existingFiles: P115FileEntry[],
  mediaType: MediaType,
  opts?: ClassifyIncoming115Options
): { keepItems: T[]; skipItems: T[]; skippedVideoCount: number } {
  const existingVideos = existingFiles.filter((f) => !f.isDir && VIDEO_EXT_RE.test(f.name));
  const seenSha1 = new Set<string>();
  const seenStemMaxSize = new Map<string, { size: number; sha1: string }>();
  const seenEpBest = new Map<string, { rank: number; size: number; sha1: string; profile: QualityProfile }>();

  const registerVideo = (name: string, size: number, sha1Raw?: string) => {
    const sha1 = (sha1Raw || '').trim().toUpperCase();
    if (sha1) seenSha1.add(sha1);
    const stem = stripFileDuplicateSuffix(name).canonicalStem;
    const prevStem = seenStemMaxSize.get(stem);
    if (!prevStem || size > prevStem.size) {
      seenStemMaxSize.set(stem, { size, sha1 });
    }
    // For movies, skip episode-key bucketing (rely strictly on SHA-1 and normalized filename stem/size)
    // so two distinct videos in a movie folder are never falsely treated as the same episode.
    const epKey = mediaType === 'movie' ? null : extractEpisodeKeyFromFile(name, mediaType);
    if (epKey) {
      const rank = computeQualityRank(extractReleaseTags(name));
      const profile = parseQualityProfile(name);
      const prev = seenEpBest.get(epKey);
      if (!prev || rank > prev.rank || (rank === prev.rank && size > prev.size)) {
        seenEpBest.set(epKey, { rank, size, sha1, profile });
      }
    }
  };

  for (const ex of existingVideos) {
    registerVideo(ex.name, ex.size, ex.sha1);
  }

  const keepItems: T[] = [];
  const skipItems: T[] = [];
  const skippedVideoStems = new Set<string>();
  const keptVideoStems = new Set<string>();
  let skippedVideoCount = 0;

  // Evaluate videos highest-quality first so that when a single batch contains both
  // 2160p and 1080p copies of the same episode (in any order), the higher-quality file
  // is kept and the lower-quality copy is skipped as duplicate.
  const incomingVideos = incomingItems
    .filter((item) => item.isVideo)
    .map((item, idx) => ({
      item,
      idx,
      rank: computeQualityRank(extractReleaseTags(`${item.finalName} ${item.file.name}`)),
      size: item.file.size || 0,
    }))
    .sort((a, b) => b.rank - a.rank || b.size - a.size || a.idx - b.idx);

  for (const { item, rank, size } of incomingVideos) {
    const sha1 = (item.file.sha1 || '').trim().toUpperCase();
    const stem = stripFileDuplicateSuffix(item.finalName).canonicalStem;
    const epKey = mediaType === 'movie' ? null : extractEpisodeKeyFromFile(item.finalName, mediaType);
    const incomingProfile = parseQualityProfile(`${item.finalName} ${item.file.name}`);

    let shouldSkip = false;
    // 0. Hard protection switch: reject REMUX/BDMV for TV/Anime when above effective ceiling
    if (
      opts?.rejectAboveCeilingRemux &&
      opts.qualityCeiling &&
      opts.category &&
      shouldRejectRemuxAboveCeiling({
        profile: incomingProfile,
        ceiling: opts.qualityCeiling,
        category: opts.category,
        rejectAboveCeilingRemux: true,
      })
    ) {
      shouldSkip = true;
    }
    // 1. Exact same content SHA-1 already present in target folder (or earlier in this batch)
    if (!shouldSkip && sha1 && seenSha1.has(sha1)) {
      shouldSkip = true;
    }
    // 2. Exact same target filename stem already present (unless strictly larger >1.15x different-content upgrade)
    if (!shouldSkip) {
      const prevStem = seenStemMaxSize.get(stem);
      if (prevStem) {
        const isSignificantUpgrade =
          prevStem.size > 0 && size > prevStem.size * 1.15 && (!sha1 || sha1 !== prevStem.sha1);
        if (!isSignificantUpgrade) {
          shouldSkip = true;
        }
      }
    }
    // 3. Same episode already present:
    //    (a) If existing episode already meets the quality ceiling, NEVER overwrite it (B2 half-graduated protection!)
    //    (b) Otherwise skip at equal or higher quality (still allows strictly higher quality / >1.15x upgrade)
    if (!shouldSkip && epKey) {
      const prevEp = seenEpBest.get(epKey);
      if (prevEp) {
        if (opts?.qualityCeiling && meetsQualityCeiling(prevEp.profile, opts.qualityCeiling)) {
          shouldSkip = true;
        } else if (rank < prevEp.rank) {
          shouldSkip = true;
        } else if (rank === prevEp.rank) {
          const isSignificantUpgrade =
            prevEp.size > 0 && size > prevEp.size * 1.15 && (!sha1 || sha1 !== prevEp.sha1);
          if (!isSignificantUpgrade) {
            shouldSkip = true;
          }
        }
      }
    }

    if (shouldSkip) {
      skipItems.push(item);
      skippedVideoStems.add(stem);
      skippedVideoCount += 1;
    } else {
      keepItems.push(item);
      keptVideoStems.add(stem);
      registerVideo(item.finalName, size, sha1);
    }
  }

  // Evaluate companion subtitles
  const existingSubNames = new Set(
    existingFiles
      .filter((f) => !f.isDir && SUBTITLE_EXT_RE.test(f.name))
      .map((f) => f.name.trim().toLowerCase())
  );
  for (const item of incomingItems) {
    if (item.isVideo) continue;
    const subLower = item.finalName.trim().toLowerCase();
    const { stem: subStemRaw } = extractSubtitleLangAndExt(item.finalName);
    const subStem = stripFileDuplicateSuffix(subStemRaw).canonicalStem;
    if (existingSubNames.has(subLower) || (skippedVideoStems.has(subStem) && !keptVideoStems.has(subStem))) {
      skipItems.push(item);
    } else {
      keepItems.push(item);
      existingSubNames.add(subLower);
    }
  }

  return { keepItems, skipItems, skippedVideoCount };
}

/**
 * Scans a target 115 folder for duplicate episodes (or duplicate movie files):
 * - ALWAYS removes exact same-SHA1 and "(n)" auto-suffixed copies (keeping the clean un-suffixed original).
 * - When deleteLowerQuality is true, ALSO moves older lower-quality duplicates to 115 Recycle Bin.
 * - Optionally cleans matching local .strm files immediately so no dangling duplicate .strm remains.
 */
export async function clean115DuplicateEpisodesInFolderReal(
  cookie: string,
  folderCid: string,
  mediaType: MediaType,
  opts?: {
    deleteLowerQuality?: boolean;
    strmDir?: string;
    relativeSegments?: string[];
    prelistedItems?: P115FileEntry[];
  }
): Promise<{
  ok: boolean;
  removed: number;
  exactRemoved: number;
  lowerQualityRemoved: number;
  removedNames: string[];
  removedFids: string[];
  error?: string;
}> {
  let sourceItems = opts?.prelistedItems;
  if (!sourceItems) {
    const listed = await list115AllFilesReal(cookie, folderCid, 3000);
    if (!listed.ok) {
      return {
        ok: false,
        removed: 0,
        exactRemoved: 0,
        lowerQualityRemoved: 0,
        removedNames: [],
        removedFids: [],
        error: listed.error,
      };
    }
    sourceItems = listed.items;
  }

  let videos = sourceItems.filter((x) => !x.isDir && VIDEO_EXT_RE.test(x.name));
  if (videos.length < 2) {
    return {
      ok: true,
      removed: 0,
      exactRemoved: 0,
      lowerQualityRemoved: 0,
      removedNames: [],
      removedFids: [],
    };
  }

  let deletions = select115DuplicateEpisodeDeletions(videos, mediaType, {
    deleteLowerQuality: opts?.deleteLowerQuality ?? true,
  });
  if (deletions.length === 0) {
    return {
      ok: true,
      removed: 0,
      exactRemoved: 0,
      lowerQualityRemoved: 0,
      removedNames: [],
      removedFids: [],
    };
  }

  // Only fall back to a live 115 list call if a candidate slated for deletion lacks a real numeric fid (e.g. synthetic rapid:... entry)
  if (opts?.prelistedItems && deletions.some((d) => !/^\d+$/.test(d.candidate.fid || ''))) {
    const listed = await list115AllFilesReal(cookie, folderCid, 3000);
    if (!listed.ok) {
      return {
        ok: false,
        removed: 0,
        exactRemoved: 0,
        lowerQualityRemoved: 0,
        removedNames: [],
        removedFids: [],
        error: listed.error,
      };
    }
    saveCloud115FolderSnapshot(cookie, folderCid, listed.items);
    videos = listed.items.filter((x) => !x.isDir && VIDEO_EXT_RE.test(x.name));
    deletions = select115DuplicateEpisodeDeletions(videos, mediaType, {
      deleteLowerQuality: opts?.deleteLowerQuality ?? true,
    });
    if (deletions.length === 0) {
      return {
        ok: true,
        removed: 0,
        exactRemoved: 0,
        lowerQualityRemoved: 0,
        removedNames: [],
        removedFids: [],
      };
    }
  }

  const toDeleteFids = deletions.map((d) => d.candidate.fid).filter((fid) => /^\d+$/.test(fid || ''));
  if (toDeleteFids.length === 0) {
    return {
      ok: true,
      removed: 0,
      exactRemoved: 0,
      lowerQualityRemoved: 0,
      removedNames: [],
      removedFids: [],
    };
  }
  const removedNames = deletions.map((d) => d.candidate.name);
  const exactRemoved = deletions.filter((d) => d.reason !== 'lower_quality').length;
  const lowerQualityRemoved = deletions.length - exactRemoved;

  const del = await delete115Real(cookie, toDeleteFids);
  if (!del.ok) {
    return {
      ok: false,
      removed: 0,
      exactRemoved: 0,
      lowerQualityRemoved: 0,
      removedNames: [],
      removedFids: [],
      error: del.error,
    };
  }

  mutate115FolderCache(cookie, folderCid, { removedFids: toDeleteFids });

  if (opts?.strmDir && opts?.relativeSegments) {
    removeStrmFilesInFolder({
      strmRoot: opts.strmDir,
      relativeSegments: opts.relativeSegments,
      removedFileNames: removedNames,
      removedFids: toDeleteFids,
    });
  }

  return {
    ok: true,
    removed: toDeleteFids.length,
    exactRemoved,
    lowerQualityRemoved,
    removedNames,
    removedFids: toDeleteFids,
  };
}
