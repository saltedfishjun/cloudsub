/**
 * Universal Chinese/English Fuzzy & Pinyin Matching Engine for CloudSub & Emby Search.
 *
 * Uses built-in ICU Pinyin collation (`zh-CN`) + common film/TV character overrides
 * to compute Chinese Pinyin initials with zero external dependencies, combined with:
 * - Exact / prefix / substring matching on title, aliases, original title, folder path
 * - Pinyin initials matching (e.g. "lldq" -> "流浪地球", "qyn" -> "庆余年", "frxxz" -> "凡人修仙传")
 * - Multi-keyword AND matching across title, actors, genres, year, overview (e.g. "诺兰 科幻")
 * - Ordered character subsequence & bigram typo tolerance (e.g. "流浪地求" -> "流浪地球")
 * - Full support for 1-character CJK searches (e.g. "龙", "影", "光")
 */

const zhCollator = new Intl.Collator('zh-CN', { sensitivity: 'base' });

// Standard GB2312/ICU Pinyin boundary characters for letters a..z (excluding i, u, v)
const PINYIN_BOUNDARIES: Array<[string, string]> = [
  ['a', '阿'],
  ['b', '芭'],
  ['c', '擦'],
  ['d', '搭'],
  ['e', '蛾'],
  ['f', '发'],
  ['g', '噶'],
  ['h', '哈'],
  ['j', '讥'],
  ['k', '喀'],
  ['l', '垃'],
  ['m', '妈'],
  ['n', '拿'],
  ['o', '哦'],
  ['p', '啪'],
  ['q', '期'],
  ['r', '然'],
  ['s', '撒'],
  ['t', '塌'],
  ['w', '挖'],
  ['x', '昔'],
  ['y', '压'],
  ['z', '匝'],
];

// High-frequency polyphonic or outside-GB2312 movie/anime title overrides
const CHAR_INITIAL_OVERRIDES: Record<string, string> = {
  哪: 'n',
  吒: 'z',
  嬛: 'h',
  飙: 'b',
  穹: 'q',
  芙: 'f',
  莉: 'l',
  莲: 'l',
  诡: 'g',
  秘: 'm',
  重: 'c',
  长: 'c',
  乐: 'l',
  行: 'x',
  藏: 'c',
  传: 'z',
  朝: 'c',
  奇: 'q',
  庆: 'q',
  凡: 'f',
  修: 'x',
  仙: 'x',
  逆: 'n',
  剑: 'j',
  斗: 'd',
  破: 'p',
  苍: 'c',
  鬼: 'g',
  灭: 'm',
  进: 'j',
  击: 'j',
  葬: 'z',
  送: 's',
  沙: 's',
  丘: 'q',
  盗: 'd',
  梦: 'm',
  空: 'k',
  间: 'j',
  星: 'x',
  际: 'j',
  穿: 'c',
  越: 'y',
  流: 'l',
  浪: 'l',
  地: 'd',
  球: 'q',
  三: 's',
  体: 't',
  甄: 'z',
  琅: 'l',
  琊: 'y',
  榜: 'b',
  黑: 'h',
  神: 's',
  话: 'h',
  悟: 'w',
  漫: 'm',
  威: 'w',
  复: 'f',
  仇: 'c',
  者: 'z',
  联: 'l',
  盟: 'm',
  蝙: 'b',
  蝠: 'f',
  侠: 'x',
  蜘: 'z',
  蛛: 'z',
  钢: 'g',
  铁: 't',
  哈: 'h',
  利: 'l',
  波: 'b',
  特: 't',
  指: 'z',
  环: 'h',
  王: 'w',
  权: 'q',
  力: 'l',
  游: 'y',
  戏: 'x',
  绝: 'j',
  命: 'm',
  毒: 'd',
  师: 's',
  怪: 'g',
  物: 'w',
  语: 'y',
  柯: 'k',
  南: 'n',
  火: 'h',
  影: 'y',
  海: 'h',
  贼: 'z',
  龙: 'l',
  珠: 'z',
  奥: 'a',
  本: 'b',
  默: 'm',
  阿: 'a',
  达: 'd',
  泰: 't',
  坦: 't',
  尼: 'n',
  克: 'k',
  号: 'h',
  肖: 'x',
  申: 's',
  救: 'j',
  赎: 's',
  霸: 'b',
  别: 'b',
  姬: 'j',
  千: 'q',
  与: 'y',
  寻: 'x',
  铃: 'l',
  芽: 'y',
  之: 'z',
  旅: 'l',
  君: 'j',
  名: 'm',
  咒: 'z',
  术: 's',
  回: 'h',
  战: 'z',
  谍: 'd',
  过: 'g',
  家: 'j',
  孤: 'g',
  独: 'd',
  摇: 'y',
  滚: 'g',
  药: 'y',
  屋: 'w',
  少: 's',
  女: 'n',
  呢: 'n',
  喃: 'n',
};

const initialCharCache = new Map<string, string>();

function getCjkCharInitial(ch: string): string {
  const override = CHAR_INITIAL_OVERRIDES[ch];
  if (override) return override;
  const cached = initialCharCache.get(ch);
  if (cached !== undefined) return cached;

  let letter = '';
  for (let i = PINYIN_BOUNDARIES.length - 1; i >= 0; i--) {
    if (zhCollator.compare(ch, PINYIN_BOUNDARIES[i][1]) >= 0) {
      letter = PINYIN_BOUNDARIES[i][0];
      break;
    }
  }
  if (initialCharCache.size < 4000) {
    initialCharCache.set(ch, letter);
  }
  return letter;
}

export function normalizeFuzzyText(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s·:：\-—–_'"`()（）[\]【】《》!?！？,，.。/\\]+/g, '')
    .trim();
}

export function getPinyinInitials(text: string): string {
  const s = String(text || '').trim();
  if (!s) return '';
  let out = '';
  let inAsciiWord = false;
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) {
      inAsciiWord = false;
      const ini = getCjkCharInitial(ch);
      if (ini) out += ini;
    } else if (/[a-zA-Z]/.test(ch)) {
      if (!inAsciiWord) {
        out += ch.toLowerCase();
        inAsciiWord = true;
      }
    } else if (/[0-9]/.test(ch)) {
      inAsciiWord = false;
      out += ch;
    } else {
      inAsciiWord = false;
    }
  }
  return out;
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
  if (!needle || !haystack || needle.length > haystack.length) return false;
  let j = 0;
  for (let i = 0; i < haystack.length && j < needle.length; i++) {
    if (haystack[i] === needle[j]) j += 1;
  }
  return j === needle.length;
}

function charOverlapRatio(a: string, b: string): number {
  if (!a || !b) return 0;
  const setA = new Set(Array.from(a));
  const setB = new Set(Array.from(b));
  let inter = 0;
  for (const c of setA) {
    if (setB.has(c)) inter += 1;
  }
  return inter / Math.max(setA.size, 1);
}

export interface FuzzyMatchTarget {
  title: string;
  originalTitle?: string;
  aliases?: string[];
  year?: string;
  genres?: string[];
  actors?: string[];
  overview?: string;
  folderPath?: string;
  pyi?: string;
}

/**
 * Compute relevance score (0 = no match, higher = better match).
 * Supports single-char CJK, pinyin acronyms, partial titles, typos, and multi-token queries.
 */
export function scoreMediaFuzzyMatch(rawQuery: string, target: FuzzyMatchTarget): number {
  const cleanQuery = String(rawQuery || '')
    .replace(/^@+/, '')
    .trim();
  if (!cleanQuery) return 0;

  const qNorm = normalizeFuzzyText(cleanQuery);
  if (!qNorm) return 0;

  const titleNorm = normalizeFuzzyText(target.title);
  const origNorm = normalizeFuzzyText(target.originalTitle || '');
  const aliasNorms = (target.aliases || []).map(normalizeFuzzyText).filter(Boolean);
  const folderNorm = normalizeFuzzyText(target.folderPath || '');
  const genresText = (target.genres || []).join(' ').toLowerCase();
  const actorsText = (target.actors || []).join(' ').toLowerCase();
  const overviewText = String(target.overview || '').toLowerCase();
  const yearText = String(target.year || '').trim();

  const isAsciiQuery = /^[a-z0-9]+$/i.test(qNorm);
  const titlePyi = (target.pyi || getPinyinInitials(target.title)).toLowerCase();
  const aliasPyis = (target.aliases || []).map((a) => getPinyinInitials(a).toLowerCase()).filter(Boolean);

  let best = 0;

  // 1. Direct Title / Original Title / Alias match
  if (titleNorm && titleNorm === qNorm) {
    best = Math.max(best, 150);
  } else if (origNorm && origNorm === qNorm) {
    best = Math.max(best, 140);
  } else if (aliasNorms.some((a) => a === qNorm)) {
    best = Math.max(best, 135);
  } else if (titleNorm && titleNorm.startsWith(qNorm)) {
    best = Math.max(best, 118);
  } else if (titleNorm && titleNorm.includes(qNorm)) {
    best = Math.max(best, 98);
  } else if (origNorm && origNorm.includes(qNorm)) {
    best = Math.max(best, 90);
  } else if (aliasNorms.some((a) => a.includes(qNorm))) {
    best = Math.max(best, 88);
  } else if (folderNorm && folderNorm.includes(qNorm)) {
    best = Math.max(best, 76);
  }

  // 2. Pinyin initials match for Latin queries (e.g. "lldq" -> "流浪地球", "qyn" -> "庆余年")
  if (isAsciiQuery && qNorm.length >= 2) {
    if (titlePyi === qNorm) {
      best = Math.max(best, 112);
    } else if (titlePyi.startsWith(qNorm)) {
      best = Math.max(best, 94);
    } else if (titlePyi.includes(qNorm)) {
      best = Math.max(best, 78);
    } else if (aliasPyis.some((p) => p === qNorm || p.startsWith(qNorm))) {
      best = Math.max(best, 82);
    }
  }

  // 3. Ordered character subsequence (e.g. "流浪球" -> "流浪地球", "凡人传" -> "凡人修仙传")
  if (best < 70 && qNorm.length >= 2 && titleNorm && isOrderedSubsequence(qNorm, titleNorm)) {
    const ratio = qNorm.length / Math.max(titleNorm.length, 1);
    best = Math.max(best, Math.round(58 + ratio * 24));
  }

  // 4. Typo tolerance via CJK character overlap (e.g. "流浪地求" -> "流浪地球")
  if (best < 55 && qNorm.length >= 3 && titleNorm && !isAsciiQuery) {
    const overlap = charOverlapRatio(qNorm, titleNorm);
    if (overlap >= 0.66) {
      best = Math.max(best, Math.round(45 + overlap * 20));
    }
  }

  // 5. Actor / Genre / Year / Overview keyword match
  const qLower = cleanQuery.toLowerCase();
  if (actorsText && actorsText.includes(qLower)) {
    best = Math.max(best, 84);
  }
  if (genresText && genresText.includes(qLower)) {
    best = Math.max(best, 64);
  }
  if (yearText && qNorm === yearText) {
    best = Math.max(best, 52);
  }
  if (overviewText && qLower.length >= 2 && overviewText.includes(qLower)) {
    best = Math.max(best, 50);
  }

  // 6. Multi-token AND match (e.g. "诺兰 科幻", "漫威 2024", "沈腾 喜剧")
  const tokens = cleanQuery
    .toLowerCase()
    .split(/[\s+/|,，]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length >= 2) {
    const bag = `${target.title} ${target.originalTitle || ''} ${(target.aliases || []).join(' ')} ${actorsText} ${genresText} ${yearText} ${overviewText} ${target.folderPath || ''}`.toLowerCase();
    const bagNorm = normalizeFuzzyText(bag);
    let matchedCount = 0;
    for (const tk of tokens) {
      const tkNorm = normalizeFuzzyText(tk);
      if (
        bag.includes(tk) ||
        (tkNorm && bagNorm.includes(tkNorm)) ||
        (/^[a-z0-9]{2,}$/i.test(tkNorm) && titlePyi.includes(tkNorm))
      ) {
        matchedCount += 1;
      }
    }
    if (matchedCount === tokens.length) {
      best = Math.max(best, 88);
    } else if (matchedCount >= Math.ceil(tokens.length * 0.66)) {
      best = Math.max(best, 54);
    }
  }

  return best;
}

export function hasFuzzyMinimumQuery(rawQuery: string): boolean {
  const q = String(rawQuery || '').replace(/^@+/, '').trim();
  if (!q || q.length > 80) return false;
  // Allow 1+ CJK character (e.g., "龙", "影", "猫") or 2+ ASCII chars
  if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(q)) {
    return q.length >= 1;
  }
  return q.length >= 2;
}
