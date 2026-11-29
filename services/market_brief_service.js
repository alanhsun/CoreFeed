/**
 * 聚核 CoreFeed v3.0 — 全球金融交易市场概况 (Global Financial Market Brief) 聚合与标准化服务
 *
 * 核心职责：
 *   1. 标准化 `/gemini-tradingagents` `brief` 产出的每日全球跨资产 + A 股创业板/全行业板块结构化 JSON 与宏观催化解读；
 *   2. 在采编端自动扫描本机 `交易/reports/` 目录（兼容新版带 commentary 的 `Global-Brief-*.json` 及旧版 `global-brief-*.json` + `Global-Brief-*.md` 自动配对），
 *      与 `CoreFeed/data/market_brief.json` 合并去重，保留最近 14 期每日历史；
 *   3. 在自托管服务端（软路由 / Docker）零外部目录依赖地从 `data/market_brief.json` 与 `ag-snapshot/market.json` 读写展示。
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const logger = require('../utils/logger');
const { readJsonFile, writeJsonFile } = require('../utils/helpers');

const DEFAULT_MAX_ISSUES = 14;
const CANDLESTICK_SYMBOLS = new Set(['399006.SZ']);

function getDefaultExternalMarketDir() {
    if (process.env.MARKET_BRIEF_WORKSPACE && String(process.env.MARKET_BRIEF_WORKSPACE).trim()) {
        return path.resolve(String(process.env.MARKET_BRIEF_WORKSPACE).trim());
    }
    if (config.marketBrief?.workspaceDir) {
        return path.resolve(config.marketBrief.workspaceDir);
    }
    const home = process.env.USERPROFILE || process.env.HOME || '';
    if (home) {
        const winDefault = path.join(home, 'Documents', 'antigravity', '交易');
        if (fs.existsSync(winDefault)) {
            return winDefault;
        }
    }
    return null;
}

function safeNum(val, fallback = null) {
    if (val === null || val === undefined || val === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
}

function roundNum(val, digits = 4) {
    const n = safeNum(val, null);
    if (n === null) return null;
    const factor = Math.pow(10, digits);
    return Math.round(n * factor) / factor;
}

function parseGeneratedIso(raw) {
    const direct = String(raw?.generated_at || raw?.generatedAt || '').trim();
    if (direct) {
        const dt = new Date(direct);
        if (!isNaN(dt.getTime())) {
            return dt.toISOString();
        }
    }
    const genStr = String(raw?.generated || '').trim();
    // Matches "2026-11-29 13:31 UTC"
    const utcMatch = genStr.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?\s*UTC$/i);
    if (utcMatch) {
        const isoCandidate = `${utcMatch[1]}T${utcMatch[2]}:${utcMatch[3] || '00'}Z`;
        const dt = new Date(isoCandidate);
        if (!isNaN(dt.getTime())) {
            return dt.toISOString();
        }
    }
    const dateStr = String(raw?.date || raw?.local_date || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        return `${dateStr}T00:00:00.000Z`;
    }
    return new Date().toISOString();
}

/**
 * 从 `Global-Brief-*.md` 正文中提取第二章「全球宏观主线、催化解读与下周日历」原始 Markdown
 */
function extractCommentaryFromBriefMarkdown(mdText) {
    if (!mdText || typeof mdText !== 'string') return '';
    const text = mdText.replace(/\r\n/g, '\n');
    const sec2Match = text.match(/(?:^|\n)##\s+(?:二[、.\s]+|2[、.\s]+)?(?:全球宏观主线[^\n]*)\n+([\s\S]*?)(?=\n+---\s*\n+##\s+|\n+##\s+|$)/);
    if (sec2Match && sec2Match[1]) {
        return sec2Match[1].trim();
    }
    return '';
}

function deriveHeadline(raw, commentary, radar, dateStr) {
    const explicit = String(raw?.headline || '').trim();
    if (explicit) return explicit;
    if (commentary) {
        for (const rawLine of commentary.split('\n')) {
            const line = rawLine.trim();
            const m = line.match(/^#{2,4}\s+(?:\d+[.\u3001]\s*)?(.+)$/);
            if (m && m[1]) {
                return m[1].trim().slice(0, 96);
            }
        }
    }
    const label = radar?.label || '全球金融交易市场概况';
    const score = safeNum(radar?.score, null);
    const scoreTxt = score !== null ? `（综合分 ${score >= 0 ? '+' : ''}${score.toFixed(1)}）` : '';
    return `${dateStr} ${label}${scoreTxt}`.trim();
}

function normalizeAssetItem(a) {
    if (!a || typeof a !== 'object') return null;
    const symbol = String(a.symbol || '').trim();
    if (!symbol) return null;
    const status = String(a.status || 'ok').trim().toLowerCase();
    const spark = Array.isArray(a.spark)
        ? a.spark.map(v => roundNum(v, 4)).filter(v => v !== null).slice(-25)
        : [];

    let bars90 = [];
    if (CANDLESTICK_SYMBOLS.has(symbol) && Array.isArray(a.bars_90)) {
        bars90 = a.bars_90
            .slice(-90)
            .map((b) => {
                if (!Array.isArray(b) || b.length < 5) return null;
                const d = String(b[0] || '').trim();
                const o = roundNum(b[1], 2);
                const h = roundNum(b[2], 2);
                const l = roundNum(b[3], 2);
                const c = roundNum(b[4], 2);
                const v = roundNum(b[5] ?? 0, 0);
                if (!d || o === null || h === null || l === null || c === null) return null;
                return [d, o, h, l, c, v ?? 0];
            })
            .filter(Boolean);
    }

    return {
        group: String(a.group || 'other').trim(),
        group_zh: String(a.group_zh || '其他市场').trim(),
        symbol,
        label: String(a.label || symbol).trim(),
        inverse_risk: Boolean(a.inverse_risk),
        status,
        date: String(a.date || '').trim(),
        currency: String(a.currency || '').trim(),
        close: roundNum(a.close, 4),
        chg_1d: roundNum(a.chg_1d, 6),
        chg_5d: roundNum(a.chg_5d, 6),
        chg_20d: roundNum(a.chg_20d, 6),
        chg_60d: roundNum(a.chg_60d, 6),
        rsi14: roundNum(a.rsi14, 2),
        pos_52w_pct: roundNum(a.pos_52w_pct, 1),
        dd_from_52w_high_pct: roundNum(a.dd_from_52w_high_pct, 2),
        trend: String(a.trend || '数据不足').trim(),
        spark,
        ...(bars90.length > 0 ? { bars_90: bars90 } : {})
    };
}

function normalizeBoardRow(r) {
    if (!r || typeof r !== 'object') return null;
    const name = String(r.name || '').trim();
    if (!name) return null;
    return {
        code: String(r.code || '').trim(),
        name,
        price: roundNum(r.price, 2),
        chg_1d_pct: roundNum(r.chg_1d_pct, 2),
        chg_5d_pct: roundNum(r.chg_5d_pct, 2),
        chg_20d_pct: roundNum(r.chg_20d_pct, 2),
        turnover_yi: roundNum(r.turnover_yi, 2) ?? 0,
        turnover_rate: roundNum(r.turnover_rate, 2),
        net_inflow_yi: roundNum(r.net_inflow_yi, 2) ?? 0,
        up_count: parseInt(r.up_count, 10) || 0,
        down_count: parseInt(r.down_count, 10) || 0,
        leader_name: String(r.leader_name || '').trim(),
        leader_code: String(r.leader_code || '').trim(),
        leader_chg_pct: roundNum(r.leader_chg_pct, 2)
    };
}

function normalizeChiNextStockRow(r) {
    if (!r || typeof r !== 'object') return null;
    const name = String(r.name || '').trim();
    if (!name) return null;
    return {
        code: String(r.code || '').trim(),
        name,
        price: roundNum(r.price, 2),
        chg_1d_pct: roundNum(r.chg_1d_pct, 2),
        chg_5d_pct: roundNum(r.chg_5d_pct, 2),
        chg_20d_pct: roundNum(r.chg_20d_pct, 2),
        turnover_yi: roundNum(r.turnover_yi, 2) ?? 0,
        turnover_rate: roundNum(r.turnover_rate, 2),
        net_inflow_yi: roundNum(r.net_inflow_yi, 2) ?? 0
    };
}

function normalizeAshare(rawAshare) {
    const a = (rawAshare && typeof rawAshare === 'object') ? rawAshare : {};
    const ms = (a.market_summary && typeof a.market_summary === 'object') ? a.market_summary : {};
    const cyb = (a.chinext && typeof a.chinext === 'object') ? a.chinext : {};

    const indicesSnapshot = Array.isArray(a.indices_snapshot)
        ? a.indices_snapshot
            .filter(r => r && typeof r === 'object' && r.name)
            .map(r => ({
                code: String(r.code || '').trim(),
                name: String(r.name || '').trim(),
                close: roundNum(r.close, 2),
                chg_1d_pct: roundNum(r.chg_1d_pct, 2),
                chg_pts: roundNum(r.chg_pts, 2),
                turnover_yi: roundNum(r.turnover_yi, 2) ?? 0,
                up: parseInt(r.up, 10) || 0,
                down: parseInt(r.down, 10) || 0,
                flat: parseInt(r.flat, 10) || 0
            }))
        : [];

    const normBoards = (list, limit = 12) => Array.isArray(list)
        ? list.map(normalizeBoardRow).filter(Boolean).slice(0, limit)
        : [];

    const normStocks = (list, limit = 10) => Array.isArray(list)
        ? list.map(normalizeChiNextStockRow).filter(Boolean).slice(0, limit)
        : [];

    return {
        as_of: a.as_of ? String(a.as_of).trim() : null,
        industries_primary_count: parseInt(a.industries_primary_count, 10) || 0,
        industries_total_count: parseInt(a.industries_total_count, 10) || 0,
        market_summary: {
            hs_turnover_yi: roundNum(ms.hs_turnover_yi, 2) ?? 0,
            all_turnover_yi: roundNum(ms.all_turnover_yi, 2) ?? 0,
            chinext_turnover_yi: roundNum(ms.chinext_turnover_yi, 2) ?? 0,
            chinext_turnover_share_pct: roundNum(ms.chinext_turnover_share_pct, 1) ?? 0,
            star50_turnover_yi: roundNum(ms.star50_turnover_yi, 2),
            total_up: parseInt(ms.total_up, 10) || 0,
            total_down: parseInt(ms.total_down, 10) || 0,
            up_ratio_pct: roundNum(ms.up_ratio_pct, 1) ?? 0,
            chinext_up: parseInt(ms.chinext_up, 10) || 0,
            chinext_down: parseInt(ms.chinext_down, 10) || 0,
            chinext_vs_csi300_spread_pct: roundNum(ms.chinext_vs_csi300_spread_pct, 2),
            csi1000_vs_csi300_spread_pct: roundNum(ms.csi1000_vs_csi300_spread_pct, 2)
        },
        indices_snapshot: indicesSnapshot,
        chinext: {
            total_stocks: parseInt(cyb.total_stocks, 10) || 0,
            top_turnover: normStocks(cyb.top_turnover, 10),
            top_gainers: normStocks(cyb.top_gainers, 8),
            top_inflow: normStocks(cyb.top_inflow, 8)
        },
        industries_primary_top: normBoards(a.industries_primary_top, 12),
        industries_primary_bottom: normBoards(a.industries_primary_bottom, 8),
        industries_sub_top: normBoards(a.industries_sub_top, 10),
        industries_inflow_top: normBoards(a.industries_inflow_top, 10),
        industries_outflow_top: normBoards(a.industries_outflow_top, 8),
        industries_20d_top: normBoards(a.industries_20d_top, 10),
        concepts_top: normBoards(a.concepts_top, 12)
    };
}

function normalizeRadar(rawRadar) {
    const r = (rawRadar && typeof rawRadar === 'object') ? rawRadar : {};
    const score = roundNum(r.score, 1) ?? 0;
    const tone = ['go', 'cut', 'nogo'].includes(r.tone)
        ? r.tone
        : (score >= 25 ? 'go' : (score <= -25 ? 'nogo' : 'cut'));
    const label = String(
        r.label ||
        (tone === 'go' ? 'RISK-ON（风险偏好扩张）' : (tone === 'nogo' ? 'RISK-OFF（防守避险主导）' : 'MIXED / ROTATION（分化轮动·结构博弈）'))
    ).trim();

    const factors = Array.isArray(r.factors)
        ? r.factors
            .filter(f => f && typeof f === 'object' && f.name)
            .map(f => ({
                name: String(f.name).trim(),
                points: roundNum(f.points, 1) ?? 0,
                note: String(f.note || '').trim()
            }))
        : [];

    const divergences = Array.isArray(r.divergences)
        ? r.divergences.map(d => String(d || '').trim()).filter(Boolean)
        : [];

    const deskCandidates = Array.isArray(r.desk_candidates)
        ? r.desk_candidates
            .filter(c => c && typeof c === 'object' && c.symbol)
            .slice(0, 8)
            .map(c => ({
                symbol: String(c.symbol).trim(),
                label: String(c.label || c.symbol).trim(),
                group_zh: String(c.group_zh || '').trim(),
                close: roundNum(c.close, 4),
                chg_1d: roundNum(c.chg_1d, 6) ?? 0,
                chg_20d: roundNum(c.chg_20d, 6) ?? 0,
                rsi14: roundNum(c.rsi14, 2),
                trend: String(c.trend || '').trim(),
                reason: String(c.reason || '').trim(),
                priority: roundNum(c.priority, 1) ?? 0
            }))
        : [];

    return {
        score,
        label,
        tone,
        factors,
        divergences,
        desk_candidates: deskCandidates
    };
}

function normalizeMarketBriefIssue(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const rawDate = String(raw.date || raw.local_date || '').trim();
    let dateStr = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : '';
    if (!dateStr && typeof raw.key === 'string') {
        const km = raw.key.match(/(\d{4}-\d{2}-\d{2})/);
        if (km) dateStr = km[1];
    }
    if (!dateStr) return null;

    const assets = Array.isArray(raw.assets)
        ? raw.assets.map(normalizeAssetItem).filter(Boolean)
        : [];
    if (assets.length === 0 && (!raw.radar || typeof raw.radar !== 'object')) {
        return null;
    }

    const key = (typeof raw.key === 'string' && raw.key.trim())
        ? raw.key.trim()
        : `daily:${dateStr}`;
    const radar = normalizeRadar(raw.radar);
    const ashare = normalizeAshare(raw.ashare);
    const commentary = String(raw.commentary || '').replace(/\r\n/g, '\n').trim();
    const generatedIso = parseGeneratedIso(raw);
    const generated = String(raw.generated || generatedIso.replace('T', ' ').slice(0, 16) + ' UTC').trim();
    const headline = deriveHeadline(raw, commentary, radar, dateStr);
    const okAssetsCount = assets.filter(a => a.status === 'ok').length;

    return {
        schema_version: String(raw.schema_version || '1.0'),
        key,
        date: dateStr,
        generated,
        generated_at: generatedIso,
        headline,
        commentary,
        assetsOkCount: okAssetsCount,
        assetsTotalCount: assets.length,
        radar,
        assets,
        ashare
    };
}

function compareMarketIssuesDesc(a, b) {
    if (a.date !== b.date) {
        return b.date.localeCompare(a.date);
    }
    const ta = new Date(a.generated_at || 0).getTime() || 0;
    const tb = new Date(b.generated_at || 0).getTime() || 0;
    if (tb !== ta) return tb - ta;
    return String(b.key).localeCompare(String(a.key));
}

function preferRicherSameDateIssue(prev, next) {
    const prevMs = new Date(prev.generated_at || 0).getTime() || 0;
    const nextMs = new Date(next.generated_at || 0).getTime() || 0;
    const prevHasComm = Boolean(prev.commentary && prev.commentary.length > 0);
    const nextHasComm = Boolean(next.commentary && next.commentary.length > 0);

    if (nextMs > prevMs) {
        if (!nextHasComm && prevHasComm) {
            return {
                ...next,
                commentary: prev.commentary,
                headline: next.headline || prev.headline
            };
        }
        return next;
    }
    if (nextMs === prevMs) {
        if (nextHasComm && !prevHasComm) return next;
        if (next.commentary.length > prev.commentary.length) return next;
        return prev;
    }
    // prev is newer; if prev lacks commentary but next has it, enrich prev
    if (!prevHasComm && nextHasComm) {
        return {
            ...prev,
            commentary: next.commentary,
            headline: deriveHeadline({}, next.commentary, prev.radar, prev.date)
        };
    }
    return prev;
}

function normalizeMarketBriefBundle(bundleInput, options = {}) {
    if (!bundleInput || typeof bundleInput !== 'object') {
        return null;
    }
    const maxIssues = Math.max(1, parseInt(options.maxIssues, 10) || config.marketBrief?.maxIssues || DEFAULT_MAX_ISSUES);

    let rawList = [];
    if (Array.isArray(bundleInput.issues)) {
        rawList = bundleInput.issues;
    } else if (Array.isArray(bundleInput)) {
        rawList = bundleInput;
    } else if (bundleInput.assets || bundleInput.radar) {
        rawList = [bundleInput];
    }

    const byKey = new Map();
    for (const item of rawList) {
        const norm = normalizeMarketBriefIssue(item);
        if (!norm) continue;
        const prev = byKey.get(norm.key);
        if (!prev) {
            byKey.set(norm.key, norm);
        } else {
            byKey.set(norm.key, preferRicherSameDateIssue(prev, norm));
        }
    }

    const sorted = Array.from(byKey.values()).sort(compareMarketIssuesDesc).slice(0, maxIssues);
    if (sorted.length === 0) {
        return null;
    }

    const latestKey = (bundleInput.latestKey && sorted.some(it => it.key === bundleInput.latestKey))
        ? bundleInput.latestKey
        : sorted[0].key;

    const latestGeneratedMs = sorted.reduce((acc, it) => {
        const ms = new Date(it.generated_at || 0).getTime() || 0;
        return ms > acc ? ms : acc;
    }, 0);
    const updatedAt = String(
        options.updatedAt ||
        bundleInput.updatedAt ||
        (latestGeneratedMs > 0 ? new Date(latestGeneratedMs).toISOString() : new Date().toISOString())
    ).trim();

    return {
        version: '1.0',
        updatedAt,
        latestKey,
        issueCount: sorted.length,
        issues: sorted
    };
}

function parseDateFromReportFilename(fileName) {
    const m = String(fileName || '').match(/(\d{4})(\d{2})(\d{2})-(\d{4})/);
    if (!m) return null;
    return {
        date: `${m[1]}-${m[2]}-${m[3]}`,
        stamp: `${m[1]}${m[2]}${m[3]}-${m[4]}`
    };
}

/**
 * 扫描外部交易报告目录（如 `交易/reports` 或直接传入 `reports` 目录），
 * 自动读取 `Global-Brief-*.json` / `global-brief-*.json` 并与同日 `Global-Brief-*.md` 宏观催化解读配对
 */
function scanExternalMarketBriefs(workspaceDir) {
    if (!workspaceDir || !fs.existsSync(workspaceDir)) {
        return [];
    }
    const candidateDirs = [];
    const reportsSub = path.join(workspaceDir, 'reports');
    if (fs.existsSync(reportsSub) && fs.statSync(reportsSub).isDirectory()) {
        candidateDirs.push(reportsSub);
    } else if (fs.statSync(workspaceDir).isDirectory()) {
        candidateDirs.push(workspaceDir);
    }

    const collected = [];
    for (const folder of candidateDirs) {
        let entries = [];
        try {
            entries = fs.readdirSync(folder).sort();
        } catch (_) {
            continue;
        }

        // 1. 先索引所有 Global-Brief-*.md 中的宏观催化解读，按日期保留最新一份
        const commentaryByDate = new Map();
        for (const fn of entries) {
            if (!/^Global-Brief-.*\.md$/i.test(fn)) continue;
            const fullPath = path.join(folder, fn);
            try {
                const mdText = fs.readFileSync(fullPath, 'utf8');
                const commentary = extractCommentaryFromBriefMarkdown(mdText);
                if (!commentary) continue;
                const parsedName = parseDateFromReportFilename(fn);
                const dateMatch = mdText.match(/市场综述\s*·\s*(\d{4}-\d{2}-\d{2})/);
                const dateStr = parsedName?.date || (dateMatch ? dateMatch[1] : null);
                const stamp = parsedName?.stamp || fn;
                if (!dateStr) continue;
                const prev = commentaryByDate.get(dateStr);
                if (!prev || stamp >= prev.stamp) {
                    commentaryByDate.set(dateStr, { stamp, commentary });
                }
            } catch (err) {
                logger.warn('MARKET-BRIEF', `跳过无法读取的市场综述 Markdown ${fullPath}: ${err.message}`);
            }
        }

        // 2. 扫描结构化 JSON（Global-Brief-*.json / global-brief-rendered-latest.json / global-brief-*.json）
        for (const fn of entries) {
            if (!/^(?:Global-Brief|global-brief).*\.json$/i.test(fn)) continue;
            const fullPath = path.join(folder, fn);
            try {
                const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
                if (!parsed || typeof parsed !== 'object') continue;
                const dateStr = String(parsed.date || parsed.local_date || parseDateFromReportFilename(fn)?.date || '').trim();
                let commentary = String(parsed.commentary || '').trim();
                if (!commentary && dateStr && commentaryByDate.has(dateStr)) {
                    commentary = commentaryByDate.get(dateStr).commentary;
                }
                const norm = normalizeMarketBriefIssue({
                    ...parsed,
                    ...(dateStr ? { date: dateStr } : {}),
                    ...(commentary ? { commentary } : {})
                });
                if (norm) {
                    collected.push(norm);
                }
            } catch (err) {
                logger.warn('MARKET-BRIEF', `跳过无法解析的市场概况归档文件 ${fullPath}: ${err.message}`);
            }
        }
    }
    return collected;
}

class MarketBriefService {
    constructor(io = null, stateManager = null) {
        this.io = io;
        this.stateManager = stateManager;
    }

    getStoragePath() {
        return config.storage?.marketBriefFile || path.join(config.storage?.dataDir || path.join(__dirname, '..', 'data'), 'market_brief.json');
    }

    async loadLocalBundle() {
        const filePath = this.getStoragePath();
        const saved = await readJsonFile(filePath, null);
        return normalizeMarketBriefBundle(saved);
    }

    async saveBundle(bundle, options = {}) {
        const normalized = normalizeMarketBriefBundle(bundle, options);
        if (!normalized) return null;

        const filePath = this.getStoragePath();
        await writeJsonFile(filePath, normalized);

        if (this.stateManager) {
            if (typeof this.stateManager.updateMarketBrief === 'function') {
                this.stateManager.updateMarketBrief(normalized, options.emit !== false);
            } else {
                this.stateManager.set('marketBrief', normalized, options.emit !== false);
            }
        }
        return normalized;
    }

    /**
     * 从本机 `交易/reports` 目录（及可选单文件 + 可选 commentary 文件）读取全部归档，与本地 `data/market_brief.json` 合并落盘
     */
    async syncFromExternalWorkspace(options = {}) {
        const sourceDir = options.sourceDir !== undefined
            ? (options.sourceDir ? path.resolve(options.sourceDir) : null)
            : getDefaultExternalMarketDir();
        const extraFiles = Array.isArray(options.files)
            ? options.files
            : (options.file ? [options.file] : []);
        const maxIssues = options.maxIssues || config.marketBrief?.maxIssues || DEFAULT_MAX_ISSUES;
        let explicitCommentary = typeof options.commentary === 'string' ? options.commentary.trim() : '';
        if (!explicitCommentary && options.commentaryFile) {
            const cPath = path.resolve(options.commentaryFile);
            if (!fs.existsSync(cPath)) {
                throw new Error(`指定的市场宏观解读文件不存在: ${cPath}`);
            }
            const rawC = fs.readFileSync(cPath, 'utf8');
            explicitCommentary = extractCommentaryFromBriefMarkdown(rawC) || rawC.trim();
        }

        const existing = await this.loadLocalBundle();
        const mergedInput = [...(existing?.issues || [])];
        const prevMap = new Map((existing?.issues || []).map(i => [i.key, JSON.stringify(i)]));

        if (sourceDir) {
            const scanned = scanExternalMarketBriefs(sourceDir);
            mergedInput.push(...scanned);
        }

        for (const f of extraFiles) {
            if (!f) continue;
            const fullPath = path.resolve(f);
            if (!fs.existsSync(fullPath)) {
                throw new Error(`指定的市场概况文件不存在: ${fullPath}`);
            }
            const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
            if (Array.isArray(raw.issues)) {
                mergedInput.push(...raw.issues);
            } else {
                // 若同目录下存在匹配的 Global-Brief-*.md 且 raw 无 commentary，尝试自动配对
                let itemCommentary = String(raw.commentary || '').trim() || explicitCommentary;
                if (!itemCommentary) {
                    const siblingDir = path.dirname(fullPath);
                    const dateStr = String(raw.date || raw.local_date || parseDateFromReportFilename(path.basename(fullPath))?.date || '').trim();
                    if (dateStr) {
                        const dateCompact = dateStr.replace(/-/g, '');
                        try {
                            const mdCandidates = fs.readdirSync(siblingDir)
                                .filter(n => new RegExp(`^Global-Brief-${dateCompact}.*\\.md$`, 'i').test(n))
                                .sort();
                            if (mdCandidates.length > 0) {
                                const latestMd = fs.readFileSync(path.join(siblingDir, mdCandidates[mdCandidates.length - 1]), 'utf8');
                                itemCommentary = extractCommentaryFromBriefMarkdown(latestMd);
                            }
                        } catch (_) {}
                    }
                }
                mergedInput.push({
                    ...raw,
                    ...(itemCommentary ? { commentary: itemCommentary } : {})
                });
            }
        }

        if (mergedInput.length === 0) {
            return existing || null;
        }

        const candidateBundle = normalizeMarketBriefBundle(
            { issues: mergedInput },
            {
                maxIssues,
                updatedAt: existing?.updatedAt || new Date().toISOString()
            }
        );
        if (!candidateBundle) {
            return existing || null;
        }

        const hasChanges =
            !existing ||
            existing.issues.length !== candidateBundle.issues.length ||
            candidateBundle.issues.some(it => prevMap.get(it.key) !== JSON.stringify(it));

        const finalUpdatedAt = options.bumpTimestamp || hasChanges
            ? new Date().toISOString()
            : (existing.updatedAt || candidateBundle.updatedAt);

        return await this.saveBundle(
            {
                ...candidateBundle,
                latestKey: options.latestKey || undefined,
                updatedAt: finalUpdatedAt
            },
            {
                maxIssues,
                updatedAt: finalUpdatedAt,
                emit: options.emit !== false
            }
        );
    }
}

module.exports = {
    MarketBriefService,
    normalizeMarketBriefIssue,
    normalizeMarketBriefBundle,
    extractCommentaryFromBriefMarkdown,
    scanExternalMarketBriefs,
    getDefaultExternalMarketDir
};
