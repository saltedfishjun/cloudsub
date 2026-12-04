# BUG-1 复检：`8e77196` 修复了症状，但根因判断错误

**复检日期** 2026-12-04 · **被检版本** `8e77196` · **原缺陷** BUG-LIB-001

---

## 结论先行

`8e77196` 确实修改了 Emby 集数统计代码，**但没有修好**：库文件数仍是 **5876**，真实应为 **11252**。

**根因判断错误**：作者认为「Limit 20000 不够，需要分页」，于是加了分页循环。
**真实根因**是「用户级端点 `/Users/{uid}/Items` 有服务端硬上限」，分页无法突破。

---

## 一、本次改了什么

`src/server/drivers.ts` 三处改动：

| # | 改动 | 评价 |
| :--- | :--- | :--- |
| 1 | 标题查询（Movie,Series）加分页，500/页，上限 20000 | ✅ 顺手加固（本库 76 部未超限） |
| 2 | **Episode 查询加分页**，2000/页，上限 250000 | ❌ **方向错，无效** |
| 3 | 电影 `file_count` 由 `1` 改为 `MediaSources.length` | ✅ 修复多版本电影少算 |

第 2 项是本次针对 BUG-1 的主要修复，也是失效的那一项。

### 代码（`drivers.ts:5779` 起）

```ts
const EP_PAGE_SIZE = 2000;
const MAX_EPISODES = 250000;
let epStart = 0;
while (epStart < MAX_EPISODES) {
  const epQs = new URLSearchParams({
    api_key: key,
    Recursive: 'true',
    IncludeItemTypes: 'Episode',
    StartIndex: String(epStart),
    Limit: String(EP_PAGE_SIZE),
  });
  const epRes = await fetch(`${base}/emby/Users/${encodeURIComponent(uid)}/Items?${epQs.toString()}`, ...);
  ...
  const totalEpRecords = Number(epJson.TotalRecordCount || 0);
  epStart += epPage.length;
  if (epPage.length === 0 || (totalEpRecords > 0 && epStart >= totalEpRecords) || epPage.length < EP_PAGE_SIZE) break;
}
```

逻辑本身写得很规范（有总量判定、有提前退出、有安全阀）——**但循环条件建立在错误前提上**。

---

## 二、为什么分页无效（实测）

直接按新代码的 `EP_PAGE_SIZE=2000` 复现：

```bash
StartIndex=0     Limit=2000  → 2000 条, TotalRecordCount=5848
StartIndex=2000  Limit=2000  → 2000 条, TotalRecordCount=5848
StartIndex=4000  Limit=2000  → 1848 条, TotalRecordCount=5848
StartIndex=5848  Limit=2000  →    0 条, TotalRecordCount=0
```

**累计 5848 条后，`TotalRecordCount` 变成 0，循环按预期退出。**

**但真实值应该是 11252。**

### 关键：`TotalRecordCount` 被服务端限死

| 请求 | 返回的 TotalRecordCount |
| :--- | ---: |
| `/Users/{uid}/Items` Limit=1 | **5848** |
| `/Users/{uid}/Items` Limit=10000 | **5848** |
| `/Users/{uid}/Items` Limit=20000 | **5848** |
| `/Users/{uid}/Items` Limit=50000 | **5848** |
| `/Users/{uid}/Items` StartIndex=5000 Limit=5000 | **5848** |

**无论 Limit 多大、StartIndex 从哪开始，`TotalRecordCount` 永远是 5848。**

这说明服务端对该端点的**结果集本身**就做了限制，不是分页问题。

### 对照：全局端点正常

```bash
/emby/Items?IncludeItemTypes=Episode&Limit=1
→ TotalRecordCount: 11252   ✅
```

**同一台 Emby、同一个 API Key、同样的查询条件，只换端点，数字差一倍。**

---

## 三、真正的根因

`drivers.ts:5771`（改前）与 `drivers.ts:5791`（改后）都用了：

```ts
const base = await fetch(`${base}/emby/Users/${encodeURIComponent(uid)}/Items?...`);
```

**`getEmbyAdminUid()` 取到管理员 uid 后，所有查询都走用户级端点。**

### 为什么当初这样写是合理的

用户级端点会带上该用户的可见性过滤（隐藏库、家长控制等），避免把其他用户看不到的内容算进来。这是**正确的设计意图**。

### 为什么在这个环境失效

用户 `sfish` 是管理员，`IsAdministrator: true`、`EnableAllFolders: true`、`EnabledFolders: []`（全部）。理论上应该能看到全部 11252 条。

**但服务端对这个端点的结果集做了额外限制**（可能是 Emby 版本行为，也可能是某类内部上限），具体机制未在 Emby 源码层面确认，但**现象明确、可稳定复现**。

---

## 四、逐剧缺失分布（说明不是"整部丢失"）

48 部剧中 26 部集数不全，但**全部 48 部都出现在结果里**：

| SeriesId | 全局条数 | 用户端点条数 | 缺失 |
| :--- | ---: | ---: | ---: |
| 86 | 1000 | 183 | −817 |
| 8052 | 785 | 157 | −628 |
| 85 | 1000 | 530 | −470 |
| 3978 | 1000 | 569 | −431 |
| 2768 | 550 | 125 | −425 |
| 2124 | 924 | 595 | −329 |
| 90 | 647 | 325 | −322 |
| 91 | 401 | 101 | −300 |
| 3612 | 48 | 47 | −1 |

**连只有 48 集的剧都少 1 集** —— 这说明不是某个阈值之后全丢，而是结果集在服务端就被裁剪了。

### 这为什么骗过了校验

新代码里：

```ts
const totalEpRecords = Number(epJson.TotalRecordCount || 0);
epStart += epPage.length;
if (epPage.length === 0 || (totalEpRecords > 0 && epStart >= totalEpRecords) || epPage.length < EP_PAGE_SIZE) break;
```

`TotalRecordCount` 报 5848，实际也拿到了 5848，**循环条件完全满足**，代码认为"已经拿全了"。

**这是最典型的静默失效形态：客户端逻辑正确，但建立在错误的服务端返回值上。**

---

## 五、正确的修法

### 换端点（唯一有效）

```ts
// drivers.ts:5791（当前）
const epRes = await fetch(`${base}/emby/Users/${encodeURIComponent(uid)}/Items?${epQs.toString()}`, {

// 改为
const epRes = await fetch(`${base}/emby/Items?${epQs.toString()}`, {
```

`api_key` 已经在 query 里，去掉 `/Users/{uid}` 即可。

### 需要注意的副作用

| 项 | 说明 |
| :--- | :--- |
| **可见性过滤** | 全局端点不带用户过滤，会包含所有库 |
| **单用户家庭环境** | ✅ 无影响 |
| **多用户环境** | ⚠️ 需要用 `ParentId` 限定在目标库范围内，或改用 `Library/MediaFolders` 分别查 |
| **播放进度等用户数据** | ❌ 不受影响，那些走独立接口 |

### 建议补充：完整性校验

即使换了端点，也应该加一道校验，防止未来再出现类似静默失效：

```ts
const got = allEpisodeCount;
const total = reportedTotal;
if (total > 0 && got < total) {
  // 带回给 store.ts 写 WARN 日志
}
```

---

## 六、如何验证修复成功

```bash
# 1. 触发库读取
curl -X POST "http://<host>:8091/api/run" -H 'Content-Type: application/json' -d '{"step":"emby_sync"}'

# 2. 对比三个数字
curl -s "http://<host>:8091/api/state" | python3 -c "import json,sys;print(json.load(sys.stdin).get('library_count'))"
curl "http://<emby>:8096/emby/Items?api_key=<KEY>&Recursive=true&IncludeItemTypes=Episode&Limit=1"

# 3. 期望：library_count ≈ Emby Episode + Emby Movie
```

**当前实测**：

```
library_count        = 5876
Emby Episode         = 11252
Emby Movie           =    30
11252 + 30           = 11282   ← 目标值
```

**通过标准**：`library_count` 与 `11282` 差值 < 5%。

---

## 七、附带确认：BUG-2 修好了

`8e77196` 的前端改动明确写了：

> 云端矫正后仅定向同步受影响项的本地 STRM，不再全量重扫。

新增 `localStrmRectify.ts`（1446 行）+ 前端 `scanMode: 'full' | 'multi' | 'local_strm'`。

**这部分修复方向正确**（对应之前报告的方案 A：增量更新）。建议实测一次单项矫正，确认耗时从 4 分钟降到秒级。

---

## 八、给作者的一句话

分页逻辑写得很规范，但**问题的前提判断错了**。

判断一个查询是否完整，不能只看「分页是否走完」，要看「服务端是否真的拥有更多数据」。在这台 Emby 上，`/Users/{uid}/Items` 的 `TotalRecordCount` 本身就是错的。

**换端点是 1 行改动，比加分页简单 40 倍，而且真的有效。**
