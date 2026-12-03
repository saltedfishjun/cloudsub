# 云影订阅 CloudSub

<!-- badges -->
[![Stars](https://img.shields.io/github/stars/saltedfishjun/cloudsub?style=flat-square&logo=github)](https://github.com/saltedfishjun/cloudsub/stargazers)
[![Forks](https://img.shields.io/github/forks/saltedfishjun/cloudsub?style=flat-square&logo=github)](https://github.com/saltedfishjun/cloudsub/forks)
[![Issues](https://img.shields.io/github/issues/saltedfishjun/cloudsub?style=flat-square&logo=github)](https://github.com/saltedfishjun/cloudsub/issues)
[![Last Commit](https://img.shields.io/github/last-commit/saltedfishjun/cloudsub?style=flat-square&logo=git)](https://github.com/saltedfishjun/cloudsub/commits/main)
[![License](https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square)](./LICENSE)
[![AI Generated](https://img.shields.io/badge/100%25_AI-Generated-ff69b4?style=flat-square)](./AI-DISCLOSURE.md)
[![Code by Gemini](https://img.shields.io/badge/Code_by-Gemini-4285F4?style=flat-square&logo=googlegemini&logoColor=white)](./AI-DISCLOSURE.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.14-brightgreen?style=flat-square&logo=nodedotjs&logoColor=white)](package.json)
[![Docker](https://img.shields.io/badge/docker-ready-2496ed?style=flat-square&logo=docker&logoColor=white)](./Dockerfile)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178c6?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![React](https://img.shields.io/badge/React-19-61dafb?style=flat-square&logo=react&logoColor=black)](package.json)

**云影订阅 CloudSub** 是一款面向 NAS 与家庭影音库的一体化网盘自动追剧、智能识别归档与 STRM 302 直链加速管理系统。

支持 **PanSou 资源检索 → 115 网盘原生转存 / 阿里云盘秒传至 115 → 智能反和谐识别与 Emby 规范重命名归档 → Emby 媒体库同步去重与高码率洗版 → 本地 STRM 自动生成与 302 直链播放加速** 全链路自动化闭环。

---

## 核心特性

### 1. 智能检索与多网盘转存
- **多渠道资源聚合**：对接 PanSou 检索与自定义别名回退搜索；支持在订阅卡片上**手动投喂 115 / 阿里云盘分享链接**。
- **双通道网盘入库**：原生支持 115 网盘扫码/Cookie 登录与自动转存，支持阿里云盘扫码/RefreshToken 转存并经秒传通道入库 115；内置 115 每日自动签到与暂存目录定期清理。
- **热度榜单与一键订阅**：内置 TMDB 热门电影、剧集、动漫、纪录片与搜索订阅，自动同步 TMDB 分季集数与连载状态。

### 2. 高精度识别与反和谐整理引擎
- **反和谐 Emoji 还原与谐音容错**：自动还原规避审核的替代符号（例如 `吞噬星空 剧场版 🩸落大🦌` → 识别匹配《吞噬星空 剧场版 血洛大陆》，`凡人修🧚传` → 《凡人修仙传》），剥离多余装饰 Emoji，并支持自定义词条替换规则。
- **父目录继承与纯数字集数识别**：针对外层目录带剧名/季号、内部文件仅为 `01.mkv` / `148.mp4` 的资源自动继承上下文，规范命名输出 `S01E01`、`S04E148`。
- **TMDB 绝对集数自动映射分季**：针对长篇连载番剧（如《海贼王》第 1100 集无季号），依据 TMDB 各季集数表自动换算并归档至准确季目录（如 `Season 21/海贼王 (1999) - S21E12.1080P.mkv`）。
- **多剧合集智能分拣与同系列衍生发现**：单条合集分享内包含多部剧时，自动执行四路分拣：
  - **本剧文件**：保留并按规范重命名归档；
  - **已订阅其他剧**：直接分流归档至对应订阅；
  - **同系列衍生/剧场版**：识别并进入待确认列表通知用户决定是否新增订阅；
  - **无关未订阅剧集**：自动剔除，防止污染媒体库。
- **特别篇与 Emby 规范分区**：自动识别 OVA / SP / 特别篇归入 `Season 00`；按电影 / 剧集 / 动漫 / 纪录片及地区（华语 / 日韩 / 欧美 / 其他）自动二级分类，支持自定义目录模板与单剧分区覆盖。

### 3. Emby 去重、高码率洗版与 STRM 302 直链
- **Emby 媒体库同步与洗版**：读取 Emby 已有剧集与画质信息，已存在高规格版本时自动跳过低清晰度资源；发现更高规格（如 `4K REMUX DV` 替换 `4K WEB-DL`）自动放行洗版。
- **TMDB 连载保护与完结策略**：自动识别 TMDB 连载状态（`Returning Series` 追平集数后仍保持活跃追更）；已完结剧集（`Ended`）齐集后支持按配置执行「保留长周期洗版 / 停止轮询 / 自动移出订阅」。
- **STRM 自动生成与 302 直链加速**：扫描 115 媒体库自动生成 `.strm` 文件供 Emby 挂载，播放时签发带过期时间与 HMAC-SHA256 防篡改签名的 302 直链跳转；内置**防误删熔断护栏**，且云端联动删除默认关闭。

### 4. 三种 Emby 服务模式
- **`proxy`（默认）**：在真 Emby 前加一层反代（默认 `8095`），拦截播放请求注入 302 直链，其余请求透明转发。
- **`standalone`**：内置 Emby 协议服务，同时读取真 Emby 库存；Infuse / VidHub 可直连。
- **`pure_standalone`**：**免装 Emby**，直接以 115 云端片库为媒体库真相来源，自行实现 Emby API 协议与元数据补刮。

### 5. 即时点播（Instant Ingest）
- 在 Emby 搜索框输入 `@关键词`，实时检索 PanSou → 秒传至 115 临时目录 → 生成临时 STRM → **10~25 秒内即可点开观看**。
- 支持挂载豆瓣 / Bangumi / TMDB 榜单为**虚拟媒体库**。
- 观看达标（默认 5 次 / 15% 进度）自动转正为正式订阅。

### 6. 自动化调度、诊断与安全防护
- **11 项内置定时任务**：中转暂存自动整理、即时点播临时清理、总巡检、Emby 媒体库定时读取、跳过错漏巡检、空目录与暂存清理、STRM 全量对账同步、115 云端片库直连索引、AI 巡检归纳、115 每日签到、企业微信日报。
- **一键连通性诊断**：设置页一键并发检测 115、阿里云盘、TMDB、PanSou、Emby、企业微信、大模型 7 项外部依赖状态与响应耗时。
- **多维度安全护栏**：敏感 Cookie/密钥服务端隔离存储且前端脱敏；支持公网部署可选管理密码（含登录失败限流）；内置 SSRF 私网拦截（含 CGNAT / 云元数据 / IPv4 映射）；对外 API 默认关闭并支持只读（`ro_`）/ 读写（`cs_`）权限分级；支持一键导出脱敏配置备份与恢复。

---

## 技术栈

- **运行时与数据库**：Node.js 22（原生内置 `node:sqlite`，WAL 模式，零额外数据库依赖）
- **后端服务**：Express + TypeScript（`tsx` 运行，单端口同源提供 API 与前端静态资源）
- **前端界面**：React 19 + Vite + Tailwind CSS v4 + Lucide Icons
- **播放内核**：hls.js

---

## 支持范围

### 网盘

| 网盘 | 转存 | 秒传 | 302 直链 |
| :--- | :--- | :--- | :--- |
| 115 网盘 | ✅ 原生 | ✅ | ✅ ProAPI |
| 阿里云盘 | ✅ | ✅ 秒传至 115 | — |

### 媒体服务器

| 服务器 | 支持程度 |
| :--- | :--- |
| Emby | ✅ 完整（三种模式） |
| Jellyfin | ⚠️ 仅图片接口兼容，无完整适配 |
| Plex | ❌ 不支持 |

### 资源检索源

| 来源 | 支持 |
| :--- | :--- |
| PanSou | ✅ 唯一检索源 |
| PT / BT / RSS | ❌ 不支持 |

### 通知渠道

| 渠道 | 支持 |
| :--- | :--- |
| 企业微信 | ✅ 四种消息样式 |
| Telegram / Bark / 钉钉 / 飞书 | ❌ 不支持 |

---

## 快速部署

### 方式一：Docker Compose（推荐，适用于 NAS / Linux 服务器）

1. 克隆仓库并进入目录：
   ```bash
   git clone <你的仓库地址>
   cd cloudsub
   ```

2. 按需编辑 `docker-compose.yml` 中的环境变量（也可保持默认，启动后直接在网页端设置）：
   ```yaml
   services:
     cloudsub:
       build: .
       container_name: cloudsub
       restart: unless-stopped
       ports:
         - "3000:3000"
       volumes:
         - ./data:/data
         - /your/media/path:/media
       environment:
         - TZ=Asia/Shanghai
         - PORT=3000
         - CLOUDSUB_DATA=/data
         - CLOUDSUB_CLEAN_START=true
         # 如需公网暴露 Web 界面，建议设置登录密码
         # - CLOUDSUB_WEB_PASSWORD=your_strong_password
         # STRM 播放回源地址（填 Emby 可访问到的本服务地址）
         # - CLOUDSUB_STRM_BASE_URL=http://192.168.1.10:3000
   ```

3. 构建并启动容器：
   ```bash
   docker compose up -d --build
   ```

4. 浏览器访问 `http://<服务器IP>:3000` 即可进入管理界面。
   - 持久化数据（SQLite 数据库、STRM 目录等）均保存在宿主机的 `./data` 目录下。
   - 若使用 STRM 播放，将宿主机 `./data/strm` 挂载到 Emby 容器媒体库路径即可。
   - 容器内置健康检查探针：`GET /api/health`。

---

### 方式二：Node.js 本地运行

> 需要 **Node.js >= 22.14**（用于内置 `node:sqlite` 模块）。

```bash
# 1. 安装依赖
npm ci

# 2. 复制环境变量模板并按需修改
cp .env.example .env

# 3. 生产模式构建并启动
npm run build
npm start

# 或开发模式启动（默认监听 3000 端口）
npm run dev
```

---

## 环境变量说明

所有业务集成参数均支持在 **Web 界面「系统设置」中配置并持久化到 SQLite**，以下环境变量可用于首次初始化或容器编排注入：

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `3000` | 服务监听端口 |
| `CLOUDSUB_DATA` | `./data` | 数据持久化根目录（Docker 默认 `/data`） |
| `CLOUDSUB_DB` | `<DATA>/cloudsub.db` | SQLite 数据库文件路径 |
| `CLOUDSUB_CLEAN_START` | `false` | 设为 `true` 时首次启动使用空白库（Docker 默认 `true`） |
| `CLOUDSUB_WEB_PASSWORD` | 空 | 可选 Web 管理登录密码，留空则不启用登录页 |
| `CLOUDSUB_EMBY_PASSWORD` | 空 | 内置 Emby 服务的初始密码 |
| `TMDB_API_KEY` | 空 | TMDB API Key（用于元数据、海报、分季集数与连载状态） |
| `TMDB_BASE` | `https://api.themoviedb.org/3` | TMDB 接口地址（支持自建反代） |
| `TMDB_IMAGE_BASE` | `https://image.tmdb.org` | TMDB 图片 CDN |
| `TMDB_PROXY` | 空 | TMDB 请求走的 HTTP 代理 |
| `PANSOU_URL` | 空 | PanSou 检索服务地址（支持内网/Docker 地址） |
| `EMBY_URL` | 空 | Emby 服务器地址（如 `http://emby:8096`） |
| `EMBY_API_KEY` | 空 | Emby API Key |
| `EMBY_PROXY_PORT` / `STRM_PORT` | `8095` | Emby 302 反代监听端口 |
| `CLOUDSUB_STRM_DIR` | `<DATA>/strm` | 本地 `.strm` 文件输出目录 |
| `CLOUDSUB_STRM_BASE_URL` | `http://127.0.0.1:3000` | 写入 `.strm` 的 302 播放回源基地址 |
| `CLOUDSUB_STRM_SECRET` | 自动生成 | STRM 签名密钥（留空会自动生成并持久化到 SQLite） |
| `LLM_BASE` | `https://api.deepseek.com/v1` | OpenAI 兼容大模型地址（可选，支持 DeepSeek / Ollama / vLLM） |
| `LLM_MODEL` | `qwen3.5-9b` | 模型名称 |
| `LLM_API_KEY` | 空 | 模型 API Key |
| `WECOM_CORPID` | 空 | 企业微信 CorpID（可选，用于推送与日报） |
| `WECOM_SECRET` | 空 | 企业微信应用 Secret |
| `WECOM_AGENTID` | 空 | 企业微信应用 AgentID |
| `WECOM_TOUSER` | `@all` | 推送接收人 |
| `WECOM_PROXY` | `https://qyapi.weixin.qq.com` | 企业微信 API 反代地址 |
| `WECOM_STYLE` | `textcard` | 消息样式：`news` / `mpnews` / `textcard` / `text` |
| `APP_URL` | 空 | 对外访问地址，用于消息中的跳转链接 |
| `CLOUDSUB_EXT_TOKENS` | 空 | 对外 API Token 列表，逗号分隔（默认留空禁用外部 API） |

完整的 87 项运行时配置键说明见 [WIKI.md](./WIKI.md#4-配置项参考)。

---

## 首次使用配置流程

1. **绑定网盘**：进入「系统设置 → 115 / 阿里云盘」，通过扫码或粘贴 Cookie/RefreshToken 登录，并选择 115 的暂存目录与媒体库根目录。
2. **配置上游服务**：填入 TMDB API Key、PanSou 地址、Emby 地址与 Key（可选配置企业微信与大模型）。
3. **一键连通性诊断**：在设置页点击「一键诊断」，确认 7 项依赖连通状态与延迟均正常。
4. **添加追剧订阅**：在「订阅管理」或「探索发现」搜索片名添加订阅；也可以在订阅卡片上手动投喂分享链接，或使用「规则调试」实时验证文件名识别效果。

---

## 内置定时任务一览（共 11 项）

| 任务标识 | 名称 | 默认间隔 | 说明 |
| :--- | :--- | :--- | :--- |
| `staging_auto` | 中转暂存自动整理 | 每 10 分钟 | 扫描 115 接收目录，识别并归档视频 |
| `instant_cleanup` | 即时点播临时清理 | 每 15 分钟 | 清理过期临时 STRM 与暂存文件 |
| `watchdog` | 总巡检 | 每 30 分钟 | 轮询活跃订阅（含完结长周期洗版队列），自动检索并转存归档 |
| `emby_sync` | Emby 媒体库定时读取 | 每 30 分钟 | 同步 Emby 已有剧集、集数进度与画质规格，驱动去重与洗版 |
| `skipwatch` | 缺集/卡单巡检 | 每 60 分钟 | 动态巡检长期缺失、疑似异常或卡单的订阅资源 |
| `clean_empty` | 空目录与暂存清理 | 每 60 分钟 | 清理 115 空文件夹、过期暂存目录及阿里云盘临时中转文件 |
| `strm_sync` | STRM 全量对账同步 | 每 6 小时 | 全量核对 115 媒体库与本地 STRM/外挂字幕，清理孤立条目 |
| `cloud_scan` | 115 云端片库直连索引 | 每 6 小时 | 扫描 115 云端片库并低频补刮元数据 |
| `ai` | AI 辅助审核 | 每 180 分钟 | 调用 OpenAI 兼容模型辅助研判待确认队列 |
| `checkin_115` | 115 每日签到 | 每日 08:30 | 维护 115 登录态与日常签到 |
| `daily` | 每日战报推送 | 每日 09:00 | 通过企业微信汇总当日入库、追更与异常情况 |

所有任务受 `jobs_enable` 总开关控制，间隔可在「系统设置」调整。

---

## 外部 API v1（可选）

对外接口路径为 `/api/ext/*`，**默认关闭**（未配置 Token 时全部返回 `401`）。可在「系统设置」中一键生成或清空 Token，也可通过 `CLOUDSUB_EXT_TOKENS` 注入：

- **鉴权方式**：请求头携带 `X-CloudSub-Token: <token>`（或查询参数 `?token=<token>`）。
- **权限分级**：
  - `ro_` 前缀：只读权限，仅可访问 `GET` 接口（调用写接口返回 `403`）；
  - `cs_` 前缀：读写权限，可调用投喂转存等写操作。

常用接口：
- `GET /api/health` — 容器/探针免鉴权健康检查
- `GET /api/ext/health` — 外部接口状态与库统计
- `GET /api/ext/subscriptions` — 获取订阅列表
- `GET /api/ext/pending` — 获取待确认队列
- `GET /api/ext/rankings` — 获取热门榜单
- `GET /api/ext/search` — 搜索影视资源
- `POST /api/ext/transfer` — 提交分享链接执行转存（需读写 Token）

---

## 已知边界

以下是设计约束或上游服务限制，非缺陷：

### 网页播放的编解码限制

浏览器（Chrome / Edge）**无法解码 MKV 容器内的 HEVC / DTS / TrueHD 音视频轨**。

| 片源类型 | 网页播放 | 建议 |
| :--- | :--- | :--- |
| 1080P H.264 + AAC | ✅ 可播 | 网页直接看 |
| 4K WEB-DL H.265 | ⚠️ 视浏览器 | 优先本地播放器 |
| 4K REMUX / 杜比视界 / DTS-HD | ❌ 不可播 | **必须用 Infuse / IINA / PotPlayer / VLC** |

### 115 转码状态

115 的播放接口（`/files/video`）只为**部分文件**生成网页转码流：

| `file_status` | 含义 |
| :--- | :--- |
| `1` | 已生成在线播放流 |
| `0` | 未生成（高码率原盘常见），接口返回 `video_url: null` |

`file_status = 0` 时任何网页播放器都无解，**正确做法是走「本地播放器原画」**——那是 302 直连 115 CDN，速度更好。

### 其他约束

| 项 | 说明 |
| :--- | :--- |
| 网盘类型 | 仅 115 / 阿里云盘，无驱动抽象层 |
| 资源源 | 仅 PanSou，无 BT / PT / RSS 接入 |
| 媒体服务器 | 仅 Emby |
| 通知渠道 | 仅企业微信 |
| 挂载能力 | 无 WebDAV / FUSE / rclone |
| 多账号 | 仅支持单 115 账号 |

---

## 注意事项与安全建议

- 公网或反向代理部署时，强烈建议设置 `CLOUDSUB_WEB_PASSWORD` 并配合 HTTPS 使用。
- 备份导出接口（`GET /api/system/backup`）会自动剥离所有 Cookie、API Key 与密钥，并强制关闭 `strm_delete_cloud_on_missing` 危险开关，可安全用于配置迁移。
- **`CLOUDSUB_STRM_SECRET` 一旦设置请勿随意更改**：变更会导致所有已生成的 `.strm` 签名失效（播放返回 403）。
- `CLOUDSUB_STRM_BASE_URL` 必须是 **Emby 容器/主机能访问到**的地址；填 `127.0.0.1` 在容器化部署下会导致播放失败。
- 仅用于个人合法影视资源整理与家庭局域网媒体库管理，请遵守相关法律法规及各网盘服务条款。

---

## AI 生成声明

本项目**全部代码、文档与配置由 AI（Google Gemini）生成**，无人工编写。详见 [AI-DISCLOSURE.md](./AI-DISCLOSURE.md)。

使用者需自行评估代码质量、安全性与合规性，作者不对因使用本项目产生的任何后果承担责任。

---

## 许可证

本项目采用 **GNU Affero General Public License v3.0（AGPL-3.0）** 授权，详见 [LICENSE](./LICENSE)。

```
CloudSub - 云影订阅
Copyright (C) 2026  saltedfishjun

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published
by the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
```

> **AGPL-3.0 的关键义务**：如果你修改了本项目并通过网络向他人提供服务（例如部署成 SaaS 供他人访问），你必须以同样的 AGPL-3.0 许可证公开你修改后的完整源代码。

---

## 文档

- [WIKI.md](./WIKI.md) — 部署架构、完整配置参考、功能手册与排错 FAQ
- [AI-DISCLOSURE.md](./AI-DISCLOSURE.md) — AI 生成声明与使用须知
