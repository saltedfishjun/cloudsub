# 云影订阅 CloudSub — 部署与功能 Wiki

**云影订阅 CloudSub** 是一套面向 NAS 与家庭影音库的一体化网盘自动追剧、智能整理归档、STRM 零带宽 302 播放与 Emby 搜索即时点播系统。

> **核心闭环**：
> `TMDB 元数据 / Emby 搜索触发` → `PanSou 全网检索 & 验活` → `115 原生转存 / 阿里云盘秒传至 115` → `反和谐识别 & Emby 规范分类重命名` → `本地 STRM 自动生成` → `Emby 302 反代（客户端零带宽原画直连 115 CDN）`

---

## 目录

1. [系统架构与端口规划](#1-系统架构与端口规划)
2. [快速部署指南](#2-快速部署指南)
   - [2.1 Docker Compose 部署（推荐）](#21-docker-compose-部署推荐)
   - [2.2 Node.js 源码直接运行](#22-nodejs-源码直接运行)
   - [2.3 环境变量完整说明](#23-环境变量完整说明)
3. [首次初始化与必做配置](#3-首次初始化与必做配置)
4. [配置项参考](#4-配置项参考)
   - [4.1 轮询与匹配](#41-轮询与匹配)
   - [4.2 目录与分类](#42-目录与分类)
   - [4.3 Emby 服务模式](#43-emby-服务模式)
   - [4.4 STRM 与 302](#44-strm-与-302)
   - [4.5 即时点播](#45-即时点播)
   - [4.6 外部服务](#46-外部服务)
   - [4.7 定时任务参数](#47-定时任务参数)
5. [Emby 媒体库与 302 零带宽加速配置](#5-emby-媒体库与-302-零带宽加速配置)
   - [5.1 Emby 挂载目录结构](#51-emby-挂载目录结构)
   - [5.2 Emby 302 反向代理入口（:8095）工作原理](#52-emby-302-反向代理入口8095工作原理)
   - [5.3 删本地同步删云端（双向联动）](#53-删本地同步删云端双向联动)
6. [核心功能手册](#6-核心功能手册)
   - [6.1 Emby 搜索即时点播（边看边归档 + 自动洗版）](#61-emby-搜索即时点播边看边归档--自动洗版)
   - [6.2 热门榜单、追更订阅与完结洗版](#62-热门榜单追更订阅与完结洗版)
   - [6.3 智能识别、反和谐与剧场版/系列分拣](#63-智能识别反和谐与剧场版系列分拣)
   - [6.4 待确认队列与疑似误判核验](#64-待确认队列与疑似误判核验)
   - [6.5 库矫正与人工多路径规整](#65-库矫正与人工多路径规整)
   - [6.6 Emby 媒体库管理与海报墙封面生成](#66-emby-媒体库管理与海报墙封面生成)
   - [6.7 匹配与分类沙盒](#67-匹配与分类沙盒)
7. [内置定时任务说明（共 11 项）](#7-内置定时任务说明共-11-项)
8. [外部 API v1 参考手册](#8-外部-api-v1-参考手册)
9. [安全机制与运维备份](#9-安全机制与运维备份)
10. [常见问题与排查（FAQ）](#10-常见问题与排查faq)

---

## 1. 系统架构与端口规划

CloudSub 为单进程轻量架构（Node.js 22 原生 `node:sqlite`，无需外部数据库或 Redis），占用内存低，默认监听两个端口：

| 端口 | 用途 | 访问对象 |
| :--- | :--- | :--- |
| **`3000`**（可由 `PORT` 修改） | CloudSub Web 管理后台、内部 API、`/api/strm/play` 签名直链入口、`/api/ext/*` 外部 API | 管理员浏览器、Emby 服务端、外部自动化脚本 |
| **`8095`**（可在设置修改） | **Emby 302 反向代理端口**：完整透传 Emby Web/API/WebSocket；播放 115 STRM 时直出 302 跳转至 115 原画 CDN；监听 `@片名` 搜索触发即时入库 | 浏览器、Infuse、VidHub、SenPlayer、Hills、小秘、Emby 官方客户端 |

> `pure_standalone` 模式下，CloudSub 自身还会在内置端口上提供完整的 Emby 协议服务，可作为独立媒体服务器被 Infuse / VidHub / SenPlayer / Yamby / Hills 直接连接，无需真实 Emby。

### 零带宽原画直连原理（为什么要走 8095？）

1. **普通直连 Emby（`8096`）**：播放 `.strm` 时，请求先经过 Emby，若 Emby 无法直接 302 给客户端，视频流会由部署机代理中转，吃满上传带宽。
2. **走 CloudSub Emby 反代端口（`8095`）**：
   - 浏览海报墙、登录、弹幕、搜索、进度同步、WebSocket 全部透明反代至上游 Emby；
   - 客户端点击播放 115 `.strm` 影片时，CloudSub 拦截播放接口，**透传客户端真实 `User-Agent`**，通过 115 原画直链协议（`proapi`）实时换取高带宽 115 CDN 地址并返回 `HTTP 302`；
   - **客户端直接向 115 CDN 拉取 4K REMUX 原盘视频流，几乎完全不消耗部署机带宽**。

---

## 2. 快速部署指南

### 2.1 Docker Compose 部署（推荐）

适用于群晖、飞牛 fnOS、威联通、Unraid、极空间及各类 Linux VPS。

```yaml
services:
  cloudsub:
    build: .
    container_name: cloudsub
    restart: unless-stopped
    ports:
      - "3000:3000"     # Web 管理后台 / API / STRM 直链
      - "8095:8095"     # Emby 302 反代（需要时开启）
    volumes:
      - ./data:/data
      - /your/media/path:/media    # STRM 输出目标，需与 Emby 挂载路径一致
    environment:
      - TZ=Asia/Shanghai
      - PORT=3000
      - CLOUDSUB_DATA=/data
      - CLOUDSUB_CLEAN_START=true
      # 公网暴露时务必设置
      # - CLOUDSUB_WEB_PASSWORD=your_strong_password
      # STRM 回源地址（填 Emby 能访问到的本服务地址）
      # - CLOUDSUB_STRM_BASE_URL=http://192.168.1.10:3000
```

```bash
docker compose up -d --build
```

启动后浏览器访问 `http://<服务器IP>:3000`。

- 持久化数据（SQLite、STRM 目录）保存在宿主机 `./data`。
- 容器内置健康检查探针：`GET /api/health`。

### 2.2 Node.js 源码直接运行

> 需要 **Node.js >= 22.14**（用于内置 `node:sqlite` 模块）。

```bash
# 1. 安装依赖
npm ci

# 2. 复制环境变量模板并按需编辑
cp .env.example .env

# 3. 编译前端并生产启动
npm run build
npm start

# 或开发模式运行（默认 3000 端口）
npm run dev
```

### 2.3 环境变量完整说明

所有业务集成参数均支持在 **Web 界面「系统设置」中配置并持久化到 SQLite**，环境变量仅用于首次初始化或容器编排注入。

#### 基础

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `3000` | 服务监听端口 |
| `CLOUDSUB_DATA` | `./data` | 数据持久化根目录（Docker 默认 `/data`） |
| `CLOUDSUB_DB` | `<DATA>/cloudsub.db` | SQLite 数据库文件路径 |
| `CLOUDSUB_CLEAN_START` | `false` | 设为 `true` 时首次启动使用空白库（Docker 默认 `true`） |
| `TZ` | — | 时区，建议 `Asia/Shanghai` |

#### 认证与安全

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CLOUDSUB_WEB_PASSWORD` | 空 | Web 管理登录密码。留空则不启用登录页（**公网必设**） |
| `CLOUDSUB_EMBY_PASSWORD` | 空 | 内置 Emby 服务的初始密码 |
| `CLOUDSUB_EXT_TOKENS` | 空 | 对外 API Token，逗号分隔。`ro_` 前缀只读，`cs_` 前缀读写 |
| `CLOUDSUB_STRM_SECRET` | 自动生成 | STRM 签名密钥。**不设则每次重启重新生成，导致旧 STRM 全部失效（403）** |

#### STRM

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CLOUDSUB_STRM_DIR` | `<DATA>/strm` | 本地 `.strm` 输出目录 |
| `CLOUDSUB_STRM_BASE_URL` | `http://127.0.0.1:<PORT>` | 写入 `.strm` 的 302 播放回源基地址 |
| `EMBY_PROXY_PORT` / `STRM_PORT` | `8095` | Emby 302 反代监听端口 |

#### 外部服务

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `TMDB_API_KEY` | 空 | TMDB API Key |
| `TMDB_BASE` | `https://api.themoviedb.org/3` | TMDB 接口地址 |
| `TMDB_IMAGE_BASE` | `https://image.tmdb.org` | TMDB 图片 CDN |
| `TMDB_PROXY` | 空 | TMDB 请求代理（国内必填） |
| `PANSOU_URL` | 空 | PanSou 检索服务地址 |
| `EMBY_URL` | 空 | Emby 服务器地址 |
| `EMBY_API_KEY` | 空 | Emby API Key |
| `LLM_BASE` | `https://api.deepseek.com/v1` | OpenAI 兼容大模型地址 |
| `LLM_MODEL` | `qwen3.5-9b` | 模型名称 |
| `LLM_API_KEY` | 空 | 模型 API Key |
| `WECOM_CORPID` | 空 | 企业微信 CorpID |
| `WECOM_AGENTID` | 空 | 应用 AgentID |
| `WECOM_SECRET` | 空 | 应用 Secret |
| `WECOM_TOUSER` | `@all` | 推送接收人 |
| `WECOM_PROXY` | `https://qyapi.weixin.qq.com` | 企业微信 API 反代 |
| `WECOM_STYLE` | `textcard` | `news` / `mpnews` / `textcard` / `text` |
| `APP_URL` | 空 | 对外访问地址，用于消息跳转链接 |

---

## 3. 首次初始化与必做配置

按以下顺序操作，约 5 分钟即可跑通全流程：

1. **绑定网盘（系统设置 → 网盘与目录）**
   - **115 网盘**：推荐使用「扫码登录」（选择非网页端设备类型如 115TV / 支付宝小程序等，支持每日自动签到与高稳态直链），也支持手动粘贴 Cookie。
   - **选择两个 115 目录**：
     - **中转暂存目录（`cdir`）**：用于分享转存落地和手动拖入整理；
     - **正式媒体库根目录（`library_root`）**：归档后的电影/剧集/动漫/纪录片存放位置。
   - **阿里云盘（可选）**：扫码或填入 RefreshToken 并指定临时目录，用于将阿里分享资源秒传进入 115。
2. **填写上游服务（系统设置 → 网盘与目录 / Emby 与 STRM 加速）**
   - 填入 **TMDB API Key**、**PanSou 地址**、**Emby 地址与 API Key**。
3. **检查 Emby 302 反代与 STRM（系统设置 → Emby 与 STRM 加速）**
   - 开启 **Emby 302 反向代理入口**（默认端口 `8095`，保存后立即监听无需重启）；
   - 开启 **STRM 自动生成**，将 `STRM 回源基地址` 改为 Emby 容器/主机能访问到 CloudSub 的局域网地址（例如 `http://192.168.1.10:3000`）；
   - 确认 **Emby 搜索即时点播** 已开启（默认前缀 `@`，临时子目录 `_temp`）。
4. **一键连通性诊断（系统设置 → 顶部「一键诊断」）**
   - 并发检测 115、阿里云盘、TMDB、PanSou、Emby、企业微信、大模型 7 项依赖连通状态与延迟，确保核心项为绿灯。

---

## 4. 配置项参考

以下为 SQLite 中持久化的运行时配置键（共 87 项）。除标注为「状态字段」的只读项外，均可在「系统设置」界面修改。

### 4.1 轮询与匹配

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `poll_interval_min` | `30` | 活跃订阅轮询间隔（分钟），最小 5 |
| `min_score` | `0.72` | 匹配分数阈值，低于此分进入「疑似误判」 |
| `auto_transfer` | `true` | 命中后是否自动转存（关则只记录） |
| `done_action` | `keep` | 完结后行为：`stop` 停止 / `remove` 移出订阅 / `keep` 保留长周期洗版 |
| `done_poll_hours` | `480` | `keep` 模式下的洗版轮询间隔（小时） |
| `exclude_words` | `抢先版,解说,花絮,预告,合集广告` | 排除关键词，逗号分隔 |
| `noise_words` | 见默认值 | 噪声词，命中则从标题剔除 |

**`min_score` 调参建议**：`0.60` 宽松（误匹配多）、`0.72` 默认（平衡）、`0.85` 严格（漏匹配多）。

### 4.2 目录与分类

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `cdir_cid` / `cdir_path` | — | 115 接收暂存目录（转存落地点） |
| `library_root_cid` / `library_root_path` | — | 115 正式媒体库根（归档终点） |
| `category_dirs` | `{movie,tv,anime,documentary}` | 分类子目录对象，含 `movie` / `tv` / `anime` / `documentary` 四个键 |
| `category_dirs.movie` | `电影` | 电影二级目录名 |
| `category_dirs.tv` | `剧集` | 剧集二级目录名 |
| `category_dirs.anime` | `动漫` | 动漫二级目录名 |
| `category_dirs.documentary` | `纪录片` | 纪录片二级目录名 |
| `ali_parent_id` / `ali_path` | — | 阿里云盘秒传中转目录 |
| `ali_temp_keep_hours` | `2` | 阿里暂存保留小时 |
| `clean_115_days` | `7` | 115 暂存过期天数 |
| `clean_ali_days` | `3` | 阿里暂存过期天数 |
| `lib_check` | `true` | 是否启用库内查重 |
| `upgrade_delete_old` | `false` | 洗版时是否删除旧的低码率文件 |

**归档路径模板**（内置）：

```
<library_root>/<分类>/<地区>/<剧名> (<年份>) {tmdb-<id>}/<剧名> - S01E01.1080P.mkv
```

### 4.3 Emby 服务模式

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `emby_url` | 空 | Emby 服务器地址 |
| `emby_server_mode` | `proxy` | `proxy` / `standalone` / `pure_standalone` |
| `emby_proxy_enable` | 由端口推断 | 是否启用 302 反代入口 |
| `emby_proxy_port` | `8095` | 反代监听端口 |
| `emby_truth` | `true` | **以 Emby 库存为真相**，关则忽略 Emby 已有条目 |
| `emby_auto_refresh` | `true` | 归档后自动触发 Emby 全库增量刷新 |
| `emby_standalone_server_name` | `CloudSub Emby` | 内置 Emby 服务显示名 |
| `emby_standalone_username` | `admin` | 内置服务用户名 |
| `emby_standalone_password_hash` | 空 | 内置服务密码哈希（密钥类） |
| `poster_delivery_mode` | `smart_302` | 海报投递：`smart_302`（直链）/ `proxy_cache`（本机缓存） |
| `cloud_auto_enrich` | `true` | 扫库时自动补刮海报/简介 |
| `cloud_scan_extra_roots` | `[]` | 额外扫描根（数组），把片库外目录也纳入索引 |
| `cloud_scan_exclude_dirs` | 空 | 扫库排除目录名，逗号分隔 |
| `cloud_scan_read_nfo` | `false` | 扫库时是否读取已有 `.nfo` |

#### 三种模式对比

| | `proxy` | `standalone` | `pure_standalone` |
| :--- | :--- | :--- | :--- |
| 需要真 Emby | ✅ | ✅ | ❌ |
| 需要 STRM | ✅ | ✅ | ❌ |
| 片库真相来源 | Emby | Emby | **115 云端** |
| 客户端连谁 | CloudSub:8095 | CloudSub 内置端口 | CloudSub 内置端口 |
| 海报刮削 | Emby 负责 | Emby 负责 | CloudSub 自己刮 |

### 4.4 STRM 与 302

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `strm_enable` | `true` | STRM 总开关 |
| `strm_dir` | `<DATA>/strm` | 输出目录 |
| `strm_base_url` | `http://127.0.0.1:<PORT>` | **写入 .strm 的地址前缀** |
| `strm_redirect_mode` | `302` | `302` 零带宽 / `proxy` 本机中转 |
| `strm_cache_min` | `50` | 直链缓存分钟数 |
| `strm_prune_orphans` | `true` | 清理云端已删的孤立 STRM |
| `strm_sync_subtitles` | `true` | 同步外挂字幕 |
| `strm_delete_cloud_on_missing` | `false` | **危险**：STRM 缺失时删云端文件，默认关 |

**生成的 .strm 内容**：

```
http://<strm_base_url>/api/strm/play?pc=<pickCode>&sign=<HMAC签名>&name=<文件名>
```

签名验证不通过返回 **403**。

**`302` vs `proxy`**：`302` 零本机带宽（推荐，115 CDN 可直连时）；`proxy` 全量中转（115 CDN 被墙时用）。

### 4.5 即时点播

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `instant_enable` | `true` | 总开关 |
| `instant_search_prefix` | `@` | Emby 搜索触发前缀 |
| `instant_search_delay_sec` | `5` | 检索防抖秒数 |
| `instant_temp_subdir` | `_temp` | 临时目录名 |
| `instant_temp_ttl_hours` | `24` | 临时文件保留小时 |
| `instant_auto_subscribe` | `true` | 点播成功后自动转订阅 |
| `instant_virtual_libs_enable` | `true` | 虚拟媒体库开关 |
| `instant_virtual_source` | `douban` | 虚拟库来源：`douban` / `hybrid` / `tmdb` |
| `instant_virtual_libs` | `["movie","tv","anime"]` | 启用哪些虚拟库 |
| `instant_virtual_lib_size` | `200` | 每个库条目数 |
| `instant_virtual_refresh_hours` | `6` | 榜单刷新间隔 |
| `instant_hide_in_library` | `false` | 是否在正式库隐藏临时条目 |
| `instant_unfav_protect_manual` | `true` | 取消收藏不删手动订阅 |
| `instant_watch_promote_min` | `5` | 观看多少次自动转正 |
| `instant_watch_promote_pct` | `15` | 观看进度百分比阈值 |
| `instant_no_source_auto_sub` | `true` | 无源时自动转追更 |

**虚拟库视图 key**：`movie`、`tv`、`anime`、`chinese`、`top_rated`、`documentary`、`upcoming`

### 4.6 外部服务

| 配置键 | 说明 |
| :--- | :--- |
| `tmdb_base` / `tmdb_proxy` / `tmdb_image_base` | TMDB 接口、代理、图片 CDN |
| `pansou_url` | PanSou 实例地址 |
| `llm_base` / `llm_model` | 大模型 API 根与模型名 |
| `wecom_corpid` / `wecom_agentid` / `wecom_touser` / `wecom_proxy` / `wecom_style` | 企业微信 |
| `public_url` | 对外访问地址 |
| `p115_login_app` | 115 登录设备类型 |

密钥类（`tmdb_api_key`、`emby_api_key`、`llm_api_key`、`wecom_secret`、`cookie115`、`ali_refresh_token`、`strm_secret`）**只在服务端存储**，接口只返 `has_*` 布尔值。

### 4.7 定时任务参数

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `jobs_enable` | `true` | **总开关** |
| `job_watchdog_min` | `720` | 总巡检间隔 |
| `job_skipwatch_min` | `720` | 跳过错漏检查间隔 |
| `job_audit_min` | `720` | 审核间隔 |
| `job_clean_empty_min` | `720` | 空目录清理间隔 |
| `job_emby_sync_min` | `30` | Emby 库存读取间隔 |
| `job_strm_sync_hours` | `6` | STRM 全量对账间隔 |
| `job_cloud_scan_hours` | `6` | 115 片库扫描间隔 |
| `job_daily_at` | `09:00` | 日报时间 |
| `job_ai_review_min` | `360` | AI 审核间隔 |
| `job_lookback_min` | `360` | 回溯窗口 |
| `checkin_115_enable` | `true` | 115 自动签到开关 |
| `checkin_115_at` | `08:30` | 签到时间 |

**运行时自动写入的状态字段**（只读，用于断点续跑，无需手动配置）：
`checkin_115_last_date`、`checkin_115_last_msg`、`daily_report_last_date`、`p115_uid_masked`、`ali_auth_circuit_open`。

---

## 5. Emby 媒体库与 302 零带宽加速配置

### 5.1 Emby 挂载目录结构

将宿主机上的 `./data/strm`（即容器内 `/data/strm`）挂载给 Emby 容器（例如挂载到 Emby 容器的 `/media/strm`）：

```text
/media/strm/
├── 电影/
│   ├── 华语电影/
│   ├── 欧美电影/
│   └── 日韩电影/
├── 剧集/
│   ├── 国产剧/
│   ├── 美剧/
│   └── 日韩剧/
├── 动漫/
│   ├── 国漫/
│   └── 日漫/
├── 纪录片/
└── _temp/              <-- 【重点】Emby 搜索即时点播的临时目录
```

**推荐在 Emby 中创建的媒体库**：
1. 按分类分别创建「电影」「剧集」「动漫」「纪录片」媒体库，指向对应子目录；
2. **额外新建一个「临时点播」媒体库**（类型选「混合内容」），路径指向 `/media/strm/_temp`：
   - 触发 `@片名` 搜索后 10~25 秒内即可在「临时点播」中直接点开观看；
   - 正式 STRM 全量同步与防误删校验会**自动跳过 `_temp`**，互不干扰。

> ⚠️ **最容易出错的地方**：STRM 目录路径必须与 Emby 里看到的路径**字面一致**。CloudSub 看到 `/media/Strm/...`，Emby 也必须是 `/media/Strm/...`。

### 5.2 Emby 302 反向代理入口（`:8095`）工作原理

- **客户端配置**：在浏览器、Infuse、VidHub、SenPlayer、Hills、小秘、Emby 官方 App 中，服务器地址不再填 `http://<IP>:8096`，改为填写：
  ```text
  http://<你的NAS或服务器IP>:8095
  ```
- **播放链路**：
  1. 客户端打开 `:8095` → 看到完整的 Emby 界面与海报墙；
  2. 点击播放某部 STRM 影片 → CloudSub 自动识别对应的 115 `pickCode`；
  3. CloudSub 透传客户端的真实 `User-Agent`，向 115 申请原画直链并返回 `302 Found`（同时按 `strm_cache_min` 缓存直链，减少 115 接口频次）；
  4. 客户端直接连接 115 CDN 满速拉流，**不经过部署机转发**。
- **降级兜底**：对非 STRM 的本地真实媒体文件、转码流、字幕、图片、WebSocket，`:8095` 透明转发给上游 Emby，零感知兼容。

### 5.3 删本地同步删云端（双向联动）

- 位置：**系统设置 → Emby 与 STRM 加速 → 删除本地 STRM 时同步删除 115 云端文件**（默认关闭，需手动开启）。
- 开启后：当你在 Emby 中直接删除一部不满意的影片（Emby 会删除对应 `.strm` 文件），CloudSub 在下次 STRM 对账同步时会自动检测到清单中该文件已丢失，并将 115 网盘对应的视频文件移入 **115 回收站**（可找回，不会物理粉碎）。
- **防误删熔断护栏**：若因 NAS 挂载盘掉线等原因导致本地目录突然缺失大量文件，系统会自动触发熔断保护，中止云端删除并记录告警。

---

## 6. 核心功能手册

### 6.1 Emby 搜索即时点播（边看边归档 + 自动洗版）

适合「临时想看某部库里没有的片子，不想切到管理后台建订阅再苦等」的场景。

#### 三种触发方式
1. **Emby 搜索框直接触发（最方便）**：
   - 在连接 `:8095` 的 Emby 搜索框输入 **`@片名`**（支持带年份提高精准度，例如 `@流浪地球2`、`@沙丘 2021`）。
   - CloudSub 拦截带前缀的搜索请求（验证已登录 Emby 令牌并自动 120 秒去重），同时去掉 `@` 转发给 Emby 正常返回站内结果。
2. **CloudSub 管理面板触发**：
   - 在 **系统设置 → Emby 与 STRM 加速 → Emby 搜索即时点播** 输入框直接输入片名点击「立即搜片并临时入库」。
3. **外部 API 触发**（适合快捷指令 / 企业微信机器人 / Telegram Bot）：
   - 调用 `POST /api/ext/instant`（见第 8 节）。

#### 「边看边归档」完整生命周期
1. **最高优先级调度**：即时点播任务以 `high` 优先级插队执行 115 队列，不被后台常规巡检阻塞。
2. **秒级可看**：TMDB 识别 → PanSou 搜索评分 → 自动验活过滤死链 → 115 转存后，在慢速改名/移动之前，第一时间向 `<strm_dir>/_temp/<片名>` 写入临时 `.strm` 并定向刷新 Emby 临时库。
3. **无缝归档正式库**：后台继续把**同一批 115 文件**规范重命名并移动到正式媒体库，写入正式 `.strm`（115 同账号移动文件不改变 `pickCode`，正在看的影片不会中断，也不占双份网盘空间）。
4. **自动加入已完成订阅（洗版）**：正式归档成功后自动以「已完成」状态加入订阅库；只要「匹配与命名」中的完结策略保持 **「完结后保留低频洗版」**，后续遇到 4K REMUX / 杜比视界等更高规格资源会自动升级洗版。
5. **定时清理与一键剔除**：
   - 定时任务每 15 分钟检查一次，默认 **24 小时** 后仅清理 `_temp` 下的临时 `.strm`，不影响正式库；
   - 若试看后对版本不满意，可点击任务行的 **「彻底剔除」**（二次确认，一键移除临时+正式 STRM、将 115 文件移入回收站并移除自动创建的订阅）。

---

### 6.2 热门榜单、追更订阅与完结洗版

- **热门榜单**：聚合 TMDB 趋势/热门电影、剧集、动漫、纪录片，支持搜索并一键加入追更订阅。
- **追更订阅**：
  - 自动读取 TMDB 总集数、分季信息（`season_map`）与连载状态（`Returning Series` / `Ended`）；
  - 支持在订阅卡片上手动**立即巡检**、**手动投喂 115/阿里分享链接**、自定义别名/必含词/排除词、单独指定分类分区；
  - 优先对齐 Emby 已有剧集进度，缺哪集补哪集，不重复转存。
- **已完结与洗版策略**（系统设置 → 匹配与命名）：
  - **完结后保留低频洗版（推荐）**：齐集后转入「已完结」标签页，按长周期（默认 480 小时）巡检，发现更高画质规格（如 `REMUX / 杜比视界 / 4K 原盘`）自动替换升级；可开启「洗版自动删除旧低清版本（移入 115 回收站）」。
  - **停止轮询 / 自动移出订阅**：适合不希望继续洗版的用户。

---

### 6.3 智能识别、反和谐与剧场版/系列分拣

- **反和谐与谐音还原**：内置 Emoji 与规避字还原表（如 `🩸落大🦌` → `血洛大陆`、`凡人修🧚传` → `凡人修仙传`），并支持在 **系统设置 → 词条替换规则** 自定义正则/文本替换规则。
- **父目录上下文继承 & 绝对集数分季**：
  - 分享包内文件仅叫 `01.mkv` / `148.mp4` 时自动继承父目录剧名与季号；
  - 长篇连载番剧（如第 1100 集无季号）按 TMDB 分季集数表自动折算并归档至正确 `Season XX`。
- **电影防误判特别篇**：电影类目强制不建季目录，不会错误归入 `Season 00`。
- **同系列四路智能分拣**：
  1. 本剧文件 → 正常重命名归档；
  2. 同分享内其他已订阅作品 → 自动分流到对应订阅目录；
  3. 同系列衍生作/剧场版 → 进入待确认队列提示用户是否建新订阅；
  4. 无关杂片 → 自动剔除不污染媒体库。

> **泛化容器目录过滤**：网盘分享者常用的营销目录名（如 `！电影+最新2023大电影`、`历年剧场版合集 (2010-2023)`、`电影合集`）不含具体片名，系统通过 `isGenericCompanionContainerFolder` 识别这类「泛化衍生容器目录」并剔除，不进入待确认队列。判断依据是该目录名在剔除年份/画质/广告词后，剩余内容仍全部由泛化词（电影/大电影/剧场版/合集/最新/历年…）组成。

---

### 6.4 待确认队列与疑似误判核验

- **待确认队列**：
  - 低于自动转存阈值或属于衍生合集的候选资源会进入待确认；
  - **自动/手动链接验活**：展示前自动检测或支持点击验活，剔除已失效死链；
  - 支持「确认转存」「忽略」「加入排除」并带即时高优先级执行反馈。
- **疑似误判核验**：
  - 记录连续多轮被跳过或触发跨格式冲突的条目；
  - 支持查看**原始分享链接、分享标题备注、命中的具体拒判原因与打分明细**，可一键放行转存、一键复制原链接或调整规则。

---

### 6.5 库矫正与人工多路径规整

- 位于 **Emby 媒体库 → 库矫正 / 核验**：
  - 扫描 115 正式媒体库中命名不规范、分区错位、多嵌套目录、刮削残留垃圾（`.nfo/.jpg/extrafanart` 等）的作品；
  - 支持 **手动勾选多个 115 路径执行人工规整**，预览原路径 → 目标规范路径后再确认执行；
  - 同时提供 **115 中转暂存目录自动/手动整理**，往暂存目录拖入的散装影视会自动识别归档至正式库。

---

### 6.6 Emby 媒体库管理与海报墙封面生成

- **媒体库视图**：实时同步展示 Emby 四大分区已入库作品、集数进度、画质标签与最近入库流水。
- **海报墙封面生成**：支持为 Emby 各媒体库自动拉取库内高分作品海报并合成精美拼贴封面，一键上传更新到 Emby 媒体库封面。

---

### 6.7 匹配与分类沙盒

- 位于 **运维与系统 → 匹配与分类沙盒**：
  - 粘贴任意网盘分享标题或文件名，实时演练打分、词条替换、质量等级、分类路径与最终 Emby 规范重命名结果，方便调试规则而不影响真实网盘文件。

---

## 7. 内置定时任务说明（共 11 项）

可在 **系统设置 → 定时任务** 单独查看上次执行结果、调整周期或点击「立即执行」：

| 任务 Key | 任务名称 | 默认周期 | 说明 |
| :--- | :--- | :--- | :--- |
| `staging_auto` | 中转暂存自动整理 | 每 10 分钟 | 扫描 115 中转暂存目录，自动识别归档手动拖入的影视并清理残留 |
| `instant_cleanup` | 即时点播临时清理 | 每 15 分钟 | 清理超期的 `_temp` 临时点播 `.strm` 并刷新 Emby 临时库（不动正式库） |
| `watchdog` | 总巡检 | 每 30 分钟 | 轮询活跃追更订阅及到期洗版队列，自动搜索、验活、转存并归档 |
| `emby_sync` | Emby 媒体库定时读取 | 每 30 分钟 | 同步 Emby 已有作品、集数和清晰度，驱动精准去重与洗版 |
| `skipwatch` | 跳过错漏巡检 | 每 60 分钟 | 检测连续 ≥2 轮跳过/未命中的订阅，写入疑似误判队列提醒核查 |
| `clean_empty` | 空目录与暂存清理 | 每 60 分钟 | 清理 115 归档后空目录、过期暂存文件及阿里云盘临时中转文件 |
| `strm_sync` | STRM 全量对账同步 | 每 6 小时 | 全量核对 115 正式库与本地 `.strm`/外挂字幕，处理孤立文件与删云端联动（自动跳过 `_temp`） |
| `cloud_scan` | 115 云端片库直连索引 | 每 6 小时 | 扫描 115 云端片库并低频补刮海报/简介（`standalone` / `pure_standalone` 模式） |
| `ai` | AI 巡检归纳 | 每 180 分钟 | 调用 OpenAI 兼容模型辅助审阅待确认队列与异常规律（未配置 Key 时跳过） |
| `checkin_115` | 115 每日自动签到 | 每日 08:30 | 维持非网页端 115 登录活跃度并执行每日打卡 |
| `daily` | 每日日报 | 每日 09:00 | 通过企业微信推送前一日入库汇总、追更进度与异常提醒 |

---

## 8. 外部 API v1 参考手册

所有对外接口位于 `/api/ext/*`，**默认关闭**（未配置 Token 时全部返回 `401`）。

### 鉴权与权限分级
- 在 **系统设置 → 外部 API 与安全** 可一键生成或清空 Token，也可通过环境变量 `CLOUDSUB_EXT_TOKENS` 注入。
- 请求头携带：`X-CloudSub-Token: <YOUR_TOKEN>`（或查询参数 `?token=<YOUR_TOKEN>`）。
- 权限分级：
  - `ro_` 开头：**只读权限**，仅允许 `GET` 接口（调用 `POST` 返回 `403`）；
  - `cs_` 开头：**读写权限**，可触发即时点播与外部转存。

### 接口列表

| 方法 | 路径 | 权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | 免鉴权 | 容器健康检查探针 |
| `GET` | `/api/ext/health` | `ro` / `rw` | 获取服务状态、订阅/库数量统计 |
| `GET` | `/api/ext/rankings?kind=tv` | `ro` / `rw` | 获取热门榜单（`kind`: `tv` / `movie` / `all`） |
| `GET` | `/api/ext/search?kw=片名` | `ro` / `rw` | 实时通过 PanSou 搜索网盘资源 |
| `GET` | `/api/ext/subscriptions` | `ro` / `rw` | 获取所有追更/完结订阅列表 |
| `GET` | `/api/ext/pending` | `ro` / `rw` | 获取待确认队列 |
| `GET` | `/api/ext/instant` | `ro` / `rw` | 获取最近 50 条即时点播任务与进度 |
| `POST` | `/api/ext/instant` | **`rw`** | **触发搜索即时点播（边看边归档）** |
| `POST` | `/api/ext/transfer` | **`rw`** | 直接提交 115/阿里分享链接执行转存归档 |

### 调用示例

```bash
# 1. 触发搜索即时点播（边看边归档 + 自动加入已完成订阅洗版）
curl -X POST "http://<IP>:3000/api/ext/instant" \
  -H "X-CloudSub-Token: cs_your_rw_token" \
  -H "Content-Type: application/json" \
  -d '{"query":"流浪地球2","auto_subscribe":true}'

# 2. 手动提交一条分享链接执行规范转存归档
curl -X POST "http://<IP>:3000/api/ext/transfer" \
  -H "X-CloudSub-Token: cs_your_rw_token" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://115cdn.com/s/xxxx","pw":"abcd","sub_id":1}'
```

---

## 9. 安全机制与运维备份

- **凭据服务端隔离**：115 Cookie、阿里云盘 RefreshToken、TMDB/Emby/LLM/企业微信密钥仅保存在服务端 SQLite，前端接口永不明文回传。
- **公网访问保护**：若将 `3000` 端口暴露到公网，务必在环境变量设置 `CLOUDSUB_WEB_PASSWORD` 并套用 HTTPS 反向代理。登录失败会触发限流保护。
- **SSRF 防护**：所有外部 URL 均经私网地址校验，拦截回环、RFC1918 私网、CGNAT（`100.64/10`）、云元数据（`169.254.169.254`）、IPv6 本地链路及 IPv4 映射地址。Emby / LLM 等内网服务通过白名单例外放行。
- **脱敏备份与恢复**：
  - 在 **系统设置 → 外部 API 与安全** 点击「导出脱敏备份」，自动导出所有订阅、规则与非敏感配置（自动剥离所有 Cookie/密钥，并安全关闭删云端开关）；
  - 迁移新机器时上传 JSON 备份即可快速恢复订阅和规则。
- **数据迁移**：完整备份宿主机 `./data` 目录（含 `cloudsub.db`、`words_replace.txt` 和 `strm/`）即可实现无损整机迁移。

---

## 10. 常见问题与排查（FAQ）

### 1. 在 Emby 搜索 `@片名` 没有触发即时入库？
- 请确认 Emby 客户端连接的是 CloudSub 的 **`8095` 反代端口**，而不是 Emby 原始的 `8096` 端口；
- 确认 **系统设置 → Emby 与 STRM 加速** 中「启用 Emby 302 反代端口」和「启用搜索即时入库」均为开启状态；
- 确认已登录 115 网盘且填写了有效的 PanSou 地址。

### 2. 搜完后「临时点播」已就绪，但在 Emby 里看不到？
- 请确认已在 Emby 中新建了指向 `<strm根目录>/_temp` 的「临时点播」媒体库，且宿主机/容器卷挂载路径一致；
- 等待 Emby 刷新完成（通常 5~15 秒），或在 Emby 刷新一下「临时点播」库。

### 3. 点击播放 STRM 时发现走了部署机流量或 403 报错？
- 请确认播放器连接的是 **`8095` 端口**而非 `8096`；
- 115 直链强绑定请求时的 `User-Agent`，请使用支持 302 跳转且透传正常 UA 的客户端（Infuse / VidHub / SenPlayer / Hills / 小秘 / 浏览器）；
- 若返回 **403**，多半是 `CLOUDSUB_STRM_SECRET` 变更导致旧 `.strm` 签名失效，重新执行一次 STRM 全量同步即可；
- 如仍提示 115 登录失效，请在设置页重新扫码登录非网页端 115。

### 4. 网页播放器黑屏 / 提示「解码失败」？
这是**编解码限制**，不是缺陷。浏览器（Chrome / Edge）无法解码 MKV 容器内的 HEVC / DTS / TrueHD 轨道。

排查 115 是否生成了转码流：

```bash
curl "https://webapi.115.com/files/video?pickcode=<pickCode>" -H "Cookie: <cookie115>"
```

| `file_status` | 含义 |
| :--- | :--- |
| `1` | 已生成在线播放流，网页可尝试播放 |
| `0` | **未生成**（高码率原盘常见），接口返回 `video_url: null`，网页必然失败 |

**此时唯一出路是使用「本地播放器原画」**（Infuse / IINA / PotPlayer / VLC），那是 302 直连 115 CDN，速度更好。

即使 `file_status = 1`，也可能解不了：

| 容器 / 编码 | Chrome |
| :--- | :--- |
| MP4 + H.264 + AAC | ✅ |
| MP4 + H.265 | ⚠️ 部分 |
| MKV + HEVC + DTS-HD | ❌ |
| REMUX / 杜比视界 | ❌ |

### 5. 即时点播入库后，后续为什么没有自动洗版？
- 请检查 **系统设置 → 匹配与命名** 中的完结策略是否为 **「完结后保留低频洗版」**，且即时点播中的 **「归档后加入洗版订阅」** 为开启状态。

### 6. Docker 启动后 `8095` 端口无法访问？
- 检查 `docker-compose.yml` 的 `ports` 是否已映射 `"8095:8095"`，并检查 NAS 防火墙/安全组是否放行 8095 端口。

### 7. 待确认队列出现奇怪条目（如「！电影+最新 大电影」）？
自 `2cbdbed` 起，系统通过 `isGenericCompanionContainerFolder` 识别「泛化衍生容器目录」（如 `！电影+最新2023大电影`、`历年剧场版合集`、`电影合集`）并自动剔除，不再进入待确认队列。

若仍出现类似条目，说明该目录名含有看似具体的片名成分，可通过 `ai_verdict` 判断（会标注「TMDB 未高置信匹配」）。此类条目位于待确认区，**不会自动入库**，人工驳回即可。

### 8. 阿里云盘返回 429？
日志出现 `阿里云盘触发风控/限流保护（HTTP 429），已自动暂停 60 秒` 时，系统已自动冷却。**不要手动重试**，会让封锁时间变长。降低请求频率可增大 `poll_interval_min`。

### 9. 磁盘被 WAL 撑爆？
较新版本已内置 SQLite 调优：

```sql
PRAGMA cache_size = -8000;
PRAGMA temp_store = MEMORY;
PRAGMA wal_autocheckpoint = 1000;
PRAGMA journal_size_limit = 16777216;
```

并定期执行 `PRAGMA wal_checkpoint(PASSIVE)` + `PRAGMA optimize`。若仍异常，检查：

```bash
ls -lh /path/to/data/cloudsub.db*
```

正常时 `-wal` 应小于主库。
