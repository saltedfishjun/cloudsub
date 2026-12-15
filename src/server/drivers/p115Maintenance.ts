import crypto from 'node:crypto';
import { sleep, UA_115 } from './common.ts';
import {
  clear115DirCache,
  delete115Real,
  findMatching115Dir,
  list115AllFilesReal,
  list115FilesReal,
  move115Real,
  rename115Real,
  stripDuplicateSuffix,
} from './p115Files.ts';

/**
 * Recursively merges duplicate "(1)" / "（1）" folders under 115 media library root
 * back into their canonical sibling folder (e.g. "剑来 (2024) {tmdb-...}(1)" -> "剑来 (2024) {tmdb-...}").
 */
export async function merge115DuplicateFoldersReal(
  cookie: string,
  libraryRootCid: string
): Promise<{
  ok: boolean;
  mergedFolders: number;
  movedItems: number;
  renamedOrphans: number;
  msg: string;
}> {
  if (!cookie.trim()) {
    return { ok: false, mergedFolders: 0, movedItems: 0, renamedOrphans: 0, msg: '未登录 115 网盘' };
  }

  let mergedFolders = 0;
  let movedItems = 0;
  let renamedOrphans = 0;
  let rateLimitErr = '';

  const mergeFolderInto = async (srcCid: string, dstCid: string, depth: number): Promise<void> => {
    if (rateLimitErr || depth > 4 || srcCid === dstCid) return;
    const srcList = await list115AllFilesReal(cookie, srcCid, 500);
    if (srcList.rateLimited) {
      rateLimitErr = srcList.error || '115 触发频率保护';
      return;
    }
    const dstList = await list115AllFilesReal(cookie, dstCid, 500);
    if (dstList.rateLimited) {
      rateLimitErr = dstList.error || '115 触发频率保护';
      return;
    }
    if (!srcList.ok || !dstList.ok) return;

    const dstDirs = dstList.items.filter((x) => x.isDir);
    const dstFileNames = new Set(
      dstList.items.filter((x) => !x.isDir).map((x) => x.name.trim().toLowerCase())
    );

    const filesToMove: string[] = [];
    for (const item of srcList.items) {
      if (rateLimitErr) return;
      if (item.isDir) {
        const cleanDirName = stripDuplicateSuffix(item.name).base;
        const matchDstDir = findMatching115Dir(dstDirs, cleanDirName);
        if (matchDstDir) {
          await mergeFolderInto(item.fid, matchDstDir.fid, depth + 1);
          if (rateLimitErr) return;
          const check = await list115FilesReal(cookie, item.fid, 5);
          if (check.rateLimited) {
            rateLimitErr = check.error || '115 触发频率保护';
            return;
          }
          if (check.ok && check.items.length === 0) {
            await delete115Real(cookie, [item.fid]);
          }
        } else {
          if (cleanDirName !== item.name) {
            const rn = await rename115Real(cookie, item.fid, cleanDirName, srcCid);
            if (rn.rateLimited) {
              rateLimitErr = rn.error || '115 触发频率保护';
              return;
            }
          }
          const mv = await move115Real(cookie, [item.fid], dstCid);
          if (mv.rateLimited) {
            rateLimitErr = mv.error || '115 触发频率保护';
            return;
          }
          if (mv.ok) movedItems += 1;
        }
      } else {
        if (!dstFileNames.has(item.name.trim().toLowerCase())) {
          filesToMove.push(item.fid);
        }
      }
    }

    if (filesToMove.length > 0 && !rateLimitErr) {
      const mv = await move115Real(cookie, filesToMove, dstCid);
      if (mv.rateLimited) {
        rateLimitErr = mv.error || '115 触发频率保护';
        return;
      }
      if (mv.ok) movedItems += filesToMove.length;
    }
  };

  const scanLevel = async (parentCid: string, depth: number): Promise<void> => {
    if (rateLimitErr || depth > 3) return;
    const listed = await list115AllFilesReal(cookie, parentCid, 800);
    if (listed.rateLimited) {
      rateLimitErr = listed.error || '115 触发频率保护';
      return;
    }
    if (!listed.ok) return;

    const dirs = listed.items.filter((x) => x.isDir);
    const deletedCids = new Set<string>();

    for (const d of dirs) {
      if (rateLimitErr) return;
      const { base, isDup } = stripDuplicateSuffix(d.name);
      if (!isDup) continue;

      const canonical = findMatching115Dir(
        dirs.filter((x) => x.fid !== d.fid && !deletedCids.has(x.fid) && !stripDuplicateSuffix(x.name).isDup),
        base
      );

      if (canonical) {
        await mergeFolderInto(d.fid, canonical.fid, 0);
        if (rateLimitErr) return;
        const remain = await list115FilesReal(cookie, d.fid, 5);
        if (remain.rateLimited) {
          rateLimitErr = remain.error || '115 触发频率保护';
          return;
        }
        if (remain.ok && remain.items.length === 0) {
          await delete115Real(cookie, [d.fid]);
          deletedCids.add(d.fid);
        }
        mergedFolders += 1;
      } else {
        const rn = await rename115Real(cookie, d.fid, base, parentCid);
        if (rn.rateLimited) {
          rateLimitErr = rn.error || '115 触发频率保护';
          return;
        }
        if (rn.ok) renamedOrphans += 1;
      }
    }

    for (const d of dirs) {
      if (rateLimitErr) return;
      if (deletedCids.has(d.fid)) continue;
      await scanLevel(d.fid, depth + 1);
    }
  };

  await scanLevel(libraryRootCid || '0', 0);
  clear115DirCache();

  if (rateLimitErr) {
    return {
      ok: false,
      mergedFolders,
      movedItems,
      renamedOrphans,
      msg: `${rateLimitErr}（暂停前已合并 ${mergedFolders} 个目录，迁移 ${movedItems} 项）`,
    };
  }
  if (mergedFolders === 0 && renamedOrphans === 0) {
    return {
      ok: true,
      mergedFolders: 0,
      movedItems: 0,
      renamedOrphans: 0,
      msg: '115 媒体库扫描完成，未发现带 (1) 后缀的重复目录',
    };
  }
  return {
    ok: true,
    mergedFolders,
    movedItems,
    renamedOrphans,
    msg: `已合并 ${mergedFolders} 个重复 (1) 目录（迁移 ${movedItems} 项），修正 ${renamedOrphans} 个孤立后缀目录`,
  };
}

export async function clean115EmptyDirsReal(
  cookie: string,
  stagingCid: string
): Promise<{ ok: boolean; removed: number; msg: string }> {
  const listed = await list115AllFilesReal(cookie, stagingCid, 400);
  if (!listed.ok) return { ok: false, removed: 0, msg: listed.error || '读取目录失败' };
  const emptyFids: string[] = [];
  for (const item of listed.items) {
    if (!item.isDir) continue;
    await sleep(300);
    const sub = await list115FilesReal(cookie, item.fid, 5);
    if (sub.ok && sub.items.length === 0) {
      emptyFids.push(item.fid);
    }
  }
  if (emptyFids.length === 0) {
    return { ok: true, removed: 0, msg: '115 暂存目录干净，未发现空文件夹' };
  }
  const del = await delete115Real(cookie, emptyFids);
  if (!del.ok) {
    return { ok: false, removed: 0, msg: `清理空目录失败：${del.error}` };
  }
  return { ok: true, removed: emptyFids.length, msg: `已清理 115 暂存区 ${emptyFids.length} 个空文件夹` };
}

/**
 * 115 Daily Points Check-in (115 每日积分签到)
 * Uses official 115 app points_sign endpoint:
 *   POST https://proapi.115.com/{app}/2.0/user/points_sign
 *   token = SHA1("${userId}-Points_Sign@#115-${t}")
 */
export async function checkin115Real(
  cookie: string,
  loginApp = ''
): Promise<{
  ok: boolean;
  alreadyChecked?: boolean;
  points?: number;
  continuousDays?: number;
  msg: string;
}> {
  const cleanCookie = cookie.trim();
  if (!cleanCookie) {
    return { ok: false, msg: '尚未登录 115 网盘，请先扫码登录' };
  }

  // Extract userId from UID=<id>_... cookie or fallback to uploadinfo
  let userId = cleanCookie.match(/(?:^|;\s*)UID=(\d+)/i)?.[1] || '';
  if (!userId) {
    try {
      const uRes = await fetch('https://proapi.115.com/app/uploadinfo', {
        headers: { Cookie: cleanCookie, 'User-Agent': UA_115, Referer: 'https://115.com/' },
        signal: AbortSignal.timeout(15000),
      });
      const uJson = (await uRes.json().catch(() => null)) as { user_id?: string | number } | null;
      if (uJson?.user_id) userId = String(uJson.user_id);
    } catch (err) {
      // Caller handles missing userId below, but log the 115 uploadinfo failure so network errors are not masked as invalid cookies.
      console.warn('[CloudSub:p115Maintenance] Failed to fetch 115 uploadinfo for userId:', err);
    }
  }
  if (!userId) {
    return { ok: false, msg: '无法识别 115 用户 UID，请重新扫码登录 115' };
  }

  // Build ordered app channel list (115 points_sign rejects pure "web" cookies)
  const preferred = loginApp.trim().toLowerCase();
  const appCandidates = Array.from(
    new Set(
      [
        preferred && preferred !== 'web' && preferred !== 'manual' ? preferred : '',
        'android',
        'ios',
        'ipad',
        'alipaymini',
      ].filter(Boolean)
    )
  );

  let lastErr = '签到接口未返回有效结果';

  for (const app of appCandidates) {
    const t = Math.floor(Date.now() / 1000);
    const token = crypto
      .createHash('sha1')
      .update(`${userId}-Points_Sign@#115-${t}`, 'ascii')
      .digest('hex');

    try {
      const res = await fetch(`https://proapi.115.com/${encodeURIComponent(app)}/2.0/user/points_sign`, {
        method: 'POST',
        headers: {
          Cookie: cleanCookie,
          'User-Agent': UA_115,
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: 'https://115.com/',
        },
        body: new URLSearchParams({ token, token_time: String(t) }),
        signal: AbortSignal.timeout(15000),
      });
      const json = (await res.json().catch(() => null)) as {
        state?: boolean;
        errno?: number;
        code?: number;
        error?: string;
        message?: string;
        data?: {
          points?: number;
          score?: number;
          balance?: number;
          continuous_days?: number;
          sign_days?: number;
          add_points?: number;
          reward?: number;
          is_sign?: number | boolean;
        };
      } | null;

      if (!json) continue;

      const errText = String(json.error || json.message || '');
      const already =
        /已签到|重复签到|signed/i.test(errText) ||
        Boolean(json.data?.is_sign) ||
        Number(json.errno) === 10001;

      if (json.state || already) {
        // Optionally fetch total points balance
        let balance = Number(json.data?.balance ?? json.data?.points ?? json.data?.score ?? 0);
        const continuous = Number(json.data?.continuous_days ?? json.data?.sign_days ?? 0);
        const reward = Number(json.data?.add_points ?? json.data?.reward ?? 0);

        if (!balance) {
          try {
            const balRes = await fetch(
              `https://points.115.com/api/1.0/${encodeURIComponent(app)}/1.0/user/balance`,
              {
                headers: { Cookie: cleanCookie, 'User-Agent': UA_115, Referer: 'https://115.com/' },
                signal: AbortSignal.timeout(10000),
              }
            );
            const balJson = (await balRes.json().catch(() => null)) as {
              data?: { balance?: number; points?: number };
              balance?: number;
            } | null;
            balance = Number(balJson?.data?.balance ?? balJson?.data?.points ?? balJson?.balance ?? 0);
          } catch (err) {
            // Non-fatal: check-in already succeeded and balance display is optional, but log the 115 API failure.
            console.warn('[CloudSub:p115Maintenance] Optional 115 points balance query failed:', err);
          }
        }

        const parts = [already ? '115 今日已签到' : '115 每日签到成功'];
        if (reward > 0) parts.push(`获得 +${reward} 积分`);
        if (continuous > 0) parts.push(`连续 ${continuous} 天`);
        if (balance > 0) parts.push(`当前总积分 ${balance}`);
        return {
          ok: true,
          alreadyChecked: already,
          points: balance || undefined,
          continuousDays: continuous || undefined,
          msg: parts.join(' · '),
        };
      }

      lastErr = errText || `errno=${json.errno ?? json.code ?? 'unknown'}`;
      // If login/cookie rejected, no need to retry other channels
      if (/登录|cookie|token|990001|990002/i.test(lastErr)) {
        break;
      }
    } catch (err) {
      lastErr = (err as Error).message;
    }
  }

  const webHint =
    preferred === 'web'
      ? '（提示：115 网页端 Cookie 不支持积分签到，建议在扫码登录处改用「支付宝小程序 / 电视端 / 平板 / 手机端」重新扫码）'
      : '';
  return {
    ok: false,
    msg: `115 签到失败：${lastErr}${webHint}`,
  };
}

/**
 * Moves top-level items in 115 stagingCid older than `keepDays` to 115 Recycle Bin,
 * strictly protecting any folder referenced by waiting companion-series PendingItems.
 */
export async function clean115ExpiredStagingReal(
  cookie: string,
  stagingCid: string,
  keepDays: number,
  protectedNames: string[] = []
): Promise<{ ok: boolean; removed: number; skippedProtected: number; msg: string }> {
  if (!cookie.trim()) {
    return { ok: false, removed: 0, skippedProtected: 0, msg: '未登录 115 网盘' };
  }
  const cleanCid = (stagingCid || '').trim();
  if (!cleanCid || cleanCid === '0') {
    return {
      ok: true,
      removed: 0,
      skippedProtected: 0,
      msg: '115 暂存目录为根目录 0，已跳过自动过期清理以防误删',
    };
  }
  const days = Math.max(1, Math.floor(keepDays || 7));
  const listed = await list115AllFilesReal(cookie, cleanCid, 400);
  if (!listed.ok) {
    return { ok: false, removed: 0, skippedProtected: 0, msg: listed.error || '读取 115 暂存目录失败' };
  }

  const cutoffSec = Math.floor(Date.now() / 1000) - days * 86400;
  const protectedLowers = protectedNames.map((n) => n.trim().toLowerCase()).filter(Boolean);
  const expiredFids: string[] = [];
  let skippedProtected = 0;

  for (const item of listed.items) {
    if (!item.updatedAt || item.updatedAt <= 0 || item.updatedAt >= cutoffSec) continue;
    const itemLower = item.name.trim().toLowerCase();
    const isProtected = protectedLowers.some(
      (p) => itemLower === p || itemLower.includes(p) || p.includes(itemLower)
    );
    if (isProtected) {
      skippedProtected += 1;
      continue;
    }
    expiredFids.push(item.fid);
  }

  if (expiredFids.length === 0) {
    const protNote = skippedProtected > 0 ? `（保留 ${skippedProtected} 个待确认同系列目录）` : '';
    return {
      ok: true,
      removed: 0,
      skippedProtected,
      msg: `115 暂存区无超过 ${days} 天的过期残留${protNote}`,
    };
  }

  const del = await delete115Real(cookie, expiredFids.slice(0, 50));
  if (!del.ok) {
    return {
      ok: false,
      removed: 0,
      skippedProtected,
      msg: `115 过期暂存清理失败：${del.error}`,
    };
  }
  const protNote = skippedProtected > 0 ? `，保护 ${skippedProtected} 个待确认目录` : '';
  return {
    ok: true,
    removed: Math.min(expiredFids.length, 50),
    skippedProtected,
    msg: `已将 115 暂存区 ${Math.min(expiredFids.length, 50)} 个超过 ${days} 天的过期项移入回收站${protNote}`,
  };
}
