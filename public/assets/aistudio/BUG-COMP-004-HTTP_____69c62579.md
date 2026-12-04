# BUG-COMP-004：HTTP 压缩导致静态资源下载卡死

- **项目**：CloudSub（Node 版）
- **版本**：`7feaf48` feat: add HTTP compression and cache control
- **文件**：`src/server/httpCompression.ts`（444 行，新增）
- **严重级别**：**阻断级** —— Web 界面主 JS 加载不出来，页面白屏
- **状态**：已定位，未修复

---

## 1. 现象

开启 gzip/br 后，静态资源只返回 **10 字节**（gzip 头）就永久挂起，客户端超时。

### 实测（NAS `192.168.1.8:8091`）

| 资源 | 大小 | `Accept-Encoding: gzip` | 结果 |
|---|---:|---|---|
| `/`（index.html） | 1.4 KB | ✅ 704 B / 0.005 s | 正常 |
| `/assets/index-C7mbS4yN.css` | 79 KB | ❌ **10 B / 15 s 超时** | 卡死 |
| `/assets/index-GVoIA4Ty.js` | 1.2 MB | ❌ **10 B / 15 s 超时** | 卡死 |
| `/api/state` | 172 KB | ✅ 51.6 KB / 0.038 s | 正常 |

**容器内**直连 `127.0.0.1:8091` 结果相同 —— 不是网络问题。

带着 `x-no-compression: 1` 请求头（中间件跳过压缩）则 9 ms 返回完整 1.2 MB。

### 收到的 10 字节内容

```
1f 8b 08 00 00 00 00 00 00 03
```

这是 gzip 的 **magic header**，压缩流一个数据块都没吐出来。

### 响应头（已发出）

```
HTTP/1.1 200 OK
Content-Type: text/css; charset=UTF-8
Vary: Accept-Encoding
Content-Encoding: gzip
Transfer-Encoding: chunked
```

头发出去了，body 是空的。

---

## 2. 影响

| 场景 | 影响 |
|---|---|
| **浏览器访问 Web 界面** | **完全不可用**（主 JS 1.2 MB 拉不下来，白屏） |
| API 调用 | 正常（走 `res.end` 单缓冲路径） |
| 视频流 302 | 正常（`SKIP_PATH_PREFIXES` 排除了 `/api/strm/play`） |
| 手机模块 v5 | 不受影响（用的是我自己的补丁，非上游代码） |

---

## 3. 复现步骤

```bash
# 1. 确认压缩阈值：小文件正常
curl -sS -m 15 -H 'Accept-Encoding: gzip' \
  -o /dev/null -w '%{size_download}B / %{time_total}s\n' \
  http://192.168.1.8:8091/
# → 704B / 0.005s  ✅

# 2. 79 KB CSS 卡死
curl -sS -m 15 -H 'Accept-Encoding: gzip' \
  -o /dev/null -w '%{size_download}B / %{time_total}s\n' \
  http://192.168.1.8:8091/assets/index-C7mbS4yN.css
# → 10B / 15.000s  ❌

# 3. 跳过压缩就正常
curl -sS -m 30 -H 'Accept-Encoding: gzip' -H 'x-no-compression: 1' \
  -o /dev/null -w '%{size_download}B / %{time_total}s\n' \
  http://192.168.1.8:8091/assets/index-GVoIA4Ty.js
# → 1215301B / 0.009s  ✅

# 4. API 走另一条路，正常
curl -sS -m 15 -H 'Accept-Encoding: gzip' \
  -o /dev/null -w '%{size_download}B / %{time_total}s\n' \
  http://192.168.1.8:8091/api/state
# → 51609B / 0.038s  ✅
```

---

## 4. 根因

### 4.1 关键代码

`src/server/httpCompression.ts:360-364`

```ts
if (compressor) {
  const buf = toBuffer(chunk, enc);
  return callback ? compressor.write(buf, callback) : compressor.write(buf);
}
```

`res.write` 被改写后，**返回的是 `compressor.write()` 的背压信号**。

而 `compressor` 的 `data` 事件里（`httpCompression.ts:255-266`）：

```ts
stream.on('data', (chunk: Buffer) => {
  if (res.writableEnded || res.destroyed) return;
  const ok = origWrite(chunk);
  if (!ok) {
    stream.pause();
    res.once('drain', () => {          // ← 等 res 的 drain
      if (!stream.destroyed) stream.resume();
    });
  }
});
```

**这里已经正确地把 `res` 的背压反馈到了 `compressor`（pause/resume）。**

### 4.2 死锁链路

`express.static` 底层用 `send` 模块，`send/index.js:791`：

```js
stream.pipe(res)
```

`pipe()` 的语义：

1. 调 `dest.write(chunk)`
2. 返回 `false` 时**暂停 source**，等 `dest` 的 `'drain'` 事件
3. 收到 `drain` 后 `source.resume()`

现在 `dest` 是**被改写的 `res`**：

| 环节 | 实际行为 | 期望行为 |
|---|---|---|
| `res.write()` 返回值 | `compressor.write()` 的背压 | `res` 自己的背压 |
| 谁发 `'drain'` | **compressor** | `res` |

`pipe` 在 `res` 上等 `'drain'`，但 `res` 从不发这个事件（只有 compressor 发），**永久挂起**。

### 4.3 为什么小文件侥幸通过

`COMPRESS_MIN_BYTES = 1024`（`httpCompression.ts:7`），低于 1 KB 不压缩。

而真正的分界线是 **compressor 的 `highWaterMark`（默认 16384 字节）**：

| 文件大小 | 路径 | 结果 |
|---|---|---|
| 1.4 KB（index.html） | `res.end(buf)` → 同步压缩 → `Content-Length` | 一次写完，不触发背压 ✅ |
| 79 KB（CSS） | `pipe` → `res.write` 多次调用 | 首次写入就超 16 KB，`write` 返回 false → 死锁 ❌ |

`httpCompression.ts:355-377` 的 `res.end` 分支走了 `compressBufferSync`，同步压完一次性写出，**完全不经过 `compressor`**——所以小文件正常。

---

## 5. 修复建议（未实施）

### 方案 A：桥接 drain（最小改动）

compressor 返回背压时，把它自己的 `'drain'` 转发给 `res`：

```ts
// 声明处（199 行附近）新增
let drainWired = false;

// res.write 的 compressor 分支（360-364 行）
if (compressor) {
  const buf = toBuffer(chunk, enc);
  const ok = callback ? compressor.write(buf, callback) : compressor.write(buf);
  // 把 compressor 的背压 drain 转发到 res，否则 pipe 永久等 res 的 drain
  if (!ok && !drainWired) {
    drainWired = true;
    compressor.once('drain', () => {
      drainWired = false;
      if (!res.destroyed && !res.writableEnded) res.emit('drain');
    });
  }
  return ok;
}
```

**风险**：手工 `emit('drain')` 绕过了 Node 内部状态机，若 `res` 自身的 buffer 仍满，可能造成内存堆积。需要在真实高负载下验证。

### 方案 B：让静态资源绕过流式压缩（推荐）

静态资源都带 `Content-Length`，可以走「同步压缩 + 一次性写」路径，和 API 一样：

```ts
// res.writeHead 阶段若已知 Content-Length 且 <= 某个阈值（如 4 MB），
// 直接消费整个 body 后同步压缩，避免 pipe 路径
```

优点是复用已有的 `compressBufferSync`（已验证可用），不动 `pipe` 语义。

### 方案 C：回退压缩功能

给 `createExpressCompressionMiddleware()` 加一个总开关，环境变量关闭。

代价：失去 70% 的传输压缩收益。

---

## 6. 建议同时报告给作者的点

| # | 问题 |
|---|---|
| 1 | 流式压缩与 `pipe` 背压契约不兼容（本文档主问题） |
| 2 | `res.end` 走同步压缩、`res.write` 走流式压缩，两条路径行为不一致，导致「小文件正常、大文件卡死」的割裂现象 |
| 3 | 缺少针对 >16 KB 静态资源的自动化测试（现有测试若只测小文件会漏掉） |

---

## 7. 关键数据速查

| 项 | 值 |
|---|---|
| 部署目录 | `/vol1/1000/docker/cloudsub-app-v2` |
| 缺陷文件 | `src/server/httpCompression.ts` |
| 缺陷行 | `199`（声明）、`255-266`（data 处理）、`360-364`（res.write） |
| 压缩阈值 | `COMPRESS_MIN_BYTES = 1024`（第 7 行） |
| 实际失败阈值 | compressor `highWaterMark` ≈ 16384 字节 |
| 受影响版本 | `7feaf48` 及之后 |
| 绕行办法 | 请求头带 `x-no-compression: 1` |
| 备份 | `/vol4/1000/raid10/项目备份/cloudsub-prodmode-backup-20261204-221741/` |
