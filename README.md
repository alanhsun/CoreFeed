<div align="center">
  <img src="public/images/logo.png" alt="CoreFeed Logo" width="88" height="88" />
  <h1>CoreFeed · 聚核</h1>
  <p><strong>全球权威外媒深度聚合 · Antigravity 内置大模型全流程精编 · 自托管双语阅读器</strong></p>
</div>

---

## 简介

**CoreFeed（聚核）** 是一款采用「**本机 Antigravity 大模型采编 + GitHub 快照分支中转 + 软路由轻量阅读**」架构的全球要闻阅读系统：

- **纯网络原始搬运 (`ag:harvest`)**：并发拉取内置 **56 家国际权威多语种媒体**（涵盖英/日/韩/德/西原版：Reuters、AP、Bloomberg、FT、WSJ、NYT、BBC、The Economist、EUobserver、Handelsblatt、SCMP、财新国际、Focus Taiwan、CNA、NHK、朝日新闻、韩联社、韩国经济新闻、The Diplomat、Nature、Rest of World、OilPrice、Defense One、Jerusalem Post、Africanews、EL PAÍS América 等），采用「单源保底 + 单源上限 + 全局时间回填」分层采样（默认候选池 110 条），支持官方主/备 RSS、Google News 区域代理与 Jina Reader 多级降级抓取，提取原网页外文文本与高清配图 URL。
- **100% Antigravity 内置大模型执笔 (`/corefeed-editor`)**：**无需配置任何外部 `AI_API_KEY`，不使用任何免费机器翻译或规则拼接模板**。选稿裁剪、跨源同题合并、正文去噪提取、全文逐段中文精译、精编标题、百字导语、三条核心看点及当日《全球要闻深度综述》全部由本机 Antigravity 客户端内置大模型直接完成。
- **GitHub 孤儿分支分域增量中转 (`ag:publish`)**：通过 Git Plumbing 底层命令将精编分域快照推送至独立孤儿分支 `ag-snapshot`（`manifest.json` + `news.json` + `pulse.json` + `market.json` + `audio.json` + `briefing-*.mp3`），不触碰 `main` 分支工作区与提交历史；内网软路由无需公网 IP 或任何密钥，即可基于 ~600B `manifest.json` + 持久化 ETag 实现定时（`08:00 / 12:30 / 19:30`）、每 60 分钟或网页端一键分域增量拉取与 SHA-256 完整性核验。
- **Swiss Editorial 沉浸阅读与双主播电台播报**：全量静态资源本地自托管（零外部 CDN 依赖）+ Top-3 焦点轮播 + 12 栏 Bento 网格 SSR 首屏直出与 Gzip 压缩，内置外媒图片防盗链缓存代理（`/api/image-proxy`）、离线秒开的全文双语原文对照阅读器、欧美社媒热议与全球金融交易市场概况大类，以及基于 `Qwen3-TTS-12Hz-1.7B`（`林远` 定制新闻男主播深度评论 + `Serena` 要闻精播）生成的三频道章节式网页语音播放器（支持 HTTP Range 拖拽、倍速、MediaSession 锁屏控制与逐字播报稿）。

---

## 快速使用指南

### 1. 本机 Antigravity 客户端（采编与发布端）

在本机用 Antigravity 打开本项目仓库后，只需在对话框输入斜杠命令：

```text
/corefeed-editor
```

（或直接发送「更新并发布今日新闻」），Antigravity 客户端内置大模型即会自动执行：
1. `npm run ag:harvest` — 拉取 56 家权威多语种外媒最新原始素材与编号段落至 `data/ag_candidates.json`；
2. **内置大模型全流程精编** — 完成选稿裁剪、跨源事件合并、`keepParagraphs` 段号提纯、全文中文精译、标题/导语/要点精编与《全球要闻深度综述》，生成 `data/ag_compiled.json`；
3. `npm run ag:publish` — 严格校验全中文精编契约并推送 Schema v3.0 分域快照至 GitHub `ag-snapshot` 分支。

### 2. 软路由 / Linux Docker 服务端（只读同步与阅读端）

支持通过 SSH 一键部署至 OpenWrt / iStoreOS / Debian / Ubuntu 等 Docker 环境（将 `<YOUR_SERVER_IP>` 替换为实际 IP）：

```bash
ssh root@<YOUR_SERVER_IP> "wget -qO /tmp/deploy-router.sh https://raw.githubusercontent.com/alanhsun/CoreFeed/main/deploy-router.sh && sh /tmp/deploy-router.sh --rebuild && rm -f /tmp/deploy-router.sh"
```

首次部署后，日常代码秒级热更新仅需执行：

```bash
ssh root@<YOUR_SERVER_IP> "sh /opt/corefeed/deploy-router.sh"
```

### 3. 核心数据与语音接口

| 端点 / 分域快照 | 说明 |
| :--- | :--- |
| `GET /api/news` / `GET /api/summary` | 全球要闻多维筛选流与当日《全球要闻深度综述》 |
| `GET /api/pulse` / `GET /api/market` | 欧美社媒热议与全球金融交易市场概况（支持 `?key=` 按期次拉取历史全量） |
| `GET /api/audio` / `GET /api/audio/:track` | 双主播语音播报元数据清单及支持 HTTP `Range` (`206 Partial Content`) 进度拖拽的 `news` / `pulse` / `market` 音频流 |
| `ag-snapshot/{manifest,news,pulse,market,audio}.json` / `briefing-*.mp3` | Schema v3.0 分域快照清单与双主播 MP3 音频 Blob，供软路由按域增量同步与 SHA-256 校验 |

---

## 常用命令

| 命令 | 说明 |
| :--- | :--- |
| `/corefeed-editor` | 在 Antigravity 客户端内触发内置大模型全流程选稿、精译、综述撰写、双主播语音合成与快照发布 |
| `/corefeed-market` | 基于 `/gemini-tradingagents` 每日采集并发布「全球金融交易市场概况」分域快照 (`market.json`) |
| `npm run ag:harvest` | 纯网络拉取 56 家全球多语种外媒原始 RSS、网页文本与配图 URL（输出 `data/ag_candidates.json`） |
| `npm run ag:validate` | 只读聚合校验 `data/ag_compiled.json`（支持 `--strict` 将字数/篇数/枚举/段落告警升级为阻断门禁） |
| `npm run ag:market` | 同步本机 `全球金融交易市场概况` 报告至 CoreFeed 与 GitHub `ag-snapshot` 分支 |
| `npm run ag:tts:news` | 调用 Google Colab `Qwen3-TTS 1.7B` 为最新全球要闻合成 `林远 + Serena` 双主播播音并自动退机 |
| `npm run ag:tts:pulse` | 调用 Google Colab `Qwen3-TTS 1.7B` 为最新欧美社媒热议合成双主播早班车播音并自动退机 |
| `npm run ag:tts:market` | 调用 Google Colab `Qwen3-TTS 1.7B` 为最新全球金融市场概况合成双主播速览播音并自动退机 |
| `npm run ag:feishu` | 将已生成的双主播语音播报（交互卡片 + 原生 Opus 语音/MP3 附件）推送至个人飞书（支持 `--dry-run` 预演） |
| `npm run ag:publish` | 校验 `data/ag_compiled.json` 大模型精编产物并连同播音文件发布至 GitHub `ag-snapshot` 分支 |
| `npm start` | 启动 CoreFeed Web 阅读服务端（默认端口 `3120`） |
| `npm test` | 运行全量端到端自动化测试套件 |

---

## 核心配置 (`.env`)

完整配置项参见 [`.env.example`](.env.example)，常用参数如下：

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `3120` | Web 阅读服务监听端口 |
| `GITHUB_SYNC_ENABLED` | `true` | 服务端是否自动从 GitHub `ag-snapshot` 分支同步最新精编快照 |
| `GITHUB_SNAPSHOT_URL` | `https://raw.githubusercontent.com/alanhsun/CoreFeed/ag-snapshot/manifest.json` | 远程分域快照清单 Raw 地址（支持分域增量同步与 SHA-256 核验） |
| `UPDATE_TIMES` | `08:00,12:30,19:30` | 软路由服务端每日自动同步快照时间点（`Asia/Shanghai`） |
| `PUBLISH_SECRET` | 空 | 跨节点直推 `/api/agent/publish` 接口鉴权密钥（可选） |
| `ALLOW_INSECURE_TLS` | `false` | 默认开启严格 HTTPS 证书校验；仅在代理 MITM / 自签证书环境下设为 `true` 放行 |

---

## 目录结构

```text
CoreFeed/
├── .agents/skills/                 # Antigravity 内置大模型采编技能 (/corefeed-editor, /corefeed-market)
├── config/                         # 全局动态配置与 56 家国际权威多语种信源矩阵
├── middleware/                     # 全局异常处理与生产环境速率限制
├── public/                         # 品牌图标、Swiss Editorial 样式表与前端交互控制器
├── routes/                         # RESTful API、分域快照同步、音频流与图片防盗链代理
├── scripts/                        # 原始采集 (ag-harvest)、分域发布 (ag-publish/ag-sync-*) 与 TTS 合成
├── services/                       # 多源网络抓取工具集、社媒/市场聚合与内存状态管理
├── tests/                          # 采编发布流水线、分域快照、安全加固与软路由部署脚本测试
├── utils/                          # GitHub 快照同步、编辑部排版格式化与定时轮询器
├── views/                          # 响应式新闻阅读器 SSR 模板 (index.ejs)
├── deploy-router.sh                # 软路由 / Linux Docker 一键部署与秒级热更新脚本
└── server.js                       # Express + Socket.IO 主服务入口
```
