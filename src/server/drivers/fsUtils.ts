export const VIDEO_EXT_RE = /\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb)$/i;
export const SUBTITLE_EXT_RE = /\.(ass|srt|ssa|sub|sup|vtt)$/i;
const SCRAPED_JUNK_FILE_RE =
  /\.(nfo|jpg|jpeg|png|webp|bmp|gif|tbn|svg|txt|url|html|htm|md|xml|sfv|md5|sha1|par2|bif|trickplay|edl|db|ini|lnk|torrent|nzb)$/i;
export const SCRAPED_JUNK_EXACT_RE =
  /^(poster|fanart|backdrop|banner|clearlogo|clearart|logo|thumb|landscape|disc|discart|keyart|folder|movie|tvshow|season\d+-poster|season-all-poster|season-specials-poster|thumbs\.db|desktop\.ini|\.ds_store)$/i;
export const SCRAPED_JUNK_DIR_RE =
  /^(extrafanart|extrathumbs|actors|\.actors|trailers|featurettes|behind the scenes|deleted scenes|interviews|shorts|samples|sample|metadata|@eaDir|\.trickplay|backdrops|theme-music)$/i;
export const CS_RX_FOLDER_RE = /^_cs_rx_(\d{13})_[a-z0-9]{4,}$/i;

export function isScrapedJunkFile(name: string): boolean {
  const n = String(name || '').trim();
  if (!n || VIDEO_EXT_RE.test(n) || SUBTITLE_EXT_RE.test(n)) return false;
  if (SCRAPED_JUNK_FILE_RE.test(n)) return true;
  const stem = n.replace(/\.[^.]+$/, '');
  return SCRAPED_JUNK_EXACT_RE.test(n) || SCRAPED_JUNK_EXACT_RE.test(stem);
}

export function isScrapedJunkDir(name: string): boolean {
  const n = String(name || '').trim();
  return Boolean(n && SCRAPED_JUNK_DIR_RE.test(n));
}
