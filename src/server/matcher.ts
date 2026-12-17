import type {
  CategoryDirConfig,
  MatcherGate,
  MatcherResult,
  MediaCategory,
  MediaRegion,
  MediaType,
  SubStatus,
  TmdbSeasonInfo,
  TmdbSpecialEpisodeItem,
} from '../types/cloudsub.ts';
import {
  computeUnifiedMatcherRank,
  parseQualityProfile,
} from '../lib/qualityProfile.ts';
import {
  computeOngoingEpisodeGrace,
  resolveEffectiveSeriesBounds,
} from '../lib/subscriptionAnomaly.ts';

export { computeOngoingEpisodeGrace, resolveEffectiveSeriesBounds };

/**
 * CloudSub End-to-End Matching, Naming & Automatic Classification Engine (no ttd).
 * Covers:
 * 1. Built-in anti-censorship Emoji restoration + homophone-aware similarity
 * 2. 7-category release tag extraction (res/src/codec/effect/audio/sub/team)
 * 3. words_replace title normalization & QUAL spec stripping
 * 4. Pure-number episode fallback + TMDB absolute-episode-to-season mapping + Season 0 special routing
 * 5. Multi-show share folder ownership filtering & companion/franchise discovery
 * 6. Automatic 4-category + region sub-partition classification (电影/剧集/动漫/纪录片)
 */

export const EMOJI_CENSORSHIP_MAP: Array<[string, string]> = [
  ['🩸', '血'],
  ['🦌', '鹿'],
  ['🐉', '龙'],
  ['🐲', '龙'],
  ['🐍', '蛇'],
  ['🔥', '火'],
  ['⚔️', '剑'],
  ['⚔', '剑'],
  ['🗡️', '剑'],
  ['🗡', '剑'],
  ['🔪', '刀'],
  ['👑', '王'],
  ['🦊', '狐'],
  ['👻', '鬼'],
  ['💀', '骨'],
  ['☠️', '毒'],
  ['☠', '毒'],
  ['🐺', '狼'],
  ['🐯', '虎'],
  ['🐅', '虎'],
  ['🦁', '狮'],
  ['🦅', '鹰'],
  ['🕊️', '鸽'],
  ['🕊', '鸽'],
  ['🐟', '鱼'],
  ['🐠', '鱼'],
  ['🌸', '花'],
  ['🌹', '花'],
  ['⭐', '星'],
  ['🌟', '星'],
  ['🌙', '月'],
  ['☀️', '日'],
  ['☀', '日'],
  ['⚡', '雷'],
  ['❄️', '雪'],
  ['❄', '雪'],
  ['🌊', '海'],
  ['🏔️', '山'],
  ['⛰️', '山'],
  ['❤️', '爱'],
  ['❤', '爱'],
  ['💔', '碎'],
  ['💣', '爆'],
  ['🔫', '枪'],
  ['🛡️', '盾'],
  ['🛡', '盾'],
  ['💎', '宝'],
  ['🔮', '魔'],
  ['😈', '魔'],
  ['👿', '魔'],
  ['🧚', '仙'],
  ['👼', '天'],
];

export const WORDS_REPLACE_DEFAULT: Array<[string, string]> = [
  ['血落大鹿', '血洛大陆'],
  ['第(\\d{1,2})季', 'S$1'],
  ['年番(\\d+)', '年番$1'],
  ['国漫', ''],
];

const RESIDUAL_EMOJI_RE = /\p{Extended_Pictographic}|\uFE0F|\u200D/gu;

const HOMOPHONE_FOLD_MAP: Record<string, string> = {
  鹿: '陆',
  落: '洛',
  杀: '煞',
  血: '雪',
  死: '思',
  鬼: '诡',
  尸: '师',
  妖: '遥',
  魔: '莫',
  毒: '独',
  战: '站',
  神: '申',
  圣: '盛',
  皇: '黄',
  帝: '第',
  狱: '域',
  魂: '混',
  灵: '凌',
  破: '珀',
  吞: '屯',
  噬: '世',
  劫: '杰',
  诛: '朱',
  斩: '展',
  苍: '仓',
  穹: '穷',
  剑: '见',
  冥: '明',
  邪: '斜',
  逆: '匿',
};

const CENSORSHIP_EMOJI_KEYS_BY_LEN = [...EMOJI_CENSORSHIP_MAP].sort(
  (a, b) => b[0].length - a[0].length
);
const CENSORSHIP_EMOJI_LOOKUP = new Map<string, string>(EMOJI_CENSORSHIP_MAP);
const CENSORSHIP_EMOJI_RE = new RegExp(
  CENSORSHIP_EMOJI_KEYS_BY_LEN.map(([e]) => e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
  'gu'
);

/**
 * Restores anti-censorship emoji substitutions ONLY when the emoji is directly adjacent
 * (no whitespace/punctuation between) to a CJK character or another censorship emoji
 * (e.g. "🩸落大🦌" -> "血落大鹿", "凡人修🧚传" -> "凡人修仙传", "🔥影忍者" -> "火影忍者").
 * Standalone decorative emojis surrounded by spaces/punctuation (e.g. "斗罗大陆 🔥 第2季",
 * "间谍过家家 🌸") are left intact so stripResidualEmojis removes them cleanly without
 * injecting spurious Chinese characters ("火"/"花").
 */
export function restoreCensoredEmojis(raw: string): string {
  const src = String(raw || '');
  if (!src) return '';
  const matches: Array<{ start: number; end: number; emoji: string }> = [];
  CENSORSHIP_EMOJI_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CENSORSHIP_EMOJI_RE.exec(src)) !== null) {
    matches.push({ start: m.index, end: m.index + m[0].length, emoji: m[0] });
  }
  if (matches.length === 0) return src;

  const isCjkChar = (ch: string): boolean => /[\u4e00-\u9fff]/.test(ch);
  let out = '';
  let cursor = 0;
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    out += src.slice(cursor, cur.start);
    const prevCh = cur.start > 0 ? src[cur.start - 1] : '';
    const nextCh = cur.end < src.length ? src[cur.end] : '';
    const adjacentToPrevEmoji = i > 0 && matches[i - 1].end === cur.start;
    const adjacentToNextEmoji = i + 1 < matches.length && matches[i + 1].start === cur.end;
    const isInlineSubstitution =
      isCjkChar(prevCh) || isCjkChar(nextCh) || adjacentToPrevEmoji || adjacentToNextEmoji;
    out += isInlineSubstitution ? (CENSORSHIP_EMOJI_LOOKUP.get(cur.emoji) ?? cur.emoji) : cur.emoji;
    cursor = cur.end;
  }
  out += src.slice(cursor);
  return out;
}

export function stripResidualEmojis(raw: string): string {
  return String(raw || '').replace(RESIDUAL_EMOJI_RE, '');
}

/**
 * Secondary homophone folding used ONLY for fuzzy similarity scoring
 * (never mutates canonical TMDB output names).
 */
export function fuzzyHomophoneFold(normalized: string): string {
  let out = '';
  for (const ch of normalized) {
    out += HOMOPHONE_FOLD_MAP[ch] || ch;
  }
  return out;
}

const RELEASE_TAG_PATTERNS: Record<string, RegExp> = {
  res: /(?<![A-Za-z0-9])(8k|4320p|4k|2160p|1440p|2k|1080p|720p|480p)(?![A-Za-z0-9])/gi,
  src: /(?<![A-Za-z0-9])(remux|blu-?ray|bluray|bdmv|minibd|bd(?:25|50|66|100)|bdrip|brrip|web-?dl|web-?rip|webrip|hdtv(?:rip)?|hdrip|dvdrip)(?![A-Za-z0-9])/gi,
  codec: /(?<![A-Za-z0-9])(hevc|h[\s._-]?265|x265|avc|h[\s._-]?264|x264|vc[\s._-]?1|av1|12bit|10bit|8bit)(?![A-Za-z0-9])/gi,
  effect: /(dolby[\s._-]?vision|杜比视界|(?<![A-Za-z0-9])dovi(?![A-Za-z0-9])|(?<![A-Za-z0-9])dv(?![A-Za-z0-9])|(?<![A-Za-z0-9])hdr10\+(?![A-Za-z0-9])|(?<![A-Za-z0-9])hdr10plus(?![A-Za-z0-9])|(?<![A-Za-z0-9])hdr10(?![A-Za-z0-9])|hdr[\s._-]?vivid|(?<![A-Za-z0-9])hdrvivid(?![A-Za-z0-9])|(?<![A-Za-z0-9])hdr(?![A-Za-z0-9])|(?<![A-Za-z0-9])imax(?![A-Za-z0-9])|(?<![A-Za-z0-9])60fps(?![A-Za-z0-9])|60帧|高帧率)/gi,
  audio: /((?<![A-Za-z0-9])dts[\s._-]?hd(?:[\s._-]?ma)?(?![A-Za-z0-9])|(?<![A-Za-z0-9])dts[\s.:_]?x(?![A-Za-z0-9])|(?<![A-Za-z0-9])truehd(?![A-Za-z0-9])|(?<![A-Za-z0-9])atmos(?![A-Za-z0-9])|(?<![A-Za-z0-9])e?ac[\s._-]?3(?![A-Za-z0-9])|(?<![A-Za-z0-9])ddp(?![A-Za-z0-9])|(?<![A-Za-z0-9])dd\+(?![A-Za-z0-9])|(?<![A-Za-z0-9])flac(?![A-Za-z0-9])|(?<![A-Za-z0-9])lpcm(?![A-Za-z0-9])|(?<![A-Za-z0-9])aac(?![A-Za-z0-9])|全景声|无损)/gi,
  sub: /(特效字幕|简繁|简中|繁中|中英|双语|中字|国语|國語|粤语|内嵌|内封|外挂|官种|官组|(?<![A-Za-z0-9])chs(?![A-Za-z0-9])|(?<![A-Za-z0-9])cht(?![A-Za-z0-9]))/gi,
  team: /(?<![A-Za-z0-9])(wiki|frds|cmct|qhstudios|hdsky|nyhd|hdchina|chd|ade|pter|ntb|framestor|audies|hares|ourbt|diy)(?![A-Za-z0-9])/gi,
};

const QUAL_STRIP_RE =
  /(8k|4320p?|4k|2160p?|1440p?|2k|(?:hd)?1080p?|(?:hd)?720p?|480p|uhd|remux|blu-?ray|bluray|bdmv|bd(?:25|50|66|100)|bdrip|web-?dl|web-?rip|webrip|hdtv|hevc|h\.?265|x265|avc|h\.?264|x264|av1|10bit|12bit|dolby\s?vision|dovi|杜比视界|杜比全景声|hdr10\+|hdr10|hdrvivid|hdr|imax|60fps|60帧|dts[\s._-]?hd(?:[\s._-]?ma)?|dts[.:]?x|truehd|atmos|ddp|dd\+|flac|aac|特效字幕|简[\s/、·]*繁(?:[\s/、·]*(?:中字幕|中字|字幕|中))?|简中(?:字幕|字)?|繁中(?:字幕|字)?|简繁|简中|繁中|中英|国日双语|日国双语|双语(?:字幕)?|中文(?:字幕)?|中字|国语|粤语|日语|中配|台配|港配|(?:内嵌|内封|外挂)(?:字幕)?|官种|高码率|高码|无修版?|未删减版?|纯净版|蓝光原盘|蓝光|原盘|高清|更新至?\d+集?|全\d+集|全集|完结|合集版?|已刮削|年番\d*)/gi;

// Strict special markers (TV/Anime ONLY; ASCII tokens MUST be boundary-delimited so words like
// Spider/Space/Speed/Despicable/Download/Road/Nova NEVER falsely trigger Season 00!)
const SPECIAL_STRONG_RE =
  /(特别篇|番外篇?|总集篇|(?<![A-Za-z0-9])(?:OVA|OAD)(?:\s*\d{1,2})?(?![A-Za-z0-9])|(?<![A-Za-z0-9])SP(?:\s*\d{1,2})?(?![A-Za-z0-9])|(?<![A-Za-z0-9])E\d{1,4}\.5(?![\d])|第\s*\d{1,4}\.5\s*[集话])/i;
const SPECIAL_SOFT_RE = /(中章|终章|前传|剧场版)/i;
const PREVIEW_SPECIAL_RE =
  /(前瞻|先导片?|超前(?:看|点映|预告)|预告片?|花絮|特辑|彩蛋|幕后|访谈|宣传片|定档|概念片|(?<![A-Za-z0-9])(?:PV|CM|NCOP|NCED|Trailer|Teaser|Preview|Making)(?:\s*\d{0,2})(?![A-Za-z0-9]))/i;

const CN_NUM: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function parseChineseOrArabicSeason(raw: string): number | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d{1,2}$/.test(s)) {
    const n = parseInt(s, 10);
    return Number.isFinite(n) ? n : null;
  }
  if (CN_NUM[s] !== undefined) return CN_NUM[s];
  // Support 十一..十九, 二十..九十九
  const tenIdx = s.indexOf('十');
  if (tenIdx !== -1) {
    const left = s.slice(0, tenIdx);
    const right = s.slice(tenIdx + 1);
    const tens = left ? CN_NUM[left] : 1;
    const ones = right ? CN_NUM[right] : 0;
    if (tens !== undefined && ones !== undefined && tens >= 1 && tens <= 9 && ones >= 0 && ones <= 9) {
      return tens * 10 + ones;
    }
  }
  return null;
}

const SEASON_SEGMENT_STRIP_RE =
  /第\s*[0-9一二三四五六七八九十]+\s*[季部卷]|(?<![\dA-Za-z])\d{1,2}\s*季|\bSeason\s*\d{1,2}\b|\bS\d{1,2}\b|年番\s*\d+/gi;

export function parseWordsReplaceText(text: string): {
  rows: Array<[string, string]>;
  invalid: string[];
} {
  const rows: Array<[string, string]> = [];
  const invalid: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sep = line.includes('=>') ? '=>' : '=';
    const idx = line.indexOf(sep);
    if (idx <= 0) {
      invalid.push(line);
      continue;
    }
    const pattern = line.slice(0, idx).trim();
    const replacement = line.slice(idx + sep.length).trim();
    try {
      if (pattern.length > 120) {
        invalid.push(line);
        continue;
      }
      new RegExp(pattern, 'i');
      rows.push([pattern, replacement]);
    } catch {
      invalid.push(line);
    }
  }
  return { rows, invalid };
}

const INVISIBLE_BIDI_RE = /[\u200B-\u200F\u202A-\u202E\uFEFF]/g;

export function normalizeText(raw: string): string {
  return stripResidualEmojis(restoreCensoredEmojis(String(raw || '').replace(INVISIBLE_BIDI_RE, '')))
    .toLowerCase()
    .replace(/[\s._\-:：·•/\\()（）【】[\]《》"'`~!@#$%^&*+=?,<>|]+/g, '')
    .trim();
}

const SEASON_ANIME_BRACKET_RE =
  /^(?:[★☆\s]*)?(?:(?:\d{4}\s*年?\s*)?\d{1,2}\s*月新番|新番|[春夏秋冬]季新番)(?:[★☆\s]*)?$/i;

const FANSUB_GROUP_KEYWORD_RE =
  /(?:字幕组|字幕社|压制组|汉化组|搬运组?|制作组|发布组|动画组|字幕委员会|Fansub|Raws?$|Subs?$)/i;

const BRACKET_EPISODE_OR_RANGE_RE =
  /^(?:第\s*)?(?:(?:S\d{1,2}\s*)?EP?\s*)?\d{1,4}(?:\.5)?(?:\s*v\d)?(?:\s*(?:END|FIN|完|完结|话|話|集|期|回))?$|^(?:第\s*)?(?:EP?)?\s*\d{1,4}\s*[-~～至到_]\s*(?:EP?)?\s*\d{1,4}(?:\s*(?:END|FIN|完|完结|话|話|集|合集|全集))?$|^(?:全\s*\d{1,4}\s*[集话]|更新至?\s*\d{1,4}\s*[集话]?|全集|合集|完结|连载中?)$/i;

const PURE_SPEC_TOKEN_RE =
  /^(?:8k|4k|2k|uhd|fhd|hd|sd|\d{3,4}[pi]|\d{3,4}x\d{3,4}|hevc|avc|h\.?26[45]|x26[45]|av1|vc1|mpeg\d?|12bit|10bit|8bit|hi10p|hi444pp|ma10p|yuv420p10|web-?dl|web-?rip|webrip|bd-?rip|bdrip|brrip|blu-?ray|bluray|remux|bdmv|dvdrip|hdtv(?:rip)?|tvrip|raw|mp4|mkv|avi|ts|m2ts|mov|webm|flac|flacx\d+|aac|aacx\d+|ac3|eac3|ddp|dd\+|dts(?:-?hd)?|ma|truehd|atmos|opus|vorbis|mp3|pcm|lpcm|alac|ass|srt|ssa|pgs|sup|assx\d+|subx\d+|hdr|hdr10\+?|hdrvivid|dv|dovi|hlg|60fps|120fps|24fps|30fps|60帧|5\.1|7\.1|2\.0|2\.1|gb|big5|chs|cht|sc|tc|jp|jpn|jap|eng|en|zh|chi|zho|cn|tw|hk|简|繁|简中|繁中|简繁|简体|繁体|简日|繁日|中日|中英|双语|多语|内封|内嵌|外挂|软字幕|硬字幕|特效字幕|中字|中文字幕|国语|國語|粤语|日语|无字|生肉|熟肉|baha|bili|bilibili|b-global|cr|crunchyroll|nf|netflix|amzn|amazon|dsnp|disney\+?|at-x|atx|abema|sentai|hidive|iqiyi|youku|wetv|tx|qq|mgtv|vrv|funimation|funi|vostfr|multi|dual|audio|m-?subs?|sub|subs|dub|uncensored|unrated|repack|proper|v\d+|end|fin|new|hot|高码|高码率|无修|无修版|未删减|未删减版|纯净版|蓝光|原盘|蓝光原盘|高清|超清|官种|官组|\d+(?:\.\d+)?(?:tb|tib|gb|gib|mb|mib|kb|kib|kbps|mbps)|(?:19|20)\d{2}|\d{6,8})$/i;

const CRC32_BRACKET_RE = /^(?:(?=[0-9a-f]*\d)[0-9a-f]{8}|[0-9A-F]{8})$/;

const COMPOUND_SPEC_STRIP_RE =
  /(?:8k|4k|2k|uhd|fhd|1920x1080|1280x720|3840x2160|\d{3,4}[pi]|hevc|avc|h\.?26[45]|x26[45]|av1|12bit|10bit|8bit|web-?dl|web-?rip|webrip|bd-?rip|bdrip|blu-?ray|bluray|remux|bdmv|mp4|mkv|flac(?:x\d+)?|aac(?:x\d+)?|ass(?:x\d+)?|srt|hdr10\+?|hdr|dovi|dv|60fps|60帧|简繁(?:日|英)?|简中|繁中|简日|繁日|中日|中英|双语|内封|内嵌|外挂|特效|字幕|中字|国语|粤语|日语|高码率?|无修版?|未删减版?|纯净版|蓝光原盘|蓝光|原盘|高清|超清|baha|bilibili|bili|m-?subs?|gb|big5|chs|cht|v\d)/gi;

function isExplicitBracketNoise(inner: string): boolean {
  const s = String(inner || '').trim();
  if (!s) return true;
  if (CRC32_BRACKET_RE.test(s) || /^(?=[0-9a-f]*\d)[0-9a-f]{8}$/i.test(s)) return true;
  if (SEASON_ANIME_BRACKET_RE.test(s)) return true;
  if (BRACKET_EPISODE_OR_RANGE_RE.test(s)) return true;
  if (AD_PROMO_DETECT_RE.test(s)) return true;
  if (FANSUB_GROUP_KEYWORD_RE.test(s)) return true;

  const tokens = s.split(/[\s._\-/|+＋&＆,，、:：()（）]+/).filter(Boolean);
  if (tokens.length > 0 && tokens.every((tok) => PURE_SPEC_TOKEN_RE.test(tok))) {
    return true;
  }
  const residual = s
    .replace(COMPOUND_SPEC_STRIP_RE, ' ')
    .replace(/[\s._\-/|+＋&＆,，、:：()（）]+/g, '')
    .trim();
  if (!residual) return true;
  return false;
}

/**
 * Semantically strips noise brackets (`[10月新番]`, `[1080p]`, `[爱恋&漫猫字幕组]`, `[11]`,
 * `[WebRip 1080p HEVC-10bit AAC ASSx2]`) while preserving real titles inside all-bracket
 * fansub releases (e.g. `[爱恋&漫猫字幕组][10月新番][FX战士久留美][10][1080p][MP4][GB]`)
 * and bracket-titled works (e.g. `【我推的孩子】[05][1080p]`).
 */
export function stripBracketNoiseSmart(raw: string): string {
  const src = String(raw || '');
  if (!src || !/[\[【]/.test(src)) return src;

  type BracketSpan = {
    start: number;
    end: number;
    inner: string;
    isNoise: boolean;
  };

  const spans: BracketSpan[] = [];
  const re = /\[([^\]]{0,160})\]|【([^】]{0,160})】/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const inner = (m[1] ?? m[2] ?? '').trim();
    spans.push({
      start: m.index,
      end: m.index + m[0].length,
      inner,
      isNoise: isExplicitBracketNoise(inner),
    });
  }
  if (spans.length === 0) return src;

  // Measure whether substantive title text exists OUTSIDE all brackets
  let outsideRaw = '';
  let cur = 0;
  for (const sp of spans) {
    outsideRaw += src.slice(cur, sp.start) + ' ';
    cur = sp.end;
  }
  outsideRaw += src.slice(cur);

  const outsideSubstantive = outsideRaw
    .replace(VIDEO_FILE_EXT_RE, ' ')
    .replace(/(?<![A-Za-z0-9])S\d{1,2}\s*E\d{1,6}(?:\.5)?(?!\d)/gi, ' ')
    .replace(/第\s*\d{1,6}(?:\.5)?\s*[集话話期回]/g, ' ')
    .replace(/(?<![A-Za-z0-9])EP?\s*\d{1,6}(?:\.5)?(?![A-Za-z0-9])/gi, ' ')
    .replace(QUAL_STRIP_RE, ' ')
    .replace(SEASON_SEGMENT_STRIP_RE, ' ')
    .replace(/\b(19|20)\d{2}\b/g, ' ')
    .replace(/[\d\s._\-–—/\\()（）:：·•+＋&＆,，!！?？~～]+/g, '')
    .trim();

  const outsideCjk = (outsideSubstantive.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const outsideLatin = (outsideSubstantive.match(/[A-Za-z]/g) || []).length;
  const hasOutsideTitle = outsideCjk >= 2 || outsideLatin >= 4;

  // Find character bounds of substantive outside text to distinguish leading/trailing brackets
  let firstOutsideIdx = src.length;
  let lastOutsideIdx = -1;
  if (hasOutsideTitle) {
    let cursor = 0;
    for (let i = 0; i <= spans.length; i++) {
      const segStart = cursor;
      const segEnd = i < spans.length ? spans[i].start : src.length;
      const seg = src
        .slice(segStart, segEnd)
        .replace(VIDEO_FILE_EXT_RE, ' ')
        .replace(/\.(?:strm|ass|srt|ssa|vtt)(?=$|\s)/gi, ' ');
      if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7afA-Za-z]{2,}/.test(seg)) {
        if (firstOutsideIdx === src.length) firstOutsideIdx = segStart;
        lastOutsideIdx = segEnd;
      }
      if (i < spans.length) cursor = spans[i].end;
    }
  }

  const nonNoiseIndices = spans
    .map((sp, idx) => (sp.isNoise ? -1 : idx))
    .filter((idx) => idx >= 0);

  let out = '';
  let cursor = 0;
  for (let i = 0; i < spans.length; i++) {
    const sp = spans[i];
    out += src.slice(cursor, sp.start);
    let action: 'drop' | 'unwrap' = 'unwrap';

    if (sp.isNoise) {
      action = 'drop';
    } else if (hasOutsideTitle) {
      // Outside title exists (e.g. "[Studio GreenTea] FX Senshi Kurumi-chan [11][1080p]"):
      // drop leading fansub/prefix brackets and short trailing release-tag brackets.
      const isLeading = sp.end <= firstOutsideIdx;
      const isTrailing = sp.start >= lastOutsideIdx;
      if ((isLeading || isTrailing) && sp.inner.length <= 40) {
        action = 'drop';
      } else {
        action = 'unwrap';
      }
    } else {
      // All-bracket format (e.g. "[LoliHouse][FX战士久留美][11][1080p]" or "【我推的孩子】[05][1080p]"):
      // drop the first leading bracket ONLY if it starts near position 0 AND another non-noise bracket follows.
      const isLeadingGroupCandidate =
        i === 0 &&
        src.slice(0, sp.start).trim() === '' &&
        nonNoiseIndices.some((idx) => idx > i) &&
        sp.inner.length <= 36;
      action = isLeadingGroupCandidate ? 'drop' : 'unwrap';
    }

    out += action === 'drop' ? ' ' : ` ${sp.inner} `;
    cursor = sp.end;
  }
  out += src.slice(cursor);
  return out.replace(/\s+/g, ' ').trim();
}

function normalizeSubgroupKey(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\s._\-/\\()（）\[\]【】<>《》"'`~!@#$%^*+=?,:：·•&＆]+/g, '')
    .trim();
}

/**
 * Extracts the primary fansub / release group name from a candidate release title,
 * skipping seasonal/spec/episode brackets (e.g. `[10月新番]`, `[4K]`, `[BDRip]`) and avoiding
 * misidentifying sole bracketed show titles like `【我推的孩子】[05]`.
 */
export function extractFansubGroupFromTitle(raw: string): string {
  const src = String(raw || '').trim();
  if (!src) return '';

  const spans: Array<{ start: number; end: number; inner: string }> = [];
  const re = /\[([^\]]{1,60})\]|【([^】]{1,60})】/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const inner = (m[1] ?? m[2] ?? '').trim();
    if (inner) spans.push({ start: m.index, end: m.index + m[0].length, inner });
  }
  if (spans.length === 0) return '';

  // Check if substantive text exists outside brackets
  let outsideRaw = '';
  let cur = 0;
  for (const sp of spans) {
    outsideRaw += src.slice(cur, sp.start) + ' ';
    cur = sp.end;
  }
  outsideRaw += src.slice(cur);
  const outsideClean = outsideRaw
    .replace(VIDEO_FILE_EXT_RE, ' ')
    .replace(QUAL_STRIP_RE, ' ')
    .replace(/[\d\s._\-–—/\\()（）:：·•+＋&＆,，]+/g, '')
    .trim();
  const hasOutside =
    (outsideClean.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length >= 2 ||
    (outsideClean.match(/[A-Za-z]/g) || []).length >= 4;

  // Inspect only leading/early brackets (before the main title body)
  for (let i = 0; i < Math.min(spans.length, 3); i++) {
    const sp = spans[i];
    const inner = sp.inner;
    if (SEASON_ANIME_BRACKET_RE.test(inner)) continue;
    if (BRACKET_EPISODE_OR_RANGE_RE.test(inner)) continue;
    if (AD_PROMO_DETECT_RE.test(inner)) continue;

    // Explicit fansub keyword (e.g. 爱恋&漫猫字幕组, 北宇治字幕组, 幻樱字幕组)
    if (FANSUB_GROUP_KEYWORD_RE.test(inner)) {
      return inner;
    }

    // Pure technical/spec bracket is never a fansub group
    if (isExplicitBracketNoise(inner)) continue;

    // Must appear at the beginning (only preceded by whitespace or skipped seasonal brackets)
    const before = src.slice(0, sp.start).replace(/\[[^\]]*\]|【[^】]*】/g, '').trim();
    if (before.length > 0) continue;

    // Avoid mistaking a sole bracketed title like "【我推的孩子】[05][1080p]" for a fansub group
    const hasAnotherContentBracket = spans
      .slice(i + 1)
      .some((next) => !isExplicitBracketNoise(next.inner));
    if (!hasOutside && !hasAnotherContentBracket) {
      return '';
    }
    return inner;
  }

  return '';
}

/**
 * Matches a candidate's extracted fansub group (and raw title fallback) against an ordered
 * preferred subgroup list (index 0 = highest priority).
 */
export function matchPreferredSubgroup(
  candGroup: string,
  candNote: string,
  preferredList: string[]
): { matched: boolean; rank: number; matchedName: string } {
  if (!Array.isArray(preferredList) || preferredList.length === 0) {
    return { matched: false, rank: -1, matchedName: '' };
  }
  const groupNorm = normalizeSubgroupKey(candGroup);
  const noteRaw = String(candNote || '');
  const noteLower = noteRaw.toLowerCase();
  const noteBracketNorms = Array.from(noteRaw.matchAll(/\[([^\]]{1,60})\]|【([^】]{1,60})】/g))
    .slice(0, 3)
    .map((m) => normalizeSubgroupKey(m[1] ?? m[2] ?? ''))
    .filter(Boolean);

  for (let i = 0; i < preferredList.length; i++) {
    const pref = String(preferredList[i] || '').trim();
    if (!pref) continue;
    const prefNorm = normalizeSubgroupKey(pref);
    if (!prefNorm) continue;

    if (groupNorm) {
      if (
        groupNorm === prefNorm ||
        (prefNorm.length >= 2 && groupNorm.includes(prefNorm)) ||
        (groupNorm.length >= 2 && prefNorm.includes(groupNorm))
      ) {
        return { matched: true, rank: i, matchedName: pref };
      }
    }

    if (
      noteBracketNorms.some(
        (bn) =>
          bn === prefNorm ||
          (prefNorm.length >= 2 && bn.includes(prefNorm)) ||
          (bn.length >= 2 && prefNorm.includes(bn))
      )
    ) {
      return { matched: true, rank: i, matchedName: pref };
    }

    if (pref.length >= 2 && noteLower.includes(pref.toLowerCase())) {
      return { matched: true, rank: i, matchedName: pref };
    }
  }

  return { matched: false, rank: -1, matchedName: '' };
}

export function applyWordsReplace(input: string, customRules: Array<[string, string]>): string {
  // User custom rules run before default emoji restoration if they explicitly target an emoji,
  // then built-in emoji restoration + Chinese season normalization + smart bracket cleaning + default rules + custom rules again.
  let out = String(input || '');
  for (const [pat, rep] of customRules) {
    try {
      out = out.replace(new RegExp(pat, 'gi'), rep);
    } catch {
      // Safe to ignore: user-supplied custom regex rules may have invalid syntax (validated separately by parseWordsReplaceText); skip without breaking hot-path matching.
    }
  }
  out = restoreCensoredEmojis(out);
  // Convert Chinese season labels cleanly to Arabic S<num> (never dirty "S二")
  out = out.replace(/第\s*([一二三四五六七八九十]+)\s*季(?=\d)/g, (m, cn) => {
    const n = parseChineseOrArabicSeason(cn);
    return n !== null ? `S${n} ` : m;
  });
  out = out.replace(/第\s*([一二三四五六七八九十]+)\s*季/g, (m, cn) => {
    const n = parseChineseOrArabicSeason(cn);
    return n !== null ? `S${n}` : m;
  });
  // Separate glued numeric season + episode like "第2季05" -> "S2 05"
  out = out.replace(/第\s*(\d{1,2})\s*季(?=\d)/g, 'S$1 ');
  out = stripBracketNoiseSmart(out);
  for (const [pat, rep] of [...WORDS_REPLACE_DEFAULT, ...customRules]) {
    try {
      out = out.replace(new RegExp(pat, 'gi'), rep);
    } catch {
      // Safe to ignore: user-supplied custom regex rules may have invalid syntax (validated separately by parseWordsReplaceText); skip without breaking hot-path matching.
    }
  }
  return stripResidualEmojis(out).replace(/\s+/g, ' ').trim();
}

const DISCOVERY_BRACKET_NOISE_RE =
  /[\[【][^\]】]*(?:字幕组?|压制|GB|MB|TB|4K|2160|1080|720|HDR|DV|DoVi|Atmos|DDP|高码|国语|双语|中字|简繁|特效|未删减|蓝光|原盘|全集|合集|更新至|完结)[^\]】]*[\]】]/gi;

const DISCOVERY_EXTRA_NOISE_RE =
  /(?<![A-Za-z0-9])(?:DV|DoVi|P[578]|Profile\s*\d|HDR10\+?|HDR|HLG|DDP|DD\+|AAC|ACC|AC3|DTS(?:-?HD)?|TrueHD|Atmos|FLAC|MA|5\.1|7\.1|2\.0|10bit|8bit|HEVC|H\.?265|H\.?264|AVC|x265|x264|WEB-?DL|WEBRip|BluRay|BDRip|REMUX|HQ|NF|AMZN|DSNP|MAX|ATVP|HMAX|60fps|120fps|JAP|JPN|CHS|CHT|BIG5|CHI|ZHO|ENG|KOR|SUB|RAW)(?![A-Za-z0-9])/gi;

const EPISODE_RANGE_ONLY_RE =
  /^(?:第\s*)?(?:EP?|S\d{1,2}E)?\s*\d{1,4}\s*[-~～_至到]\s*(?:(?:EP?|S\d{1,2}E)?\s*\d{1,4}|最新|至今|完结|更新中?)\s*[集话期部卷季]?$/i;

const PURE_NOISE_OR_RANGE_RE =
  /^(?:\d{1,4}|\d{1,4}\s*[-~～_至到\s]\s*(?:\d{1,4}|最新|至今|完结|更新中?)\s*[集话期部卷季]?|(?:EP?|第)\s*\d{1,4}(?:\s*[-~～_至到]\s*(?:(?:EP?)?\d{1,4}|最新|至今|完结))?\s*[集话]?|S\d{1,2}(?:\s*[-~～至到]\s*S?\d{1,2})?|(?:part|disc|cd|vol|volume)\s*\d{1,3}|更新至?\s*\d{1,4}\s*[集话]?|全\s*\d{1,4}\s*[集话]?)$/i;

const AD_PROMO_BRACKET_RE =
  /[【\[（(][^】\]）)]*(?:神秘的哥哥|玩偶哥|点击头像|订阅优质|优质资源|防失联|防走丢|防和谐|公众号|微信号?|扫码|加群|进群|免费领|电报群?|资源群|夸克群|阿里群|115群|q{1,2}\s*频道|tg\s*频道|telegram|频道号?|防迷路)[^】\]）)]*[】\]）)]/gi;

const AD_PROMO_DETECT_RE =
  /(?:点击头像|订阅优质资源|关注公众号|微信公众号|扫码关注|防失联|防走丢|防和谐|防迷路|更多(?:免费|优质)?资源|网盘资源(?:合集|分享)?|免费领取?|玩偶哥哥?|神秘的哥哥们?|q{1,2}\s*频道|tg\s*频道|telegram\s*频道?|电报群|资源群|夸克群|阿里群|115群)/i;

const AD_PROMO_PHRASE_RE =
  /(?:点击头像|订阅优质资源|关注公众号|微信公众号|扫码关注|防失联|防走丢|防和谐|防迷路|更多(?:免费|优质)?资源|网盘资源(?:合集|分享)?|免费领取?|持续更新请?关注|点赞收藏防迷路|资源来自|转存后观看)[^\s./\\【】\[\]()（）]*/gi;

const AD_PROMO_CHANNEL_RE =
  /(?:玩偶哥哥?|神秘的哥哥们?)\s*(?:q{1,2}\s*频道|tg\s*频道|频道|资源|分享)?[:：\-—_\s…]*|(?:q{1,2}\s*频道|tg\s*频道|telegram\s*频道?|电报群?|资源群|夸克群|阿里群|115群)[:：\-—_\s…]*(?:@?[A-Za-z0-9_]+)?/gi;

export function isAdPollutedFileName(raw: string): boolean {
  const s = String(raw || '').trim();
  if (!s) return false;
  return AD_PROMO_DETECT_RE.test(s);
}

export function stripAdPromoSegments(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  // Preserve extension if present so callers inspecting technical tags / extensions never lose it
  const extMatch = s.match(/(\.[A-Za-z0-9]{2,5})$/);
  const hasVideoExt = extMatch ? /\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb|ass|srt|ssa|vtt)$/i.test(extMatch[1]) : false;
  const ext = hasVideoExt && extMatch ? extMatch[1] : '';
  const base = ext ? s.slice(0, -ext.length) : s;

  const cleanedBase = base
    .replace(AD_PROMO_BRACKET_RE, ' ')
    .replace(AD_PROMO_PHRASE_RE, ' ')
    .replace(AD_PROMO_CHANNEL_RE, ' ')
    .replace(/[…]+/g, ' ')
    .replace(/^[\s:：\-—_·•.,|+~～]+/, '')
    .replace(/[\s:：\-—_·•.,|+~～]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanedBase) return '';
  return ext ? `${cleanedBase}${ext}` : cleanedBase;
}

const SEASON_ONLY_FOLDER_RE =
  /^(?:season\s*\d{1,2}|s\d{1,2}(?:\s*[-~～至到]\s*s?\d{1,2})?|第?\s*[0-9一二三四五六七八九十]+\s*[季部篇期卷]|年番\s*\d*|sp\d*|ova\d*|oad\d*|specials?|extras?|特别篇|总集篇|特别编辑版|重制版|人物志|角色志|番外篇?|终章|中章|正片|全集|合集)(?:\s*[+＋&＆/、和与及]\s*(?:season\s*\d{1,2}|s\d{1,2}|第?\s*[0-9一二三四五六七八九十]+\s*[季部篇期卷]|年番\s*\d*|sp\d*|ova\d*|oad\d*|specials?|extras?|特别篇|总集篇|特别编辑版|重制版|人物志|角色志|番外篇?|终章|中章|正片|全集|合集))*$/i;

const MAIN_SERIES_BONUS_NOTE_RE =
  /[（(【\[]?\s*(?:含|附带?|带|外加|\+)\s*[^）)】\]]*(?:终章|中章|特别篇|番外篇?|SP\d*|OVA\d*|OAD\d*|前篇|后篇|总集篇)[^）)】\]]*[）)】\]]?/gi;

export function isNoiseOrEpisodeRangeTitle(raw: string): boolean {
  const adCleaned = isAdPollutedFileName(raw) ? stripAdPromoSegments(raw) : String(raw || '');
  const s = stripResidualEmojis(restoreCensoredEmojis(adCleaned))
    .replace(DISCOVERY_BRACKET_NOISE_RE, ' ')
    .replace(/[【】\[\]()（）]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return true;
  if (EPISODE_RANGE_ONLY_RE.test(s) || PURE_NOISE_OR_RANGE_RE.test(s) || SEASON_ONLY_FOLDER_RE.test(s)) return true;
  const afterQualSpaced = s
    .replace(QUAL_STRIP_RE, ' ')
    .replace(DISCOVERY_EXTRA_NOISE_RE, ' ')
    .replace(MAIN_SERIES_BONUS_NOTE_RE, ' ')
    .replace(/\b(19\d{2}|20\d{2})\b/g, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:GB|MB|TB|G|M)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    !afterQualSpaced ||
    SEASON_ONLY_FOLDER_RE.test(afterQualSpaced) ||
    EPISODE_RANGE_ONLY_RE.test(afterQualSpaced) ||
    PURE_NOISE_OR_RANGE_RE.test(afterQualSpaced)
  ) {
    return true;
  }
  // Pure digits / punctuation / resolution tokens without any real CJK or >=2-letter title word
  const stripped = afterQualSpaced.replace(/[\d._\-~～/+:\s]+/g, '').trim();
  if (!stripped || stripped.length < 2) return true;
  return false;
}

export function cleanTitleForDiscovery(
  rawFolderName: string,
  customRules: Array<[string, string]> = []
): string {
  const sanitizedRaw = String(rawFolderName || '').replace(INVISIBLE_BIDI_RE, '');
  const adCleaned = isAdPollutedFileName(sanitizedRaw) ? stripAdPromoSegments(sanitizedRaw) : sanitizedRaw;
  const replaced = applyWordsReplace(adCleaned || sanitizedRaw, customRules);
  const noExt = replaced.replace(/\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb)$/i, '');
  // Trim trailing scene/fansub metadata tail starting at resolution when followed by codec/source/audio/sub tags
  // (e.g. "ONE PIECE 剧场版13：黄金城（2016）.HD1080P.X264.AAC.Japanese.CHS.Adans" -> "ONE PIECE 剧场版13：黄金城（2016）")
  const techTailMatch = noExt.match(
    /^(.{2,}?)[\s._\-]+(?:hd)?(?:4320p|2160p|1080p|720p|4k|uhd)[\s._\-]+(.*)$/i
  );
  const withoutTechTail =
    techTailMatch &&
    (/[\u4e00-\u9fff]{2,}|[a-z]{4,}/i.test(techTailMatch[1])) &&
    /(?:x26[45]|h\.?26[45]|hevc|avc|aac|dts|bluray|blu-?ray|bdrip|web-?dl|remux|chs|cht|japanese|10bit|ddp)/i.test(
      techTailMatch[2]
    )
      ? techTailMatch[1]
      : noExt;
  const cleaned = withoutTechTail
    .replace(DISCOVERY_BRACKET_NOISE_RE, ' ')
    .replace(MAIN_SERIES_BONUS_NOTE_RE, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:GB|MB|TB)\b/gi, ' ')
    .replace(QUAL_STRIP_RE, ' ')
    .replace(DISCOVERY_EXTRA_NOISE_RE, ' ')
    .replace(/\bSeason\s*\d{1,2}\b/gi, ' ')
    .replace(/\bS\d{1,2}(?:[-~]S?\d{1,2})?(?:E\d{1,4})?\b/gi, ' ')
    .replace(/\b(?:5\.1|7\.1|2\.0)\b/g, ' ')
    .replace(/\b(19\d{2}|20\d{2})\b/g, ' ')
    .replace(/[._\[\]【】()（）]+/g, ' ')
    .replace(/[\-—–]+$/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || stripResidualEmojis(restoreCensoredEmojis(adCleaned || sanitizedRaw)).trim() || sanitizedRaw.trim();
}

export function extractReleaseTags(text: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const [cat, regex] of Object.entries(RELEASE_TAG_PATTERNS)) {
    const found = new Set<string>();
    const matches = text.match(regex) || [];
    for (const m of matches) {
      found.add(m.replace(/\s+/g, '').toUpperCase());
    }
    if (found.size > 0) {
      result[cat] = Array.from(found);
    }
  }
  return result;
}

export function computeQualityRank(tags: Record<string, string[]>): number {
  const flat = Object.values(tags).flat().join(' ');
  return computeUnifiedMatcherRank(parseQualityProfile(flat));
}

export const ANIME_TEXT_HINT_RE =
  /(国漫|动漫版?|动画版?|番剧|年番|3D动画|2D动画|玄幻动画|修仙动画|剧场版动画|日漫|新番|\bOVA\b|\bOAD\b|animation|donghua|anime)/i;

export const LIVE_ACTION_RESOURCE_HINT_RE =
  /(真人版?|电视剧版?|国产剧|大陆剧|内地剧|陆剧|国剧|古装剧|现代剧|都市剧|言情剧|甜宠剧|权谋剧|悬疑剧|仙侠剧|武侠剧|轻喜剧|偶像剧|网剧|剧版|连续剧|短剧|微短剧|竖屏短?剧|TV剧|日剧|韩剧|美剧|英剧|港剧|台剧|泰剧|真人电影|影版|主演|领衔主演|执导|电视剧)/i;

export const SHORT_DRAMA_HINT_RE = /(短剧|微短剧|竖屏短?剧|动态漫|漫剧|有声漫)/i;

export const NON_VIDEO_RESOURCE_HINT_RE =
  /(?:一般コミック|青年コミック|少年コミック|少女コミック|成年コミック|コミック|漫画|漫畫|单行本|單行本|电子书|電子書|轻小说|輕小說|ライトノベル|小说全集|同人志|同人誌|画集|畫集|原画集|设定集|イラスト集|原声带|原聲帶|原声集|无损音乐|サウンドトラック|サントラ|主题曲|主題歌|片头曲|片尾曲|OP\s*[&＆/・+]\s*ED|OPテーマ|EDテーマ|キャラクターソング|キャラソン|广播剧|ドラマCD|字幕包|字幕合集|字体包|字体合集|(?<![A-Za-z0-9])(?:OST|Original\s*Soundtrack|Soundtrack|MangaRoo|Manga|Comic|Comics|Drama\s*CD|Artbook|Fanbook|AVIF|EPUB|MOBI|AZW3|CBZ|CBR|CB7|PDF|DJVU)(?![A-Za-z0-9]))/i;

const STRICT_VIDEO_ENCODE_RE =
  /(?<![A-Za-z0-9])(?:4320p|2160p|1080p|1080i|720p|480p|uhd|hevc|avc|x264|x265|h\.?26[45]|av1|web-?dl|web-?rip|webrip|bd-?rip|bdrip|brrip|remux|bdmv|hdtv(?:rip)?|tvrip|dvdrip|mkv|mp4|avi|m2ts|mov|webm|1920x1080|1280x720|3840x2160)(?![A-Za-z0-9])/i;

const EXPLICIT_VIDEO_FILE_EXT_RE =
  /\.(?:mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|rmvb|iso)(?:\s*$|\s*[\]】)）])/i;

const NON_VIDEO_FILE_EXT_RE =
  /\.(?:flac|alac|wav|ape|mp3|m4a|ogg|opus|dsf|dff|cue|avif|cbz|cbr|cb7|epub|mobi|azw3|pdf|djvu|ass|srt|ssa|vtt|sup|ttf|otf|ttc)(?:\s*$|\s*[\]】)）])/i;

const COMIC_UNCONDITIONAL_RE =
  /(?:一般コミック|青年コミック|少年コミック|少女コミック|成年コミック|コミック|(?<![A-Za-z0-9])(?:MangaRoo|AVIF|CBZ|CBR|CB7)(?![A-Za-z0-9]))/i;

const COMIC_SOFT_RE =
  /(?:漫画|漫畫|单行本|單行本|同人志|同人誌|(?<![A-Za-z0-9])(?:Manga|Comic|Comics|Tankobon|Doujinshi)(?![A-Za-z0-9]))/i;

const BOOK_UNCONDITIONAL_RE =
  /(?:ライトノベル|电子书|電子書|(?<![A-Za-z0-9])(?:EPUB|MOBI|AZW3|DJVU|PDF)(?![A-Za-z0-9]))/i;

const BOOK_SOFT_RE =
  /(?:轻小说|輕小說|小说全集|小說全集|(?<![A-Za-z0-9])(?:Light\s*Novel|E-?Book)(?![A-Za-z0-9]))/i;

const ARTBOOK_RE =
  /(?:画集|畫集|原画集|原畫集|设定集|設定集|イラスト集|公式ガイドブック?|ファンブック|(?<![A-Za-z0-9])(?:Artbook|Fanbook|Illustration\s*Book)(?![A-Za-z0-9]))/i;

const AUDIO_DRAMA_RE =
  /(?:广播剧|廣播劇|ドラマCD|有声书|有聲書|有声小说|有聲小說|(?<![A-Za-z0-9])(?:Drama\s*CD|Radio\s*CD|Audio\s*Drama|Audiobook)(?![A-Za-z0-9]))/i;

const SUBTITLE_FONT_PACK_RE =
  /(?:纯字幕|純字幕|仅字幕|僅字幕|字幕包|字幕合集|外挂字幕包|外掛字幕包|字体包|字體包|字体合集|字體合集|手抄字幕|台词本|台詞本|(?<![A-Za-z0-9])(?:Fonts?\s*Pack|Sub(?:title)?s?\s*Pack|Sub\s*Only|ASS\s*Only|SRT\s*Only)(?![A-Za-z0-9]))/i;

const SUBTITLE_FONT_BRACKET_RE =
  /[\[【]\s*(?:fonts?|字体|字體|纯字幕|純字幕|外挂字幕包?|字幕包|字体包)\s*[\]】]/i;

const MUSIC_RELEASE_MARKER_RE =
  /(?:OP\s*[&＆/・+]\s*ED|OPテーマ|EDテーマ|オープニングテーマ|エンディングテーマ|主題歌|主题曲|片头曲|片尾曲|挿入歌|插曲|キャラクターソング|キャラソン|イメージソング|サウンドトラック|サントラ|原声带|原聲帶|原声集|原聲集|无损音乐|無損音樂|特典CD|音乐集|音樂集|全曲集|(?<![A-Za-z0-9])(?:OST|Original\s*Soundtrack|Soundtrack|Character\s*Song|Image\s*Song|Theme\s*Song|Opening\s*Theme|Ending\s*Theme|OP\s*Single|ED\s*Single|Vocal\s*Album|Music\s*Collection|Hi-?Res)(?![A-Za-z0-9]))/i;

const AUDIO_FORMAT_ONLY_RE =
  /(?<![A-Za-z0-9])(?:FLAC|ALAC|WAV|APE|DSD|DSF|DFF|MP3|M4A|WMA|TAK|TTA|320K(?:bps)?|24bit\/(?:48|96|192)kHz|96kHz|192kHz|FLAC\+CUE|WAV\+CUE)(?![A-Za-z0-9])/i;

const NON_VIDEO_TAG_RE =
  /^(?:漫画|漫畫|コミック|comic|manga|轻小说|电子书|ebook|画集|artbook|音乐|音樂|原声|原声带|ost|soundtrack|广播剧|字幕包|字体包|flac|alac|wav|mp3|avif|cbz|cbr|epub|pdf)$/i;

export interface NonVideoResourceCheck {
  isNonVideo: boolean;
  category?: 'music' | 'comic' | 'book' | 'artbook' | 'audio_drama' | 'subtitle_font';
  reason?: string;
  matchedMarker?: string;
}

/**
 * Detects non-video resources (music/OST/OP&ED/FLAC-only, manga/comics/AVIF/CBZ,
 * light novels/ebooks/PDF, artbooks, drama CDs, subtitle/font packs) while avoiding
 * false positives on legitimate video releases (e.g. music-themed anime titles or
 * BDRip/1080p/HEVC videos that carry a FLAC audio track).
 */
export function detectNonVideoResource(
  note: string,
  opts?: { subTitle?: string; tags?: string[] }
): NonVideoResourceCheck {
  const raw = String(note || '').trim();
  if (!raw) return { isNonVideo: false };

  const hasVideoFileExt = EXPLICIT_VIDEO_FILE_EXT_RE.test(raw);
  if (hasVideoFileExt) {
    return { isNonVideo: false };
  }

  // Strip the subscription's own title before checking keywords so works whose title contains
  // words like "音乐"/"漫画"/"小说" (e.g. "音乐少女", "漫画家与助手") are never falsely blocked.
  let checkText = raw;
  const cleanSubTitle = String(opts?.subTitle || '').trim();
  if (cleanSubTitle.length >= 2) {
    checkText = checkText.split(cleanSubTitle).join(' ');
  }

  const hasVideoSpec = STRICT_VIDEO_ENCODE_RE.test(checkText);

  // 1. Explicit non-video file extension at the tail (e.g. .flac / .avif / .cbz / .epub / .ass)
  const extHit = raw.match(NON_VIDEO_FILE_EXT_RE);
  if (extHit) {
    const extLower = extHit[0].toLowerCase();
    const isComicExt = /\.(?:avif|cbz|cbr|cb7)/.test(extLower);
    const isBookExt = /\.(?:epub|mobi|azw3|pdf|djvu)/.test(extLower);
    const isSubFontExt = /\.(?:ass|srt|ssa|vtt|sup|ttf|otf|ttc)/.test(extLower);
    return {
      isNonVideo: true,
      category: isComicExt ? 'comic' : isBookExt ? 'book' : isSubFontExt ? 'subtitle_font' : 'music',
      matchedMarker: extHit[0].trim(),
      reason: `候选扩展名命中非视频格式（${extHit[0].trim()}）`,
    };
  }

  // 2. Unconditional comic / ebook formats (e.g. [一般コミック], MangaRoo, AVIF, CBZ, EPUB, PDF)
  const comicHard = checkText.match(COMIC_UNCONDITIONAL_RE);
  if (comicHard) {
    return {
      isNonVideo: true,
      category: 'comic',
      matchedMarker: comicHard[0],
      reason: `候选为漫画/图片归档非视频资源（${comicHard[0]}）`,
    };
  }
  const bookHard = checkText.match(BOOK_UNCONDITIONAL_RE);
  if (bookHard) {
    return {
      isNonVideo: true,
      category: 'book',
      matchedMarker: bookHard[0],
      reason: `候选为电子书/轻小说非视频资源（${bookHard[0]}）`,
    };
  }

  // 3. Explicit music release markers (OP&ED / テーマ / 主题曲 / Soundtrack / OST / 无损音乐)
  //    Allowed ONLY when accompanied by strict video specs AND no standalone audio-release tag (e.g. "1080p BDRip 含OST")
  const musicHit = checkText.match(MUSIC_RELEASE_MARKER_RE);
  if (musicHit) {
    const isVideoWithBonusOst =
      hasVideoSpec &&
      /(?:含|附带?|附|\+|＋)\s*(?:OST|原声|特典CD)/i.test(checkText) &&
      !AUDIO_FORMAT_ONLY_RE.test(checkText);
    if (!isVideoWithBonusOst) {
      return {
        isNonVideo: true,
        category: 'music',
        matchedMarker: musicHit[0],
        reason: `候选为音乐/OST/主题曲非视频资源（${musicHit[0]}）`,
      };
    }
  }

  // 4. Audio-drama / Artbook / Subtitle-or-Font packs (when no strict video encode spec)
  const dramaHit = checkText.match(AUDIO_DRAMA_RE);
  if (dramaHit && !hasVideoSpec) {
    return {
      isNonVideo: true,
      category: 'audio_drama',
      matchedMarker: dramaHit[0],
      reason: `候选为广播剧/有声书非视频资源（${dramaHit[0]}）`,
    };
  }

  const artHit = checkText.match(ARTBOOK_RE);
  if (artHit && !hasVideoSpec) {
    return {
      isNonVideo: true,
      category: 'artbook',
      matchedMarker: artHit[0],
      reason: `候选为画集/设定集非视频资源（${artHit[0]}）`,
    };
  }

  const subFontHit = checkText.match(SUBTITLE_FONT_PACK_RE) || checkText.match(SUBTITLE_FONT_BRACKET_RE);
  if (subFontHit && !hasVideoSpec) {
    return {
      isNonVideo: true,
      category: 'subtitle_font',
      matchedMarker: subFontHit[0],
      reason: `候选为纯字幕/字体包非视频资源（${subFontHit[0]}）`,
    };
  }

  // 5. Soft comic / book keywords (漫画 / 单行本 / 轻小说) when no strict video encode spec
  const comicSoft = checkText.match(COMIC_SOFT_RE);
  if (comicSoft && !hasVideoSpec) {
    return {
      isNonVideo: true,
      category: 'comic',
      matchedMarker: comicSoft[0],
      reason: `候选为漫画/单行本非视频资源（${comicSoft[0]}）`,
    };
  }
  const bookSoft = checkText.match(BOOK_SOFT_RE);
  if (bookSoft && !hasVideoSpec) {
    return {
      isNonVideo: true,
      category: 'book',
      matchedMarker: bookSoft[0],
      reason: `候选为轻小说/电子书非视频资源（${bookSoft[0]}）`,
    };
  }

  // 6. Audio-only codec/format markers (FLAC / ALAC / WAV / MP3 / Hi-Res / 320K) when NO video encode spec
  //    (BDRip 1080p HEVC FLAC has hasVideoSpec=true and is safely allowed!)
  const audioOnlyHit = checkText.match(AUDIO_FORMAT_ONLY_RE);
  if (audioOnlyHit && !hasVideoSpec) {
    return {
      isNonVideo: true,
      category: 'music',
      matchedMarker: audioOnlyHit[0],
      reason: `候选仅含无损/音频格式标记且无视频编码特征（${audioOnlyHit[0]}）`,
    };
  }

  // 7. Upstream resource category/tag field fallback when no video encode spec
  if (!hasVideoSpec && Array.isArray(opts?.tags) && opts.tags.length > 0) {
    const badTag = opts.tags.find((t) => NON_VIDEO_TAG_RE.test(String(t || '').trim()));
    if (badTag) {
      return {
        isNonVideo: true,
        category: /漫|comic|manga|avif|cbz|cbr/i.test(badTag)
          ? 'comic'
          : /小说|电子书|ebook|epub|pdf/i.test(badTag)
            ? 'book'
            : /画集|artbook/i.test(badTag)
              ? 'artbook'
              : /字幕|字体/i.test(badTag)
                ? 'subtitle_font'
                : 'music',
        matchedMarker: badTag,
        reason: `候选资源类别标签命中非视频类型（${badTag}）`,
      };
    }
  }

  return { isNonVideo: false };
}

export const MULTI_SEASON_HINT_RE =
  /(第\s*[2-9二三四五六七八九十]\s*[季部]|S0?[2-9]|S1\d|Season\s*[2-9]|年番|全\s*[2-9]\s*季|[12]\s*[-~至到]\s*[2-9]\s*季|全季|多季|全系列|系列合集)/i;

// Matches explicit multi-season BUNDLES ("全6季 / 1-6季 / S01-S06 / Season 1-2 / 全季 / 多季") as opposed to
// single continuation seasons ("S05 / 第六季 / Season 6"), so single-season packs still enforce per-season bounds.
const MULTI_SEASON_BUNDLE_RE =
  /(?:全\s*[2-9]\d?\s*季|(?:第\s*)?[1-9一二三四五六七八九十]\s*[-~–—至到]\s*(?:第\s*)?[2-9一二三四五六七八九十]\d?\s*[季部]|(?<![A-Za-z0-9])S0?\d{1,2}\s*[-~–—至到]\s*S0?\d{1,2}(?!\s*E)|\bSeason\s*\d{1,2}\s*[-~–—至到]\s*(?:Season\s*)?\d{1,2}\b|全季|多季|全系列|系列合集|第一二季|一二季)/i;

const MULTI_SEASON_BUNDLE_STRIP_RE = new RegExp(MULTI_SEASON_BUNDLE_RE.source, 'gi');

const KNOWN_DONGHUA_RE =
  /(凡人修仙传|斗破苍穹|斗罗大陆|完美世界|吞噬星空|遮天|仙逆|神印王座|沧元图|师兄啊师兄|牧神记|剑来|一念永恒|武动乾坤|星辰变|画江湖|不良人|一人之下|狐妖小红娘|雾山五行|灵笼|刺客伍六七|时光代理人|镇魂街|全职高手|魔道祖师|天官赐福|罗小黑|百炼成神|永生|炼气十万年|斩神|大主宰|西行纪|逆天邪神|眷思量|长歌行动画|诛仙动画|成何体统|诡秘之主动画)/i;

const JP_KR_TEXT_RE = /([\u3040-\u30ff\uac00-\ud7af]|日漫|日本动漫|日剧|韩剧|日本电影|韩国电影)/i;
// Strict origin-only hints: NEVER include dubbing/audio/subtitle words like 国语/大陆/双语/粤语/台配
const CN_ORIGIN_HINT_RE =
  /(国漫|国产剧|国产电影|国产动画|华语电影|华语剧|港产片|香港电影|台湾电影|陆剧|港剧|台剧|年番|修仙|仙侠|武侠|玄幻)/i;
const WESTERN_TEXT_HINT_RE =
  /(欧美|美剧|英剧|好莱坞|漫威|蜘蛛侠|复仇者联盟|钢铁侠|美国队长|蝙蝠侠|超人|正义联盟|哈利[·\s]?波特|阿凡达|侏罗纪|变形金刚|速度与激情|碟中谍|星球大战|沙丘|指环王|霍比特人|死侍|毒液|银河护卫队|奇异博士|黑豹|雷神|蚁人|惊奇队长|金刚狼|X战警|疯狂麦克斯|怪奇物语|权力的游戏|黑袍纠察队|最后生还者|\bSpider-?Man\b|\bAvengers\b|\bBatman\b|\bSuperman\b|\bHBO\b|\bNetflix\b|\bApple\s?TV\b|\bMarvel\b|\bDisney\b|\bPixar\b|\bWarner\b|\bSony\s?Pictures\b|\bDC\b)/i;

export function inferSmartRegion(params: {
  region?: MediaRegion;
  title?: string;
  alias?: string;
  note?: string;
  overview?: string;
}): MediaRegion {
  // Never inspect resource filename/note for origin region — filenames contain dubbing/audio tags
  // like "国英双语", "大陆公映国语", "台配", "中字" which describe audio tracks, NOT country of origin.
  const metaText = `${params.title || ''} ${params.alias || ''}`.trim();
  const fullMeta = `${metaText} ${params.overview || ''}`.trim();

  if (params.region && params.region !== '其他') {
    // Guard against stale/hardcoded default '华语' (e.g. from legacy Douban search or fallback default)
    // contradicting an unmistakable Western or JP/KR title (e.g. 蜘蛛侠：崭新之日 / Spider-Man)
    if (
      params.region === '华语' &&
      metaText &&
      !CN_ORIGIN_HINT_RE.test(fullMeta) &&
      !KNOWN_DONGHUA_RE.test(metaText)
    ) {
      if (WESTERN_TEXT_HINT_RE.test(metaText)) return '欧美';
      if (JP_KR_TEXT_RE.test(metaText)) return '日韩';
    }
    return params.region;
  }
  if (!fullMeta) return params.region || '其他';

  if (JP_KR_TEXT_RE.test(metaText)) return '日韩';
  if (KNOWN_DONGHUA_RE.test(metaText) || CN_ORIGIN_HINT_RE.test(metaText)) return '华语';
  if (WESTERN_TEXT_HINT_RE.test(fullMeta)) return '欧美';

  // If alias (typically TMDB original_title) is predominantly Latin script (e.g. "Spider-Man", "Dune"),
  // treat as 欧美 rather than letting localized zh-CN title trigger 华语.
  const aliasText = (params.alias || '').trim();
  if (aliasText) {
    const aliasLatin = (aliasText.match(/[A-Za-z]/g) || []).length;
    const aliasCjk = (aliasText.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
    if (aliasLatin >= 4 && aliasCjk === 0) {
      return '欧美';
    }
  }

  // Fallback checks on overview only for unmistakable genre/origin signals
  if (JP_KR_TEXT_RE.test(params.overview || '')) return '日韩';
  if (CN_ORIGIN_HINT_RE.test(params.overview || '')) return '华语';

  return params.region || '其他';
}

/**
 * Classifies media into Primary Category (电影/剧集/动漫/纪录片)
 * and Secondary Sub-Category (华语电影/欧美电影/国产剧/国产动画/日本动漫/欧美剧/中外纪录片 etc.)
 */
export function classifyMediaCategory(params: {
  mediaType: 'movie' | 'tv';
  genres?: string[];
  region?: MediaRegion;
  categoryDirs?: CategoryDirConfig;
  categoryOverride?: MediaCategory | '';
  title?: string;
  alias?: string;
  note?: string;
  overview?: string;
}): {
  category: MediaCategory;
  categoryFolder: string;
  subCategory: string;
} {
  const genres = params.genres || [];
  const region: MediaRegion = inferSmartRegion({
    region: params.region,
    title: params.title,
    alias: params.alias,
    overview: params.overview,
  });
  const dirs: CategoryDirConfig = params.categoryDirs || {
    movie: '电影',
    tv: '剧集',
    anime: '动漫',
    documentary: '纪录片',
  };

  const titleAliasText = `${params.title || ''} ${params.alias || ''}`.trim();
  const metaText = `${titleAliasText} ${params.overview || ''}`.trim();
  const combinedText = `${metaText} ${params.note || ''}`.trim();
  const hasDoc = genres.some((g) => /纪录|documentary/i.test(g));
  const hasExplicitAnimeGenre = genres.some((g) => /动画|动漫|番剧|国漫|animation|anime/i.test(g));

  // When authoritative TMDB genres are present, never let KNOWN_DONGHUA_RE or candidate note
  // override live-action adaptations sharing the same IP title (e.g., 成何体统 / 凡人修仙传 / 斗破苍穹).
  const hasAnime =
    genres.length > 0
      ? hasExplicitAnimeGenre ||
        (ANIME_TEXT_HINT_RE.test(titleAliasText) && !LIVE_ACTION_RESOURCE_HINT_RE.test(titleAliasText))
      : ANIME_TEXT_HINT_RE.test(combinedText) ||
        (KNOWN_DONGHUA_RE.test(metaText) && !LIVE_ACTION_RESOURCE_HINT_RE.test(combinedText));

  const chosenCategory: MediaCategory =
    params.categoryOverride && ['电影', '剧集', '动漫', '纪录片'].includes(params.categoryOverride)
      ? params.categoryOverride
      : hasDoc
        ? '纪录片'
        : params.mediaType === 'movie'
          ? '电影'
          : hasAnime
            ? '动漫'
            : '剧集';

  if (chosenCategory === '纪录片') {
    return {
      category: '纪录片',
      categoryFolder: dirs.documentary || '纪录片',
      subCategory: region === '华语' ? '华语纪录片' : '海外纪录片',
    };
  }

  if (chosenCategory === '动漫') {
    const subMap: Record<MediaRegion, string> = {
      华语: '国产动画',
      日韩: '日本动漫',
      欧美: '欧美动画',
      其他: '其他动画',
    };
    return {
      category: '动漫',
      categoryFolder: dirs.anime || '动漫',
      subCategory: subMap[region] || '其他动画',
    };
  }

  if (chosenCategory === '电影') {
    if (hasAnime) {
      return {
        category: '电影',
        categoryFolder: dirs.movie || '电影',
        subCategory: '动画电影',
      };
    }
    const subMap: Record<MediaRegion, string> = {
      华语: '华语电影',
      欧美: '欧美电影',
      日韩: '日韩电影',
      其他: '其他电影',
    };
    return {
      category: '电影',
      categoryFolder: dirs.movie || '电影',
      subCategory: subMap[region] || '其他电影',
    };
  }

  const tvSubMap: Record<MediaRegion, string> = {
    华语: '国产剧',
    欧美: '欧美剧',
    日韩: '日韩剧',
    其他: '其他剧集',
  };
  return {
    category: '剧集',
    categoryFolder: dirs.tv || '剧集',
    subCategory: tvSubMap[region] || '其他剧集',
  };
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) {
    return a.includes(b) || b.includes(a) ? 0.85 : 0;
  }
  const bigrams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigrams.get(bg) || 0;
    if (count > 0) {
      bigrams.set(bg, count - 1);
      overlap++;
    }
  }
  return (2 * overlap) / (a.length + b.length - 2);
}

const VIDEO_FILE_EXT_RE = /\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb)$/i;
const RESOLUTION_NUMS = new Set([480, 576, 720, 1080, 1440, 2160, 4320]);

/**
 * Extracts pure numeric episode numbers from bare filenames like:
 * - "01.mkv", "002.mp4", "146.mkv", "1100.mp4"
 * - "[01].mkv", "(12).mp4", "01_4K_60fps.mp4", "01 - 标题.mkv", "剑来 - 05 [1080p].mkv"
 * Carefully avoids confusing resolutions (1080p/2160p/4K), fps (60fps), bit-depth (10bit),
 * codec (H265/x265), or years (1990-2035) with episode numbers.
 */
export function extractBareEpisodeFromFileName(fileName: string, subTitle?: string): string | null {
  const rawBase = String(fileName || '').trim().replace(VIDEO_FILE_EXT_RE, '').trim();
  if (!rawBase) return null;

  // Case 1: The entire raw filename stem is purely digits (e.g. "01", "146", "720", "1100", "12.5")
  // Note: pure "720.mkv" or "1080.mkv" has NO "p" suffix and IS episode 720/1080 in long-running anime like One Piece / Conan.
  const exactPure = rawBase.match(/^[\[\(（【]?\s*(\d{1,4}(?:\.5)?)(?:\s*v\d)?\s*[\]\)）】]?$/i);
  if (exactPure) {
    const num = Math.floor(Number(exactPure[1]));
    if (num >= 1 && num <= 2500 && !(num >= 1950 && num <= 2039)) {
      return exactPure[1];
    }
  }

  // Case 1.5: Standalone bracketed episode number (e.g. "[11]", "【03】", "[11v2]", "[11 END]", "[11.5]", "[第11话]", "[10_99]")
  // Extracted BEFORE stripping brackets so short "[11]" or arc_abs "[10_99]" is never wiped out.
  const bracketMatches = Array.from(rawBase.matchAll(/\[([^\]]{1,24})\]|【([^】]{1,24})】/g));
  const standaloneEpCandidates: Array<{ ep: string; isFirstAtStart: boolean }> = [];
  for (let i = 0; i < bracketMatches.length; i++) {
    const bm = bracketMatches[i];
    const inner = (bm[1] ?? bm[2] ?? '').trim();
    if (!inner) continue;
    // Dual arc_abs episode encoding (e.g. "[10_99]", "[01_90]", "[12_101v2]") -> take absolute episode (right side)
    const arcAbsM = inner.match(
      /^(\d{1,3})_(\d{1,4}(?:\.5)?)(?:\s*v\d)?(?:\s*(?:END|FIN|完|完结|话|話|集))?$/i
    );
    if (arcAbsM) {
      const leftNum = Math.floor(Number(arcAbsM[1]));
      const rightStr = arcAbsM[2];
      const rightNum = Math.floor(Number(rightStr));
      if (
        Number.isFinite(leftNum) &&
        Number.isFinite(rightNum) &&
        leftNum >= 1 &&
        leftNum <= 500 &&
        rightNum >= leftNum &&
        rightNum <= 2500 &&
        !RESOLUTION_NUMS.has(leftNum) &&
        !RESOLUTION_NUMS.has(rightNum) &&
        !(leftNum >= 1950 && leftNum <= 2039) &&
        !(rightNum >= 1950 && rightNum <= 2039)
      ) {
        standaloneEpCandidates.push({
          ep: rightStr,
          isFirstAtStart: i === 0 && (bm.index ?? 0) === 0,
        });
        continue;
      }
    }
    const epM = inner.match(
      /^(?:第\s*)?(?:EP?\s*)?(\d{1,4}(?:\.5)?)(?:\s*v\d)?(?:\s*(?:END|FIN|完|完结|话|話|集))?$/i
    );
    if (!epM) continue;
    const epStr = epM[1];
    const num = Math.floor(Number(epStr));
    if (!Number.isFinite(num) || num < 1 || num > 2500) continue;
    if (RESOLUTION_NUMS.has(num) || (num >= 1950 && num <= 2039)) continue;
    standaloneEpCandidates.push({
      ep: epStr,
      isFirstAtStart: i === 0 && (bm.index ?? 0) === 0,
    });
  }
  if (standaloneEpCandidates.length > 0) {
    const afterStart = standaloneEpCandidates.filter((c) => !c.isFirstAtStart);
    const chosen = afterStart.length > 0 ? afterStart[afterStart.length - 1] : standaloneEpCandidates[0];
    return chosen.ep;
  }

  // Case 2: Strip bracketed tags (including long technical brackets >32 chars like "[WebRip 1080p HEVC-10bit AAC ASSx2]"),
  // technical round-paren blocks, dates, audio channels, bitrates, season markers, quality/codec/fps/audio/year tags.
  const stripped = rawBase
    .replace(/\[[^\]]{1,120}\]|【[^】]{1,120}】/g, ' ')
    .replace(/[（(][^）)]{2,120}[）)]/g, (m) =>
      /(?:1080|720|2160|4k|8k|hevc|avc|x26[45]|h\.?26[45]|10bit|8bit|aac|flac|web-?dl|webrip|bdrip|baha|bilibili|chs|cht|gb|big5|简|繁|内封|内嵌|双语|mkv|mp4|1920x1080|1280x720)/i.test(
        m
      )
        ? ' '
        : m
    )
    .replace(/(?:^|[^\d])(?:19|20)\d{2}[-._/]\d{1,2}[-._/]\d{1,2}(?!\d)/g, ' ')
    .replace(/(?:^|[\s._\-\[\(（【])(?:2\.[01]|5\.1|7\.1)(?=$|[\s._\-\]\)）】])/g, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:kbps|mbps|kb|mb|gb)\b/gi, ' ')
    .replace(SEASON_SEGMENT_STRIP_RE, ' ')
    .replace(QUAL_STRIP_RE, ' ')
    .replace(/\b(?:h|x)\.?\s*26[45]\b/gi, ' ')
    .replace(/\b\d{1,3}\s*(?:fps|帧|bit|声道|ch)\b/gi, ' ')
    .replace(/\b(?:aac|ddp|ac3|dts|flac)\s*\d(?:\.\d)?\b/gi, ' ')
    .replace(/\b(19\d{2}|20\d{2})\b/g, ' ')
    .replace(/(\d{1,4}(?:\.5)?)v[2-9]\b/gi, '$1')
    .replace(/\bv\d\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!stripped) return null;

  // Remaining string is just a number (e.g. "01_4K_60fps" -> "01", "012 - HEVC" -> "012")
  const strippedPure = stripped.match(/^[\s._\-–—\[\(（【]*(\d{1,4}(?:\.5)?)[\s._\-–—\]\)）】]*$/);
  if (strippedPure) {
    const num = Math.floor(Number(strippedPure[1]));
    if (num >= 1 && num <= 2500 && !RESOLUTION_NUMS.has(num) && !(num >= 1950 && num <= 2039)) {
      return strippedPure[1];
    }
  }

  // Unbracketed arc_abs episode encoding (e.g. "狐妖小红娘 10_99 1080p.mp4", "10_99.mp4", "狐妖小红娘_10_99.mp4")
  const bareArcAbsMatch = stripped.match(
    /(?:^|[\s._\[\(（【])(\d{1,3})_(\d{1,4}(?:\.5)?)(?:\s*v\d)?(?=$|[\s._\]\)）】]|END|FIN|完)/i
  );
  if (bareArcAbsMatch) {
    const leftNum = Math.floor(Number(bareArcAbsMatch[1]));
    const rightStr = bareArcAbsMatch[2];
    const rightNum = Math.floor(Number(rightStr));
    if (
      Number.isFinite(leftNum) &&
      Number.isFinite(rightNum) &&
      leftNum >= 1 &&
      leftNum <= 500 &&
      rightNum >= leftNum &&
      rightNum <= 2500 &&
      !RESOLUTION_NUMS.has(leftNum) &&
      !RESOLUTION_NUMS.has(rightNum) &&
      !(leftNum >= 1950 && leftNum <= 2039) &&
      !(rightNum >= 1950 && rightNum <= 2039)
    ) {
      return rightStr;
    }
  }

  // Dash-separated episode number (handles "Show - 11", "Show - 11v2", "Show - 11 END", "Show - 11 Episode Title")
  const dashEpMatch = stripped.match(
    /(?:^|[\s._])[-–—]\s*(\d{1,4}(?:\.5)?)(?:\s*v\d)?(?=$|[\s._\[\(（【]|END|FIN|完)/i
  );
  if (dashEpMatch) {
    const num = Math.floor(Number(dashEpMatch[1]));
    if (num >= 1 && num <= 2500 && !RESOLUTION_NUMS.has(num) && !(num >= 1950 && num <= 2039)) {
      return dashEpMatch[1];
    }
  }

  // Leading bare episode number followed by title separator: "01 - 第一回" / "012_初入江湖"
  const leadingMatch = stripped.match(/^[\[\(（【]?\s*(\d{1,4}(?:\.5)?)\s*[\]\)）】]?(?:\s*[-–—_.]\s*|\s+)(?!\d{3,4}[pP])/);
  if (leadingMatch) {
    const num = Math.floor(Number(leadingMatch[1]));
    if (num >= 1 && num <= 2500 && !RESOLUTION_NUMS.has(num) && !(num >= 1950 && num <= 2039)) {
      return leadingMatch[1];
    }
  }

  // Trailing separated number: "剑来 - 05", "海贼王 1100", "吞噬星空_146", "Show 11 END"
  const trailingMatch = stripped.match(/(?:^|[\s._\-–—\[\(（【])(\d{1,4}(?:\.5)?)(?:[\]\)）】]|\s*(?:END|FIN|完结|完))?$/i);
  if (trailingMatch) {
    const num = Math.floor(Number(trailingMatch[1]));
    if (num >= 1 && num <= 2500 && !RESOLUTION_NUMS.has(num) && !(num >= 1950 && num <= 2039)) {
      return trailingMatch[1];
    }
  }

  // Trailing CJK-glued episode number: "完美世界剧场版01.2160p.mp4" -> "01", "剑来05.mp4" -> "05".
  // Require 2-4 digits (including zero-padded 01-09) directly after a CJK char so single-digit sequel
  // titles like "复仇者联盟4" are never misread as episodes.
  const strippedNoTrailPunct = stripped.replace(/[\s._\-–—]+$/g, '');
  const cjkGluedMatch =
    strippedNoTrailPunct.match(/[\u4e00-\u9fff](0\d|\d{2,4})(?:\s*(?:END|FIN|完结|完))?$/i) ||
    rawBase.match(
      /[\u4e00-\u9fff](0\d|\d{2,3})(?=[._\s\-]+(?:8k|4k|2k|4320p|2160p|1440p|1080p|720p|480p|uhd|hdr|hevc|avc|h\.?26[45]|x26[45]|web-?dl|webrip|bluray|bdrip|remux))/i
    );
  if (cjkGluedMatch) {
    const epStr = cjkGluedMatch[1];
    const num = Math.floor(Number(epStr));
    const subTitleEndsWithSameNum = Boolean(subTitle && normalizeText(subTitle).endsWith(epStr));
    if (
      !subTitleEndsWithSameNum &&
      num >= 1 &&
      num <= 2500 &&
      !RESOLUTION_NUMS.has(num) &&
      !(num >= 1950 && num <= 2039)
    ) {
      return epStr;
    }
  }

  return null;
}

/**
 * Converts an absolute episode number (e.g. One Piece E1100 / Donghua E146) into the
 * matching TMDB Season + Episode using the show's cached TMDB season episode counts.
 * Only activates when:
 * - No explicit season was stated in filename/folder
 * - TMDB has >= 2 regular seasons (season_number >= 1)
 * - Absolute episode exceeds Season 1's episode count
 */
export function mapAbsoluteEpisodeToTmdbSeason(
  episodeStr: string,
  seasonMap?: TmdbSeasonInfo[]
): { season: number; episode: string; mappedFromAbsolute: number } | null {
  if (!seasonMap || seasonMap.length < 2) return null;
  const regularSeasons = seasonMap
    .filter((s) => s.season_number >= 1 && s.episode_count > 0)
    .sort((a, b) => a.season_number - b.season_number);
  if (regularSeasons.length < 2) return null;

  const hasHalf = episodeStr.endsWith('.5');
  const absInt = Math.floor(Number(episodeStr));
  if (!Number.isFinite(absInt) || absInt <= regularSeasons[0].episode_count) {
    return null;
  }

  const totalRegularEps = regularSeasons.reduce((sum, s) => sum + s.episode_count, 0);
  // Allow only a modest ongoing-series lag margin past TMDB total (e.g. weekly new episodes not yet on TMDB),
  // NEVER blindly remap wildly out-of-range foreign episodes (like E1050 inside a 200-ep show) into the last season!
  const lastSeasonEpCount = regularSeasons[regularSeasons.length - 1].episode_count;
  const maxOngoingGrace = computeOngoingEpisodeGrace({
    isEnded: false,
    seasonEpCount: lastSeasonEpCount,
    totalRegularEps,
  });
  if (absInt > totalRegularEps + maxOngoingGrace) {
    return null;
  }

  let offset = 0;
  for (let i = 0; i < regularSeasons.length; i++) {
    const s = regularSeasons[i];
    if (absInt <= offset + s.episode_count) {
      const epInSeason = absInt - offset;
      return {
        season: s.season_number,
        episode: hasHalf ? `${epInSeason}.5` : String(epInSeason),
        mappedFromAbsolute: absInt,
      };
    }
    offset += s.episode_count;
  }

  // Ongoing latest season within grace: episode slightly exceeds TMDB count -> place in final season
  const last = regularSeasons[regularSeasons.length - 1];
  const prevOffset = offset - last.episode_count;
  const epInLast = Math.max(1, absInt - prevOffset);
  return {
    season: last.season_number,
    episode: hasHalf ? `${epInLast}.5` : String(epInLast),
    mappedFromAbsolute: absInt,
  };
}

/**
 * Detects when an explicitly tagged season+episode (e.g. "S01E110" or "Season 01 / E110" or "S02E80")
 * actually carries an absolute episode number that overflows TMDB's season episode count.
 * - Requires >= 2 regular seasons on TMDB.
 * - Rejects wildly out-of-range episodes beyond TMDB total + ongoing grace so foreign files
 *   (e.g. E1050 inside a 200-ep show) are caught as out-of-range errors instead of renamed.
 * - For Season 1: any episode > S1.episode_count (within total + grace) is absolute overflow.
 * - For Season >= 2: only triggers when episode > currentSeason.episode_count AND episode > cumulative
 *   previous-season offset (proving it is an absolute number, never a slightly stale ongoing season count).
 */
export function shouldRemapExplicitSeasonAsAbsolute(
  season: number,
  episodeStr: string,
  seasonMap?: TmdbSeasonInfo[]
): boolean {
  if (!seasonMap || seasonMap.length < 2 || season < 1) return false;
  const regularSeasons = seasonMap
    .filter((s) => s.season_number >= 1 && s.episode_count > 0)
    .sort((a, b) => a.season_number - b.season_number);
  if (regularSeasons.length < 2) return false;

  const epInt = Math.floor(Number(episodeStr));
  if (!Number.isFinite(epInt) || epInt <= 0) return false;

  const totalRegularEps = regularSeasons.reduce((sum, s) => sum + s.episode_count, 0);
  const lastSeasonEpCount = regularSeasons[regularSeasons.length - 1].episode_count;
  const maxOngoingGrace = computeOngoingEpisodeGrace({
    isEnded: false,
    seasonEpCount: lastSeasonEpCount,
    totalRegularEps,
  });
  if (epInt > totalRegularEps + maxOngoingGrace) {
    return false;
  }

  if (season === regularSeasons[0].season_number) {
    return epInt > regularSeasons[0].episode_count;
  }

  let prevOffset = 0;
  for (const s of regularSeasons) {
    if (s.season_number === season) {
      return epInt > s.episode_count && epInt > prevOffset;
    }
    prevOffset += s.episode_count;
  }
  return false;
}

export function extractExplicitSingleSeasonFromText(raw: string): number | null {
  const s = String(raw || '').replace(MULTI_SEASON_BUNDLE_STRIP_RE, ' ');
  const sMatch =
    s.match(/S(\d{1,2})\s*E\d/i) ||
    s.match(/\bS(\d{1,2})\b/i) ||
    s.match(/\bSeason\s*(\d{1,2})\b/i) ||
    s.match(/第\s*([0-9一二三四五六七八九十]+)\s*[季部]/) ||
    s.match(/(?<![\dA-Za-z])(\d{1,2})\s*季/);
  if (sMatch) {
    const parsedSeason = parseChineseOrArabicSeason(sMatch[1]);
    if (parsedSeason !== null) return parsedSeason;
  }
  const nf = s.match(/年番\s*(\d+)/);
  if (nf) {
    return parseInt(nf[1], 10) || 1;
  }
  return null;
}

export function parseSeasonAndEpisode(
  note: string,
  mediaType: 'movie' | 'tv',
  options?: { fileNameOnly?: string; seasonMap?: TmdbSeasonInfo[]; subTitle?: string }
): {
  season: number;
  episode: string | null;
  isSpecial: boolean;
  hasExplicitSeason: boolean;
  mappedFromAbsolute?: number;
} {
  // Standalone movies (TMDB /movie/{id}) NEVER belong in Season 00 / Specials and NEVER receive SxxExx suffixes.
  if (mediaType === 'movie') {
    return { season: 0, episode: null, isSpecial: false, hasExplicitSeason: false };
  }

  let season = 1;
  let hasExplicitSeason = false;
  // Strip multi-season bundle ranges (e.g. "第1-2季", "1-2季", "S01-S02", "全2季") before matching
  // single-season markers so parent folder labels like "第1-2季.合集" are never misread as Season 2.
  const parsedNoteSeason = extractExplicitSingleSeasonFromText(note);
  if (parsedNoteSeason !== null) {
    season = parsedNoteSeason;
    hasExplicitSeason = true;
  }

  let episode: string | null = null;
  const seMatch = note.match(/(?<![A-Za-z0-9])S(\d{1,2})\s*E(\d{1,6}(?:\.5)?)(?!\d)/i);
  if (seMatch) {
    season = parseInt(seMatch[1], 10);
    episode = seMatch[2];
    hasExplicitSeason = true;
  } else {
    // Strip explicit season segments & multi-season bundle ranges FIRST so "第2季 / 第1-2季 / Season 2 / 2季"
    // can NEVER be misread as an episode number.
    const noteWithoutMultiSeason = note.replace(MULTI_SEASON_BUNDLE_STRIP_RE, ' ');
    const noteWithoutSeason = noteWithoutMultiSeason.replace(SEASON_SEGMENT_STRIP_RE, ' ');
    const stripPackEpPhrases = (rawText: string) =>
      String(rawText || '')
        .replace(/(?:全|共|更新至?|更至|连载至?)\s*第?\s*\d{1,5}\s*[集话話期回]/gi, ' ')
        .replace(/\d{1,5}\s*[-~–—至到]\s*\d{1,5}\s*[集话話期回]/gi, ' ');
    const bareJiSource = options?.fileNameOnly
      ? stripPackEpPhrases(options.fileNameOnly.replace(SEASON_SEGMENT_STRIP_RE, ' '))
      : stripPackEpPhrases(noteWithoutSeason);
    const eMatch =
      noteWithoutSeason.match(/(?<![A-Za-z0-9])EP?\s*(\d{1,6}(?:\.5)?)(?![A-Za-z0-9])/i) ||
      noteWithoutSeason.match(/第\s*(\d{1,6}(?:\.5)?)\s*[集话話期回]/) ||
      noteWithoutSeason.match(/(?<![A-Za-z0-9])SP\s*(\d{1,2})(?![A-Za-z0-9])/i) ||
      // Omitted "集" after explicit season marker, e.g. "第九季第11第陈桥兵变", "第九季第11 陈桥兵变", "第9季第11"
      noteWithoutMultiSeason.match(
        /第\s*[0-9一二三四五六七八九十]+\s*季[\s._\-]*第\s*(\d{1,4}(?:\.5)?)(?![\d\-~～至到季部卷年月日天弹次名个位代届层页帧秒分时周pPkKmMgGbB])/i
      ) ||
      // Omitted "第" before "集/话/話", e.g. "[嘀哩嘀哩]武神主宰_308集无水印高清下载.mp4" (pack/range phrases stripped above)
      bareJiSource.match(/(?<![\d全共至到\-~–—])(\d{1,4}(?:\.5)?)\s*[集话話](?![\d\-~–—至到])/);
    if (eMatch) {
      const candInt = Math.floor(Number(eMatch[1]));
      if (!(candInt >= 1950 && candInt <= 2039)) {
        episode = eMatch[1];
      }
    }
  }

  // Strip the show's own title before testing special keywords so a TV show titled e.g.
  // "进击的巨人 终章", "权力的游戏前传", or "完美世界剧场版 火之灰烬" does not send its own regular episodes to Season 00.
  let specialCheckText = String(note || '');
  const cleanSubTitle = String(options?.subTitle || '').trim();
  if (cleanSubTitle.length >= 2) {
    specialCheckText = specialCheckText.split(cleanSubTitle).join(' ');
    for (const kw of ['剧场版', '中章', '终章', '前传', '特别篇', '番外篇', '番外']) {
      if (cleanSubTitle.includes(kw)) {
        specialCheckText = specialCheckText.split(kw).join(' ');
      }
    }
  }

  const hasExplicitRegularSE = Boolean(seMatch && season >= 1 && !String(episode || '').endsWith('.5'));
  const hasExplicitSeasonZero = hasExplicitSeason && season === 0;
  const hasHalfEpisode = Boolean(episode && episode.endsWith('.5'));
  const hitStrongSpecial = SPECIAL_STRONG_RE.test(specialCheckText);
  const hitSoftSpecial = SPECIAL_SOFT_RE.test(specialCheckText);
  const hitPreviewSpecial = PREVIEW_SPECIAL_RE.test(specialCheckText);

  let isSpecial =
    hasExplicitSeasonZero ||
    hasHalfEpisode ||
    (hitPreviewSpecial && !hasExplicitRegularSE) ||
    (hitStrongSpecial && !hasExplicitRegularSE) ||
    (hitSoftSpecial && !hasExplicitSeason && !hasExplicitRegularSE);

  // Fallback for pure numeric / bracketed / dash-separated / arc_abs / CJK-glued filenames (e.g. "01.mkv", "[11][1080p].mp4", "[10_99].mp4", "完美世界剧场版01.2160p.mp4")
  let fromBareFallback = false;
  if (!episode && !isSpecial) {
    const candidateName = options?.fileNameOnly || note.split(/[\\/]/).pop() || note;
    const bareEp = extractBareEpisodeFromFileName(candidateName, cleanSubTitle);
    if (bareEp) {
      episode = bareEp;
      fromBareFallback = true;
      if (bareEp.endsWith('.5')) {
        isSpecial = true;
      }
    }
  }

  // Linear arc-to-absolute offset mapping from parent folder range like "[1_90-12_101]":
  // When a parent folder declares "[1_90-12_101]" (arc ep 1..12 = absolute ep 90..101, constant offset +89)
  // and a child file only carries bare arc episode "01.mp4" (within 1..12, without SxxEyy or arc_abs tag),
  // translate it to absolute episode "90" before TMDB multi-season mapping.
  if (!isSpecial && episode && !seMatch && fromBareFallback && options?.fileNameOnly) {
    const fnIdx = note.lastIndexOf(options.fileNameOnly);
    const parentPart = fnIdx > 0 ? note.slice(0, fnIdx) : '';
    const arcRangeM = parentPart.match(
      /[\[\【]?\s*(\d{1,3})_(\d{1,4})\s*[-~–—至到]\s*(\d{1,3})_(\d{1,4})\s*[\]\】]?/
    );
    if (arcRangeM) {
      const arcStart = parseInt(arcRangeM[1], 10);
      const absStart = parseInt(arcRangeM[2], 10);
      const arcEnd = parseInt(arcRangeM[3], 10);
      const absEnd = parseInt(arcRangeM[4], 10);
      const offset = absStart - arcStart;
      const hasHalf = episode.endsWith('.5');
      const epInt = Math.floor(Number(episode));
      if (
        Number.isFinite(arcStart) &&
        Number.isFinite(absStart) &&
        Number.isFinite(arcEnd) &&
        Number.isFinite(absEnd) &&
        arcEnd > arcStart &&
        offset > 0 &&
        absEnd - arcEnd === offset &&
        epInt >= arcStart &&
        epInt <= arcEnd
      ) {
        episode = hasHalf ? `${epInt + offset}.5` : String(epInt + offset);
      }
    }
  }

  // Single-season parent-directory fallback:
  // When the subscription only has 1 regular season (or no season_map) AND the file itself carries
  // an absolute episode number with NO explicit season tag (e.g. "宗门里除了我都是卧底.E78.mp4"),
  // do NOT force S02+ solely from a parent folder's season hint (e.g. "第1-2季.合集" / "第2季").
  // Explicit season tags on the filename itself (e.g. "S02E78.mp4") are NEVER relaxed and still trigger guards.
  if (!isSpecial && episode && season > 1) {
    const regularSeasons = (options?.seasonMap || []).filter(
      (s) => s.season_number >= 1 && s.episode_count > 0
    );
    const isSingleSeasonSub = regularSeasons.length <= 1;
    if (isSingleSeasonSub) {
      const fileNameSegment =
        options?.fileNameOnly || (/[\\/]/.test(note) ? note.split(/[\\/]/).pop() || '' : '');
      const fileHasExplicitSeason = fileNameSegment
        ? extractExplicitSingleSeasonFromText(fileNameSegment) !== null
        : false;
      if (fileNameSegment && !fileHasExplicitSeason) {
        season = 1;
        hasExplicitSeason = false;
      }
    }
  }

  let mappedFromAbsolute: number | undefined;
  const shouldMapAbsolute =
    !isSpecial &&
    Boolean(episode) &&
    Boolean(options?.seasonMap?.length) &&
    (!hasExplicitSeason || shouldRemapExplicitSeasonAsAbsolute(season, episode!, options?.seasonMap));

  if (shouldMapAbsolute && episode && options?.seasonMap?.length) {
    const mapped = mapAbsoluteEpisodeToTmdbSeason(episode, options.seasonMap);
    if (mapped) {
      season = mapped.season;
      episode = mapped.episode;
      mappedFromAbsolute = mapped.mappedFromAbsolute;
    }
  }

  if (isSpecial) {
    season = 0;
    if (!episode) episode = '01';
  }

  return { season, episode, isSpecial, hasExplicitSeason, mappedFromAbsolute };
}

/**
 * Re-exported from `src/lib/subscriptionAnomaly.ts` so candidate screening, per-file pre-ingest
 * safety, library rectification, and UI overflow detection share one identical grace formula.
 */

export interface SeriesEpisodeBoundsResult {
  outOfRange: boolean;
  kind?:
    | 'season_exceeded'
    | 'earlier_season_overflow'
    | 'last_season_overflow'
    | 'unindexed_next_season_overflow'
    | 'total_overflow';
  limit?: number;
  seasonEpCount?: number;
  totalRegularEps: number;
  reason?: string;
}

/**
 * Evaluates whether a parsed TV season/episode exceeds the series' known TMDB bounds.
 * Zero grace across the board (`computeOngoingEpisodeGrace() === 0`):
 * - Ended / Canceled / bound Episode Group / un-enriched status: strict TMDB `episode_count` / `totalEps` (+0).
 * - Ongoing (`Returning Series` / `In Production` / `Planned`) without Episode Group:
 *   strict TMDB actually-aired counts (`season_map[].aired_episode_count` / `airedEps`), falling back
 *   to planned counts (+0) only when aired data has not been fetched yet.
 * - Unindexed next season (`maxSeasonNum + 1`) is only allowed when `effectiveTotalEps > totalFromMap`,
 *   strictly capped at the implied delta (`effectiveTotalEps - totalFromMap`).
 */
export function evaluateSeriesEpisodeBounds(
  season: number,
  episodeStr: string | null | undefined,
  seasonMap?: TmdbSeasonInfo[],
  totalEpsHint?: number,
  tmdbStatus?: string,
  options?: { airedEps?: number; hasEpisodeGroup?: boolean }
): SeriesEpisodeBoundsResult {
  if (season === 0) return { outOfRange: false, totalRegularEps: 0 };
  const epInt = parseInt(String(episodeStr || '').replace(/\.5$/, ''), 10);
  if (!Number.isFinite(epInt) || epInt <= 0) return { outOfRange: false, totalRegularEps: 0 };

  const eff = resolveEffectiveSeriesBounds({
    seasonMap,
    totalEps: totalEpsHint,
    airedEps: options?.airedEps,
    tmdbStatus,
    hasEpisodeGroup: options?.hasEpisodeGroup,
  });
  const regularSeasons = eff.regularSeasons;
  const totalFromMap = eff.plannedFromMap;
  const hintTotal = Math.max(0, Number(totalEpsHint || 0));
  const plannedTotalEps = eff.plannedTotalEps;
  const effectiveTotalEps = eff.effectiveTotalEps;
  if (!eff.usedAiredCap && effectiveTotalEps <= 0) {
    return { outOfRange: false, totalRegularEps: 0 };
  }

  const isEnded = /^(ended|canceled|cancelled)$/i.test(String(tmdbStatus || '').trim());
  const maxSeasonNum =
    regularSeasons.length > 0 ? regularSeasons[regularSeasons.length - 1].season_number : 1;
  const epTag = `S${String(season).padStart(2, '0')}E${String(epInt).padStart(2, '0')}`;

  // 1. Season number upper bound check
  if (regularSeasons.length > 0) {
    const impliedNextSeasonEps =
      !isEnded && effectiveTotalEps > totalFromMap ? effectiveTotalEps - totalFromMap : 0;
    const allowImpliedNextSeason = season === maxSeasonNum + 1 && impliedNextSeasonEps > 0;
    if (season > maxSeasonNum && !allowImpliedNextSeason) {
      return {
        outOfRange: true,
        kind: 'season_exceeded',
        totalRegularEps: effectiveTotalEps,
        reason: eff.usedAiredCap
          ? `季号 ${epTag} 超出 TMDB 已知分季范围（共 ${maxSeasonNum} 季 / 已上线 ${effectiveTotalEps} 集，计划 ${plannedTotalEps} 集）`
          : `季号 ${epTag} 超出 TMDB 已知分季范围（共 ${maxSeasonNum} 季 / ${effectiveTotalEps} 集）`,
      };
    }

    // 2. Per-season episode upper bound check (zero grace; ongoing uses TMDB aired_episode_count when known)
    const seasonEntry = regularSeasons.find((s) => s.season_number === season);
    if (seasonEntry) {
      const isLastSeason = season === maxSeasonNum;
      const seasonCap = eff.seasonCaps.get(season) ?? seasonEntry.episode_count;
      const lastSeasonGrace = isLastSeason
        ? computeOngoingEpisodeGrace({
            isEnded,
            seasonEpCount: seasonCap,
            totalRegularEps: effectiveTotalEps,
          })
        : 0;
      const limit = seasonCap + lastSeasonGrace;
      if (epInt > limit) {
        const reason =
          eff.usedAiredCap && seasonCap === 0
            ? `第 ${season} 季尚未开播（TMDB 已上线 0 集 / 计划 ${seasonEntry.episode_count} 集），集号 ${epTag} 超出已上线范围`
            : eff.usedAiredCap && seasonCap < seasonEntry.episode_count
              ? `集号 ${epTag} 超出第 ${season} 季 TMDB 已上线集数上限（已上线 ${seasonCap} 集 / 计划 ${seasonEntry.episode_count} 集）`
              : `集号 ${epTag} 超出第 ${season} 季单季上限（TMDB 第 ${season} 季共 ${seasonCap} 集）`;
        return {
          outOfRange: true,
          kind: isLastSeason ? 'last_season_overflow' : 'earlier_season_overflow',
          limit,
          seasonEpCount: seasonCap,
          totalRegularEps: effectiveTotalEps,
          reason,
        };
      }
    } else if (allowImpliedNextSeason) {
      // Stale season_map lagging behind TMDB total_eps (e.g. 5-season map=190 while TMDB total=214 -> 24 implied eps):
      // cap strictly at impliedNextSeasonEps (+0 grace).
      const nextSeasonCap =
        impliedNextSeasonEps +
        computeOngoingEpisodeGrace({
          isEnded: false,
          seasonEpCount: impliedNextSeasonEps,
          totalRegularEps: effectiveTotalEps,
        });
      if (epInt > nextSeasonCap) {
        return {
          outOfRange: true,
          kind: 'unindexed_next_season_overflow',
          limit: nextSeasonCap,
          totalRegularEps: effectiveTotalEps,
          reason: `第 ${season} 季未在分季表中收录，集号 ${epTag} 超出推算单季上限（${nextSeasonCap} 集）`,
        };
      }
    }
  }

  // 3. Total cumulative episode upper bound check (zero grace; ongoing uses aired total when known)
  const totalAllowance = computeOngoingEpisodeGrace({
    isEnded,
    totalRegularEps: effectiveTotalEps,
  });
  const totalLimit = effectiveTotalEps + totalAllowance;
  if (epInt > totalLimit || (effectiveTotalEps > 0 && epInt >= 500 && epInt > effectiveTotalEps * 1.5)) {
    const reason =
      eff.usedAiredCap && effectiveTotalEps === 0
        ? `该剧尚未开播（TMDB 已上线 0 集 / 计划 ${plannedTotalEps} 集），集号 ${epTag} 超出已上线范围`
        : eff.usedAiredCap && effectiveTotalEps < plannedTotalEps
          ? `集号 ${epTag} 超出订阅 TMDB 实际已上线总集数上限（已上线 ${effectiveTotalEps} 集 / 计划 ${plannedTotalEps} 集）`
          : `集号 ${epTag} 超出订阅已知总集数上限（共 ${effectiveTotalEps} 集）`;
    return {
      outOfRange: true,
      kind: 'total_overflow',
      limit: totalLimit,
      totalRegularEps: effectiveTotalEps,
      reason,
    };
  }

  return { outOfRange: false, totalRegularEps: effectiveTotalEps };
}

/**
 * Pre-ingest safety guard: returns true when a TV file's parsed season/episode exceeds
 * the series' known TMDB season/total episode count (aligned with `rectifyCore.ts`),
 * preventing mis-bundled or mis-numbered videos from entering the media library.
 */
export function isWildlyOutOfRangeEpisodeForSeries(
  season: number,
  episodeStr: string | null | undefined,
  seasonMap?: TmdbSeasonInfo[],
  totalEpsHint?: number,
  tmdbStatus?: string,
  options?: { airedEps?: number; hasEpisodeGroup?: boolean }
): boolean {
  return evaluateSeriesEpisodeBounds(season, episodeStr, seasonMap, totalEpsHint, tmdbStatus, options).outOfRange;
}

export interface BatchSeasonOverflowEntry {
  key: string;
  season: number;
  episode: string | null;
  isSpecial: boolean;
  mediaType: 'movie' | 'tv';
  seasonMap?: TmdbSeasonInfo[];
  totalEps?: number;
  airedEps?: number;
  tmdbStatus?: string;
  hasEpisodeGroup?: boolean;
}

/**
 * Inspects a batch of parsed TV files grouped by `(sub, season)` key to detect when an entire
 * season folder is systematically mis-numbered against TMDB (e.g. a 38-ep Part 6 batch labeled S06
 * when TMDB S06 is 24 eps or unindexed in a 5-season map with total=214).
 *
 * Returns `Map<key, reason>` ONLY for systematically overflowing season batches:
 * - Never triggers on 1-3 stray files or wildly foreign outliers (e.g. E1050) — those are blocked individually.
 * - Never triggers on minor 1-ep extras (e.g. S05E01..E38 + S05E39) — only S05E39 is blocked individually.
 */
export function detectOverflowingSeasonBatches(entries: BatchSeasonOverflowEntry[]): Map<string, string> {
  const result = new Map<string, string>();
  const groups = new Map<
    string,
    {
      season: number;
      seasonMap?: TmdbSeasonInfo[];
      totalEps?: number;
      airedEps?: number;
      tmdbStatus?: string;
      hasEpisodeGroup?: boolean;
      epNums: number[];
    }
  >();

  for (const e of entries) {
    if (e.mediaType !== 'tv' || e.isSpecial || e.season <= 0 || !e.episode) continue;
    const epInt = parseInt(String(e.episode).replace(/\.5$/, ''), 10);
    if (!Number.isFinite(epInt) || epInt <= 0) continue;
    let g = groups.get(e.key);
    if (!g) {
      g = {
        season: e.season,
        seasonMap: e.seasonMap,
        totalEps: e.totalEps,
        airedEps: e.airedEps,
        tmdbStatus: e.tmdbStatus,
        hasEpisodeGroup: e.hasEpisodeGroup,
        epNums: [],
      };
      groups.set(e.key, g);
    }
    g.epNums.push(epInt);
  }

  for (const [key, g] of groups.entries()) {
    const eff = resolveEffectiveSeriesBounds({
      seasonMap: g.seasonMap,
      totalEps: g.totalEps,
      airedEps: g.airedEps,
      tmdbStatus: g.tmdbStatus,
      hasEpisodeGroup: g.hasEpisodeGroup,
    });
    const regularSeasons = eff.regularSeasons;
    if (regularSeasons.length === 0) continue;
    const effectiveTotalEps = eff.effectiveTotalEps;
    if (!eff.usedAiredCap && effectiveTotalEps <= 0) continue;

    const maxSeasonNum = regularSeasons[regularSeasons.length - 1].season_number;
    const seasonEntry = regularSeasons.find((s) => s.season_number === g.season);
    const foreignCutoff = Math.max(Math.max(effectiveTotalEps, eff.plannedTotalEps) * 1.5, 500);

    // Count unique episode numbers excluding wildly foreign outliers so stray E1000+ files don't poison valid siblings
    const uniqueNonForeign = Array.from(new Set(g.epNums.filter((n) => n <= foreignCutoff)));
    if (uniqueNonForeign.length < 2) continue;

    let overflowCount = 0;
    let maxEp = 0;
    let sampleReason = '';
    for (const ep of uniqueNonForeign) {
      if (ep > maxEp) maxEp = ep;
      const b = evaluateSeriesEpisodeBounds(g.season, String(ep), g.seasonMap, g.totalEps, g.tmdbStatus, {
        airedEps: g.airedEps,
        hasEpisodeGroup: g.hasEpisodeGroup,
      });
      if (b.outOfRange) {
        overflowCount += 1;
        sampleReason = b.reason || sampleReason;
      }
    }
    if (overflowCount === 0) continue;

    const overflowRatio = overflowCount / uniqueNonForeign.length;
    const sTag = `S${String(g.season).padStart(2, '0')}`;

    if (!seasonEntry && g.season === maxSeasonNum + 1) {
      // Unindexed next season whose batch clearly overflows the cap -> block the whole mis-numbered batch
      if (overflowCount >= 4 || (overflowCount >= 2 && overflowRatio >= 0.25)) {
        result.set(
          key,
          `批次内 ${sTag} 共 ${uniqueNonForeign.length} 集（最高至第 ${maxEp} 集，其中 ${overflowCount} 集超限）：${sampleReason || '疑似整季分季错位，已整批拦截'}`
        );
      }
    } else if (seasonEntry) {
      // Known season: only block the whole season batch when a large tail systematically exceeds the season cap
      const seasonCap = eff.seasonCaps.get(g.season) ?? seasonEntry.episode_count;
      const massiveOverflowFloor = seasonCap + Math.max(8, Math.ceil(seasonCap * 0.35));
      if (overflowCount >= 6 && overflowRatio >= 0.25 && maxEp >= massiveOverflowFloor) {
        result.set(
          key,
          `批次内 ${sTag} 共 ${uniqueNonForeign.length} 集（最高至第 ${maxEp} 集，超出 TMDB 第 ${g.season} 季 ${seasonCap} 集上限且有 ${overflowCount} 集超限），疑似整季分季错位，已整批拦截`
        );
      }
    }
  }

  return result;
}

const HARD_JUNK_FILE_RE =
  /(?:解说|枪版|抢先版|删减片段|宣传片|广告|(?<![a-z0-9])(?:tc|ts|cam|hdcam|hdtc)(?![a-z0-9]))/i;

function matchFilterToken(textLower: string, textNoExtLower: string, tokenLower: string): boolean {
  if (!tokenLower) return false;
  if (/^[a-z0-9]+$/i.test(tokenLower)) {
    const escaped = tokenLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i').test(textNoExtLower);
  }
  return textLower.includes(tokenLower);
}

/**
 * Shared pre-ingest safety gate enforced across ALL archive/ingest channels
 * (115 receive, Aliyun->115 rapid transfer, 115 staging auto-archive, pending staged archive).
 */
export function checkPerFileIngestSafety(params: {
  fileName: string;
  mediaType: 'movie' | 'tv';
  season: number;
  episode: string | null;
  isSpecial: boolean;
  seasonMap?: TmdbSeasonInfo[];
  totalEps?: number;
  airedEps?: number;
  tmdbStatus?: string;
  hasEpisodeGroup?: boolean;
  excludeWords?: string;
  hasNumberedSiblingInBatch?: boolean;
  batchOverflowReason?: string;
}): { ok: boolean; reason?: string } {
  const {
    fileName,
    mediaType,
    season,
    episode,
    isSpecial,
    seasonMap,
    totalEps,
    airedEps,
    tmdbStatus,
    hasEpisodeGroup,
    excludeWords = '',
    hasNumberedSiblingInBatch = false,
    batchOverflowReason,
  } = params;

  const lower = String(fileName || '').toLowerCase();
  const lowerNoExt = lower.replace(/\.(?:mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|iso|webm|strm)$/i, '');

  // 1. User-configured exclude words (applied per-file on filename)
  const exList = excludeWords
    .split(/[,，]/)
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
  const hitEx = exList.find((w) => matchFilterToken(lower, lowerNoExt, w));
  if (hitEx) {
    return { ok: false, reason: `文件名命中排除词「${hitEx}」` };
  }

  // 2. Hard junk (TC/CAM/解说/抢先版/宣传片) & movie bonus/trailer clips
  if (HARD_JUNK_FILE_RE.test(lowerNoExt)) {
    return { ok: false, reason: `文件名命中低质/非正片噪声（${fileName}）` };
  }
  if (mediaType === 'movie' && BONUS_EXTRA_CLIP_RE.test(lowerNoExt)) {
    return { ok: false, reason: `电影目录中跳过预告/花絮/试看片段（${fileName}）` };
  }

  // 3. TV episode upper-bound guard (blocks episodes exceeding season/total count or systematically overflowing season batches)
  if (mediaType === 'tv' && !isSpecial) {
    if (batchOverflowReason) {
      return { ok: false, reason: batchOverflowReason };
    }
    const bounds = evaluateSeriesEpisodeBounds(season, episode, seasonMap, totalEps, tmdbStatus, {
      airedEps,
      hasEpisodeGroup,
    });
    if (bounds.outOfRange) {
      const epTag = `S${String(season).padStart(2, '0')}E${String(episode || '').padStart(2, '0')}`;
      return {
        ok: false,
        reason: bounds.reason || `集号 ${epTag} 超出订阅已知总集数范围，疑似分季错位或异剧混包`,
      };
    }
    // 4. Prevent unnumbered non-special files in a multi-episode TV series (even standalone offline downloads or compilation/合集篇 files!) from silently becoming S01E01
    const isMultiEpisodeSeries =
      (typeof totalEps === 'number' && totalEps > 1) ||
      (Array.isArray(seasonMap) && seasonMap.some((s) => s.season_number >= 1 && s.episode_count > 1));
    const looksCompilationNoEp = /(?:合集篇|合集版|全集|合集)/.test(lowerNoExt);
    if (!episode && (hasNumberedSiblingInBatch || isMultiEpisodeSeries || BONUS_EXTRA_CLIP_RE.test(lowerNoExt) || looksCompilationNoEp)) {
      return { ok: false, reason: `剧集文件缺少有效集号（${fileName}），已拦截防误改名为 S01E01` };
    }
  }

  return { ok: true };
}

export function evaluateMatchAndNaming(params: {
  subTitle: string;
  subYear: string;
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  genres?: string[];
  region?: MediaRegion;
  categoryOverride?: MediaCategory | '';
  overview?: string;
  libraryRootPath?: string;
  categoryDirs?: CategoryDirConfig;
  alias?: string;
  includeWords?: string;
  excludeWords?: string;
  noiseWords?: string;
  yearStrict?: boolean;
  minScore?: number;
  note: string;
  fileNameOnly?: string;
  seasonMap?: TmdbSeasonInfo[];
  totalEps?: number;
  airedEps?: number;
  tmdbStatus?: string;
  hasEpisodeGroup?: boolean;
  ext?: string;
  customReplaceRules?: Array<[string, string]>;
  hasCrossFormatCounterpart?: boolean;
  counterpartYear?: string;
  /** Optional TMDB Season 0 (Specials) catalog for the TV subscription to enable exact S00E0N routing. */
  specialsCatalog?: TmdbSpecialEpisodeItem[];
  /** Round 6: Provenance-verified subscription ownership (e.g. offline_tasks p115_file_id -> sub_id). Keeps all hard safety/bounds gates intact. */
  trustedOwnerMatch?: boolean;
  /** Optional display label when trustedOwnerMatch lifts title similarity. */
  trustedOwnerLabel?: string;
}): MatcherResult {
  const {
    subTitle,
    subYear,
    tmdbId,
    mediaType,
    genres = [],
    region,
    categoryOverride = '',
    overview = '',
    libraryRootPath = '根目录/媒体库',
    categoryDirs,
    alias = '',
    includeWords = '',
    excludeWords = '',
    noiseWords = '预告,花絮,解说,枪版,TC,TS,CAM,宣传片,采访',
    yearStrict = false,
    minScore = 0.72,
    note,
    fileNameOnly,
    seasonMap,
    totalEps,
    airedEps,
    tmdbStatus,
    hasEpisodeGroup,
    ext = 'mkv',
    customReplaceRules = [],
    hasCrossFormatCounterpart = false,
    counterpartYear = '',
    specialsCatalog,
    trustedOwnerMatch = false,
    trustedOwnerLabel = '',
  } = params;

  const sanitizedNote = isAdPollutedFileName(note) ? stripAdPromoSegments(note) || note : note;
  const cleanedNote = applyWordsReplace(sanitizedNote, customReplaceRules);
  const tags = extractReleaseTags(sanitizedNote);
  const strippedNote = stripTitleNoiseForSimilarity(sanitizedNote, customReplaceRules);
  const titleMatch = scoreCandidateTitleMatch(sanitizedNote, subTitle, alias, customReplaceRules);
  let bestSim = titleMatch.score;
  let matchedBy = titleMatch.matchedBy;

  const tmdbHint = note.match(/tmdb[=:\s-]+(\d+)/i);
  const hasTmdbExact = tmdbHint ? Number(tmdbHint[1]) === Number(tmdbId) : false;
  if (hasTmdbExact) {
    bestSim = 1.0;
  } else if (trustedOwnerMatch && bestSim < Math.max(minScore, 0.9)) {
    bestSim = Math.max(bestSim, 0.9);
    matchedBy = trustedOwnerLabel || `任务归属「${subTitle}」`;
  }

  const noiseList = [...noiseWords.split(/[,，]/), ...excludeWords.split(/[,，]/)]
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
  const lowerNote = note.toLowerCase();
  const lowerNoteNoExt = lowerNote.replace(/\.(?:mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|iso|webm|strm)$/i, '');
  const hitNoise = noiseList.find((w) => matchFilterToken(lowerNote, lowerNoteNoExt, w));

  const incList = includeWords
    .split(/[,，]/)
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
  const matchedInc = incList.find((w) => matchFilterToken(lowerNote, lowerNoteNoExt, w));
  const missingInc = !trustedOwnerMatch && incList.length > 0 && !matchedInc ? incList.join(' / ') : undefined;

  // Strip full upload dates like 2025-05-12 / 2025.05.12 before extracting release year
  const noteWithoutDates = note.replace(/(?:^|[^\d])(?:19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}(?!\d)/g, ' ');
  const yearMatch = noteWithoutDates.match(/(?:^|[^\d])(19[5-9]\d|20[0-3]\d)(?![\dxXpPkKmMgG])/);
  const noteYear = yearMatch ? yearMatch[1] : '';
  const subYearNum = parseInt(subYear || '', 10);
  const noteYearNum = parseInt(noteYear || '', 10);
  const hasBothYears = Number.isFinite(subYearNum) && Number.isFinite(noteYearNum);
  const yearDiff = hasBothYears ? noteYearNum - subYearNum : 0;

  // Authoritative subscription category from TMDB/subscription metadata ONLY (never polluted by candidate note)
  const { category, categoryFolder, subCategory } = classifyMediaCategory({
    mediaType,
    genres,
    region,
    categoryDirs,
    categoryOverride,
    title: subTitle,
    alias,
    overview,
  });

  const isAnimeSub = category === '动漫';
  const isLiveActionTvSub = category === '剧集';
  const isMovieSub = category === '电影';
  const isAnimatedMovieSub = isMovieSub && subCategory === '动画电影';
  const subMetaText = `${subTitle} ${alias} ${overview}`;
  const subAllowsShortDrama = SHORT_DRAMA_HINT_RE.test(subMetaText);

  const noteHasLiveAction = LIVE_ACTION_RESOURCE_HINT_RE.test(note);
  const noteHasAnime = ANIME_TEXT_HINT_RE.test(note);
  const noteHasShortDrama = SHORT_DRAMA_HINT_RE.test(note);
  const noteNonVideoCheck = detectNonVideoResource(note, { subTitle });
  const noteIsNonVideoResource = noteNonVideoCheck.isNonVideo;
  const noteHasMultiSeason = MULTI_SEASON_HINT_RE.test(note);
  const noteHasStrongEpisodicTv =
    /(?<![A-Za-z0-9])S\d{1,2}\s*E\d{1,6}(?!\d)|(?:更新至|更至|连载至)\s*(?:第|EP?)?\s*\d{1,5}|全\s*第?\s*\d{1,5}\s*[集话期回]|第\s*\d{1,5}\s*[集话話期回]|第\s*[1-9一二三四五六七八九十]\s*季|\bSeason\s*\d{1,2}\b|年番/i.test(
      note
    );
  const noteHasTheatricalMovieMarker =
    /(?:剧场版|大电影|电影版|动画电影|真人电影|影版)/i.test(note) &&
    !noteHasStrongEpisodicTv &&
    !noteHasMultiSeason &&
    !/(?:正片|TV版?|剧集|全集|合集|含剧场版|附剧场版)/i.test(note);

  let formatConflict = '';
  let formatSuspicious = '';

  if (noteIsNonVideoResource) {
    formatConflict = noteNonVideoCheck.reason
      ? `${noteNonVideoCheck.reason}，已拦截`
      : '候选为漫画/电子书/音乐等非视频资源，已拦截';
  } else if (noteHasShortDrama && !subAllowsShortDrama) {
    formatConflict = '候选为短剧/微短剧/动态漫，与正片订阅不符';
  } else if (mediaType === 'movie' && (noteHasStrongEpisodicTv || noteHasMultiSeason)) {
    formatConflict = '订阅为电影，候选包含明确分集/多季/连载剧集标识，已拦截防止剧集混入电影';
  } else if ((isAnimeSub || isAnimatedMovieSub) && noteHasLiveAction && !noteHasAnime) {
    formatConflict = isAnimatedMovieSub
      ? '订阅为动画电影，候选标注为真人剧/电视剧'
      : '订阅为动漫，候选标注为真人剧/电视剧';
  } else if ((isLiveActionTvSub || (isMovieSub && !isAnimatedMovieSub)) && noteHasAnime && !noteHasLiveAction) {
    formatConflict = '订阅为真人剧集/电影，候选标注为动漫/动画版';
  } else if (mediaType === 'tv' && noteHasTheatricalMovieMarker && !/(?:剧场版|电影版|大电影)/i.test(subTitle)) {
    formatSuspicious = '订阅为剧集，候选疑似单独剧场版/电影版，已转入待确认防误归入正片剧集';
  } else if ((isAnimeSub || isLiveActionTvSub || isMovieSub) && noteHasLiveAction && noteHasAnime) {
    formatSuspicious = '候选同时包含动漫与真人剧字样（疑似混包），需人工确认';
  }

  // Cross-year adaptation guard: catches unlabeled live-action remakes sharing the same IP title
  // e.g., 成何体统 (2024 动漫) vs 成何体统 (2026 真人剧), 凡人修仙传 (2020 动漫) vs (2025 真人剧)
  let yearMismatch = Boolean(yearStrict && subYear && noteYear && noteYear !== subYear);
  let yearAdaptationNote = '';

  // TMDB confirmed same-title cross-format counterpart exact-year guard
  const cleanCounterpartYear = String(counterpartYear || '').trim();
  if (
    !yearMismatch &&
    !formatConflict &&
    hasCrossFormatCounterpart &&
    cleanCounterpartYear &&
    noteYear &&
    noteYear === cleanCounterpartYear &&
    cleanCounterpartYear !== subYear
  ) {
    if (isAnimeSub && !noteHasAnime) {
      if (!noteHasMultiSeason) {
        yearMismatch = true;
        yearAdaptationNote = `检测到 TMDB 同名真人剧首播年份 ${cleanCounterpartYear} 且候选无动漫标识，已拦截防止混入`;
      } else {
        formatSuspicious =
          formatSuspicious ||
          `候选年份 ${noteYear} 与 TMDB 同名真人剧首播年份一致且无动漫标识，已转入待确认队列`;
      }
    } else if (isLiveActionTvSub && !noteHasLiveAction) {
      yearMismatch = true;
      yearAdaptationNote = `检测到 TMDB 同名动漫首播年份 ${cleanCounterpartYear} 且候选无真人剧标识，已拦截防止混入`;
    }
  }

  if (!yearMismatch && !formatConflict && !trustedOwnerMatch && hasBothYears && yearDiff !== 0) {
    if (isAnimeSub && !noteHasAnime && !noteHasMultiSeason) {
      if (yearDiff < 0 || yearDiff >= 2) {
        yearMismatch = true;
        yearAdaptationNote = `订阅为 ${subYear} 动漫，候选标注 ${noteYear} 且无动漫/续季标识，疑似同名真人剧或不同版本`;
      } else if (yearDiff === 1) {
        formatSuspicious =
          formatSuspicious || `订阅为 ${subYear} 动漫，候选标注 ${noteYear} 且无动漫/续季标识，已转入待确认`;
      }
    } else if (isLiveActionTvSub && Math.abs(yearDiff) >= 2 && !noteHasMultiSeason) {
      yearMismatch = true;
      yearAdaptationNote = `订阅为 ${subYear} 剧集，候选标注 ${noteYear} 且无多季标识，疑似同名动漫或翻拍版`;
    } else if (isMovieSub && Math.abs(yearDiff) >= 2) {
      yearMismatch = true;
      yearAdaptationNote = `电影年份相差 ≥2 年（订阅 ${subYear} vs 候选 ${noteYear}），疑似同名不同版本`;
    }
  }

  // Episode-count upper bound sanity check for finite seasonal anime against unlabeled live-action packs
  // e.g., 24-ep anime 成何体统 vs unlabeled "成何体统 4K 全32集" live-action drama
  if (!formatConflict && !yearMismatch && isAnimeSub && !noteHasAnime && !noteHasMultiSeason && seasonMap?.length) {
    const regularSeasons = seasonMap.filter((s) => s.season_number >= 1 && s.episode_count > 0);
    const totalExpectedEps = regularSeasons.reduce((acc, s) => acc + s.episode_count, 0);
    if (totalExpectedEps >= 6 && totalExpectedEps <= 60) {
      const completePackMatch = note.match(/(?:全|完结\s*)\s*第?\s*(\d{1,3})\s*[集话]/i);
      if (completePackMatch) {
        const packEps = parseInt(completePackMatch[1], 10);
        if (Number.isFinite(packEps) && packEps >= totalExpectedEps + 6) {
          formatSuspicious =
            formatSuspicious ||
            `候选标注全 ${packEps} 集（超出动漫订阅 ${totalExpectedEps} 集）且无动漫标识，疑似同名真人剧`;
        }
      }
    }
  }

  // TMDB confirmed same-title cross-format auto-tightening gate:
  // Bare/unlabeled resources (e.g. "成何体统 4K 高码率 全32集") must never auto-transfer when
  // TMDB confirms both an anime and a live-action TV series exist under the exact same title.
  if (hasCrossFormatCounterpart && !formatConflict && !yearMismatch && !formatSuspicious && !trustedOwnerMatch) {
    const hasExactSubYearProof = Boolean(subYear && noteYear === subYear && subYear !== cleanCounterpartYear);
    if (isAnimeSub) {
      const hasExplicitContinuation = /(?:第\s*[2-9二三四五六七八九十]\s*[季部]|S0?[2-9]|S1\d|Season\s*[2-9]|年番)/i.test(
        note
      );
      const hasPositiveAnimeProof =
        noteHasAnime || hasTmdbExact || hasExactSubYearProof || hasExplicitContinuation;
      if (!hasPositiveAnimeProof) {
        formatSuspicious =
          '检测到 TMDB 存在同名真人剧冲突，当前候选缺少动漫标识（动漫/国漫/番剧）及首播年份，已自动降级进待确认队列防混入';
      }
    } else if (isLiveActionTvSub) {
      const hasPositiveLiveProof = noteHasLiveAction || hasTmdbExact || hasExactSubYearProof;
      if (!hasPositiveLiveProof) {
        formatSuspicious =
          '检测到 TMDB 存在同名动漫冲突，当前候选缺少真人剧标识及首播年份，已自动降级进待确认队列防混入';
      }
    }
  }

  let { season, episode, isSpecial, hasExplicitSeason, mappedFromAbsolute } = parseSeasonAndEpisode(note, mediaType, {
    fileNameOnly,
    seasonMap,
    subTitle,
  });

  // Round 5: When a TV subscription supplies its TMDB Season 0 (Specials) catalog, attempt exact S00E0N resolution
  // BEFORE falling back to theatrical downgrade / collision rejection (Non-Video & hard formatConflict stay strictly blocked).
  let resolvedSpecialGateDetail = '';
  const hasAnySpecialMarkerInNote = THEATRICAL_SPECIAL_MARKER_RE.test(note) || /(?<![A-Za-z0-9])S0?0\s*E\d{1,3}(?!\d)/i.test(note);
  if (
    mediaType === 'tv' &&
    Array.isArray(specialsCatalog) &&
    !hitNoise &&
    !formatConflict &&
    (!noteHasStrongEpisodicTv || hasAnySpecialMarkerInNote)
  ) {
    const s00Res = resolveTheatricalSpecialToTvSub({
      note,
      fileNameOnly,
      subs: [
        {
          id: 0,
          tmdb_id: tmdbId,
          media_type: 'tv',
          title: subTitle,
          official: subTitle,
          alias,
          year: subYear,
          genres,
          region,
          category_override: categoryOverride,
          overview,
          specials: specialsCatalog,
        },
      ],
      customReplaceRules,
    });
    if (s00Res.confidence === 'high' && s00Res.episodeStr) {
      season = 0;
      episode = s00Res.episodeStr;
      isSpecial = true;
      mappedFromAbsolute = undefined;
      formatSuspicious = '';
      yearMismatch = false;
      yearAdaptationNote = '';
      bestSim = Math.max(bestSim, s00Res.score);
      matchedBy = `TMDB Season 00 特辑「${s00Res.matchedGroup?.baseTitle || s00Res.episodeStr}」`;
      resolvedSpecialGateDetail = s00Res.reason;
    }
    // Non-high confidence / not found in S00: leave original parseSeasonAndEpisode and downgrade flow intact
    // so downstream pipelines can automatically fall back to independent movie lookup/subscription.
  }

  // Candidate-level episode upper-bound sanity guard (applies to ALL TV/Anime subscriptions — both
  // pack candidates like "全80集 / 更新至120集 / S05E01-E39 / S06E13–E38" and single-episode notes like "S05E39").
  let episodeOutOfRange = '';
  if (mediaType === 'tv' && !isSpecial) {
    const eff = resolveEffectiveSeriesBounds({
      seasonMap,
      totalEps,
      airedEps,
      tmdbStatus,
      hasEpisodeGroup,
    });
    const regularSeasons = eff.regularSeasons;
    const effectiveTotalEps = eff.effectiveTotalEps;
    if (eff.usedAiredCap || effectiveTotalEps > 0) {
      const noteIsMultiSeasonBundle = MULTI_SEASON_BUNDLE_RE.test(note);
      const cov = parseCandidateEpisodeRange(note, mediaType);
      if (cov.kind === 'pack' && cov.maxEp) {
        // Use per-season bounds whenever the pack explicitly targets a single season (including S02+/S05/S06)
        // and is NOT a multi-season bundle ("全6季 / 1-6季 / S01-S06"). Note: require `cov.season` (not an
        // unrelated single-file SxxEyy in a cumulative folder like "1-200集 S05E100.mkv") for pack range bounds.
        const useSeasonBound = cov.season !== undefined && !noteIsMultiSeasonBundle && regularSeasons.length > 0;
        const bounds = useSeasonBound
          ? evaluateSeriesEpisodeBounds(cov.season!, String(cov.maxEp), seasonMap, totalEps, tmdbStatus, {
              airedEps,
              hasEpisodeGroup,
            })
          : evaluateSeriesEpisodeBounds(1, String(cov.maxEp), undefined, eff.plannedTotalEps, tmdbStatus, {
              airedEps: eff.usedAiredCap ? eff.airedTotalEps : undefined,
              hasEpisodeGroup,
            });
        if (bounds.outOfRange) {
          episodeOutOfRange = bounds.reason
            ? `候选标注集数上限异常：${bounds.reason}，疑似同名异剧、分季错位或错误合集`
            : `候选标注集数上限（第 ${cov.maxEp} 集）明显超出订阅已知总集数（${effectiveTotalEps} 集），疑似同名异剧或错误合集`;
        }
      }
      if (!episodeOutOfRange && episode) {
        const bounds = evaluateSeriesEpisodeBounds(season, episode, seasonMap, totalEps, tmdbStatus, {
          airedEps,
          hasEpisodeGroup,
        });
        if (bounds.outOfRange) {
          episodeOutOfRange = bounds.reason
            ? `候选集号异常：${bounds.reason}，已拦截防止误入库`
            : `候选集号（S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}）明显超出订阅已知总集数（${effectiveTotalEps} 集），已拦截防止误入库`;
        }
      }
    }
  }

  let finalScore = bestSim;
  // Apply exact-year bonus BEFORE hard penalty caps so a matching year can NEVER lift a
  // noise/conflict/suspicious/out-of-range candidate back above the auto-transfer threshold.
  if (subYear && noteYear === subYear) finalScore = Math.min(1, finalScore + 0.05);
  if (hitNoise) finalScore = Math.min(finalScore, 0.15);
  if (formatConflict) finalScore = Math.min(finalScore, 0.12);
  if (episodeOutOfRange) finalScore = Math.min(finalScore, 0.12);
  if (missingInc) finalScore = Math.min(finalScore, 0.35);
  if (yearMismatch) finalScore = Math.min(Math.max(0, finalScore - 0.38), 0.45);
  if (formatSuspicious) finalScore = Math.min(finalScore, Math.max(0.55, minScore - 0.06));
  finalScore = Math.round(finalScore * 100) / 100;

  const qualityRank = computeQualityRank(tags);

  const orderedTagTokens = [
    ...(tags.res || []).slice(0, 1),
    ...(tags.src || []).slice(0, 1),
    ...(tags.codec || []).slice(0, 1),
    ...(tags.effect || []).slice(0, 2),
    ...(tags.audio || []).slice(0, 1),
    ...(tags.sub || []).slice(0, 2),
    ...(tags.team || []).slice(0, 1),
  ];
  const tagString = orderedTagTokens.join('.');

  const cleanExt = ext.replace(/^\.+/, '') || 'mkv';
  const yearPart = subYear ? ` (${subYear})` : '';
  const formattedDir = `${subTitle}${yearPart} {tmdb-${tmdbId}}`;

  let formattedFile = `${subTitle}${yearPart}`;
  let seasonDir: string | null = null;
  if (mediaType === 'tv') {
    const sStr = String(season).padStart(2, '0');
    const eStr = episode ? episode.padStart(2, '0') : '01';
    formattedFile += ` - S${sStr}E${eStr}`;
    seasonDir = `Season ${sStr}`;
  }
  if (tagString) {
    formattedFile += `.${tagString}`;
  }
  formattedFile += `.${cleanExt}`;

  const cleanRoot = libraryRootPath.replace(/\/+$/, '') || '根目录/媒体库';
  const archiveSegments = [cleanRoot, categoryFolder, subCategory, formattedDir];
  if (seasonDir) archiveSegments.push(seasonDir);
  archiveSegments.push(formattedFile);
  const archivePath = archiveSegments.join('/');

  const gates: MatcherGate[] = [
    {
      name: '1. 噪声与类型冲突过滤',
      passed: !hitNoise && !formatConflict && !episodeOutOfRange,
      detail: hitNoise
        ? `命中排除/噪声词「${hitNoise}」`
        : formatConflict
          ? formatConflict
          : episodeOutOfRange
            ? episodeOutOfRange
            : formatSuspicious
              ? formatSuspicious
              : `未命中噪声词，且与「${category}」类型无冲突`,
    },
    {
      name: '2. 必含词校验',
      passed: !missingInc,
      detail: missingInc ? `缺少必含词（需含其一：${missingInc}）` : incList.length ? `命中必含词「${matchedInc}」` : '未设置必含词限制',
    },
    {
      name: '3. 主体与别名匹配',
      passed: bestSim >= minScore,
      detail: hasTmdbExact
        ? `命中显式 tmdb=${tmdbId} 标识`
        : `最佳匹配「${matchedBy}」，相似度 ${(bestSim * 100).toFixed(0)}%`,
    },
    {
      name: '4. 年份与版本核验',
      passed: !yearMismatch,
      detail: yearAdaptationNote
        ? yearAdaptationNote
        : yearMismatch
          ? `严格年份模式不匹配（订阅 ${subYear} vs 资源 ${noteYear}）`
          : noteYear
            ? `资源年份 ${noteYear} 与订阅兼容`
            : '资源未标注年份，按剧集宽松放行',
    },
    {
      name: '5. 规范改名与分类路由',
      passed: !episodeOutOfRange,
      detail: episodeOutOfRange
        ? episodeOutOfRange
        : resolvedSpecialGateDetail
          ? `${resolvedSpecialGateDetail}，自动归入 ${category} / ${subCategory} / Season 00`
          : mappedFromAbsolute
            ? `绝对集数 E${mappedFromAbsolute} 已按 TMDB 分季换算为 S${String(season).padStart(2, '0')}E${String(episode || '01').padStart(2, '0')}，归入 ${category} / ${subCategory}${seasonDir ? ` / ${seasonDir}` : ''}`
            : `自动归入 ${category} / ${subCategory}${seasonDir ? ` / ${seasonDir}` : ''}`,
    },
    {
      name: '6. Emby 查重与预洗版评估',
      passed: qualityRank >= 20,
      detail: `规格评分 ${qualityRank}/100（${tagString || '标准画质'}），归档后自动触发 Emby 刷新`,
    },
  ];

  let verdict: MatcherResult['verdict'] = 'rejected';
  if (
    !hitNoise &&
    !formatConflict &&
    !formatSuspicious &&
    !episodeOutOfRange &&
    !missingInc &&
    !yearMismatch &&
    finalScore >= minScore
  ) {
    verdict = 'auto_transfer';
  } else if (
    !hitNoise &&
    !formatConflict &&
    !episodeOutOfRange &&
    !missingInc &&
    !yearMismatch &&
    finalScore >= minScore - 0.14
  ) {
    verdict = 'pending_review';
  }

  return {
    normalized_title: normalizeText(subTitle),
    stripped_note: strippedNote,
    score: finalScore,
    passed_threshold: verdict === 'auto_transfer',
    verdict,
    season,
    episode,
    is_special: isSpecial,
    mapped_from_absolute: mappedFromAbsolute,
    tags,
    tag_string: tagString,
    category,
    sub_category: subCategory,
    season_dir: seasonDir,
    formatted_dir: formattedDir,
    formatted_file: formattedFile,
    archive_path: archivePath,
    quality_rank: qualityRank,
    gates,
  };
}

export interface SubscriptionMatchCandidate {
  sub: {
    id: number;
    title: string;
    official?: string;
    alias?: string;
    media_type: MediaType;
    status?: SubStatus;
  };
  ev: MatcherResult;
  fileName: string;
}

/**
 * Measures how completely a subscription's canonical title / aliases match the normalized candidate note:
 * - level 2: full canonical title or alias appears verbatim in normalized candidate note (longer match wins)
 * - level 1: explicit subtitle segment (after colon or theatrical/special marker) appears in note
 * - level 0: only shared main-title prefix or fuzzy similarity matched
 */
function computeTitleMatchCompleteness(
  sub: SubscriptionMatchCandidate['sub'],
  strippedNote: string
): { level: number; matchedLen: number } {
  const normNote = normalizeText(strippedNote);
  if (!normNote) return { level: 0, matchedLen: 0 };

  const rawNames = [
    sub.official || sub.title,
    sub.title && sub.title !== sub.official ? sub.title : '',
    ...splitAliasList(sub.alias),
  ].filter(Boolean);

  let bestLevel = 0;
  let bestLen = 0;

  for (const rawName of rawNames) {
    const fullNorm = normalizeText(rawName);
    if (fullNorm && normNote.includes(fullNorm)) {
      if (bestLevel < 2 || (bestLevel === 2 && fullNorm.length > bestLen)) {
        bestLevel = 2;
        bestLen = fullNorm.length;
      }
      continue;
    }

    let subPart = '';
    const colonIdx = rawName.search(/[:：]/);
    if (colonIdx > 0) {
      subPart = rawName.slice(colonIdx + 1).trim();
    } else {
      const spaceSubMatch = rawName.match(/^.{2,}?(?:剧场版|大电影|电影版|特别篇)\s+(.{2,})$/);
      if (spaceSubMatch) subPart = spaceSubMatch[1].trim();
    }
    const subNorm = normalizeText(subPart);
    if (subNorm.length >= 2 && normNote.includes(subNorm)) {
      if (bestLevel < 1 || (bestLevel === 1 && subNorm.length > bestLen)) {
        bestLevel = 1;
        bestLen = subNorm.length;
      }
    }
  }

  return { level: bestLevel, matchedLen: bestLen };
}

function fileNameHasValidEpisodeSignal(fileName: string, subTitle?: string): boolean {
  const fn = String(fileName || '').trim();
  if (!fn) return false;
  if (
    /(?<![A-Za-z0-9])S\d{1,2}\s*E\d{1,6}(?:\.5)?(?!\d)/i.test(fn) ||
    /第\s*\d{1,6}(?:\.5)?\s*[集话話期回]/.test(fn) ||
    /(?<![A-Za-z0-9])EP?\s*\d{1,6}(?:\.5)?(?![A-Za-z0-9])/i.test(fn) ||
    /第\s*[0-9一二三四五六七八九十]+\s*季[\s._\-]*第\s*\d{1,4}(?:\.5)?(?![\d\-~～至到季部卷年月日天弹次名个位代届层页帧秒分时周pPkKmMgGbB])/i.test(
      fn
    )
  ) {
    return true;
  }
  return extractBareEpisodeFromFileName(fn, subTitle) !== null;
}

function computeFormatAlignmentRank(cand: SubscriptionMatchCandidate): number {
  const { sub, ev, fileName } = cand;
  if (sub.media_type === 'tv') {
    if (!ev.is_special && ev.episode) {
      return fileNameHasValidEpisodeSignal(fileName, sub.official || sub.title) ? 4 : 3;
    }
    if (ev.is_special) return 1;
    return 0;
  }
  return 2;
}

function subStatusPriority(status?: SubStatus): number {
  if (status === 'active') return 2;
  if (status === 'done') return 1;
  return 0;
}

/**
 * Strict, array-order-independent comparator for competing subscription matches on the same video file.
 * Returns > 0 if candidate `a` is strictly preferred over candidate `b`, < 0 if `b` is preferred, 0 if identical.
 *
 * Tie-break priority (never depends on `params.subs` iteration order):
 * 1. Higher matcher score
 * 2. More complete title/subtitle match (full title variant > subtitle match > shared main-title prefix only)
 * 3. Episodic format alignment (TV sub parsing a valid regular episode from filename > TV episode from note > movie > unnumbered TV)
 * 4. Formatted output carrying explicit SxxExx
 * 5. Active subscription status > done > paused
 * 6. Deterministic ID order (smaller subscription ID wins)
 */
export function compareSubscriptionMatchCandidates(
  a: SubscriptionMatchCandidate,
  b: SubscriptionMatchCandidate
): number {
  if (a.ev.score !== b.ev.score) return a.ev.score - b.ev.score;

  const compA = computeTitleMatchCompleteness(a.sub, a.ev.stripped_note);
  const compB = computeTitleMatchCompleteness(b.sub, b.ev.stripped_note);
  if (compA.level !== compB.level) return compA.level - compB.level;
  if (compA.matchedLen !== compB.matchedLen) return compA.matchedLen - compB.matchedLen;

  const alignA = computeFormatAlignmentRank(a);
  const alignB = computeFormatAlignmentRank(b);
  if (alignA !== alignB) return alignA - alignB;

  const hasFormattedSeA = /S\d{2}E\d{2,4}/i.test(a.ev.formatted_file) ? 1 : 0;
  const hasFormattedSeB = /S\d{2}E\d{2,4}/i.test(b.ev.formatted_file) ? 1 : 0;
  if (hasFormattedSeA !== hasFormattedSeB) return hasFormattedSeA - hasFormattedSeB;

  const statA = subStatusPriority(a.sub.status);
  const statB = subStatusPriority(b.sub.status);
  if (statA !== statB) return statA - statB;

  return b.sub.id - a.sub.id;
}

export interface CandidateEpisodeCoverage {
  kind: 'pack' | 'single' | 'unknown';
  season?: number;
  episodeNum?: number;
  maxEp?: number;
  isComplete?: boolean;
}

/**
 * Extracts whether a PanSou candidate note represents a pack ("更新至146集", "全40集", "E01-E24"),
 * a single episode ("S04E146", "第146集"), or unknown/movie.
 */
export function parseCandidateEpisodeRange(note: string, mediaType: 'movie' | 'tv'): CandidateEpisodeCoverage {
  if (mediaType === 'movie') return { kind: 'unknown' };
  const text = String(note || '');

  // Detect explicit single-season marker (e.g. "第二季 / S02 / Season 2") when NOT a multi-season bundle ("全2季 / 1-6季 / S01-S06 / 全季")
  const explicitSingleSeason = (() => {
    if (MULTI_SEASON_BUNDLE_RE.test(text)) {
      return undefined;
    }
    const sm =
      text.match(/\bS(\d{1,2})\b/i) ||
      text.match(/\bSeason\s*(\d{1,2})\b/i) ||
      text.match(/第\s*([0-9一二三四五六七八九十]+)\s*[季部]/) ||
      text.match(/(?<![\dA-Za-z])(\d{1,2})\s*季/);
    if (!sm) return undefined;
    const sNum = parseChineseOrArabicSeason(sm[1]);
    return sNum !== null && sNum >= 1 ? sNum : undefined;
  })();

  // Explicit episode range or pack upper bound: 更新至146集 / 更新至146 / 更至第28话 / 全40集 / E01-E24 / 01-26集
  // Require unit [集话期回] after "全" so "全4K / 全60帧 / 全1080P / 全2季" are never misread as episode counts.
  const updateMatch =
    text.match(/(?:更新至|更至|连载至)\s*(?:第|EP?)?\s*(\d{1,5})(?:\s*[集话期回]|(?![\dA-Za-z帧季部年月卷]))/i) ||
    text.match(/全\s*第?\s*(\d{1,5})\s*[集话期回]/i);
  if (updateMatch) {
    const maxEp = parseInt(updateMatch[1], 10);
    if (Number.isFinite(maxEp) && maxEp > 0 && !(maxEp >= 1950 && maxEp <= 2039)) {
      return {
        kind: 'pack',
        season: explicitSingleSeason,
        maxEp,
        isComplete: /全\s*第?\s*\d+\s*[集话期回]|完结/.test(text),
      };
    }
  }

  // Explicit SxxEyy-Ezz / SxxEyy–Ezz / SxxEyy-SxxEzz range (handles hyphen, en-dash, em-dash, ~, 至/到)
  const seRangeMatch = text.match(
    /(?<![A-Za-z0-9])S(\d{1,2})\s*E(?:P)?(\d{1,5})\s*[-~–—至到]\s*(?:S(\d{1,2})\s*)?E(?:P)?(\d{1,5})(?!\d)/i
  );
  if (seRangeMatch) {
    const s1 = parseInt(seRangeMatch[1], 10);
    const start = parseInt(seRangeMatch[2], 10);
    const s2 = seRangeMatch[3] ? parseInt(seRangeMatch[3], 10) : s1;
    const end = parseInt(seRangeMatch[4], 10);
    if (Number.isFinite(s1) && Number.isFinite(start) && Number.isFinite(end) && end <= 5000) {
      if (s1 === s2 && end > start) {
        return {
          kind: 'pack',
          season: s1 >= 1 ? s1 : explicitSingleSeason,
          maxEp: end,
          isComplete: /完结|全集/.test(text),
        };
      }
      if (s2 > s1) {
        return { kind: 'pack', season: undefined, isComplete: /完结|全集/.test(text) };
      }
    }
  }

  // Arc-to-absolute episode range like "[1_90-12_101]" -> pack covering up to absEnd (101)
  const arcAbsRangeMatch = text.match(
    /[\[\【]?\s*(\d{1,3})_(\d{1,4})\s*[-~–—至到]\s*(\d{1,3})_(\d{1,4})\s*[\]\】]?/
  );
  if (arcAbsRangeMatch) {
    const arcStart = parseInt(arcAbsRangeMatch[1], 10);
    const absStart = parseInt(arcAbsRangeMatch[2], 10);
    const arcEnd = parseInt(arcAbsRangeMatch[3], 10);
    const absEnd = parseInt(arcAbsRangeMatch[4], 10);
    if (
      Number.isFinite(arcStart) &&
      Number.isFinite(absStart) &&
      Number.isFinite(arcEnd) &&
      Number.isFinite(absEnd) &&
      absStart >= arcStart &&
      absEnd >= arcEnd &&
      absEnd > absStart &&
      absEnd <= 5000
    ) {
      return {
        kind: 'pack',
        season: explicitSingleSeason,
        maxEp: absEnd,
        isComplete: /完结|全集/.test(text),
      };
    }
  }

  // Strip ISO/slash dates (e.g. 2025-05-12), year spans (e.g. 2019-2025), and season spans (e.g. 1-6季 / S01-S06)
  // so they are never misparsed as episode ranges
  const rangeSafeText = text
    .replace(/(?:^|[^\d])(?:19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}(?!\d)/g, ' ')
    .replace(/(?:^|[^\d])(?:19|20)\d{2}\s*[-~–—至到]\s*(?:19|20)\d{2}(?!\d)/g, ' ')
    .replace(/(?:第\s*)?\d{1,2}\s*[-~–—至到]\s*(?:第\s*)?\d{1,2}\s*[季部卷]/g, ' ')
    .replace(/(?<![A-Za-z0-9])S0?\d{1,2}\s*[-~–—至到]\s*S0?\d{1,2}(?!\s*E)/gi, ' ')
    .replace(/\b\d{3,4}[pPkK]\b/g, ' ');
  const rangeMatch = rangeSafeText.match(
    /(?:EP?|第)?\s*(\d{1,5})\s*[-~–—至到]\s*(?:EP?)?\s*(\d{1,5})\s*[集话]?(?!\s*[季部卷年月])/i
  );
  if (rangeMatch) {
    const start = parseInt(rangeMatch[1], 10);
    const end = parseInt(rangeMatch[2], 10);
    const looksLikeYearSpan = start >= 1900 && start <= 2039;
    if (Number.isFinite(start) && Number.isFinite(end) && !looksLikeYearSpan && end > start && end <= 5000) {
      return { kind: 'pack', season: explicitSingleSeason, maxEp: end, isComplete: /完结|全集/.test(text) };
    }
  }

  if (/(全集|合集|完结|多季|季全)/i.test(text)) {
    return { kind: 'pack', season: explicitSingleSeason, isComplete: true };
  }

  // Single episode
  const parsed = parseSeasonAndEpisode(text, mediaType);
  if (parsed.episode && !parsed.isSpecial) {
    const epNum = Math.floor(Number(parsed.episode));
    if (Number.isFinite(epNum) && epNum > 0) {
      return { kind: 'single', season: parsed.season, episodeNum: epNum };
    }
  }

  return { kind: 'unknown' };
}

export function computeLibraryQualityRank(qualityText?: string): number {
  if (!qualityText || !qualityText.trim()) return 0;
  return computeQualityRank(extractReleaseTags(qualityText));
}

export interface PriorityAndDedupDecision {
  priorityScore: number;
  allow: boolean;
  isUpgrade: boolean;
  skipReason?: string;
}

/**
 * Computes candidate ranking priority (4K/REMUX/DV quality + 115 native bonus + verified liveness + match score)
 * and checks Emby library inventory to skip already-owned episodes unless it qualifies as a quality upgrade (洗版).
 */
export function evaluateCandidatePriorityAndDedup(params: {
  cloud: '115' | 'aliyun';
  source?: 'pansou' | 'mikan';
  linkType?: 'share' | 'magnet';
  valid: 'ok' | 'dead' | 'unknown';
  note: string;
  mediaType: 'movie' | 'tv';
  evalRes: MatcherResult;
  libCheck: boolean;
  haveEps: number;
  missingEps: number;
  existingQualityText?: string;
  existingEpisodeKeys?: ReadonlySet<string>;
  inFlightEpisodeKeys?: ReadonlySet<string>;
  subgroupPriorityBoost?: number;
}): PriorityAndDedupDecision {
  const {
    cloud,
    source,
    linkType,
    valid,
    note,
    mediaType,
    evalRes,
    libCheck,
    haveEps,
    missingEps,
    existingQualityText,
    existingEpisodeKeys,
    inFlightEpisodeKeys,
    subgroupPriorityBoost = 0,
  } = params;

  // Prefer instant 115 share (+10) > Mikan 115 offline (+2) > Aliyun rapid (+0) > PanSou magnet (-4) at equal quality
  const isPansouMagnet = source !== 'mikan' && linkType === 'magnet';
  const cloudBonus =
    source === 'mikan'
      ? 2
      : isPansouMagnet
        ? -4
        : cloud === '115'
          ? 10
          : 0;
  const aliveBonus = valid === 'ok' ? 6 : 0;
  const scoreBonus = Math.round(evalRes.score * 15);
  const priorityScore = evalRes.quality_rank + cloudBonus + aliveBonus + scoreBonus + (subgroupPriorityBoost || 0);

  const cov = mediaType === 'tv' ? parseCandidateEpisodeRange(note, mediaType) : { kind: 'unknown' as const };

  // In-flight 115 offline task dedup applies even when local library currently has 0 archived episodes
  if (
    mediaType === 'tv' &&
    !evalRes.is_special &&
    cov.kind === 'single' &&
    cov.episodeNum !== undefined &&
    inFlightEpisodeKeys &&
    inFlightEpisodeKeys.size > 0
  ) {
    const epKey = `S${String(cov.season || 1).padStart(2, '0')}E${String(cov.episodeNum).padStart(2, '0')}`;
    if (inFlightEpisodeKeys.has(epKey)) {
      return {
        priorityScore,
        allow: false,
        isUpgrade: false,
        skipReason: `该集（${epKey}）已有进行中的 115 云下载任务，跳过重复提交`,
      };
    }
  }

  const hasExactKeys = Boolean(existingEpisodeKeys && existingEpisodeKeys.size > 0);
  if (!libCheck || (haveEps <= 0 && !hasExactKeys)) {
    return { priorityScore, allow: true, isUpgrade: false };
  }

  const existingRank = computeLibraryQualityRank(existingQualityText);
  const isQualityUpgrade = existingRank > 0 && evalRes.quality_rank >= existingRank + 12;

  // Movie dedup / upgrade check
  if (mediaType === 'movie') {
    if (isQualityUpgrade) {
      return { priorityScore: priorityScore + 8, allow: true, isUpgrade: true };
    }
    return {
      priorityScore,
      allow: false,
      isUpgrade: false,
      skipReason: `Emby 库中已存在该电影（现有规格分 ${existingRank || '默认'} vs 候选 ${evalRes.quality_rank}），跳过重复转存`,
    };
  }

  // TV / Anime special episode: skip when S00E0N already exists in Season 00 unless quality upgrade
  if (evalRes.is_special) {
    if (evalRes.episode && hasExactKeys) {
      const s00Key = `S00E${String(evalRes.episode).padStart(2, '0')}`;
      if (existingEpisodeKeys!.has(s00Key)) {
        if (isQualityUpgrade) {
          return { priorityScore: priorityScore + 8, allow: true, isUpgrade: true };
        }
        return {
          priorityScore,
          allow: false,
          isUpgrade: false,
          skipReason: `Season 00 已存在特辑 ${s00Key}（现有规格分 ${existingRank || '默认'} vs 候选 ${evalRes.quality_rank}），跳过重复转存`,
        };
      }
    }
    return { priorityScore, allow: true, isUpgrade: false };
  }

  // If library already has all known episodes (missingEps === 0), only allow clear quality upgrades
  if (missingEps === 0 && haveEps > 0) {
    if (isQualityUpgrade) {
      return { priorityScore: priorityScore + 8, allow: true, isUpgrade: true };
    }
    return {
      priorityScore,
      allow: false,
      isUpgrade: false,
      skipReason: `Emby 剧集已齐（${haveEps} 集）且候选画质（${evalRes.quality_rank}）未显著高于库内版本（${existingRank || '默认'}），跳过`,
    };
  }

  // Exact episode-key dedup when actual archived SxxExx keys are known (eliminates the haveEps=1 skipping E01 bug when library only holds E11!)
  if (hasExactKeys && existingEpisodeKeys) {
    if (cov.kind === 'single' && cov.episodeNum !== undefined) {
      const epKey = `S${String(cov.season || 1).padStart(2, '0')}E${String(cov.episodeNum).padStart(2, '0')}`;
      if (existingEpisodeKeys.has(epKey)) {
        if (isQualityUpgrade) {
          return { priorityScore: priorityScore + 8, allow: true, isUpgrade: true };
        }
        return {
          priorityScore,
          allow: false,
          isUpgrade: false,
          skipReason: `本地/媒体库已存在 ${epKey} 且非洗版升级，跳过`,
        };
      }
      // Missing episode confirmed NOT in library -> allow with new-episode priority boost!
      return {
        priorityScore: priorityScore + 10,
        allow: true,
        isUpgrade: isQualityUpgrade,
      };
    }

    if (cov.kind === 'pack' && cov.maxEp !== undefined && (cov.season || 1) <= 1) {
      const seasonPrefix = `S${String(cov.season || 1).padStart(2, '0')}`;
      let allCovered = cov.maxEp > 0;
      for (let ep = 1; ep <= cov.maxEp; ep += 1) {
        if (!existingEpisodeKeys.has(`${seasonPrefix}E${String(ep).padStart(2, '0')}`)) {
          allCovered = false;
          break;
        }
      }
      if (allCovered) {
        if (isQualityUpgrade) {
          return { priorityScore: priorityScore + 8, allow: true, isUpgrade: true };
        }
        return {
          priorityScore,
          allow: false,
          isUpgrade: false,
          skipReason: `本地/媒体库已完整覆盖前 ${cov.maxEp} 集且非洗版升级，跳过`,
        };
      }
    }
  } else {
    // Fallback heuristic when exact episode keys are unavailable (e.g. STRM disabled & no cloud episode list)
    // Single episode already covered by haveEps (only safe for Season 1 / unseasoned episodes; never skip S02+!)
    if (cov.kind === 'single' && cov.episodeNum !== undefined && (cov.season || 1) <= 1 && cov.episodeNum <= haveEps) {
      if (isQualityUpgrade) {
        return { priorityScore: priorityScore + 8, allow: true, isUpgrade: true };
      }
      return {
        priorityScore,
        allow: false,
        isUpgrade: false,
        skipReason: `Emby 库已有前 ${haveEps} 集，候选为旧集 E${String(cov.episodeNum).padStart(2, '0')} 且非洗版升级，跳过`,
      };
    }

    // Pack whose upper episode count is already <= haveEps
    // CRITICAL: Only apply when pack is Season 1 or unseasoned cumulative! Never skip a Season 2+ pack
    // (e.g. "灵笼 第二季 更新至12集") just because 12 <= Season 1's haveEps (16)!
    if (cov.kind === 'pack' && cov.maxEp !== undefined && (cov.season || 1) <= 1 && cov.maxEp <= haveEps) {
      if (isQualityUpgrade) {
        return { priorityScore: priorityScore + 8, allow: true, isUpgrade: true };
      }
      return {
        priorityScore,
        allow: false,
        isUpgrade: false,
        skipReason: `Emby 库已有 ${haveEps} 集，候选合集仅更新至第 ${cov.maxEp} 集且非洗版升级，跳过`,
      };
    }
  }

  // New episode(s) or pack extending beyond haveEps (or any Season 2+ release when episodes are still missing) -> boost priority
  const newEpBonus =
    (cov.season !== undefined && cov.season >= 2) ||
    (cov.kind === 'single' && cov.episodeNum !== undefined && cov.episodeNum > haveEps) ||
    (cov.kind === 'pack' && cov.maxEp !== undefined && cov.maxEp > haveEps)
      ? 10
      : 0;

  return {
    priorityScore: priorityScore + newEpBonus,
    allow: true,
    isUpgrade: isQualityUpgrade,
  };
}

// ============================================================================
// Multi-Show Share Folder Filtering & Companion/Franchise Series Detection
// ============================================================================

const STRUCTURAL_FOLDER_RE =
  /^(?:season\s*\d+|s\d{1,2}|第?\s*[0-9一二三四五六七八九十]+\s*[季部篇期卷]|年番\s*\d*|sp\d*|ova\d*|oad\d*|specials?|extras?|特别篇|总集篇|特别编辑版|重制版|人物志|角色志|番外篇?|终章|中章|正片|全集|合集|国漫合集|动漫合集|动画合集|剧集合集|影视合集|国漫|动漫|动画|剧集|电视剧|纪录片|资源|视频|花絮|特典|4k|2160p|1080p|720p|hdr|dv|杜比视界?|国语|双语|中字|字幕|内嵌字幕?|内封字幕?|外挂字幕?|蓝光原盘|原盘|bd|remux|web-?dl|高码率|60fps|60帧|\d{1,4}\s*[-~至到]\s*(?:\d{1,4}|最新|至今|完结|更新中?)\s*[集话]?|更新至?\d+[集话]?|全\d+[集话]?)$/i;

// Note: 特别篇/终章/番外 belong to the subscribed main series (routed to Season 00/Season XX), NOT separate franchise movies!
const COMPANION_KEYWORD_RE = /(剧场版|电影版|大电影|前传|外传|衍生|movie)/i;

const GENERIC_COMPANION_CONTAINER_KW_RE =
  /(?:电影版|大电影|剧场版|动画电影|电影|movies?|films?|theatrical|外传|前传|衍生)/i;

const GENERIC_COMPANION_CONTAINER_TOKEN_RE =
  /(?:电影版|大电影|剧场版|动画电影|电影|影片|正片|全集|全部|合集|最新|历年|经典|系列|外传|前传|番外篇?|特别篇|衍生|总集篇|短片|附加|特典|movies?|films?|theatrical|spinoffs?|specials?|ova\d*|oad\d*|extras?|bonus|collection|complete|all|new|latest|含|附|带|及|与|和|全|部|集|话)/gi;

const BONUS_EXTRA_CLIP_RE =
  /(?:片头曲|片尾曲|主题曲|插曲|预告片?|先导预告|先导片|宣传祭|宣传片|试看|抢先看|特报|番宣|花絮|彩蛋|(?<![a-z])(?:pv|cm)\s*\d*(?![a-z])|(?<![a-z])(?:nc)?(?:op|ed)\s*\d*(?![a-z]))/i;

const EPISODIC_FILE_RE =
  /(?:S\d{1,2}E\d{1,4}|第\s*\d{1,4}\s*[集话期]|(?:^|[\s._\-\[\(])E[Pp]?\d{1,4}(?:$|[\s._\-\]\)]))/i;

const IN_SERIES_SEASON_OR_SPECIAL_RE =
  /(?:\bSeason\s*\d{1,2}\b|\bS\d{1,2}\b|第\s*[0-9一二三四五六七八九十]+\s*[季部卷]|年番\s*\d*|特别篇|总集篇|特别编辑版|重制版|人物志|角色志|终章|中章|番外篇?|\bSP\d*\b|\bOVA\d*\b|\bOAD\d*\b)/i;

/**
 * Detects generic companion/movie container folders that hold multiple movies or theatrical releases
 * without naming a specific title themselves (e.g. "！电影+最新2023大电影", "电影+2023最新大电影",
 * "历年剧场版合集 (2010-2023)", "剧场版", "ONE PIECE 剧场版-内嵌字幕", "海贼王剧场版全集").
 * When `franchiseHints` is supplied (known parent show title/aliases), a container folder of the form
 * "<FranchiseName> + 剧场版/大电影/电影 + [quality/subtitle/collection noise]" is ALSO recognized as a
 * generic movie container (so its inner movies are unpacked individually rather than entering 待确认 as a folder).
 */
export function isGenericCompanionContainerFolder(raw: string, franchiseHints?: string[]): boolean {
  const noBidi = String(raw || '').replace(INVISIBLE_BIDI_RE, '');
  if (!noBidi.trim()) return false;
  const adStripped = isAdPollutedFileName(noBidi) ? stripAdPromoSegments(noBidi) : noBidi;
  let pre = stripResidualEmojis(restoreCensoredEmojis(adStripped || noBidi))
    .replace(DISCOVERY_BRACKET_NOISE_RE, ' ')
    .replace(MAIN_SERIES_BONUS_NOTE_RE, ' ')
    .replace(/[【】\[\]()（）]/g, ' ')
    .replace(QUAL_STRIP_RE, ' ')
    .replace(DISCOVERY_EXTRA_NOISE_RE, ' ')
    .replace(/(?<!\d)(?:19|20)\d{2}(?:\s*[-~～至到]\s*(?:19|20)?\d{2})?(?!\d)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!pre || !GENERIC_COMPANION_CONTAINER_KW_RE.test(pre)) return false;

  const stripToResidual = (text: string): string =>
    text
      .replace(GENERIC_COMPANION_CONTAINER_TOKEN_RE, ' ')
      .replace(/\d{1,4}\s*[-~～至到]\s*(?:\d{1,4}|最新|至今|完结)/g, ' ')
      .replace(/[\d\s!！?？~～·•#*_—\-+＋&＆/\\、,，.。:：;；"'`<>|]+/g, '')
      .trim();

  if (stripToResidual(pre).length === 0) return true;

  // Also detect "<FranchiseName> 剧场版/大电影 [合集/内嵌字幕]" containers (no individual movie subtitle)
  if (franchiseHints && franchiseHints.length > 0) {
    let withoutFranchise = pre;
    const sortedHints = [...franchiseHints]
      .map((h) =>
        stripResidualEmojis(restoreCensoredEmojis(String(h || '')))
          .replace(/^[A-Za-z](?=[\u4e00-\u9fff])/, '')
          .trim()
      )
      .filter((h) => h.length >= 2)
      .sort((a, b) => b.length - a.length);
    for (const h of sortedHints) {
      const esc = h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      withoutFranchise = withoutFranchise.replace(new RegExp(esc, 'gi'), ' ');
    }
    if (stripToResidual(withoutFranchise).length === 0) return true;
  }

  return false;
}

export function isStructuralFolderName(raw: string): boolean {
  const noBidi = String(raw || '').replace(INVISIBLE_BIDI_RE, '');
  if (isAdPollutedFileName(noBidi)) {
    const adStripped = stripAdPromoSegments(noBidi);
    if (!adStripped || adStripped.length < 2) return true;
  }
  const preClean = stripResidualEmojis(restoreCensoredEmojis(isAdPollutedFileName(noBidi) ? stripAdPromoSegments(noBidi) : noBidi))
    .replace(MAIN_SERIES_BONUS_NOTE_RE, ' ')
    .replace(/[【】\[\]()（）]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!preClean) return true;
  // Check episode ranges like "1-80", "1-110", "01~40", "EP01-EP24" and season-only folders BEFORE stripping hyphens!
  if (
    EPISODE_RANGE_ONLY_RE.test(preClean) ||
    PURE_NOISE_OR_RANGE_RE.test(preClean) ||
    SEASON_ONLY_FOLDER_RE.test(preClean)
  ) {
    return true;
  }
  const cleaned = preClean
    .replace(/[._\-+＋&＆/、]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return true;
  if (STRUCTURAL_FOLDER_RE.test(cleaned) || SEASON_ONLY_FOLDER_RE.test(cleaned)) return true;
  // Re-test after stripping quality/release tags & standalone years (e.g. "Season 01 4K", "第2季 2160P", "Season 02 (2019) HDR")
  const afterQualSpaced = cleaned
    .replace(QUAL_STRIP_RE, ' ')
    .replace(DISCOVERY_EXTRA_NOISE_RE, ' ')
    .replace(/\b(19\d{2}|20\d{2})\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    !afterQualSpaced ||
    STRUCTURAL_FOLDER_RE.test(afterQualSpaced) ||
    SEASON_ONLY_FOLDER_RE.test(afterQualSpaced) ||
    EPISODE_RANGE_ONLY_RE.test(afterQualSpaced) ||
    PURE_NOISE_OR_RANGE_RE.test(afterQualSpaced)
  ) {
    return true;
  }
  return false;
}

const ENGLISH_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'into',
  'part',
  'vol',
  'volume',
  'movie',
  'film',
  'edition',
  'extended',
  'uncut',
  'remastered',
  'directors',
  'cut',
]);

function collapseDuplicateNoteHalves(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (trimmed.length < 16) return trimmed;
  const noTrailExt = trimmed.replace(/\.(?:mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|iso|webm|strm)$/i, '').trim();
  // Search whitespace split points where the suffix equals (or duplicates) the preceding segment
  // e.g. "[Gecko] Fabulous Beasts ... [xxxx] [Gecko] Fabulous Beasts ... [xxxx].mkv"
  // or   "[Gecko] Fabulous Beasts ... [xxxx].mkv [Gecko] Fabulous Beasts ... [xxxx].mkv"
  for (let idx = noTrailExt.indexOf(' '); idx !== -1; idx = noTrailExt.indexOf(' ', idx + 1)) {
    const leftRaw = noTrailExt.slice(0, idx).trim();
    const rightRaw = noTrailExt.slice(idx + 1).trim();
    if (!leftRaw || rightRaw.length < 8) continue;
    const leftClean = leftRaw.replace(/\.(?:mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|iso|webm|strm)$/i, '').trim();
    const normRight = normalizeText(rightRaw);
    if (normRight.length < 6) continue;
    const normLeft = normalizeText(leftClean);
    if (normLeft === normRight) {
      return rightRaw;
    }
    if (normRight.length >= 10 && leftClean.endsWith(rightRaw)) {
      const prefix = leftClean.slice(0, leftClean.length - rightRaw.length).trim();
      return prefix ? `${prefix} ${rightRaw}` : rightRaw;
    }
  }
  return trimmed;
}

export function stripTitleNoiseForSimilarity(
  rawText: string,
  customReplaceRules: Array<[string, string]> = []
): string {
  const sanitized = isAdPollutedFileName(rawText)
    ? stripAdPromoSegments(rawText) || rawText
    : String(rawText || '');
  const deduped = collapseDuplicateNoteHalves(sanitized);
  let s = applyWordsReplace(deduped, customReplaceRules);
  // Strip video/strm file extensions (both trailing and mid-string from parentDir+fileName joins) and trailing release-group tags (e.g. -FGT, -FRDS, -WiKi)
  s = s
    .replace(/\.(?:mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|iso|webm|strm)(?=$|\s)/gi, '')
    .replace(/-[A-Za-z0-9]{2,14}$/i, ' ');
  // Strip leading ad/channel/bracket prefixes when non-empty title follows
  for (let i = 0; i < 3; i++) {
    const prev = s;
    s = s
      .replace(/^\s*(?:【[^】]{1,28}】|\[[^\]]{1,28}\]|（[^）]{1,24}）)\s*(?=[\u4e00-\u9fffA-Za-z0-9])/u, '')
      .replace(/^\s*@[^\s/\\]{1,24}\s+/u, '')
      .replace(/^\s*[A-Za-z]{1,2}[\s._\-·]+(?=[\u4e00-\u9fff])/u, '')
      .replace(/^\s*\d{1,2}\s*[.、)\]-]\s*(?=[\u4e00-\u9fffA-Za-z])/u, '');
    if (s === prev) break;
  }
  return s
    .replace(QUAL_STRIP_RE, ' ')
    .replace(/(?<![A-Za-z0-9])(?:7\.1|5\.1|2\.0)(?![A-Za-z0-9])/g, ' ')
    .replace(/(?<![A-Za-z0-9])S\d{1,2}\s*E\d{1,6}(?:\.5)?(?!\d)/gi, ' ')
    .replace(/[\[\【]\s*\d{1,3}_\d{1,4}(?:\s*[-~–—至到]\s*\d{1,3}_\d{1,4})?\s*[\]\】]/g, ' ')
    .replace(/第\s*\d{1,6}(?:\.5)?\s*[集话話期回]/g, ' ')
    .replace(/(?<![\d全共至到\-~–—])\d{1,4}(?:\.5)?\s*[集话話](?![\d\-~–—至到])/g, ' ')
    .replace(/(?<![A-Za-z0-9])EP?\s*\d{1,6}(?:\.5)?(?![A-Za-z0-9])/gi, ' ')
    .replace(/(?:^|[^\d])(?:19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}(?!\d)/g, ' ')
    .replace(/\b(19|20)\d{2}\b/g, ' ')
    .replace(/[._\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTrailingSequelNum(norm: string): { stem: string; num: number | null } {
  const m = norm.match(/^(.+?)([2-9])$/);
  if (!m) return { stem: norm, num: null };
  const stem = m[1];
  const cjkLen = (stem.match(/[\u4e00-\u9fff]/g) || []).length;
  if (cjkLen >= 2 || stem.length >= 4) {
    return { stem, num: Number(m[2]) };
  }
  return { stem: norm, num: null };
}

function hasTrailingSequelCollisionInInclusion(normCand: string, nc: string, subMetaText = ''): boolean {
  const ncSeq = extractTrailingSequelNum(nc);
  if (ncSeq.num !== null) return false;
  const idx = normCand.indexOf(nc);
  if (idx < 0) return false;
  const tail = normCand.slice(idx + nc.length);
  const nextCh = tail[0] || '';
  // e.g. "复仇者联盟4" contains "复仇者联盟" followed immediately by "4" -> different installment!
  // Exception: if the subscription itself already carries that installment digit (e.g. subTitle="复仇者联盟4：终局之战"
  // while matching English alias "Avengers: Endgame" against "Avengers.Endgame4"), it is the SAME installment.
  if (!/^[2-9二三四五六七八九]$/.test(nextCh)) return false;
  // Do NOT treat multi-digit numbers (e.g. "2160", "2024", "24") or 8-char hex CRC32 hashes (e.g. "6f12a3b4")
  // as a single-digit sequel installment number.
  if (/^\d{2}/.test(tail)) return false;
  if (/^(?=[0-9a-f]*\d)[0-9a-f]{8}(?![0-9a-f])/.test(tail) && (tail.slice(0, 8).match(/\d/g) || []).length >= 2) {
    return false;
  }
  if (subMetaText && subMetaText.includes(nextCh)) return false;
  return true;
}

function extractSignificantLatinWords(text: string): string[] {
  const rawTokens = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const words: string[] = [];
  for (const tok of rawTokens) {
    const alpha = tok.replace(/[0-9]+$/g, '');
    if (alpha.length >= 3 && !ENGLISH_STOP_WORDS.has(alpha)) {
      words.push(alpha);
    }
  }
  return words;
}

/**
 * Bidirectional canonical synonym groups for major TMDB zh-CN vs Mainland/HK/TW popular titles.
 * Only matched on EXACT normalized title equality so compound spin-offs (e.g. "海贼王女") NEVER expand.
 */
export const BUILTIN_CJK_TITLE_SYNONYM_GROUPS: string[][] = [
  ['海贼王', '航海王', '海賊王', 'ONE PIECE'],
  ['死神', '境·界', '境界', 'BLEACH'],
  ['电锯人', '链锯人', '鏈鋸人', 'Chainsaw Man'],
  ['七龙珠', '龙珠', '七龍珠', 'Dragon Ball'],
  ['进击的巨人', '進撃の巨人', '進擊的巨人', 'Attack on Titan'],
  ['火影忍者', 'NARUTO'],
  ['名侦探柯南', '名偵探柯南', 'Detective Conan'],
  ['全职猎人', '猎人', 'HUNTER×HUNTER'],
  ['我推的孩子', '【我推的孩子】', '推子', 'Oshi no Ko'],
  ['葬送的芙莉莲', '葬送的芙莉蓮', '芙莉莲', 'Frieren'],
  ['间谍过家家', '間諜家家酒', 'SPY×FAMILY'],
  ['鬼灭之刃', '鬼滅之刃', 'Demon Slayer'],
  ['咒术回战', '咒術迴戰', 'Jujutsu Kaisen'],
  ['钢之炼金术师', '鋼之鍊金術師', 'Fullmetal Alchemist'],
  ['银魂', '銀魂', 'Gintama'],
  ['妖精的尾巴', '魔导少年', 'Fairy Tail'],
  ['东京食尸鬼', '东京喰种', '東京喰種', 'Tokyo Ghoul'],
  ['排球少年', '排球少年!!', 'Haikyu'],
  ['一拳超人', 'One-Punch Man'],
  ['刀剑神域', 'Sword Art Online'],
  ['我的英雄学院', 'My Hero Academia'],
  ['哆啦A梦', '机器猫', '小叮当', 'Doraemon'],
  ['蜡笔小新', '蠟筆小新', 'Crayon Shin-chan'],
  ['犬夜叉', 'Inuyasha'],
  ['网球王子', '網球王子', 'The Prince of Tennis'],
  ['灌篮高手', '男儿当入樽', 'Slam Dunk'],
  ['圣斗士星矢', '聖鬥士星矢', 'Saint Seiya'],
  ['美少女战士', '美少女戰士', 'Sailor Moon'],
  ['幽游白书', '幽遊白書', 'Yu Yu Hakusho'],
  ['新世纪福音战士', 'Neon Genesis Evangelion'],
  ['机动战士高达', '机动战士敢达', 'Gundam'],
  ['宝可梦', '神奇宝贝', '宠物小精灵', '精灵宝可梦', '口袋妖怪', 'Pokemon'],
  ['数码宝贝', '数码暴龙', 'Digimon'],
  ['游戏王', '遊戲王', 'Yu-Gi-Oh'],
  ['关于我转生变成史莱姆这档事', '转生史莱姆'],
  ['无职转生', '无职转生～到了异世界就拿出真本事～'],
  ['为美好的世界献上祝福', '美好世界'],
  ['Re：从零开始的异世界生活', '从零开始的异世界生活'],
  ['辉夜大小姐想让我告白', '辉夜姬想让人告白'],
  ['胆大党', '超自然武装当哒当', '当哒当', 'DAN DA DAN'],
  ['药屋少女的呢喃', '药师少女的独语', '藥師少女的獨語'],
  ['迷宫饭', '迷宮飯', 'Delicious in Dungeon'],
  ['我独自升级', '我獨自升級', 'Solo Leveling'],
  ['蓝色监狱', '藍色監獄', 'Blue Lock'],
  ['怪兽8号', '怪獸8號', 'Kaiju No. 8'],
  ['坂本日常', '坂本DAYS', 'SAKAMOTO DAYS'],
  ['瑞克和莫蒂', 'Rick and Morty'],
  ['绝命毒师', 'Breaking Bad'],
  ['风骚律师', '绝命律师', 'Better Call Saul'],
  ['权力的游戏', 'Game of Thrones'],
  ['怪奇物语', 'Stranger Things'],
  ['黑袍纠察队', 'The Boys'],
  ['纸钞屋', '纸房子', 'Money Heist'],
  ['鱿鱼游戏', '魷魚遊戲', 'Squid Game'],
  ['生活大爆炸', '宅男行不行', 'The Big Bang Theory'],
  ['老友记', '六人行', 'Friends'],
  ['越狱', '越狱风云', 'Prison Break'],
  ['神探夏洛克', '新福尔摩斯', 'Sherlock'],
  ['行尸走肉', '阴尸路', 'The Walking Dead'],
  ['真探', '无间警探', 'True Detective'],
  ['浴血黑帮', '剃刀党', 'Peaky Blinders'],
  ['最后生还者', '最后的生还者', 'The Last of Us'],
  ['千与千寻', '神隐少女', 'Spirited Away'],
  ['你的名字。', '你的名字', 'Your Name'],
  ['铃芽之旅', '铃芽户缔', 'Suzume'],
  ['肖申克的救赎', '刺激1995', '月黑高飞', 'The Shawshank Redemption'],
  ['盗梦空间', '全面启动', '潜行凶间', 'Inception'],
  ['星际穿越', '星际效应', 'Interstellar'],
  ['疯狂动物城', '动物方城市', '优兽大都会', 'Zootopia'],
  ['寻梦环游记', '可可夜总会', '玩转极乐园', 'Coco'],
  ['头脑特工队', '脑筋急转弯', '玩转脑朋友', 'Inside Out'],
  ['冰雪奇缘', '魔雪奇缘', 'Frozen'],
  ['银河护卫队', '星际异攻队', 'Guardians of the Galaxy'],
  ['黑客帝国', '骇客任务', 'The Matrix'],
  ['指环王', '魔戒', 'The Lord of the Rings'],
  ['哈利·波特', '哈利波特', 'Harry Potter'],
  ['加勒比海盗', '神鬼奇航', 'Pirates of the Caribbean'],
  ['速度与激情', '玩命关头', '狂野时速', 'Fast & Furious'],
  ['碟中谍', '不可能的任务', '职业特工队', 'Mission: Impossible'],
  ['终结者', '魔鬼终结者', '未来战士', 'The Terminator'],
  ['生化危机', '恶灵古堡', 'Resident Evil'],
  ['瞬息全宇宙', '妈的多重宇宙', '奇异女侠玩救宇宙', 'Everything Everywhere All at Once'],
  ['寄生虫', '寄生上流', '上流寄生族', 'Parasite'],
  ['沙丘', '沙丘魔堡', 'Dune'],
  // Mainstream Chinese donghua & dramas with common English release titles
  ['凡人修仙传', 'The Immortal Ascension', "A Record of a Mortal's Journey to Immortality"],
  ['龙族', 'Dragon Raja', 'Dragon Raja: The Blazing Dawn'],
  ['庆余年', 'Joy of Life'],
  ['狐妖小红娘', 'Fox Spirit Matchmaker'],
  ['武神主宰', 'Martial Master'],
  ['鲲吞天下', 'Kun Tun Tian Xia'],
  ['斗破苍穹', 'Battle Through the Heavens', 'Fights Break Sphere'],
  ['吞噬星空', 'Swallowed Star'],
  ['遮天', 'Shrouding the Heavens'],
  ['仙逆', 'Renegade Immortal'],
  ['剑来', 'Sword of Coming'],
  ['牧神记', 'Tales of Herding Gods'],
  ['沧元图', 'The Demon Hunter'],
  ['斗罗大陆', 'Soul Land'],
  ['如果历史是一群喵', 'If History Were a Group of Meows'],
];

const SYNONYM_GROUP_BY_NORM = new Map<string, string[]>();
for (const group of BUILTIN_CJK_TITLE_SYNONYM_GROUPS) {
  for (const name of group) {
    const k = normalizeText(name);
    if (k && !SYNONYM_GROUP_BY_NORM.has(k)) {
      SYNONYM_GROUP_BY_NORM.set(k, group);
    }
  }
}

export function getBuiltinTitleSynonyms(rawTitle: string): string[] {
  const k = normalizeText(rawTitle);
  if (!k) return [];
  return SYNONYM_GROUP_BY_NORM.get(k) || [];
}

/**
 * Lightweight Traditional -> Simplified CJK character fold used strictly as a deduplication key
 * for PanSou search keywords so we do not waste a search slot on "海賊王" when "海贼王" is already queued.
 */
const TRAD_TO_SIMP_PAIRS =
  '賊贼龍龙進进擊击偵侦滅灭術术迴回戰战鋼钢鍊炼師师銀银種种間间諜谍蓮莲體体獸兽號号監监獄狱獨独級级飯饭藥药語语復复聯联遊游戲戏蠟蜡筆笔網网聖圣鬥斗書书風风雲云殺杀夢梦國国愛爱時时動动畫画電电鏈链鋸锯魷鱿魚鱼紙纸鈔钞絕绝權权俠侠盜盗啟启瘋疯尋寻環环頭头腦脑護护衛卫隊队機机貓猫寶宝貝贝數数碼码終终結结惡恶靈灵屍尸陰阴華华麗丽萬万無无與与為为從从開开點点東东長长門门問问題题學学園园島岛傳传記记錄录歲岁聲声聽听見见親亲讓让說说請请誰谁變变實实對对將将當当發发現现經经總总線线給给紅红藍蓝綠绿黃黄裏里裡里這这個个們们來来過过還还運运遠远邊边關关難难雙双離离雜杂飛飞館馆馬马騎骑鳥鸟鳴鸣齊齐齒齿龜龟俠侠駭骇異异宮宫獨独劍剑獵猎隱隐救救贖赎偵侦夢梦盜盗號号監监獄狱藥药師师獨独語语';
const TRAD_TO_SIMP_MAP = new Map<string, string>();
for (let i = 0; i + 1 < TRAD_TO_SIMP_PAIRS.length; i += 2) {
  TRAD_TO_SIMP_MAP.set(TRAD_TO_SIMP_PAIRS[i], TRAD_TO_SIMP_PAIRS[i + 1]);
}

function foldTradSimpForSearchDedup(text: string): string {
  const norm = normalizeText(text);
  let out = '';
  for (const ch of norm) {
    out += TRAD_TO_SIMP_MAP.get(ch) || ch;
  }
  return out;
}

function hasTradChars(text: string): boolean {
  for (const ch of text) {
    const simp = TRAD_TO_SIMP_MAP.get(ch);
    if (simp && simp !== ch) return true;
  }
  return false;
}

const GENERIC_SEARCH_ALIAS_BLOCKLIST = new Set([
  '电影',
  '动画',
  '动漫',
  '剧集',
  '综艺',
  '纪录片',
  '特别篇',
  '剧场版',
  '合集',
  '全集',
  '第一季',
  '第二季',
  '第三季',
  '推子',
  '猎人',
  '萌王',
  'the',
  'one',
  'two',
  'red',
  'blue',
  'dark',
  'love',
  'life',
  'home',
  'show',
  'movie',
  'series',
  'part',
  'season',
  'eva',
  're0',
]);

function cleanAliasCandidate(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^[【\[「『《]+/, '')
    .replace(/[】\]」』》]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isChineseAlias(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

function isPureKanaOrHangul(text: string): boolean {
  return !isChineseAlias(text) && /[\u3040-\u30ff\uac00-\ud7af]/.test(text) && !/[A-Za-z]{4,}/.test(text);
}

function isSafeAliasCandidate(raw: string, opts?: { allowShortLatin?: boolean }): boolean {
  const cleaned = cleanAliasCandidate(raw);
  if (!cleaned || cleaned.length > 36) return false;
  if (/^\d{2,6}$/.test(cleaned)) return false;
  if (/(?:1080p|2160p|4k|hdr|bdrip|web-?dl|第\s*\d+\s*[季集话]|season\s*\d+|完整版|未删减|粤语版|国语版)/i.test(cleaned)) {
    return false;
  }
  const norm = normalizeText(cleaned);
  if (!norm || GENERIC_SEARCH_ALIAS_BLOCKLIST.has(norm) || GENERIC_SEARCH_ALIAS_BLOCKLIST.has(cleaned.toLowerCase())) {
    return false;
  }
  const cjkCount = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length;
  if (cjkCount > 0) {
    // Require at least 2 CJK chars (e.g. "死神", "龙珠", "魔戒", "三体", "沙丘", "海贼王")
    return cjkCount >= 2;
  }
  // Reject non-Chinese non-Latin scripts (pure Japanese kana / Korean hangul / Cyrillic / Arabic) for Chinese PanSou search
  if (isPureKanaOrHangul(cleaned)) return false;
  const latinLetters = (cleaned.match(/[A-Za-z]/g) || []).length;
  if (latinLetters === 0) return false;
  const nonAscii = (cleaned.match(/[^\x00-\x7f]/g) || []).length;
  if (nonAscii > 2 && latinLetters < 4) return false;
  if (opts?.allowShortLatin) return latinLetters >= 4;
  // For Latin aliases, require >= 2 significant words OR >= 6 letters to avoid noisy generic words
  const words = cleaned.split(/[\s:：\-–—×·]+/).filter((w) => /[A-Za-z]{2,}/.test(w));
  return words.length >= 2 || latinLetters >= 6;
}

/**
 * Splits a comma/slash-delimited alias string into clean unique entries.
 */
export function splitAliasList(alias?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(alias || '').split(/[,，/|｜;；]/)) {
    const cleaned = part.trim();
    const key = normalizeText(cleaned);
    if (!cleaned || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

/**
 * Extracts safe, high-signal Chinese & mainstream English aliases from built-in synonym groups
 * and official TMDB `/alternative_titles`, filtering out foreign/noisy/redundant entries.
 */
export function extractSafeTmdbAliases(params: {
  primaryTitle: string;
  originalTitle?: string;
  tmdbAltTitles?: string[];
  existingAlias?: string;
  maxAutoAliases?: number;
}): string[] {
  const primary = String(params.primaryTitle || '').trim();
  const primaryFold = foldTradSimpForSearchDedup(primary);
  const maxAuto = Math.max(1, Math.min(10, params.maxAutoAliases ?? 5));

  const seenExact = new Set<string>();
  const seenFold = new Set<string>();
  if (primary) {
    seenExact.add(normalizeText(primary));
    seenFold.add(primaryFold);
  }
  for (const existing of splitAliasList(params.existingAlias)) {
    seenExact.add(normalizeText(existing));
    seenFold.add(foldTradSimpForSearchDedup(existing));
  }

  const cjkOut: string[] = [];
  const latinOut: string[] = [];

  const consider = (raw: string, allowLatin: boolean) => {
    const cleaned = cleanAliasCandidate(raw);
    if (!isSafeAliasCandidate(cleaned)) return;
    const exactKey = normalizeText(cleaned);
    const foldKey = foldTradSimpForSearchDedup(cleaned);
    if (!exactKey || !foldKey || seenExact.has(exactKey) || seenFold.has(foldKey)) return;

    if (isChineseAlias(cleaned)) {
      if (cjkOut.length >= maxAuto) return;
      seenExact.add(exactKey);
      seenFold.add(foldKey);
      cjkOut.push(cleaned);
    } else if (allowLatin && latinOut.length < 1) {
      seenExact.add(exactKey);
      seenFold.add(foldKey);
      latinOut.push(cleaned);
    }
  };

  // 1. Canonical built-in synonyms (Simplified Chinese first, then others)
  const builtins = getBuiltinTitleSynonyms(primary);
  for (const b of builtins) {
    if (isChineseAlias(b) && !hasTradChars(b)) consider(b, false);
  }
  for (const b of builtins) {
    if (isChineseAlias(b)) consider(b, false);
  }

  // 2. Official TMDB alternative_titles (already sorted CN -> HK -> TW -> SG -> US/GB -> JP/KR)
  const tmdbAlts = Array.isArray(params.tmdbAltTitles) ? params.tmdbAltTitles : [];
  // Prefer Simplified Chinese concise titles first, then HK/TW Chinese aliases
  const tmdbCjkSimp = tmdbAlts.filter((t) => isChineseAlias(t) && !hasTradChars(t) && cleanAliasCandidate(t).length <= 16);
  const tmdbCjkOther = tmdbAlts.filter((t) => isChineseAlias(t) && cleanAliasCandidate(t).length <= 20);
  for (const t of tmdbCjkSimp) consider(t, false);
  for (const t of tmdbCjkOther) consider(t, false);

  // 3. Clean English/Latin alias from built-ins, originalTitle, or TMDB alt titles (at most 1)
  for (const b of builtins) {
    if (!isChineseAlias(b)) consider(b, true);
  }
  if (params.originalTitle) {
    consider(params.originalTitle, true);
  }
  for (const t of tmdbAlts) {
    if (!isChineseAlias(t)) consider(t, true);
  }

  return [...cjkOut, ...latinOut].slice(0, maxAuto);
}

/**
 * Merges user-entered aliases with newly discovered safe aliases without duplicating or erasing user entries.
 */
export function mergeAliasStrings(existingAlias: string | undefined, extraAliases: string[], maxTotal = 8): string {
  const out: string[] = [];
  const seenExact = new Set<string>();
  for (const raw of [...splitAliasList(existingAlias), ...extraAliases]) {
    const cleaned = raw.trim();
    const k = normalizeText(cleaned);
    if (!cleaned || !k || seenExact.has(k)) continue;
    seenExact.add(k);
    out.push(cleaned);
    if (out.length >= maxTotal) break;
  }
  return out.join(', ');
}

/**
 * Builds the deduplicated ordered list of PanSou search keywords for a title.
 * Always keeps the canonical TMDB title first, and proactively adds high-signal Chinese alternate
 * titles (user aliases, built-in canonical synonyms like 航海王 -> 海贼王, and TMDB alternative_titles)
 * so PanSou discovery is never blind to uploader naming conventions while staying rate-limit friendly.
 */
export function buildPanSouSearchKeywords(params: {
  primaryTitle: string;
  alias?: string;
  tmdbAltTitles?: string[];
  region?: MediaRegion | string;
  maxKeywords?: number;
}): string[] {
  const primary = String(params.primaryTitle || '').trim();
  if (!primary) return [];
  const maxKeywords = Math.max(1, Math.min(5, params.maxKeywords ?? 3));

  const out: string[] = [primary];
  const seenExact = new Set<string>([normalizeText(primary)]);
  const seenFold = new Set<string>([foldTradSimpForSearchDedup(primary)]);

  const tryPush = (raw: string, opts?: { allowShortLatin?: boolean }): boolean => {
    if (out.length >= maxKeywords) return false;
    const cleaned = cleanAliasCandidate(raw);
    if (!isSafeAliasCandidate(cleaned, opts)) return false;
    const exactKey = normalizeText(cleaned);
    const foldKey = foldTradSimpForSearchDedup(cleaned);
    if (!exactKey || !foldKey || seenExact.has(exactKey) || seenFold.has(foldKey)) return false;
    seenExact.add(exactKey);
    seenFold.add(foldKey);
    out.push(cleaned);
    return true;
  };

  // Strip decorative punctuation variant if primary has middle dots / brackets (e.g. "【我推的孩子】" -> "我推的孩子")
  const primaryCleaned = cleanAliasCandidate(primary);
  if (primaryCleaned && primaryCleaned !== primary && normalizeText(primaryCleaned) !== normalizeText(primary)) {
    tryPush(primaryCleaned);
  }

  const userAliases = splitAliasList(params.alias);

  // 1. User-configured Chinese aliases (highest priority after primary)
  for (const a of userAliases) {
    if (isChineseAlias(a)) tryPush(a);
  }

  // 2. Canonical built-in Simplified Chinese synonyms (e.g. 航海王 -> 海贼王, 境·界 -> 死神, 链锯人 -> 电锯人)
  const builtins = getBuiltinTitleSynonyms(primary);
  for (const b of builtins) {
    if (isChineseAlias(b) && !hasTradChars(b)) tryPush(b);
  }
  for (const b of builtins) {
    if (isChineseAlias(b)) tryPush(b);
  }

  // 3. Verified TMDB Chinese alternative titles (CN/HK/TW/SG, concise Simplified first)
  const tmdbAlts = Array.isArray(params.tmdbAltTitles) ? params.tmdbAltTitles : [];
  const tmdbCjkSimp = tmdbAlts.filter(
    (t) => isChineseAlias(t) && !hasTradChars(t) && cleanAliasCandidate(t).length <= 16
  );
  const tmdbCjkOther = tmdbAlts.filter((t) => isChineseAlias(t) && cleanAliasCandidate(t).length <= 18);
  for (const t of tmdbCjkSimp) tryPush(t);
  for (const t of tmdbCjkOther) tryPush(t);

  // 4. Clean English/Latin alias ONLY when helpful (avoid querying useless English titles for domestic Chinese shows)
  const isDomesticChinese = params.region === '华语';
  if (!isDomesticChinese && out.length < Math.min(2, maxKeywords)) {
    for (const a of userAliases) {
      if (!isChineseAlias(a) && tryPush(a, { allowShortLatin: false })) break;
    }
    if (out.length < Math.min(2, maxKeywords)) {
      for (const b of builtins) {
        if (!isChineseAlias(b) && tryPush(b, { allowShortLatin: false })) break;
      }
    }
    if (out.length < Math.min(2, maxKeywords)) {
      for (const t of tmdbAlts) {
        if (!isChineseAlias(t) && tryPush(t, { allowShortLatin: false })) break;
      }
    }
  }

  return out;
}

/**
 * Pure format/edition words that PanSou uploaders sometimes glue directly after a CJK title
 * without a space (e.g. "海贼王动画", "凡人修仙传国漫"). These are NOT distinct work-title nouns.
 * Distinct nouns/suffixes like "女" (海贼王女), "来了" (死神来了), "记" (遮天记), "超" (龙珠超),
 * "外传"/"前传"/"博人传"/"剧场版" are intentionally excluded so they trigger a collision guard.
 */
const BENIGN_ATTACHED_CJK_SUFFIX_RE =
  /^(?:动漫版?|动画版?|真人版?|电视剧版?|剧版|国漫|日漫|番剧|重制版?|修复版?|加长版?|典藏版?|纪念版?|完结版?|更新中?)$/;

function extractCjkRuns(spacedText: string): string[] {
  return spacedText.match(/[\u4e00-\u9fff]{2,}/g) || [];
}

/**
 * Detects CJK compound-title false inclusions such as:
 * - "海贼王" vs "海贼王女" (extra directly-attached CJK char "女" changes the work!)
 * - "死神" vs "死神来了" (extra directly-attached CJK chars "来了")
 * - "遮天" vs "遮天记" (extra directly-attached CJK char "记")
 * - "龙珠" vs "龙珠超" (extra directly-attached CJK char "超")
 * - "火影忍者" vs "火影忍者博人传"
 *
 * Preserves legitimate PanSou share notes where metadata follows a space/bracket/punctuation
 * separator (e.g. "海贼王 1080P 全集", "海贼王 [更新至1120集]", "海贼王 - 动画").
 */
export function hasAttachedCjkTitleCollision(
  strippedCand: string,
  rawVariant: string,
  normCand: string,
  nc: string
): boolean {
  if (!normCand || !nc || normCand === nc) return false;
  const candCjkCount = (normCand.match(/[\u4e00-\u9fff]/g) || []).length;
  const varCjkCount = (nc.match(/[\u4e00-\u9fff]/g) || []).length;
  if (candCjkCount < 2 || varCjkCount < 2) return false;

  const candRuns = extractCjkRuns(strippedCand);
  const varStripped = stripTitleNoiseForSimilarity(rawVariant);
  const varRuns = extractCjkRuns(varStripped);
  if (candRuns.length === 0 || varRuns.length === 0) return false;

  const isSingleCjkTitle = (runs: string[], normAll: string): string | null => {
    if (runs.length === 1 && runs[0] === normAll) return runs[0];
    return null;
  };

  // Direction 1: Variant is a pure CJK title (e.g. "海贼王") and candidate has a longer attached CJK run
  // (e.g. "海贼王女", "死神来了", "遮天记") without also containing the standalone token "海贼王"
  const varCore = isSingleCjkTitle(varRuns, nc);
  if (varCore) {
    const hasStandaloneMatch = candRuns.some((r) => r === varCore);
    if (!hasStandaloneMatch) {
      for (const run of candRuns) {
        if (run.length > varCore.length && run.includes(varCore)) {
          const idx = run.indexOf(varCore);
          const before = run.slice(0, idx);
          const after = run.slice(idx + varCore.length);
          const benignOnly = !before && BENIGN_ATTACHED_CJK_SUFFIX_RE.test(after);
          if (!benignOnly) return true;
        }
      }
    }
  }

  // Direction 2: Candidate is a pure CJK title (e.g. "海贼王") and variant has a longer attached CJK run
  // (e.g. "海贼王女", "死神来了", "遮天记")
  const candCore = isSingleCjkTitle(candRuns, normCand);
  if (candCore) {
    const hasStandaloneMatch = varRuns.some((r) => r === candCore);
    if (!hasStandaloneMatch) {
      for (const run of varRuns) {
        if (run.length > candCore.length && run.includes(candCore)) {
          const idx = run.indexOf(candCore);
          const before = run.slice(0, idx);
          const after = run.slice(idx + candCore.length);
          const benignOnly = !before && BENIGN_ATTACHED_CJK_SUFFIX_RE.test(after);
          if (!benignOnly) return true;
        }
      }
    }
  }

  return false;
}

function expandSubTitleVariants(
  subTitle: string,
  alias = ''
): Array<{ text: string; label: string; weight: number }> {
  const rawNames = [
    subTitle,
    ...String(alias || '')
      .split(/[,，/|｜;；]/)
      .map((s) => s.trim())
      .filter(Boolean),
  ];
  const out: Array<{ text: string; label: string; weight: number }> = [];
  const seen = new Set<string>();
  const pushVariant = (text: string, label: string, weight: number) => {
    const clean = text.trim();
    const key = `${normalizeText(clean)}:${weight}`;
    if (!clean || seen.has(key)) return;
    seen.add(key);
    out.push({ text: clean, label, weight });
  };

  for (const rawName of rawNames) {
    if (!rawName.trim()) continue;
    pushVariant(rawName, rawName, 1.0);
    // Exact-match bidirectional canonical synonym expansion (e.g. 航海王 <-> 海贼王 <-> ONE PIECE)
    const syns = getBuiltinTitleSynonyms(rawName);
    for (const syn of syns) {
      pushVariant(syn, rawName, 0.99);
    }
    // Split colon-subtitle forms like "复仇者联盟4：终局之战" or "Avengers: Endgame"
    const colonIdx = rawName.search(/[:：]/);
    if (colonIdx > 0) {
      const mainPart = rawName.slice(0, colonIdx).trim();
      const subPart = rawName.slice(colonIdx + 1).trim();
      const mainCjk = (mainPart.match(/[\u4e00-\u9fff]/g) || []).length;
      const mainNormLen = normalizeText(mainPart).length;
      if (mainCjk >= 3 || mainNormLen >= 5) {
        pushVariant(mainPart, rawName, 0.96);
      }
      const subCjk = (subPart.match(/[\u4e00-\u9fff]/g) || []).length;
      const subNormLen = normalizeText(subPart).length;
      if (subCjk >= 3 || subNormLen >= 6) {
        pushVariant(subPart, rawName, 0.86);
      }
    }
    // Split space-delimited theatrical/special subtitle forms like "完美世界剧场版 火之灰烬" -> "完美世界剧场版" + "火之灰烬"
    const spaceSubMatch = rawName.match(/^(.{2,}?(?:剧场版|大电影|电影版|特别篇))\s+(.{2,})$/);
    if (spaceSubMatch) {
      const mainPart = spaceSubMatch[1].trim();
      const subPart = spaceSubMatch[2].trim();
      const mainCjk = (mainPart.match(/[\u4e00-\u9fff]/g) || []).length;
      if (mainCjk >= 4) {
        pushVariant(mainPart, rawName, 0.94);
      }
      const subCjk = (subPart.match(/[\u4e00-\u9fff]/g) || []).length;
      if (subCjk >= 3) {
        pushVariant(subPart, rawName, 0.84);
      }
    }
  }
  return out;
}

function scoreCandidateTitleMatch(
  candidateText: string,
  subTitle: string,
  alias = '',
  customReplaceRules: Array<[string, string]> = []
): { score: number; matchedBy: string } {
  const stripped = stripTitleNoiseForSimilarity(candidateText, customReplaceRules);
  const normCand = normalizeText(stripped);
  if (!normCand) return { score: 0, matchedBy: subTitle };
  const foldedCand = fuzzyHomophoneFold(normCand);
  const candSeq = extractTrailingSequelNum(normCand);
  const candLatinSet = new Set(extractSignificantLatinWords(stripped));
  const variants = expandSubTitleVariants(subTitle, alias);

  const subMetaAll = `${subTitle} ${alias}`;
  // Detect unrelated franchise colon-prefix in candidate (e.g. "权力的游戏前传：龙族" when searching for "龙族")
  const candColonParts = stripped.split(/[:：]/).map((s) => s.trim()).filter(Boolean);
  const candColonPrefix = candColonParts.length >= 2 ? candColonParts[0] : '';
  const candPrefixNorm = normalizeText(candColonPrefix);
  const candPrefixIsSubstantive =
    candPrefixNorm.length >= 2 &&
    !isNoiseOrEpisodeRangeTitle(candColonPrefix) &&
    !isStructuralFolderName(candColonPrefix) &&
    !isGenericCompanionContainerFolder(candColonPrefix);

  let best = 0;
  let matchedBy = subTitle;

  for (const variant of variants) {
    const nc = normalizeText(variant.text);
    if (!nc) continue;
    const ncSeq = extractTrailingSequelNum(nc);
    const sequelDiffOnSameStem =
      ncSeq.num !== null &&
      candSeq.num !== null &&
      ncSeq.num !== candSeq.num &&
      ncSeq.stem === candSeq.stem;
    const inclusionSequelConflict = hasTrailingSequelCollisionInInclusion(normCand, nc, subMetaAll);
    const attachedCjkCollision = hasAttachedCjkTitleCollision(stripped, variant.text, normCand, nc);

    // If candidate has a substantive franchise prefix before colon (e.g. "权力的游戏前传：龙族")
    // that does NOT match this variant (nor any synonym/alias prefix), and variant is only matching after the colon:
    let colonPrefixConflict = false;
    if (candPrefixIsSubstantive && !variant.text.includes(':') && !variant.text.includes('：')) {
      const prefixMatchesSub = variants.some((v) => {
        const vn = normalizeText(v.text);
        if (!vn) return false;
        return candPrefixNorm.includes(vn) || vn.includes(candPrefixNorm) || diceSimilarity(candPrefixNorm, vn) >= 0.6;
      });
      if (!prefixMatchesSub && !candPrefixNorm.includes(nc)) {
        colonPrefixConflict = true;
      }
    }

    let sim = diceSimilarity(nc, normCand);
    if (normCand.includes(nc) && !inclusionSequelConflict && !attachedCjkCollision && !colonPrefixConflict) {
      const coverage = nc.length / Math.max(nc.length, normCand.length);
      if (nc.length <= 3 && coverage < 0.25 && !normCand.startsWith(nc)) {
        // Guard short 2-3 char titles buried deep inside a long unrelated sentence from blindly auto-transferring
        sim = Math.max(sim, 0.58 + 0.45 * coverage);
      } else {
        sim = Math.max(sim, 0.78 + 0.22 * coverage);
      }
    }

    // Homophone-aware fallback for anti-censorship substitutions (e.g. 🩸落大🦌 -> 血落大鹿 ~= 血洛大陆)
    const fc = fuzzyHomophoneFold(nc);
    if (fc && foldedCand && !attachedCjkCollision && !colonPrefixConflict) {
      const foldedCollision = hasTrailingSequelCollisionInInclusion(foldedCand, fc, subMetaAll);
      let fSim = diceSimilarity(fc, foldedCand) * 0.94;
      if (foldedCand.includes(fc) && !foldedCollision) {
        const coverage = fc.length / Math.max(fc.length, foldedCand.length);
        if (fc.length <= 3 && coverage < 0.25 && !foldedCand.startsWith(fc)) {
          fSim = Math.max(fSim, (0.56 + 0.42 * coverage) * 0.95);
        } else {
          fSim = Math.max(fSim, (0.76 + 0.2 * coverage) * 0.95);
        }
      }
      if (fSim > sim) sim = fSim;
    }

    // English word-token overlap (e.g. "Avengers: Endgame" <-> "Avengers.Endgame4.2019.2160p...")
    const varLatinWords = extractSignificantLatinWords(variant.text);
    if (
      !sequelDiffOnSameStem &&
      !inclusionSequelConflict &&
      !attachedCjkCollision &&
      !colonPrefixConflict &&
      varLatinWords.length > 0 &&
      candLatinSet.size > 0
    ) {
      const hitCount = varLatinWords.filter((w) => candLatinSet.has(w)).length;
      if (varLatinWords.length >= 2 && hitCount === varLatinWords.length) {
        const tokenCov = hitCount / Math.max(hitCount, candLatinSet.size);
        sim = Math.max(sim, 0.88 + 0.08 * tokenCov);
      } else if (varLatinWords.length === 1 && hitCount === 1 && varLatinWords[0].length >= 7) {
        sim = Math.max(sim, 0.84);
      }
    }

    sim *= variant.weight;
    if (attachedCjkCollision) {
      // Strictly cap compound CJK title collisions (e.g. 海贼王 vs 海贼王女, 死神 vs 死神来了, 遮天 vs 遮天记)
      // well below every acceptance threshold (0.58 / 0.65 / 0.72)
      sim = Math.min(sim, 0.36);
    } else if (colonPrefixConflict) {
      // Strictly cap unrelated-franchise colon prefix collisions (e.g. 权力的游戏前传：龙族 vs 龙族)
      sim = Math.min(sim, 0.42);
    } else if (sequelDiffOnSameStem) {
      sim = Math.min(sim, 0.5);
    } else if (inclusionSequelConflict) {
      sim = Math.min(sim, 0.56);
    }

    if (sim > best) {
      best = sim;
      matchedBy = variant.label;
    }
  }

  return { score: Math.round(best * 100) / 100, matchedBy };
}

export function computeTitleSimilarityFast(
  candidateText: string,
  subTitle: string,
  alias = '',
  customReplaceRules: Array<[string, string]> = []
): number {
  return scoreCandidateTitleMatch(candidateText, subTitle, alias, customReplaceRules).score;
}

function countSharedCjkChars(a: string, b: string): number {
  const setA = new Set((a.match(/[\u4e00-\u9fff]/g) || []));
  const setB = new Set((b.match(/[\u4e00-\u9fff]/g) || []));
  let shared = 0;
  for (const ch of setA) {
    if (setB.has(ch)) shared += 1;
  }
  return shared;
}

function extractExplicitYearFromText(text: string): string {
  const noDates = String(text || '').replace(/(?:^|[^\d])(?:19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}(?!\d)/g, ' ');
  const ym = noDates.match(/(?:^|[^\d])(19[5-9]\d|20[0-3]\d)(?![\dxXpPkKmMgG])/);
  return ym ? ym[1] : '';
}

export interface ShareVideoOwnershipInput {
  id: string;
  relFolders: string[];
  fileName: string;
}

export interface ShareOwnershipSubRef {
  id: number;
  title: string;
  alias?: string;
  year?: string;
  status: SubStatus;
  mediaType: MediaType;
  category?: MediaCategory;
  subCategory?: string;
  hasCrossFormatCounterpart?: boolean;
  counterpartYear?: string;
}

export type ShareExcludeReason =
  | 'format_year_conflict'
  | 'matched_other_done_sub'
  | 'unrelated_franchise'
  | 'multi_show_other';

export type ShareVideoDecision =
  | { action: 'keep_target' }
  | { action: 'route_other_sub'; matchedSubId: number; matchedTitle: string; routedDoneSub?: boolean }
  | {
      action: 'discover_companion';
      rawFolderName: string;
      cleanedTitle: string;
      mediaTypeGuess: MediaType;
      relationReason: string;
      franchisePrefix?: string;
      specialSubtitle?: string;
      partIndex?: number | null;
    }
  | {
      action: 'exclude_unrelated';
      rawFolderName: string;
      cleanedTitle: string;
      excludeReason?: ShareExcludeReason;
      excludeDetail?: string;
    };

export interface ShareOwnershipAnalysis {
  decisions: Map<string, ShareVideoDecision>;
  excludedFolders: string[];
  excludeReasonSummary: string;
  discoveredGroups: Array<{
    rawFolderName: string;
    cleanedTitle: string;
    year?: string;
    mediaTypeGuess: MediaType;
    fileCount: number;
    relationReason: string;
    franchisePrefix?: string;
    specialSubtitle?: string;
  }>;
}

export function hasShareEntryFormatOrYearConflict(
  sampleText: string,
  sub: ShareOwnershipSubRef
): boolean {
  const text = String(sampleText || '');
  if (!text) return false;
  const subAllowsShortDrama = SHORT_DRAMA_HINT_RE.test(`${sub.title} ${sub.alias || ''}`);
  if (SHORT_DRAMA_HINT_RE.test(text) && !subAllowsShortDrama) return true;

  const hasLiveAction = LIVE_ACTION_RESOURCE_HINT_RE.test(text);
  const hasAnime = ANIME_TEXT_HINT_RE.test(text);
  const hasMultiSeason = MULTI_SEASON_HINT_RE.test(text);
  const entYearStr = extractExplicitYearFromText(text);

  // Reject clearly episodic TV files/folders when subscribed to a standalone Movie
  if (
    sub.mediaType === 'movie' &&
    (EPISODIC_FILE_RE.test(text) || /(?:更新至|更至|连载至)\s*第?\s*\d{1,5}|全\s*第?\s*\d{1,5}\s*[集话期回]/i.test(text))
  ) {
    return true;
  }

  if (sub.hasCrossFormatCounterpart && sub.counterpartYear && sub.counterpartYear !== sub.year) {
    const cleanCpYear = sub.counterpartYear.trim();
    const hasCounterpartYear = cleanCpYear
      ? new RegExp(`(?<!\\d)${cleanCpYear.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`).test(text)
      : false;
    if (hasCounterpartYear) {
      if (sub.category === '动漫' && !hasAnime) return true;
      if (sub.category === '剧集' && !hasLiveAction) return true;
    }
  }

  const isAnimatedMovie = sub.category === '电影' && sub.subCategory === '动画电影';

  if (sub.category === '动漫') {
    if (hasLiveAction && !hasAnime) return true;
    const subY = parseInt(sub.year || '', 10);
    const entY = entYearStr ? parseInt(entYearStr, 10) : NaN;
    const isInSeriesSpecialOrSeason =
      SPECIAL_STRONG_RE.test(text) || IN_SERIES_SEASON_OR_SPECIAL_RE.test(text);
    // Long-running anime TV series (e.g. One Piece 1999-2026, Detective Conan 1996-2026) legitimately
    // have later-year seasons & specials (and pilot specials 1 year prior). Never reject specials or
    // ongoing TV anime episodes purely by year gap unless there is a known cross-format counterpart!
    if (
      Number.isFinite(subY) &&
      Number.isFinite(entY) &&
      !hasAnime &&
      !hasMultiSeason &&
      !isInSeriesSpecialOrSeason
    ) {
      if (sub.mediaType === 'tv') {
        if (entY < subY - 1) return true;
      } else if (entY < subY || entY - subY >= 2) {
        return true;
      }
    }
  } else if (sub.category === '剧集' || sub.category === '电影') {
    if (isAnimatedMovie) {
      if (hasLiveAction && !hasAnime) return true;
    } else if (hasAnime && !hasLiveAction) {
      return true;
    }
    const subY = parseInt(sub.year || '', 10);
    const entY = entYearStr ? parseInt(entYearStr, 10) : NaN;
    const isTvSpecial =
      sub.mediaType === 'tv' && (SPECIAL_STRONG_RE.test(text) || IN_SERIES_SEASON_OR_SPECIAL_RE.test(text));
    if (Number.isFinite(subY) && Number.isFinite(entY) && !hasMultiSeason && !isTvSpecial) {
      if (Math.abs(entY - subY) >= 2) return true;
    }
  }
  return false;
}

function scoreOtherSubForEntry(
  sampleText: string,
  sub: ShareOwnershipSubRef,
  customReplaceRules: Array<[string, string]>
): number {
  let sim = computeTitleSimilarityFast(sampleText, sub.title, sub.alias || '', customReplaceRules);
  if (sim < 0.65) return sim;
  if (hasShareEntryFormatOrYearConflict(sampleText, sub)) {
    return Math.max(0, sim - 0.55);
  }
  const hasLiveAction = LIVE_ACTION_RESOURCE_HINT_RE.test(sampleText);
  const hasAnime = ANIME_TEXT_HINT_RE.test(sampleText);
  const isAnimatedMovie = sub.category === '电影' && sub.subCategory === '动画电影';
  if ((sub.category === '动漫' || isAnimatedMovie) && hasAnime && !hasLiveAction) sim += 0.14;
  if ((sub.category === '剧集' || (sub.category === '电影' && !isAnimatedMovie)) && hasLiveAction && !hasAnime) {
    sim += 0.14;
  }
  const ym = sampleText.match(/\b(19\d{2}|20\d{2})\b/);
  if (ym && sub.year && ym[1] === sub.year) sim += 0.1;
  return Math.min(1.2, sim);
}

/**
 * Scores a short inner movie title inside a franchise pack (e.g. "终极决战.mp4" inside
 * "猪猪侠/！电影+最新2023大电影/") against a full TMDB subscription title (e.g. "猪猪侠之终极决战").
 * Only boosts when the full subscription title starts with a franchise prefix present in contextText
 * AND contains the cleaned inner title (>=3 CJK chars or >=5 chars).
 */
function computeContainerScopedTitleMatch(
  cleanedTitle: string,
  contextText: string,
  subTitle: string,
  alias = '',
  customReplaceRules: Array<[string, string]> = []
): number {
  let sim = computeTitleSimilarityFast(cleanedTitle, subTitle, alias, customReplaceRules);
  const normCleaned = normalizeText(cleanedTitle);
  const cjkLen = (normCleaned.match(/[\u4e00-\u9fff]/g) || []).length;
  const normContext = normalizeText(contextText);
  if (!normContext || (cjkLen < 3 && normCleaned.length < 5)) return sim;

  const subNames = [
    subTitle,
    ...String(alias || '')
      .split(/[,，/|｜;；]/)
      .map((s) => s.trim())
      .filter(Boolean),
  ];
  for (const name of subNames) {
    const normSub = normalizeText(name);
    if (!normSub || normSub.length <= normCleaned.length) continue;
    const idx = normSub.indexOf(normCleaned);
    if (idx <= 0) continue;
    const rawPrefix = normSub.slice(0, idx);
    const franchisePrefix = rawPrefix
      .replace(/(?:之|的|大电影|剧场版|电影版|动画电影|系列)+$/g, '')
      .replace(/^新/, '');
    if (franchisePrefix.length >= 2 && normContext.includes(franchisePrefix)) {
      const coverage = normCleaned.length / normSub.length;
      sim = Math.max(sim, Math.round((0.86 + 0.1 * coverage) * 100) / 100);
    }
  }
  return sim;
}

function hasStrictCrossFormatConflict(sampleText: string, sub: ShareOwnershipSubRef): boolean {
  const text = String(sampleText || '');
  if (!text) return false;
  const subAllowsShortDrama = SHORT_DRAMA_HINT_RE.test(`${sub.title} ${sub.alias || ''}`);
  if (SHORT_DRAMA_HINT_RE.test(text) && !subAllowsShortDrama) return true;
  const hasLiveAction = LIVE_ACTION_RESOURCE_HINT_RE.test(text);
  const hasAnime = ANIME_TEXT_HINT_RE.test(text);
  const isAnimatedMovie = sub.category === '电影' && sub.subCategory === '动画电影';
  if (sub.category === '动漫' || isAnimatedMovie) {
    if (hasLiveAction && !hasAnime) return true;
  } else if (sub.category === '剧集' || sub.category === '电影') {
    if (hasAnime && !hasLiveAction) return true;
  }
  return false;
}

export interface ShareWorkBucket {
  key: string;
  rawFolderName: string;
  cleanedTitle: string;
  year: string;
  mediaTypeGuess: MediaType;
  inCompanionContainer: boolean;
  entryIds: string[];
  sampleFiles: string[];
}

/**
 * Groups inspected videos from ANY 115/Aliyun share (without requiring a pre-bound subscription)
 * into distinct show/movie work buckets, descending cleanly past structural season folders
 * and generic theatrical/movie container folders (e.g. "海贼王 2000-2019 剧场版合集/剧场版/<14 movies>").
 */
export function extractShareWorkBuckets(params: {
  entries: ShareVideoOwnershipInput[];
  shareTitle?: string;
  shareNote?: string;
  customReplaceRules?: Array<[string, string]>;
}): {
  buckets: ShareWorkBucket[];
  isMultiWorkBundle: boolean;
} {
  const { entries, shareTitle = '', shareNote = '', customReplaceRules = [] } = params;
  if (entries.length === 0) {
    return { buckets: [], isMultiWorkBundle: false };
  }

  const franchiseHintsBase = [shareTitle, shareNote]
    .map((s) => String(s || '').trim())
    .filter(Boolean);

  const map = new Map<
    string,
    {
      key: string;
      rawFolderName: string;
      cleanedTitle: string;
      year: string;
      inCompanionContainer: boolean;
      entryIds: string[];
      sampleFiles: string[];
      episodeSignalCount: number;
    }
  >();

  const EPISODE_NAME_RE = /(?:S\d{1,2}\s*E\d{1,4}|(?:^|[\s._\-\[\(【（])E(?:P)?\d{1,4}(?:$|[\s._\-\]\)】）])|第\s*\d{1,4}\s*[集话話])/i;

  for (const ent of entries) {
    if (BONUS_EXTRA_CLIP_RE.test(ent.fileName)) continue;

    const nonStruct = ent.relFolders.filter((seg) => !isStructuralFolderName(seg));
    const localHints = [...franchiseHintsBase, ...nonStruct.slice(0, -1)];
    const isContainerSeg = (seg: string) => isGenericCompanionContainerFolder(seg, localHints);
    const lastNonStruct = nonStruct[nonStruct.length - 1] || '';
    const isFlatGenericContainer = Boolean(lastNonStruct && isContainerSeg(lastNonStruct));

    let rawFolderName = '';
    let inCompanionContainer = false;
    let key = '__root__';
    let explicitYear = '';

    if (isFlatGenericContainer) {
      inCompanionContainer = true;
      const fileCleaned = cleanTitleForDiscovery(ent.fileName, customReplaceRules);
      rawFolderName = fileCleaned || ent.fileName;
      explicitYear = extractExplicitYearFromText(ent.fileName);
      key = `__flat__::${normalizeText(rawFolderName) || ent.id}`;
    } else {
      const genericIdx = nonStruct.findIndex((seg) => isContainerSeg(seg));
      if (genericIdx >= 0) inCompanionContainer = true;
      const titleFolders = nonStruct.filter((seg) => !isContainerSeg(seg));
      rawFolderName = titleFolders[titleFolders.length - 1] || '';
      if (!rawFolderName) {
        const cleanedFallback = cleanTitleForDiscovery(shareTitle || shareNote || ent.fileName, customReplaceRules);
        rawFolderName = cleanedFallback || shareTitle || ent.fileName;
        explicitYear = extractExplicitYearFromText(`${shareTitle} ${ent.fileName}`);
        key = `__single__::${normalizeText(rawFolderName) || 'root'}`;
      } else {
        explicitYear = extractExplicitYearFromText(rawFolderName) || extractExplicitYearFromText(ent.fileName);
        key = `folder::${normalizeText(rawFolderName) || rawFolderName}`;
      }
    }

    const cleanedTitle = cleanTitleForDiscovery(rawFolderName, customReplaceRules) || rawFolderName;
    if (isNoiseOrEpisodeRangeTitle(cleanedTitle) && shareTitle) {
      const fallbackCleaned = cleanTitleForDiscovery(shareTitle, customReplaceRules);
      if (fallbackCleaned) {
        rawFolderName = shareTitle;
        key = `folder::${normalizeText(fallbackCleaned)}`;
      }
    }

    let rec = map.get(key);
    if (!rec) {
      rec = {
        key,
        rawFolderName,
        cleanedTitle: cleanTitleForDiscovery(rawFolderName, customReplaceRules) || rawFolderName,
        year: explicitYear,
        inCompanionContainer,
        entryIds: [],
        sampleFiles: [],
        episodeSignalCount: 0,
      };
      map.set(key, rec);
    }
    rec.entryIds.push(ent.id);
    if (rec.sampleFiles.length < 5) rec.sampleFiles.push(ent.fileName);
    if (!rec.year) {
      const y = extractExplicitYearFromText(ent.fileName);
      if (y) rec.year = y;
    }
    if (EPISODE_NAME_RE.test(ent.fileName)) {
      rec.episodeSignalCount += 1;
    }
  }

  const buckets: ShareWorkBucket[] = Array.from(map.values()).map((r) => {
    const looksMovie =
      r.inCompanionContainer ||
      /剧场版|电影版|大电影|movie/i.test(`${r.rawFolderName} ${shareTitle}`) ||
      (r.entryIds.length <= 2 && r.episodeSignalCount === 0);
    const mediaTypeGuess: MediaType = looksMovie && r.episodeSignalCount === 0 ? 'movie' : 'tv';
    return {
      key: r.key,
      rawFolderName: r.rawFolderName,
      cleanedTitle: r.cleanedTitle,
      year: r.year,
      mediaTypeGuess,
      inCompanionContainer: r.inCompanionContainer,
      entryIds: r.entryIds,
      sampleFiles: r.sampleFiles,
    };
  });

  // Sort buckets by year then name so collections display chronologically
  buckets.sort((a, b) => {
    if (a.year && b.year && a.year !== b.year) return a.year.localeCompare(b.year);
    return a.rawFolderName.localeCompare(b.rawFolderName, 'zh-Hans-CN', { numeric: true });
  });

  return {
    buckets,
    isMultiWorkBundle: buckets.length >= 2,
  };
}

/**
 * Analyzes unpacked videos from a single PanSou share (115 or Aliyun) to:
 * 1) Keep videos belonging to the target subscription
 * 2) Route subfolder shows matching ANOTHER active subscription directly to that subscription
 * 3) Hold & report companion/franchise/theatrical movie subfolders (e.g. 吞噬星空/🩸落大🦌)
 *    and unpacked movies inside generic companion containers (e.g. ！电影+最新2023大电影)
 *    for user subscription confirmation instead of mis-archiving them
 * 4) Exclude unsubscribed unrelated shows or format/adaptation conflicts (e.g. live-action TV inside an anime sub)
 */
export function analyzeShareVideoOwnership(params: {
  entries: ShareVideoOwnershipInput[];
  targetSub: ShareOwnershipSubRef;
  allSubs: ShareOwnershipSubRef[];
  customReplaceRules?: Array<[string, string]>;
  shareNote?: string;
  shareName?: string;
  /** When true, videos matching another `status === 'done'` subscription are routed to it so quality upgrade (洗版) checks can run. */
  allowUpgradeDoneSubs?: boolean;
}): ShareOwnershipAnalysis {
  const {
    entries,
    targetSub,
    allSubs,
    customReplaceRules = [],
    shareNote = '',
    shareName = '',
    allowUpgradeDoneSubs = true,
  } = params;
  const decisions = new Map<string, ShareVideoDecision>();
  if (entries.length === 0) {
    return { decisions, excludedFolders: [], excludeReasonSummary: '', discoveredGroups: [] };
  }

  // Group entries by their most specific non-structural show folder (or per-movie group inside generic companion containers)
  interface FolderBucket {
    key: string;
    rawFolder: string;
    parentShowFolder: string;
    containerFolder: string;
    inCompanionContainer: boolean;
    isFromFlatContainer: boolean;
    isMainSeriesPack: boolean;
    explicitYear: string;
    cleanedTitle: string;
    entries: ShareVideoOwnershipInput[];
    targetSim: number;
    parentTargetSim: number;
    hasExactTargetYear: boolean;
    bestOtherSub: ShareOwnershipSubRef | null;
    bestOtherSim: number;
    bestOtherExactYear: boolean;
    isCompanionMovieSubfolder: boolean;
  }

  const buckets = new Map<string, FolderBucket>();
  const otherSubs = allSubs.filter((s) => s.id !== targetSub.id);
  const franchiseHintsBase = [
    targetSub.title,
    ...String(targetSub.alias || '')
      .split(/[,，/|｜;；]/)
      .map((s) => s.trim())
      .filter(Boolean),
  ];

  const shareNoteSim = shareNote.trim()
    ? computeTitleSimilarityFast(shareNote, targetSub.title, targetSub.alias || '', customReplaceRules)
    : 0;
  const shareNameSim = shareName.trim()
    ? computeTitleSimilarityFast(shareName, targetSub.title, targetSub.alias || '', customReplaceRules)
    : 0;
  const shareTitleSim = Math.max(shareNoteSim, shareNameSim);

  for (const ent of entries) {
    const nonStruct = ent.relFolders.filter((seg) => !isStructuralFolderName(seg));
    const localFranchiseHints = [
      ...franchiseHintsBase,
      ...nonStruct.slice(0, -1),
    ];
    const isContainerSeg = (seg: string) => isGenericCompanionContainerFolder(seg, localFranchiseHints);
    const lastNonStruct = nonStruct[nonStruct.length - 1] || '';
    const isFlatGenericContainer = Boolean(lastNonStruct && isContainerSeg(lastNonStruct));

    let rawFolder = '';
    let parentShowFolder = '';
    let containerFolder = '';
    let inCompanionContainer = false;
    let isFromFlatContainer = false;
    let entryExplicitYear = '';
    let key = '__root__';

    if (isFlatGenericContainer) {
      // Unpack flat video files inside generic movie/theatrical containers (e.g. "！电影+最新2023大电影",
      // "剧场版", "ONE PIECE 剧场版-内嵌字幕") so individual movies are matched/discovered instead of
      // enqueueing the generic container folder!
      if (BONUS_EXTRA_CLIP_RE.test(ent.fileName)) {
        decisions.set(ent.id, {
          action: 'exclude_unrelated',
          rawFolderName: ent.fileName,
          cleanedTitle: cleanTitleForDiscovery(ent.fileName, customReplaceRules),
          excludeReason: 'format_year_conflict',
          excludeDetail: `跳过影片目录中的 OP/ED/花絮/预告/试看片段（${ent.fileName}）`,
        });
        continue;
      }
      const precedingTitles = nonStruct.slice(0, -1).filter((seg) => !isContainerSeg(seg));
      parentShowFolder = precedingTitles[precedingTitles.length - 1] || '';
      const firstContainer = nonStruct.find((seg) => isContainerSeg(seg)) || lastNonStruct;
      containerFolder = firstContainer;
      inCompanionContainer = true;
      isFromFlatContainer = true;
      const fileCleaned = cleanTitleForDiscovery(ent.fileName, customReplaceRules);
      const fileNorm = normalizeText(fileCleaned);
      rawFolder = fileCleaned || ent.fileName;
      entryExplicitYear = extractExplicitYearFromText(ent.fileName);
      // Merge identical movie titles across nested generic containers (e.g. "剧场版/" and "剧场版/ONE PIECE 剧场版-内嵌字幕/")
      key = `${parentShowFolder}///__companion_file__::${fileNorm || ent.id}`;
    } else {
      const genericIdx = nonStruct.findIndex((seg) => isContainerSeg(seg));
      if (genericIdx >= 0) {
        containerFolder = nonStruct[genericIdx];
        inCompanionContainer = true;
      }
      const titleFolders = nonStruct.filter((seg) => !isContainerSeg(seg));
      rawFolder = titleFolders[titleFolders.length - 1] || '';
      parentShowFolder = titleFolders.length >= 2 ? titleFolders[titleFolders.length - 2] : '';
      key = rawFolder
        ? `${parentShowFolder}///${containerFolder ? `${containerFolder}///` : ''}${rawFolder}`
        : '__root__';
    }

    let bucket = buckets.get(key);
    if (!bucket) {
      const cleanedTitle = rawFolder ? cleanTitleForDiscovery(rawFolder, customReplaceRules) : '';
      const franchiseContext = [parentShowFolder, shareNote, shareName].filter(Boolean).join(' ');
      const targetSim = rawFolder
        ? inCompanionContainer
          ? computeContainerScopedTitleMatch(
              cleanedTitle,
              franchiseContext,
              targetSub.title,
              targetSub.alias || '',
              customReplaceRules
            )
          : computeTitleSimilarityFast(rawFolder, targetSub.title, targetSub.alias || '', customReplaceRules)
        : 1;
      const parentTargetSim = parentShowFolder
        ? computeTitleSimilarityFast(parentShowFolder, targetSub.title, targetSub.alias || '', customReplaceRules)
        : 0;

      // Check if this folder is explicitly a theatrical movie / spinoff subfolder of the SAME IP
      // e.g. "吞噬星空 剧场版 🩸落大🦌" or "吞噬星空/🩸落大🦌"
      // Must NEVER match unrelated franchises like "权力的游戏前传：龙族" for anime "龙族",
      // and must NEVER match pure episode-range/noise folders like "1-80" or "1-110".
      const normTarget = normalizeText(targetSub.title);
      const normCleaned = normalizeText(cleanedTitle);
      const isNoiseFolder = isNoiseOrEpisodeRangeTitle(rawFolder) || isNoiseOrEpisodeRangeTitle(cleanedTitle);
      const hasCompanionKw = COMPANION_KEYWORD_RE.test(rawFolder) || COMPANION_KEYWORD_RE.test(cleanedTitle);
      // Main-series season/special pack (e.g. "灵笼S1（含终章+特别篇）", "一拳超人 Season 02 4K",
      // "鱼人岛篇特别编辑版", "灵笼 终章+特别篇") belongs directly to the subscribed show itself!
      const isMainSeriesSeasonOrSpecialPack =
        !inCompanionContainer &&
        !hasCompanionKw &&
        IN_SERIES_SEASON_OR_SPECIAL_RE.test(rawFolder) &&
        (targetSim >= 0.6 ||
          parentTargetSim >= 0.72 ||
          (Boolean(normTarget) && normCleaned.startsWith(normTarget)));

      const strippedTargetFromCleaned = normTarget ? normCleaned.replace(normTarget, '') : normCleaned;
      const strippedMainSeriesNotes = strippedTargetFromCleaned
        .replace(/(剧场版|电影版|大电影|前传|外传|衍生|特别篇|总集篇|特别编辑版|重制版|人物志|终章|中章|番外篇?|正片|全集|合集|含|movie|ova\d*|oad\d*|sp\d*|season\d+|s\d{1,2}|第?[0-9一二三四五六七八九十]+[季部卷])/gi, '')
        .trim();
      const hasDistinctSpinoffSubtitle = strippedMainSeriesNotes.length >= 2;

      const kwMatch = cleanedTitle.match(COMPANION_KEYWORD_RE);
      let passesSameIpCheck = false;
      if (kwMatch && !isNoiseFolder) {
        const kwIdx = cleanedTitle.search(COMPANION_KEYWORD_RE);
        const prefixBeforeKw = kwIdx > 0 ? cleanedTitle.slice(0, kwIdx).replace(/[:：\-—·\s]+$/g, '').trim() : '';
        if (prefixBeforeKw.length >= 2) {
          // If a franchise name appears BEFORE "前传/剧场版/外传" (e.g. "权力的游戏前传：龙族"),
          // that franchise prefix MUST match targetSub — otherwise it's a different IP!
          const prefixSim = computeTitleSimilarityFast(
            prefixBeforeKw,
            targetSub.title,
            targetSub.alias || '',
            customReplaceRules
          );
          passesSameIpCheck = prefixSim >= 0.72;
        } else {
          // No prefix before keyword (e.g. "剧场版 血洛大陆"): must sit under targetSub folder OR start with targetSub
          passesSameIpCheck =
            parentTargetSim >= 0.72 ||
            (Boolean(normTarget) && normCleaned.startsWith(normTarget));
        }
      }

      const isSubfolderInsideTarget =
        !isNoiseFolder &&
        !isMainSeriesSeasonOrSpecialPack &&
        parentTargetSim >= 0.72 &&
        targetSim < 0.58 &&
        normCleaned.length >= 2 &&
        !IN_SERIES_SEASON_OR_SPECIAL_RE.test(rawFolder) &&
        !isStructuralFolderName(rawFolder) &&
        !isContainerSeg(rawFolder);

      const isContainerCompanionCandidate =
        inCompanionContainer &&
        !isNoiseFolder &&
        !hasStrictCrossFormatConflict(`${rawFolder} ${ent.fileName}`, targetSub) &&
        normCleaned.length >= 2 &&
        (parentTargetSim >= 0.65 || shareTitleSim >= 0.65 || !parentShowFolder);

      const isCompanionMovieSubfolder = Boolean(
        rawFolder &&
          !isNoiseFolder &&
          !isMainSeriesSeasonOrSpecialPack &&
          targetSub.mediaType === 'tv' &&
          (isContainerCompanionCandidate || (passesSameIpCheck && hasDistinctSpinoffSubtitle) || isSubfolderInsideTarget)
      );

      bucket = {
        key,
        rawFolder,
        parentShowFolder,
        containerFolder,
        inCompanionContainer,
        isFromFlatContainer,
        isMainSeriesPack: isMainSeriesSeasonOrSpecialPack,
        explicitYear: entryExplicitYear,
        cleanedTitle,
        entries: [],
        targetSim,
        parentTargetSim,
        hasExactTargetYear: false,
        bestOtherSub: null,
        bestOtherSim: 0,
        bestOtherExactYear: false,
        isCompanionMovieSubfolder,
      };
      buckets.set(key, bucket);
    } else if (entryExplicitYear && !bucket.explicitYear) {
      bucket.explicitYear = entryExplicitYear;
    }
    bucket.entries.push(ent);
  }

  // Enrich each bucket using sample file names (captures English original titles & exact release years
  // such as "Avengers.Endgame4.2019.2160p..." inside "F 复仇者联盟4 4K REMUX")
  for (const bucket of buckets.values()) {
    const sampleFiles = bucket.entries.slice(0, 3);
    const sampleFileText = sampleFiles.map((e) => e.fileName).join(' ');
    const combinedText = bucket.inCompanionContainer
      ? `${bucket.rawFolder} ${sampleFileText}`.trim()
      : `${bucket.parentShowFolder} ${bucket.rawFolder} ${sampleFileText}`.trim();
    const bucketYear =
      bucket.explicitYear ||
      extractExplicitYearFromText(bucket.rawFolder) ||
      extractExplicitYearFromText(sampleFileText) ||
      (bucket.inCompanionContainer ? '' : extractExplicitYearFromText(bucket.parentShowFolder));
    if (bucketYear && !bucket.explicitYear) {
      bucket.explicitYear = bucketYear;
    }

    const franchiseContext = [targetSub.title, bucket.parentShowFolder, shareNote, shareName]
      .filter(Boolean)
      .join(' ');
    let bestFileTargetSim = 0;
    for (const sf of sampleFiles) {
      const fSim = bucket.inCompanionContainer
        ? computeContainerScopedTitleMatch(
            cleanTitleForDiscovery(sf.fileName, customReplaceRules),
            franchiseContext,
            targetSub.title,
            targetSub.alias || '',
            customReplaceRules
          )
        : computeTitleSimilarityFast(
            sf.fileName,
            targetSub.title,
            targetSub.alias || '',
            customReplaceRules
          );
      if (fSim > bestFileTargetSim) bestFileTargetSim = fSim;
    }

    if (bucket.rawFolder) {
      bucket.targetSim = Math.max(bucket.targetSim, bestFileTargetSim);
    }

    // If a non-container, non-companion-keyword subfolder holds files that strongly match the target TV series
    // (e.g. named season subfolder "01.魔幻猪猡纪" with files "猪猪侠全集 第1集.mp4"), treat it as main series, NOT companion!
    if (
      bucket.isCompanionMovieSubfolder &&
      !bucket.inCompanionContainer &&
      !COMPANION_KEYWORD_RE.test(bucket.rawFolder) &&
      bestFileTargetSim >= 0.72
    ) {
      bucket.isCompanionMovieSubfolder = false;
    }
    // Conversely, if a flat container unexpectedly holds episodic TV files of the target TV series, keep them in target TV!
    if (
      bucket.isCompanionMovieSubfolder &&
      bucket.inCompanionContainer &&
      targetSub.mediaType === 'tv' &&
      !COMPANION_KEYWORD_RE.test(bucket.cleanedTitle) &&
      bucket.entries.some((e) => EPISODIC_FILE_RE.test(e.fileName)) &&
      bestFileTargetSim >= 0.72
    ) {
      bucket.isCompanionMovieSubfolder = false;
    }

    if (Boolean(targetSub.year) && bucketYear === targetSub.year) {
      bucket.hasExactTargetYear = true;
      if (bucket.targetSim >= 0.55) {
        bucket.targetSim = Math.min(1.08, Math.round((bucket.targetSim + 0.08) * 100) / 100);
      }
    }

    if (bucket.rawFolder) {
      let bestOtherSub: ShareOwnershipSubRef | null = null;
      let bestOtherSim = 0;
      let bestOtherExactYear = false;
      for (const os of otherSubs) {
        // Evaluate folder & sample file titles, while ALWAYS checking format/year conflict against combinedText
        // so a 2019 file inside "F 复仇者联盟4 4K REMUX" can NEVER be hijacked by "复仇者联盟 (2012)"!
        let sim = scoreOtherSubForEntry(bucket.rawFolder, os, customReplaceRules);
        if (bucket.inCompanionContainer) {
          const scopedSim = computeContainerScopedTitleMatch(
            bucket.cleanedTitle,
            franchiseContext,
            os.title,
            os.alias || '',
            customReplaceRules
          );
          if (scopedSim > sim) sim = scopedSim;
        }
        for (const sf of sampleFiles) {
          const fSim = scoreOtherSubForEntry(sf.fileName, os, customReplaceRules);
          if (fSim > sim) sim = fSim;
        }
        if (hasShareEntryFormatOrYearConflict(combinedText, os)) {
          sim = Math.max(0, sim - 0.55);
        }
        const exactYear = Boolean(os.year && bucketYear && os.year === bucketYear);
        if (exactYear && sim >= 0.65) {
          sim = Math.min(1.2, sim + 0.08);
        }
        if (sim > bestOtherSim) {
          bestOtherSim = sim;
          bestOtherSub = os;
          bestOtherExactYear = exactYear;
        }
      }
      bucket.bestOtherSub = bestOtherSub;
      bucket.bestOtherSim = Math.round(bestOtherSim * 100) / 100;
      bucket.bestOtherExactYear = bestOtherExactYear;
    }
  }

  const nonRootBuckets = Array.from(buckets.values()).filter((b) => b.rawFolder !== '');
  const hasTargetBucket = nonRootBuckets.some((b) => {
    const checkText = b.inCompanionContainer ? `${b.rawFolder} ${b.explicitYear}`.trim() : b.rawFolder;
    return (
      b.targetSim >= 0.65 &&
      !b.isCompanionMovieSubfolder &&
      !hasShareEntryFormatOrYearConflict(checkText, targetSub)
    );
  });
  const isMultiShowBundle = nonRootBuckets.length >= 2;

  const excludedFoldersSet = new Set<string>();
  const discoveredGroups: ShareOwnershipAnalysis['discoveredGroups'] = [];

  const resolveKeepOrFormatFilter = (bucket: FolderBucket) => {
    for (const e of bucket.entries) {
      // Inside a generic companion container, avoid polluting year checks with the container/bundle's year
      // (e.g. "！电影+最新2023大电影" holds older movies like 2015's "终极决战.mp4")
      const fullPathText = bucket.inCompanionContainer
        ? `${bucket.rawFolder} ${e.fileName}`.trim()
        : [...e.relFolders, e.fileName].join(' ');
      if (hasShareEntryFormatOrYearConflict(fullPathText, targetSub)) {
        // Check if another active subscription cleanly matches this conflicting format/year (e.g. user subscribed to both anime & drama)
        let altSub: ShareOwnershipSubRef | null = null;
        let altSim = 0;
        for (const os of otherSubs) {
          const eligible = os.status === 'active' || (allowUpgradeDoneSubs && os.status === 'done');
          if (!eligible) continue;
          const sim = scoreOtherSubForEntry(fullPathText, os, customReplaceRules);
          if (sim > altSim) {
            altSim = sim;
            altSub = os;
          }
        }
        if (altSub && altSim >= 0.78) {
          decisions.set(e.id, {
            action: 'route_other_sub',
            matchedSubId: altSub.id,
            matchedTitle: altSub.title,
            routedDoneSub: altSub.status === 'done',
          });
        } else {
          const label = bucket.rawFolder || e.fileName;
          excludedFoldersSet.add(label);
          decisions.set(e.id, {
            action: 'exclude_unrelated',
            rawFolderName: label,
            cleanedTitle: bucket.cleanedTitle || e.fileName,
            excludeReason: 'format_year_conflict',
            excludeDetail: `与订阅类型/年份不符（${label}）`,
          });
        }
      } else {
        decisions.set(e.id, { action: 'keep_target' });
      }
    }
  };

  for (const bucket of buckets.values()) {
    // 1. Root-level files with no subfolder -> still check format/year conflict before keeping
    if (!bucket.rawFolder) {
      resolveKeepOrFormatFilter(bucket);
      continue;
    }

    const formatCheckText = bucket.inCompanionContainer
      ? `${bucket.rawFolder} ${bucket.explicitYear}`.trim()
      : `${bucket.parentShowFolder} ${bucket.rawFolder}`.trim();
    const bucketFormatConflict = hasShareEntryFormatOrYearConflict(formatCheckText, targetSub);

    // 1.5 Single-movie / single-bucket strong target confirmation:
    // If target is a movie, this is NOT a multi-show bundle, <= 2 videos, no format/year conflict with target,
    // AND (file/folder year === targetSub.year OR targetSim >= 0.65 OR shareTitleSim >= 0.72),
    // keep for target UNLESS another sub has BOTH an exact year match AND clearly higher title similarity.
    const otherSubClearlyWinsMovie = Boolean(
      bucket.bestOtherSub &&
        bucket.bestOtherExactYear &&
        !bucket.hasExactTargetYear &&
        bucket.bestOtherSim >= 0.82 &&
        bucket.bestOtherSim >= bucket.targetSim + 0.14
    );
    if (
      targetSub.mediaType === 'movie' &&
      !isMultiShowBundle &&
      entries.length <= 2 &&
      !bucketFormatConflict &&
      !otherSubClearlyWinsMovie &&
      (bucket.hasExactTargetYear || bucket.targetSim >= 0.65 || shareTitleSim >= 0.72)
    ) {
      resolveKeepOrFormatFilter(bucket);
      continue;
    }

    // 2. Matches ANOTHER existing subscription strongly (including same-title different-format sub!)
    if (
      bucket.bestOtherSub &&
      bucket.bestOtherSim >= 0.78 &&
      (bucket.bestOtherSim >= bucket.targetSim + 0.14 || bucket.isCompanionMovieSubfolder || bucketFormatConflict)
    ) {
      const canRouteOther =
        bucket.bestOtherSub.status === 'active' ||
        (allowUpgradeDoneSubs && bucket.bestOtherSub.status === 'done');
      if (canRouteOther) {
        for (const e of bucket.entries) {
          decisions.set(e.id, {
            action: 'route_other_sub',
            matchedSubId: bucket.bestOtherSub.id,
            matchedTitle: bucket.bestOtherSub.title,
            routedDoneSub: bucket.bestOtherSub.status === 'done',
          });
        }
      } else {
        // Already-archived / paused subscription — NOT an unrelated show, so do NOT add to excludedFoldersSet
        for (const e of bucket.entries) {
          decisions.set(e.id, {
            action: 'exclude_unrelated',
            rawFolderName: bucket.rawFolder,
            cleanedTitle: bucket.cleanedTitle,
            excludeReason: 'matched_other_done_sub',
            excludeDetail: `归属校验命中其他已归档订阅《${bucket.bestOtherSub.title}》（目录：${bucket.rawFolder}）`,
          });
        }
      }
      continue;
    }

    // 2.5 Hard-exclude folders whose format/year explicitly conflicts with targetSub (e.g. live-action TV folder in anime sub).
    // Companion theatrical movies of a TV show legitimately have different release years from Season 1, so only
    // strict cross-format conflicts (live-action vs anime / short-drama) block companion discovery.
    const effectiveFormatConflict = bucket.isCompanionMovieSubfolder
      ? hasStrictCrossFormatConflict(formatCheckText, targetSub)
      : bucketFormatConflict;
    if (effectiveFormatConflict) {
      excludedFoldersSet.add(bucket.rawFolder);
      for (const e of bucket.entries) {
        decisions.set(e.id, {
          action: 'exclude_unrelated',
          rawFolderName: bucket.rawFolder,
          cleanedTitle: bucket.cleanedTitle,
          excludeReason: 'format_year_conflict',
          excludeDetail: `目录与订阅类型/年份不符（${bucket.rawFolder}）`,
        });
      }
      continue;
    }

    // 3. Explicit companion movie / spinoff subfolder (e.g. 吞噬星空/🩸落大🦌 or 吞噬星空剧场版 血洛大陆)
    // OR individual movie unpacked from a generic companion container (e.g. ！电影+最新2023大电影/终极决战.mp4)
    // Large folders (>16 videos) without explicit companion keyword inside target folder are episode batches, not spinoffs
    if (
      bucket.isCompanionMovieSubfolder &&
      (bucket.inCompanionContainer || COMPANION_KEYWORD_RE.test(bucket.cleanedTitle) || bucket.entries.length <= 16)
    ) {
      const hasEpisodicFiles = bucket.entries.some((e) => EPISODIC_FILE_RE.test(e.fileName));
      const mediaTypeGuess: MediaType = bucket.inCompanionContainer
        ? hasEpisodicFiles && bucket.entries.length >= 3
          ? 'tv'
          : 'movie'
        : COMPANION_KEYWORD_RE.test(bucket.cleanedTitle) || bucket.entries.length <= 2
          ? 'movie'
          : 'tv';
      const displayRawFolder = bucket.containerFolder
        ? `${bucket.containerFolder} / ${bucket.cleanedTitle}`
        : bucket.rawFolder;
      const reason = bucket.containerFolder
        ? `在《${targetSub.title}》资源包「${bucket.containerFolder}」中发现同系列影片《${bucket.cleanedTitle}${bucket.explicitYear ? ` (${bucket.explicitYear})` : ''}》（${bucket.entries.length} 个视频）`
        : `在《${targetSub.title}》资源包中发现同系列衍生/剧场版目录「${bucket.rawFolder}」（识别名：${bucket.cleanedTitle}，${bucket.entries.length} 个视频）`;
      const groupParsed = parseTheatricalSpecialCandidate(bucket.rawFolder || bucket.cleanedTitle);
      discoveredGroups.push({
        rawFolderName: displayRawFolder,
        cleanedTitle: bucket.cleanedTitle,
        year: bucket.explicitYear || undefined,
        mediaTypeGuess,
        fileCount: bucket.entries.length,
        relationReason: reason,
        franchisePrefix: groupParsed.franchisePrefix || targetSub.title,
        specialSubtitle: groupParsed.specialSubtitle || bucket.cleanedTitle,
      });
      for (const e of bucket.entries) {
        const entryParsed = parseTheatricalSpecialCandidate(
          `${bucket.rawFolder || bucket.cleanedTitle} ${e.fileName}`,
          e.fileName,
          bucket.rawFolder || bucket.cleanedTitle
        );
        decisions.set(e.id, {
          action: 'discover_companion',
          rawFolderName: displayRawFolder,
          cleanedTitle: bucket.cleanedTitle,
          mediaTypeGuess,
          relationReason: reason,
          franchisePrefix: entryParsed.franchisePrefix || groupParsed.franchisePrefix || targetSub.title,
          specialSubtitle: entryParsed.specialSubtitle || groupParsed.specialSubtitle || bucket.cleanedTitle,
          partIndex: entryParsed.partIndex,
        });
      }
      continue;
    }

    // 4. Multi-show share bundle where target show IS present, and this bucket does NOT match target
    // Never exclude main-series season/arc/special-edition packs (e.g. "鱼人岛篇特别编辑版") inside target show!
    if (isMultiShowBundle && hasTargetBucket && !bucket.isMainSeriesPack && bucket.targetSim < 0.52) {
      const isNoise =
        isNoiseOrEpisodeRangeTitle(bucket.rawFolder) || isNoiseOrEpisodeRangeTitle(bucket.cleanedTitle);
      const normT = normalizeText(targetSub.title);
      const normC = normalizeText(bucket.cleanedTitle);
      const targetCjkLen = (targetSub.title.match(/[\u4e00-\u9fff]/g) || []).length;
      const sharedCjk = countSharedCjkChars(bucket.cleanedTitle, targetSub.title);
      // Require strong same-IP signal: cleaned title starts with target title OR shares >=3 CJK chars (or full >=2-char title as prefix)
      // NEVER match "权力的游戏前传：龙族" just because it contains "龙族" after a different franchise prefix!
      const colonParts = bucket.cleanedTitle.split(/[:：]/).map((s) => s.trim()).filter(Boolean);
      const hasDifferentFranchisePrefix =
        colonParts.length >= 2 &&
        computeTitleSimilarityFast(colonParts[0], targetSub.title, targetSub.alias || '', customReplaceRules) < 0.55;
      const startsWithTarget = Boolean(normT) && normT.length >= 2 && normC.startsWith(normT);
      const strongIpOverlap =
        !hasDifferentFranchisePrefix &&
        (startsWithTarget || (targetCjkLen >= 3 && sharedCjk >= 3));

      const looksLikeCompanion =
        !isNoise &&
        !bucketFormatConflict &&
        strongIpOverlap &&
        (COMPANION_KEYWORD_RE.test(bucket.cleanedTitle) || bucket.entries.length <= 6);

      if (looksLikeCompanion) {
        const mediaTypeGuess: MediaType =
          COMPANION_KEYWORD_RE.test(bucket.cleanedTitle) || bucket.entries.length <= 2 ? 'movie' : 'tv';
        const displayRawFolder = bucket.containerFolder
          ? `${bucket.containerFolder} / ${bucket.cleanedTitle}`
          : bucket.rawFolder;
        const reason = `在《${targetSub.title}》同分享包中发现同系列衍生/剧场版目录「${displayRawFolder}」（识别名：${bucket.cleanedTitle}，${bucket.entries.length} 个视频）`;
        const groupParsed = parseTheatricalSpecialCandidate(bucket.rawFolder || bucket.cleanedTitle);
        discoveredGroups.push({
          rawFolderName: displayRawFolder,
          cleanedTitle: bucket.cleanedTitle,
          year: bucket.explicitYear || undefined,
          mediaTypeGuess,
          fileCount: bucket.entries.length,
          relationReason: reason,
          franchisePrefix: groupParsed.franchisePrefix || targetSub.title,
          specialSubtitle: groupParsed.specialSubtitle || bucket.cleanedTitle,
        });
        for (const e of bucket.entries) {
          const entryParsed = parseTheatricalSpecialCandidate(
            `${bucket.rawFolder || bucket.cleanedTitle} ${e.fileName}`,
            e.fileName,
            bucket.rawFolder || bucket.cleanedTitle
          );
          decisions.set(e.id, {
            action: 'discover_companion',
            rawFolderName: displayRawFolder,
            cleanedTitle: bucket.cleanedTitle,
            mediaTypeGuess,
            relationReason: reason,
            franchisePrefix: entryParsed.franchisePrefix || groupParsed.franchisePrefix || targetSub.title,
            specialSubtitle: entryParsed.specialSubtitle || groupParsed.specialSubtitle || bucket.cleanedTitle,
            partIndex: entryParsed.partIndex,
          });
        }
      } else {
        excludedFoldersSet.add(bucket.rawFolder);
        for (const e of bucket.entries) {
          decisions.set(e.id, {
            action: 'exclude_unrelated',
            rawFolderName: bucket.rawFolder,
            cleanedTitle: bucket.cleanedTitle,
            excludeReason: 'multi_show_other',
            excludeDetail: `合集包中的无关剧目目录（${bucket.rawFolder}）`,
          });
        }
      }
      continue;
    }

    // 4.5 Single-folder unrelated-franchise guard (e.g. "权力的游戏前传：龙族" mistakenly returned for "龙族")
    {
      const colonParts = bucket.cleanedTitle.split(/[:：]/).map((s) => s.trim()).filter(Boolean);
      const prefix0 = colonParts[0] || '';
      const prefixIsNoiseOrStruct =
        !prefix0 ||
        isNoiseOrEpisodeRangeTitle(prefix0) ||
        isStructuralFolderName(prefix0) ||
        isGenericCompanionContainerFolder(prefix0);
      const hasDiffColonPrefix =
        colonParts.length >= 2 &&
        prefix0.length >= 2 &&
        !prefixIsNoiseOrStruct &&
        computeTitleSimilarityFast(prefix0, targetSub.title, targetSub.alias || '', customReplaceRules) < 0.55;
      if (hasDiffColonPrefix && bucket.parentTargetSim < 0.65) {
        excludedFoldersSet.add(bucket.rawFolder);
        for (const e of bucket.entries) {
          decisions.set(e.id, {
            action: 'exclude_unrelated',
            rawFolderName: bucket.rawFolder,
            cleanedTitle: bucket.cleanedTitle,
            excludeReason: 'unrelated_franchise',
            excludeDetail: `疑似不同系列/前缀无关片源（${bucket.rawFolder}）`,
          });
        }
        continue;
      }
    }

    // 5. Default: keep for target subscription after per-file format/year sanity check
    resolveKeepOrFormatFilter(bucket);
  }

  // 6. Small-share (<= 2 videos) non-conflict fallback:
  // If an entire non-multi-show small share was excluded solely due to ambiguous similarity/done-sub collision
  // (NOT a hard format/year conflict or unrelated franchise prefix), and shareNote / year / similarity supports targetSub,
  // rescue to keep_target so valid English/prefixed shares are not falsely killed.
  let keptOrRoutedCount = 0;
  let hasHardConflictExclude = false;
  for (const dec of decisions.values()) {
    if (dec.action !== 'exclude_unrelated') {
      keptOrRoutedCount += 1;
    } else if (dec.excludeReason === 'format_year_conflict' || dec.excludeReason === 'unrelated_franchise') {
      hasHardConflictExclude = true;
    }
  }
  if (keptOrRoutedCount === 0 && !isMultiShowBundle && entries.length <= 2 && !hasHardConflictExclude) {
    const bucketArr = Array.from(buckets.values());
    const anyExactTargetYear = bucketArr.some((b) => b.hasExactTargetYear);
    const maxTargetSim = bucketArr.reduce((acc, b) => Math.max(acc, b.targetSim), 0);
    if (shareTitleSim >= 0.65 || anyExactTargetYear || maxTargetSim >= 0.55) {
      excludedFoldersSet.clear();
      for (const ent of entries) {
        const fullPathText = [...ent.relFolders, ent.fileName].join(' ');
        if (!hasShareEntryFormatOrYearConflict(fullPathText, targetSub)) {
          decisions.set(ent.id, { action: 'keep_target' });
        }
      }
    }
  }

  // Build accurate human-readable exclusion reason summary (never mis-report similarity/other-sub as "类型/年份不符")
  const reasonCounts: Record<ShareExcludeReason, number> = {
    format_year_conflict: 0,
    matched_other_done_sub: 0,
    unrelated_franchise: 0,
    multi_show_other: 0,
  };
  const detailSamples: string[] = [];
  for (const dec of decisions.values()) {
    if (dec.action === 'exclude_unrelated') {
      const r = dec.excludeReason || 'multi_show_other';
      reasonCounts[r] = (reasonCounts[r] || 0) + 1;
      if (dec.excludeDetail && detailSamples.length < 2 && !detailSamples.includes(dec.excludeDetail)) {
        detailSamples.push(dec.excludeDetail);
      }
    }
  }
  const summaryParts: string[] = [];
  if (reasonCounts.format_year_conflict > 0) summaryParts.push('与订阅类型/年份不符');
  if (reasonCounts.matched_other_done_sub > 0) summaryParts.push('归属匹配命中其他已归档订阅');
  if (reasonCounts.unrelated_franchise > 0) summaryParts.push('疑似不同系列/无关片源');
  if (reasonCounts.multi_show_other > 0) summaryParts.push('归属匹配未通过（疑似无关目录）');
  const excludeReasonSummary =
    detailSamples.length > 0
      ? detailSamples.join('；')
      : summaryParts.length > 0
        ? summaryParts.join('、')
        : '归属校验未通过（疑似无关片源）';

  return {
    decisions,
    excludedFolders: Array.from(excludedFoldersSet),
    excludeReasonSummary,
    discoveredGroups,
  };
}

const COMPANION_INSTALLMENT_RE =
  /(?:剧场版|電影版|电影版|大电影|大電影|the\s*movie|movie|film)\s*(?:第?\s*\d{1,3}\s*[部集弹弾話话]?)?/gi;
const COMPANION_INSTALLMENT_SUBTITLE_RE =
  /^(.*?)(?:剧场版|電影版|电影版|大电影|大電影|the\s*movie|movie|film)\s*(?:第?\s*\d{1,3}\s*[部集弹弾話话]?)?\s*[:：\-—·\s]+(.+)$/i;

export interface CompanionTmdbQueryPlan {
  queries: Array<{ kw: string; year?: string }>;
  prefix: string;
  subtitleOnly: string;
  strippedInstallment: string;
  franchiseQualifiedTitle: string;
  needsFranchisePrefix: boolean;
  franchiseTokens: string[];
}

function escapeRegExpSimple(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countCjkChars(raw: string): number {
  return (String(raw || '').match(/[\u4e00-\u9fff]/g) || []).length;
}

/**
 * Builds prioritized TMDB query candidates for discovered companion movies/spin-offs.
 * Handles installment patterns like "ONE PIECE 剧场版01：黄金岛大冒险" -> ["航海王 黄金岛大冒险", "黄金岛大冒险", "ONE PIECE (2000)", ...]
 * and short Latin subtitles like "ONE PIECE 剧场版12：Z" -> ["ONE PIECE FILM Z", "ONE PIECE (2012)", ...].
 */
export function buildCompanionTmdbQueries(params: {
  cleanedTitle: string;
  sourceSubTitle?: string;
  sourceAliases?: string[];
  year?: string;
}): CompanionTmdbQueryPlan {
  const cleanedTitle = String(params.cleanedTitle || '').trim();
  const sourceSubTitle = String(params.sourceSubTitle || '').trim();
  const cleanYear = /^(?:19|20)\d{2}$/.test(String(params.year || '').trim())
    ? String(params.year || '').trim()
    : undefined;
  const normClean = normalizeText(cleanedTitle);
  const normSource = normalizeText(sourceSubTitle);
  const needsFranchisePrefix = Boolean(
    normSource && normSource.length >= 2 && !normClean.includes(normSource)
  );
  const franchiseQualifiedTitle = needsFranchisePrefix
    ? `${sourceSubTitle} ${cleanedTitle}`.trim()
    : cleanedTitle;

  let prefix = '';
  let subtitleOnly = '';
  const instMatch = cleanedTitle.match(COMPANION_INSTALLMENT_SUBTITLE_RE);
  if (instMatch) {
    prefix = (instMatch[1] || '').replace(/[:：\-—·\s]+$/g, '').trim();
    subtitleOnly = (instMatch[2] || '').replace(/^[:：\-—·\s]+/g, '').trim();
  } else {
    const colonIdx = cleanedTitle.search(/[:：]/);
    if (colonIdx > 0 && colonIdx < cleanedTitle.length - 1) {
      const left = cleanedTitle.slice(0, colonIdx).replace(COMPANION_INSTALLMENT_RE, ' ').trim();
      const right = cleanedTitle.slice(colonIdx + 1).trim();
      if (right.length >= 1) {
        prefix = left.replace(/[:：\-—·\s]+$/g, '').trim();
        subtitleOnly = right.replace(/^[:：\-—·\s]+/g, '').trim();
      }
    } else {
      const dashIdx = cleanedTitle.search(/[-—–]/);
      if (dashIdx > 0 && dashIdx < cleanedTitle.length - 1) {
        const left = cleanedTitle.slice(0, dashIdx).replace(COMPANION_INSTALLMENT_RE, ' ').trim();
        const right = cleanedTitle.slice(dashIdx + 1).trim();
        if (countCjkChars(left) >= 2 && right.length >= 1) {
          prefix = left.replace(/[:：\-—·\s]+$/g, '').trim();
          subtitleOnly = right.replace(/^[:：\-—·\s]+/g, '').trim();
        }
      }
    }
  }

  const strippedInstallment = cleanedTitle
    .replace(COMPANION_INSTALLMENT_RE, ' ')
    .replace(/[:：\-—·]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const franchiseTokenSet = new Set<string>();
  const addFranchiseToken = (raw: string) => {
    const n = normalizeText(raw);
    if (n.length >= 2) franchiseTokenSet.add(n);
  };
  addFranchiseToken(sourceSubTitle);
  addFranchiseToken(prefix);
  for (const al of params.sourceAliases || []) {
    for (const part of String(al || '').split(/[,，/｜|;\n]+/)) {
      addFranchiseToken(part.trim());
    }
  }
  const franchiseTokens = Array.from(franchiseTokenSet);

  // Pick a CJK alias (e.g. "航海王") if different from sourceSubTitle (e.g. "海贼王")
  const cjkAliases = (params.sourceAliases || [])
    .flatMap((a) => String(a || '').split(/[,，/｜|;\n]+/))
    .map((a) => a.trim())
    .filter((a) => countCjkChars(a) >= 2 && normalizeText(a) !== normSource);

  const queries: Array<{ kw: string; year?: string }> = [];
  const seen = new Set<string>();
  const pushQ = (kw: string, year?: string) => {
    const k = kw.replace(/\s+/g, ' ').trim();
    if (!k) return;
    const dedup = `${k.toLowerCase()}::${year || ''}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    queries.push(year ? { kw: k, year } : { kw: k });
  };

  const subCjk = countCjkChars(subtitleOnly);
  if (subtitleOnly && subCjk >= 2) {
    // Prefer subtitle-driven queries first because TMDB zh-CN titles rarely include "剧场版01："
    if (prefix && countCjkChars(prefix) >= 2) {
      pushQ(`${prefix} ${subtitleOnly}`);
    }
    if (cjkAliases[0]) {
      pushQ(`${cjkAliases[0]} ${subtitleOnly}`);
    }
    pushQ(subtitleOnly);
    if (sourceSubTitle) {
      pushQ(`${sourceSubTitle} ${subtitleOnly}`);
    }
    if (strippedInstallment && strippedInstallment !== cleanedTitle) {
      pushQ(strippedInstallment);
    }
    // Year-scoped franchise query guarantees finding the official TMDB entry even when Chinese subtitle wording differs
    if (cleanYear && (prefix || cjkAliases[0] || sourceSubTitle)) {
      pushQ(prefix || cjkAliases[0] || sourceSubTitle, cleanYear);
    }
    pushQ(cleanedTitle);
  } else if (subtitleOnly && /^[a-z0-9\s\-+&'.]{1,20}$/i.test(subtitleOnly)) {
    // Short Latin subtitle like "Z", "RED", "GOLD", "STAMPEDE", "3D"
    const latinPrefix = prefix && /[a-z]/i.test(prefix) ? prefix : '';
    if (latinPrefix) {
      pushQ(`${latinPrefix} FILM ${subtitleOnly}`);
      pushQ(`${latinPrefix} ${subtitleOnly}`, cleanYear);
      if (cleanYear) pushQ(latinPrefix, cleanYear);
    }
    if (cjkAliases[0]) {
      pushQ(`${cjkAliases[0]} ${subtitleOnly}`, cleanYear);
    }
    if (sourceSubTitle) {
      pushQ(`${sourceSubTitle} ${subtitleOnly}`, cleanYear);
    }
    if (strippedInstallment && strippedInstallment !== cleanedTitle) {
      pushQ(strippedInstallment);
    }
    pushQ(cleanedTitle);
  } else {
    if (needsFranchisePrefix) {
      pushQ(franchiseQualifiedTitle);
    }
    if (strippedInstallment && strippedInstallment !== cleanedTitle) {
      pushQ(strippedInstallment, cleanYear);
    }
    pushQ(cleanedTitle);
    if (cleanYear && (prefix || sourceSubTitle)) {
      pushQ(prefix || sourceSubTitle, cleanYear);
    }
  }

  return {
    queries: queries.slice(0, 6),
    prefix,
    subtitleOnly,
    strippedInstallment,
    franchiseQualifiedTitle,
    needsFranchisePrefix,
    franchiseTokens,
  };
}

function computeCjkBigramDice(a: string, b: string): number {
  const ca = a.match(/[\u4e00-\u9fff]/g) || [];
  const cb = b.match(/[\u4e00-\u9fff]/g) || [];
  if (ca.length < 2 || cb.length < 2) return 0;
  const setA = new Set<string>();
  for (let i = 0; i < ca.length - 1; i++) setA.add(ca[i] + ca[i + 1]);
  const setB = new Set<string>();
  for (let i = 0; i < cb.length - 1; i++) setB.add(cb[i] + cb[i + 1]);
  let inter = 0;
  for (const bg of setA) {
    if (setB.has(bg)) inter += 1;
  }
  return (2 * inter) / (setA.size + setB.size);
}

function extractCandidateSubtitle(candTitle: string, franchiseTokens: string[]): string {
  const raw = String(candTitle || '').trim();
  const colonIdx = raw.search(/[:：]/);
  if (colonIdx > 0 && colonIdx < raw.length - 1) {
    return raw.slice(colonIdx + 1).trim();
  }
  // Handle forms without colon like "航海王之黄金城" or "猪猪侠之终极决战"
  let stripped = raw;
  const sorted = [...franchiseTokens].sort((a, b) => b.length - a.length);
  for (const ft of sorted) {
    if (ft.length >= 2) {
      const idx = normalizeText(stripped).indexOf(ft);
      if (idx === 0) {
        stripped = stripped.replace(new RegExp(`^${escapeRegExpSimple(ft)}[之的\\s·\\-—]*`, 'i'), '').trim();
        break;
      }
    }
  }
  return stripped || raw;
}

/**
 * Scores a TMDB candidate against a discovered companion movie/spin-off item.
 * Combines base title similarity, stripped-installment similarity, subtitle-to-subtitle CJK/Latin scoring,
 * franchise alignment, and year compatibility (penalizing >= 2 year mismatch and preventing bare-franchise
 * original titles like "ONE PIECE" from hijacking other movies in the same franchise).
 */
export function scoreCompanionTmdbCandidate(params: {
  cleanedTitle: string;
  year?: string;
  sourceSubTitle?: string;
  plan: CompanionTmdbQueryPlan;
  candidate: {
    title: string;
    original_title?: string;
    year?: string;
    media_type?: 'movie' | 'tv';
  };
  customRules?: Array<[string, string]>;
}): number {
  const { cleanedTitle, year, sourceSubTitle, plan, candidate, customRules } = params;
  const candYearNum = /^(?:19|20)\d{2}$/.test(String(year || '').trim())
    ? parseInt(String(year).trim(), 10)
    : 0;
  const hitYearNum = /^(?:19|20)\d{2}$/.test(String(candidate.year || '').trim())
    ? parseInt(String(candidate.year).trim(), 10)
    : 0;
  const hasBothYears = candYearNum > 0 && hitYearNum > 0;
  const yearDiff = hasBothYears ? Math.abs(candYearNum - hitYearNum) : 0;
  const exactYearMatch = hasBothYears && yearDiff === 0;
  const yearCompatible = !hasBothYears || yearDiff <= 1;

  const normSource = normalizeText(sourceSubTitle || '');
  const normClean = normalizeText(cleanedTitle);
  const normStripped = normalizeText(plan.strippedInstallment || '');
  const normCandTitle = normalizeText(candidate.title);
  const normCandOrig = normalizeText(candidate.original_title || '');

  const candidateMatchesFranchise = plan.franchiseTokens.some(
    (ft) => ft.length >= 2 && (normCandTitle.includes(ft) || normCandOrig.includes(ft))
  );

  let sim = 0;

  if (plan.subtitleOnly) {
    // When the item specifies a distinct movie subtitle (e.g. "ONE PIECE 剧场版02：发条岛冒险"),
    // NEVER let a shared franchise prefix ("ONE PIECE" / "航海王") inflate unrelated movies in the same franchise.
    // Score directly on exact full-title match OR subtitle-to-subtitle match!
    if (
      yearCompatible &&
      (normClean === normCandTitle || (normStripped && normStripped === normCandTitle))
    ) {
      sim = 0.98;
    }

    const normSub = normalizeText(plan.subtitleOnly);
    const candSub = extractCandidateSubtitle(candidate.title, plan.franchiseTokens);
    const normCandSub = normalizeText(candSub);
    const subCjkChars = plan.subtitleOnly.match(/[\u4e00-\u9fff]/g) || [];
    if (subCjkChars.length >= 2 && normSub) {
      if (yearCompatible) {
        if (normCandSub && normSub === normCandSub) {
          sim = Math.max(sim, candidateMatchesFranchise ? 0.98 : 0.9);
        } else if (
          (normCandSub && normCandSub.includes(normSub)) ||
          (normCandSub.length >= 3 && normSub.includes(normCandSub))
        ) {
          if (candidateMatchesFranchise || subCjkChars.length >= 4) {
            sim = Math.max(sim, 0.94);
          } else if (subCjkChars.length >= 3) {
            sim = Math.max(sim, 0.82);
          }
        } else if (candidateMatchesFranchise) {
          // Compare subtitle-to-subtitle directly using CJK char recall + bigram Dice
          // Handles translation variants like "发条岛冒险" vs "发条岛的冒险", "狂欢男爵与秘密之岛" vs "狂欢男爵与神秘岛"
          const targetForCompare = candSub || candidate.title;
          let matchedChars = 0;
          for (const ch of subCjkChars) {
            if (targetForCompare.includes(ch)) matchedChars += 1;
          }
          const recall = matchedChars / subCjkChars.length;
          const bigramDice = computeCjkBigramDice(plan.subtitleOnly, targetForCompare);
          const combined = recall * 0.58 + bigramDice * 0.42;
          if (recall >= 0.72 && bigramDice >= 0.4) {
            sim = Math.max(sim, Math.min(0.95, 0.65 + combined * 0.32));
          } else if (recall >= 0.65 && (exactYearMatch || bigramDice >= 0.22)) {
            sim = Math.max(sim, 0.58 + combined * 0.34);
          } else if (recall >= 0.45 && exactYearMatch) {
            sim = Math.max(sim, 0.65 + combined * 0.3);
          }
        }
      }
    } else if (/^[a-z0-9\s\-+&'.]{1,20}$/i.test(plan.subtitleOnly.trim()) && candidateMatchesFranchise && yearCompatible) {
      const tokenRe = new RegExp(
        `(^|[^a-z0-9])${escapeRegExpSimple(plan.subtitleOnly.trim())}([^a-z0-9]|$)`,
        'i'
      );
      if (tokenRe.test(candidate.title) || tokenRe.test(candidate.original_title || '')) {
        sim = Math.max(sim, exactYearMatch ? 0.95 : 0.86);
      }
    }
  } else {
    sim = computeTitleSimilarityFast(
      cleanedTitle,
      candidate.title,
      candidate.original_title || '',
      customRules
    );

    if (plan.strippedInstallment && plan.strippedInstallment !== cleanedTitle) {
      const sInst = computeTitleSimilarityFast(
        plan.strippedInstallment,
        candidate.title,
        candidate.original_title || '',
        customRules
      );
      if (sInst > sim) sim = sInst;
    }

    if (plan.needsFranchisePrefix) {
      const prefixedSim = computeTitleSimilarityFast(
        plan.franchiseQualifiedTitle,
        candidate.title,
        candidate.original_title || '',
        customRules
      );
      if (prefixedSim > sim) sim = prefixedSim;
      if (normSource && normClean && normCandTitle.includes(normSource) && normCandTitle.includes(normClean)) {
        sim = Math.max(sim, 0.92);
      }
    }
  }

  if (exactYearMatch && sim >= 0.52) {
    sim = Math.min(1.15, sim + 0.08);
  } else if (hasBothYears && yearDiff >= 2) {
    // Prevent a movie from another year in the same franchise from hijacking this entry
    sim = Math.max(0, sim - 0.25);
  }

  return sim;
}

// ============================================================================
// Round 5 Module A: Theatrical / Special -> Main TV Season 00 Resolver (Pure)
// ============================================================================

const THEATRICAL_SPECIAL_MARKER_RE =
  /(?:动画电影|大电影|剧场版|电影版|特别篇|番外篇|番外|影版|(?<![A-Za-z])(?:THE\s*MOVIE|OVA|OAD|SP)(?![A-Za-z]))/i;

const SPECIAL_RELEASE_TECH_STRIP_RE =
  /(?<![A-Za-z0-9])(?:4320p|2160p|1080p|1080i|720p|480p|4k|uhd|hdr10\+?|hdr|dv|dovi|dolby[\s._-]*vision|web[\s._-]*dl|web[\s._-]*rip|webrip|blu[\s._-]*ray|bd[\s._-]*rip|bdrip|brrip|remux|hdtv|h\.?265|h\.?264|x265|x264|hevc|avc|av1|10bit|8bit|60fps|aac(?:2\.0)?|ddp(?:5\.1|2\.0)?|ac3|eac3|dts(?:-?hd)?|atmos|truehd|flac|mp3|chs|cht|gb|big5|简繁|双语|国语|粤语|日语|中字|内嵌|内封|无水印|高码率?|杜比视界)(?![A-Za-z0-9])/gi;

const SPECIAL_COMPILATION_RE = /(?:完整合集|完整版|剧场版合集|合集版?|全集|全\s*\d+\s*[集部篇])/;

const SPECIAL_CN_DIGIT_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

export interface ParsedSpecialCandidate {
  rawText: string;
  hasSpecialMarker: boolean;
  specialMarker?: string;
  franchisePrefix: string;
  specialSubtitle: string;
  partIndex: number | null;
  partSemantic?: 'first' | 'middle' | 'last';
  explicitS00Episode: number | null;
  hintYear: string;
  isCompleteCompilation: boolean;
}

export interface SpecialEpisodeEntry {
  episodeNumber: number;
  rawName: string;
  baseTitle: string;
  normBaseTitle: string;
  partNum: number | null;
  airDate: string;
  year: string;
  stillPath?: string;
}

export interface SpecialEpisodeGroup {
  baseTitle: string;
  normBaseTitle: string;
  episodeNumbers: number[];
  episodes: SpecialEpisodeEntry[];
  years: string[];
  airDates: string[];
  isMultiPart: boolean;
}

export interface SpecialsEpisodeIndex {
  tmdbId?: number;
  showTitle: string;
  episodes: SpecialEpisodeEntry[];
  groups: SpecialEpisodeGroup[];
}

export interface SpecialsTvSubCandidate {
  id: number;
  tmdb_id: number;
  media_type: MediaType;
  title: string;
  official?: string;
  alias?: string;
  year?: string;
  status?: SubStatus;
  genres?: string[];
  region?: MediaRegion;
  category_override?: MediaCategory | '';
  overview?: string;
  specials: TmdbSpecialEpisodeItem[];
}

export type SpecialMatchConfidence = 'high' | 'ambiguous' | 'unmatched';

export type ResolveSpecialReasonCode =
  | 'matched_s00_single'
  | 'matched_s00_multipart'
  | 'matched_s00_explicit_ep'
  | 'non_video_blocked'
  | 'cross_format_conflict'
  | 'no_tv_sub_matched'
  | 'multi_tv_sub_ambiguous'
  | 'no_s00_catalog'
  | 's00_not_found'
  | 's00_score_too_low'
  | 's00_gap_too_small'
  | 's00_year_conflict'
  | 's00_missing_subtitle'
  | 's00_missing_part_index'
  | 's00_part_out_of_range'
  | 's00_compilation_ambiguous';

export interface ResolveTheatricalSpecialResult {
  confidence: SpecialMatchConfidence;
  matchedSub?: SpecialsTvSubCandidate;
  candidateSubs?: Array<{ subId: number; tmdbId: number; title: string; score: number }>;
  season?: number;
  episodeNumber?: number;
  episodeStr?: string;
  matchedGroup?: SpecialEpisodeGroup;
  score: number;
  scoreGap?: number;
  parsed: ParsedSpecialCandidate;
  reasonCode: ResolveSpecialReasonCode;
  reason: string;
  /** True when the candidate belongs to a subscribed TV franchise so callers must NOT auto-fallback to independent movie. */
  blockMovieFallback: boolean;
}

function countEffectiveTitleChars(text: string): number {
  const norm = normalizeText(text);
  return norm.length;
}

function parseYmdToUtcDays(ymd: string): number | null {
  const m = String(ymd || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? Math.floor(ms / 86400000) : null;
}

function stripSpecialPartAndNoise(raw: string): string {
  let s = stripResidualEmojis(restoreCensoredEmojis(String(raw || '')));
  s = s.replace(/\.(?:mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|iso|webm|strm)$/i, '');
  // Strip bracketed fansub/tech groups like [1080p], [HEVC], 【国漫】
  s = s.replace(/[\[\【][^\]\】]{1,40}[\]\】]/g, (blk) => {
    const inner = blk.slice(1, -1).trim();
    if (
      /^(?:\d{1,2}|(?:19|20)\d{2}|2160p|1080p|720p|4k|web-?dl|hevc|h26[45]|国漫|日漫|动漫|动画|剧场版|中字|简繁|内嵌|无水印|高清)$/i.test(
        inner
      )
    ) {
      return ' ';
    }
    return ` ${inner} `;
  });
  s = s.replace(/(?:^|[^\d])(?:19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}(?!\d)/g, ' ');
  s = s.replace(/(?<![A-Za-z0-9])S\d{1,2}\s*E\d{1,4}(?!\d)/gi, ' ');
  s = s.replace(/(?<![A-Za-z0-9])(?:Part|EP?)\s*\.?\s*\d{1,2}(?![A-Za-z0-9])/gi, ' ');
  s = s.replace(/第\s*(?:\d{1,2}|[一二三四五六七八九十])\s*[集话話部篇回]/g, ' ');
  s = s.replace(/[（(]\s*(?:上|中|下|前篇?|中篇|后篇?|後篇?|第?[一二三123][部篇集]?)\s*[）)]/g, ' ');
  s = s.replace(/(?:[\s._\-]|^)(?:上篇|中篇|下篇|前篇|后篇|後篇|上集|中集|下集|上部|中部|下部|上|中|下)(?=[\s._\-]|$)/g, ' ');
  s = s.replace(/(?:上篇|中篇|下篇|前篇|后篇|後篇|上集|中集|下集|上部|中部|下部)$/, '');
  s = s.replace(SPECIAL_COMPILATION_RE, ' ');
  s = s.replace(SPECIAL_RELEASE_TECH_STRIP_RE, ' ');
  s = s.replace(/(?:^|[\s._\-(（])(?:19[5-9]\d|20[0-3]\d)(?=$|[\s._\-)）])/g, ' ');
  s = s.replace(/(?:[\s._\-])+$/g, '');
  // Strip trailing standalone episode digits (e.g. "火之灰烬 01" -> "火之灰烬") and CJK-glued 2-digit part numbers ("火之灰烬01" -> "火之灰烬")
  s = s.replace(/(?:[\s._\-]+)\d{1,2}(?:[\s._\-]*)$/, '');
  s = s.replace(/([\u4e00-\u9fff])(?:0\d|[12]\d|30)$/, '$1');
  s = s.replace(/^[\s:：\-—–_·.|/\\()（）]+|[\s:：\-—–_·.|/\\()（）]+$/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

function extractPartFromSegment(raw: string): {
  partIndex: number | null;
  partSemantic?: 'first' | 'middle' | 'last';
  explicitS00Episode: number | null;
} {
  const s = String(raw || '').replace(/\.(?:mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|iso|webm|strm)$/i, '');

  let explicitS00Episode: number | null = null;
  const s00m = s.match(/(?<![A-Za-z0-9])S0?0\s*E(\d{1,3})(?!\d)/i);
  if (s00m) {
    const n = parseInt(s00m[1], 10);
    if (Number.isFinite(n) && n >= 1) explicitS00Episode = n;
  }

  // 1) Explicit S01E01..E0N on a multi-part theatrical special
  const s01m = s.match(/(?<![A-Za-z0-9])S0?1\s*E(\d{1,2})(?!\d)/i);
  if (s01m) {
    const n = parseInt(s01m[1], 10);
    if (n >= 1 && n <= 30) return { partIndex: n, explicitS00Episode };
  }

  // 2) Explicit 第N集/话/部/篇/回
  const cnEp = s.match(/第\s*(\d{1,2}|[一二三四五六七八九十])\s*[集话話部篇回]/);
  if (cnEp) {
    const n = SPECIAL_CN_DIGIT_MAP[cnEp[1]] ?? parseInt(cnEp[1], 10);
    if (Number.isFinite(n) && n >= 1 && n <= 30) return { partIndex: n, explicitS00Episode };
  }

  // 3) Explicit Part N / EP N
  const partM = s.match(/(?<![A-Za-z0-9])(?:Part|EP?)\s*\.?\s*(\d{1,2})(?![A-Za-z0-9])/i);
  if (partM) {
    const n = parseInt(partM[1], 10);
    if (n >= 1 && n <= 30) return { partIndex: n, explicitS00Episode };
  }

  // 4) Chinese positional markers (上/中/下, 前篇/中篇/后篇)
  if (
    /[（(\[【\s._\-](?:上|上篇|前篇|上集|上部)(?:[）)\]】\s._\-]|$)/.test(s) ||
    /(?:上篇|前篇|上集|上部)$/.test(s)
  ) {
    return { partIndex: 1, partSemantic: 'first', explicitS00Episode };
  }
  if (
    /[（(\[【\s._\-](?:中|中篇|中集|中部)(?:[）)\]】\s._\-]|$)/.test(s) ||
    /(?:中篇|中集|中部)$/.test(s)
  ) {
    return { partIndex: 2, partSemantic: 'middle', explicitS00Episode };
  }
  if (
    /[（(\[【\s._\-](?:下|下篇|后篇|後篇|下集|下部)(?:[）)\]】\s._\-]|$)/.test(s) ||
    /(?:下篇|后篇|後篇|下集|下部)$/.test(s)
  ) {
    return { partIndex: null, partSemantic: 'last', explicitS00Episode };
  }

  // 5) Digits glued directly after theatrical/special marker (e.g. "完美世界剧场版01.2160p", "OVA02", "SP01")
  const gluedMarker = s.match(/(?:剧场版|电影版|大电影|特别篇|番外篇?|OVA|OAD|SP)\s*(\d{1,2})(?!\d|[pPkKmMgGbB])/i);
  if (gluedMarker) {
    const n = parseInt(gluedMarker[1], 10);
    if (n >= 1 && n <= 30) return { partIndex: n, explicitS00Episode };
  }

  // 6) Strip release tech tags & year, then check trailing standalone/bracketed 1-2 digit number (e.g. "火之灰烬 01.2160p")
  const withoutTech = s
    .replace(/(?:^|[^\d])(?:19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}(?!\d)/g, ' ')
    .replace(SPECIAL_RELEASE_TECH_STRIP_RE, ' ')
    .replace(/(?:^|[\s._\-(（])(?:19[5-9]\d|20[0-3]\d)(?=$|[\s._\-)）])/g, ' ')
    .replace(/[\s._\-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const trailingNum = withoutTech.match(/(?:[\s._\-\[【(（]+)(\d{1,2})(?:[\]】)）\s._\-]*)$/);
  if (trailingNum) {
    const n = parseInt(trailingNum[1], 10);
    if (n >= 1 && n <= 30) return { partIndex: n, explicitS00Episode };
  }
  const cjkGluedNum = withoutTech.match(/[\u4e00-\u9fff](0\d|[12]\d|30)$/);
  if (cjkGluedNum) {
    const n = parseInt(cjkGluedNum[1], 10);
    if (n >= 1 && n <= 30) return { partIndex: n, explicitS00Episode };
  }

  return { partIndex: null, explicitS00Episode };
}

function parseSingleSpecialSegment(rawSeg: string): {
  hasSpecialMarker: boolean;
  specialMarker?: string;
  franchisePrefix: string;
  specialSubtitle: string;
  hintYear: string;
  partIndex: number | null;
  partSemantic?: 'first' | 'middle' | 'last';
  explicitS00Episode: number | null;
  isCompleteCompilation: boolean;
} {
  const restored = stripResidualEmojis(restoreCensoredEmojis(String(rawSeg || '').trim()));
  const noExt = restored.replace(/\.(?:mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|iso|webm|strm)$/i, '');
  const noDates = noExt.replace(/(?:^|[^\d])(?:19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}(?!\d)/g, ' ');
  const yearMatch = noDates.match(/(?:^|[^\d])(19[5-9]\d|20[0-3]\d)(?![\dxXpPkKmMgG])/);
  const hintYear = yearMatch ? yearMatch[1] : '';

  const partInfo = extractPartFromSegment(noExt);
  const isCompleteCompilation = SPECIAL_COMPILATION_RE.test(noExt) && partInfo.partIndex === null && !partInfo.partSemantic;

  const markerMatch = noExt.match(THEATRICAL_SPECIAL_MARKER_RE);
  if (markerMatch && markerMatch.index !== undefined) {
    const marker = markerMatch[0];
    const beforeRaw = noExt.slice(0, markerMatch.index);
    let afterRaw = noExt.slice(markerMatch.index + marker.length);
    // Strip glued installment digits right after the marker (e.g. "剧场版01.2160p" -> ".2160p")
    afterRaw = afterRaw.replace(/^\s*\d{1,2}(?!\d|[pPkKmMgGbB])/, '');
    const franchisePrefix = stripSpecialPartAndNoise(beforeRaw);
    // If afterRaw repeats "<franchisePrefix><marker>..." (concatenated folder + filename note), trim from the repeat
    if (franchisePrefix && countEffectiveTitleChars(franchisePrefix) >= 2) {
      const repeatRe = new RegExp(
        `${escapeRegExpSimple(franchisePrefix)}\\s*${THEATRICAL_SPECIAL_MARKER_RE.source}.*$`,
        'i'
      );
      afterRaw = afterRaw.replace(repeatRe, ' ');
    }
    const specialSubtitle = stripSpecialPartAndNoise(afterRaw);
    return {
      hasSpecialMarker: true,
      specialMarker: marker,
      franchisePrefix,
      specialSubtitle,
      hintYear,
      ...partInfo,
      isCompleteCompilation,
    };
  }

  // No explicit theatrical/special marker: check colon / spaced-dash split (e.g. "吞噬星空：血洛大陆", "权力的游戏前传：龙族")
  const cleanedWhole = stripSpecialPartAndNoise(noExt);
  const colonSplit = cleanedWhole.match(/^(.+?)\s*[:：]\s*(.+)$/);
  if (colonSplit) {
    const left = colonSplit[1].trim();
    const right = colonSplit[2].trim();
    if (countEffectiveTitleChars(left) >= 2 && countEffectiveTitleChars(right) >= 2) {
      return {
        hasSpecialMarker: false,
        franchisePrefix: left,
        specialSubtitle: right,
        hintYear,
        ...partInfo,
        isCompleteCompilation,
      };
    }
  }

  return {
    hasSpecialMarker: false,
    franchisePrefix: '',
    specialSubtitle: cleanedWhole,
    hintYear,
    ...partInfo,
    isCompleteCompilation,
  };
}

/**
 * Pure parser for theatrical movie / OVA / special resource titles, folder names, and file names.
 * Extracts franchisePrefix, specialSubtitle, partIndex/partSemantic, explicitS00Episode, and hintYear.
 */
export function parseTheatricalSpecialCandidate(
  note: string,
  fileNameOnly?: string,
  parentHint?: string
): ParsedSpecialCandidate {
  const rawNote = String(note || '').trim();
  const cleanFile = String(fileNameOnly || '').trim();
  let cleanParent = String(parentHint || '').trim();

  if (!cleanParent && cleanFile && rawNote.includes(cleanFile)) {
    const idx = rawNote.lastIndexOf(cleanFile);
    cleanParent = rawNote.slice(0, idx).replace(/[\\/\s]+$/, '').trim();
  }

  // Also split path-like note ("dir/file.mp4") when fileNameOnly/parentHint not explicitly passed
  let segs: string[];
  if (cleanParent && cleanFile) {
    segs = [cleanParent, cleanFile];
  } else if (!cleanFile && /[\\/]/.test(rawNote)) {
    const parts = rawNote.split(/[\\/]+/).map((s) => s.trim()).filter(Boolean);
    segs = parts.length >= 2 ? [parts.slice(0, -1).join(' '), parts[parts.length - 1]] : [rawNote];
  } else if (cleanFile) {
    segs = [cleanFile];
  } else {
    segs = [rawNote];
  }

  if (segs.length === 1) {
    const p = parseSingleSpecialSegment(segs[0]);
    return { rawText: rawNote, ...p };
  }

  const pParent = parseSingleSpecialSegment(segs[0]);
  const pFile = parseSingleSpecialSegment(segs[1]);

  const hasSpecialMarker = pParent.hasSpecialMarker || pFile.hasSpecialMarker;
  const specialMarker = pFile.specialMarker || pParent.specialMarker;
  const franchisePrefix = pParent.franchisePrefix || pFile.franchisePrefix;
  // Prefer non-empty subtitle; if both have subtitles, prefer the one from the segment carrying the explicit subtitle
  // (usually parent folder has "火之灰烬" while filename has "完美世界剧场版01.2160p" -> empty subtitle).
  let specialSubtitle = '';
  if (pFile.specialSubtitle && pParent.specialSubtitle) {
    specialSubtitle =
      countEffectiveTitleChars(pFile.specialSubtitle) >= countEffectiveTitleChars(pParent.specialSubtitle)
        ? pFile.specialSubtitle
        : pParent.specialSubtitle;
  } else {
    specialSubtitle = pFile.specialSubtitle || pParent.specialSubtitle;
  }
  const explicitS00Episode = pFile.explicitS00Episode ?? pParent.explicitS00Episode;
  // Prefer file-level partIndex over parent folder (parent folder may be a multi-part container)
  const partIndex = pFile.partIndex ?? pParent.partIndex;
  const partSemantic = pFile.partIndex !== null ? pFile.partSemantic : pFile.partSemantic ?? pParent.partSemantic;
  const hintYear = pFile.hintYear || pParent.hintYear;
  const isCompleteCompilation =
    (pFile.isCompleteCompilation || pParent.isCompleteCompilation) && partIndex === null && !partSemantic;

  return {
    rawText: rawNote,
    hasSpecialMarker,
    specialMarker,
    franchisePrefix,
    specialSubtitle,
    partIndex,
    partSemantic,
    explicitS00Episode,
    hintYear,
    isCompleteCompilation,
  };
}

function stripShowTitleFromSpecialEpName(
  rawName: string,
  showVariants: string[]
): { baseTitle: string; partNum: number | null } {
  let s = stripResidualEmojis(restoreCensoredEmojis(String(rawName || '').trim()));

  // Strip leading show title / aliases ONLY when followed by separator or special marker
  const sortedVariants = [...showVariants]
    .map((v) => v.trim())
    .filter((v) => v.length >= 2)
    .sort((a, b) => b.length - a.length);
  for (const v of sortedVariants) {
    const re = new RegExp(
      `^${escapeRegExpSimple(v)}(?=[\\s:：\\-—–_·]|剧场版|电影版|大电影|特别篇|番外|OVA|OAD|SP|THE\\s*MOVIE)`,
      'i'
    );
    if (re.test(s)) {
      s = s.replace(re, '').trim();
      break;
    }
  }

  // Strip leading/embedded special markers
  s = s.replace(/^[\s:：\-—–_·]+/, '');
  s = s.replace(
    /^(?:动画电影|大电影|剧场版|电影版|特别篇|番外篇?|OVA\s*\d*|OAD\s*\d*|SP\s*\d*|THE\s*MOVIE)\s*[:：\-—–_·\s]*/i,
    ''
  );
  s = s.replace(/\s*(?:剧场版|电影版|大电影|特别篇|番外篇?)\s*(?=[（(\s]|$)/g, ' ');

  // Extract part number from episode name
  let partNum: number | null = null;
  const cnEp = s.match(/第\s*(\d{1,2}|[一二三四五六七八九十])\s*[集话話部篇回]\s*$/);
  if (cnEp) {
    partNum = SPECIAL_CN_DIGIT_MAP[cnEp[1]] ?? parseInt(cnEp[1], 10);
    s = s.slice(0, cnEp.index).trim();
  } else if (/[（(]\s*(?:上|上篇|前篇?)\s*[）)]\s*$/.test(s) || /(?:[\s._\-]+|^)(?:上|上篇|前篇)\s*$/.test(s)) {
    partNum = 1;
    s = s.replace(/[（(]\s*(?:上|上篇|前篇?)\s*[）)]\s*$/, '').replace(/(?:[\s._\-]+)(?:上|上篇|前篇)\s*$/, '').trim();
  } else if (/[（(]\s*(?:中|中篇)\s*[）)]\s*$/.test(s) || /(?:[\s._\-]+|^)(?:中|中篇)\s*$/.test(s)) {
    partNum = 2;
    s = s.replace(/[（(]\s*(?:中|中篇)\s*[）)]\s*$/, '').replace(/(?:[\s._\-]+)(?:中|中篇)\s*$/, '').trim();
  } else if (/[（(]\s*(?:下|下篇|后篇?|後篇?)\s*[）)]\s*$/.test(s) || /(?:[\s._\-]+|^)(?:下|下篇|后篇|後篇)\s*$/.test(s)) {
    partNum = 3;
    s = s.replace(/[（(]\s*(?:下|下篇|后篇?|後篇?)\s*[）)]\s*$/, '').replace(/(?:[\s._\-]+)(?:下|下篇|后篇|後篇)\s*$/, '').trim();
  } else {
    const partM = s.match(/(?:[\s._\-]+|^)(?:Part|EP?)\s*\.?\s*(\d{1,2})\s*$/i);
    if (partM) {
      partNum = parseInt(partM[1], 10);
      s = s.slice(0, partM.index).trim();
    } else {
      // Trailing pure digits like "火之灰烬 01" or "火之灰烬2" (exclude 4-digit years)
      const tailDigit = s.match(/^(.*?[\u4e00-\u9fffA-Za-z])[\s._\-]*(\d{1,2})\s*$/);
      if (tailDigit) {
        const candBase = tailDigit[1].trim();
        const n = parseInt(tailDigit[2], 10);
        if (countEffectiveTitleChars(candBase) >= 2 && n >= 1 && n <= 30) {
          partNum = n;
          s = candBase;
        }
      }
    }
  }

  s = s.replace(/^[\s:：\-—–_·()（）]+|[\s:：\-—–_·()（）]+$/g, '').trim();
  return { baseTitle: s || rawName.trim(), partNum };
}

/**
 * Pure indexer that groups a TV show's TMDB Season 0 (Specials) episodes into logical
 * single-episode and multi-part special groups (e.g. 火之灰烬 E01-E03, 九劫焚天 E04).
 */
export function buildSpecialsEpisodeIndex(
  episodes: TmdbSpecialEpisodeItem[],
  options?: { showTitle?: string; showAliases?: string[]; tmdbId?: number }
): SpecialsEpisodeIndex {
  const showTitle = String(options?.showTitle || '').trim();
  const showVariants = Array.from(
    new Set(
      [showTitle, ...(options?.showAliases || [])]
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );

  // Deduplicate by episode_number and sort ascending
  const byEp = new Map<number, TmdbSpecialEpisodeItem>();
  for (const ep of episodes || []) {
    const en = Math.floor(Number(ep?.episode_number || 0));
    if (!Number.isFinite(en) || en < 1) continue;
    if (!byEp.has(en)) byEp.set(en, ep);
  }
  const sorted = Array.from(byEp.values()).sort((a, b) => a.episode_number - b.episode_number);

  const entries: SpecialEpisodeEntry[] = sorted.map((ep) => {
    const rawName = String(ep.name || '').trim();
    const { baseTitle, partNum } = stripShowTitleFromSpecialEpName(rawName, showVariants);
    const airDate = String(ep.air_date || '').trim();
    const year = /^(19|20)\d{2}/.test(airDate) ? airDate.slice(0, 4) : '';
    return {
      episodeNumber: ep.episode_number,
      rawName,
      baseTitle,
      normBaseTitle: normalizeText(baseTitle),
      partNum,
      airDate,
      year,
      stillPath: ep.still_path,
    };
  });

  const groups: SpecialEpisodeGroup[] = [];
  for (const entry of entries) {
    const prevGroup = groups[groups.length - 1];
    let canMerge = false;
    if (prevGroup) {
      const prevEntry = prevGroup.episodes[prevGroup.episodes.length - 1];
      const consecutive = entry.episodeNumber === prevEntry.episodeNumber + 1;
      const dPrev = parseYmdToUtcDays(prevEntry.airDate);
      const dCurr = parseYmdToUtcDays(entry.airDate);
      const airDateClose = dPrev !== null && dCurr !== null ? Math.abs(dCurr - dPrev) <= 60 : true;
      const airDateFar = dPrev !== null && dCurr !== null && Math.abs(dCurr - dPrev) > 365;

      if (consecutive && entry.normBaseTitle && entry.normBaseTitle === prevGroup.normBaseTitle) {
        if (prevEntry.partNum !== null || entry.partNum !== null) {
          canMerge = !airDateFar || (prevEntry.partNum !== null && entry.partNum !== null);
        } else if (airDateClose) {
          canMerge = true;
        }
      } else if (
        consecutive &&
        dPrev !== null &&
        dCurr !== null &&
        Math.abs(dCurr - dPrev) <= 60 &&
        prevGroup.normBaseTitle.length >= 3 &&
        entry.normBaseTitle.startsWith(prevGroup.normBaseTitle)
      ) {
        canMerge = true;
      }
    }

    if (canMerge && prevGroup) {
      prevGroup.episodes.push(entry);
      prevGroup.episodeNumbers.push(entry.episodeNumber);
      if (entry.year && !prevGroup.years.includes(entry.year)) prevGroup.years.push(entry.year);
      if (entry.airDate && !prevGroup.airDates.includes(entry.airDate)) prevGroup.airDates.push(entry.airDate);
      prevGroup.isMultiPart = prevGroup.episodeNumbers.length >= 2;
    } else {
      groups.push({
        baseTitle: entry.baseTitle,
        normBaseTitle: entry.normBaseTitle,
        episodeNumbers: [entry.episodeNumber],
        episodes: [entry],
        years: entry.year ? [entry.year] : [],
        airDates: entry.airDate ? [entry.airDate] : [],
        isMultiPart: false,
      });
    }
  }

  return {
    tmdbId: options?.tmdbId,
    showTitle,
    episodes: entries,
    groups,
  };
}

function getTvSubFranchiseVariants(sub: SpecialsTvSubCandidate): string[] {
  const rawNames = [
    sub.official || '',
    sub.title || '',
    ...String(sub.alias || '')
      .split(/[,，/|｜;；]/)
      .map((s) => s.trim()),
  ].filter(Boolean);

  const out = new Set<string>();
  for (const name of rawNames) {
    out.add(name);
    const norm = normalizeText(name);
    const syns = SYNONYM_GROUP_BY_NORM.get(norm);
    if (syns) {
      for (const syn of syns) out.add(syn);
    }
  }
  return Array.from(out);
}

function scoreFranchisePrefixAgainstTvSub(
  franchisePrefix: string,
  sub: SpecialsTvSubCandidate,
  customReplaceRules: Array<[string, string]> = []
): number {
  const cleanPrefix = String(franchisePrefix || '').trim();
  const normPrefix = normalizeText(cleanPrefix);
  if (!normPrefix) return 0;

  const variants = getTvSubFranchiseVariants(sub);
  let best = 0;
  for (const variant of variants) {
    const normVar = normalizeText(variant);
    if (!normVar) continue;
    // Strict CJK attached-title collision guard (blocks 海贼王女 vs 海贼王, 死神来了 vs 死神, etc.)
    if (hasAttachedCjkTitleCollision(cleanPrefix, variant, normPrefix, normVar)) {
      continue;
    }
    if (normPrefix === normVar) {
      return 1.0;
    }
    const sim = computeTitleSimilarityFast(cleanPrefix, variant, '', customReplaceRules);
    if (sim > best) best = sim;
  }
  return best;
}

function trySplitSpaceSeparatedPrefixForSub(
  cleanedText: string,
  sub: SpecialsTvSubCandidate
): { prefix: string; subtitle: string } | null {
  const s = String(cleanedText || '').trim();
  if (!s) return null;
  const variants = getTvSubFranchiseVariants(sub).sort((a, b) => b.length - a.length);
  for (const v of variants) {
    if (v.length < 2) continue;
    // Must be followed by explicit whitespace/punctuation separator (NEVER a glued CJK char like 海贼王女)
    const re = new RegExp(`^${escapeRegExpSimple(v)}[\\s:：\\-—–_·]+(.+)$`, 'i');
    const m = s.match(re);
    if (m && countEffectiveTitleChars(m[1]) >= 2) {
      return { prefix: v, subtitle: m[1].trim() };
    }
  }
  return null;
}

function scoreSpecialSubtitleAgainstGroup(
  subtitle: string,
  group: SpecialEpisodeGroup,
  customReplaceRules: Array<[string, string]> = []
): number {
  const cleanSub = String(subtitle || '').trim();
  const normSub = normalizeText(cleanSub);
  if (!normSub || !group.normBaseTitle) return 0;

  const scoreOneTarget = (targetRaw: string, targetNorm: string): number => {
    if (!targetNorm) return 0;
    if (normSub === targetNorm) return 1.0;
    const foldSub = fuzzyHomophoneFold(normSub);
    const foldTarget = fuzzyHomophoneFold(targetNorm);
    if (normSub.length >= 2 && foldSub === foldTarget) return 0.96;

    if (targetNorm.includes(normSub) || normSub.includes(targetNorm)) {
      const shorter = Math.min(normSub.length, targetNorm.length);
      const longer = Math.max(normSub.length, targetNorm.length);
      if (shorter >= 2) {
        return Math.min(0.98, 0.82 + 0.16 * (shorter / longer));
      }
    }

    let sim = computeTitleSimilarityFast(cleanSub, targetRaw, '', customReplaceRules);

    const subCjk = cleanSub.match(/[\u4e00-\u9fff]/g) || [];
    const targetCjk = targetRaw.match(/[\u4e00-\u9fff]/g) || [];
    if (subCjk.length >= 2 && targetCjk.length >= 2) {
      const foldSubStr = fuzzyHomophoneFold(subCjk.join(''));
      const foldTargetStr = fuzzyHomophoneFold(targetCjk.join(''));
      let matched = 0;
      for (const ch of foldSubStr) {
        if (foldTargetStr.includes(ch)) matched += 1;
      }
      const recall = matched / foldSubStr.length;
      const precision = matched / foldTargetStr.length;
      const dice = computeCjkBigramDice(foldSubStr, foldTargetStr);
      if (recall >= 0.72 && precision >= 0.6 && dice >= 0.4) {
        sim = Math.max(sim, Math.min(0.95, 0.62 + (recall * 0.45 + precision * 0.25 + dice * 0.3) * 0.33));
      }
    }
    return sim;
  };

  let best = scoreOneTarget(group.baseTitle, group.normBaseTitle);
  for (const ep of group.episodes) {
    const epNorm = normalizeText(ep.baseTitle);
    const s = scoreOneTarget(ep.baseTitle, epNorm);
    if (s > best) best = s;
  }
  return Math.round(best * 1000) / 1000;
}

function hasSpecialCrossFormatConflict(combinedText: string, sub: SpecialsTvSubCandidate): string | null {
  const { category } = classifyMediaCategory({
    mediaType: sub.media_type,
    genres: sub.genres || [],
    region: sub.region,
    categoryOverride: sub.category_override,
    title: sub.official || sub.title,
    alias: sub.alias,
    overview: sub.overview,
  });
  const subMetaText = `${sub.official || sub.title} ${sub.alias || ''} ${sub.overview || ''}`;
  const subAllowsShortDrama = SHORT_DRAMA_HINT_RE.test(subMetaText);
  const hasLiveAction = LIVE_ACTION_RESOURCE_HINT_RE.test(combinedText);
  const hasAnime = ANIME_TEXT_HINT_RE.test(combinedText);
  const hasShortDrama = SHORT_DRAMA_HINT_RE.test(combinedText);

  if (hasShortDrama && !subAllowsShortDrama) {
    return '候选为短剧/微短剧/动态漫，禁止并入主剧 Season 00';
  }
  if (category === '动漫' && hasLiveAction && !hasAnime) {
    return `主剧《${sub.official || sub.title}》为动漫，候选标注为真人电影/真人剧，跨类型冲突拦截`;
  }
  if (category === '剧集' && hasAnime && !hasLiveAction) {
    return `主剧《${sub.official || sub.title}》为真人剧集，候选标注为动漫/动画版，跨类型冲突拦截`;
  }
  return null;
}

export function formatSpecialEpisodeFileName(params: {
  subTitle: string;
  subYear?: string;
  episodeStr: string;
  sourceName: string;
  ext: string;
}): string {
  const sanitized = isAdPollutedFileName(params.sourceName)
    ? stripAdPromoSegments(params.sourceName) || params.sourceName
    : params.sourceName;
  const tags = extractReleaseTags(sanitized);
  const orderedTagTokens = [
    ...(tags.res || []).slice(0, 1),
    ...(tags.src || []).slice(0, 1),
    ...(tags.codec || []).slice(0, 1),
    ...(tags.effect || []).slice(0, 2),
    ...(tags.audio || []).slice(0, 1),
    ...(tags.sub || []).slice(0, 2),
    ...(tags.team || []).slice(0, 1),
  ];
  const tagString = orderedTagTokens.join('.');
  const cleanExt = String(params.ext || 'mkv').replace(/^\./, '').toLowerCase() || 'mkv';
  const yearPart = params.subYear ? ` (${params.subYear})` : '';
  const epDigits = String(params.episodeStr || '').replace(/\D+/g, '') || '01';
  const eStr = epDigits.padStart(2, '0');
  let out = `${params.subTitle}${yearPart} - S00E${eStr}`;
  if (tagString) out += `.${tagString}`;
  return `${out}.${cleanExt}`;
}

/**
 * Pure Round 5 resolver that maps a theatrical movie / OVA / special candidate to an exact
 * Season 00 episode (`S00E0N`) of a uniquely matched subscribed TV show.
 *
 * Enforces all safety gates (Plan A.2):
 * - Non-Video Guard runs first (OST/FLAC/Manga/AVIF strictly rejected)
 * - Cross-format conflict (anime sub vs live-action movie) strictly rejected
 * - Unique TV main show + unique S00 group + sim >= 0.82 + gap to 2nd >= 0.10 + year |Δ| <= 1
 * - Multi-part specials require valid partIndex (1..len); never blindly fall back to S00E01
 * - When S00 does not have a high-confidence unique hit, returns ambiguous/unmatched with
 *   `blockMovieFallback: false` so callers automatically fall back to independent movie flow
 */
export function resolveTheatricalSpecialToTvSub(params: {
  note: string;
  fileNameOnly?: string;
  parentHint?: string;
  subs: SpecialsTvSubCandidate[];
  /** Optional locked main TV sub (e.g. from share package discover_companion). */
  lockedSub?: SpecialsTvSubCandidate;
  /** When true with lockedSub, trusts that the candidate came from inside lockedSub's share package. */
  trustLockedSubFranchise?: boolean;
  customReplaceRules?: Array<[string, string]>;
}): ResolveTheatricalSpecialResult {
  const {
    note,
    fileNameOnly,
    parentHint,
    subs,
    lockedSub,
    trustLockedSubFranchise = false,
    customReplaceRules = [],
  } = params;

  const combinedText = [parentHint, note, fileNameOnly].filter(Boolean).join(' ').trim();
  const parsed = parseTheatricalSpecialCandidate(note, fileNameOnly, parentHint);

  // Gate 0: Non-Video Resource Guard (highest priority — OST/FLAC/Comic/AVIF never enter S00)
  const nonVideoCheck = detectNonVideoResource(combinedText);
  const fileNonVideoCheck = fileNameOnly ? detectNonVideoResource(fileNameOnly) : { isNonVideo: false, reason: '' };
  if (nonVideoCheck.isNonVideo || fileNonVideoCheck.isNonVideo) {
    const reason = nonVideoCheck.reason || fileNonVideoCheck.reason || '候选为非视频资源，已拦截';
    return {
      confidence: 'unmatched',
      score: 0,
      parsed,
      reasonCode: 'non_video_blocked',
      reason: `${reason}，禁止进入主剧 Season 00`,
      blockMovieFallback: false,
    };
  }

  const eligibleSubs = lockedSub
    ? lockedSub.media_type === 'tv'
      ? [lockedSub]
      : []
    : subs.filter((s) => s.media_type === 'tv' && s.status !== 'paused');

  if (eligibleSubs.length === 0) {
    return {
      confidence: 'unmatched',
      score: 0,
      parsed,
      reasonCode: 'no_tv_sub_matched',
      reason: '当前无可用 TV 主剧订阅可匹配 Season 00',
      blockMovieFallback: false,
    };
  }

  // Step 1: Lock unique main TV subscription
  let matchedSub: SpecialsTvSubCandidate | undefined;
  let effectiveSubtitle = parsed.specialSubtitle;
  let matchedViaBareSubtitle = false;

  if (lockedSub && trustLockedSubFranchise) {
    matchedSub = lockedSub;
    // Strip lockedSub's title prefix from subtitle if present
    if (!parsed.franchisePrefix && effectiveSubtitle) {
      const split = trySplitSpaceSeparatedPrefixForSub(effectiveSubtitle, lockedSub);
      if (split) effectiveSubtitle = split.subtitle;
    }
  } else if (parsed.franchisePrefix) {
    // Prefix match mode
    const scoredSubs = eligibleSubs
      .map((sub) => ({
        sub,
        score: scoreFranchisePrefixAgainstTvSub(parsed.franchisePrefix, sub, customReplaceRules),
      }))
      .filter((x) => x.score >= 0.82)
      .sort((a, b) => b.score - a.score);

    if (scoredSubs.length === 0) {
      return {
        confidence: 'unmatched',
        score: 0,
        parsed,
        reasonCode: 'no_tv_sub_matched',
        reason: `前缀「${parsed.franchisePrefix}」未匹配到任何已订阅 TV 主剧`,
        blockMovieFallback: false,
      };
    }
    if (scoredSubs.length >= 2 && scoredSubs[0].score - scoredSubs[1].score < 0.1) {
      return {
        confidence: 'ambiguous',
        candidateSubs: scoredSubs.map((x) => ({
          subId: x.sub.id,
          tmdbId: x.sub.tmdb_id,
          title: x.sub.official || x.sub.title,
          score: x.score,
        })),
        score: scoredSubs[0].score,
        scoreGap: scoredSubs[0].score - scoredSubs[1].score,
        parsed,
        reasonCode: 'multi_tv_sub_ambiguous',
        reason: `前缀「${parsed.franchisePrefix}」同时命中多部主剧（${scoredSubs
          .slice(0, 3)
          .map((x) => x.sub.official || x.sub.title)
          .join(' / ')}），未能唯一匹配 Season 00，回退独立电影流程`,
        blockMovieFallback: false,
      };
    }
    matchedSub = scoredSubs[0].sub;
  } else {
    // No explicit franchisePrefix:
    // First try space-separated prefix split against subscribed TV shows (e.g. "吞噬星空 血洛大陆 2024")
    const spaceSplitHits: Array<{ sub: SpecialsTvSubCandidate; subtitle: string; score: number }> = [];
    for (const sub of eligibleSubs) {
      const split = trySplitSpaceSeparatedPrefixForSub(parsed.specialSubtitle, sub);
      if (split) {
        spaceSplitHits.push({ sub, subtitle: split.subtitle, score: 0.98 });
      }
    }

    if (spaceSplitHits.length === 1) {
      matchedSub = spaceSplitHits[0].sub;
      effectiveSubtitle = spaceSplitHits[0].subtitle;
    } else if (spaceSplitHits.length >= 2) {
      return {
        confidence: 'ambiguous',
        candidateSubs: spaceSplitHits.map((x) => ({
          subId: x.sub.id,
          tmdbId: x.sub.tmdb_id,
          title: x.sub.official || x.sub.title,
          score: x.score,
        })),
        score: spaceSplitHits[0].score,
        parsed,
        reasonCode: 'multi_tv_sub_ambiguous',
        reason: `候选标题同时匹配多部主剧前缀，未能唯一匹配 Season 00，回退独立电影流程`,
        blockMovieFallback: false,
      };
    } else {
      // Bare subtitle reverse lookup across all eligible TV subs' Season 00 indexes
      // Strict guard: require >= 3 effective chars and exact/high (>= 0.90) match on UNIQUELY 1 TV show!
      if (countEffectiveTitleChars(effectiveSubtitle) < 3) {
        return {
          confidence: 'unmatched',
          score: 0,
          parsed,
          reasonCode: 'no_tv_sub_matched',
          reason: '候选缺少主剧前缀且裸副标题长度不足 3 个有效字符，无法反查主剧 Season 00',
          blockMovieFallback: false,
        };
      }

      const bareHits: Array<{ sub: SpecialsTvSubCandidate; score: number }> = [];
      for (const sub of eligibleSubs) {
        if (!Array.isArray(sub.specials) || sub.specials.length === 0) continue;
        // Skip if attached CJK collision with sub's own title (e.g. "海贼王女" vs "海贼王")
        const normSubTitle = normalizeText(sub.official || sub.title);
        const normCand = normalizeText(effectiveSubtitle);
        if (hasAttachedCjkTitleCollision(effectiveSubtitle, sub.official || sub.title, normCand, normSubTitle)) {
          continue;
        }
        const idx = buildSpecialsEpisodeIndex(sub.specials, {
          showTitle: sub.official || sub.title,
          showAliases: getTvSubFranchiseVariants(sub),
          tmdbId: sub.tmdb_id,
        });
        let bestGroupSim = 0;
        for (const grp of idx.groups) {
          // Year guard during bare lookup
          if (parsed.hintYear && grp.years.length > 0) {
            const hy = parseInt(parsed.hintYear, 10);
            if (!grp.years.some((y) => Math.abs(parseInt(y, 10) - hy) <= 1)) continue;
          }
          const sim = scoreSpecialSubtitleAgainstGroup(effectiveSubtitle, grp, customReplaceRules);
          if (sim > bestGroupSim) bestGroupSim = sim;
        }
        if (bestGroupSim >= 0.9) {
          bareHits.push({ sub, score: bestGroupSim });
        }
      }

      if (bareHits.length === 0) {
        return {
          confidence: 'unmatched',
          score: 0,
          parsed,
          reasonCode: 'no_tv_sub_matched',
          reason: `未匹配到已订阅 TV 主剧或其 Season 00 特辑（${effectiveSubtitle}）`,
          blockMovieFallback: false,
        };
      }
      if (bareHits.length >= 2) {
        bareHits.sort((a, b) => b.score - a.score);
        return {
          confidence: 'ambiguous',
          candidateSubs: bareHits.map((x) => ({
            subId: x.sub.id,
            tmdbId: x.sub.tmdb_id,
            title: x.sub.official || x.sub.title,
            score: x.score,
          })),
          score: bareHits[0].score,
          scoreGap: bareHits[0].score - bareHits[1].score,
          parsed,
          reasonCode: 'multi_tv_sub_ambiguous',
          reason: `裸副标题「${effectiveSubtitle}」同时命中 ${bareHits.length} 部主剧的 Season 00（${bareHits
            .slice(0, 3)
            .map((x) => x.sub.official || x.sub.title)
            .join(' / ')}），未能唯一匹配 Season 00，回退独立电影流程`,
          blockMovieFallback: false,
        };
      }
      matchedSub = bareHits[0].sub;
      matchedViaBareSubtitle = true;
    }
  }

  // Gate 2.5: Cross-Format Conflict Check (anime TV sub must NEVER absorb live-action movie!)
  const formatErr = hasSpecialCrossFormatConflict(combinedText, matchedSub);
  if (formatErr) {
    return {
      confidence: 'unmatched',
      score: 0,
      parsed,
      reasonCode: 'cross_format_conflict',
      reason: formatErr,
      blockMovieFallback: false,
    };
  }

  const subDisplayName = matchedSub.official || matchedSub.title;
  const index = buildSpecialsEpisodeIndex(matchedSub.specials || [], {
    showTitle: subDisplayName,
    showAliases: getTvSubFranchiseVariants(matchedSub),
    tmdbId: matchedSub.tmdb_id,
  });

  if (index.groups.length === 0) {
    return {
      confidence: 'unmatched',
      matchedSub,
      score: 0,
      parsed,
      reasonCode: 'no_s00_catalog',
      reason: `命中主剧《${subDisplayName}》，但该剧 TMDB Season 00 暂无特辑条目，回退独立电影流程`,
      blockMovieFallback: false,
    };
  }

  // Step 2A: Explicit S00E0N check
  if (parsed.explicitS00Episode !== null) {
    const exactEp = index.episodes.find((e) => e.episodeNumber === parsed.explicitS00Episode);
    if (!exactEp) {
      return {
        confidence: 'unmatched',
        matchedSub,
        score: 0,
        parsed,
        reasonCode: 's00_not_found',
        reason: `命中主剧《${subDisplayName}》，但 TMDB Season 00 中不存在 S00E${String(parsed.explicitS00Episode).padStart(2, '0')}，回退独立电影流程`,
        blockMovieFallback: false,
      };
    }
    if (parsed.hintYear && exactEp.year && Math.abs(parseInt(parsed.hintYear, 10) - parseInt(exactEp.year, 10)) > 1) {
      return {
        confidence: 'ambiguous',
        matchedSub,
        score: 0.7,
        parsed,
        reasonCode: 's00_year_conflict',
        reason: `主剧《${subDisplayName}》S00E${String(exactEp.episodeNumber).padStart(2, '0')} 年份冲突（候选 ${parsed.hintYear} vs TMDB ${exactEp.year}），未归入 Season 00`,
        blockMovieFallback: false,
      };
    }
    const grp = index.groups.find((g) => g.episodeNumbers.includes(exactEp.episodeNumber));
    const epStr = String(exactEp.episodeNumber).padStart(2, '0');
    return {
      confidence: 'high',
      matchedSub,
      season: 0,
      episodeNumber: exactEp.episodeNumber,
      episodeStr: epStr,
      matchedGroup: grp,
      score: 0.98,
      scoreGap: 1.0,
      parsed,
      reasonCode: 'matched_s00_explicit_ep',
      reason: `命中主剧《${subDisplayName}》显式特辑 S00E${epStr}（${exactEp.rawName || exactEp.baseTitle}）`,
      blockMovieFallback: true,
    };
  }

  // Step 2B: Require non-empty specialSubtitle (bare "完美世界剧场版01.mp4" without subtitle MUST NOT silently become S00E01!)
  if (!effectiveSubtitle || countEffectiveTitleChars(effectiveSubtitle) < 2) {
    return {
      confidence: 'ambiguous',
      matchedSub,
      score: 0.5,
      parsed,
      reasonCode: 's00_missing_subtitle',
      reason: `命中主剧《${subDisplayName}》剧场版/特辑标识，但缺少副标题（无法唯一确定 Season 00 集号，不盲写 S00E01）`,
      blockMovieFallback: false,
    };
  }

  // Step 2C: Score effectiveSubtitle against all S00 groups
  const scoredGroups = index.groups
    .map((group) => ({
      group,
      score: scoreSpecialSubtitleAgainstGroup(effectiveSubtitle, group, customReplaceRules),
    }))
    .sort((a, b) => b.score - a.score);

  const best = scoredGroups[0];
  const second = scoredGroups[1];
  const scoreGap = second ? Math.round((best.score - second.score) * 1000) / 1000 : 1.0;

  const minSimThreshold = matchedViaBareSubtitle ? 0.9 : 0.82;
  if (!best || best.score < minSimThreshold) {
    return {
      confidence: 'unmatched',
      matchedSub,
      score: best?.score || 0,
      scoreGap,
      parsed,
      reasonCode: best && best.score >= 0.5 ? 's00_score_too_low' : 's00_not_found',
      reason: `命中主剧《${subDisplayName}》，但副标题「${effectiveSubtitle}」在 TMDB Season 00 中未达到高置信匹配（最高 ${(
        (best?.score || 0) * 100
      ).toFixed(0)}%），回退独立电影流程`,
      blockMovieFallback: false,
    };
  }

  if (second && scoreGap < 0.1) {
    return {
      confidence: 'ambiguous',
      matchedSub,
      matchedGroup: best.group,
      score: best.score,
      scoreGap,
      parsed,
      reasonCode: 's00_gap_too_small',
      reason: `主剧《${subDisplayName}》Season 00 存在相近特辑候选（「${best.group.baseTitle}」${(best.score * 100).toFixed(0)}% vs 「${second.group.baseTitle}」${(second.score * 100).toFixed(0)}%，分差 < 0.10），未归入 Season 00`,
      blockMovieFallback: false,
    };
  }

  // Year compatibility gate: |Δy| <= 1 when both candidate and S00 group have valid years
  if (parsed.hintYear && best.group.years.length > 0) {
    const hy = parseInt(parsed.hintYear, 10);
    const yearOk = best.group.years.some((y) => Math.abs(parseInt(y, 10) - hy) <= 1);
    if (!yearOk) {
      return {
        confidence: 'ambiguous',
        matchedSub,
        matchedGroup: best.group,
        score: best.score,
        scoreGap,
        parsed,
        reasonCode: 's00_year_conflict',
        reason: `主剧《${subDisplayName}》特辑「${best.group.baseTitle}」年份冲突（候选 ${parsed.hintYear} vs TMDB ${best.group.years.join('/')}，|Δy| > 1），未归入 Season 00`,
        blockMovieFallback: false,
      };
    }
  }

  // Step 2D: Single-episode group vs Multi-part group mapping
  if (best.group.episodeNumbers.length === 1) {
    if (parsed.partIndex !== null && parsed.partIndex > 1) {
      return {
        confidence: 'ambiguous',
        matchedSub,
        matchedGroup: best.group,
        score: best.score,
        scoreGap,
        parsed,
        reasonCode: 's00_part_out_of_range',
        reason: `主剧《${subDisplayName}》特辑「${best.group.baseTitle}」在 TMDB Season 00 仅 1 集，但候选分段序号为 ${parsed.partIndex}，未归入 Season 00`,
        blockMovieFallback: false,
      };
    }
    const epNum = best.group.episodeNumbers[0];
    const epStr = String(epNum).padStart(2, '0');
    return {
      confidence: 'high',
      matchedSub,
      season: 0,
      episodeNumber: epNum,
      episodeStr: epStr,
      matchedGroup: best.group,
      score: best.score,
      scoreGap,
      parsed,
      reasonCode: 'matched_s00_single',
      reason: `高置信命中主剧《${subDisplayName}》Season 00 特辑「${best.group.baseTitle}」→ S00E${epStr}`,
      blockMovieFallback: true,
    };
  }

  // Multi-part special group (e.g. 火之灰烬 E01-E03)
  const effectivePart =
    parsed.partIndex !== null
      ? parsed.partIndex
      : parsed.partSemantic === 'last'
        ? best.group.episodeNumbers.length
        : null;

  if (parsed.isCompleteCompilation && effectivePart === null) {
    return {
      confidence: 'ambiguous',
      matchedSub,
      matchedGroup: best.group,
      score: best.score,
      scoreGap,
      parsed,
      reasonCode: 's00_compilation_ambiguous',
      reason: `主剧《${subDisplayName}》多集特辑「${best.group.baseTitle}」（共 ${best.group.episodeNumbers.length} 集）命中单文件完整合集版，不盲写 S00E01，未归入 Season 00`,
      blockMovieFallback: false,
    };
  }

  if (effectivePart === null) {
    return {
      confidence: 'ambiguous',
      matchedSub,
      matchedGroup: best.group,
      score: best.score,
      scoreGap,
      parsed,
      reasonCode: 's00_missing_part_index',
      reason: `主剧《${subDisplayName}》特辑「${best.group.baseTitle}」在 TMDB Season 00 拆分为 ${best.group.episodeNumbers.length} 集，但候选缺少有效分段序号，不盲写 S00E01，未归入 Season 00`,
      blockMovieFallback: false,
    };
  }

  if (effectivePart < 1 || effectivePart > best.group.episodeNumbers.length) {
    return {
      confidence: 'ambiguous',
      matchedSub,
      matchedGroup: best.group,
      score: best.score,
      scoreGap,
      parsed,
      reasonCode: 's00_part_out_of_range',
      reason: `主剧《${subDisplayName}》特辑「${best.group.baseTitle}」共 ${best.group.episodeNumbers.length} 集，候选分段序号 ${effectivePart} 越界，未归入 Season 00`,
      blockMovieFallback: false,
    };
  }

  const epNum = best.group.episodeNumbers[effectivePart - 1];
  const epStr = String(epNum).padStart(2, '0');
  return {
    confidence: 'high',
    matchedSub,
    season: 0,
    episodeNumber: epNum,
    episodeStr: epStr,
    matchedGroup: best.group,
    score: best.score,
    scoreGap,
    parsed,
    reasonCode: 'matched_s00_multipart',
    reason: `高置信命中主剧《${subDisplayName}》多集特辑「${best.group.baseTitle}」第 ${effectivePart}/${best.group.episodeNumbers.length} 部分 → S00E${epStr}`,
    blockMovieFallback: true,
  };
}




