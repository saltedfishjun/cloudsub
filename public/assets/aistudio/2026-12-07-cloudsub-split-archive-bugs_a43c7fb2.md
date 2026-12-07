# CloudSub 拆包归档缺陷清单（2026-12-07）

**触发场景**：把阿里分享 `https://www.aliyundrive.com/s/BLoi6B2KtE9`（14 部海贼王剧场版）挂到订阅 `#18 航海王(tv)` 并确认入库。
**结果**：14 部中 13 部跳过（已存在）、1 部入库（`冬季绽放的奇迹之樱 2008`）。
**实际落盘完全正确，但系统自身记账全错。**

---

## 事实基线（先界定对与错）

| 层 | 状态 | 证据 |
|---|---|---|
| 115 云端 | ✅ 正确 | `cloud115_folders` cid=3578592426610132311 → `电影/动画电影/海贼王：冬季绽放的奇迹之樱 (2008) {tmdb-44731}` |
| 本地 STRM | ✅ 正确 | `.../电影/动画电影/海贼王：冬季绽放的奇迹之樱 (2008) {tmdb-44731}/*.1080P.REMUX.strm` |
| Emby | ✅ 正确 | item 23916，`DateCreated=2026-12-07T04:24:30`（= 归档同秒），tmdb=44731 |
| Emby 刷新通知 | ✅ 已发出 | 日志 `Emby自动刷新 [航海王] 已向 Emby 发送全库增量刷新指令` |
| CloudSub `library` 表 | ❌ 无 44731 记录 | 直到 12:35:59 的 `emby_sync` 定时任务跑完才出现 |
| CloudSub `archive_ledger` | ❌ 幽灵路径 | #602 记 `动漫/日本动漫/航海王 (1999) {tmdb-37854}/Season 00`，磁盘不存在 |
| 订阅 `#18` 集数 | ❌ 虚增 1 | have_eps 1060 → 1061（把一部剧场版算成航海王的一集） |
| 运行日志文案 | ❌ 路径 + 措辞双错 | 见 BUG-4 / BUG-5 |

---

## BUG-1 · 拆包归档后不刷新自身索引

**位置**：`src/server/store.ts:4576-4590`（`executeTransferReal` 的 Emby 刷新段）

```ts
// Trigger real Emby library refresh if Emby is configured
let embyStatusText = this.cfg.emby_auto_refresh ? '等待 Emby 配置' : '未开启自动刷新';
if (this.cfg.emby_auto_refresh && ...) {
  const ref = await triggerEmbyRefreshReal({ embyUrl, apiKey });   // 只通知 Emby
  ...
}
// this.library 没有任何更新
```

**问题**：只 `POST /emby/Library/Refresh`，不调用 `syncEmbyLibraryReal()`（`store.ts:6386`）。CloudSub 自己的 `library` 快照停留在上一次 `emby_sync`（每 30 分钟）的状态。

**后果**：归档成功后最长 30 分钟内，面板/API 都看不到新条目，订阅显示 `active / 0集`。

**修复**：归档分支在 Emby 刷新后补一次
```ts
await this.syncEmbyLibraryReal();
```

---

## BUG-2 · `recordTransfer` 用「目标订阅」的 tmdbId，而不是「实际归档作品」的 tmdbId

**位置**：`src/server/store.ts:4103`

```ts
const tmdbId = sub?.tmdb_id || rank?.tmdb_id || 9000000 + this.nextFoundId;
```

**问题**：拆包场景下 `params.subId` 是 `#18`（航海王 tv，tmdb=37854），但真实归档对象是剧场版 tmdb=44731。`recordTransfer` 无从得知真实 tmdbId，全部按 37854 记账。

**后果**：
1. `library` 里没有 44731 的电影条目（BUG-1 修好前的直接原因之一）
2. `deltaEps` 加到航海王剧集上 → `have_eps +1`，把剧场版算成一集
3. `ingested` 记录的 tmdb 也是错的

**修复**：让 `rapid115` 返回 `archivedTmdbIds: number[]`（每部作品自己的 tmdb），`recordTransfer` 接收并可传入覆盖：
```ts
recordTransfer(params: { ..., tmdbIdOverride?: number })
```

---

## BUG-3 · `archive_ledger` 记模板路径而非真实路径

**位置**：`src/server/store.ts:4142`

```ts
archive_path: parentArchiveDir,   // 由 evalRes.archive_path 反推，走的是「目标订阅」的命名模板
```

实测：ledger #602 的 `archive_path` = `动漫/日本动漫/航海王 (1999) {tmdb-37854}/Season 00`，**磁盘上此目录不存在**。

真实路径是 `电影/动画电影/海贼王：冬季绽放的奇迹之樱 (2008) {tmdb-44731}`。

**后果**：台账与实际不符，后续按台账做矫正/清理会全部落空。

**修复**：`rapid115` 返回每个文件的 `actualArchivePath`，`recordTransfer` 用它写 ledger。

---

## BUG-4 · 秒传日志用模板拼路径，误导排查

**位置**：`src/server/rapid115.ts:2773`

```ts
`阿里云盘 → 115 SHA1 秒传完成：新增命中 ${rapidCount}/${shareFiles.length} 个视频
 并直达「${catRootName}/${cls.subCategory}/${showDirName}」${extraStr}，${cleanupNote}`
```

`catRootName / cls.subCategory / showDirName` 全部按**目标订阅 #18** 计算 → 日志显示 `动漫/日本动漫/航海王 (1999) {tmdb-37854}`，实际落到 `电影/动画电影/...{tmdb-44731}`。

**修复**：用真实归档路径替换模板拼接；拆包场景列出各作品的实际目录。

---

## BUG-5 · 把「已存在去重跳过」记成「剔除无关剧」

**位置**：`src/server/rapid115.ts:2744`

```ts
if (excludedCount > 0) extras.push(`剔除无关剧 ${excludedCount} 个`);
```

实测日志：`剔除无关剧 13 个`。但那 13 部是**已在库中、正常跳过去重**，不是无关内容。

代码里 `skippedExistingCount`（已归档跳过）和 `excludedCount`（归属校验未通过剔除）本是两个变量，但本次 13 部被计入了 `excludedCount`。

**修复**：核对 13 部在 `analyzeShareVideoOwnership` 里被判成 `exclude_unrelated` 还是 `keep_target` + 秒传命中已有；前者应改为命中已有 → `skippedExistingCount`。

---

## 优先级建议

| 优先级 | BUG | 影响面 |
|---|---|---|
| P0 | BUG-2 | 记账根因，连锁产生 BUG-1/BUG-3 的可观测症状 |
| P0 | BUG-3 | 台账不可信，后续矫正会踩空 |
| P1 | BUG-1 | 30 分钟索引窗口，用户体验问题 |
| P1 | BUG-5 | 误导人工判断“是不是归错了” |
| P2 | BUG-4 | 纯日志文案 |

---

## 当前实际状态（已人工校正）

```
订阅 #18 航海王       have_eps 1061 / total 1180 / missing 119   ← 多 1，待减
订阅 #136 冬季绽放     done / complete / have 1 / missing 0        ← 已正确
磁盘                  电影/动画电影/...{tmdb-44731}/...  ✅
Emby                  id=23916，tmdb=44731  ✅
library               44731 已收录（12:35 手动 sync 后）
archive_ledger #602   仍为幽灵路径，未修
```

---

## 复现步骤

1. 新建/复用 tv 订阅（如 `#18 航海王`，tmdb=37854）
2. 在「待确认记录」用新功能手动检查一个外部分享（内含多部剧场版，均为独立 TMDB 条目）
3. 点「确认入库」
4. 观察：日志路径指向剧集目录、ledger 记幽灵路径、订阅集数 +1、`library` 缺对应电影条目
5. 等待 ≤30 分钟 `emby_sync` 跑完后 `library` 才自愈

---

## 参考数据

`archive_ledger` #602 原始 payload：

```json
{
  "id": 602,
  "sub_id": 18,
  "sub_title": "航海王",
  "original_name": "海贼王 2000-2019 剧场版合集 1080p REMUX Blu-ray",
  "renamed_name": "航海王 (1999) - S00E01.1080P.REMUX.mkv",
  "category": "动漫",
  "sub_category": "日本动漫",
  "archive_path": "根目录/媒体库/动漫/日本动漫/航海王 (1999) {tmdb-37854}/Season 00",
  "special_routed": false,
  "emby_refreshed": true,
  "ts": 1796617470
}
```

实际磁盘：

```
/vol3/1000/备份专盘/Movies/Strm/115网盘/115(已整理)/电影/动画电影/海贼王：冬季绽放的奇迹之樱 (2008) {tmdb-44731}/
└── 海贼王：冬季绽放的奇迹之樱 (2008).1080P.REMUX.strm
```

**环境**：CloudSub `8f6c0c7`（2026-12-07 12:05 部署）
