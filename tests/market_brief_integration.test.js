process.env.NODE_ENV = 'test';
process.env.NO_PROXY = '127.0.0.1,localhost';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');

function runPythonAsync(args, extraEnv = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(PYTHON_BIN, args, {
            env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...extraEnv },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        const outChunks = [];
        const errChunks = [];
        child.stdout.on('data', c => outChunks.push(c));
        child.stderr.on('data', c => errChunks.push(c));
        child.on('error', reject);
        child.on('close', (code) => {
            resolve({
                status: code,
                stdout: Buffer.concat(outChunks).toString('utf8'),
                stderr: Buffer.concat(errChunks).toString('utf8')
            });
        });
    });
}

const stateManager = require('../services/state_manager');
const { server, io } = require('../server');
const {
    MarketBriefService,
    normalizeMarketBriefIssue,
    normalizeMarketBriefBundle,
    extractCommentaryFromBriefMarkdown,
    scanExternalMarketBriefs
} = require('../services/market_brief_service');
const {
    VALID_TRACK_KEYS,
    TRACK_SNAPSHOT_FILENAMES,
    normalizeAudioBroadcastBundle
} = require('../services/audio_broadcast_service');
const { buildSnapshotArtifacts } = require('../utils/snapshot_schema');
const { publishSnapshotToGitHub } = require('../utils/snapshot_publisher');
const { GitHubSyncManager } = require('../utils/github_sync');
const { runSyncMarket } = require('../scripts/ag-sync-market');

const ROOT_DIR = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const AUDIO_DIR = path.join(DATA_DIR, 'audio');
const PYTHON_BIN = process.platform === 'win32' ? 'python' : 'python3';

const BACKUP_TARGETS = [
    path.join(DATA_DIR, 'news.json'),
    path.join(DATA_DIR, 'summary.json'),
    path.join(DATA_DIR, 'state.json'),
    path.join(DATA_DIR, 'social_pulse.json'),
    path.join(DATA_DIR, 'market_brief.json'),
    path.join(DATA_DIR, 'audio_broadcast.json'),
    path.join(DATA_DIR, 'sync_state.json'),
    path.join(AUDIO_DIR, 'briefing-news.mp3'),
    path.join(AUDIO_DIR, 'briefing-pulse.mp3'),
    path.join(AUDIO_DIR, 'briefing-market.mp3')
];

function makeBars(count = 90, start = 2200) {
    const out = [];
    let px = start;
    for (let i = 0; i < count; i++) {
        const day = String((i % 28) + 1).padStart(2, '0');
        const mon = String(Math.floor(i / 28) + 8).padStart(2, '0');
        const o = px;
        const c = Number((o * (1 + ((i % 3 === 0 ? 1 : -0.4) * 0.008))).toFixed(2));
        out.push([`2026-${mon}-${day}`, o, Number((Math.max(o, c) * 1.01).toFixed(2)), Number((Math.min(o, c) * 0.99).toFixed(2)), c, 1000000 + i * 5000]);
        px = c;
    }
    return out;
}

function makeSampleRawBrief(dateStr, score = -42.5, withCommentary = true) {
    return {
        generated: `${dateStr} 13:30 UTC`,
        local_date: dateStr,
        days: 280,
        ...(withCommentary ? {
            commentary: `### 1. 全球市场核心主线：利率重压下的结构轮动\n- **风险偏好整体防守**：10年期美债收益率高位运行，费城半导体 (^SOX) 企稳修复。\n\n### 2. 中国 A 股与创业板催化拆解\n- 创业板单日成交放量，半导体与通信设备获主力净流入。\n\n### 3. 未来一周重点宏观日历\n- 中国官方 PMI 与美国非农就业数据即将公布。`
        } : {}),
        assets: [
            {
                group: 'us_equities', group_zh: '美股与半导体 / 波动率', symbol: '^GSPC', label: '标普 500',
                inverse_risk: false, status: 'ok', date: dateStr, currency: 'USD',
                close: 7297.49, chg_1d: 0.016, chg_5d: 0.017, chg_20d: -0.0548, chg_60d: -0.048,
                rsi14: 47.36, pos_52w_pct: 64.0, dd_from_52w_high_pct: -6.2, trend: '强空头',
                spark: [7200, 7250, 7297.49], bars_90: makeBars(90, 7000)
            },
            {
                group: 'us_equities', group_zh: '美股与半导体 / 波动率', symbol: '^SOX', label: '费城半导体 (SOX)',
                inverse_risk: false, status: 'ok', date: dateStr, currency: 'USD',
                close: 9186.71, chg_1d: 0.0469, chg_5d: -0.0247, chg_20d: -0.2024, chg_60d: -0.1898,
                rsi14: 48.27, pos_52w_pct: 31.0, dd_from_52w_high_pct: -20.5, trend: '强空头',
                spark: [9500, 8900, 9186.71], bars_90: makeBars(90, 9000)
            },
            {
                group: 'china_hk', group_zh: '中国 A 股（含创业板）与港股中概', symbol: '399006.SZ', label: '创业板指',
                inverse_risk: false, status: 'ok', date: dateStr, currency: 'CNY',
                close: 2443.96, chg_1d: 0.1161, chg_5d: 0.1048, chg_20d: 0.0126, chg_60d: -0.2964,
                rsi14: 49.22, pos_52w_pct: 13.0, dd_from_52w_high_pct: -30.1, trend: '偏空承压',
                spark: [2200, 2320, 2443.96], bars_90: makeBars(90, 2200)
            },
            {
                group: 'rates_fx', group_zh: '美债利率与全球汇市', symbol: '^TNX', label: '10Y 美债收益率 (%)',
                inverse_risk: true, status: 'ok', date: dateStr, currency: 'USD',
                close: 4.936, chg_1d: 0.0182, chg_5d: -0.023, chg_20d: -0.0106, chg_60d: 0.0292,
                rsi14: 55.49, pos_52w_pct: 70.0, trend: '宽幅震荡', spark: [4.85, 4.9, 4.936]
            },
            {
                group: 'commodities', group_zh: '大宗商品', symbol: 'GC=F', label: 'COMEX 黄金',
                inverse_risk: false, status: 'ok', date: dateStr, currency: 'USD',
                close: 3668.5, chg_1d: 0.0375, chg_5d: 0.012, chg_20d: -0.09, chg_60d: -0.05,
                rsi14: 45.2, pos_52w_pct: 58.0, trend: '宽幅震荡', spark: [3580, 3600, 3668.5]
            },
            {
                group: 'crypto', group_zh: '加密货币', symbol: 'BTCUSDT', label: '比特币 (BTC)',
                inverse_risk: false, status: 'ok', date: dateStr, currency: 'USD',
                close: 59931.0, chg_1d: 0.004, chg_5d: -0.015, chg_20d: -0.2048, chg_60d: -0.25,
                rsi14: 28.8, pos_52w_pct: 14.0, trend: '强空头', spark: [65000, 61000, 59931], bars_90: makeBars(90, 68000)
            }
        ],
        ashare: {
            as_of: `${dateStr} 15:00`,
            industries_primary_count: 74,
            industries_total_count: 496,
            market_summary: {
                hs_turnover_yi: 19997.9,
                all_turnover_yi: 20175.7,
                chinext_turnover_yi: 5503.3,
                chinext_turnover_share_pct: 27.5,
                total_up: 5456,
                total_down: 182,
                up_ratio_pct: 96.8,
                chinext_up: 1403,
                chinext_down: 8,
                chinext_vs_csi300_spread_pct: 7.44
            },
            indices_snapshot: [
                { code: '000001', name: '上证指数', close: 3606.49, chg_1d_pct: 3.73, turnover_yi: 8500.2, up: 2100, down: 90 },
                { code: '399006', name: '创业板指', close: 2443.96, chg_1d_pct: 11.61, turnover_yi: 5503.3, up: 1403, down: 8 }
            ],
            chinext: {
                total_stocks: 1454,
                top_turnover: [
                    { code: '300308', name: '中际旭创', price: 516.15, chg_1d_pct: 19.98, chg_5d_pct: 15.0, chg_20d_pct: 10.0, turnover_yi: 334.0, net_inflow_yi: 37.7 }
                ],
                top_gainers: [],
                top_inflow: []
            },
            industries_primary_top: [
                { code: 'BK1036', name: '半导体', chg_1d_pct: 15.0, chg_5d_pct: 9.6, chg_20d_pct: 4.88, turnover_yi: 2786.6, net_inflow_yi: 238.24, up_count: 188, down_count: 0, leader_name: '三佳科技', leader_chg_pct: 10.02 }
            ],
            industries_primary_bottom: [
                { code: 'BK0475', name: '银行Ⅱ', chg_1d_pct: -1.07, chg_5d_pct: -0.65, chg_20d_pct: 1.35, turnover_yi: 320.0, net_inflow_yi: -35.51, up_count: 6, down_count: 32, leader_name: '紫金银行', leader_chg_pct: 1.2 }
            ],
            industries_inflow_top: [
                { code: 'BK1036', name: '半导体', chg_1d_pct: 15.0, chg_5d_pct: 9.6, chg_20d_pct: 4.88, turnover_yi: 2786.6, net_inflow_yi: 238.24, up_count: 188, down_count: 0, leader_name: '三佳科技', leader_chg_pct: 10.02 }
            ],
            industries_20d_top: [
                { code: 'BK1036', name: '半导体', chg_1d_pct: 15.0, chg_5d_pct: 9.6, chg_20d_pct: 4.88, turnover_yi: 2786.6, net_inflow_yi: 238.24, up_count: 188, down_count: 0, leader_name: '三佳科技', leader_chg_pct: 10.02 }
            ],
            concepts_top: [
                { code: 'BK1150', name: 'HBM高带宽内存', chg_1d_pct: 15.44, chg_5d_pct: 11.2, chg_20d_pct: 8.5, turnover_yi: 650.0, net_inflow_yi: 81.0, up_count: 35, down_count: 0, leader_name: '雅克科技', leader_chg_pct: 10.0 }
            ]
        },
        radar: {
            score,
            label: score <= -25 ? 'RISK-OFF（防守避险主导）' : 'MIXED / ROTATION（分化轮动·结构博弈）',
            tone: score <= -25 ? 'nogo' : 'cut',
            factors: [
                { name: '美股半导体 (SOX 20日)', points: -15.0, note: '费城半导体 20日 -20.24%，当日 +4.69%' },
                { name: '中国成长弹性 (创业板指)', points: 15.2, note: '创业板指 当日 +11.61% / 20日 +1.26%' }
            ],
            divergences: [
                '中美科技剧烈分化：A 股创业板指单日 +11.61% 强势领涨，而美股费城半导体 (SOX) 近 20 日仍深调 -20.24%。'
            ],
            desk_candidates: [
                { symbol: 'BTCUSDT', label: '比特币 (BTC)', group_zh: '加密货币', close: 59931.0, chg_1d: 0.004, chg_20d: -0.2048, rsi14: 28.8, trend: '强空头', reason: 'RSI14=28.8 极端超卖；20日大幅偏离 -20.48%', priority: 18.5 }
            ]
        }
    };
}

function makeSampleNewsArticle(i = 1) {
    return {
        id: `mkt-test-news-${i}`,
        title: `Global Macro News #${i}`,
        translatedTitle: `全球财经政策观察第 ${i} 篇：欧美货币路径与半导体周期分化`,
        summary: `围绕全球主要央行利率路径与科技资本开支周期的最新动向，报道第 ${i} 篇披露了核心宏观数据与市场定价变化。`,
        originalParagraphs: [`Original macro paragraph ${i} discussing sovereign yields and capital allocation.`],
        translatedParagraphs: [`中文精译正文第 ${i} 段：主要经济体国债收益率波动与资金配置节奏持续牵动风险资产定价。`],
        keyPoints: ['主要央行政策节奏分化', '半导体与硬科技波动加剧', '资金在防御与成长间再平衡'],
        url: `https://www.reuters.com/markets/mkt-test-${i}`,
        publishedAt: '2026-11-29T06:00:00.000Z',
        region: '国际',
        category: '财经',
        aiCompiled: true,
        source: { id: 'reuters', name: 'Reuters (路透社)', authority: 5, language: 'en' }
    };
}

function initGitRepoPair(tmpRoot) {
    const bareRemoteDir = path.join(tmpRoot, 'remote.git');
    const workRepoDir = path.join(tmpRoot, 'work');
    fs.mkdirSync(bareRemoteDir, { recursive: true });
    fs.mkdirSync(workRepoDir, { recursive: true });
    execFileSync('git', ['init', '--bare', bareRemoteDir], { stdio: 'ignore' });
    execFileSync('git', ['init', workRepoDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', workRepoDir, 'config', 'user.name', 'CoreFeed Market Test'], { stdio: 'ignore' });
    execFileSync('git', ['-C', workRepoDir, 'config', 'user.email', 'market-test@corefeed.local'], { stdio: 'ignore' });
    execFileSync('git', ['-C', workRepoDir, 'remote', 'add', 'origin', bareRemoteDir], { stdio: 'ignore' });
    fs.writeFileSync(path.join(workRepoDir, 'README.md'), '# CoreFeed Market Test\n', 'utf8');
    execFileSync('git', ['-C', workRepoDir, 'add', 'README.md'], { stdio: 'ignore' });
    execFileSync('git', ['-C', workRepoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', workRepoDir, 'branch', '-M', 'main'], { stdio: 'ignore' });
    return { bareRemoteDir, workRepoDir };
}

function httpRequestJson(baseUrl, reqPath, options = {}) {
    return new Promise((resolve, reject) => {
        const target = new URL(reqPath, baseUrl);
        const bodyStr = options.body !== undefined ? JSON.stringify(options.body) : null;
        const req = http.request(
            target,
            {
                method: options.method || 'GET',
                headers: {
                    ...(bodyStr ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) } : {}),
                    ...(options.headers || {})
                }
            },
            (res) => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try { json = JSON.parse(text); } catch (_) {}
                    resolve({ statusCode: res.statusCode, headers: res.headers, text, json });
                });
            }
        );
        req.on('error', reject);
        if (bodyStr) req.write(bodyStr);
        req.end();
    });
}

describe('CoreFeed 全球金融交易市场概况 (Market Brief) 全链路集成测试', () => {
    const backups = new Map();
    let testServer;
    let baseUrl;

    before(async () => {
        for (const fp of BACKUP_TARGETS) {
            if (fs.existsSync(fp)) {
                backups.set(fp, fs.readFileSync(fp));
            }
        }
        stateManager.reset();
        await new Promise((resolve) => {
            testServer = server.listen(0, '127.0.0.1', () => {
                baseUrl = `http://127.0.0.1:${testServer.address().port}`;
                resolve();
            });
        });
    });

    after(async () => {
        if (testServer) {
            await new Promise((resolve) => testServer.close(resolve));
        }
        if (io) io.close();
        for (const fp of BACKUP_TARGETS) {
            if (backups.has(fp)) {
                fs.mkdirSync(path.dirname(fp), { recursive: true });
                fs.writeFileSync(fp, backups.get(fp));
            } else if (fs.existsSync(fp)) {
                fs.unlinkSync(fp);
            }
        }
    });

    it('1. 标准化裁剪 bars_90、解析 UTC 时间并从 Global-Brief-*.md 配对提取宏观解读', () => {
        const mdSample = [
            '# 全球跨资产与 A 股全板块市场综述 · 2026-11-29',
            '',
            '## 一、全球风险偏好雷达',
            '| 因子 | 分值 |',
            '',
            '---',
            '',
            '## 二、全球宏观主线、催化解读与下周日历',
            '',
            '### 1. 高利率重压下的超跌修复',
            '- 美股半导体反弹，A 股创业板放量。',
            '',
            '### 2. 中国 A 股与行业轮动',
            '- 半导体板块领涨并获主力净流入。',
            '',
            '---',
            '',
            '## 三、六大全球跨资产实盘矩阵',
            '| 标的 |'
        ].join('\n');

        const extracted = extractCommentaryFromBriefMarkdown(mdSample);
        assert.ok(extracted.includes('高利率重压下的超跌修复'));
        assert.ok(extracted.includes('美股半导体反弹，A 股创业板放量'), 'Must preserve full multi-line section 2 body');
        assert.ok(extracted.includes('半导体板块领涨并获主力净流入'), 'Must preserve all ### subsections inside section 2');
        assert.ok(!extracted.includes('六大全球跨资产实盘矩阵'));

        const norm = normalizeMarketBriefIssue(makeSampleRawBrief('2026-11-29', -54.6, true));
        assert.equal(norm.key, 'daily:2026-11-29');
        assert.equal(norm.generated_at, '2026-11-29T13:30:00.000Z');
        assert.ok(norm.headline.includes('全球市场核心主线'));
        const spx = norm.assets.find(a => a.symbol === '^GSPC');
        const cyb = norm.assets.find(a => a.symbol === '399006.SZ');
        assert.equal(spx.bars_90, undefined, 'Non-ChiNext symbols should drop bars_90 to keep market.json slim');
        assert.equal(cyb.bars_90.length, 90, 'ChiNext 399006.SZ must retain 90 bars for K-line SVG');

        // Scan temp workspace with raw JSON (no commentary) + matching Global-Brief-*.md
        const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-mkt-ws-'));
        try {
            const repDir = path.join(tmpWs, 'reports');
            fs.mkdirSync(repDir, { recursive: true });
            fs.writeFileSync(path.join(repDir, 'global-brief-20261129-2131.json'), JSON.stringify(makeSampleRawBrief('2026-11-29', -54.6, false)), 'utf8');
            fs.writeFileSync(path.join(repDir, 'Global-Brief-20261129-2132.md'), mdSample, 'utf8');
            const scanned = scanExternalMarketBriefs(tmpWs);
            assert.equal(scanned.length, 1);
            assert.ok(scanned[0].commentary.includes('高利率重压下的超跌修复'));
            const bundle = normalizeMarketBriefBundle({ issues: [scanned[0], makeSampleRawBrief('2026-11-28', 12.0, true)] });
            assert.equal(bundle.issueCount, 2);
            assert.equal(bundle.latestKey, 'daily:2026-11-29');
        } finally {
            fs.rmSync(tmpWs, { recursive: true, force: true });
        }
    });

    it('2. Schema v3.0 分域快照隔离 + ag-sync-market 合入 + GitHubSyncManager 增量仅拉取 market.json', async () => {
        const newsList = [makeSampleNewsArticle(1), makeSampleNewsArticle(2)];
        const basePayload = {
            editionId: 'ed-mkt-test01',
            publishedAt: '2026-11-29T07:40:00.000Z',
            lastUpdated: '2026-11-29T07:40:00.000Z',
            publishedBy: 'test-client',
            news: newsList,
            summaryArticle: { title: '2026年11月29日 全球要闻深度综述', content: '### 宏观聚焦\n\n全球市场走势分化 [NEWS_1]。' },
            marketBrief: normalizeMarketBriefBundle(makeSampleRawBrief('2026-11-28', -15.0, true))
        };

        const art1 = buildSnapshotArtifacts(basePayload);
        assert.ok(art1.marketJson && art1.marketSha256);
        assert.equal(art1.manifestPayload.domains.market.file, 'market.json');
        assert.equal(art1.manifestPayload.domains.market.issueCount, 1);

        // Update ONLY marketBrief -> news.json SHA-256 MUST stay strictly identical!
        const art2 = buildSnapshotArtifacts({
            ...basePayload,
            marketBrief: normalizeMarketBriefBundle({
                issues: [makeSampleRawBrief('2026-11-29', -54.6, true), makeSampleRawBrief('2026-11-28', -15.0, true)]
            })
        });
        assert.equal(art2.newsSha256, art1.newsSha256, 'Updating marketBrief must NOT mutate news.json SHA-256');
        assert.notEqual(art2.marketSha256, art1.marketSha256);

        // Test ag-sync-market pushing to isolated bare Git repo without altering news publishedAt
        const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-mkt-git-'));
        try {
            const { bareRemoteDir, workRepoDir } = initGitRepoPair(tmpGit);
            publishSnapshotToGitHub(basePayload, { repoDir: workRepoDir, remote: 'origin', branch: 'ag-snapshot' });

            const wsDir = path.join(tmpGit, 'trading-ws');
            fs.mkdirSync(path.join(wsDir, 'reports'), { recursive: true });
            fs.writeFileSync(
                path.join(wsDir, 'reports', 'Global-Brief-20261129-2132.json'),
                JSON.stringify(makeSampleRawBrief('2026-11-29', -54.6, true)),
                'utf8'
            );

            const syncRes = await runSyncMarket({
                sourceDir: wsDir,
                localOnly: true,
                pushToGithub: true,
                repoDir: workRepoDir,
                githubRemote: 'origin',
                githubBranch: 'ag-snapshot'
            });
            assert.equal(syncRes.success, true);
            assert.equal(syncRes.latestKey, 'daily:2026-11-29');
            assert.ok(syncRes.githubSync && syncRes.githubSync.pushed);

            const manifestAfter = JSON.parse(
                execFileSync('git', ['--git-dir', bareRemoteDir, 'show', 'refs/heads/ag-snapshot:manifest.json'], { encoding: 'utf8' })
            );
            assert.equal(manifestAfter.publishedAt, '2026-11-29T07:40:00.000Z', 'ag-sync-market must preserve news publishedAt');
            assert.equal(manifestAfter.domains.market.latestKey, 'daily:2026-11-29');

            // Incremental pull test via local HTTP mock
            let currentArt = art1;
            const hits = { manifest: 0, news: 0, market: 0 };
            const mockGh = http.createServer((req, res) => {
                const u = new URL(req.url, 'http://127.0.0.1').pathname;
                if (u.endsWith('/manifest.json')) {
                    hits.manifest += 1;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(currentArt.manifestJson);
                }
                if (u.endsWith('/news.json')) {
                    hits.news += 1;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(currentArt.newsJson);
                }
                if (u.endsWith('/market.json')) {
                    hits.market += 1;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(currentArt.marketJson);
                }
                res.writeHead(404);
                res.end('not found');
            });
            await new Promise((r) => mockGh.listen(0, '127.0.0.1', r));
            try {
                const snapUrl = `http://127.0.0.1:${mockGh.address().port}/manifest.json`;
                const tmpSyncFile = path.join(tmpGit, 'sync_state.json');
                const mgr = new GitHubSyncManager({}, null, stateManager, { syncStateFile: tmpSyncFile });
                stateManager.reset();
                const r1 = await mgr.pullAndApply({ snapshotUrl: snapUrl, force: false });
                assert.equal(r1.applied, true);
                assert.deepEqual(r1.updatedDomains, ['news', 'market']);
                assert.equal(hits.news, 1);
                assert.equal(hits.market, 1);

                // Switch remote to art2 (ONLY market changed)
                currentArt = art2;
                const r2 = await mgr.pullAndApply({ snapshotUrl: snapUrl, force: false });
                assert.equal(r2.applied, true);
                assert.deepEqual(r2.updatedDomains, ['market']);
                assert.equal(hits.news, 1, 'Market-only update must NOT re-download news.json');
                assert.equal(hits.market, 2, 'Market-only update must download updated market.json');
            } finally {
                await new Promise((r) => mockGh.close(r));
            }
        } finally {
            fs.rmSync(tmpGit, { recursive: true, force: true });
        }
    });

    it('3. API (/api/agent/publish-market, /api/market, /api/status) 与 SSR 渲染及严格 CSP 守卫', async () => {
        const bundle = normalizeMarketBriefBundle({
            issues: [makeSampleRawBrief('2026-11-29', -54.6, true), makeSampleRawBrief('2026-11-28', 18.4, true)]
        });
        const badRes = await httpRequestJson(baseUrl, '/api/agent/publish-market', { method: 'POST', body: { foo: 'bar' } });
        assert.equal(badRes.statusCode, 400);

        const pubRes = await httpRequestJson(baseUrl, '/api/agent/publish-market', { method: 'POST', body: { marketBrief: bundle } });
        assert.equal(pubRes.statusCode, 200);
        assert.equal(pubRes.json.success, true);
        assert.equal(pubRes.json.issueCount, 2);

        const getRes = await httpRequestJson(baseUrl, '/api/market?key=daily:2026-11-28');
        assert.equal(getRes.statusCode, 200);
        assert.equal(getRes.json.available, true);
        assert.equal(getRes.json.selectedIssue.date, '2026-11-28');

        const statusRes = await httpRequestJson(baseUrl, '/api/status');
        assert.equal(statusRes.json.hasMarketBrief, true);
        assert.equal(statusRes.json.marketBriefCount, 2);
        assert.equal(statusRes.json.marketBriefLatestKey, 'daily:2026-11-29');

        const ssrRes = await httpRequestJson(baseUrl, '/');
        assert.equal(ssrRes.statusCode, 200);
        assert.ok(ssrRes.text.includes('id="tabBtn-market"'));
        assert.ok(ssrRes.text.includes('id="tabPanel-market"'));
        assert.ok(ssrRes.text.includes('id="btnTrack-market"'));
        assert.ok(ssrRes.text.includes('"_summaryOnly":true'), 'Historical market issues should be slimmed in SSR initial state');

        // Verify strict CSP hygiene in market_brief.js (no inline onclick/onchange)
        const mktJs = fs.readFileSync(path.join(ROOT_DIR, 'public', 'js', 'modules', 'market_brief.js'), 'utf8');
        assert.ok(!/\son(?:click|change|input|mouseover)=/i.test(mktJs), 'market_brief.js must NOT emit inline event handlers under strict CSP');
    });

    it('4. 电台第 3 音轨 market 音频流与 TTS 文稿 dry-run 验证', async () => {
        // 4a. Audio track 'market' schema & HTTP streaming
        assert.ok(VALID_TRACK_KEYS.includes('market'));
        assert.equal(TRACK_SNAPSHOT_FILENAMES.market, 'briefing-market.mp3');
        const audioBundle = normalizeAudioBroadcastBundle({
            tracks: {
                market: {
                    track: 'market',
                    title: '2026-11-29 · 全球金融市场双主播速览',
                    durationSec: 185.5,
                    sizeBytes: 120000,
                    sha256: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
                    chapters: [{ index: 1, title: '市场开场导视', speaker: 'Serena', startSec: 0, durationSec: 20, text: '测试开场。' }]
                }
            }
        });
        assert.equal(audioBundle.tracks.market.label, '全球市场速览');
        assert.equal(audioBundle.tracks.market.fileName, 'briefing-market.mp3');

        // 4b. ag-generate-tts.py --mode market --dry-run-script
        const tmpTtsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-mkt-tts-'));
        try {
            const svc = new MarketBriefService();
            const mktBundle = normalizeMarketBriefBundle(makeSampleRawBrief('2026-11-29', -54.6, true));
            assert.ok(svc.getStoragePath().endsWith('market_brief.json'));
            fs.writeFileSync(path.join(tmpTtsDir, 'market_brief.json'), JSON.stringify(mktBundle, null, 2), 'utf8');

            const ttsScript = path.join(ROOT_DIR, 'scripts', 'ag-generate-tts.py');
            const ttsProc = await runPythonAsync([ttsScript, '--mode', 'market', '--dry-run-script', '--data-dir', tmpTtsDir]);
            assert.equal(ttsProc.status, 0, ttsProc.stderr);
            const parsed = JSON.parse(ttsProc.stdout);
            assert.equal(parsed.ok, true);
            assert.equal(parsed.plans.length, 1);
            assert.equal(parsed.plans[0].track, 'market');
            assert.equal(parsed.plans[0].chapters.length, 4);
            assert.ok(!parsed.plans[0].chapters.map(c => c.text).join('\n').includes('^SOX'), 'TTS script should strip raw ^SOX ticker symbol');

            // 4c. ag-generate-tts.py --mode news_market --dry-run-script combines news + market in one session
            fs.writeFileSync(path.join(tmpTtsDir, 'news.json'), JSON.stringify({
                editionId: 'ed-nm-test',
                lastUpdated: '2026-12-07T00:00:00.000Z',
                news: [makeSampleNewsArticle(1)]
            }, null, 2), 'utf8');
            fs.writeFileSync(path.join(tmpTtsDir, 'summary.json'), JSON.stringify({
                editionId: 'ed-nm-test',
                article: { title: '测试综述', content: '### 宏观\n全球市场测试摘要 [NEWS_1]。' }
            }, null, 2), 'utf8');
            const nmProc = await runPythonAsync([ttsScript, '--mode', 'news_market', '--dry-run-script', '--data-dir', tmpTtsDir]);
            assert.equal(nmProc.status, 0, nmProc.stderr);
            const nmParsed = JSON.parse(nmProc.stdout);
            assert.equal(nmParsed.ok, true);
            assert.deepEqual(nmParsed.plans.map(p => p.track), ['news', 'market']);
        } finally {
            fs.rmSync(tmpTtsDir, { recursive: true, force: true });
        }
    });
});
