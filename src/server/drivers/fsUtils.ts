export const VIDEO_EXT_RE = /\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb)$/i;
export const SUBTITLE_EXT_RE = /\.(ass|srt|ssa|sub|sup|vtt)$/i;
const SCRAPED_JUNK_FILE_RE =
  /\.(nfo|jpg|jpeg|png|webp|bmp|gif|tbn|svg|txt|url|html|htm|md|xml|sfv|md5|sha1|par2|bif|trickplay|edl|db|ini|lnk|torrent|nzb)$/i;
export const SCRAPED_JUNK_EXACT_RE =
  /^(poster|fanart|backdrop|banner|clearlogo|clearart|logo|thumb|landscape|disc|discart|keyart|folder|movie|tvshow|season\d+-poster|season-all-poster|season-specials-poster|thumbs\.db|desktop\.ini|\.ds_store)$/i;
export const SCRAPED_JUNK_DIR_RE =
  /^(extrafanart|extrathumbs|actors|\.actors|trailers|featurettes|behind the scenes|deleted scenes|interviews|shorts|samples|sample|metadata|@eaDir|\.trickplay|backdrops|theme-music)$/i;
export const CS_RX_FOLDER_RE = /^_cs_rx_(\d{13})_[a-z0-9]{4,}$/i;

const AD_DOMAIN_RE =
  /(?:^|[\s._\-()（）\[\]【】])(?:www\.)?[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.(?:com|net|org|cc|cn|tv|vip|top|xyz|app|me|pro|club|win|icu|live|bet|fun|buzz|site|online|store|shop|work|info|la|pw|gg|to|io|co|uk|tw|hk|jp)(?=$|[\s._\-()（）\[\]【】/])/i;

const AD_JUNK_STRONG_RE =
  /(?:嫂子直播|美女直播|福利直播|激情直播|同城直播|大秀直播|色情直播|成人直播|秀场直播|裸聊|约炮|台湾\s*UU\s*聊天室|UU\s*聊天室|美女聊天室|成人聊天室|同城聊天室|激情聊天室|视频聊天室|蜂窝加速器|加速器(?:下载|官网|免费|推荐|永久)?|莆田鞋|高仿鞋|复刻表|微信扫一扫|扫码关注|扫码进群|扫码领|关注公众号|微信公众号|公众号(?:推荐|免费|二维码)?|福利导航|网址导航|导航页|永久回家地址|回家地址|地址发布页?|最新地址|永久地址|防失联|防走丢|防迷路|澳门新葡京|新葡京|威尼斯人|在线发牌|美女荷官|博彩|赌博|棋牌娱乐|网赌|刷单兼职|代理加盟)/i;

const AD_JUNK_VIDEO_SOFT_DOMAIN_RE =
  /(?:直播|聊天室|加速器|导航|福利|免费看|在线看|交友|约会|成人|色情|赌场|娱乐城)/i;

const AD_JUNK_NON_VIDEO_RE =
  /(?:直播|聊天室|加速器|莆田鞋|公众号|微信扫一扫|扫一扫|二维码|导航|地址发布|回家地址|最新地址|永久地址|防失联|防走丢|防迷路|免费领|福利群?|约炮|裸聊|博彩|赌博|新葡京|威尼斯人|棋牌|荷官|高仿鞋|梯子|vpn|加群|进群|资源群|夸克群|电报群|玩偶哥|神秘的哥哥|点击头像|订阅优质)/i;

const AD_JUNK_SHORTCUT_EXT_RE = /\.(url|lnk|webloc|desktop)$/i;

export const AD_PLACEHOLDER_MAX_BYTES = 1_048_576; // 1 MiB

const AD_PLACEHOLDER_VIDEO_HINT_RE =
  /(?:更多(?:免费|优质|高清|精彩|最新)?(?:资源|影视|电影|剧集|视频|大片|内容|…|\.{2,})?|高清剧集网|电影天堂|阳光电影|飘花电影|最新电影|高清电影|剧集网|资源网|发布页|网址|请访问|收藏网址|永久域名|备用域名|宣传片头|片头广告|广告|推广|扫码|公众号|二维码|sample)/i;

const COMPILATION_KEEP_GUARD_RE = /(?:合集篇|合集版|全集|合集)/i;

const MEDIA_EPISODE_OR_TMDB_GUARD_RE =
  /(?<![A-Za-z0-9])S\d{1,2}\s*E\d{1,4}(?!\d)|第\s*\d{1,4}\s*[集话話期回]|(?<![A-Za-z0-9])EP?\s*\d{1,4}(?![A-Za-z0-9])|[\[\【]\s*\d{1,3}_\d{1,4}(?:\.5)?(?:v\d)?\s*[\]\】]|(?<![\d全共至到\-~～])\d{1,4}(?:\.5)?\s*[集话話](?![\d\-~～至到])|\{tmdb-\d+\}/i;

const MEDIA_YEAR_GUARD_RE = /(?:^|[^\d])(?:19[5-9]\d|20[0-3]\d)(?!\d)/;

const MEDIA_TECH_GUARD_RE =
  /(?<![A-Za-z0-9])(?:4320p|2160p|1080p|720p|4k|uhd|bluray|blu-?ray|bdrip|web-?dl|webrip|remux|hevc|x26[45]|h\.?26[45])(?![A-Za-z0-9])/i;

/**
 * Identifies tiny (<1MB) ad/promo placeholder videos bundled inside torrent/pan folders
 * (e.g. 636KB "【更多…】.mkv" inside "【高清剧集网…】") while strictly protecting real episodes,
 * compilations ("合集篇"), and files with unknown/zero size.
 */
export function isSmallAdPlaceholderVideoFile(name: string, sizeBytes?: number): boolean {
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes)) return false;
  if (sizeBytes <= 0 || sizeBytes >= AD_PLACEHOLDER_MAX_BYTES) return false;
  const n = String(name || '').trim();
  if (!n || !VIDEO_EXT_RE.test(n)) return false;
  const stem = n.replace(VIDEO_EXT_RE, '').trim();
  if (!stem) return true;
  if (COMPILATION_KEEP_GUARD_RE.test(stem)) return false;
  if (
    AD_PLACEHOLDER_VIDEO_HINT_RE.test(stem) ||
    AD_JUNK_STRONG_RE.test(stem) ||
    AD_JUNK_NON_VIDEO_RE.test(stem) ||
    AD_DOMAIN_RE.test(stem)
  ) {
    return true;
  }
  if (MEDIA_EPISODE_OR_TMDB_GUARD_RE.test(stem)) return false;
  return true;
}

/**
 * Identifies unmistakable spam/ad video files bundled inside torrent/pan folders
 * (e.g. "嫂子直播-uuf36.com.mp4", "蜂窝加速器.mp4", "台湾UU聊天室.mp4") as well as
 * <1MB ad placeholder videos (when `sizeBytes` is supplied), while strictly protecting
 * real movies/TV episodes whose titles happen to contain "直播"/"聊天室".
 */
export function isAdJunkVideoFile(name: string, sizeBytes?: number): boolean {
  const n = String(name || '').trim();
  if (!n || !VIDEO_EXT_RE.test(n)) return false;
  if (sizeBytes !== undefined && isSmallAdPlaceholderVideoFile(n, sizeBytes)) return true;
  const stem = n.replace(VIDEO_EXT_RE, '').trim();
  if (!stem) return false;
  if (MEDIA_EPISODE_OR_TMDB_GUARD_RE.test(stem)) return false;
  if (MEDIA_YEAR_GUARD_RE.test(stem) && MEDIA_TECH_GUARD_RE.test(stem)) return false;
  if (AD_JUNK_STRONG_RE.test(stem)) return true;
  if (AD_JUNK_VIDEO_SOFT_DOMAIN_RE.test(stem) && AD_DOMAIN_RE.test(stem)) return true;
  return false;
}

/**
 * Identifies explicit spam/ad files (both ad-junk videos and ad non-video files like
 * "蜂窝加速器.html", "台湾UU聊天室.jpg", "导航.url", "微信扫一扫.png", "莆田鞋.txt").
 */
export function isAdJunkFile(name: string): boolean {
  const n = String(name || '').trim();
  if (!n || SUBTITLE_EXT_RE.test(n)) return false;
  if (VIDEO_EXT_RE.test(n)) return isAdJunkVideoFile(n);
  return AD_JUNK_SHORTCUT_EXT_RE.test(n) || AD_JUNK_STRONG_RE.test(n) || AD_JUNK_NON_VIDEO_RE.test(n);
}

/**
 * Identifies spam/ad folders (e.g. "台湾UU聊天室", "蜂窝加速器", "莆田鞋", "微信公众号", "微信扫一扫", "福利导航")
 * while protecting legitimate movie/TV folders (e.g. "死亡直播 (2007)", "聊天室 (2010) {tmdb-45162}").
 */
export function isAdJunkDir(name: string): boolean {
  const n = String(name || '').trim();
  if (!n) return false;
  if (MEDIA_EPISODE_OR_TMDB_GUARD_RE.test(n)) return false;
  if (MEDIA_YEAR_GUARD_RE.test(n) || MEDIA_TECH_GUARD_RE.test(n)) return false;
  if (AD_JUNK_STRONG_RE.test(n)) return true;
  if (AD_JUNK_VIDEO_SOFT_DOMAIN_RE.test(n) && AD_DOMAIN_RE.test(n)) return true;
  if (
    /^(?:直播|免费直播|聊天室|加速器|莆田鞋|公众号|微信扫一扫|扫一扫|二维码|导航|福利导航|广告|推广|免费福利|同城交友)$/.test(
      n
    )
  ) {
    return true;
  }
  return false;
}

export function isScrapedJunkFile(name: string): boolean {
  const n = String(name || '').trim();
  if (!n || SUBTITLE_EXT_RE.test(n)) return false;
  if (VIDEO_EXT_RE.test(n)) return isAdJunkVideoFile(n);
  if (SCRAPED_JUNK_FILE_RE.test(n) || isAdJunkFile(n)) return true;
  const stem = n.replace(/\.[^.]+$/, '');
  return SCRAPED_JUNK_EXACT_RE.test(n) || SCRAPED_JUNK_EXACT_RE.test(stem);
}

export function isScrapedJunkDir(name: string): boolean {
  const n = String(name || '').trim();
  return Boolean(n && (SCRAPED_JUNK_DIR_RE.test(n) || isAdJunkDir(n)));
}
