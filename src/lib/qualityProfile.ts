import type { MediaCategory, MediaType } from '../types/cloudsub.ts';

export type QualityCeiling =
  | 'none'
  | '1080p_web'
  | '1080p_bluray'
  | '4k_web'
  | '4k_hdr_dv'
  | '4k_bluray'
  | '4k_remux'
  | 'unlimited';

export type SubscriptionQualityCeiling = QualityCeiling | 'inherit';

export interface QualityCeilingDefaults {
  movie: QualityCeiling;
  tv: QualityCeiling;
  anime: QualityCeiling;
  documentary: QualityCeiling;
}

export const QUALITY_CEILING_VALUES: readonly QualityCeiling[] = [
  'none',
  '1080p_web',
  '1080p_bluray',
  '4k_web',
  '4k_hdr_dv',
  '4k_bluray',
  '4k_remux',
  'unlimited',
] as const;

export const QUALITY_CEILING_OPTIONS: ReadonlyArray<{
  value: QualityCeiling;
  label: string;
  shortLabel: string;
  description: string;
}> = [
  {
    value: 'none',
    label: '不洗版（齐集即停）',
    shortLabel: '不洗版',
    description: '入库任意版本即毕业，不再洗版',
  },
  {
    value: '1080p_web',
    label: '1080P WEB-DL',
    shortLabel: '1080P WEB',
    description: '分辨率达到 1080P 即毕业',
  },
  {
    value: '1080p_bluray',
    label: '1080P 蓝光',
    shortLabel: '1080P 蓝光',
    description: '1080P BluRay/BDRip/REMUX 或 4K 即毕业（动漫推荐）',
  },
  {
    value: '4k_web',
    label: '4K WEB-DL',
    shortLabel: '4K WEB',
    description: '分辨率达到 4K (2160P) 即毕业（剧集/纪录片推荐）',
  },
  {
    value: '4k_hdr_dv',
    label: '4K HDR / 杜比视界',
    shortLabel: '4K HDR/DV',
    description: '4K 且含 HDR / HDR10 / HDR10+ / 杜比视界即毕业',
  },
  {
    value: '4k_bluray',
    label: '4K 蓝光',
    shortLabel: '4K 蓝光',
    description: '4K 且来源为 BluRay / BDMV / REMUX 即毕业',
  },
  {
    value: '4k_remux',
    label: '4K REMUX 原盘',
    shortLabel: '4K REMUX',
    description: '4K 且来源为 REMUX / BDMV 原盘即毕业（电影推荐）',
  },
  {
    value: 'unlimited',
    label: '无上限（持续洗版）',
    shortLabel: '无上限',
    description: '不设画质封顶，持续按周期洗版',
  },
];

export const DEFAULT_QUALITY_CEILING_DEFAULTS: QualityCeilingDefaults = {
  movie: '4k_remux',
  tv: '4k_web',
  anime: '1080p_bluray',
  documentary: '4k_web',
};

export type QualityResolution = '8k' | '4k' | '1080p' | '720p' | 'sd' | 'unknown';
export type QualitySource = 'remux' | 'bdmv' | 'bluray' | 'webdl' | 'webrip' | 'hdtv' | 'unknown';

export interface QualityProfile {
  resolution: QualityResolution;
  source: QualitySource;
  hasDolbyVision: boolean;
  hasHdr: boolean;
  hasAtmos: boolean;
  has60fps: boolean;
  hasHighBitrate: boolean;
  isRemuxOrBdmv: boolean;
}

const RES_ORDER: Record<QualityResolution, number> = {
  unknown: 0,
  sd: 1,
  '720p': 2,
  '1080p': 3,
  '4k': 4,
  '8k': 5,
};

const SOURCE_ORDER: Record<QualitySource, number> = {
  unknown: 0,
  hdtv: 1,
  webrip: 2,
  webdl: 3,
  bluray: 4,
  bdmv: 5,
  remux: 6,
};

export function isValidQualityCeiling(v: unknown): v is QualityCeiling {
  return typeof v === 'string' && (QUALITY_CEILING_VALUES as readonly string[]).includes(v);
}

export function isValidSubscriptionQualityCeiling(v: unknown): v is SubscriptionQualityCeiling {
  return v === 'inherit' || isValidQualityCeiling(v);
}

export function normalizeQualityCeilingDefaults(raw: unknown): QualityCeilingDefaults {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    movie: isValidQualityCeiling(obj.movie) ? obj.movie : DEFAULT_QUALITY_CEILING_DEFAULTS.movie,
    tv: isValidQualityCeiling(obj.tv) ? obj.tv : DEFAULT_QUALITY_CEILING_DEFAULTS.tv,
    anime: isValidQualityCeiling(obj.anime) ? obj.anime : DEFAULT_QUALITY_CEILING_DEFAULTS.anime,
    documentary: isValidQualityCeiling(obj.documentary)
      ? obj.documentary
      : DEFAULT_QUALITY_CEILING_DEFAULTS.documentary,
  };
}

export function formatQualityCeilingLabel(ceiling: SubscriptionQualityCeiling | undefined): string {
  if (!ceiling || ceiling === 'inherit') return '继承分类默认';
  return QUALITY_CEILING_OPTIONS.find((o) => o.value === ceiling)?.label || ceiling;
}

export function formatQualityCeilingShortLabel(ceiling: SubscriptionQualityCeiling | undefined): string {
  if (!ceiling || ceiling === 'inherit') return '默认';
  return QUALITY_CEILING_OPTIONS.find((o) => o.value === ceiling)?.shortLabel || ceiling;
}

/**
 * Parses a release title, filename, or Emby quality label into a structured QualityProfile.
 */
export function parseQualityProfile(text: string): QualityProfile {
  const s = String(text || '');

  let resolution: QualityResolution = 'unknown';
  if (/(?:^|[\s._\-[（(])(?:4320p|8k)(?:$|[\s._\-\])）])/i.test(s) || /4320p/i.test(s)) {
    resolution = '8k';
  } else if (/2160p|(?<![a-z0-9])4k(?![a-z0-9])|(?<![a-z0-9])uhd(?![a-z0-9])|4k(?:hdr|dv|高码|修复|蓝光|原盘|国语|中字|60|120)?/i.test(s)) {
    resolution = '4k';
  } else if (/1080[pi]|(?<![a-z0-9])fhd(?![a-z0-9])/i.test(s)) {
    resolution = '1080p';
  } else if (/720p/i.test(s)) {
    resolution = '720p';
  } else if (/(?:480p|576p|dvdrip|sdtv)/i.test(s)) {
    resolution = 'sd';
  }

  let source: QualitySource = 'unknown';
  if (/(?<![a-z0-9])remux(?![a-z0-9])/i.test(s)) {
    source = 'remux';
  } else if (/(?<![a-z0-9])(?:bdmv|bd25|bd50|bd66|bd100)(?![a-z0-9])|蓝光原盘|原盘/i.test(s)) {
    source = 'bdmv';
  } else if (/blu-?ray|bdrip|(?<![a-z0-9])bdr(?![a-z0-9])|蓝光/i.test(s)) {
    source = 'bluray';
  } else if (/web-?dl/i.test(s)) {
    source = 'webdl';
  } else if (/web-?rip/i.test(s)) {
    source = 'webrip';
  } else if (/hdtv/i.test(s)) {
    source = 'hdtv';
  }

  const hasDolbyVision = /(?:(?<![a-z0-9])(?:dv|dovi)(?![a-z0-9])|dolby\.?\s*vision|杜比视界)/i.test(s);
  const hasHdr = /(?:hdr10\+|hdr10|(?<![a-z0-9])hdr(?![a-z0-9])|(?<![a-z0-9])hlg(?![a-z0-9]))/i.test(s);
  const hasAtmos = /(?:atmos|truehd|dts-?hd|dts-?x|ma\.?7\.1|全景声)/i.test(s);
  const has60fps = /(?:60fps|120fps|60帧|高帧率)/i.test(s);
  const hasHighBitrate = /(?:高码|(?<![a-z0-9])hq(?![a-z0-9]))/i.test(s);

  return {
    resolution,
    source,
    hasDolbyVision,
    hasHdr,
    hasAtmos,
    has60fps,
    hasHighBitrate,
    isRemuxOrBdmv: source === 'remux' || source === 'bdmv',
  };
}

/**
 * Checks whether a structured QualityProfile satisfies the target QualityCeiling.
 */
export function meetsQualityCeiling(profile: QualityProfile, ceiling: QualityCeiling): boolean {
  const res = RES_ORDER[profile.resolution];
  const isBlurayOrAbove =
    profile.source === 'bluray' || profile.source === 'bdmv' || profile.source === 'remux';

  switch (ceiling) {
    case 'none':
      return true;
    case 'unlimited':
      return false;
    case '1080p_web':
      return res >= RES_ORDER['1080p'];
    case '1080p_bluray':
      return (res >= RES_ORDER['1080p'] && isBlurayOrAbove) || res >= RES_ORDER['4k'];
    case '4k_web':
      return res >= RES_ORDER['4k'];
    case '4k_hdr_dv':
      return res >= RES_ORDER['4k'] && (profile.hasHdr || profile.hasDolbyVision);
    case '4k_bluray':
      return res >= RES_ORDER['4k'] && isBlurayOrAbove;
    case '4k_remux':
      return res >= RES_ORDER['4k'] && profile.isRemuxOrBdmv;
    default:
      return false;
  }
}

/**
 * Lexicographic structured quality comparison:
 * 1) Resolution tier (prevents 1080P REMUX+DV+Atmos from outranking 4K WEB-DL)
 * 2) Source tier (REMUX/BDMV > BluRay > WEB-DL > WEBRip > HDTV > unknown)
 * 3) Dynamic range (DV+HDR > DV > HDR > SDR)
 * 4) Audio / HFR / High-bitrate bonuses
 */
export function compareQualityProfiles(a: QualityProfile, b: QualityProfile): number {
  const resDiff = RES_ORDER[a.resolution] - RES_ORDER[b.resolution];
  if (resDiff !== 0) return resDiff;

  const srcDiff = SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source];
  if (srcDiff !== 0) return srcDiff;

  const drA = (a.hasDolbyVision ? 2 : 0) + (a.hasHdr ? 1 : 0);
  const drB = (b.hasDolbyVision ? 2 : 0) + (b.hasHdr ? 1 : 0);
  if (drA !== drB) return drA - drB;

  const extraA = (a.hasAtmos ? 2 : 0) + (a.has60fps ? 1 : 0) + (a.hasHighBitrate ? 1 : 0);
  const extraB = (b.hasAtmos ? 2 : 0) + (b.has60fps ? 1 : 0) + (b.hasHighBitrate ? 1 : 0);
  return extraA - extraB;
}

/**
 * Unified 0..1200 monotonic numeric score compatible with STRM local episode rank comparisons.
 * Resolution buckets are spaced by 300 so a lower resolution can never overtake a higher resolution.
 */
export function computeUnifiedQualityScore(profile: QualityProfile): number {
  let score = 0;
  if (profile.resolution === '8k') score += 1200;
  else if (profile.resolution === '4k') score += 900;
  else if (profile.resolution === '1080p') score += 600;
  else if (profile.resolution === '720p') score += 300;
  else if (profile.resolution === 'sd') score += 100;

  if (profile.source === 'remux') score += 180;
  else if (profile.source === 'bdmv') score += 165;
  else if (profile.source === 'bluray') score += 140;
  else if (profile.source === 'webdl') score += 90;
  else if (profile.source === 'webrip') score += 70;
  else if (profile.source === 'hdtv') score += 40;

  if (profile.hasDolbyVision) score += 40;
  if (profile.hasHdr) score += 25;
  if (profile.hasAtmos) score += 20;
  if (profile.has60fps) score += 15;
  if (profile.hasHighBitrate) score += 10;
  return score;
}

/**
 * Unified 10..100 matcher quality rank compatible with PanSou candidate priority scoring.
 */
export function computeUnifiedMatcherRank(profile: QualityProfile): number {
  let rank = 10;
  if (profile.resolution === '8k') rank += 45;
  else if (profile.resolution === '4k') rank += 35;
  else if (profile.resolution === '1080p') rank += 20;
  else if (profile.resolution === '720p') rank += 10;

  if (profile.source === 'remux' || profile.source === 'bdmv') rank += 25;
  else if (profile.source === 'bluray') rank += 18;
  else if (profile.source === 'webdl') rank += 12;
  else if (profile.source === 'webrip') rank += 8;
  else if (profile.source === 'hdtv') rank += 4;

  if (profile.hasDolbyVision) rank += 10;
  if (profile.hasHdr) rank += 6;
  if (profile.hasAtmos) rank += 8;
  if (profile.has60fps) rank += 4;
  return Math.min(100, rank);
}

/**
 * Resolves the effective quality ceiling for a subscription (per-sub override > category default).
 */
export function resolveEffectiveQualityCeiling(params: {
  subCeiling?: SubscriptionQualityCeiling;
  category: MediaCategory;
  defaults?: Partial<QualityCeilingDefaults>;
}): QualityCeiling {
  if (params.subCeiling && params.subCeiling !== 'inherit' && isValidQualityCeiling(params.subCeiling)) {
    return params.subCeiling;
  }
  const defs = normalizeQualityCeilingDefaults(params.defaults);
  switch (params.category) {
    case '电影':
      return defs.movie;
    case '动漫':
      return defs.anime;
    case '纪录片':
      return defs.documentary;
    case '剧集':
    default:
      return defs.tv;
  }
}

/**
 * Hard protection switch: when enabled, rejects oversized REMUX/BDMV releases for TV & Anime
 * whenever the effective ceiling is below 4K REMUX (i.e. neither `4k_remux` nor `unlimited`).
 */
export function shouldRejectRemuxAboveCeiling(params: {
  profile: QualityProfile;
  ceiling: QualityCeiling;
  category: MediaCategory;
  rejectAboveCeilingRemux: boolean;
}): boolean {
  if (!params.rejectAboveCeilingRemux) return false;
  if (params.category !== '剧集' && params.category !== '动漫') return false;
  if (!params.profile.isRemuxOrBdmv) return false;
  if (params.ceiling === '4k_remux' || params.ceiling === 'unlimited') return false;
  return true;
}

export interface GraduationEvalInput {
  mediaType: MediaType;
  status: 'active' | 'done' | 'paused';
  isOngoing: boolean;
  haveEps: number;
  totalEps: number;
  missingEps: number;
  subCeiling?: SubscriptionQualityCeiling;
  effectiveCeiling: QualityCeiling;
  doneAction: 'stop' | 'remove' | 'keep';
  doneUpgradeMaxDays: number;
  completedAt?: number;
  nowSec: number;
  /** Map of episode key (e.g. `S01E01` or `__MOVIE__`) -> best local QualityProfile */
  localEpisodeProfiles?: Map<string, QualityProfile>;
  /** Fallback library quality text when local STRM profiles are unavailable */
  libraryQualityText?: string;
}

export interface GraduationEvalResult {
  eligible: boolean;
  graduated: boolean;
  timedOut: boolean;
  graduatedReason: string;
  reachedCount: number;
  totalCount: number;
  missingCeilingKeys: string[];
}

/**
 * Evaluates whether a completed subscription has graduated from upgrade polling
 * (either by reaching 100% quality ceiling coverage or by exceeding `done_upgrade_max_days` TTL).
 * Only takes effect when `done_action === 'keep'`.
 */
export function evaluateSubscriptionGraduation(input: GraduationEvalInput): GraduationEvalResult {
  const empty: GraduationEvalResult = {
    eligible: false,
    graduated: false,
    timedOut: false,
    graduatedReason: '',
    reachedCount: 0,
    totalCount: input.mediaType === 'movie' ? (input.haveEps > 0 ? 1 : 0) : Math.max(0, input.haveEps),
    missingCeilingKeys: [],
  };

  if (input.doneAction !== 'keep') {
    return empty;
  }

  // Ongoing shows or incomplete shows never graduate
  if (input.status !== 'done' || input.isOngoing || input.missingEps > 0 || input.haveEps <= 0) {
    return empty;
  }

  const ceiling = input.effectiveCeiling;
  const ceilingLabel = formatQualityCeilingLabel(ceiling);

  // Movie graduation
  if (input.mediaType === 'movie') {
    const movieProfile =
      input.localEpisodeProfiles?.get('__MOVIE__') ||
      (input.libraryQualityText ? parseQualityProfile(input.libraryQualityText) : undefined);

    if (ceiling === 'none') {
      return {
        eligible: true,
        graduated: true,
        timedOut: false,
        graduatedReason: '不洗版（齐集即停）',
        reachedCount: 1,
        totalCount: 1,
        missingCeilingKeys: [],
      };
    }

    const reached = movieProfile ? meetsQualityCeiling(movieProfile, ceiling) : false;
    if (reached) {
      return {
        eligible: true,
        graduated: true,
        timedOut: false,
        graduatedReason: `已达 ${ceilingLabel} 上限`,
        reachedCount: 1,
        totalCount: 1,
        missingCeilingKeys: [],
      };
    }

    // Check TTL when not yet graduated by quality (skip TTL if user explicitly pinned this sub to 'unlimited')
    if (
      input.doneUpgradeMaxDays > 0 &&
      input.subCeiling !== 'unlimited' &&
      input.completedAt &&
      input.completedAt > 0 &&
      input.nowSec - input.completedAt >= input.doneUpgradeMaxDays * 86400
    ) {
      return {
        eligible: true,
        graduated: true,
        timedOut: true,
        graduatedReason: `完结满 ${input.doneUpgradeMaxDays} 天未达 ${ceilingLabel}，已超时休眠停洗`,
        reachedCount: 0,
        totalCount: 1,
        missingCeilingKeys: ['__MOVIE__'],
      };
    }

    return {
      eligible: true,
      graduated: false,
      timedOut: false,
      graduatedReason: '',
      reachedCount: 0,
      totalCount: 1,
      missingCeilingKeys: ['__MOVIE__'],
    };
  }

  // TV / Anime / Documentary graduation (must be 100% per-episode reach)
  if (ceiling === 'none') {
    const total = Math.max(1, input.haveEps);
    return {
      eligible: true,
      graduated: true,
      timedOut: false,
      graduatedReason: `不洗版（已齐 ${total}/${total} 集即停）`,
      reachedCount: total,
      totalCount: total,
      missingCeilingKeys: [],
    };
  }

  let reachedCount = 0;
  let totalCount = 0;
  const missingCeilingKeys: string[] = [];

  if (input.localEpisodeProfiles && input.localEpisodeProfiles.size > 0) {
    const entries = Array.from(input.localEpisodeProfiles.entries())
      .filter(([k]) => k !== '__MOVIE__')
      .sort(([a], [b]) => a.localeCompare(b));
    totalCount = Math.max(entries.length, input.haveEps);
    for (const [epKey, prof] of entries) {
      if (meetsQualityCeiling(prof, ceiling)) {
        reachedCount += 1;
      } else {
        missingCeilingKeys.push(epKey);
      }
    }
  } else {
    totalCount = Math.max(0, input.haveEps);
    if (input.libraryQualityText && totalCount > 0) {
      const libProf = parseQualityProfile(input.libraryQualityText);
      if (meetsQualityCeiling(libProf, ceiling)) {
        reachedCount = totalCount;
      }
    }
  }

  if (totalCount > 0 && reachedCount >= totalCount && missingCeilingKeys.length === 0) {
    return {
      eligible: true,
      graduated: true,
      timedOut: false,
      graduatedReason: `已达 ${ceilingLabel} 上限（${reachedCount}/${totalCount} 集达标）`,
      reachedCount,
      totalCount,
      missingCeilingKeys: [],
    };
  }

  if (
    input.doneUpgradeMaxDays > 0 &&
    input.subCeiling !== 'unlimited' &&
    input.completedAt &&
    input.completedAt > 0 &&
    input.nowSec - input.completedAt >= input.doneUpgradeMaxDays * 86400
  ) {
    return {
      eligible: true,
      graduated: true,
      timedOut: true,
      graduatedReason: `完结满 ${input.doneUpgradeMaxDays} 天（${reachedCount}/${totalCount} 集达标），已超时休眠停洗`,
      reachedCount,
      totalCount,
      missingCeilingKeys,
    };
  }

  return {
    eligible: true,
    graduated: false,
    timedOut: false,
    graduatedReason: '',
    reachedCount,
    totalCount,
    missingCeilingKeys,
  };
}
