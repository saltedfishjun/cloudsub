# BUG-DUP-003：STRM 重复堆积，媒体库单集最多 14 份

- **项目**：CloudSub（Node 版）
- **版本**：`a302bfe`（2026-12-04 19:17 部署）
- **严重级别**：高 —— 媒体库文件数虚高 51.7%，Emby 单集显示多份
- **状态**：已定位根因，未修复

---

## 1. 现象

Emby 媒体库里同一集出现多份，例如《庆余年》第二季 E03 显示 **4 集**。

```
庆余年 (2019) - S02E03.2160P.WEB-DL.H.265.strm
庆余年 (2019) - S02E03.2160P.WEB-DL.H.265(1).strm
庆余年 (2019) - S02E03.2160P.WEB-DL.H.265(2).strm
庆余年 (2019) - S02E03.2160P.WEB-DL.H.265(3).strm
```

文件名末尾的 `(1)` `(2)` `(3)` 由系统自动追加。

---

## 2. 影响范围（全库实测）

扫描路径：`/vol3/1000/备份专盘/Movies/Strm/115网盘/115(已整理)`

| 指标 | 数值 |
|---|---:|
| STRM 文件总数 | **12543** |
| 去掉 `(n)` 后缀后的唯一目标数 | **6126** |
| **多余文件数** | **6618** |
| **重复率** | **51.7%** |
| 涉及剧集 | **28 部** |

### 重灾 Top 10

| 剧集 | 多余 | 总数 | 重复率 |
|---|---:|---:|---:|
| 完美世界 | 1000 | 1174 | 85.2% |
| 狐妖小红娘 | 785 | 942 | 83.3% |
| 斗破苍穹 | 595 | 756 | 78.7% |
| 如果历史是一群喵 | 565 | 690 | 81.9% |
| 武神主宰 | 531 | 1191 | 44.6% |
| 喜羊羊与灰太狼 | 512 | 1000 | 51.2% |
| 牧神记 | 440 | 580 | 75.9% |
| 吞噬星空 | 400 | 501 | 79.8% |
| 火影忍者：疾风传 | 329 | 924 | 35.6% |
| 仙逆 | 322 | 647 | 49.8% |

**特征**：重灾全部是长篇连载动画（集数多、更新频、单次搜索命中多个分享源）。

---

## 3. 复现步骤

```bash
# 1. 统计任意剧集的 STRM 数量
find "/vol3/.../115(已整理)/剧集/国产剧/庆余年 (2019) {tmdb-95842}/Season 02" \
  -name "*.strm" | wc -l
# → 328（实际只有 36 集）

# 2. 查看同一集的多份副本
ls "…/Season 02/" | grep "S02E03"
# → 4 个文件

# 3. 提取各自 pickcode
grep -ohE 'pc=[a-z0-9]+' …/S02E03*.strm
# → 4 个不同的 pickcode
```

### 决定性验证：内容是否真的相同

查 115 `files/download` 接口取 sha1：

| pickcode | sha1 |
|---|---|
| `ayf3xtna5zr12h9f8` | `05D0F3CA2327...` |
| `ayf5e5o21mmkrh9f8` | `05D0F3CA2327...` |
| `ct9rih6qc6f3xd4xc` | `05D0F3CA2327...` |
| `ctxtedqspztj8d4xc` | `05D0F3CA2327...` |

**sha1 完全一致** —— 同一份内容被转存了 4 次，115 秒传不占空间，但生成了 4 个独立文件对象。

---

## 4. 根因定位

### 4.1 主因：去重条件写反了

`src/server/drivers.ts:1896`，函数 `clean115DuplicateEpisodesInFolderReal`

```ts
for (const candidate of scored.slice(1)) {
  // Only auto-remove when strictly lower quality OR significantly smaller duplicate
  if (candidate.rank < best.rank ||
      (candidate.rank === best.rank && candidate.file.size < best.file.size * 0.85)) {
    toDeleteFids.push(candidate.file.fid);
    removedNames.push(candidate.file.name);
  }
}
```

判定逻辑：

| 场景 | 是否删除 |
|---|---|
| 画质更低 | ✅ 删 |
| 画质相同 + 体积 < 85% | ✅ 删 |
| **画质相同 + 体积相同（即完全同一份文件）** | ❌ **不删** |

**结论：越是一模一样的副本，越永远不会被清理。** 这是典型的边界条件遗漏 —— 代码只考虑了"低质量重复"，没考虑"完全相同重复"。

### 4.2 次因：转存前不检查 115 库是否已有该集

`scheduler.ts` 巡检链路：

```
PanSou 搜索 → 优选 → verifyShareLinkAliveReal → 转存(share/receive) → 归档
```

日志里虽有「Emby 去重跳过 N 条」，但它查的是 **Emby 媒体库索引**。而 Emby 索引在新增 STRM 后有延迟，**同一集在索引刷新前被两次巡检命中，就会转存两次**，生成 `(1)`；三次生成 `(2)`，依此类推。

这解释了为什么连载动画重灾：更新频繁，巡检间隔短。

### 4.3 三方影响：`.strm` 由归档流程按最终文件名生成

`receiveAndArchive115Real` 第 6 步（drivers.ts:1921「Ensure 4-category + region + Show (Year) {tmdb-id}」）在重名时会保留 115 自动加的 `(n)` 后缀，然后照此生成 STRM —— 所以文件名里的 `(n)` 并非 STRM 层伪造，而是 115 里真的有同名多份。

---

## 5. 修复建议（未实施）

### 最小改动（drivers.ts:1896）

```ts
// 同画质时，若 sha1 相同（同内容）也删除，保留第一份
if (candidate.rank < best.rank ||
    (candidate.rank === best.rank &&
     (candidate.file.sha1 === best.file.sha1 ||
      candidate.file.size < best.file.size * 0.85))) {
```

需确认 `P115FileEntry` 是否已带 `sha1` 字段（`list115AllFilesReal` 的返回结构）。

### 治本（store.ts 转存前）

在调用 `receiveAndArchive115Real` 之前，先 `list115AllFilesReal` 查目标季目录，若该 `SxxExx` 已存在则跳过转存。

### 存量清理

| 方案 | 做法 | 风险 |
|---|---|---|
| A | 仅删 `(n)` 后缀的 `.strm`，115 不动 | 无 |
| B | 删 STRM + 把 115 重复实体移回收站 | 需防误删多版本（4K/1080P 并存） |

> 注：当前 28 部剧集的重复副本 sha1 相同，属"同内容重复"，不是多画质版本，方案 B 在此场景下相对安全，但仍需逐组校验后再删。

---

## 6. 关键数据速查

| 项 | 值 |
|---|---|
| 部署目录 | `/vol1/1000/docker/cloudsub-app-v2` |
| 数据库 | `data/cloudsub.db` |
| STRM 根目录 | `/vol3/1000/备份专盘/Movies/Strm/115网盘/115(已整理)` |
| 缺陷函数 | `drivers.ts:1856` `clean115DuplicateEpisodesInFolderReal` |
| 缺陷行 | `drivers.ts:1896` |
| 调用点 | `drivers.ts:2522`、`drivers.ts:3247`、`rapid115.ts:2146` |
| 备份 | `/vol4/1000/raid10/项目备份/cloudsub-app-backup-20261204-191702/` |
