---
name: corefeed-market
description: 使用 /gemini-tradingagents 的 brief 技能每日采集全球六大跨资产与中国 A 股创业板/全行业板块实盘数据、检索核验全球与 A 股当日宏观催化与下周日历、撰写深度解读并同步发布至 CoreFeed「全球金融交易市场概况」大类、GitHub ag-snapshot 分支（market.json）及可选聚核电台市场播报频道。当用户要求更新、生成或发布 CoreFeed 每日金融市场概况时触发（或输入 /corefeed-market）。
---

# CoreFeed 每日《全球金融交易市场概况》采编与发布工作流 (`/corefeed-market`)

本技能将 `/gemini-tradingagents` 的 **全球跨资产与 A 股全板块市场综述 (`brief`)** 接入 CoreFeed 独立分域 `market.json`，在不触碰 `news.json` / `pulse.json` 与新闻冷却窗口的前提下，每日产出结构化跨资产矩阵、A 股创业板与全行业轮动透视、大模型宏观催化解读，并可选同步更新「聚核电台 · 全球市场速览」双主播语音播报。

> **铁律**：严禁编造任何行情价格、涨跌幅、成交额、资金流向或宏观日历数据（TradingAgents Law #1），所有量化数字必须严格来自 `engine.py brief-data` 输出或可核验的 `search_web` 来源；全篇仅限投研参考，不构成投资建议。

---

## 执行步骤（严格按序执行）

### Step 1：并发采集全球六大市场 + 中国 A 股创业板与全行业实盘数据 (`brief-data`)

在 `C:\Users\alan\Documents\antigravity\交易` 目录下（或通过 `--out` 指定报告目录）执行零依赖 Python 实盘采集引擎：

```powershell
python "C:\Users\alan\.gemini\config\skills\gemini-tradingagents\scripts\engine.py" brief-data `
  --days 280 `
  --mandate "C:\Users\alan\Documents\antigravity\交易\mandate.env" `
  --out "C:\Users\alan\Documents\antigravity\交易\reports"
```

- 采集默认监控的 27 个全球跨资产基准（美股含费城半导体 `^SOX` 与 `^VIX`、中国 A 股含上证/沪深300/创业板指/科创50/中证500/中证1000/恒指/中概互联、欧洲 DAX/FTSE、美债10Y与美元外汇、黄金/白银/原油/铜、BTC/ETH/SOL；可在 `mandate.env` 中通过 `GD_BRIEF_WATCHLIST` 追加自选观察池）。
- 同步采集东方财富 A 股全市场成交与广度、创业板成交额前十权重股、一级行业领涨/领跌、主力资金净流入/流出、20 日中期主线与热门概念 Top 12，输出 `global-brief-latest.json`。

---

### Step 2：核验当日全球宏观主线、A 股催化与未来一周日历

审阅 `brief-data` 返回的风险偏好雷达评分、跨资产背离与行业领涨/领跌结果，并行调用 `search_web` 核实：
1. **全球跨资产主线（近 48–72 小时）**：美股与半导体 (`^SOX`) 异动原因、美联储利率/美债收益率与美元走势驱动、欧洲/贵金属/原油/加密核心催化；
2. **中国 A 股、创业板与行业轮动催化**：当日放量/缩量背景、重要政策或产业规划催化、主攻行业与资金撤离防御板块的风格切换逻辑及次日节奏提醒；
3. **未来一周高能宏微观日历**：按日期列明中国与全球核心经济数据（PMI、非农、CPI、央行议息）及重磅财报节点。

将核验后的中文深度解读按 `### 1. ...` / `### 2. ...` / `### 3. ...` 三段结构写入临时 Markdown 文件 `<scratch>/market_commentary.md`。

---

### Step 3：渲染归档 Markdown、离线 HTML 与结构化带解读 JSON (`brief-render`)

```powershell
python "C:\Users\alan\.gemini\config\skills\gemini-tradingagents\scripts\engine.py" brief-render `
  --data "C:\Users\alan\Documents\antigravity\交易\reports\global-brief-latest.json" `
  --commentary "<scratch>/market_commentary.md" `
  --out "C:\Users\alan\Documents\antigravity\交易\reports"
```

- 除输出 `Global-Brief-<STAMP>.md` 与单文件离线 HTML 看板 `Global-Brief-<STAMP>.html` 外，同步自动产出嵌入了完整 `commentary` 与 `headline` 的结构化归档 `Global-Brief-<STAMP>.json` 与 `global-brief-rendered-latest.json`。

---

### Step 4：本地落盘至 CoreFeed 并按需合成双主播市场播报

1. 先执行本地落盘（不提前推远端，便于后续音频合成读取最新 `data/market_brief.json`）：

```powershell
node scripts/ag-sync-market.js --local-only --no-github
```

2. （可选）若需要更新顶栏「聚核电台 · 全球市场速览」第 3 频道语音播报（`briefing-market.mp3`，由林远 + Serena 双主播播报，并在结束后自动验证 `0.0 CU/hr` 退机）：
   - 先预览口播文稿（零 GPU 消耗）：
     ```powershell
     node scripts/ag-tts.js --mode=market --dry-run-script
     ```
   - 确认无误后在单次 Colab L4 上合成：
     ```powershell
     npm run ag:tts:market
     ```

---

### Step 5：发布至 GitHub `ag-snapshot` 独立分域并热推本地服务端

```powershell
npm run ag:market
```

- `scripts/ag-sync-market.js` 会保留最近 **14 期**每日市场概况历史，在不修改 `news.json`、`pulse.json` 与要闻 `publishedAt` 的前提下，通过 Git Plumbing + `--force-with-lease` 将独立 `market.json`（及更新后的 `manifest.json`、可选 `briefing-market.mp3`）推送至 `ag-snapshot` 分支；若本地 CoreFeed 服务在线，还会同步调用 `POST /api/agent/publish-market` 实时刷新前端页面。
- （可选）执行 `node scripts/ag-feishu-push.js --mode=market --allow-failure` 将本期「全球市场速览」交互卡片与可播放语音附件推送至个人飞书（需在 `.env` 配置飞书自建应用或 Webhook）。

---

### Step 6：向用户交付简洁总结

向用户呈现精炼结论：
- **全球风险偏好雷达**：状态与综合分（`-100..+100`）及核心跨资产背离；
- **关键市场速览**：美股/SOX、A 股两市成交与创业板、领涨/领跌一级行业、美债/黄金/BTC 核心变化；
- **交付与同步状态**：CoreFeed 期次键（`daily:YYYY-MM-DD`）、本地/远端同步状态以及 TradingAgents 原始 Markdown / HTML 报告路径；提示可直接点名候选池中的任意标的进入 `/gemini-tradingagents` 五阶段波段裁决。
