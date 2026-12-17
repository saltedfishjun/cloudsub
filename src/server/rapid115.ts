import crypto from 'node:crypto';
import path from 'node:path';
import type {
  ArchivedWorkReceipt,
  DiscoveredSeriesCandidate,
  MediaCategory,
  MediaRegion,
  MediaType,
  PendingStagedFileRef,
  QualityCeiling,
  Subscription,
  TmdbSeasonInfo,
  TmdbSpecialEpisodeItem,
} from '../types/cloudsub.ts';
import {
  meetsQualityCeiling,
  parseQualityProfile,
  shouldRejectRemuxAboveCeiling,
  type QualityProfile,
} from '../lib/qualityProfile.ts';
import {
  aliFetchJsonGuarded,
  classifyIncomingAgainstExisting115Folder,
  clean115DuplicateEpisodesInFolderReal,
  ensure115PathReal,
  get115RateLimitState,
  getAliRateLimitState,
  list115FolderFilesCachedReal,
  mutate115FolderCache,
  refreshAliTokenReal,
  validateServiceUrl,
  type P115FileEntry,
} from './drivers.ts';
import {
  analyzeShareVideoOwnership,
  checkPerFileIngestSafety,
  classifyMediaCategory,
  computeTitleSimilarityFast,
  detectOverflowingSeasonBatches,
  evaluateMatchAndNaming,
  formatSpecialEpisodeFileName,
  isAdPollutedFileName,
  normalizeText,
  resolveTheatricalSpecialToTvSub,
  stripAdPromoSegments,
  type SpecialsTvSubCandidate,
} from './matcher.ts';
import {
  computeSimpleQualityRank,
  extractEpisodeKeyFromMediaName,
  listExistingLocalEpisodeProfiles,
  listExistingLocalEpisodeRanks,
  recordStrmManifestEntry,
  writeStrmFile,
} from './strm.ts';

const UA_115 =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 115Browser/27.0.6.7';
const UA_WEB =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const APP_VER_115 = '27.0.6.7';
const VIDEO_EXT_RE = /\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb)$/i;
const MAX_SIGN_CHECK_BYTES = 8 * 1024 * 1024; // 8 MB safety ceiling for 115 range challenge

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Safely reads at most `expectedLen` bytes from an HTTP Range response so an upstream
 * CDN that ignores `Range` and returns HTTP 200 with a multi-GB video file can never
 * exhaust process memory.
 */
export async function readBoundedByteRangeResponse(res: Response, expectedLen: number): Promise<Buffer> {
  if (!res.ok && res.status !== 206) {
    throw new Error(`阿里分片拉取 HTTP ${res.status}`);
  }
  const safeExpected = Math.max(1, Math.min(expectedLen, 8 * 1024 * 1024));
  const contentLen = Number(res.headers.get('content-length') || 0);
  if (res.status === 200 && Number.isFinite(contentLen) && contentLen > Math.max(safeExpected * 4, 2 * 1024 * 1024)) {
    try {
      await res.body?.cancel();
    } catch {
      // Safe to ignore: best-effort stream cancel before throwing the primary Range error; body may already be closed or locked.
    }
    throw new Error(
      `阿里云盘 CDN 忽略 Range 分片请求（返回完整文件 ${Math.round(contentLen / 1024 / 1024)}MB），已中止防内存溢出`
    );
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < safeExpected) {
      throw new Error(`分片长度不足 (${buf.length}/${safeExpected})`);
    }
    return buf.subarray(0, safeExpected);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < safeExpected) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const remaining = safeExpected - total;
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Safe to ignore: best-effort reader cancel during cleanup; stream may already be closed or aborted and must not mask the read result or error.
    }
  }
  if (total < safeExpected) {
    throw new Error(`分片长度不足 (${total}/${safeExpected})`);
  }
  return Buffer.concat(chunks, total).subarray(0, safeExpected);
}

// ============================================================================
// 1. 115 Upload v4.0 Cryptographic Primitives (ECDH secp224r1 + AES-128-CBC + LZ4)
// ============================================================================
const CRC_SALT = Buffer.from('^j>WD3Kr?J2gLFjD4W2y@', 'ascii');
const MD5_SALT = Buffer.from('Qclm8MGWUv59TnrR0XPg', 'ascii');

// 115 Upload v4.0 pre-derived verified secp224r1 ECDH public key & shared AES key/IV (from p115cipher)
const P115_STATIC_PUBKEY = Buffer.from([
  0x1d, 0x03, 0x0e, 0x80, 0xa1, 0x78, 0xdc, 0xee, 0xce, 0xcd, 0xa3, 0x77, 0xde, 0x12, 0x8d,
  0x8e, 0xd9, 0xdd, 0xcf, 0x55, 0xae, 0x61, 0xed, 0x46, 0xea, 0x12, 0x1a, 0x1c, 0xfc, 0x81,
]);
const P115_STATIC_AES_KEY = Buffer.from([
  0xfb, 0x1a, 0x19, 0xd6, 0x52, 0xf5, 0xaa, 0xf7, 0xbc, 0x65, 0x1d, 0x0f, 0x69, 0xbf, 0x42, 0x2f,
]);
const P115_STATIC_AES_IV = Buffer.from([
  0x69, 0xbf, 0x42, 0x2f, 0x49, 0x96, 0x05, 0x50, 0xa0, 0xad, 0x44, 0xec, 0x34, 0x46, 0xcb, 0x4c,
]);

// 115 Upload v4.0 uncompressed secp224r1 server public key (57 bytes, kept for optional dynamic ECDH)
const REMOTE_PUBKEY_115 = Buffer.from([
  0x04,
  0x57, 0xa2, 0x92, 0x57, 0xcd, 0x23, 0x20, 0xe5, 0xd6, 0xd1, 0x43, 0x32, 0x2f, 0xa4,
  0xbb, 0x8a, 0x3c, 0xf9, 0xd3, 0xcc, 0x62, 0x3e, 0xf5, 0xed, 0xac, 0x62, 0xb7, 0x67,
  0x8a, 0x89, 0xc9, 0x1a, 0x83, 0xba, 0x80, 0x0d, 0x61, 0x29, 0xf5, 0x22, 0xd0, 0x34,
  0xc8, 0x95, 0xdd, 0x24, 0x65, 0x24, 0x3a, 0xdd, 0xc2, 0x50, 0x95, 0x3b, 0xee, 0xba,
]);

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function lz4BlockDecompress(src: Buffer, maxDst = 0x10000): Buffer {
  const dst = Buffer.alloc(maxDst);
  let i = 0;
  let o = 0;
  while (i < src.length && o < maxDst) {
    const token = src[i++];
    let litLen = token >>> 4;
    if (litLen === 15) {
      let b = 0;
      do {
        if (i >= src.length) break;
        b = src[i++];
        litLen += b;
      } while (b === 255);
    }
    const copyLen = Math.min(litLen, src.length - i, maxDst - o);
    src.copy(dst, o, i, i + copyLen);
    i += copyLen;
    o += copyLen;
    if (i >= src.length || o >= maxDst) break;
    if (i + 2 > src.length) break;
    const offset = src[i] | (src[i + 1] << 8);
    i += 2;
    if (offset === 0 || offset > o) break;
    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let b = 0;
      do {
        if (i >= src.length) break;
        b = src[i++];
        matchLen += b;
      } while (b === 255);
    }
    for (let m = 0; m < matchLen && o < maxDst; m++) {
      dst[o] = dst[o - offset];
      o++;
    }
  }
  return dst.subarray(0, o);
}

function lz4DecompressFramed(buf: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let pos = 0;
  while (pos + 2 < buf.length) {
    const segLen = buf[pos] | (buf[pos + 1] << 8);
    if (!segLen || pos + 2 + segLen > buf.length) break;
    chunks.push(lz4BlockDecompress(buf.subarray(pos + 2, pos + 2 + segLen)));
    pos += 2 + segLen;
  }
  return Buffer.concat(chunks);
}

export class P115EcdhCipher {
  private readonly pubWithLen: Buffer;
  private readonly aesKey: Buffer;
  private readonly aesIv: Buffer;

  constructor(options?: { dynamicKey?: boolean }) {
    if (options?.dynamicKey) {
      const ecdh = crypto.createECDH('secp224r1');
      ecdh.generateKeys();
      const clientPub = ecdh.getPublicKey(null, 'compressed'); // 29 bytes
      this.pubWithLen = Buffer.concat([Buffer.from([clientPub.length]), clientPub]); // 30 bytes
      const secret = ecdh.computeSecret(REMOTE_PUBKEY_115); // 28 bytes
      this.aesKey = secret.subarray(0, 16);
      this.aesIv = secret.subarray(secret.length - 16);
    } else {
      // Exact verified p115cipher static ECDH keypair (zero OpenSSL curve quirks across Docker/Alpine builds)
      this.pubWithLen = P115_STATIC_PUBKEY;
      this.aesKey = P115_STATIC_AES_KEY;
      this.aesIv = P115_STATIC_AES_IV;
    }
  }

  encodeToken(timestamp: number): string {
    const tb = Buffer.alloc(4);
    tb.writeUInt32LE(timestamp >>> 0, 0);
    const body = Buffer.concat([
      this.pubWithLen.subarray(0, 15),
      Buffer.from([0x00, 0x73, 0x00, 0x00, 0x00]),
      tb,
      this.pubWithLen.subarray(15, 30),
      Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00]),
    ]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32LE(crc32(Buffer.concat([CRC_SALT, body])), 0);
    return Buffer.concat([body, crcBuf]).toString('base64');
  }

  encrypt(plain: Buffer): Buffer {
    // Matches p115cipher/util.py::_pad exactly: pad only when len % 16 != 0
    const padSize = -plain.length & 15;
    const padded = padSize > 0 ? Buffer.concat([plain, Buffer.alloc(padSize, padSize)]) : plain;
    const cipher = crypto.createCipheriv('aes-128-cbc', this.aesKey, this.aesIv);
    cipher.setAutoPadding(false);
    return Buffer.concat([cipher.update(padded), cipher.final()]);
  }

  decrypt(raw: Buffer): Buffer {
    const aligned = raw.subarray(0, raw.length - (raw.length % 16));
    if (aligned.length === 0) return Buffer.alloc(0);
    const decipher = crypto.createDecipheriv('aes-128-cbc', this.aesKey, this.aesIv);
    decipher.setAutoPadding(false);
    let decrypted = Buffer.concat([decipher.update(aligned), decipher.final()]);
    const pad = decrypted[decrypted.length - 1];
    if (pad > 0 && pad < 16 && decrypted.subarray(decrypted.length - pad).every((b) => b === pad)) {
      decrypted = decrypted.subarray(0, decrypted.length - pad);
    }
    return lz4DecompressFramed(decrypted);
  }
}

// ============================================================================
// 2. 115 Upload Info & v4.0 Rapid Upload (秒传) Engine
// ============================================================================
const uploadInfoCache = new Map<
  string,
  { userId: string; userKey: string; expAt: number }
>();

export function pruneRapid115Caches(): number {
  const now = Date.now();
  let removed = 0;
  for (const [k, v] of uploadInfoCache.entries()) {
    if (v.expAt <= now) {
      uploadInfoCache.delete(k);
      removed += 1;
    }
  }
  while (uploadInfoCache.size > 64) {
    const first = uploadInfoCache.keys().next().value;
    if (first === undefined) break;
    uploadInfoCache.delete(first);
    removed += 1;
  }
  for (const [k, v] of aliSessionCache.entries()) {
    if (v.expAt <= now) {
      aliSessionCache.delete(k);
      removed += 1;
    }
  }
  while (aliSessionCache.size > 64) {
    const first = aliSessionCache.keys().next().value;
    if (first === undefined) break;
    aliSessionCache.delete(first);
    removed += 1;
  }
  return removed;
}

export async function get115UploadInfoReal(
  cookie: string
): Promise<{ ok: boolean; userId?: string; userKey?: string; error?: string }> {
  const clean = cookie.trim();
  if (!clean) return { ok: false, error: '未配置 115 Cookie' };

  const cacheKey = crypto.createHash('sha1').update(clean).digest('hex');
  const cached = uploadInfoCache.get(cacheKey);
  if (cached && Date.now() < cached.expAt) {
    return { ok: true, userId: cached.userId, userKey: cached.userKey };
  }

  try {
    const res = await fetch('https://proapi.115.com/app/uploadinfo', {
      headers: {
        Cookie: clean,
        'User-Agent': `Mozilla/5.0 115Browser/${APP_VER_115}`,
      },
      signal: AbortSignal.timeout(15000),
    });
    const json = (await res.json().catch(() => null)) as {
      errno?: number;
      user_id?: number | string;
      userkey?: string;
      message?: string;
      error?: string;
    } | null;

    if (!json || !json.userkey || !json.user_id) {
      return {
        ok: false,
        error: json?.message || json?.error || '获取 115 上传凭据失败（请重新扫码登录 115）',
      };
    }

    const userId = String(json.user_id);
    const userKey = String(json.userkey);
    uploadInfoCache.set(cacheKey, {
      userId,
      userKey,
      expAt: Date.now() + 20 * 60 * 1000,
    });
    return { ok: true, userId, userKey };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export function build115InitUploadSignedForm(params: {
  userId: string;
  userKey: string;
  targetCid: string;
  fileName: string;
  fileSize: number;
  sha1: string;
  preid?: string;
  signKey?: string;
  signVal?: string;
  timestamp?: number;
}): { timestamp: number; encodedBody: string } {
  const t = params.timestamp ?? Math.floor(Date.now() / 1000);
  const fileid = params.sha1.trim().toUpperCase();
  const filesize = String(Math.max(0, Math.floor(params.fileSize)));
  const target = `U_1_${params.targetCid || '0'}`;
  const signKey = params.signKey || '';
  const signVal = (params.signVal || '').toUpperCase();

  const innerSha1 = crypto
    .createHash('sha1')
    .update(`${params.userId}${fileid}${target}0`, 'ascii')
    .digest('hex');
  const sig = crypto
    .createHash('sha1')
    .update(`${params.userKey}${innerSha1}000000`, 'ascii')
    .digest('hex')
    .toUpperCase();

  const uidMd5 = crypto.createHash('md5').update(params.userId, 'ascii').digest('hex');
  const token = crypto
    .createHash('md5')
    .update(MD5_SALT)
    .update(`${fileid}${filesize}${signKey}${signVal}${params.userId}${t}${uidMd5}${APP_VER_115}`, 'ascii')
    .digest('hex');

  const rawEntries: Array<[string, string]> = [
    ['appid', '0'],
    ['appversion', APP_VER_115],
    ['fileid', fileid],
    ['filename', params.fileName],
    ['filesize', filesize],
    ['preid', (params.preid || '').toUpperCase()],
    ['sig', sig],
    ['sign_key', signKey],
    ['sign_val', signVal],
    ['t', String(t)],
    ['target', target],
    ['token', token],
    ['topupload', 'true'],
    ['userid', params.userId],
    ['userkey', params.userKey],
  ];
  const entries = rawEntries
    .filter(([, v]) => v !== '')
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const qs = new URLSearchParams();
  for (const [k, v] of entries) {
    qs.set(k, v);
  }
  return { timestamp: t, encodedBody: qs.toString() };
}

interface InitUpload115Resp {
  status?: number;
  statuscode?: number;
  statusmsg?: string;
  pickcode?: string;
  sign_key?: string;
  sign_check?: string;
  data?: {
    pickcode?: string;
    file_id?: string;
    file_name?: string;
  };
}

async function call115InitUploadOnce(params: {
  cookie: string;
  cipher: P115EcdhCipher;
  userId: string;
  userKey: string;
  targetCid: string;
  fileName: string;
  fileSize: number;
  sha1: string;
  preid?: string;
  signKey?: string;
  signVal?: string;
}): Promise<{ ok: boolean; resp?: InitUpload115Resp; error?: string }> {
  const { timestamp, encodedBody } = build115InitUploadSignedForm({
    userId: params.userId,
    userKey: params.userKey,
    targetCid: params.targetCid,
    fileName: params.fileName,
    fileSize: params.fileSize,
    sha1: params.sha1,
    preid: params.preid,
    signKey: params.signKey,
    signVal: params.signVal,
  });

  const kEc = params.cipher.encodeToken(timestamp);
  const encryptedBody = params.cipher.encrypt(Buffer.from(encodedBody, 'utf8'));

  try {
    const res = await fetch(
      `https://uplb.115.com/4.0/initupload.php?k_ec=${encodeURIComponent(kEc)}`,
      {
        method: 'POST',
        headers: {
          Cookie: params.cookie,
          'User-Agent': UA_115,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new Uint8Array(encryptedBody),
        signal: AbortSignal.timeout(25000),
      }
    );
    if (!res.ok) {
      return { ok: false, error: `115 秒传接口返回 HTTP ${res.status}` };
    }
    const raw = Buffer.from(await res.arrayBuffer());
    const plainText = params.cipher.decrypt(raw).toString('utf8');
    const json = JSON.parse(plainText) as InitUpload115Resp;
    return { ok: true, resp: json };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function rapidUpload115BySha1Real(params: {
  cookie: string;
  targetCid: string;
  fileName: string;
  fileSize: number;
  sha1: string;
  fetchByteRange: (start: number, end: number) => Promise<Buffer>;
}): Promise<{
  ok: boolean;
  rapidHit: boolean;
  pickCode?: string;
  msg: string;
}> {
  if (!/^[a-fA-F0-9]{40}$/.test(params.sha1.trim())) {
    return { ok: false, rapidHit: false, msg: '文件缺少有效 SHA1，无法执行 115 秒传' };
  }
  const info = await get115UploadInfoReal(params.cookie);
  if (!info.ok || !info.userId || !info.userKey) {
    return { ok: false, rapidHit: false, msg: info.error || '无法获取 115 上传凭据' };
  }

  const cipher = new P115EcdhCipher();
  let signKey = '';
  let signVal = '';

  // Up to 3 rounds (round 1 initial SHA1 check, round 2-3 sign_check byte-range challenge if requested)
  for (let round = 0; round < 3; round++) {
    if (round > 0) await sleep(350);
    const call = await call115InitUploadOnce({
      cookie: params.cookie,
      cipher,
      userId: info.userId,
      userKey: info.userKey,
      targetCid: params.targetCid,
      fileName: params.fileName,
      fileSize: params.fileSize,
      sha1: params.sha1,
      signKey,
      signVal,
    });

    if (!call.ok || !call.resp) {
      return { ok: false, rapidHit: false, msg: call.error || '115 秒传请求失败' };
    }

    const r = call.resp;
    const status = Number(r.status ?? 0);

    // status === 2 -> Instant rapid-upload hit!
    if (status === 2) {
      const pc = String(r.pickcode || r.data?.pickcode || '').trim();
      return {
        ok: true,
        rapidHit: true,
        pickCode: pc,
        msg: `115 秒传命中成功${pc ? ` (pc=${pc})` : ''}`,
      };
    }

    // status === 7 -> Secondary byte-range SHA1 challenge (sign_check = "start-end")
    if (status === 7 && r.sign_key && r.sign_check) {
      const parts = String(r.sign_check).split('-').map((n) => Number(n));
      const start = parts[0];
      const end = parts[1];
      if (
        parts.length !== 2 ||
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end < start ||
        end - start + 1 > MAX_SIGN_CHECK_BYTES
      ) {
        return {
          ok: false,
          rapidHit: false,
          msg: `115 二次校验区间异常：${r.sign_check}`,
        };
      }

      try {
        const rangeBytes = await params.fetchByteRange(start, end);
        signKey = String(r.sign_key);
        signVal = crypto.createHash('sha1').update(rangeBytes).digest('hex').toUpperCase();
        continue;
      } catch (err) {
        return {
          ok: false,
          rapidHit: false,
          msg: `拉取阿里云盘二次校验分片失败：${(err as Error).message}`,
        };
      }
    }

    // status === 1 -> Not found in 115 rapid-upload pool (requires real upload)
    if (status === 1) {
      return {
        ok: false,
        rapidHit: false,
        msg: '115 秒传库暂未收录该文件 SHA1（未命中秒传，建议优先选用 115 原链）',
      };
    }

    return {
      ok: false,
      rapidHit: false,
      msg: `115 秒传返回状态 ${status}${r.statusmsg ? `：${r.statusmsg}` : ''}`,
    };
  }

  return { ok: false, rapidHit: false, msg: '115 秒传二次校验超过重试上限' };
}

// ============================================================================
// 3. Aliyun Drive Share Parser & File Copy / Hash / Range Challenge Driver
// ============================================================================
export function parseAliShareUrl(
  rawUrl: string
): { shareId: string; parentFileId: string; pwd: string } | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    const isAliHost =
      host === 'alipan.com' ||
      host.endsWith('.alipan.com') ||
      host === 'aliyundrive.com' ||
      host.endsWith('.aliyundrive.com');
    if (!isAliHost) return null;

    const m = parsed.pathname.match(/\/s\/([A-Za-z0-9_-]+)/);
    if (!m) return null;
    const folderMatch = parsed.pathname.match(/\/folder\/([A-Za-z0-9_-]+)/);
    const pwd =
      parsed.searchParams.get('pwd') ||
      parsed.searchParams.get('password') ||
      parsed.searchParams.get('p') ||
      '';
    return {
      shareId: m[1],
      parentFileId: folderMatch ? folderMatch[1] : 'root',
      pwd: pwd.trim(),
    };
  } catch {
    return null;
  }
}

interface AliShareFile {
  fileId: string;
  parentFileId?: string;
  name: string;
  size: number;
  sha1: string;
  type: 'file' | 'folder';
  relFolders: string[];
  parentHint: string;
}

// Short-lived in-memory cache for Aliyun share listings so confirming multiple pending items
// from the same share never re-crawls the share tree, with periodic TTL sweep and explicit discard.
const aliShareVideosCache = new Map<string, { files: AliShareFile[]; expAt: number }>();
const ALI_SHARE_CACHE_TTL_MS = 15 * 60 * 1000;
const ALI_SHARE_CACHE_MAX = 24;
let aliShareSweepStarted = false;

export function pruneExpiredAliShareVideosCache(nowMs = Date.now()): number {
  let removed = 0;
  for (const [k, hit] of aliShareVideosCache.entries()) {
    if (nowMs > hit.expAt) {
      aliShareVideosCache.delete(k);
      removed += 1;
    }
  }
  return removed;
}

function ensureAliShareSweeper(): void {
  if (aliShareSweepStarted) return;
  aliShareSweepStarted = true;
  const t = setInterval(() => {
    pruneExpiredAliShareVideosCache();
  }, 5 * 60 * 1000);
  if (typeof t.unref === 'function') t.unref();
}

export function discardCachedAliShareVideos(shareUrlOrId: string, parentFileId?: string): boolean {
  const raw = String(shareUrlOrId || '').trim();
  const parsed = parseAliShareUrl(raw);
  const shareId = parsed?.shareId || raw;
  if (!shareId) return false;
  const targetParent = parentFileId ?? parsed?.parentFileId ?? '';
  let removed = false;
  if (targetParent) {
    removed = aliShareVideosCache.delete(`${shareId}::${targetParent}`) || removed;
  }
  for (const k of Array.from(aliShareVideosCache.keys())) {
    if (k.startsWith(`${shareId}::`)) {
      aliShareVideosCache.delete(k);
      removed = true;
    }
  }
  return removed;
}

function getCachedAliShareVideos(shareId: string, parentFileId: string): AliShareFile[] | null {
  ensureAliShareSweeper();
  const key = `${shareId}::${parentFileId || 'root'}`;
  const hit = aliShareVideosCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expAt) {
    aliShareVideosCache.delete(key);
    return null;
  }
  return hit.files;
}

function setCachedAliShareVideos(shareId: string, parentFileId: string, files: AliShareFile[]): void {
  ensureAliShareSweeper();
  const key = `${shareId}::${parentFileId || 'root'}`;
  if (aliShareVideosCache.size >= ALI_SHARE_CACHE_MAX && !aliShareVideosCache.has(key)) {
    pruneExpiredAliShareVideosCache();
    const oldestKey = aliShareVideosCache.keys().next().value;
    if (oldestKey) aliShareVideosCache.delete(oldestKey);
  }
  aliShareVideosCache.set(key, { files, expAt: Date.now() + ALI_SHARE_CACHE_TTL_MS });
}

export async function getAliShareTokenReal(
  shareId: string,
  sharePwd: string,
  opts?: { scope?: 'transfer' | 'share_scan' }
): Promise<{ ok: boolean; shareToken?: string; rateLimited?: boolean; error?: string }> {
  const req = await aliFetchJsonGuarded<{
    share_token?: string;
    message?: string;
    code?: string;
  }>(
    'https://api.alipan.com/v2/share_link/get_share_token',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': UA_WEB,
        Referer: 'https://www.alipan.com/',
        Origin: 'https://www.alipan.com',
      },
      body: JSON.stringify({
        share_id: shareId,
        share_pwd: sharePwd || '',
      }),
      signal: AbortSignal.timeout(15000),
    },
    { scope: opts?.scope }
  );
  if (!req.ok) {
    return { ok: false, rateLimited: req.rateLimited, error: req.error };
  }
  const json = req.json;
  if (req.status < 200 || req.status >= 300 || !json?.share_token) {
    return {
      ok: false,
      error: json?.message || json?.code || `获取阿里云盘分享令牌失败 (HTTP ${req.status})`,
    };
  }
  return { ok: true, shareToken: json.share_token };
}

export async function resolveAliShareFolderNameReal(params: {
  shareId: string;
  shareToken: string;
  folderFileId: string;
  scope?: 'transfer' | 'share_scan';
}): Promise<string> {
  const { shareId, shareToken, folderFileId, scope } = params;
  if (!folderFileId || folderFileId === 'root') return '';

  const isUsableName = (name: string) => {
    const trimmed = String(name || '').trim();
    if (!trimmed) return false;
    if (isAdPollutedFileName(trimmed) && stripAdPromoSegments(trimmed).length < 2) return false;
    return true;
  };

  // 1. Primary: query folder metadata directly by share_id + file_id
  try {
    const req = await aliFetchJsonGuarded<{
      file_id?: string;
      name?: string;
      type?: string;
    }>(
      'https://api.alipan.com/adrive/v2/file/get_by_share',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': UA_WEB,
          'x-share-token': shareToken,
          Referer: 'https://www.alipan.com/',
          Origin: 'https://www.alipan.com',
        },
        body: JSON.stringify({
          share_id: shareId,
          file_id: folderFileId,
        }),
        signal: AbortSignal.timeout(12000),
      },
      { scope }
    );
    if (req.ok && req.status >= 200 && req.status < 300 && req.json?.name && isUsableName(req.json.name)) {
      return String(req.json.name).trim();
    }
  } catch (err) {
    // Fall through to fallbacks, but surface the unexpected Aliyun get_by_share failure.
    console.warn(`[CloudSub:rapid115] Aliyun get_by_share folder name lookup failed (shareId=${shareId}, folderFileId=${folderFileId}):`, err);
  }

  // 2. Fallback A: anonymous share info (lists top-level file_infos + share_name)
  let fallbackShareName = '';
  try {
    const req = await aliFetchJsonGuarded<{
      share_name?: string;
      file_infos?: Array<{ file_id?: string; file_name?: string; name?: string; type?: string }>;
    }>(
      `https://api.alipan.com/adrive/v3/share_link/get_share_by_anonymous?share_id=${encodeURIComponent(shareId)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': UA_WEB,
          Referer: 'https://www.alipan.com/',
          Origin: 'https://www.alipan.com',
        },
        body: JSON.stringify({ share_id: shareId }),
        signal: AbortSignal.timeout(12000),
      },
      { scope }
    );
    if (req.ok && req.status >= 200 && req.status < 300 && req.json) {
      const matched = (req.json.file_infos || []).find((fi) => String(fi.file_id || '') === folderFileId);
      const matchedName = String(matched?.file_name || matched?.name || '').trim();
      if (matchedName && isUsableName(matchedName)) {
        return matchedName;
      }
      if (req.json.share_name && isUsableName(req.json.share_name)) {
        fallbackShareName = String(req.json.share_name).trim();
      }
    }
  } catch (err) {
    // Fall through to root listing fallback, but surface the unexpected Aliyun anonymous share lookup failure.
    console.warn(`[CloudSub:rapid115] Aliyun get_share_by_anonymous folder name lookup failed (shareId=${shareId}, folderFileId=${folderFileId}):`, err);
  }

  // 3. Fallback B: list share root (1 page) to locate top-level folder by file_id
  try {
    const req = await aliFetchJsonGuarded<{
      items?: Array<{ file_id?: string; name?: string; type?: string }>;
    }>(
      'https://api.alipan.com/adrive/v2/file/list_by_share',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': UA_WEB,
          'x-share-token': shareToken,
          Referer: 'https://www.alipan.com/',
          Origin: 'https://www.alipan.com',
        },
        body: JSON.stringify({
          share_id: shareId,
          parent_file_id: 'root',
          limit: 100,
          order_by: 'name',
          order_direction: 'ASC',
        }),
        signal: AbortSignal.timeout(15000),
      },
      { scope }
    );
    if (req.ok && req.status >= 200 && req.status < 300 && req.json?.items) {
      const hit = req.json.items.find((it) => String(it.file_id || '') === folderFileId);
      if (hit?.name && isUsableName(hit.name)) {
        return String(hit.name).trim();
      }
    }
  } catch (err) {
    // Fall back to fallbackShareName, but surface the final Aliyun root listing failure.
    console.warn(`[CloudSub:rapid115] Aliyun list_by_share root fallback lookup failed (shareId=${shareId}, folderFileId=${folderFileId}):`, err);
  }

  return fallbackShareName;
}

export function compareAliShareFilesNaturally(a: AliShareFile, b: AliShareFile): number {
  const aParent = a.relFolders[a.relFolders.length - 1] || '';
  const bParent = b.relFolders[b.relFolders.length - 1] || '';
  const aEp = extractEpisodeKeyFromMediaName(a.name, aParent);
  const bEp = extractEpisodeKeyFromMediaName(b.name, bParent);

  if (aEp && bEp) {
    // Sort regular seasons (S01+) before specials (S00) so main episodes are always prioritized
    const aSpec = aEp.isSpecial ? 1 : 0;
    const bSpec = bEp.isSpecial ? 1 : 0;
    if (aSpec !== bSpec) return aSpec - bSpec;
    if (aEp.season !== bEp.season) return aEp.season - bEp.season;
    if (aEp.episode !== bEp.episode) return aEp.episode - bEp.episode;
  } else if (aEp && !bEp) {
    return -1;
  } else if (!aEp && bEp) {
    return 1;
  }

  const aPath = [...a.relFolders, a.name].join('/');
  const bPath = [...b.relFolders, b.name].join('/');
  return aPath.localeCompare(bPath, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
}

export async function listAliShareVideosReal(params: {
  shareId: string;
  shareToken: string;
  parentFileId: string;
  maxDepth?: number;
  maxFiles?: number;
  maxPagesPerDir?: number;
  scope?: 'transfer' | 'share_scan';
  targetFolderHint?: string;
}): Promise<{
  ok: boolean;
  files: AliShareFile[];
  truncatedFolderIds?: string[];
  rateLimited?: boolean;
  fromCache?: boolean;
  error?: string;
}> {
  const maxDepth = params.maxDepth ?? 4;
  const maxFiles = params.maxFiles ?? 2000;
  const maxPagesPerDir = Math.max(1, params.maxPagesPerDir ?? 50);
  const scope = params.scope || 'transfer';
  const reqOpts = { scope, minGapMs: scope === 'share_scan' ? 650 : undefined };
  const hintNorm = normalizeText(String(params.targetFolderHint || '').trim());
  const matchesHint = (text: string): boolean => {
    if (!hintNorm || hintNorm.length < 2) return false;
    const n = normalizeText(text);
    if (!n || n.length < 2) return false;
    return n.includes(hintNorm) || hintNorm.includes(n);
  };

  // Serve from in-memory share cache first when available (0 Aliyun API calls!)
  const cachedAll = getCachedAliShareVideos(params.shareId, params.parentFileId || 'root');
  if (cachedAll && cachedAll.length > 0) {
    if (hintNorm.length >= 2) {
      const matched = cachedAll.filter(
        (f) => f.relFolders.some((seg) => matchesHint(seg)) || matchesHint(f.name)
      );
      if (matched.length > 0) {
        return { ok: true, files: matched.slice(0, maxFiles), fromCache: true };
      }
    } else {
      return { ok: true, files: cachedAll.slice(0, maxFiles), fromCache: true };
    }
  }

  const videos: AliShareFile[] = [];
  const truncatedFolderIds = new Set<string>();
  let rateLimitErr = '';

  const walk = async (
    parentId: string,
    relFolders: string[],
    depth: number,
    insideMatchedBranch: boolean
  ): Promise<string | null> => {
    if (rateLimitErr || depth > maxDepth || videos.length >= maxFiles) return null;
    let marker = '';
    const pageDirs: Array<{ fid: string; name: string }> = [];
    const pageFiles: Array<{ fid: string; name: string; size: number; sha1: string }> = [];

    for (let page = 0; page < maxPagesPerDir && videos.length < maxFiles && !rateLimitErr; page++) {
      const req = await aliFetchJsonGuarded<{
        items?: Array<{
          file_id?: string;
          name?: string;
          size?: number;
          type?: string;
          content_hash?: string;
        }>;
        next_marker?: string;
        message?: string;
      }>(
        'https://api.alipan.com/adrive/v2/file/list_by_share',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': UA_WEB,
            'x-share-token': params.shareToken,
            Referer: 'https://www.alipan.com/',
            Origin: 'https://www.alipan.com',
          },
          body: JSON.stringify({
            share_id: params.shareId,
            parent_file_id: parentId || 'root',
            limit: 100,
            marker,
            order_by: 'name',
            order_direction: 'ASC',
          }),
          signal: AbortSignal.timeout(20000),
        },
        reqOpts
      );

      if (!req.ok) {
        if (req.rateLimited) {
          rateLimitErr = req.error;
          return req.error;
        }
        return req.error;
      }

      const json = req.json;
      if (req.status < 200 || req.status >= 300 || !json?.items) {
        return json?.message || `读取阿里云盘分享目录失败 (HTTP ${req.status})`;
      }

      for (const it of json.items) {
        const fid = String(it.file_id || '');
        const name = String(it.name || '');
        if (!fid || !name) continue;
        if (it.type === 'folder') {
          pageDirs.push({ fid, name });
        } else if (VIDEO_EXT_RE.test(name)) {
          pageFiles.push({
            fid,
            name,
            size: Number(it.size || 0),
            sha1: String(it.content_hash || '').toUpperCase(),
          });
        }
      }

      marker = String(json.next_marker || '');
      if (!marker) break;
      if (page + 1 >= maxPagesPerDir && marker) {
        // Directory has more pages beyond inspection sampling cap — record folderId so transfer crawls full later
        truncatedFolderIds.add(parentId || 'root');
      }
    }

    for (const pf of pageFiles) {
      if (videos.length >= maxFiles) break;
      if (hintNorm.length >= 2 && !insideMatchedBranch && !matchesHint(pf.name)) {
        continue;
      }
      videos.push({
        fileId: pf.fid,
        parentFileId: parentId || 'root',
        name: pf.name,
        size: pf.size,
        sha1: pf.sha1,
        type: 'file',
        relFolders,
        parentHint: relFolders.join(' '),
      });
    }

    // Targeted folder pruning when targetFolderHint is set (for legacy Aliyun pending items):
    // If any sibling folder matches the hint, ONLY recurse into matching folder(s) — never crawl unrelated shows!
    let dirsToWalk = pageDirs;
    if (hintNorm.length >= 2 && !insideMatchedBranch && pageDirs.length > 0) {
      const matchedDirs = pageDirs.filter((d) => matchesHint(d.name));
      if (matchedDirs.length > 0) {
        dirsToWalk = matchedDirs;
      } else if (depth >= 1 && pageDirs.length > 3) {
        // Avoid crawling deep multi-show subtrees unrelated to the target hint
        dirsToWalk = [];
      }
    } else if (scope === 'share_scan' && dirsToWalk.length >= 2) {
      // During read-only share inspection, avoid crawling 10+ pure episode-range buckets (e.g. 001-100..1001-1100):
      // sampling just the first range bucket identifies the TV show while saving ~10 anonymous API calls!
      const EP_RANGE_DIR_RE = /^(?:第?\s*)?\d{1,4}\s*[-~—至到]\s*(?:\d{1,4}|最新|完结)(?:\s*[集话話])?$/i;
      const rangeDirs = dirsToWalk.filter((d) => EP_RANGE_DIR_RE.test(d.name.trim()));
      if (rangeDirs.length >= 2) {
        const nonRangeDirs = dirsToWalk.filter((d) => !EP_RANGE_DIR_RE.test(d.name.trim()));
        const sampledFirst = rangeDirs[0];
        truncatedFolderIds.add(parentId || 'root');
        truncatedFolderIds.add(sampledFirst.fid);
        dirsToWalk = [sampledFirst, ...nonRangeDirs];
      }
    }

    for (const dir of dirsToWalk) {
      if (rateLimitErr || videos.length >= maxFiles) break;
      const isAdOnlyDir = isAdPollutedFileName(dir.name) && stripAdPromoSegments(dir.name).length < 2;
      const nextRel = isAdOnlyDir ? relFolders : [...relFolders, dir.name];
      const nextMatched = insideMatchedBranch || (hintNorm.length >= 2 && matchesHint(dir.name));
      const subErr = await walk(dir.fid, nextRel, depth + 1, nextMatched);
      if (rateLimitErr) return rateLimitErr;
      if (subErr && videos.length === 0) return subErr;
    }
    return null;
  };

  // For /folder/<id> links, resolve the subfolder's own name first so title context is preserved!
  let initialRelFolders: string[] = [];
  if (params.parentFileId && params.parentFileId !== 'root') {
    const rootFolderName = await resolveAliShareFolderNameReal({
      shareId: params.shareId,
      shareToken: params.shareToken,
      folderFileId: params.parentFileId,
      scope,
    });
    if (rootFolderName) {
      initialRelFolders = [rootFolderName];
    }
  }

  const initialMatched = hintNorm.length >= 2 && initialRelFolders.some((seg) => matchesHint(seg));
  const err = await walk(params.parentFileId || 'root', initialRelFolders, 0, initialMatched);
  if (rateLimitErr) {
    return {
      ok: false,
      files: videos,
      truncatedFolderIds: Array.from(truncatedFolderIds),
      rateLimited: true,
      error: rateLimitErr,
    };
  }

  // Only cache FULL (non-sampled, unfiltered) share listings so sampled previews never pollute rapid-transfer cache!
  if (!hintNorm && truncatedFolderIds.size === 0 && videos.length > 0) {
    setCachedAliShareVideos(params.shareId, params.parentFileId || 'root', videos);
  }

  // Fallback for single-file Aliyun shares (or direct file_id links) where list_by_share(root) yields 0 items
  if (videos.length === 0) {
    const aliHeaders = {
      'Content-Type': 'application/json',
      'User-Agent': UA_WEB,
      'x-share-token': params.shareToken,
      Referer: 'https://www.alipan.com/',
      Origin: 'https://www.alipan.com',
    };

    const probeSingleFile = async (fid: string, hintFolders: string[]): Promise<boolean> => {
      if (!fid || fid === 'root') return false;
      const gReq = await aliFetchJsonGuarded<{
        file_id?: string;
        name?: string;
        size?: number;
        type?: string;
        content_hash?: string;
        trashed?: boolean;
      }>(
        'https://api.alipan.com/adrive/v2/file/get_by_share',
        {
          method: 'POST',
          headers: aliHeaders,
          body: JSON.stringify({
            share_id: params.shareId,
            file_id: fid,
          }),
          signal: AbortSignal.timeout(15000),
        },
        reqOpts
      );
      if (!gReq.ok) {
        if (gReq.rateLimited) rateLimitErr = gReq.error;
        return false;
      }
      const item = gReq.json;
      if (gReq.status >= 200 && gReq.status < 300 && item?.file_id && item.name && !item.trashed) {
        if (item.type === 'file' && VIDEO_EXT_RE.test(item.name)) {
          videos.push({
            fileId: String(item.file_id),
            name: String(item.name),
            size: Number(item.size || 0),
            sha1: String(item.content_hash || '').toUpperCase(),
            type: 'file',
            relFolders: hintFolders,
            parentHint: hintFolders.join(' '),
          });
          return true;
        }
        if (item.type === 'folder' && fid !== params.parentFileId) {
          const isAdOnly = isAdPollutedFileName(item.name) && stripAdPromoSegments(item.name).length < 2;
          const nextRel = isAdOnly ? hintFolders : [...hintFolders, item.name];
          const nextMatched = hintNorm.length >= 2 && nextRel.some((seg) => matchesHint(seg));
          await walk(String(item.file_id), nextRel, 1, nextMatched);
          return videos.length > 0;
        }
      }
      return false;
    };

    // 1. If URL pointed directly at a file_id, probe it first
    if (params.parentFileId && params.parentFileId !== 'root') {
      await probeSingleFile(params.parentFileId, initialRelFolders);
    }

    // 2. Query anonymous share metadata for single-file file_infos
    if (videos.length === 0 && !rateLimitErr) {
      const anonReq = await aliFetchJsonGuarded<{
        share_name?: string;
        file_infos?: Array<{ file_id?: string; file_name?: string; name?: string; type?: string }>;
      }>(
        `https://api.alipan.com/adrive/v3/share_link/get_share_by_anonymous?share_id=${encodeURIComponent(params.shareId)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': UA_WEB,
            Referer: 'https://www.alipan.com/',
            Origin: 'https://www.alipan.com',
          },
          body: JSON.stringify({ share_id: params.shareId }),
          signal: AbortSignal.timeout(12000),
        },
        reqOpts
      );
      if (anonReq.ok && anonReq.status >= 200 && anonReq.status < 300 && anonReq.json) {
        const shareName = String(anonReq.json.share_name || '').trim();
        const usableShareFolder =
          shareName && !(isAdPollutedFileName(shareName) && stripAdPromoSegments(shareName).length < 2)
            ? shareName
            : '';
        const infos = Array.isArray(anonReq.json.file_infos) ? anonReq.json.file_infos : [];
        for (const fi of infos) {
          if (rateLimitErr || videos.length >= maxFiles) break;
          const fid = String(fi?.file_id || '').trim();
          if (!fid) continue;
          const fname = String(fi?.file_name || fi?.name || '').trim();
          const hint =
            usableShareFolder && usableShareFolder !== fname
              ? [usableShareFolder]
              : initialRelFolders;
          await probeSingleFile(fid, hint);
        }
      }
    }
  }

  if (rateLimitErr) {
    return {
      ok: false,
      files: videos,
      truncatedFolderIds: Array.from(truncatedFolderIds),
      rateLimited: true,
      error: rateLimitErr,
    };
  }
  if (err && videos.length === 0) {
    return { ok: false, files: [], error: err };
  }
  videos.sort(compareAliShareFilesNaturally);
  return {
    ok: true,
    files: videos,
    truncatedFolderIds: truncatedFolderIds.size > 0 ? Array.from(truncatedFolderIds) : undefined,
  };
}

/**
 * Read-only inspection of an Aliyun Drive public share link:
 * uses per-folder 1-page sampling (avoiding 429 on 1000-episode mega-folders) and isolated 5s share_scan cooldown
 * without copying or mutating any files in the user's cloud drive.
 */
export async function inspectAliShareReal(params: {
  shareUrl: string;
  sharePw?: string;
  maxFiles?: number;
  maxDepth?: number;
  maxPagesPerDir?: number;
}): Promise<{
  ok: boolean;
  shareTitle: string;
  files: AliShareFile[];
  truncatedFolderIds?: string[];
  rateLimited?: boolean;
  error?: string;
}> {
  const parsed = parseAliShareUrl(params.shareUrl);
  if (!parsed) {
    return {
      ok: false,
      shareTitle: '',
      files: [],
      error: '无法解析阿里云盘分享链接（仅支持 alipan.com / aliyundrive.com 分享链接）',
    };
  }
  const effectivePw = (params.sharePw || parsed.pwd || '').trim();

  // Fetch anonymous share metadata for the real share title / top-level folder name
  let shareTitle = '';
  try {
    const anonReq = await aliFetchJsonGuarded<{
      display_name?: string;
      share_name?: string;
      share_title?: string;
      file_infos?: Array<{ file_id?: string; file_name?: string; name?: string }>;
    }>(
      `https://api.alipan.com/adrive/v3/share_link/get_share_by_anonymous?share_id=${encodeURIComponent(parsed.shareId)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': UA_WEB,
          Referer: 'https://www.alipan.com/',
          Origin: 'https://www.alipan.com',
        },
        body: JSON.stringify({ share_id: parsed.shareId }),
        signal: AbortSignal.timeout(12000),
      },
      { scope: 'share_scan', minGapMs: 650 }
    );
    if (anonReq.ok && anonReq.status >= 200 && anonReq.status < 300 && anonReq.json) {
      const topName = String(
        anonReq.json.file_infos?.[0]?.file_name || anonReq.json.file_infos?.[0]?.name || ''
      ).trim();
      shareTitle = String(
        anonReq.json.display_name || topName || anonReq.json.share_name || anonReq.json.share_title || ''
      ).trim();
    }
  } catch (err) {
    // Non-fatal: share token + directory walk will still provide folder names, but log the unexpected anonymous metadata failure.
    console.warn(`[CloudSub:rapid115] Failed to fetch anonymous Aliyun share metadata (shareId=${parsed.shareId}):`, err);
  }

  const stRes = await getAliShareTokenReal(parsed.shareId, effectivePw, { scope: 'share_scan' });
  if (!stRes.ok || !stRes.shareToken) {
    return {
      ok: false,
      shareTitle,
      files: [],
      rateLimited: stRes.rateLimited,
      error: stRes.error || '获取阿里云盘分享令牌失败',
    };
  }

  const listRes = await listAliShareVideosReal({
    shareId: parsed.shareId,
    shareToken: stRes.shareToken,
    parentFileId: parsed.parentFileId,
    maxDepth: params.maxDepth ?? 4,
    maxFiles: params.maxFiles ?? 2000,
    maxPagesPerDir: params.maxPagesPerDir ?? 1,
    scope: 'share_scan',
  });
  if (!listRes.ok) {
    return {
      ok: false,
      shareTitle,
      files: listRes.files || [],
      truncatedFolderIds: listRes.truncatedFolderIds,
      rateLimited: listRes.rateLimited,
      error: listRes.error || '读取阿里云盘分享目录失败',
    };
  }
  if (!shareTitle && listRes.files.length > 0) {
    shareTitle = listRes.files[0].relFolders[0] || listRes.files[0].name;
  }
  return {
    ok: true,
    shareTitle,
    files: listRes.files,
    truncatedFolderIds: listRes.truncatedFolderIds,
  };
}

// ============================================================================
// 3b. Aliyun Drive secp256k1 Device Session (create_session + x-signature)
// ============================================================================
const ALI_APP_ID = '5dde4e1bdf9e4966b387ba58f4b3fdc3';
const ALI_CANARY = 'client=web,app=adrive,version=v4.9.0';
const ALI_ANDROID_CANARY = 'client=Android,app=adrive,version=v5.8.0';
const ALI_API_BASE = 'https://api.alipan.com';
const ALI_LEGACY_API_BASE = 'https://api.aliyundrive.com';
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = SECP256K1_N >> 1n;

export interface AliDeviceSession {
  userId: string;
  deviceId: string;
  pubKeyHex: string;
  signature: string;
  nonce: number;
  expAt: number;
}

const aliSessionCache = new Map<string, AliDeviceSession>();

export function signAliyunSecp256k1Session(params: {
  appId?: string;
  deviceId: string;
  userId: string;
  nonce?: number;
}): { pubKeyHex: string; signature: string; nonce: number } {
  const appId = params.appId || ALI_APP_ID;
  const nonce = params.nonce ?? 0;
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const pubDer = publicKey.export({ type: 'spki', format: 'der' });
  // Uncompressed secp256k1 point is always the final 65 bytes of SPKI DER (0x04 || X || Y)
  const pubKeyHex = pubDer.subarray(pubDer.length - 65).toString('hex');

  const msg = Buffer.from(`${appId}:${params.deviceId}:${params.userId}:${nonce}`, 'utf8');
  const rawSig = crypto.sign('sha256', msg, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  const rHex = rawSig.subarray(0, 32).toString('hex');
  let sBig = BigInt(`0x${rawSig.subarray(32, 64).toString('hex')}`);
  if (sBig > SECP256K1_HALF_N) {
    sBig = SECP256K1_N - sBig;
  }
  const sHex = sBig.toString(16).padStart(64, '0');
  return {
    pubKeyHex,
    signature: `${rHex}${sHex}01`,
    nonce,
  };
}

function buildAliSignedHeaders(
  accessToken: string,
  session?: AliDeviceSession | null
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json;charset=utf-8',
    'User-Agent': UA_WEB,
    Referer: 'https://www.alipan.com/',
    Origin: 'https://www.alipan.com',
    'x-canary': ALI_CANARY,
  };
  if (session) {
    headers['x-device-id'] = session.deviceId;
    headers['x-signature'] = session.signature;
  }
  return headers;
}

async function ensureAliDeviceSessionReal(params: {
  accessToken: string;
  userId: string;
  deviceId: string;
  forceRecreate?: boolean;
}): Promise<{ ok: boolean; session?: AliDeviceSession; rateLimited?: boolean; error?: string }> {
  const userId = params.userId.trim();
  const deviceId =
    params.deviceId.trim() ||
    crypto
      .createHash('sha256')
      .update(`cloudsub-ali-dev:${userId || 'anon'}`)
      .digest('hex')
      .slice(0, 24);

  if (!userId) {
    return { ok: false, error: '阿里云盘会话缺少 user_id，无法签发设备签名' };
  }

  const cacheKey = `${userId}:${deviceId}`;
  const cached = aliSessionCache.get(cacheKey);
  if (!params.forceRecreate && cached && Date.now() < cached.expAt) {
    return { ok: true, session: cached };
  }

  const signed = signAliyunSecp256k1Session({
    appId: ALI_APP_ID,
    deviceId,
    userId,
    nonce: 0,
  });

  const session: AliDeviceSession = {
    userId,
    deviceId,
    pubKeyHex: signed.pubKeyHex,
    signature: signed.signature,
    nonce: signed.nonce,
    expAt: Date.now() + 4 * 60 * 60 * 1000,
  };

  const req = await aliFetchJsonGuarded<{
    result?: boolean;
    success?: boolean;
    code?: string;
    message?: string;
  }>(`${ALI_API_BASE}/users/v1/users/device/create_session`, {
    method: 'POST',
    headers: buildAliSignedHeaders(params.accessToken, session),
    body: JSON.stringify({
      deviceName: 'Chrome Browser',
      modelName: 'Windows Web',
      pubKey: session.pubKeyHex,
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!req.ok) {
    return { ok: false, rateLimited: req.rateLimited, error: req.error };
  }
  const json = req.json;
  if (req.status < 200 || req.status >= 300 || (json && json.success === false && json.result !== true)) {
    return {
      ok: false,
      error: json?.message || json?.code || `初始化阿里云盘设备会话失败 (HTTP ${req.status})`,
    };
  }

  aliSessionCache.set(cacheKey, session);
  if (aliSessionCache.size > 64) {
    const first = aliSessionCache.keys().next().value;
    if (first !== undefined) aliSessionCache.delete(first);
  }
  return { ok: true, session };
}

async function createAliTempFolderReal(params: {
  accessToken: string;
  driveId: string;
  parentFileId: string;
  folderName: string;
  session?: AliDeviceSession | null;
}): Promise<{ ok: boolean; fileId?: string; rateLimited?: boolean; error?: string }> {
  const req = await aliFetchJsonGuarded<{ file_id?: string; message?: string }>(
    `${ALI_API_BASE}/adrive/v2/file/createWithFolders`,
    {
      method: 'POST',
      headers: buildAliSignedHeaders(params.accessToken, params.session),
      body: JSON.stringify({
        drive_id: params.driveId,
        parent_file_id: params.parentFileId || 'root',
        name: params.folderName,
        type: 'folder',
        check_name_mode: 'auto_rename',
      }),
      signal: AbortSignal.timeout(15000),
    }
  );
  if (!req.ok) {
    return { ok: false, rateLimited: req.rateLimited, error: req.error };
  }
  if (req.status < 200 || req.status >= 300 || !req.json?.file_id) {
    return { ok: false, error: req.json?.message || `创建阿里云盘暂存目录失败 (HTTP ${req.status})` };
  }
  return { ok: true, fileId: req.json.file_id };
}

async function copyAliShareFileReal(params: {
  accessToken: string;
  shareToken: string;
  shareId: string;
  fileId: string;
  toDriveId: string;
  toParentFileId: string;
  session?: AliDeviceSession | null;
}): Promise<{ ok: boolean; copiedFileId?: string; rateLimited?: boolean; error?: string }> {
  const req = await aliFetchJsonGuarded<{ file_id?: string; message?: string }>(
    `${ALI_API_BASE}/adrive/v2/file/copy`,
    {
      method: 'POST',
      headers: {
        ...buildAliSignedHeaders(params.accessToken, params.session),
        'x-share-token': params.shareToken,
      },
      body: JSON.stringify({
        file_id: params.fileId,
        share_id: params.shareId,
        auto_rename: true,
        to_drive_id: params.toDriveId,
        to_parent_file_id: params.toParentFileId,
      }),
      signal: AbortSignal.timeout(20000),
    },
    { minGapMs: 650 }
  );
  if (!req.ok) {
    return { ok: false, rateLimited: req.rateLimited, error: req.error };
  }
  if (req.status < 200 || req.status >= 300 || !req.json?.file_id) {
    return { ok: false, error: req.json?.message || `阿里云盘转存暂存区失败 (HTTP ${req.status})` };
  }
  return { ok: true, copiedFileId: req.json.file_id };
}

async function getAliFileMetaReal(params: {
  accessToken: string;
  driveId: string;
  fileId: string;
  session?: AliDeviceSession | null;
}): Promise<{
  ok: boolean;
  size?: number;
  sha1?: string;
  name?: string;
  downloadUrl?: string;
  punishFlag?: number;
  rateLimited?: boolean;
  error?: string;
}> {
  const req = await aliFetchJsonGuarded<{
    name?: string;
    size?: number;
    content_hash?: string;
    content_hash_name?: string;
    download_url?: string;
    url?: string;
    punish_flag?: number;
    message?: string;
  }>(`${ALI_API_BASE}/v2/file/get`, {
    method: 'POST',
    headers: buildAliSignedHeaders(params.accessToken, params.session),
    body: JSON.stringify({
      drive_id: params.driveId,
      file_id: params.fileId,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!req.ok) {
    return { ok: false, rateLimited: req.rateLimited, error: req.error };
  }
  const json = req.json;
  if (req.status < 200 || req.status >= 300 || !json) {
    return { ok: false, error: json?.message || `读取阿里云盘文件信息失败 (HTTP ${req.status})` };
  }
  return {
    ok: true,
    name: String(json.name || ''),
    size: Number(json.size || 0),
    sha1: String(json.content_hash || '').toUpperCase(),
    downloadUrl: String(json.download_url || json.url || '').trim() || undefined,
    punishFlag: Number(json.punish_flag || 0),
  };
}

function buildAliAndroidClientHeaders(accessToken: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': UA_WEB,
    'x-canary': ALI_ANDROID_CANARY,
  };
}

async function getAliDownloadUrlReal(params: {
  accessToken: string;
  driveId: string;
  fileId: string;
  userId?: string;
  deviceId?: string;
  session?: AliDeviceSession | null;
  fallbackUrl?: string;
  punishFlag?: number;
}): Promise<{ ok: boolean; url?: string; session?: AliDeviceSession | null; rateLimited?: boolean; error?: string }> {
  let activeSession = params.session || null;
  let effectiveDriveId = params.driveId.trim();

  // Resolve default drive_id via Android client mode if missing (matches verified ali_to_115_rapid.py)
  if (!effectiveDriveId) {
    const userReq = await aliFetchJsonGuarded<{
      default_drive_id?: string;
      resource_drive_id?: string;
    }>(`${ALI_LEGACY_API_BASE}/v2/user/get`, {
      method: 'POST',
      headers: buildAliAndroidClientHeaders(params.accessToken),
      body: '{}',
      signal: AbortSignal.timeout(15000),
    });
    if (!userReq.ok) {
      if (userReq.rateLimited) {
        return { ok: false, session: activeSession, rateLimited: true, error: userReq.error };
      }
    } else {
      effectiveDriveId = String(
        userReq.json?.default_drive_id || userReq.json?.resource_drive_id || ''
      ).trim();
    }
  }

  let lastDiag = '';

  // 1. Primary (VERIFIED WORKING): Android client-mode headers (x-canary: client=Android,app=adrive,version=v5.8.0)
  //    without secp256k1 web signature — returns full signed CDN URL for Range sign_check!
  const androidEndpoints = [
    `${ALI_LEGACY_API_BASE}/v2/file/get_download_url`,
    `${ALI_API_BASE}/v2/file/get_download_url`,
  ];
  for (const endpoint of androidEndpoints) {
    const req = await aliFetchJsonGuarded<{
      url?: string;
      cdn_url?: string;
      download_url?: string;
      internal_url?: string;
      code?: string;
      message?: string;
      punish_flag?: number;
    }>(
      endpoint,
      {
        method: 'POST',
        headers: buildAliAndroidClientHeaders(params.accessToken),
        body: JSON.stringify({
          drive_id: effectiveDriveId,
          file_id: params.fileId,
        }),
        signal: AbortSignal.timeout(20000),
      },
      { minGapMs: 550 }
    );

    if (!req.ok) {
      if (req.rateLimited) {
        return { ok: false, session: activeSession, rateLimited: true, error: req.error };
      }
      lastDiag = req.error;
      continue;
    }

    const json = req.json;
    const candidateUrl = String(
      json?.url || json?.cdn_url || json?.download_url || json?.internal_url || ''
    ).trim();
    if (candidateUrl) {
      const urlCheck = validateServiceUrl(candidateUrl, { allowLan: false });
      if (!urlCheck.ok) {
        return { ok: false, session: activeSession, error: `阿里云盘直链地址校验未通过：${urlCheck.reason}` };
      }
      return { ok: true, url: candidateUrl, session: activeSession };
    }

    const punish = Number(json?.punish_flag || params.punishFlag || 0);
    if (punish > 0) {
      return {
        ok: false,
        session: activeSession,
        error: `阿里云盘该文件已被违规屏蔽 (punish_flag=${punish})，无法读取校验分片`,
      };
    }

    lastDiag =
      json?.message ||
      String(json?.code || '') ||
      (json ? `HTTP ${req.status} keys=${Object.keys(json).slice(0, 6).join(',')}` : `HTTP ${req.status} empty`);
  }

  // 2. Fallback: metadata download_url if already returned by v2/file/get
  if (params.fallbackUrl) {
    const urlCheck = validateServiceUrl(params.fallbackUrl, { allowLan: false });
    if (urlCheck.ok) {
      return { ok: true, url: params.fallbackUrl, session: activeSession };
    }
  }

  // 3. Final fallback: web secp256k1 signed session
  const webReq = await aliFetchJsonGuarded<{
    url?: string;
    cdn_url?: string;
    download_url?: string;
    internal_url?: string;
    code?: string;
    message?: string;
    punish_flag?: number;
  }>(
    `${ALI_API_BASE}/v2/file/get_download_url`,
    {
      method: 'POST',
      headers: buildAliSignedHeaders(params.accessToken, activeSession),
      body: JSON.stringify({
        drive_id: effectiveDriveId,
        file_id: params.fileId,
        expire_sec: 900,
      }),
      signal: AbortSignal.timeout(15000),
    },
    { minGapMs: 650 }
  );
  if (!webReq.ok) {
    if (webReq.rateLimited) {
      return { ok: false, session: activeSession, rateLimited: true, error: webReq.error };
    }
    return {
      ok: false,
      session: activeSession,
      error: `获取阿里云盘直链失败（客户端态与 Web 态均返回空直链：${lastDiag || webReq.error || 'empty'}）`,
    };
  }
  const webUrl = String(
    webReq.json?.url || webReq.json?.cdn_url || webReq.json?.download_url || webReq.json?.internal_url || ''
  ).trim();
  if (webUrl) {
    const urlCheck = validateServiceUrl(webUrl, { allowLan: false });
    if (urlCheck.ok) {
      return { ok: true, url: webUrl, session: activeSession };
    }
  }

  return {
    ok: false,
    session: activeSession,
    error: `获取阿里云盘直链失败（客户端态与 Web 态均返回空直链：${lastDiag || webReq.json?.message || 'empty'}）`,
  };
}

export async function deleteAliFilePermanentlyReal(params: {
  accessToken: string;
  driveId: string;
  fileId: string;
  session?: AliDeviceSession | null;
}): Promise<{ ok: boolean; rateLimited?: boolean; error?: string }> {
  const headers = buildAliSignedHeaders(params.accessToken, params.session);
  let lastErr = '';

  // 1. Primary: /v3/file/delete with permanently: true (skips recycle bin)
  const r1 = await aliFetchJsonGuarded<{ code?: string; message?: string }>(`${ALI_API_BASE}/v3/file/delete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      drive_id: params.driveId,
      file_id: params.fileId,
      permanently: true,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r1.ok) {
    if (r1.rateLimited) return { ok: false, rateLimited: true, error: r1.error };
    lastErr = r1.error;
  } else {
    if ((r1.status >= 200 && r1.status < 300) || r1.status === 404 || r1.json?.code === 'NotFound.File') {
      return { ok: true };
    }
    lastErr = r1.json?.message || r1.json?.code || `v3/file/delete HTTP ${r1.status}`;
  }

  // 2. Fallback: /v2/file/delete (direct permanent delete in Aliyun Drive PDS API)
  const r2 = await aliFetchJsonGuarded<{ code?: string; message?: string }>(`${ALI_API_BASE}/v2/file/delete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      drive_id: params.driveId,
      file_id: params.fileId,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r2.ok) {
    if (r2.rateLimited) return { ok: false, rateLimited: true, error: r2.error };
    lastErr = r2.error;
  } else {
    if ((r2.status >= 200 && r2.status < 300) || r2.status === 404 || r2.json?.code === 'NotFound.File') {
      return { ok: true };
    }
    lastErr = r2.json?.message || r2.json?.code || `v2/file/delete HTTP ${r2.status}`;
  }

  // 3. Fallback: Web client batch permanent delete (/adrive/v3/batch -> /file/delete)
  const r3 = await aliFetchJsonGuarded<{
    responses?: Array<{ id?: string; status?: number; body?: { code?: string; message?: string } }>;
    message?: string;
  }>(`${ALI_API_BASE}/adrive/v3/batch`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      requests: [
        {
          body: {
            drive_id: params.driveId,
            file_id: params.fileId,
          },
          headers: { 'Content-Type': 'application/json' },
          id: params.fileId,
          method: 'POST',
          url: '/file/delete',
        },
      ],
      resource: 'file',
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r3.ok) {
    if (r3.rateLimited) return { ok: false, rateLimited: true, error: r3.error };
    lastErr = r3.error;
  } else {
    const itemStatus = r3.json?.responses?.[0]?.status;
    if (r3.status >= 200 && r3.status < 300 && itemStatus && [200, 202, 204, 404].includes(itemStatus)) {
      return { ok: true };
    }
    lastErr =
      r3.json?.responses?.[0]?.body?.message ||
      r3.json?.responses?.[0]?.body?.code ||
      r3.json?.message ||
      `adrive/v3/batch HTTP ${r3.status}/${itemStatus ?? 'unknown'}`;
  }

  return { ok: false, error: lastErr || '阿里云盘彻底删除失败' };
}

export async function cleanAliTempDirReal(
  refreshToken: string,
  parentId: string,
  keepHours: number,
  onRotatedToken?: (newRt: string) => void
): Promise<{ ok: boolean; removed: number; rateLimited?: boolean; msg: string }> {
  const cleanParent = (parentId || '').trim();
  if (!refreshToken.trim()) {
    return { ok: false, removed: 0, msg: '未登录阿里云盘' };
  }
  // Safety guard: never auto-clean root directory!
  if (!cleanParent || cleanParent === 'root' || cleanParent === 'ali_dir_staging') {
    return { ok: true, removed: 0, msg: '未指定阿里云盘专属中转子目录，已跳过自动清理以防误删' };
  }
  const rlBefore = getAliRateLimitState();
  if (rlBefore.backoffRemainingSec > 0) {
    return {
      ok: false,
      removed: 0,
      rateLimited: true,
      msg: `阿里云盘频率保护冷却中（剩余 ${rlBefore.backoffRemainingSec} 秒），已跳过本次暂存清理`,
    };
  }

  const auth = await refreshAliTokenReal(refreshToken, onRotatedToken);
  if (!auth.ok || !auth.accessToken || !auth.driveId) {
    return { ok: false, removed: 0, rateLimited: auth.rateLimited, msg: auth.msg };
  }

  let aliSession: AliDeviceSession | null = null;
  if (auth.userId) {
    const sessRes = await ensureAliDeviceSessionReal({
      accessToken: auth.accessToken,
      userId: auth.userId,
      deviceId: auth.deviceId || '',
    });
    if (sessRes.rateLimited) {
      return { ok: false, removed: 0, rateLimited: true, msg: sessRes.error || '阿里云盘触发限流保护' };
    }
    if (sessRes.ok && sessRes.session) {
      aliSession = sessRes.session;
    }
  }

  const listReq = await aliFetchJsonGuarded<{
    items?: Array<{ file_id?: string; name?: string; updated_at?: string; created_at?: string }>;
    message?: string;
  }>(`${ALI_API_BASE}/adrive/v3/file/list`, {
    method: 'POST',
    headers: buildAliSignedHeaders(auth.accessToken, aliSession),
    body: JSON.stringify({
      drive_id: auth.driveId,
      parent_file_id: cleanParent,
      limit: 100,
      order_by: 'updated_at',
      order_direction: 'ASC',
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!listReq.ok) {
    return { ok: false, removed: 0, rateLimited: listReq.rateLimited, msg: listReq.error };
  }
  const listJson = listReq.json;
  if (listReq.status < 200 || listReq.status >= 300 || !listJson?.items) {
    return { ok: false, removed: 0, msg: listJson?.message || `阿里云盘列目录失败 HTTP ${listReq.status}` };
  }

  const cutoffMs = Date.now() - Math.max(1, keepHours || 2) * 3600 * 1000;
  const expired = listJson.items.filter((it) => {
    const ts = Date.parse(it.updated_at || it.created_at || '');
    return Number.isFinite(ts) && ts < cutoffMs && Boolean(it.file_id);
  });

  if (expired.length === 0) {
    return { ok: true, removed: 0, msg: `阿里云盘暂存目录干净，无超过 ${Math.max(1, keepHours || 2)} 小时的过期项` };
  }

  let removed = 0;
  let lastDelErr = '';
  let rateLimitErr = '';
  for (const item of expired.slice(0, 30)) {
    if (!item.file_id) continue;
    const delRes = await deleteAliFilePermanentlyReal({
      accessToken: auth.accessToken,
      driveId: auth.driveId,
      fileId: item.file_id,
      session: aliSession,
    });
    if (delRes.rateLimited) {
      rateLimitErr = delRes.error || '阿里云盘触发频率保护';
      break;
    }
    if (delRes.ok) {
      removed += 1;
    } else if (delRes.error) {
      lastDelErr = delRes.error;
    }
  }

  if (rateLimitErr) {
    return {
      ok: removed > 0,
      removed,
      rateLimited: true,
      msg: `${rateLimitErr}（暂停前已直接彻底删除 ${removed} 个超时项）`,
    };
  }

  if (removed === 0 && lastDelErr) {
    return {
      ok: false,
      removed: 0,
      msg: `阿里云盘暂存区彻底删除失败（待清理 ${Math.min(expired.length, 30)} 项）：${lastDelErr}`,
    };
  }

  return {
    ok: true,
    removed,
    msg: `已直接彻底删除阿里云盘暂存区 ${removed} 个超时项（跳过回收站）`,
  };
}

// ============================================================================
// 4. Full End-to-End Pipeline: Aliyun Share -> Save Temp -> SHA1 + Range -> 115 秒传 -> STRM
// ============================================================================
export async function aliShareRapidTransferTo115Real(params: {
  cookie115: string;
  aliRefreshToken: string;
  onRotatedAliToken?: (newRt: string) => void;
  onAliFatalAuth?: () => void;
  aliParentId: string;
  shareUrl: string;
  sharePw?: string;
  libraryRootCid: string;
  sourceSubId?: number;
  title: string;
  year: string;
  tmdbId: number;
  mediaType: MediaType;
  genres: string[];
  region: MediaRegion;
  categoryOverride?: MediaCategory | '';
  alias?: string;
  shareNote?: string;
  overview?: string;
  seasonMap?: TmdbSeasonInfo[];
  totalEps?: number;
  airedEps?: number;
  tmdbStatus?: string;
  hasEpisodeGroup?: boolean;
  excludeWords?: string;
  noiseWords?: string;
  allSubs?: Subscription[];
  customReplaceRules?: Array<[string, string]>;
  categoryDirs: { movie: string; tv: string; anime: string; documentary: string };
  upgradeDeleteOld?: boolean;
  allowUpgradeDoneSubs?: boolean;
  qualityCeiling?: QualityCeiling;
  rejectAboveCeilingRemux?: boolean;
  hasCrossFormatCounterpart?: boolean;
  counterpartYear?: string;
  /** Enable Round 5 theatrical special -> main TV Season 00 absorption before discover_companion (default true). */
  specialMergeToTvS00?: boolean;
  /** Optional TMDB Season 0 catalog for target TV show. */
  specialsCatalog?: TmdbSpecialEpisodeItem[];
  /** Optional map of TMDB Season 0 catalogs keyed by TV show tmdb_id (target & allSubs). */
  specialsByTmdbId?: Map<number, TmdbSpecialEpisodeItem[]> | Record<number, TmdbSpecialEpisodeItem[]>;
  strmConfig?: {
    enable: boolean;
    dir: string;
    baseUrl: string;
    secret: string;
  };
  trialMode?: {
    temp115Cid: string;
    tempSubdir: string;
    targetSeason?: number;
    targetEpisode?: number;
  };
  prelistedFiles?: PendingStagedFileRef[];
  targetFolderHint?: string;
  onFileRapidReady?: (info: { pickCode: string; fileName: string; seasonDir?: string }) => void;
}): Promise<{
  ok: boolean;
  rapidCount: number;
  skippedExistingCount?: number;
  missedCount: number;
  strmGenerated: number;
  renamedFiles?: Array<{ oldName: string; newName: string }>;
  archivedWorks?: ArchivedWorkReceipt[];
  upgradedCleaned?: number;
  excludedCount?: number;
  routedOtherCount?: number;
  discoveredSeries?: DiscoveredSeriesCandidate[];
  tempCloudCid?: string;
  tempStrmRelPaths?: string[];
  tempDirRel?: string;
  msg: string;
}> {
  if (!params.cookie115.trim()) {
    return { ok: false, rapidCount: 0, missedCount: 0, strmGenerated: 0, msg: '未登录 115 网盘，无法执行秒传' };
  }
  if (!params.aliRefreshToken.trim()) {
    return {
      ok: false,
      rapidCount: 0,
      missedCount: 0,
      strmGenerated: 0,
      msg: '未登录阿里云盘（阿里→115 秒传需要先在「网盘与分类路径」扫码登录阿里云盘以读取文件 SHA1 与校验分片）',
    };
  }

  const parsedShare = parseAliShareUrl(params.shareUrl);
  if (!parsedShare) {
    return {
      ok: false,
      rapidCount: 0,
      missedCount: 0,
      strmGenerated: 0,
      msg: '无法解析阿里云盘分享链接（仅支持 alipan.com / aliyundrive.com 分享链接）',
    };
  }

  const aliRlBefore = getAliRateLimitState();
  if (aliRlBefore.backoffRemainingSec > 0) {
    return {
      ok: false,
      rapidCount: 0,
      missedCount: 0,
      strmGenerated: 0,
      msg: `阿里云盘频率保护冷却中（剩余 ${aliRlBefore.backoffRemainingSec} 秒），已跳过本次阿里→115 秒传`,
    };
  }

  // 1. Refresh Aliyun access_token
  const aliAuth = await refreshAliTokenReal(params.aliRefreshToken, params.onRotatedAliToken);
  if (!aliAuth.ok || !aliAuth.accessToken || !aliAuth.driveId) {
    if (aliAuth.fatalAuth && params.onAliFatalAuth) {
      params.onAliFatalAuth();
    }
    return {
      ok: false,
      rapidCount: 0,
      missedCount: 0,
      strmGenerated: 0,
      msg: aliAuth.rateLimited ? aliAuth.msg : `阿里云盘认证失败：${aliAuth.msg}`,
    };
  }

  // 1b. Establish secp256k1 signed Aliyun device session (required by v2/file/get_download_url)
  let aliSession: AliDeviceSession | null = null;
  if (aliAuth.userId) {
    const sessRes = await ensureAliDeviceSessionReal({
      accessToken: aliAuth.accessToken,
      userId: aliAuth.userId,
      deviceId: aliAuth.deviceId || '',
    });
    if (sessRes.rateLimited) {
      return {
        ok: false,
        rapidCount: 0,
        missedCount: 0,
        strmGenerated: 0,
        msg: sessRes.error || '阿里云盘触发频率保护，已暂停秒传',
      };
    }
    if (sessRes.ok && sessRes.session) {
      aliSession = sessRes.session;
    }
  }

  // 2. Get share_token & obtain target video files (0 directory list calls when prelistedFiles is provided!)
  const stRes = await getAliShareTokenReal(parsedShare.shareId, params.sharePw?.trim() || parsedShare.pwd);
  if (!stRes.ok || !stRes.shareToken) {
    return {
      ok: false,
      rapidCount: 0,
      missedCount: 0,
      strmGenerated: 0,
      msg: stRes.error || '阿里云盘分享链接已失效或提取码错误',
    };
  }

  const recordedPrelisted: AliShareFile[] = (params.prelistedFiles || [])
    .filter((f) => f && f.fid && !f.isSubtitle && VIDEO_EXT_RE.test(f.name))
    .map((f) => ({
      fileId: f.fid,
      parentFileId: f.cid || parsedShare.parentFileId || 'root',
      name: f.name,
      size: Number(f.size || 0),
      sha1: String(f.sha1 || '').toUpperCase(),
      type: 'file' as const,
      relFolders:
        Array.isArray(f.relFolders) && f.relFolders.length > 0
          ? f.relFolders
          : f.parentHint
            ? [f.parentHint]
            : [],
      parentHint: f.parentHint || (Array.isArray(f.relFolders) ? f.relFolders.join(' ') : ''),
    }));
  const usedDirectFileList = recordedPrelisted.length > 0;

  let shareFiles: AliShareFile[];
  if (usedDirectFileList) {
    shareFiles = recordedPrelisted;
  } else {
    const listRes = await listAliShareVideosReal({
      shareId: parsedShare.shareId,
      shareToken: stRes.shareToken,
      parentFileId: parsedShare.parentFileId,
      maxFiles: 2000,
      targetFolderHint: params.targetFolderHint,
    });
    if (!listRes.ok || listRes.files.length === 0) {
      return {
        ok: false,
        rapidCount: 0,
        missedCount: 0,
        strmGenerated: 0,
        msg: listRes.error || '阿里云盘分享中未发现可秒传的视频文件',
      };
    }
    shareFiles = listRes.files;
  }

  // 3. Lazily create isolated temp folder in user's Aliyun Drive ONLY when a file actually needs copying
  let tempFolderId = '';
  const ensureAliTempFolder = async (): Promise<{ ok: boolean; fileId?: string; error?: string }> => {
    if (tempFolderId) return { ok: true, fileId: tempFolderId };
    const created = await createAliTempFolderReal({
      accessToken: aliAuth.accessToken!,
      driveId: aliAuth.driveId!,
      parentFileId: params.aliParentId || 'root',
      folderName: `CloudSub_Rapid_${Date.now()}`,
      session: aliSession,
    });
    if (created.ok && created.fileId) {
      tempFolderId = created.fileId;
    }
    return created;
  };

  const cls = classifyMediaCategory({
    mediaType: params.mediaType,
    genres: params.genres,
    region: params.region,
    categoryDirs: params.categoryDirs,
    categoryOverride: params.categoryOverride,
    title: params.title,
    alias: params.alias,
    overview: params.overview,
  });

  // 4. Multi-show & format-conflict share ownership filtering before copying into Aliyun temp
  // (Skipped when user explicitly confirmed a recorded prelisted file set from Pending queue)
  const ownership = usedDirectFileList
    ? {
        decisions: new Map(shareFiles.map((f) => [f.fileId, { action: 'keep_target' as const }])),
        discoveredGroups: [] as Array<{
          rawFolderName: string;
          cleanedTitle: string;
          year?: string;
          mediaTypeGuess: MediaType;
          fileCount: number;
          relationReason: string;
        }>,
        excludeReasonSummary: '',
      }
    : analyzeShareVideoOwnership({
        entries: shareFiles.map((f) => ({
          id: f.fileId,
          relFolders: f.relFolders,
          fileName: f.name,
        })),
        targetSub: {
          id: params.sourceSubId || 0,
          title: params.title,
          alias: params.alias,
          year: params.year,
          status: 'active',
          mediaType: params.mediaType,
          category: cls.category,
          subCategory: cls.subCategory,
          hasCrossFormatCounterpart: params.hasCrossFormatCounterpart,
          counterpartYear: params.counterpartYear,
        },
        allSubs: (params.allSubs || []).map((s) => {
          const sCls = classifyMediaCategory({
            mediaType: s.media_type,
            genres: s.genres,
            region: s.region,
            categoryOverride: s.category_override,
            title: s.official || s.title,
            alias: s.alias,
            overview: s.overview,
          });
          return {
            id: s.id,
            title: s.official || s.title,
            alias: s.alias,
            year: s.year,
            status: s.status,
            mediaType: s.media_type,
            category: sCls.category,
            subCategory: sCls.subCategory,
          };
        }),
        customReplaceRules: params.customReplaceRules,
        shareNote: params.shareNote,
        allowUpgradeDoneSubs: params.allowUpgradeDoneSubs ?? true,
      });

  const lookupSpecialsForTmdb = (
    targetTmdbId: number,
    isPrimaryTarget: boolean
  ): TmdbSpecialEpisodeItem[] | undefined => {
    if (isPrimaryTarget && params.specialsCatalog !== undefined) {
      return params.specialsCatalog;
    }
    if (params.specialsByTmdbId instanceof Map) {
      return params.specialsByTmdbId.get(targetTmdbId);
    }
    if (params.specialsByTmdbId && typeof params.specialsByTmdbId === 'object') {
      return params.specialsByTmdbId[targetTmdbId];
    }
    return undefined;
  };

  const targetSpecialsCatalog =
    params.mediaType === 'tv' ? lookupSpecialsForTmdb(params.tmdbId, true) : undefined;
  const specialMergeEnabled = params.specialMergeToTvS00 !== false;
  const absorbedSpecialRoutes = new Map<
    string,
    { episodeStr: string; matchedGroupTitle: string; reason: string }
  >();

  const lockedTargetTvSub: SpecialsTvSubCandidate | null =
    specialMergeEnabled && params.mediaType === 'tv' && targetSpecialsCatalog !== undefined
      ? {
          id: params.sourceSubId || 0,
          tmdb_id: params.tmdbId,
          media_type: 'tv',
          title: params.title,
          official: params.title,
          alias: params.alias,
          year: params.year,
          genres: params.genres,
          region: params.region,
          category_override: params.categoryOverride,
          overview: params.overview,
          specials: targetSpecialsCatalog,
        }
      : null;

  const discoveredSeries: DiscoveredSeriesCandidate[] = [];
  for (const g of ownership.discoveredGroups) {
    const groupVideos = shareFiles.filter((f) => {
      const d = ownership.decisions.get(f.fileId);
      return d?.action === 'discover_companion' && d.rawFolderName === g.rawFolderName;
    });

    const remainingGroupVideos: typeof groupVideos = [];
    let lowConfidenceS00Reason = '';

    if (lockedTargetTvSub) {
      for (const f of groupVideos) {
        const cleanFn = isAdPollutedFileName(f.name) ? stripAdPromoSegments(f.name) || f.name : f.name;
        const cleanHint =
          f.parentHint && isAdPollutedFileName(f.parentHint)
            ? stripAdPromoSegments(f.parentHint)
            : f.parentHint || g.rawFolderName;
        const s00Res = resolveTheatricalSpecialToTvSub({
          note: `${g.rawFolderName} ${cleanFn}`.trim(),
          fileNameOnly: cleanFn,
          parentHint: cleanHint || g.rawFolderName,
          subs: [lockedTargetTvSub],
          lockedSub: lockedTargetTvSub,
          trustLockedSubFranchise: true,
          customReplaceRules: params.customReplaceRules,
        });
        if (s00Res.confidence === 'high' && s00Res.episodeStr) {
          absorbedSpecialRoutes.set(f.fileId, {
            episodeStr: s00Res.episodeStr,
            matchedGroupTitle: s00Res.matchedGroup?.baseTitle || '',
            reason: s00Res.reason,
          });
        } else {
          remainingGroupVideos.push(f);
          if (!lowConfidenceS00Reason && s00Res.reason) {
            lowConfidenceS00Reason = s00Res.reason;
          }
        }
      }
    } else {
      remainingGroupVideos.push(...groupVideos);
    }

    if (remainingGroupVideos.length === 0) {
      continue;
    }

    const stagingFiles: PendingStagedFileRef[] = remainingGroupVideos.map((f) => ({
      fid: f.fileId,
      cid: f.parentFileId || parsedShare.parentFileId || 'root',
      name: f.name,
      size: Number(f.size || 0),
      sha1: f.sha1 || undefined,
      parentHint: f.parentHint || g.rawFolderName || undefined,
      relFolders: f.relFolders.length > 0 ? f.relFolders : [g.rawFolderName],
      isSubtitle: false,
    }));

    const enrichedRelationReason = lowConfidenceS00Reason
      ? `${g.relationReason}；未能在主剧「${params.title}」TMDB Season 0 唯一匹配：${lowConfidenceS00Reason}`
      : g.relationReason;

    discoveredSeries.push({
      rawFolderName: g.rawFolderName,
      cleanedTitle: g.cleanedTitle,
      year: g.year,
      mediaTypeGuess: g.mediaTypeGuess,
      fileCount: remainingGroupVideos.length,
      relationReason: enrichedRelationReason,
      sourceSubId: params.sourceSubId || 0,
      sourceSubTitle: params.title,
      cloud: 'aliyun',
      shareUrl: params.shareUrl,
      sharePw: params.sharePw?.trim() || parsedShare.pwd,
      fromStaging: false,
      stagingFiles: stagingFiles.length > 0 ? stagingFiles : undefined,
    });
  }

  const catRootName = cls.categoryFolder;
  const showDirName = `${params.title}${params.year ? ` (${params.year})` : ''}${params.tmdbId ? ` {tmdb-${params.tmdbId}}` : ''}`;

  let rapidCount = 0;
  let skippedExistingCount = 0;
  let missedCount = 0;
  let strmGenerated = 0;
  let upgradedCleaned = 0;
  let excludedCount = 0;
  let routedOtherCount = 0;
  let consecutiveDlFailures = 0;
  let lastError = '';
  const renamedFiles: Array<{ oldName: string; newName: string }> = [];
  const workReceiptsMap = new Map<string, ArchivedWorkReceipt>();
  const localDirRankCache = new Map<string, Map<string, number>>();
  const cloud115DestCache = new Map<string, P115FileEntry[]>();
  const touchedDestFolders = new Map<string, { mediaType: MediaType; targetSegments: string[] }>();
  let aliCleanupResult: { ok: boolean; error?: string } = { ok: true };
  let trialCloudCid = '';
  const tempStrmRelPaths: string[] = [];
  const safeTrialShowDir = showDirName.replace(/[\\/:*?"<>|]/g, '_').trim() || `tmdb_${params.tmdbId}`;
  const trialTempDirRel = params.trialMode ? `${params.trialMode.tempSubdir}/${safeTrialShowDir}` : undefined;
  const trialTargetEpKey =
    params.trialMode &&
    params.mediaType === 'tv' &&
    params.trialMode.targetSeason !== undefined &&
    params.trialMode.targetEpisode !== undefined
      ? `S${String(params.trialMode.targetSeason).padStart(2, '0')}E${String(params.trialMode.targetEpisode).padStart(2, '0')}`
      : null;

  // In trialMode, prioritize the exact requested episode (if TV) and stop after 1 rapid-hit video
  const orderedFiles = (() => {
    if (!params.trialMode || !trialTargetEpKey) return shareFiles;
    const exact: typeof shareFiles = [];
    const rest: typeof shareFiles = [];
    for (const f of shareFiles) {
      const ep = extractEpisodeKeyFromMediaName(f.name, f.relFolders.join(' '));
      if (ep?.key === trialTargetEpKey) exact.push(f);
      else rest.push(f);
    }
    return exact.length > 0 ? [...exact, ...rest] : shareFiles;
  })();

  // Pre-evaluate all non-excluded files in memory so we can detect systematically overflowing season
  // batches (e.g. a mis-numbered S06E13–E38 folder) BEFORE making any Aliyun/115 transfer API calls.
  const preEvaluatedFiles = new Map<
    string,
    {
      decision: ReturnType<typeof analyzeShareVideoOwnership>['decisions'] extends Map<string, infer V> ? V : never;
      routedSub?: Subscription;
      effTitle: string;
      effYear: string;
      effTmdbId: number;
      effMediaType: MediaType;
      effCls: ReturnType<typeof classifyMediaCategory>;
      effShowDir: string;
      effSeasonMap?: TmdbSeasonInfo[];
      effTotalEps?: number;
      effAiredEps?: number;
      effTmdbStatus?: string;
      effHasEpisodeGroup?: boolean;
      effExcludeWords: string;
      cleanFileName: string;
      cleanParentHint: string;
      evaluated: ReturnType<typeof evaluateMatchAndNaming>;
      batchSeasonKey: string;
    }
  >();
  for (const srcFile of orderedFiles) {
    const decision = ownership.decisions.get(srcFile.fileId) || { action: 'keep_target' as const };
    const absorbedSpecial = absorbedSpecialRoutes.get(srcFile.fileId);
    if (decision.action === 'exclude_unrelated' || (decision.action === 'discover_companion' && !absorbedSpecial)) {
      continue;
    }
    const routedSub =
      decision.action === 'route_other_sub'
        ? (params.allSubs || []).find((s) => s.id === decision.matchedSubId)
        : undefined;
    const effTitle = routedSub ? routedSub.official || routedSub.title : params.title;
    const effYear = routedSub ? routedSub.year : params.year;
    const effTmdbId = routedSub ? routedSub.tmdb_id : params.tmdbId;
    const effMediaType: MediaType = routedSub ? routedSub.media_type : params.mediaType;
    const effGenres = routedSub ? routedSub.genres : params.genres;
    const effRegion = routedSub ? routedSub.region : params.region;
    const effCatOverride = routedSub ? routedSub.category_override : params.categoryOverride;
    const effAlias = routedSub ? routedSub.alias : params.alias;
    const effOverview = routedSub ? routedSub.overview : params.overview;
    const effSeasonMap = routedSub ? routedSub.season_map : params.seasonMap;
    const effCls = routedSub
      ? classifyMediaCategory({
          mediaType: effMediaType,
          genres: effGenres,
          region: effRegion,
          categoryDirs: params.categoryDirs,
          categoryOverride: effCatOverride,
          title: effTitle,
          alias: effAlias,
          overview: effOverview,
        })
      : cls;
    const effShowDir = `${effTitle}${effYear ? ` (${effYear})` : ''}${effTmdbId ? ` {tmdb-${effTmdbId}}` : ''}`;
    const ext = srcFile.name.match(/(\.[A-Za-z0-9]{2,5})$/)?.[1] || '.mkv';
    const adPolluted = isAdPollutedFileName(srcFile.name);
    const cleanFileName = adPolluted ? stripAdPromoSegments(srcFile.name) : srcFile.name;
    const cleanParentHint = srcFile.relFolders
      .filter((seg) => !(isAdPollutedFileName(seg) && stripAdPromoSegments(seg).length < 2))
      .map((seg) => (isAdPollutedFileName(seg) ? stripAdPromoSegments(seg) : seg))
      .filter(Boolean)
      .join(' ');
    const hasOwnSeason = /\bS\d{1,2}\b|Season\s*\d{1,2}|第\s*[0-9一二三四五六七八九十]+\s*[季部]|年番\s*\d+/i.test(
      cleanFileName
    );
    const fileSim = computeTitleSimilarityFast(
      cleanFileName || srcFile.name,
      effTitle,
      effAlias || '',
      params.customReplaceRules
    );
    const preferParentContext =
      adPolluted ||
      (!hasOwnSeason && Boolean(cleanParentHint)) ||
      (Boolean(cleanParentHint) && fileSim < 0.45);
    const evalNote =
      preferParentContext && cleanParentHint
        ? `${cleanParentHint} ${cleanFileName || ext}`.trim()
        : cleanFileName || srcFile.name;

    const effSourceSub = routedSub || (params.allSubs || []).find((s) => s.id === params.sourceSubId);
    const effTotalEps = routedSub ? routedSub.total_eps : (params.totalEps ?? effSourceSub?.total_eps);
    const effAiredEps = routedSub ? routedSub.aired_eps : (params.airedEps ?? effSourceSub?.aired_eps);
    const effTmdbStatus = routedSub ? routedSub.tmdb_status : (params.tmdbStatus ?? effSourceSub?.tmdb_status);
    const effHasEpisodeGroup = routedSub
      ? Boolean((routedSub.tmdb_episode_group_id || '').trim())
      : (params.hasEpisodeGroup ?? Boolean((effSourceSub?.tmdb_episode_group_id || '').trim()));
    const effExcludeWords = [routedSub?.exclude_words, params.excludeWords].filter(Boolean).join(',');

    const effSpecialsCatalog =
      specialMergeEnabled && effMediaType === 'tv'
        ? lookupSpecialsForTmdb(effTmdbId, !routedSub)
        : undefined;

    const evaluated = evaluateMatchAndNaming({
      subTitle: effTitle,
      subYear: effYear,
      tmdbId: effTmdbId,
      mediaType: effMediaType,
      genres: effGenres,
      region: effRegion,
      categoryOverride: effCatOverride,
      alias: effAlias,
      overview: effOverview,
      categoryDirs: params.categoryDirs,
      excludeWords: effExcludeWords,
      noiseWords: params.noiseWords,
      note: evalNote,
      fileNameOnly: cleanFileName || srcFile.name,
      seasonMap: effSeasonMap,
      totalEps: effTotalEps,
      airedEps: effAiredEps,
      tmdbStatus: effTmdbStatus,
      hasEpisodeGroup: effHasEpisodeGroup,
      customReplaceRules: params.customReplaceRules,
      ext: ext.replace(/^\./, ''),
      specialsCatalog: effSpecialsCatalog,
    });
    if (absorbedSpecial) {
      evaluated.season = 0;
      evaluated.episode = absorbedSpecial.episodeStr;
      evaluated.is_special = true;
      evaluated.season_dir = 'Season 00';
      evaluated.formatted_file = formatSpecialEpisodeFileName({
        subTitle: effTitle,
        subYear: effYear,
        episodeStr: absorbedSpecial.episodeStr,
        sourceName: cleanFileName || srcFile.name,
        ext,
      });
    }
    const effSubKey = routedSub ? routedSub.id : params.sourceSubId || effTmdbId || 0;
    preEvaluatedFiles.set(srcFile.fileId, {
      decision,
      routedSub,
      effTitle,
      effYear,
      effTmdbId,
      effMediaType,
      effCls,
      effShowDir,
      effSeasonMap,
      effTotalEps,
      effAiredEps,
      effTmdbStatus,
      effHasEpisodeGroup,
      effExcludeWords,
      cleanFileName: cleanFileName || srcFile.name,
      cleanParentHint,
      evaluated,
      batchSeasonKey: `${effSubKey}:${evaluated.season}`,
    });
  }

  const batchOverflowMap = detectOverflowingSeasonBatches(
    Array.from(preEvaluatedFiles.values()).map((p) => ({
      key: p.batchSeasonKey,
      season: p.evaluated.season,
      episode: p.evaluated.episode,
      isSpecial: p.evaluated.is_special,
      mediaType: p.effMediaType,
      seasonMap: p.effSeasonMap,
      totalEps: p.effTotalEps,
      airedEps: p.effAiredEps,
      tmdbStatus: p.effTmdbStatus,
      hasEpisodeGroup: p.effHasEpisodeGroup,
    }))
  );

  try {
    for (const srcFile of orderedFiles) {
      if (params.trialMode && rapidCount >= 1) {
        break;
      }
      if (consecutiveDlFailures >= 3) {
        break;
      }

      const decision = ownership.decisions.get(srcFile.fileId) || { action: 'keep_target' as const };
      if (decision.action === 'exclude_unrelated') {
        if (decision.excludeReason === 'matched_other_done_sub') {
          skippedExistingCount += 1;
        } else {
          excludedCount += 1;
        }
        continue;
      }
      if (decision.action === 'discover_companion' && !absorbedSpecialRoutes.has(srcFile.fileId)) {
        continue;
      }

      const prep = preEvaluatedFiles.get(srcFile.fileId);
      if (!prep) continue;
      const {
        routedSub,
        effTitle,
        effYear,
        effTmdbId,
        effMediaType,
        effCls,
        effShowDir,
        effSeasonMap,
        effTotalEps,
        effAiredEps,
        effTmdbStatus,
        effHasEpisodeGroup,
        effExcludeWords,
        cleanFileName,
        cleanParentHint,
        evaluated,
        batchSeasonKey,
      } = prep;

      // Unified pre-ingest safety guard: reject out-of-range TV episodes, systematically overflowing season batches,
      // exclude/hard-junk files, movie trailers, and unnumbered non-special TV files inside multi-episode packs.
      const hasNumberedSiblingInBatch =
        effMediaType === 'tv' &&
        orderedFiles.length > 1 &&
        orderedFiles.some(
          (v) =>
            v.fileId !== srcFile.fileId &&
            /(?:S\d{1,2}\s*E\d{1,6}|第\s*\d{1,6}\s*[集话話期回]|(?<![A-Za-z0-9])EP?\s*\d{1,6}(?![A-Za-z0-9])|^\s*[\[\(（【]?\d{1,4}[\]\)）】]?\.[a-z0-9]{2,5}$)/i.test(
              v.name
            )
        );
      const safety = checkPerFileIngestSafety({
        fileName: cleanFileName,
        mediaType: effMediaType,
        season: evaluated.season,
        episode: evaluated.episode,
        isSpecial: evaluated.is_special,
        seasonMap: effSeasonMap,
        totalEps: effTotalEps,
        airedEps: effAiredEps,
        tmdbStatus: effTmdbStatus,
        hasEpisodeGroup: effHasEpisodeGroup,
        excludeWords: effExcludeWords,
        hasNumberedSiblingInBatch,
        batchOverflowReason: batchOverflowMap.get(batchSeasonKey),
      });
      if (!safety.ok) {
        excludedCount += 1;
        continue;
      }

      const targetSegments = params.trialMode
        ? [params.trialMode.tempSubdir, safeTrialShowDir, ...(evaluated.season_dir ? [evaluated.season_dir] : [])]
        : [effCls.categoryFolder, effCls.subCategory, effShowDir, ...(evaluated.season_dir ? [evaluated.season_dir] : [])];

      // Hard protection switch: reject REMUX/BDMV for TV/Anime when above effective ceiling
      if (
        !params.trialMode &&
        params.rejectAboveCeilingRemux &&
        params.qualityCeiling &&
        shouldRejectRemuxAboveCeiling({
          profile: parseQualityProfile(`${evaluated.formatted_file} ${srcFile.name} ${cleanParentHint}`),
          ceiling: params.qualityCeiling,
          category: effCls.category,
          rejectAboveCeilingRemux: true,
        })
      ) {
        skippedExistingCount += 1;
        continue;
      }

      // Skip already-archived episodes at equal or higher quality, or already meeting B2 quality ceiling
      if (!params.trialMode && params.strmConfig?.enable && params.strmConfig.dir) {
        const dirKey = `${effMediaType}::${targetSegments.join('/')}`;
        let existingRanks = localDirRankCache.get(dirKey);
        if (!existingRanks) {
          existingRanks = listExistingLocalEpisodeRanks(
            params.strmConfig.dir,
            targetSegments,
            effMediaType
          );
          localDirRankCache.set(dirKey, existingRanks);
        }
        const candKey =
          effMediaType === 'movie'
            ? '__MOVIE__'
            : extractEpisodeKeyFromMediaName(evaluated.formatted_file, evaluated.season_dir || '')?.key ||
              `RAW:${evaluated.formatted_file.replace(/\.[A-Za-z0-9]{2,5}$/, '').toLowerCase()}`;
        const existingRank = existingRanks.get(candKey);
        if (existingRank !== undefined && params.qualityCeiling) {
          const existingProfiles = listExistingLocalEpisodeProfiles(
            params.strmConfig.dir,
            targetSegments,
            effMediaType
          );
          const existingProf: QualityProfile | undefined = existingProfiles.get(candKey);
          if (existingProf && meetsQualityCeiling(existingProf, params.qualityCeiling)) {
            skippedExistingCount += 1;
            continue;
          }
        }
        const candRank = computeSimpleQualityRank(
          `${evaluated.formatted_file} ${srcFile.name} ${cleanParentHint}`
        );
        if (existingRank !== undefined && existingRank >= candRank) {
          skippedExistingCount += 1;
          continue;
        }
      }

      // Resolve 115 target folder & run DB/cache-backed 115 dedup BEFORE copying into Aliyun temp
      // so already-archived files skip Aliyun temp creation, copy, and meta API calls completely!
      const ensured = params.trialMode
        ? trialCloudCid
          ? { ok: true, cid: trialCloudCid, error: undefined }
          : await ensure115PathReal(params.cookie115, params.trialMode.temp115Cid, [
              `_cs_try_${Date.now()}_${safeTrialShowDir.slice(0, 32)}`,
            ])
        : await ensure115PathReal(params.cookie115, params.libraryRootCid, targetSegments);
      if (!ensured.ok || !ensured.cid) {
        missedCount += 1;
        lastError = ensured.error || '创建 115 目标归档目录失败';
        if (get115RateLimitState().backoffRemainingSec > 0) break;
        continue;
      }
      if (params.trialMode && !trialCloudCid) {
        trialCloudCid = ensured.cid;
      }

      if (!params.trialMode) {
        let existingInDest = cloud115DestCache.get(ensured.cid);
        if (!existingInDest) {
          const destListed = await list115FolderFilesCachedReal(params.cookie115, ensured.cid, 3000);
          if (destListed.rateLimited) {
            lastError = destListed.error || '115 触发频率保护';
            break;
          }
          existingInDest = destListed.ok ? [...destListed.items] : [];
          cloud115DestCache.set(ensured.cid, existingInDest);
        }
        const preCheck = classifyIncomingAgainstExisting115Folder(
          [
            {
              file: {
                fid: '',
                cid: ensured.cid,
                pickCode: '',
                name: srcFile.name,
                isDir: false,
                size: srcFile.size,
                sha1: srcFile.sha1 || undefined,
              },
              finalName: evaluated.formatted_file,
              isVideo: true,
            },
          ],
          existingInDest,
          effMediaType,
          {
            qualityCeiling: params.qualityCeiling,
            rejectAboveCeilingRemux: params.rejectAboveCeilingRemux,
            category: effCls.category,
          }
        );
        if (preCheck.keepItems.length === 0) {
          skippedExistingCount += 1;
          continue;
        }
      }

      const tempFolder = await ensureAliTempFolder();
      if (!tempFolder.ok || !tempFolder.fileId) {
        missedCount += 1;
        lastError = tempFolder.error || '无法在阿里云盘创建秒传暂存目录';
        break;
      }

      // Copy into Aliyun temp folder so we have authoritative SHA1 + download URL for sign_check
      const copied = await copyAliShareFileReal({
        accessToken: aliAuth.accessToken,
        shareToken: stRes.shareToken,
        shareId: parsedShare.shareId,
        fileId: srcFile.fileId,
        toDriveId: aliAuth.driveId,
        toParentFileId: tempFolder.fileId,
        session: aliSession,
      });
      if (!copied.ok || !copied.copiedFileId) {
        missedCount += 1;
        lastError = copied.error || '转存到阿里暂存区失败';
        if (copied.rateLimited) break;
        continue;
      }

      const meta = await getAliFileMetaReal({
        accessToken: aliAuth.accessToken,
        driveId: aliAuth.driveId,
        fileId: copied.copiedFileId,
        session: aliSession,
      });
      if (meta.rateLimited) {
        missedCount += 1;
        lastError = meta.error || '阿里云盘触发频率保护';
        break;
      }
      const sha1 = meta.sha1 || srcFile.sha1;
      const fileSize = meta.size || srcFile.size;
      if (!sha1 || fileSize <= 0) {
        missedCount += 1;
        lastError = `文件「${srcFile.name}」未返回有效 SHA1`;
        continue;
      }

      // Re-check SHA1 dedup if srcFile didn't include SHA1 before copying
      if (!params.trialMode && !srcFile.sha1 && sha1) {
        const existingInDest = cloud115DestCache.get(ensured.cid) || [];
        const shaCheck = classifyIncomingAgainstExisting115Folder(
          [
            {
              file: {
                fid: '',
                cid: ensured.cid,
                pickCode: '',
                name: srcFile.name,
                isDir: false,
                size: fileSize,
                sha1,
              },
              finalName: evaluated.formatted_file,
              isVideo: true,
            },
          ],
          existingInDest,
          effMediaType,
          {
            qualityCeiling: params.qualityCeiling,
            rejectAboveCeilingRemux: params.rejectAboveCeilingRemux,
            category: effCls.category,
          }
        );
        if (shaCheck.keepItems.length === 0) {
          skippedExistingCount += 1;
          continue;
        }
      }

      // Lazy download URL fetcher — only invoked if 115 responds with status=7 sign_check!
      let cachedDlUrl = '';
      const fetchByteRange = async (start: number, end: number): Promise<Buffer> => {
        if (!cachedDlUrl) {
          const dl = await getAliDownloadUrlReal({
            accessToken: aliAuth.accessToken!,
            driveId: aliAuth.driveId!,
            fileId: copied.copiedFileId!,
            userId: aliAuth.userId,
            deviceId: aliAuth.deviceId,
            session: aliSession,
            fallbackUrl: meta.downloadUrl,
            punishFlag: meta.punishFlag,
          });
          if (dl.session) aliSession = dl.session;
          if (!dl.ok || !dl.url) {
            throw new Error(dl.error || '无法获取阿里校验直链');
          }
          cachedDlUrl = dl.url;
        }
        const expectedLen = end - start + 1;
        // Match verified ali_to_115_rapid.py: Referer=aliyundrive.com first, generous 90s timeout
        let rangeRes = await fetch(cachedDlUrl, {
          headers: {
            Range: `bytes=${start}-${end}`,
            Referer: 'https://www.aliyundrive.com/',
            'User-Agent': UA_WEB,
          },
          signal: AbortSignal.timeout(90000),
        });
        if (rangeRes.status === 403) {
          rangeRes = await fetch(cachedDlUrl, {
            headers: {
              Range: `bytes=${start}-${end}`,
              Referer: 'https://www.alipan.com/',
              'User-Agent': UA_WEB,
            },
            signal: AbortSignal.timeout(90000),
          });
        }
        return await readBoundedByteRangeResponse(rangeRes, expectedLen);
      };

      const rapid = await rapidUpload115BySha1Real({
        cookie: params.cookie115,
        targetCid: ensured.cid,
        fileName: evaluated.formatted_file,
        fileSize,
        sha1,
        fetchByteRange,
      });

      if (rapid.ok && rapid.rapidHit) {
        rapidCount += 1;
        consecutiveDlFailures = 0;
        if (!params.trialMode) {
          const addedEntry: P115FileEntry = {
            fid: '',
            cid: ensured.cid,
            pickCode: rapid.pickCode || '',
            name: evaluated.formatted_file,
            isDir: false,
            size: fileSize,
            sha1,
          };
          const cachedList = cloud115DestCache.get(ensured.cid);
          if (cachedList) {
            cachedList.push(addedEntry);
          }
          mutate115FolderCache(params.cookie115, ensured.cid, {
            added: [addedEntry],
            relPath: targetSegments.join('/'),
          });
          touchedDestFolders.set(ensured.cid, { mediaType: effMediaType, targetSegments });
        }
        if (routedSub) {
          routedOtherCount += 1;
        } else {
          renamedFiles.push({ oldName: srcFile.name, newName: evaluated.formatted_file });
        }
        let wroteStrm = false;
        if (params.strmConfig?.enable && rapid.pickCode) {
          const wr = writeStrmFile({
            strmRoot: params.strmConfig.dir,
            baseUrl: params.strmConfig.baseUrl,
            secret: params.strmConfig.secret,
            relativeSegments: targetSegments,
            mediaFileName: evaluated.formatted_file,
            pickCode: rapid.pickCode,
          });
          if (wr.ok) {
            wroteStrm = true;
            strmGenerated += 1;
            if (wr.strmPath) {
              if (params.trialMode) {
                const strmRootNorm = path.resolve(params.strmConfig.dir);
                if (wr.strmPath.startsWith(strmRootNorm + path.sep)) {
                  tempStrmRelPaths.push(path.relative(strmRootNorm, wr.strmPath).split(path.sep).join('/'));
                }
              } else {
                recordStrmManifestEntry({
                  strmRoot: params.strmConfig.dir,
                  strmPath: wr.strmPath,
                  fid: '',
                  pickCode: rapid.pickCode,
                  fileName: evaluated.formatted_file,
                });
              }
            }
          }
        }
        if (!params.trialMode) {
          const effSubId = routedSub ? routedSub.id : params.sourceSubId || 0;
          const showFolderPath = [effCls.categoryFolder, effCls.subCategory, effShowDir].join('/');
          const archivePath = targetSegments.join('/');
          const receiptKey = `${effSubId}:${effTmdbId || 0}:${effMediaType}:${archivePath}`;
          const prevReceipt = workReceiptsMap.get(receiptKey);
          const isRoutedDone = Boolean(decision.action === 'route_other_sub' && decision.routedDoneSub);
          if (prevReceipt) {
            prevReceipt.renamedFiles.push({ oldName: srcFile.name, newName: evaluated.formatted_file });
            prevReceipt.specialRouted = prevReceipt.specialRouted || Boolean(evaluated.is_special);
            prevReceipt.routedDoneUpgrade = prevReceipt.routedDoneUpgrade || isRoutedDone;
            prevReceipt.strmCount += wroteStrm ? 1 : 0;
            prevReceipt.sizeBytes += fileSize || 0;
          } else {
            workReceiptsMap.set(receiptKey, {
              subId: effSubId,
              tmdbId: effTmdbId,
              mediaType: effMediaType,
              title: effTitle,
              year: effYear,
              category: effCls.category,
              subCategory: effCls.subCategory,
              archivePath,
              showFolderPath,
              renamedFiles: [{ oldName: srcFile.name, newName: evaluated.formatted_file }],
              specialRouted: Boolean(evaluated.is_special),
              isTargetSub: !routedSub,
              routedDoneUpgrade: isRoutedDone,
              strmCount: wroteStrm ? 1 : 0,
              sizeBytes: fileSize || 0,
            });
          }
        }
        if (rapid.pickCode && params.onFileRapidReady && !routedSub) {
          try {
            params.onFileRapidReady({
              pickCode: rapid.pickCode,
              fileName: evaluated.formatted_file,
              seasonDir: evaluated.season_dir ?? undefined,
            });
          } catch (err) {
            // Non-fatal so rapid transfer continues for remaining files, but log because onFileRapidReady handles instant-play stream wakeup.
            console.warn(`[CloudSub:rapid115] onFileRapidReady hook failed (${evaluated.formatted_file}):`, err);
          }
        }
      } else {
        missedCount += 1;
        lastError = rapid.msg;
        if (getAliRateLimitState().backoffRemainingSec > 0 || get115RateLimitState().backoffRemainingSec > 0) {
          break;
        }
        if (rapid.msg.includes('拉取阿里云盘二次校验分片失败')) {
          consecutiveDlFailures += 1;
        } else {
          consecutiveDlFailures = 0;
        }
      }
    }
  } finally {
    // Always permanently delete temporary Aliyun staging folder if created (bypassing recycle bin)
    if (tempFolderId) {
      aliCleanupResult = await deleteAliFilePermanentlyReal({
        accessToken: aliAuth.accessToken,
        driveId: aliAuth.driveId,
        fileId: tempFolderId,
        session: aliSession,
      });
    }
  }

  // Post-batch exact + optional lower-quality dedup runs purely in memory first (0 extra list calls when no dupes)
  if (!params.trialMode && touchedDestFolders.size > 0) {
    for (const [folderCid, info] of touchedDestFolders.entries()) {
      const cleanRes = await clean115DuplicateEpisodesInFolderReal(
        params.cookie115,
        folderCid,
        info.mediaType,
        {
          deleteLowerQuality: Boolean(params.upgradeDeleteOld),
          strmDir: params.strmConfig?.enable ? params.strmConfig.dir : undefined,
          relativeSegments: info.targetSegments,
          prelistedItems: cloud115DestCache.get(folderCid),
        }
      );
      if (cleanRes.ok && cleanRes.removed > 0) {
        upgradedCleaned += cleanRes.removed;
      }
    }
  }

  if (rapidCount === 0) {
    if (skippedExistingCount > 0 && missedCount === 0) {
      return {
        ok: true,
        rapidCount: 0,
        skippedExistingCount,
        missedCount: 0,
        strmGenerated: 0,
        renamedFiles: [],
        excludedCount,
        routedOtherCount,
        discoveredSeries,
        msg: `阿里云盘分享内 ${skippedExistingCount} 个目标视频均已归档且画质不低于当前源，已自动跳过重复秒传`,
      };
    }
    const allExcluded = excludedCount > 0 && missedCount === 0;
    return {
      ok: false,
      rapidCount: 0,
      skippedExistingCount,
      missedCount,
      strmGenerated: 0,
      excludedCount,
      routedOtherCount,
      discoveredSeries,
      msg: allExcluded
        ? `阿里云盘分享内 ${excludedCount} 个视频归属校验未通过：${ownership.excludeReasonSummary || '疑似无关片源'}（已自动过滤防止错入库）`
        : `阿里云盘 → 115 秒传未命中（共 ${shareFiles.length} 个视频）：${lastError || '115 秒传库暂未收录'}`,
    };
  }

  const archivedWorks = Array.from(workReceiptsMap.values());
  const destPaths = [...new Set(archivedWorks.map((w) => w.archivePath).filter(Boolean))];
  const destLabel =
    destPaths.length === 1
      ? `「${destPaths[0]}」`
      : destPaths.length > 1
        ? `${destPaths
            .slice(0, 3)
            .map((p) => `「${p}」`)
            .join('、')}${destPaths.length > 3 ? ` 等 ${destPaths.length} 个目录` : ''}`
        : `「${catRootName}/${cls.subCategory}/${showDirName}」`;

  const extras: string[] = [];
  if (usedDirectFileList) extras.push('免扫目录直秒传');
  if (skippedExistingCount > 0) extras.push(`跳过已归档 ${skippedExistingCount} 集`);
  if (routedOtherCount > 0) extras.push(`分流其他订阅 ${routedOtherCount} 个`);
  if (upgradedCleaned > 0) extras.push(`洗版清理旧版 ${upgradedCleaned} 个`);
  if (excludedCount > 0) extras.push(`剔除无关剧 ${excludedCount} 个`);
  if (discoveredSeries.length > 0) {
    extras.push(`发现同系列作品 ${discoveredSeries.map((d) => `《${d.cleanedTitle}》`).join('、')}`);
  }
  if (strmGenerated > 0) extras.push(`生成 ${strmGenerated} 个 302 STRM`);
  if (missedCount > 0) extras.push(`另有 ${missedCount} 个未命中秒传库`);
  const extraStr = extras.length > 0 ? `（${extras.join('，')}）` : '';
  const cleanupNote = !tempFolderId
    ? '无需创建阿里暂存目录'
    : aliCleanupResult.ok
      ? '已直接彻底删除阿里暂存目录'
      : `阿里暂存目录彻底删除未成功（${aliCleanupResult.error || '将由定时清理重试'}）`;

  return {
    ok: true,
    rapidCount,
    skippedExistingCount,
    missedCount,
    strmGenerated,
    renamedFiles,
    archivedWorks,
    upgradedCleaned,
    excludedCount,
    routedOtherCount,
    discoveredSeries,
    tempCloudCid: trialCloudCid || undefined,
    tempStrmRelPaths: tempStrmRelPaths.length > 0 ? tempStrmRelPaths : undefined,
    tempDirRel: trialTempDirRel,
    msg: params.trialMode
      ? `阿里云盘 → 115 试看秒传完成（${rapidCount} 个视频，暂存未入正式库），${cleanupNote}`
      : `阿里云盘 → 115 SHA1 秒传完成：新增命中 ${rapidCount}/${shareFiles.length} 个视频并直达${destLabel}${extraStr}，${cleanupNote}`,
  };
}
